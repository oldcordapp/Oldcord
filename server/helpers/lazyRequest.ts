/* eslint-disable @typescript-eslint/no-unnecessary-condition */
import { murmur3 } from 'murmurhash-js';
import type { WebSocket } from 'ws';

import { PUBLIC_USER_SELECT } from '../api/services/accountService.ts';
import { GuildService } from '../api/services/guildService.ts';
import { events } from '../bus/publish.ts';
import ctx from '../context.ts';
import type {
  Channel as PrismaChannel,
  Guild as PrismaGuild,
  Member as PrismaMember,
  Role as PrismaRole,
} from '../generated/prisma/client/client.ts';
import { prisma } from '../prisma.ts';
import type { Channel, PermissionOverwrite } from '../types/channel.ts';
import type { Member } from '../types/member.ts';
import type { Presence, StatusType } from '../types/presence.ts';
import type { Role } from '../types/role.ts';
import type { Session } from '../types/session.ts';
import globalUtils from './globalutils.ts';
import { logText } from './logger.ts';
import permissions from './permissions.ts';

export interface MemberListGroup {
  id: string;
  count: number;
}

export interface MemberListItem {
  group?: MemberListGroup;
  member?: Member & { presence: Presence };
}

export interface MemberListSyncOp {
  op: 'SYNC';
  range: [number, number];
  items: MemberListItem[];
}

export interface MemberListResult {
  ops: MemberListSyncOp[];
  groups: MemberListGroup[];
  items: MemberListItem[];
  count: number;
}

export type MemberListRange = [number, number];

export interface MemberListSubscription {
  ranges: MemberListRange[];
}

export type GuildSubscriptions = Record<string, MemberListSubscription>;

export type MemberListOp =
  | MemberListSyncOp
  | { op: 'DELETE'; index: number }
  | { op: 'INSERT'; index: number; item: MemberListItem }
  | { op: 'UPDATE'; index: number; item: MemberListItem };

export interface MemberListSubscribePacket {
  d: {
    guild_id?: string;
    channels?: Record<string, MemberListRange[]>;
    members?: string[];
  };
}

const MAX_DIFF_OPS = 12;
const memberListQueues = new WeakMap<Session, Promise<void>>();

function queueMemberListWork(session: Session, task: () => Promise<void>): Promise<void> {
  const run = (memberListQueues.get(session) ?? Promise.resolve())
    .then(task)
    .catch((err: unknown) => {
      logText(err, 'error');
    });

  memberListQueues.set(session, run);

  return run;
}

function applyMemberListOps(items: MemberListItem[], ops: MemberListOp[]): MemberListItem[] {
  const result = [...items];

  for (const op of ops) {
    if (op.op === 'DELETE') result.splice(op.index, 1);
    else if (op.op === 'INSERT') result.splice(op.index, 0, op.item);
    else if (op.op === 'UPDATE') result[op.index] = op.item;
  }

  return result;
}

//Moves the target row and fixes up rows that shifted (group counts), returns null when it's cheaper to SYNC
function diffForUser(
  oldItems: MemberListItem[],
  newItems: MemberListItem[],
  user_id: string,
): MemberListOp[] | null {
  if (JSON.stringify(oldItems) === JSON.stringify(newItems)) return [];

  const isTarget = (item: MemberListItem) => item.member?.user.id === user_id;
  const oldIndex = oldItems.findIndex(isTarget);
  const newIndex = newItems.findIndex(isTarget);
  const ops: MemberListOp[] = [];

  if (oldIndex !== newIndex) {
    if (oldIndex !== -1) {
      ops.push({ op: 'DELETE', index: oldIndex });

      if (oldIndex > 0 && oldItems[oldIndex - 1].group?.count === 1) {
        ops.push({ op: 'DELETE', index: oldIndex - 1 });
      }
    }

    if (newIndex !== -1) {
      if (newIndex > 0 && newItems[newIndex - 1].group?.count === 1) {
        ops.push({ op: 'INSERT', index: newIndex - 1, item: newItems[newIndex - 1] });
      }

      ops.push({ op: 'INSERT', index: newIndex, item: newItems[newIndex] });
    }
  } else if (newIndex !== -1) {
    ops.push({ op: 'UPDATE', index: newIndex, item: newItems[newIndex] });
  }

  const moved = applyMemberListOps(oldItems, ops);

  if (moved.length !== newItems.length) return null;

  for (let i = 0; i < newItems.length; i++) {
    if (JSON.stringify(moved[i]) !== JSON.stringify(newItems[i])) {
      ops.push({ op: 'UPDATE', index: i, item: newItems[i] });
    }
  }

  return ops.length > MAX_DIFF_OPS ? null : ops;
}

const lazyRequest = {
  getSortedList: async (guild_id: string): Promise<Member[]> => {
    const guild_members = await prisma.member.findMany({
      where: {
        guild_id: guild_id,
      },
      select: {
        nick: true,
        roles: true,
        joined_at: true,
        user_id: true,
        guild_id: true,
        deaf: true,
        mute: true,
        user: {
          select: PUBLIC_USER_SELECT,
        },
      },
    });

    if (!guild_members.length) {
      return [];
    }

    const members: Member[] = guild_members.map((m) => ({
      ...m,
      roles: m.roles as string[],
      user: {
        ...m.user,
        username: m.user.username,
        discriminator: m.user.discriminator,
        avatar: m.user.avatar ?? null,
        bot: !!m.user.bot,
      },
    }));

    return [...members].sort((a, b) => {
      const pA = globalUtils.getUserPresence(a);
      const pB = globalUtils.getUserPresence(b);
      const statusA = pA.status !== 'offline' ? 1 : 0;
      const statusB = pB.status !== 'offline' ? 1 : 0;

      if (statusA !== statusB) return statusB - statusA;
      return a.user.username.localeCompare(b.user.username);
    });
  },
  getListId: (session: Session, guild_id: string, channel: Channel, everyoneRole: Role): string => {
    if (!channel) {
      session.subscriptions[guild_id] = {};

      return murmur3('', 0).toString();
    }

    const READ_MESSAGES = permissions.toObject().READ_MESSAGES;
    const everyoneOverwrite = channel.permission_overwrites?.find(
      (ov) => ov.id === everyoneRole.id,
    );

    let everyoneCanView: number | boolean = everyoneRole.permissions & READ_MESSAGES;

    if (everyoneOverwrite && everyoneOverwrite.deny & READ_MESSAGES) {
      everyoneCanView = false;
    }

    const otherDenyRules = channel.permission_overwrites?.some(
      (ov) => ov.id !== everyoneRole.id && ov.deny & READ_MESSAGES,
    );

    if (everyoneCanView && !otherDenyRules) {
      return 'everyone';
    }

    const perms: string[] = [];

    channel.permission_overwrites?.forEach((overwrite: PermissionOverwrite) => {
      if (overwrite.allow & READ_MESSAGES) {
        perms.push(`allow:${overwrite.id}`);
      } else if (overwrite.deny & READ_MESSAGES) {
        perms.push(`deny:${overwrite.id}`);
      }
    });

    if (perms.length === 0) {
      return murmur3('', 0).toString();
    }

    return murmur3(perms.sort().join(','), 0).toString();
  },
  computePermissionsSync: (
    member: PrismaMember,
    guild: PrismaGuild,
    channel: PrismaChannel,
    roles: PrismaRole[],
  ): bigint => {
    if (guild.owner_id === member.user_id) return BigInt(8) | BigInt(104193089);

    const everyoneRole = roles.find((r) => r.role_id === guild.id);

    let perms = BigInt(everyoneRole?.permissions ?? 0);

    const memberRoleIds = member.roles as unknown as string[];

    for (const roleId of memberRoleIds) {
      const role = roles.find((r) => r.role_id === roleId);

      if (role) perms |= BigInt(role.permissions);
    }

    const ADMIN_BIT = BigInt(8);

    if ((perms & ADMIN_BIT) === ADMIN_BIT) return perms;

    const overwrites = channel.permission_overwrites as unknown as PermissionOverwrite[];
    const everyoneOverwrite = overwrites.find((o) => o.id === guild.id);

    if (everyoneOverwrite) {
      perms &= ~BigInt(everyoneOverwrite.deny);
      perms |= BigInt(everyoneOverwrite.allow);
    }

    let roleAllow = BigInt(0);
    let roleDeny = BigInt(0);

    for (const roleId of memberRoleIds) {
      const overwrite = overwrites.find((o) => o.id === roleId);

      if (overwrite) {
        roleAllow |= BigInt(overwrite.allow);
        roleDeny |= BigInt(overwrite.deny);
      }
    }

    perms &= ~roleDeny;
    perms |= roleAllow;

    const memberOverwrite = overwrites.find((o) => o.id === member.user_id);

    if (memberOverwrite) {
      perms &= ~BigInt(memberOverwrite.deny);
      perms |= BigInt(memberOverwrite.allow);
    }

    return perms;
  },
  computeMemberList: async (
    guild_id: string,
    channel_id: string,
    ranges: [number, number][],
    bypassPerms = false,
  ): Promise<MemberListResult> => {
    function arrayPartition<T>(array: T[], callback: (elem: T) => boolean): [T[], T[]] {
      return array.reduce<[T[], T[]]>(
        ([pass, fail], elem): [T[], T[]] => {
          return callback(elem) ? [[...pass, elem], fail] : [pass, [...fail, elem]];
        },
        [[], []],
      );
    }

    function formatMemberItem(member: Member, forcedStatus: StatusType | null = null) {
      const p = globalUtils.getUserPresence(member);

      if (forcedStatus != null) {
        p.status = forcedStatus;
      }

      return {
        member: {
          nick: member.nick,
          roles: member.roles,
          joined_at: member.joined_at,
          deaf: member.deaf,
          mute: member.mute,
          user: member.user,
          presence: p,
        },
      };
    }

    const guildData = await prisma.guild.findUnique({
      where: { id: guild_id },
      include: {
        roles: true,
        members: {
          include: {
            user: { select: PUBLIC_USER_SELECT },
          },
        },
        channels: {
          where: { id: channel_id },
        },
      },
    });

    if (!guildData?.channels[0]) return { ops: [], groups: [], items: [], count: 0 };

    const channel = guildData.channels[0];
    const roles = guildData.roles;
    const READ_MESSAGES = BigInt(1 << 10);

    const visibleMembers = guildData.members
      .filter((m) => {
        if (bypassPerms) return true;

        const perms = lazyRequest.computePermissionsSync(m, guildData, channel, roles);

        return (perms & READ_MESSAGES) === READ_MESSAGES || (perms & BigInt(8)) === BigInt(8);
      })
      .map((m) => ({
        ...m,
        roles: m.roles as string[],
        user: {
          ...m.user,
          username: m.user.username,
          discriminator: m.user.discriminator,
          avatar: m.user.avatar ?? null,
          bot: !!m.user.bot,
        },
      })) as Member[];

    const sortedMembers = [...visibleMembers].sort((a, b) => {
      const pA = globalUtils.getUserPresence(a);
      const pB = globalUtils.getUserPresence(b);
      const statusA = pA.status !== 'offline' ? 1 : 0;
      const statusB = pB.status !== 'offline' ? 1 : 0;
      if (statusA !== statusB) return statusB - statusA;

      const nameA = a.user.username;
      const nameB = b.user.username;

      return nameA.localeCompare(nameB);
    });

    const allItems: MemberListItem[] = [];
    const groups: MemberListGroup[] = [];
    const placedUserIds = new Set();

    let remainingMembers: Member[] = [...sortedMembers];

    const hoistedRoles = guildData.roles
      .filter((r) => r.hoist)
      .sort((a, b) => b.position - a.position);

    hoistedRoles.forEach((role) => {
      const [roleMembers, others] = arrayPartition(remainingMembers, (m: Member) => {
        if (placedUserIds.has(m.user.id)) return false;

        const p = globalUtils.getUserPresence(m);

        return p.status !== 'offline' && m.roles.includes(role.role_id);
      });

      if (roleMembers.length > 0) {
        const group = { id: role.role_id, count: roleMembers.length };
        groups.push(group);
        allItems.push({ group });

        roleMembers.forEach((m: Member) => {
          allItems.push(formatMemberItem(m));
          placedUserIds.add(m.user.id);
        });
      }

      remainingMembers = others;
    });

    const [onlineLeft, others] = arrayPartition(remainingMembers, (m: Member) => {
      if (placedUserIds.has(m.user.id)) return false;

      const p = globalUtils.getUserPresence(m);
      return p.status !== 'offline' && p.status !== 'invisible';
    });

    if (onlineLeft.length > 0) {
      groups.push({ id: 'online', count: onlineLeft.length });
      allItems.push({ group: { id: 'online', count: onlineLeft.length } });

      onlineLeft.forEach((m: Member) => {
        allItems.push(formatMemberItem(m));
        placedUserIds.add(m.user.id);
      });
    }

    remainingMembers = others;

    const offlineFinal = remainingMembers.filter((m) => !placedUserIds.has(m.user.id));

    if (offlineFinal.length > 0) {
      groups.push({ id: 'offline', count: offlineFinal.length });
      allItems.push({ group: { id: 'offline', count: offlineFinal.length } });

      offlineFinal.forEach((m) => {
        allItems.push(formatMemberItem(m, 'offline'));
        placedUserIds.add(m.user.id);
      });
    }

    const syncOps: MemberListSyncOp[] = ranges.map((range): MemberListSyncOp => {
      const [startIndex, endIndex] = range;

      return {
        op: 'SYNC',
        range,
        items: allItems.slice(startIndex, endIndex + 1),
      };
    });

    return {
      ops: syncOps,
      groups: groups,
      items: allItems,
      count: visibleMembers.length,
    };
  },
  clearGuildSubscriptions: (session: Session, guildId: string) => {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete session.subscriptions[guildId];

    for (const key in session.memberListCache) {
      if (key.startsWith(guildId) || key.includes(guildId)) {
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete session.memberListCache[key];
      }
    }
  },
  handleMembersSync: async (
    session: Session,
    channel: Channel,
    guild_id: string,
    subData: MemberListSubscription,
  ) => {
    const everyoneRole = await prisma.role.findUnique({
      where: {
        role_id: guild_id,
        guild_id: guild_id,
      },
      select: {
        guild: {
          select: {
            roles: true,
          },
        },
        role_id: true,
        color: true,
        guild_id: true,
        hoist: true,
        mentionable: true,
        name: true,
        position: true,
        permissions: true,
      },
    });

    if (!everyoneRole) {
      return;
    }

    const list_id = lazyRequest.getListId(session, everyoneRole.guild_id, channel, {
      id: everyoneRole.role_id,
      color: everyoneRole.color,
      guild_id: everyoneRole.guild_id,
      hoist: everyoneRole.hoist,
      mentionable: everyoneRole.mentionable,
      name: everyoneRole.name,
      position: everyoneRole.position,
      permissions: everyoneRole.permissions,
    });

    const { ops, groups, items, count } = await lazyRequest.computeMemberList(
      everyoneRole.guild_id,
      channel.id,
      subData.ranges,
    );

    const onlineCount = groups
      .filter(
        (g) =>
          g.id === 'online' || everyoneRole.guild.roles.some((r) => r.role_id === g.id && r.hoist),
      )
      .reduce((acc, g) => acc + g.count, 0);

    session.memberListCache[channel.id] = items;

    void session.dispatch('GUILD_MEMBER_LIST_UPDATE', {
      guild_id: everyoneRole.guild_id,
      id: list_id,
      ops: ops,
      groups: groups,
      member_count: count,
      online_count: onlineCount,
    });
  },
  syncMemberList: async (guild_id: string, user_id: string) => {
    await events.syncMemberList(guild_id, user_id);
  },
  syncMemberListFor: async (guild_id: string, user_id: string, sessions: Session[]) => {
    const guild = await GuildService.getById(guild_id);

    if (!guild) return;

    const everyoneRole = await prisma.role.findUnique({
      where: { role_id: guild_id, guild_id: guild_id },
      select: {
        role_id: true,
        color: true,
        guild_id: true,
        hoist: true,
        mentionable: true,
        name: true,
        position: true,
        permissions: true,
      },
    });

    if (!everyoneRole) return;

    const everyone: Role = {
      id: everyoneRole.role_id,
      color: everyoneRole.color,
      guild_id: everyoneRole.guild_id,
      hoist: everyoneRole.hoist,
      mentionable: everyoneRole.mentionable,
      name: everyoneRole.name,
      position: everyoneRole.position,
      permissions: everyoneRole.permissions,
    };
    const syncOnly = !!ctx.config?.instance.flags.includes('SYNC_ONLY');

    const sendUpdates = async (otherSession: Session) => {
      const guildSubs: GuildSubscriptions | undefined = otherSession.subscriptions[guild_id];
      const seenLists = new Set<string>();

      for (const [channelId, subData] of Object.entries(guildSubs ?? {})) {
        const channel = guild.channels.find((c) => c.id === channelId);

        if (!channel) continue;

        const listId = lazyRequest.getListId(otherSession, guild_id, channel, everyone);

        if (seenLists.has(listId)) continue;

        seenLists.add(listId);

        const {
          items: newItems,
          groups,
          count,
        } = await lazyRequest.computeMemberList(guild_id, channelId, subData.ranges);

        const oldItems: MemberListItem[] | undefined = otherSession.memberListCache[channelId];
        let ops = syncOnly || !oldItems ? null : diffForUser(oldItems, newItems, user_id);

        if (ops?.length === 0) {
          otherSession.memberListCache[channelId] = newItems;
          continue;
        }

        ops ??= subData.ranges.map((range): MemberListOp => ({
          op: 'SYNC',
          range,
          items: newItems.slice(range[0], range[1] + 1),
        }));

        otherSession.memberListCache[channelId] = newItems;

        await otherSession.dispatch('GUILD_MEMBER_LIST_UPDATE', {
          guild_id: guild_id,
          id: listId,
          ops: ops,
          groups: groups,
          member_count: count,
          online_count: groups
            .filter((g) => g.id !== 'offline')
            .reduce((acc, g) => acc + g.count, 0),
        });
      }
    };

    await Promise.all(
      sessions.map((otherSession) =>
        queueMemberListWork(otherSession, () => sendUpdates(otherSession)),
      ),
    );
  },
  resyncMemberList: async (guild_id: string) => {
    await events.resyncMemberList(guild_id);
  },
  resyncMemberListFor: async (guild_id: string, sessions: Session[]) => {
    const guild = await GuildService.getById(guild_id);

    if (!guild) return;

    await Promise.all(
      sessions.map((session) =>
        queueMemberListWork(session, async () => {
          const guildSubs: GuildSubscriptions | undefined = session.subscriptions[guild_id];

          for (const [channelId, subData] of Object.entries(guildSubs ?? {})) {
            const channel = guild.channels.find((c) => c.id === channelId);

            if (channel) await lazyRequest.handleMembersSync(session, channel, guild_id, subData);
          }
        }),
      ),
    );
  },
  fire: async (socket: WebSocket, packet: MemberListSubscribePacket) => {
    if (!socket.session) return;

    const { guild_id, channels, members: memberIds } = packet.d;

    if (!guild_id) return;

    if (!(await GuildService.isMemberIn(socket.session.user.id, guild_id))) return;

    if (memberIds && Array.isArray(memberIds) && memberIds.length > 0) {
      const presences = await globalUtils.getGuildPresences(guild_id);

      for (const id of memberIds) {
        const presence = presences.find((p) => p.user.id === id);

        if (presence) {
          void socket.session.dispatch('PRESENCE_UPDATE', {
            ...presence,
            guild_id: guild_id,
          });
        }
      }
    }

    if (channels) {
      const session = socket.session;
      const guild = await GuildService.getById(guild_id);

      await queueMemberListWork(session, async () => {
        session.subscriptions[guild_id] = {};

        for (const [channelId, ranges] of Object.entries(channels)) {
          const channel = guild.channels.find((x) => x.id === channelId);

          if (!channel) continue;

          if (
            !(await permissions.hasChannelPermissionTo(
              channel.id,
              guild.id,
              session.user.id,
              'READ_MESSAGES',
            ))
          ) {
            continue;
          }

          session.subscriptions[guild_id][channelId] = {
            ranges: ranges,
          };

          await lazyRequest.handleMembersSync(session, channel, guild.id, {
            ranges: ranges,
          });
        }
      });
    }
  },
};

export const {
  getSortedList,
  getListId,
  computeMemberList,
  clearGuildSubscriptions,
  handleMembersSync,
  syncMemberList,
  syncMemberListFor,
  fire,
} = lazyRequest;

export default lazyRequest;
