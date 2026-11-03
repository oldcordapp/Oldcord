import ctx from '../context.ts';
import { prisma } from '../prisma.ts';
import type { Account } from '../types/account.ts';
import type { Channel, PermissionOverwrite } from '../types/channel.ts';
import type { Guild } from '../types/guild.ts';
import type { Presence } from '../types/presence.ts';
import { RelationshipType } from '../types/relationship.ts';
import type { Session } from '../types/session.ts';
import { handleMembersSync } from './lazyRequest.js';
import { logText } from './logger.ts';
import permissions, { type PermissionKey } from './permissions.ts';

type MutablePresence = Presence & {
  nick?: string | null;
  roles?: string[];
  game_id?: string | null;
  [key: string]: unknown;
};

function isObjectWithUser(
  val: unknown,
): val is { user: { id: string; [key: string]: unknown }; [key: string]: unknown } {
  return typeof val === 'object' && val !== null && 'user' in val;
}

const dispatcher = {
  dispatchEventTo: async <T>(
    user_id: string,
    type: string,
    payload: T | ((session: Session) => T | Promise<T>),
  ): Promise<boolean> => {
    const sessions = ctx.userSessions.get(user_id);

    if (!sessions?.length) return false;

    for (const session of sessions) {
      const finalPayload: T =
        typeof payload === 'function'
          ? await (payload as (s: typeof session) => T | Promise<T>)(session)
          : payload;

      await session.dispatch(type, finalPayload);
    }

    return true;
  },
  dispatchLogoutTo: (user_id: string): boolean => {
    const sessions = ctx.userSessions.get(user_id);

    if (!sessions?.length) return false;

    for (const session of sessions) {
      session.socket.close(4004, 'Authentication failed');
      session.onClose();
    }

    return true;
  },
  dispatchGuildMemberUpdateToAllTheirGuilds: (user_id: string, new_user: Account): boolean => {
    const sessions = ctx.userSessions.get(user_id);

    if (!sessions?.length) return false;

    for (const session of sessions) {
      session.user = new_user;
      void session.dispatchSelfUpdate();
    }

    return true;
  },
  dispatchEventToAllPerms: async (
    guild_id: string,
    channel_id: string | null,
    permission_check: string,
    type: string,
    payload: unknown,
  ): Promise<boolean> => {
    const guild = await prisma.guild.findUnique({
      where: { id: guild_id },
      select: {
        id: true,
        owner_id: true,
        roles: true,
        members: { select: { user_id: true, roles: true } },
        channels: channel_id ? { where: { id: channel_id } } : true,
      },
    });

    if (!guild || guild.members.length === 0) return false;
    const channel = channel_id ? guild.channels.find((c) => c.id === channel_id) : null;

    for (const member of guild.members) {
      const uSessions = ctx.userSessions.get(member.user_id);
      if (!uSessions) continue;

      for (const uSession of uSessions) {
        if (guild.owner_id !== member.user_id) {
          const guildPermCheck = await permissions.hasGuildPermissionTo(
            guild.id,
            member.user_id,
            permission_check as PermissionKey,
          );
          if (!guildPermCheck) continue;

          if (channel) {
            const channelPermCheck = await permissions.hasChannelPermissionTo(
              channel.id,
              guild.id,
              member.user_id,
              permission_check as PermissionKey,
            );
            if (!channelPermCheck) continue;
          }
        }

        await uSession.dispatch(type, payload);
      }
    }

    logText(`(Event to all perms) -> ${type}`, 'dispatcher');
    return true;
  },
  dispatchEventToFriends: async <T>(
    user_id: string,
    type: string,
    payload: T | ((session: Session) => T | Promise<T>),
  ): Promise<void> => {
    const rows = await prisma.relationship.findMany({
      where: {
        type: RelationshipType.FRIEND,
        OR: [{ user_id_1: user_id }, { user_id_2: user_id }],
      },
      select: { user_id_1: true, user_id_2: true },
    });

    const onlineFriends = rows
      .map((r) => (r.user_id_1 === user_id ? r.user_id_2 : r.user_id_1))
      .filter((id) => (ctx.userSessions.get(id)?.length ?? 0) > 0);

    await Promise.all(onlineFriends.map((id) => dispatcher.dispatchEventTo(id, type, payload)));
  },
  dispatchEventInGuildToThoseSubscribedTo: async <T>(
    guild_id: string,
    type: string,
    payload: T | ((this: Session) => Promise<T | null | undefined> | T | null | undefined),
    ignorePayload = false,
    typeOverride: string | null = null,
  ): Promise<boolean> => {
    const guild = await prisma.guild.findUnique({
      where: { id: guild_id },
      include: { channels: true, members: true },
    });

    if (!guild) return false;

    const activeSessions = [...ctx.userSessions.values()].flat();

    const updatePromises = activeSessions.map(async (session: Session) => {
      const member = await prisma.member.findUnique({
        where: {
          guild_id_user_id: {
            user_id: session.user.id,
            guild_id: guild.id,
          },
        },
        select: { user_id: true },
      });

      const isInGuild = !!member;

      if (!isInGuild) return;

      let finalPayload: unknown = payload;
      let finalType = typeOverride ?? type;

      if (typeof payload === 'function') {
        try {
          const payloadFn = payload as unknown as (this: Session) => Promise<unknown>;
          const result = await payloadFn.call(session);

          if (result === null || result === undefined) return;
          finalPayload = result;

          if (typeof finalPayload === 'object' && finalPayload !== null && 'ops' in finalPayload) {
            finalType = 'GUILD_MEMBER_LIST_UPDATE';
          }
        } catch (err: unknown) {
          const errorMessage = err instanceof Error ? err.message : String(err);

          logText(`Error executing dynamic payload: ${errorMessage}`, 'error');
          return;
        }
      } else if (type === 'PRESENCE_UPDATE' && isObjectWithUser(payload)) {
        const presencePayload = { ...(payload as unknown as MutablePresence) };
        const guildMember = guild.members.find((m) => m.user_id === presencePayload.user.id);

        if (guildMember) {
          presencePayload.nick = guildMember.nick;
          presencePayload.roles = guildMember.roles as unknown as string[];
        }

        const buildDate = session.socket.client_build_date;
        const isLegacyClient =
          buildDate?.getFullYear() === 2015 ||
          (buildDate?.getFullYear() === 2016 && buildDate.getMonth() < 8) ||
          (buildDate?.getFullYear() === 2016 &&
            buildDate.getMonth() === 8 &&
            buildDate.getDate() < 26);

        if (isLegacyClient && typeof presencePayload.status === 'string') {
          const current_status = presencePayload.status.toLowerCase();

          if (['offline', 'invisible'].includes(current_status)) {
            presencePayload.status = 'offline';
          } else if (current_status === 'dnd') {
            presencePayload.status = 'online';
          }

          const gameId = presencePayload.game
            ? (presencePayload.game.application_id ?? presencePayload.game.name)
            : null;

          const legacyPayload = { ...(presencePayload as Record<string, unknown>) };

          delete legacyPayload.game;
          delete legacyPayload.activities;

          finalPayload = {
            ...legacyPayload,
            game_id: gameId,
          };
        } else {
          finalPayload = presencePayload;
        }
      }

      const guildSubs = session.subscriptions[guild.id] ?? {};

      for (const [channelId, subDetails] of Object.entries(guildSubs)) {
        const dbChannel = guild.channels.find((x) => x.id === channelId);

        if (dbChannel) {
          const formattedChannel: Channel = {
            // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment
            ...dbChannel,
            // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment
            type: dbChannel.type,
            topic: dbChannel.topic ?? undefined,
            name: dbChannel.name ?? undefined,
            position: dbChannel.position ?? undefined,
            nsfw: dbChannel.nsfw ?? undefined,
            bitrate: dbChannel.bitrate ?? undefined,
            user_limit: dbChannel.user_limit ?? undefined,
            rate_limit_per_user: dbChannel.rate_limit_per_user ?? undefined,
            permission_overwrites:
              dbChannel.permission_overwrites as unknown as PermissionOverwrite[],
          };

          await handleMembersSync(session, formattedChannel, guild_id, subDetails);
        }
      }

      if (!ignorePayload) {
        await session.dispatch(finalType, finalPayload);
      }
    });

    await Promise.all(updatePromises);

    logText(`(Subscription event in ${guild.id}) -> ${type}`, 'dispatcher');

    return true;
  },
  dispatchEventInGuild: async <T>(
    guild_id: string,
    type: string,
    payload: T | ((this: Session) => Promise<T | null | undefined> | T | null | undefined),
  ): Promise<boolean> => {
    const guildMembers = await prisma.member.findMany({
      where: { guild_id },
      select: { user_id: true },
    });

    if (guildMembers.length === 0) return false;

    const dispatchPromises = guildMembers.map(async (member) => {
      const uSessions = ctx.userSessions.get(member.user_id);

      if (!uSessions || uSessions.length === 0) {
        return;
      }

      for (const session of uSessions) {
        let finalPayload: unknown = typeof payload === 'function' ? null : { ...payload };

        if (typeof payload === 'function') {
          try {
            const payloadFn = payload as unknown as (this: Session) => Promise<unknown>;
            const result = await payloadFn.call(session);

            if (result === null || result === undefined) continue;

            finalPayload = result;
          } catch (err: unknown) {
            const errorMessage = err instanceof Error ? err.message : String(err);

            logText(`Error executing dynamic payload: ${errorMessage}`, 'error');
            continue;
          }
        }

        if (type === 'PRESENCE_UPDATE' && isObjectWithUser(finalPayload)) {
          const presencePayload = { ...(finalPayload as MutablePresence) };
          const buildDate = session.socket.client_build_date;

          const isLegacyClient =
            buildDate?.getFullYear() === 2015 ||
            (buildDate?.getFullYear() === 2016 && buildDate.getMonth() < 8) ||
            (buildDate?.getFullYear() === 2016 &&
              buildDate.getMonth() === 8 &&
              buildDate.getDate() < 26);

          if (isLegacyClient && typeof presencePayload.status === 'string') {
            const current_status = presencePayload.status.toLowerCase();

            if (['offline', 'invisible'].includes(current_status)) {
              presencePayload.status = 'offline';
            } else if (current_status === 'dnd') {
              presencePayload.status = 'online';
            }

            const gameId = presencePayload.game
              ? (presencePayload.game.application_id ?? presencePayload.game.name)
              : null;

            const legacyPayload = { ...(presencePayload as Record<string, unknown>) };

            delete legacyPayload.game;
            delete legacyPayload.activities;

            finalPayload = {
              ...legacyPayload,
              game_id: gameId,
            };
          } else {
            finalPayload = presencePayload;
          }
        }

        await session.dispatch(type, finalPayload);
      }
    });

    await Promise.all(dispatchPromises);

    logText(`(Event in guild) -> ${type}`, 'dispatcher');

    return true;
  },
  dispatchEventInPrivateChannel: async (
    channel_id: string,
    type: string,
    payload: unknown,
  ): Promise<boolean> => {
    const channel = await prisma.channel.findUnique({
      where: { id: channel_id },
      select: { recipients: { select: { id: true } } },
    });

    if (!channel?.recipients) return false;

    for (const recipient of channel.recipients) {
      const uSessions = ctx.userSessions.get(recipient.id);

      if (!uSessions || uSessions.length === 0) continue;

      for (const session of uSessions) {
        await session.dispatch(type, payload);
      }
    }

    logText(`(Event in group/dm channel) -> ${type}`, 'dispatcher');

    return true;
  },
  dispatchEventInChannel: async <T>(
    guild_id: string,
    channel_id: string,
    type: string,
    payload: T | ((session: Session, guild: Guild) => T | Promise<T>),
  ): Promise<boolean> => {
    const guild = await prisma.guild.findUnique({
      where: { id: guild_id },
      select: {
        id: true,
        owner_id: true,
        roles: true,
        members: { select: { user_id: true, roles: true } },
        channels: { where: { id: channel_id } },
      },
    });

    if (!guild) return false;

    const channel = guild.channels.find((x) => x.id === channel_id);

    if (channel == null) return false;

    for (const member of guild.members) {
      const uSessions = ctx.userSessions.get(member.user_id);
      if (!uSessions) continue;

      const hasAccess = await permissions.hasChannelPermissionTo(
        channel.id,
        guild.id,
        member.user_id,
        'READ_MESSAGES',
      );
      if (!hasAccess) continue;

      for (const session of uSessions) {
        const finalPayload: T =
          typeof payload === 'function'
            ? await (payload as (s: typeof session, g: typeof guild) => T | Promise<T>)(
                session,
                guild,
              )
            : payload;

        await session.dispatch(type, finalPayload);
      }
    }

    logText(`(Event in channel) -> ${type}`, 'dispatcher');

    return true;
  },
};

export const {
  dispatchEventTo,
  dispatchLogoutTo,
  dispatchGuildMemberUpdateToAllTheirGuilds,
  dispatchEventToAllPerms,
  dispatchEventInGuildToThoseSubscribedTo,
  dispatchEventInGuild,
  dispatchEventInPrivateChannel,
  dispatchEventInChannel,
} = dispatcher;

export default dispatcher;
