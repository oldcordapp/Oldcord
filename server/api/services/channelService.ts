/* eslint-disable @typescript-eslint/no-unnecessary-condition */
/* eslint-disable @typescript-eslint/no-unsafe-enum-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-enum-comparison */

import { events } from '../../bus/publish.ts';
import type { Channel as PrismaChannel, Prisma } from '../../generated/prisma/client/client.ts';
import type { InputJsonValue } from '../../generated/prisma/client/internal/prismaNamespace.ts';
import globalUtils, { parseMentions } from '../../helpers/globalutils.ts';
import { logText } from '../../helpers/logger.ts';
import { generate } from '../../helpers/snowflake.ts';
import { prisma } from '../../prisma.ts';
import type { Account } from '../../types/account.ts';
import { type Channel, ChannelType, type PermissionOverwrite } from '../../types/channel.ts';
import type { Invite } from '../../types/invite.ts';
import type { User } from '../../types/user.ts';
import { AccountService } from './accountService.ts';
import { EXTENSIONS_BY_TYPE, hasAttachmentWithExtension } from './guildService.ts';
import { InviteService } from './inviteService.ts';
import { MessageService } from './messageService.ts';
import { UploadService } from './uploadService.ts';

export function parsePrivateChannelIds(raw: unknown): string[] {
  let value = raw;

  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }

  if (!Array.isArray(value)) return [];

  const ids: string[] = [];
  for (const entry of value) {
    const id =
      typeof entry === 'string'
        ? entry
        : entry && typeof entry === 'object' && typeof (entry as { id?: unknown }).id === 'string'
          ? (entry as { id: string }).id
          : null;

    if (id && !ids.includes(id)) ids.push(id);
  }

  return ids;
}

export function isNormalizedPrivateChannels(raw: unknown, ids: string[]): boolean {
  return (
    Array.isArray(raw) && raw.length === ids.length && raw.every((entry, i) => entry === ids[i])
  );
}

async function getPrivateChannelIds(userId: string): Promise<string[]> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { private_channels: true },
  });

  return parsePrivateChannelIds(user?.private_channels);
}

export const ChannelService = {
  async _formatChannelObject(channel: PrismaChannel): Promise<Channel> {
    if (channel.guild_id === null) {
      const privChannel: Channel = {
        id: channel.id,
        type: channel.type,
        last_message_id: channel.last_message_id ?? '0',
      };

      if (channel.type === ChannelType.DM) {
        const dmInfo = await prisma.dmChannel.findUnique({
          where: { id: channel.id },
        });

        if (dmInfo) {
          const recipientIds = [dmInfo.user1, dmInfo.user2].filter(Boolean);
          const rawAccounts = await AccountService.getByIds(recipientIds);

          privChannel.recipients = rawAccounts.map((u) => globalUtils.miniUserObject(u as Account));
        }
      }

      if (channel.type === ChannelType.GROUPDM) {
        const groupInfo = await prisma.groupChannel.findUnique({
          where: { id: channel.id },
        });

        if (groupInfo) {
          const recipientIds = Array.isArray(groupInfo.recipients)
            ? (groupInfo.recipients as string[])
            : JSON.parse(groupInfo.recipients as string);
          const rawAccounts = await AccountService.getByIds(recipientIds as string[]);

          privChannel.icon = groupInfo.icon;
          privChannel.name = groupInfo.name;
          privChannel.owner_id = groupInfo.owner_id;
          privChannel.recipients = rawAccounts.map((u) => globalUtils.miniUserObject(u as Account));

          const [firstRecipient] = privChannel.recipients;

          if (firstRecipient && !privChannel.recipients.some((r) => r.id === groupInfo.owner_id)) {
            privChannel.owner_id = firstRecipient.id;
          }
        }
      }

      return privChannel;
    }

    const overwrites = channel.permission_overwrites;

    return {
      id: channel.id,
      name: channel.name ?? 'Channel ' + channel.id, //This is for DM channels, but rarely this would ever be blank like wtf. This also isn't returned on dm channel api requests.
      type: channel.type,
      position: channel.position ?? 0,
      permission_overwrites: overwrites as unknown as PermissionOverwrite[],
      ...([ChannelType.TEXT, ChannelType.VOICE, ChannelType.NEWS, ChannelType.CATEGORY].includes(
        channel.type || ChannelType.TEXT,
      ) && {
        guild_id: channel.guild_id,
      }),
      ...([ChannelType.TEXT, ChannelType.NEWS].includes(channel.type || ChannelType.TEXT) && {
        topic: channel.topic,
        rate_limit_per_user: channel.rate_limit_per_user,
        nsfw: channel.nsfw ?? false,
        last_message_id: channel.last_message_id,
        parent_id: channel.parent_id,
      }),
      ...(channel.type === ChannelType.VOICE && {
        bitrate: channel.bitrate,
        user_limit: channel.user_limit,
        parent_id: channel.parent_id,
      }),
      bitrate: channel.bitrate ?? 0,
      user_limit: channel.user_limit ?? 0,
      rate_limit_per_user: channel.rate_limit_per_user ?? 0,
    };
  },

  _formatChannelObjectSimple(channel: PrismaChannel): Channel {
    const overwrites = channel.permission_overwrites;

    return {
      id: channel.id,
      name: channel.name ?? 'Channel ' + channel.id,
      type: channel.type,
      position: channel.position ?? 0,
      permission_overwrites: overwrites as unknown as PermissionOverwrite[],
      ...([ChannelType.TEXT, ChannelType.VOICE, ChannelType.NEWS, ChannelType.CATEGORY].includes(
        channel.type || ChannelType.TEXT,
      ) && {
        guild_id: channel.guild_id,
      }),
      ...([ChannelType.TEXT, ChannelType.NEWS].includes(channel.type || ChannelType.TEXT) && {
        topic: channel.topic,
        rate_limit_per_user: channel.rate_limit_per_user,
        nsfw: channel.nsfw ?? false,
        last_message_id: channel.last_message_id,
        parent_id: channel.parent_id,
      }),
      ...(channel.type === ChannelType.VOICE && {
        bitrate: channel.bitrate,
        user_limit: channel.user_limit,
        parent_id: channel.parent_id,
      }),
      bitrate: channel.bitrate ?? 0,
      user_limit: channel.user_limit ?? 0,
      rate_limit_per_user: channel.rate_limit_per_user ?? 0,
    };
  },
  async _getRecipientObjects(recipients: User[] | string[]): Promise<User[]> {
    const recipientUsers: User[] = [];

    for (const recipient of recipients) {
      if (!recipient) continue;

      if (typeof recipient === 'string') {
        const user = await AccountService.getById(recipient);

        if (user) {
          recipientUsers.push(globalUtils.miniUserObject(user as Account));
        }
      } else {
        recipientUsers.push(globalUtils.miniUserObject(recipient));
      }
    }
    return recipientUsers;
  },

  async updateChannel(channelId: string, channelData: Channel, groupOwnerPassOver = false) {
    try {
      const type = parseInt(channelData.type.toString());

      if (
        [ChannelType.TEXT, ChannelType.VOICE, ChannelType.CATEGORY, ChannelType.NEWS].includes(type)
      ) {
        const outputChannel = await prisma.channel.update({
          where: { id: channelId },
          data: {
            name: channelData.name ?? undefined,
            parent_id: channelData.parent_id !== undefined ? channelData.parent_id : undefined,
            position: channelData.position ?? undefined,
            permission_overwrites: channelData.permission_overwrites as unknown as InputJsonValue,
            topic: type === ChannelType.TEXT ? channelData.topic : undefined,
            nsfw: type === ChannelType.TEXT ? !!channelData.nsfw : undefined,
            last_message_id:
              type === ChannelType.TEXT ? (channelData.last_message_id ?? undefined) : undefined,
            rate_limit_per_user:
              type === ChannelType.TEXT ? channelData.rate_limit_per_user : undefined,
            bitrate: type === ChannelType.VOICE ? channelData.bitrate : undefined,
            user_limit: type === ChannelType.VOICE ? channelData.user_limit : undefined,
          },
        });

        return await this._formatChannelObject(outputChannel);
      }

      if (type === ChannelType.GROUPDM) {
        let iconHash = channelData.icon;

        if (channelData.icon?.includes('data:image/')) {
          iconHash = await UploadService.saveImage('group_icons', channelId, channelData.icon);
        }

        const updatedGroup = await prisma.groupChannel.update({
          where: { id: channelId },
          data: {
            name: channelData.name ?? '',
            icon: iconHash,
            owner_id: groupOwnerPassOver && channelData.owner_id ? channelData.owner_id : undefined,
          },
        });

        const recipientIds = Array.isArray(updatedGroup.recipients)
          ? (updatedGroup.recipients as string[])
          : JSON.parse((updatedGroup.recipients as string) || '[]');
        const recipientUsers = await this._getRecipientObjects(recipientIds as string[]);

        return {
          id: updatedGroup.id,
          type: ChannelType.GROUPDM,
          name: updatedGroup.name,
          icon: updatedGroup.icon,
          owner_id: updatedGroup.owner_id,
          recipients: recipientUsers,
          last_message_id: '0',
        };
      }

      return null;
    } catch (error) {
      logText(error, `error`);
      return null;
    }
  },
  async getChannelById(id: string): Promise<Channel | null> {
    try {
      const targetId = id.includes('12792182114301050') ? '643945264868098049' : id;
      const channel = await prisma.channel.findUnique({
        where: { id: targetId },
      });

      if (!channel) return null;

      return await this._formatChannelObject(channel);
    } catch (error) {
      logText(error, `error`);
      return null;
    }
  },
  async getChannelInvites(channelId: string): Promise<Invite[]> {
    try {
      const invites = await prisma.invite.findMany({
        where: {
          channel_id: channelId,
          revoked: false, // Standard behavior: don't show deleted/revoked invites
        },
        include: { guild: true, inviter: true, channel: true },
      });

      return invites.map((i) => InviteService._formatInviteResponse(i));
    } catch (error) {
      logText(error, `error`);
      return [];
    }
  },
  async getChannelMessages(
    channel_id: string,
    author_id?: string,
    containsContent?: string,
    mentions_user_id?: string,
    includeNsfw = true,
    before_id?: string,
    after_id?: string,
    limit = 50,
    offset = 0,
    has: string[] = [],
  ) {
    try {
      const conditions: Prisma.MessageWhereInput[] = [];

      if (containsContent) {
        conditions.push({ content: { contains: containsContent, mode: 'insensitive' } });
      }

      if (mentions_user_id) {
        conditions.push({ content: { contains: `<@${mentions_user_id}>` } });
      }

      for (const ha of has) {
        const type = ha.toLowerCase();
        const extensions = EXTENSIONS_BY_TYPE.get(type);

        if (type === 'file') {
          conditions.push({ attachments: { some: {} } });
        } else if (extensions) {
          conditions.push(hasAttachmentWithExtension(extensions));
        } else if (type === 'link') {
          conditions.push({ content: { contains: 'http', mode: 'insensitive' } });
        } else if (type === 'embed') {
          conditions.push({ NOT: { embeds: { equals: [] } } });
        }
      }

      const where: Prisma.MessageWhereInput = {
        channel_id,
        ...(author_id && { author_id }),
        ...(!includeNsfw && { channel: { nsfw: false } }),
        ...((before_id ?? after_id) && {
          message_id: {
            ...(before_id && { lt: before_id }),
            ...(after_id && { gt: after_id }),
          },
        }),
        ...(conditions.length > 0 && { AND: conditions }),
      };

      const [totalCount, messageRows] = await Promise.all([
        prisma.message.count({ where }),
        prisma.message.findMany({
          where,
          orderBy: { message_id: 'desc' },
          take: limit,
          skip: offset,
          include: {
            attachments: true,
            channel: true,
          },
        }),
      ]);

      if (totalCount === 0 || messageRows.length === 0) {
        return { messages: [], totalCount };
      }

      const uniqueUserIds = new Set<string>();

      messageRows.forEach((row) => {
        const actualAuthorId = row.author_id.includes('WEBHOOK_')
          ? row.author_id.split('_')[1]
          : row.author_id;

        uniqueUserIds.add(actualAuthorId);

        const { mentions } = parseMentions(row.content || '');

        mentions.forEach((id: string) => uniqueUserIds.add(id));
      });

      const accounts = await AccountService.getByIds(Array.from(uniqueUserIds));
      const accountMap = new Map(accounts.map((acc) => [acc.id, acc]));

      const messages = messageRows.map((row) => {
        let webhookRawId: string | null = null;
        let isWebhook = false;
        let authorIdToLookup = row.author_id;

        if (row.author_id.includes('WEBHOOK_')) {
          webhookRawId = row.author_id;
          authorIdToLookup = row.author_id.split('_')[1];
          isWebhook = true;
        }

        let author = accountMap.get(authorIdToLookup);

        // Fallback for deleted users
        if (!author) {
          author = {
            id: '456226577798135808',
            username: 'Deleted User',
            discriminator: '0000',
            avatar: null,
            premium: false,
            bot: false,
          };
        } else if (author.bot && webhookRawId) {
          author.id = webhookRawId.split('_')[2];
        }

        const mentions_data = parseMentions(row.content || '');
        const mentions = mentions_data.mentions
          .map((id: string) => accountMap.get(id))
          .filter(Boolean);

        return MessageService.formatMessage(
          row,
          author as User,
          mentions as User[],
          mentions_data.mention_roles,
          [],
          isWebhook,
        );
      });

      return { messages, totalCount };
    } catch (error) {
      logText(error, 'error');
      return { messages: [], totalCount: 0 };
    }
  },

  async getChannelPermissionOverwrites(channelId: string): Promise<PermissionOverwrite[]> {
    try {
      const channel = await prisma.channel.findUnique({
        where: { id: channelId },
        select: { permission_overwrites: true },
      });

      if (!channel?.permission_overwrites) {
        return [];
      }

      return channel.permission_overwrites as unknown as PermissionOverwrite[];
    } catch (error) {
      logText(error, 'error');
      return [];
    }
  },
  async updateChannelPermissionOverwrites(
    channelId: string,
    overwrites: PermissionOverwrite[],
  ): Promise<boolean> {
    try {
      await prisma.channel.update({
        where: { id: channelId },
        data: { permission_overwrites: overwrites as unknown as InputJsonValue },
      });

      return true;
    } catch (error) {
      logText(error, 'error');
      return false;
    }
  },

  overwritesEqual(a: PermissionOverwrite[], b: PermissionOverwrite[]): boolean {
    if (a.length !== b.length) return false;

    const key = (o: PermissionOverwrite) =>
      `${o.id}:${(o.type satisfies string) === 'role' || (o.type satisfies string) === '0' ? 'role' : 'member'}:${(o.allow satisfies number).toString()}:${(o.deny satisfies number).toString()}`;
    const left = a.map(key).sort();
    const right = b.map(key).sort();

    return left.every((k, i) => k === right[i]);
  },

  // Children whose overwrites matched the category's before the change are the synced ones
  async syncCategoryOverwrites(
    guildId: string,
    categoryId: string,
    before: PermissionOverwrite[],
    after: PermissionOverwrite[],
  ): Promise<void> {
    try {
      const children = await prisma.channel.findMany({
        where: { guild_id: guildId, parent_id: categoryId },
      });

      const synced = children.filter((child) =>
        this.overwritesEqual(
          (child.permission_overwrites ?? []) as unknown as PermissionOverwrite[],
          before,
        ),
      );

      if (synced.length === 0) return;

      await prisma.$transaction(
        synced.map((child) =>
          prisma.channel.update({
            where: { id: child.id },
            data: { permission_overwrites: after as unknown as InputJsonValue },
          }),
        ),
      );

      await Promise.all(
        synced.map(async (child) =>
          events.toChannel(
            guildId,
            child.id,
            'CHANNEL_UPDATE',
            this._formatChannelObjectSimple({
              ...child,
              permission_overwrites: after as unknown as PrismaChannel['permission_overwrites'],
            }),
            'READ_MESSAGES',
            'personalizeChannel',
          ),
        ),
      );
    } catch (error) {
      logText(error, 'error');
    }
  },

  async deleteChannel(channelId: string): Promise<boolean> {
    try {
      await prisma.channel.delete({
        where: {
          id: channelId,
        },
      });

      return true;
    } catch (error) {
      logText(error, 'error');
      return false;
    }
  },

  async createChannel(
    guild_id: string | null,
    name: string,
    type: number,
    position: number,
    recipient_ids: string[] = [],
    owner_id: string | null = null,
    parent_id: string | null = null,
    permission_overwrites: PermissionOverwrite[] | [] = [],
  ): Promise<Channel | null> {
    try {
      const channel_id = generate();
      const isPrivate = type === 1 || type === 3;

      await prisma.channel.create({
        data: {
          id: channel_id,
          type: type,
          guild_id: isPrivate ? null : guild_id,
          parent_id: isPrivate ? null : parent_id,
          name: isPrivate ? null : name,
          position: position || 0,
          last_message_id: '0',
          permission_overwrites: permission_overwrites as unknown as InputJsonValue,
        },
      });

      if (isPrivate) {
        const recipientIDs = recipient_ids;
        const recipientUsers = await this._getRecipientObjects(recipient_ids);

        if (type === ChannelType.DM) {
          // DM Channel
          await prisma.dmChannel.create({
            data: {
              id: channel_id,
              user1: recipientIDs[0],
              user2: recipientIDs[1],
            },
          });

          return {
            id: channel_id,
            guild_id: null,
            type: type,
            last_message_id: '0',
            recipients: recipientUsers,
          };
        } else if (type === ChannelType.GROUPDM) {
          // Group DM
          if (!owner_id) return null;

          await prisma.groupChannel.create({
            data: {
              id: channel_id,
              owner_id: owner_id,
              name: '',
              icon: null,
              recipients: recipientIDs,
            },
          });

          return {
            id: channel_id,
            guild_id: null,
            type: type as ChannelType,
            last_message_id: '0',
            recipients: recipientUsers,
            name: '',
            icon: null,
            owner_id: owner_id,
          };
        }
      }

      return {
        id: channel_id,
        name: name,
        type: type,
        position: position,
        permission_overwrites: permission_overwrites,
        guild_id: [
          ChannelType.TEXT,
          ChannelType.VOICE,
          ChannelType.CATEGORY,
          ChannelType.NEWS,
        ].includes(type)
          ? guild_id
          : undefined,
        parent_id: [ChannelType.TEXT, ChannelType.VOICE, ChannelType.NEWS].includes(type)
          ? parent_id
          : undefined,
        ...(type === ChannelType.TEXT && {
          topic: null,
          rate_limit_per_user: 0,
          nsfw: false,
          last_message_id: '0',
        }),
        ...(type === ChannelType.VOICE && {
          bitrate: 64000,
          user_limit: 0,
        }),
      };
    } catch (error) {
      logText(error, 'error');
      return null;
    }
  },

  async updateChannelRecipients(channel_id: string, recipients: string[]): Promise<boolean> {
    try {
      if (!recipients.length) return false;

      await prisma.groupChannel.update({
        where: { id: channel_id },
        data: {
          recipients: recipients,
        },
      });

      return true;
    } catch (error) {
      logText(error, 'error');
      return false;
    }
  },

  // group_channels.recipients is a JSON array, but some older rows hold it as a JSON string lol
  parseRecipientIds(raw: unknown): string[] {
    let value = raw;

    if (typeof value === 'string') {
      try {
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion
        value = JSON.parse(value) as unknown;
      } catch {
        return [];
      }
    }

    return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
  },

  async getPrivateChannelRecipientIds(channelId: string): Promise<string[]> {
    const [dm, group] = await Promise.all([
      prisma.dmChannel.findUnique({
        where: { id: channelId },
        select: { user1: true, user2: true },
      }),
      prisma.groupChannel.findUnique({
        where: { id: channelId },
        select: { recipients: true },
      }),
    ]);

    if (dm) return [...new Set([dm.user1, dm.user2].filter(Boolean))];

    if (group) return [...new Set(this.parseRecipientIds(group.recipients))];

    return [];
  },

  async isPrivateChannelOpen(userId: string, channelId: string): Promise<boolean> {
    return (await getPrivateChannelIds(userId)).includes(channelId);
  },

  async closePrivateChannel(userId: string, channelId: string): Promise<boolean> {
    try {
      const channels = (await getPrivateChannelIds(userId)).filter((id) => id !== channelId);

      await prisma.user.update({
        where: { id: userId },
        data: {
          private_channels: channels,
        },
      });

      await events.toUser(userId, 'CHANNEL_DELETE', {
        id: channelId,
        guild_id: null,
      });

      return true;
    } catch (error) {
      logText(error, 'error');
      return false;
    }
  },

  async openPrivateChannel(userId: string, privateChannel: Channel): Promise<boolean> {
    try {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { private_channels: true },
      });

      const current = parsePrivateChannelIds(user?.private_channels);
      const channels = current.includes(privateChannel.id)
        ? current
        : [privateChannel.id, ...current];

      if (!isNormalizedPrivateChannels(user?.private_channels, channels)) {
        await prisma.user.update({
          where: { id: userId },
          data: {
            private_channels: channels,
          },
        });
      }

      return true;
    } catch (error) {
      logText(error, 'error');
      return false;
    }
  },
};
