import { randomUUID } from 'node:crypto';

import ctx from '../context.ts';
import type { PermissionKey } from '../helpers/permissions.ts';
import { prisma } from '../prisma.ts';
import { type Audience, type BusEvent, CONTROL, subjects, type Variant } from './types.ts';

/**
 * What REST handlers and the gateway call to send an event.
 * Same idea as dispatcher.ts, but publishing to the bus instead of looping
 * over sessions. The node that publishes doesn't need to know where recipients
 * are connected.
 */
export const events = {
  /** Every session of one user. */
  toUser(userId: string, type: string, data: unknown, variant?: Variant): Promise<void> {
    return publish(subjects.user(userId), { kind: 'user', userId }, type, data, variant);
  },

  /** Every session of each listed user. One event per user, so nobody gets it twice. */
  async toUsers(
    userIds: Iterable<string>,
    type: string,
    data: unknown,
    variant?: Variant,
  ): Promise<void> {
    await Promise.all([...new Set(userIds)].map((id) => events.toUser(id, type, data, variant)));
  },

  /** Every member of a guild. */
  toGuild(guildId: string, type: string, data: unknown, variant?: Variant): Promise<void> {
    return publish(subjects.guild(guildId), { kind: 'guild', guildId }, type, data, variant);
  },

  /** Guild members who have `permission` in the channel (READ_MESSAGES by default). */
  toChannel(
    guildId: string,
    channelId: string,
    type: string,
    data: unknown,
    permission: PermissionKey = 'READ_MESSAGES',
    variant?: Variant,
  ): Promise<void> {
    return publish(
      subjects.guild(guildId),
      { kind: 'channel', guildId, channelId, permission },
      type,
      data,
      variant,
    );
  },

  /** Close every session this user has, on every node. */
  logout(userId: string): Promise<void> {
    return publish(subjects.user(userId), { kind: 'user', userId }, CONTROL.LOGOUT, null);
  },

  /**
   * DM / group DM recipients. The recipient lookup happens once, here on the
   * publishing node, then it's a plain per-user publish.
   */
  async toPrivateChannel(
    channelId: string,
    type: string,
    data: unknown,
    variant?: Variant,
  ): Promise<void> {
    const channel = await prisma.channel.findUnique({
      where: { id: channelId },
      select: { recipients: { select: { id: true } } },
    });

    if (!channel?.recipients) return;

    await events.toUsers(
      channel.recipients.map((r) => r.id),
      type,
      data,
      variant,
    );
  },
};

function publish(
  subject: string,
  audience: Audience,
  type: string,
  data: unknown,
  variant?: Variant,
): Promise<void> {
  // Functions can't be serialized, so on a network bus they'd silently arrive as nothing.
  // Fail loudly here instead, on LocalBus too.
  if (typeof data === 'function') {
    return Promise.reject(
      new TypeError(`${type}: payload functions can't go on the bus, use a variant instead`),
    );
  }

  if (!ctx.bus) return Promise.resolve(); // bus not started (e.g. scripts)

  const event: BusEvent = {
    id: randomUUID(),
    origin: ctx.nodeId,
    type,
    audience,
    data,
    ...(variant && { variant }),
  };

  return ctx.bus.publish(subject, event);
}
