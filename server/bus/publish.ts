import { randomUUID } from 'node:crypto';

import { ChannelService } from '../api/services/channelService.ts';
import ctx from '../context.ts';
import type { PermissionKey } from '../helpers/permissions.ts';
import { prisma } from '../prisma.ts';
import { RelationshipType } from '../types/relationship.ts';
import { type Audience, type BusEvent, CONTROL, subjects, type Variant } from './types.ts';

export const events = {
  toUser(userId: string, type: string, data: unknown, variant?: Variant): Promise<void> {
    return publish(subjects.user(userId), { kind: 'user', userId }, type, data, variant);
  },

  async toUsers(
    userIds: Iterable<string>,
    type: string,
    data: unknown,
    variant?: Variant,
  ): Promise<void> {
    await Promise.all([...new Set(userIds)].map((id) => events.toUser(id, type, data, variant)));
  },

  toGuild(guildId: string, type: string, data: unknown, variant?: Variant): Promise<void> {
    return publish(subjects.guild(guildId), { kind: 'guild', guildId }, type, data, variant);
  },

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

  toPermission(
    guildId: string,
    channelId: string | null,
    permission: PermissionKey,
    type: string,
    data: unknown,
    variant?: Variant,
  ): Promise<void> {
    return publish(
      subjects.guild(guildId),
      { kind: 'permission', guildId, channelId, permission },
      type,
      data,
      variant,
    );
  },

  async toFriends(userId: string, type: string, data: unknown, variant?: Variant): Promise<void> {
    const rows = await prisma.relationship.findMany({
      where: {
        type: RelationshipType.FRIEND,
        OR: [{ user_id_1: userId }, { user_id_2: userId }],
      },
      select: { user_id_1: true, user_id_2: true },
    });

    await events.toUsers(
      rows.map((r) => (r.user_id_1 === userId ? r.user_id_2 : r.user_id_1)),
      type,
      data,
      variant,
    );
  },

  async toPrivateChannel(
    channelId: string,
    type: string,
    data: unknown,
    variant?: Variant,
  ): Promise<void> {
    const recipientIds = await ChannelService.getPrivateChannelRecipientIds(channelId);

    await events.toUsers(recipientIds, type, data, variant);
  },

  logout(userId: string): Promise<void> {
    return publish(subjects.user(userId), { kind: 'user', userId }, CONTROL.LOGOUT, null);
  },

  syncMemberList(guildId: string, userId: string): Promise<void> {
    return publish(subjects.guild(guildId), { kind: 'guild', guildId }, CONTROL.SYNC_MEMBER_LIST, {
      userId,
    });
  },

  resyncMemberList(guildId: string): Promise<void> {
    return publish(
      subjects.guild(guildId),
      { kind: 'guild', guildId },
      CONTROL.RESYNC_MEMBER_LIST,
      null,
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
  if (typeof data === 'function') {
    return Promise.reject(
      new TypeError(`${type}: payload functions can't go on the bus, use a variant instead`),
    );
  }

  if (!ctx.bus) return Promise.resolve();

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
