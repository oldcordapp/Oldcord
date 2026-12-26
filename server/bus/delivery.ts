/* eslint-disable @typescript-eslint/no-unnecessary-condition */
import globalUtils from '../helpers/globalutils.ts';
import permissions from '../helpers/permissions.ts';
import type { Channel } from '../types/channel.ts';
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
};

type VariantTransform = (session: Session, data: unknown) => unknown;

/** Implementations for each Variant in types.ts. Runs once per receiving session. */
const variants: Record<Variant, VariantTransform> = {
  // The recipient is always session.user, which matches every old call site
  // (DM opener, group DM recipient, or guild member, where user doesn't matter).
  personalizeChannel: (session, data) =>
    globalUtils.personalizeChannelObject(session.socket, data as Channel, session.user),
};

export async function deliverLocally(event: BusEvent): Promise<void> {
  const { audience } = event;

  switch (audience.kind) {
    case 'user': {
      const sessions = sessionIndex.sessionsForUser(audience.userId);
      const control = controlHandlers[event.type];

      if (control) {
        await control(sessions, event);
        return;
      }

      await dispatchAll(sessions, event);
      return;
    }
    case 'guild': {
      await dispatchAll(sessionIndex.sessionsForGuild(audience.guildId), event);
      return;
    }
    case 'channel': {
      const byUser = groupByUser(sessionIndex.sessionsForGuild(audience.guildId));

      await Promise.all(
        [...byUser].map(async ([userId, sessions]) => {
          const allowed = await permissions.hasChannelPermissionTo(
            audience.channelId,
            audience.guildId,
            userId,
            audience.permission,
          );

          if (allowed) await dispatchAll(sessions, event);
        }),
      );
      return;
    }
  }
}

async function dispatchAll(sessions: Session[], event: BusEvent) {
  const transform = event.variant ? variants[event.variant] : null;

  await Promise.all(
    sessions.map((session) =>
      session.dispatch(event.type, transform ? transform(session, event.data) : event.data),
    ),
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
