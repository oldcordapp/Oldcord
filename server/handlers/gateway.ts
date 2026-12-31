/* eslint-disable @typescript-eslint/no-unnecessary-condition */
/* eslint-disable @typescript-eslint/no-base-to-string */
import type WebSocket from 'ws';

import { ChannelService } from '../api/services/channelService.ts';
import { events } from '../bus/publish.ts';
import { clusterVoice } from '../bus/voice.ts';
import ctx from '../context.ts';
import globalUtils from '../helpers/globalutils.ts';
import lazyRequest from '../helpers/lazyRequest.ts';
import { logText } from '../helpers/logger.ts';
import permissions from '../helpers/permissions.ts';
import session from '../helpers/session.js';
import { prisma } from '../prisma.ts';
import type { Account, AccountSettings, GuildSettings } from '../types/account.ts';
import { ChannelType } from '../types/channel.ts';
import {
  type GatewayHeartbeatPacket,
  type GatewayIdentifyPacket,
  type GatewayLazyFetchPacket,
  type GatewayMemberChunksPacket,
  GatewayOpcode,
  type GatewayPresencePacket,
  type GatewayResumePacket,
  type GatewayVoiceStatePacket,
} from '../types/gateway.ts';
import { type Guild, GuildVerificationLevel } from '../types/guild.ts';
import type { Member } from '../types/member.ts';
import type { Activity, Game, Presence, StatusType } from '../types/presence.ts';
import type { User } from '../types/user.ts';

interface GuildMembersChunkData {
  guild_id: string | string[];
  query?: string;
  limit?: number;
  presences?: boolean;
  user_ids?: string | string[];
  nonce?: string;
}

interface GuildMembersChunkPacket {
  d: GuildMembersChunkData;
}

interface PresenceObject {
  user: { id: string };
  status: string;
  activities: unknown[];
  game: Game | null;
}

async function handleIdentify(socket: WebSocket, packet: GatewayIdentifyPacket) {
  const { token, intents, presence } = packet.d;

  if (socket.session?.user) {
    socket.close(4005, 'You have already identified.');
    return;
  }

  const dbUser = await prisma.user.findUnique({
    where: {
      token: token,
    },
    select: {
      id: true,
      email: true,
      username: true,
      discriminator: true,
      avatar: true,
      premium: true,
      flags: true,
      bot: true,
      settings: true,
      disabled_until: true,
      verified: true,
      claimed: true,
      mfa_enabled: true,
      created_at: true,
      guild_settings: true,
    },
  });

  if (!dbUser || dbUser.disabled_until) {
    socket.close(4004, 'Authentication failed');
    return;
  }

  const user: Account = {
    ...dbUser,
    email: dbUser.email ?? '',
    username: dbUser.username,
    discriminator: dbUser.discriminator,
    avatar: dbUser.avatar ?? null,
    bot: !!dbUser.bot,
    premium: dbUser.premium,
    verified: dbUser.verified,
    claimed: dbUser.claimed,
    mfa_enabled: dbUser.mfa_enabled,
    flags: dbUser.flags,
    settings: dbUser.settings as AccountSettings,
    guild_settings: dbUser.guild_settings as unknown as GuildSettings[],
    created_at: dbUser.created_at,
    disabled_until: dbUser.disabled_until,
  };

  ctx.gateway?.debug(`Client identified: ${user.username} (${user.id})`);

  if (intents != null) {
    ctx.gatewayIntentMap.set(user.id, intents);
  } else {
    ctx.gatewayIntentMap.delete(user.id);
  }

  // Closed while we were looking the user up, its close event already ran without a session
  if (socket.readyState !== socket.OPEN) return;

  const savedStatus = user.bot ? 'online' : (user.settings.status ?? 'online');
  const finalStatus = presence?.status === savedStatus ? presence.status : savedStatus;

  socket.user_id = user.id;
  socket.session = new session(
    globalUtils.generateString(16),
    socket,
    user, //move to user_id here
    token,
    false,
    {
      game: null,
      status: finalStatus,
      activities: [],
      user: globalUtils.miniUserObject(user),
    } as Presence,
    'gateway',
    undefined,
    undefined,
    socket.apiVersion,
    socket.client_build_date ?? null,
  );

  socket.session.start();
  await socket.session.prepareReady();

  if (socket.readyState !== socket.OPEN) {
    // handleClientClose already did this if the socket closed after the session was attached
    if (!socket.session.dead) socket.session.onClose();
    return;
  }

  await socket.session.updatePresence(finalStatus, null, false, true);

  await prisma.user.update({
    where: { id: user.id },
    data: { last_seen_at: new Date().toISOString() },
  });
}

function handleHeartbeat(socket: WebSocket, packet: GatewayHeartbeatPacket) {
  if (!socket.hb) return;

  socket.hb.reset();
  socket.hb.acknowledge(packet.d ?? 0);
}

async function handlePresence(socket: WebSocket, packet: GatewayPresencePacket) {
  if (!socket.session.id || !socket.user_id) {
    socket.close(4003, 'Not authenticated');
    return;
  }

  const allSessions = ctx.userSessions.get(socket.user_id);

  if (!allSessions?.length) return;

  const { d } = packet;
  const isLegacy = socket.client_build?.includes('2015');

  let gameField: Game | null = null;

  if (isLegacy && d.game_id) {
    gameField = { name: 'Legacy Game', type: 0, application_id: d.game_id, url: null }; //to-do figure out twitch streaming here
  } else if (d.game) {
    gameField = d.game;
  } else if (d.activities && d.activities.length > 0) {
    gameField = d.activities[0];
  }

  const activitiesField: Activity[] =
    d.activities && d.activities.length > 0 ? d.activities : gameField ? [gameField] : [];

  if (!gameField && activitiesField.length > 0) {
    gameField = activitiesField[0];
  }

  const hasStatus = typeof d.status === 'string';
  let setStatusTo = hasStatus ? d.status?.toLowerCase() : 'online';

  const isIdleRequested = hasStatus
    ? setStatusTo === 'idle' || (setStatusTo === 'online' && (d.since ?? 0) > 0)
    : d.idle_since != null;

  // Idle from inactivity is temporary, saving it would make it the user's chosen status so we're not going to do that.
  const isAutoIdle = isIdleRequested && (hasStatus ? (d.since ?? 0) > 0 : true);

  if (isIdleRequested) {
    setStatusTo = 'idle';
  }

  socket.session.last_idle = isIdleRequested ? Date.now() : 0;

  for (const session of allSessions) {
    if (session.id !== socket.session.id) {
      session.presence.status = setStatusTo as StatusType;
      session.presence.game = gameField;
      session.presence.activities = activitiesField;
      session.last_idle = socket.session.last_idle;
    }
  }

  //Legacy clients send idle_since: number, game: null when idling. so just assume they are trying to idle instead.

  await socket.session.updatePresence(setStatusTo ?? 'idle', gameField, !isAutoIdle, false);
}

function checkVerification(
  guild: Omit<Pick<Guild, 'owner_id' | 'verification_level'>, 'verification_level'> & {
    verification_level: number | null;
  },
  member: Pick<Member, 'roles' | 'joined_at'> & { joined_at: string | null },
  user: Pick<Account, 'id'> & {
    verified: boolean | null;
    mfa_enabled: boolean | null;
    created_at: string | null;
  },
): { canAction: boolean; error?: string } {
  const hasRoles = Array.isArray(member.roles) && member.roles.length > 0;
  const isOwner = guild.owner_id === user.id;
  const bypass = isOwner || hasRoles;

  const verificationLevel = guild.verification_level ?? GuildVerificationLevel.None;

  if (verificationLevel === 0 || bypass) return { canAction: true };

  const now = Date.now();
  const accountAge = user.created_at ? now - Date.parse(user.created_at) : 0;
  const memberAge = member.joined_at ? now - Date.parse(member.joined_at) : 0;

  // Use boolean checks with fallbacks for null values
  if (verificationLevel >= 1 && !user.verified)
    return { canAction: false, error: 'You must verify your email.' };
  if (verificationLevel >= 2 && accountAge < 5 * 60 * 1000)
    return { canAction: false, error: 'Account too new.' };
  if (verificationLevel >= 3 && memberAge < 10 * 60 * 1000)
    return { canAction: false, error: 'Member age too low.' };
  if (verificationLevel >= 4 && !user.mfa_enabled)
    return { canAction: false, error: 'Phone verification required.' };

  return { canAction: true };
}

async function resolveVoiceChannelAccess(
  userId: string,
  channelId: string,
): Promise<{ guildId: string | null } | null> {
  const channel = await prisma.channel.findUnique({
    where: { id: channelId },
    select: { id: true, type: true, guild_id: true, user_limit: true },
  });

  if (!channel) return null;

  const guildId = channel.guild_id;

  if (guildId) {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison
    if (channel.type !== ChannelType.VOICE) return null;

    const member = await prisma.member.findUnique({
      where: { guild_id_user_id: { guild_id: guildId, user_id: userId } },
      select: { user_id: true },
    });

    if (!member) return null;

    const can = (key: 'READ_MESSAGES' | 'CONNECT' | 'MOVE_MEMBERS') =>
      permissions.hasChannelPermissionTo(channel.id, guildId, userId, key);

    if (!(await can('READ_MESSAGES')) || !(await can('CONNECT'))) return null;

    if (channel.user_limit && channel.user_limit > 0) {
      const inChannel = (ctx.guild_voice_states.get(guildId) ?? []).filter(
        (s) => s.channel_id === channel.id && s.user_id !== userId,
      ).length;

      if (inChannel >= channel.user_limit && !(await can('MOVE_MEMBERS'))) return null;
    }

    return { guildId };
  }

  // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison
  if (channel.type !== ChannelType.DM && channel.type !== ChannelType.GROUPDM) return null;

  const privateChannel = await ChannelService.getChannelById(channel.id);

  if (!privateChannel?.recipients?.some((r) => r.id === userId)) return null;

  return { guildId: null };
}

async function handleVoiceState(socket: WebSocket, packet: GatewayVoiceStatePacket) {
  // eslint-disable-next-line prefer-const
  let { channel_id, self_mute, self_deaf, self_video } = packet.d;
  let guild_id: string | null | undefined = packet.d.guild_id;
  const { user_id, session } = socket;

  if (!session) {
    socket.close(4003, 'Not authenticated');
    return;
  }

  guild_id = guild_id ?? socket.current_guild_id;

  if (channel_id === undefined) {
    channel_id = session.channel_id ?? null;
  }

  let callContextId = guild_id ?? channel_id;

  if (channel_id === null) {
    const targetContextId = callContextId ?? socket.current_guild_id;
    if (targetContextId && user_id) {
      const removed = await clusterVoice.remove(targetContextId, user_id);

      //current_guild_id holds the channel id during DM calls, so guild_id can't be trusted here
      if (removed) guild_id = removed.guild_id;

      // Dispatch event appropriately depending on whether it's a guild or DM channel
      if (guild_id) {
        await events.toGuild(guild_id, 'VOICE_STATE_UPDATE', {
          channel_id: null,
          guild_id: guild_id,
          user_id: user_id,
          session_id: session.id,
          deaf: false,
          mute: false,
          self_deaf: false,
          self_mute: false,
          self_video: false,
          suppress: false,
        });
      } else {
        await events.toPrivateChannel(targetContextId, 'VOICE_STATE_UPDATE', {
          channel_id: null,
          guild_id: null,
          user_id: user_id,
          session_id: session.id,
          deaf: false,
          mute: false,
          self_deaf: false,
          self_mute: false,
          self_video: false,
          suppress: false,
        });
      }

      socket.current_guild_id = null;
      socket.inCall = false;
      session.channel_id = '0';
    }

    return;
  }

  const access = await resolveVoiceChannelAccess(session.user.id, channel_id);

  if (!access) {
    void session.dispatch('VOICE_STATE_UPDATE', {
      guild_id: guild_id ?? null,
      channel_id: null,
      user_id: session.user.id,
      session_id: session.id,
    });
    return;
  }

  guild_id = access.guildId;
  callContextId = guild_id ?? channel_id;

  session.guild_id = guild_id ?? '0';

  session.channel_id = channel_id ?? '0';

  socket.current_guild_id ??= guild_id ?? channel_id;

  if (session.channel_id != '0') {
    const channel = await prisma.channel.findUnique({
      where: {
        id: session.channel_id,
      },
      select: {
        type: true,
        user_limit: true,
        guild: {
          select: {
            verification_level: true,
            owner_id: true,
            id: true,
          },
        },
      },
    });

    // Only check guild verification if it's a guild channel
    if (channel?.guild?.verification_level && channel.guild.verification_level > 0) {
      const memberData = await prisma.member.findUnique({
        where: {
          guild_id_user_id: {
            guild_id: channel.guild.id,
            user_id: socket.user_id,
          },
        },
        select: {
          joined_at: true,
          roles: true,
          user: {
            select: {
              id: true,
              verified: true,
              mfa_enabled: true,
              created_at: true,
            },
          },
        },
      });

      if (!memberData?.user) {
        return;
      }

      const verif = checkVerification(
        channel.guild,
        {
          ...memberData,
          roles: memberData.roles as unknown as string[],
        },
        memberData.user,
      );

      if (!verif.canAction) {
        void socket.session.dispatch('VOICE_STATE_UPDATE', {
          guild_id: guild_id,
          channel_id: null,
          user_id: user_id,
          session_id: socket.session.id,
        });
        return;
      }
    }
  }

  if (callContextId) {
    let existingState = clusterVoice.find(callContextId, socket.user_id);

    if (existingState) {
      existingState.session_id = socket.session.id;
      existingState.channel_id = channel_id;
      existingState.guild_id = guild_id ?? null;

      if (self_mute !== undefined) existingState.self_mute = self_mute;

      if (self_deaf !== undefined) existingState.self_deaf = self_deaf;

      if (self_video !== undefined) existingState.self_video = self_video;
    } else {
      existingState = {
        user_id: user_id,
        session_id: socket.session.id,
        guild_id: guild_id ?? null,
        channel_id: channel_id,
        mute: false,
        deaf: false,

        self_deaf: self_deaf ?? false,

        self_mute: self_mute ?? false,
        self_video: self_video ?? false,
        suppress: false,
      };
    }

    await clusterVoice.set(callContextId, existingState);

    const voiceStatePayload = {
      channel_id: channel_id,
      guild_id: guild_id ?? null,
      user_id: user_id,
      session_id: socket.session.id,
      deaf: existingState.deaf,
      mute: existingState.mute,
      self_deaf: existingState.self_deaf,
      self_mute: existingState.self_mute,
      self_video: existingState.self_video,
      suppress: existingState.suppress,
    };

    if (guild_id) {
      await events.toGuild(guild_id, 'VOICE_STATE_UPDATE', voiceStatePayload);
    } else {
      await events.toPrivateChannel(channel_id, 'VOICE_STATE_UPDATE', voiceStatePayload);
    }
  }

  if (!socket.inCall && callContextId) {
    const url = globalUtils.generateRTCServerURL();

    if (url === '') {
      logText(
        'Voice: signaling_server_url is empty in config, not sending VOICE_SERVER_UPDATE.',
        'warn',
      );
      return;
    }

    const token = globalUtils.generateString(30);

    const internalUrl = globalUtils.generateRTCInternalURL();

    let output: Response;

    try {
      output = await fetch(`http://${internalUrl}/internal/sync`, {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${process.env.RTC_SECRET_KEY ?? 'CHANGEME'}`,
        },
        body: JSON.stringify({
          user_id: socket.session.user.id,
          server_id: guild_id ?? channel_id, //When you're dm calling someone you don't have a guild id lol
          channel_id: channel_id,
          session_id: session.id,
          token: token,
        }),
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
    } catch (error) {
      const reason = error instanceof Error ? String(error.cause ?? error.message) : String(error);

      logText(`Voice: could not reach the signaling server at ${internalUrl} (${reason})`, 'error');
      return;
    }

    if (!output.ok) {
      logText(`Voice: signaling server rejected the sync (${output.status.toString()})`, 'error');
      return;
    }

    void socket.session.dispatch('VOICE_SERVER_UPDATE', {
      token: token,
      guild_id: guild_id ?? null,
      channel_id: channel_id,
      endpoint: url,
    });

    socket.inCall = true;
  }
}

async function getGuildMembersAndPresences(
  guild_id: string,
): Promise<{ members: Member[]; presences: Presence[] }> {
  try {
    const guild = await prisma.guild.findUnique({
      where: { id: guild_id },
      select: {
        roles: { select: { role_id: true } },
      },
    });

    if (!guild) {
      return {
        members: [],
        presences: [],
      };
    }

    const memberRows = await prisma.member.findMany({
      where: { guild_id: guild_id },
      include: { user: true },
    });

    const members: Member[] = [];
    const presences: Presence[] = [];

    let offlineCount = 0;

    const validRoleIds = new Set(guild.roles.map((r) => r.role_id));

    for (const row of memberRows) {
      const member_roles = (row.roles as string[]).filter((id) => validRoleIds.has(id));
      const member = {
        user: globalUtils.miniUserObject(row.user as User),
        nick: row.nick,
        deaf: row.deaf,
        mute: row.mute,
        roles: member_roles,
        joined_at: row.joined_at,
        id: row.user.id,
      };

      const sessions = ctx.userSessions.get(row.user_id);

      let presence: Presence | null = null;

      if (sessions && sessions.length > 0) {
        presence = sessions[sessions.length - 1].presence;
      } else {
        presence = {
          status: 'offline',
          activities: [],
          user: member.user,
        };
      }

      const isOnline = ['online', 'idle', 'dnd'].includes(presence.status);

      if (isOnline) {
        members.push(member);
        presences.push(presence);
      } else if (offlineCount < 1000) {
        offlineCount++;
        members.push(member);
        presences.push(presence);
      }
    }

    return {
      members: members,
      presences: presences,
    };
  } catch (error) {
    logText(error, 'error');
    return { members: [], presences: [] };
  }
}

async function handleOp12GetGuildMembersAndPresences(
  socket: WebSocket,
  packet: GatewayLazyFetchPacket,
) {
  const { user_id, session } = socket;
  const requested_guild_ids = packet.d;

  if (!session.id || !requested_guild_ids.length) return;

  const valid_guilds = await prisma.guild.findMany({
    where: {
      id: { in: requested_guild_ids },
      members: {
        some: {
          user_id: user_id,
        },
      },
    },
    select: {
      id: true,
    },
  });

  const authorized_ids = valid_guilds.map((g) => g.id);

  for (const guild_id of authorized_ids) {
    const op12 = await getGuildMembersAndPresences(guild_id);

    void socket.session.dispatch('GUILD_SYNC', {
      id: guild_id,
      presences: op12.presences,
      members: op12.members,
    });
  }
}

async function handleOp8GuildMemberChunks(
  socket: WebSocket,
  packet: GuildMembersChunkPacket,
): Promise<void> {
  if (!socket.session.id) return;

  const { guild_id, query = '', limit, presences: includePresences, user_ids, nonce } = packet.d;
  const fixedGuild_id: string = Array.isArray(guild_id) ? guild_id[0] : guild_id;

  const isMember = await prisma.member.findFirst({
    where: { guild_id: fixedGuild_id, user_id: socket.session.user.id },
  });

  if (!isMember) return;

  const requestedIds = Array.isArray(user_ids) ? user_ids : user_ids != null ? [user_ids] : [];
  const targetedIds = requestedIds.slice(0, 100);
  const effectiveLimit = limit && limit > 0 ? Math.min(limit, 1000) : 1000;

  const memberRows =
    targetedIds.length > 0
      ? await prisma.member.findMany({
          where: { guild_id: fixedGuild_id, user_id: { in: targetedIds } },
          include: { user: true },
        })
      : await prisma.member.findMany({
          where: {
            guild_id: fixedGuild_id,
            OR: [
              { user: { username: { startsWith: query, mode: 'insensitive' } } },
              { nick: { startsWith: query, mode: 'insensitive' } },
            ],
          },
          take: effectiveLimit,
          include: { user: true },
        });

  const notFound =
    targetedIds.length > 0
      ? targetedIds.filter((id) => !memberRows.some((row) => row.user.id === id))
      : [];

  const members: unknown[] = [];
  const presences: PresenceObject[] = [];

  memberRows.forEach((row) => {
    const formattedMember = {
      user: {
        username: row.user.username,
        discriminator: row.user.discriminator,
        id: row.user.id,
        avatar: row.user.avatar,
        bot: row.user.bot,
        flags: row.user.flags,
        premium: true,
      },
      nick: row.nick,
      roles: Array.isArray(row.roles) ? (row.roles as string[]) : [],
      joined_at: row.joined_at,
      deaf: row.deaf || false,
      mute: row.mute || false,
    };

    members.push(formattedMember);

    if (includePresences) {
      const userSessions = ctx.userSessions.get(row.user.id);

      let presence: PresenceObject = {
        user: { id: row.user.id },
        status: 'offline',
        activities: [],
        game: null,
      };

      if (userSessions && userSessions.length > 0) {
        const lastSession = userSessions[userSessions.length - 1];

        presence = {
          user: { id: row.user.id },
          status: lastSession.presence.status,
          activities: lastSession.presence.activities,
          game: lastSession.presence.game ?? null,
        };
      }
      presences.push(presence);
    }
  });

  const chunkSize = 1000;
  const chunkCount = Math.max(1, Math.ceil(members.length / chunkSize));

  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex++) {
    const chunkPayload: Record<string, unknown> = {
      guild_id: fixedGuild_id,
      members: members.slice(chunkIndex * chunkSize, (chunkIndex + 1) * chunkSize),
      chunk_index: chunkIndex,
      chunk_count: chunkCount,
      presences: includePresences
        ? presences.slice(chunkIndex * chunkSize, (chunkIndex + 1) * chunkSize)
        : [],
    };

    if (chunkIndex === 0 && notFound.length > 0) chunkPayload.not_found = notFound;
    if (nonce != null) chunkPayload.nonce = nonce;

    void socket.session.dispatch('GUILD_MEMBERS_CHUNK', chunkPayload);
  }
}

async function handleOp14GetGuildMemberChunks(
  socket: WebSocket,
  packet: GatewayMemberChunksPacket,
) {
  //This new rewritten code was mainly inspired by spacebar if you couldn't tell since their OP 14 is more stable than ours at the moment.
  //TO-DO: add support for shit like INSERT and whatnot (hell)

  await lazyRequest.fire(socket, packet);
}

async function handleResume(socket: WebSocket, packet: GatewayResumePacket) {
  const token = packet.d.token;
  const session_id = packet.d.session_id;

  if (!token || !session_id) {
    socket.close(4000, 'Invalid payload');
    return;
  }

  if (socket.session || socket.resumed) {
    socket.close(4005, 'Cannot resume at this time');
    return;
  }

  socket.resumed = true;

  const session2 = ctx.sessions.get(session_id);

  if (!session2) {
    socket.send(
      JSON.stringify({
        op: GatewayOpcode.INVALID_SESSION,
        d: false,
      }),
    );

    socket.close(4009, 'Session invalidated');
    return;
  }

  const user = await prisma.user.findUnique({
    where: {
      token: token,
    },
    select: {
      disabled_until: true,
      username: true,
      discriminator: true,
      avatar: true,
      premium: true,
      flags: true,
      id: true,
      bot: true,
      settings: true,
      email: true,
    },
  });

  if (!user || user.disabled_until) {
    socket.close(4004, 'Authentication failed');
    return;
  }

  socket.user_id = user.id;

  if (session2.user.id !== socket.user_id) {
    socket.close(4004, 'Authentication failed');
    return;
  }

  if (session2.seq < packet.d.seq) {
    socket.close(4007, 'Invalid seq');
    return;
  }

  if (session2.eventsBuffer.find((x) => x.seq == packet.d.seq)) {
    await prisma.user.update({
      where: { id: user.id },
      data: { last_seen_at: new Date().toISOString() },
    });

    if (socket.readyState !== socket.OPEN) return;

    // terminate() may have run during the awaits above, leaving session2 unregistered
    if (ctx.sessions.get(session_id) !== session2) {
      socket.send(JSON.stringify({ op: GatewayOpcode.INVALID_SESSION, d: false }));
      socket.close(4009, 'Session invalidated');
      return;
    }

    const previous = session2.socket;

    socket.session = session2;
    session2.resume(packet.d.seq, socket);

    if (previous !== socket && previous.readyState === previous.OPEN) {
      previous.close(4009, 'Session resumed elsewhere');
    }

    return;
  } else {
    socket.send(
      JSON.stringify({
        op: GatewayOpcode.INVALID_SESSION,
        d: false,
      }),
    );

    setTimeout(() => {
      try {
        socket.close(4000, 'Session invalidated');
      } catch {
        //Shut up eslint
      }
    }, 500);
    return;
  }
}

type GatewayHandler = (socket: WebSocket, packet: never) => Promise<void> | void;

const gatewayHandlers: Record<number, GatewayHandler> = {
  [GatewayOpcode.IDENTIFY]: handleIdentify,
  [GatewayOpcode.HEARTBEAT]: handleHeartbeat,
  [GatewayOpcode.PRESENCE_UPDATE]: handlePresence,
  [GatewayOpcode.VOICE_STATE_UPDATE]: handleVoiceState,
  [GatewayOpcode.LAZY_UPDATE]: handleOp12GetGuildMembersAndPresences,
  [GatewayOpcode.REQUEST_GUILD_MEMBERS]: handleOp8GuildMemberChunks,
  [GatewayOpcode.GUILD_SUBSCRIPTIONS]: handleOp14GetGuildMemberChunks,
  [GatewayOpcode.RESUME]: handleResume,
};

export { gatewayHandlers };
