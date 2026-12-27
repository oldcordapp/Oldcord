/* eslint-disable @typescript-eslint/no-unnecessary-condition */
import globalUtils from '../helpers/globalutils.ts';
import lazyRequest from '../helpers/lazyRequest.ts';
import permissions from '../helpers/permissions.ts';
import type { Channel } from '../types/channel.ts';
import type { Message } from '../types/message.ts';
import type { Session } from '../types/session.ts';
import { sessionIndex } from './sessionIndex.ts';
import { type BusEvent, CONTROL, type Variant } from './types.ts';

type ControlHandler = (sessions: Session[], event: BusEvent) => void | Promise<void>;

const controlHandlers: Record<string, ControlHandler> = {
  [CONTROL.LOGOUT]: (sessions) => {
    for (const session of sessions) {
      session.socket?.close(4004, 'Authentication failed');
      session.onClose();
    }
  },
  [CONTROL.SYNC_MEMBER_LIST]: async (sessions, event) => {
    if (event.audience.kind !== 'guild') return;

    const { userId } = event.data as { userId: string };

    await lazyRequest.syncMemberListFor(event.audience.guildId, userId, sessions);
  },
  [CONTROL.RESYNC_MEMBER_LIST]: async (sessions, event) => {
    if (event.audience.kind !== 'guild') return;

    await lazyRequest.resyncMemberListFor(event.audience.guildId, sessions);
  },
};

type VariantTransform = (session: Session, data: unknown) => unknown;

const variants: Record<Variant, VariantTransform> = {
  personalizeChannel: (session, data) =>
    globalUtils.personalizeChannelObject(session.socket, data as Channel, session.user),

  personalizeGuild: (session, data) => {
    const guild = data as { channels: { type: number | string }[] };

    return {
      ...guild,
      channels: guild.channels.map((channel) => ({
        ...channel,
        type: session.socket.channel_types_are_ints
          ? channel.type
          : globalUtils.channelTypeToString(channel.type as number),
      })),
    };
  },

  personalizeMessage: (session, data) => {
    const { message, guild_name } = data as { message: Message | null; guild_name?: string };

    if (!message) return null;

    return globalUtils.personalizeMessageObject(
      { ...message },
      guild_name,
      session.socket.client_build_date ?? new Date(2017, 9, 30),
    );
  },
};

export async function deliverLocally(event: BusEvent): Promise<void> {
  const { audience } = event;

  switch (audience.kind) {
    case 'user':
    case 'guild': {
      const sessions =
        audience.kind === 'user'
          ? sessionIndex.sessionsForUser(audience.userId)
          : sessionIndex.sessionsForGuild(audience.guildId);
      const control = controlHandlers[event.type];

      if (control) {
        await control(sessions, event);
        return;
      }

      await dispatchAll(sessions, event);
      return;
    }
    case 'channel': {
      await dispatchToAllowed(audience.guildId, event, (userId) =>
        permissions.hasChannelPermissionTo(
          audience.channelId,
          audience.guildId,
          userId,
          audience.permission,
        ),
      );
      return;
    }
    case 'permission': {
      await dispatchToAllowed(audience.guildId, event, async (userId) => {
        if (
          !(await permissions.hasGuildPermissionTo(audience.guildId, userId, audience.permission))
        ) {
          return false;
        }

        return (
          !audience.channelId ||
          permissions.hasChannelPermissionTo(
            audience.channelId,
            audience.guildId,
            userId,
            audience.permission,
          )
        );
      });
      return;
    }
    case 'cluster':
      return;
  }
}

async function dispatchToAllowed(
  guildId: string,
  event: BusEvent,
  isAllowed: (userId: string) => Promise<boolean>,
) {
  const byUser = groupByUser(sessionIndex.sessionsForGuild(guildId));

  await Promise.all(
    [...byUser].map(async ([userId, sessions]) => {
      if (await isAllowed(userId)) await dispatchAll(sessions, event);
    }),
  );
}

async function dispatchAll(sessions: Session[], event: BusEvent) {
  const transform = event.variant ? variants[event.variant] : null;

  await Promise.all(
    sessions.map(async (session) => {
      const data = transform ? await transform(session, event.data) : event.data;

      if (transform && (data === null || data === undefined)) return;

      await session.dispatch(event.type, data);
    }),
  );
}

function groupByUser(sessions: Session[]): Map<string, Session[]> {
  const byUser = new Map<string, Session[]>();

  for (const session of sessions) {
    const list = byUser.get(session.user.id);

    if (list) list.push(session);
    else byUser.set(session.user.id, [session]);
  }

  return byUser;
}
