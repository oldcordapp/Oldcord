/* eslint-disable @typescript-eslint/non-nullable-type-assertion-style */
/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion */
/* eslint-disable @typescript-eslint/no-unsafe-enum-assignment */
import { events } from '../../bus/publish.ts';
import ctx from '../../context.ts';
import type { InputJsonValue } from '../../generated/prisma/client/internal/prismaNamespace.ts';
import type { MessageGetPayload, MessageWhereInput } from '../../generated/prisma/client/models.ts';
import embedder, { type EmbedObject } from '../../helpers/embedder.ts';
import globalUtils, { parseMentions } from '../../helpers/globalutils.ts';
import { logText } from '../../helpers/logger.ts';
import permissions from '../../helpers/permissions.ts';
import { deconstruct, generate } from '../../helpers/snowflake.ts';
import { prisma } from '../../prisma.ts';
import type { Account } from '../../types/account.ts';
import type { Attachment } from '../../types/attachment.ts';
import type { Embed } from '../../types/embed.ts';
import { type Message, MessageType } from '../../types/message.js';
import type { Reaction } from '../../types/reaction.ts';
import type { User } from '../../types/user.ts';
import { AccountService } from './accountService.ts';

interface ReactionSummary {
  emoji: Reaction['emoji'];
  count: number;
  me: boolean;
}

type MessageWithRelations = MessageGetPayload<{
  include: {
    attachments: true;
  };
}>;

interface MentionsData {
  mention_everyone: boolean;
  mentions: string[];
  mention_roles: string[];
}

export const MessageService = {
  async _resolveAuthors(authorIds: string[]): Promise<Map<string, User>> {
    const unique = [...new Set(authorIds)];
    const webhookIds = unique.filter((id) => id.startsWith('WEBHOOK_'));
    const accountIds = unique.filter((id) => !id.startsWith('WEBHOOK_'));

    const [users, bots, webhooks] = await Promise.all([
      accountIds.length
        ? prisma.user.findMany({
            where: { id: { in: accountIds } },
            select: {
              id: true,
              username: true,
              discriminator: true,
              avatar: true,
              bot: true,
              premium: true,
              flags: true,
            },
          })
        : [],
      accountIds.length
        ? prisma.bot.findMany({
            where: { id: { in: accountIds } },
            select: { id: true, username: true, discriminator: true, avatar: true },
          })
        : [],
      Promise.all(webhookIds.map(async (id) => [id, await AccountService.getById(id)] as const)),
    ]);

    const authors = new Map<string, User>();

    for (const bot of bots) {
      authors.set(bot.id, globalUtils.miniUserObject({ ...bot, bot: true } as User));
    }

    for (const user of users) {
      authors.set(user.id, globalUtils.miniUserObject({ ...user, bot: user.bot ?? false } as User));
    }

    for (const [id, webhook] of webhooks) {
      if (webhook) authors.set(id, webhook as User);
    }

    for (const id of unique) {
      if (!authors.has(id)) {
        authors.set(id, {
          id,
          username: 'Deleted User',
          discriminator: '0000',
          avatar: null,
          bot: false,
        });
      }
    }

    return authors;
  },

  formatMessage: (
    row: MessageGetPayload<{
      include: {
        attachments: true;
      };
    }>,
    author: User,
    mentions: User[],
    mention_roles: string[],
    reactions: Reaction[],
    isWebhook: boolean,
  ): Message => {
    return {
      type: row.type as MessageType, //8 = boost, 9 = boosted server, guild has reached level 1, 10 = level 2, 11 = level 3 (12 = i have added what a bla bla to this channel?)
      guild_id: row.guild_id ?? undefined, //Is this necessary here?
      id: row.message_id,
      content: row.content,
      channel_id: row.channel_id,
      author: globalUtils.miniUserObject(author),
      attachments: row.attachments.map((attachment) => {
        return {
          id: attachment.attachment_id,
          name: attachment.filename,
          filename: attachment.filename,
          height: attachment.height,
          width: attachment.width,
          size: attachment.size,
          proxy_url: attachment.url,
          url: attachment.url,
        };
      }),
      embeds: row.embeds as unknown as Embed[],
      mentions: mentions,
      mention_everyone: row.mention_everyone,
      mention_roles: mention_roles,
      nonce: row.nonce,
      edited_timestamp: row.edited_timestamp,
      timestamp: row.timestamp,
      reactions: reactions,
      tts: row.tts,
      pinned: row.pinned,
      //overrides: (!row.overrides ? [] : JSON.parse(row.overrides)), - what is this even for?
      ...(isWebhook && { webhook_id: row.author_id.split('_')[1] }),
    };
  },
  async _formatMessageBatch(
    messages: MessageWithRelations[],
    requesterId?: string,
    includeReactions = true,
  ): Promise<Message[]> {
    if (!messages.length) return [];

    const allMentionIds = new Set<string>();

    messages.forEach((m) => {
      const { mentions } = parseMentions(m.content || '');

      mentions.forEach((id: string) => allMentionIds.add(id));
    });

    const [mentionAccounts, authors] = await Promise.all([
      AccountService.getByIds(Array.from(allMentionIds)),
      this._resolveAuthors(messages.map((m) => m.author_id)),
    ]);
    const accountMap = new Map(
      mentionAccounts.map((a) => [a.id, globalUtils.miniUserObject(a as Account)]),
    );

    return messages.map((msg) => {
      const isWebhook = msg.author_id.includes('WEBHOOK_');
      const { mentions: parsedIds, mention_roles } = parseMentions(msg.content || '');
      const mentions = parsedIds
        .map((id: string) => accountMap.get(id))
        .filter((m): m is NonNullable<typeof m> => m !== undefined);

      let reactions = msg.reactions as unknown as Reaction[];

      if (includeReactions && reactions.length > 0) {
        const summary: Record<string, ReactionSummary> = {};

        reactions.forEach((r) => {
          const key = r.emoji.id ?? r.emoji.name;

          if (key) {
            summary[key] ??= { emoji: r.emoji, count: 0, me: false };
            summary[key].count++;

            if (r.user_id === requesterId) {
              summary[key].me = true;
            }
          }
        });

        reactions = Object.values(summary);
      } else if (!includeReactions) {
        reactions = [];
      }

      return this.formatMessage(
        msg,
        authors.get(msg.author_id) as User,
        mentions,
        mention_roles,
        reactions,
        isWebhook,
      );
    });
  },

  async getMessageById(id: string): Promise<Message | null> {
    try {
      const message = await prisma.message.findUnique({
        where: { message_id: id },
        include: {
          attachments: true,
        },
      });

      if (!message) return null;

      const isWebhook = message.author_id.includes('WEBHOOK_');

      let author: User | null = null;

      if (isWebhook) {
        const parts = message.author_id.split('_');
        const webhookId = parts[1];
        const overrideId = parts[2];

        const webhook = await prisma.webhook.findUnique({ where: { id: webhookId } });

        if (!webhook) {
          author = {
            id: webhookId,
            username: 'Deleted Webhook',
            discriminator: '0000',
            avatar: null,
            bot: true,
            webhook: true,
          };
        } else {
          const override = overrideId
            ? await prisma.webhookOverride.findUnique({ where: { override_id: overrideId } })
            : null;

          author = {
            id: override?.id ?? webhookId,
            username: override?.username ?? webhook.name,
            avatar: override?.avatar_url ?? webhook.avatar,
            discriminator: '0000',
            bot: true,
            webhook: true,
          };
        }
      } else {
        author = (await this._resolveAuthors([message.author_id])).get(message.author_id) as User;
      }

      const mentionsData = parseMentions(message.content || '');
      const mentionAccounts = await AccountService.getByIds(mentionsData.mentions);
      const mentions = mentionAccounts.map((acc) => globalUtils.miniUserObject(acc as Account));
      const reactions =
        typeof message.reactions === 'string'
          ? JSON.parse(message.reactions)
          : (message.reactions ?? []);

      return this.formatMessage(
        message,
        author,
        mentions,
        mentionsData.mention_roles,
        reactions as Reaction[],
        isWebhook,
      );
    } catch (error) {
      logText(error, 'error');
      return null;
    }
  },

  async updateMessage(
    messageId: string,
    messageContent: string,
    mentionsData: {
      mentions: string[];
      mention_roles: string[];
      mention_everyone: boolean;
      mention_here: boolean;
    },
  ): Promise<Message | null> {
    try {
      const message = await prisma.message.update({
        where: {
          message_id: messageId,
        },
        data: {
          content: messageContent,
          edited_timestamp: new Date().toISOString(),
        },
        include: {
          attachments: true,
        },
      });

      //DEBUG THIS FIRST DEBUG DEBUG
      const mentionAccounts = await AccountService.getByIds(mentionsData.mentions);
      const mentions = mentionAccounts.map((acc) => globalUtils.miniUserObject(acc as Account));
      const reactions =
        typeof message.reactions === 'string'
          ? JSON.parse(message.reactions)
          : (message.reactions ?? []);

      const author = (await this._resolveAuthors([message.author_id])).get(message.author_id);

      return this.formatMessage(
        message,
        author as User,
        mentions,
        mentionsData.mention_roles,
        reactions as Reaction[],
        message.author_id.includes('WEBHOOK_'),
      );
    } catch (error) {
      logText(error, 'error');
      return null;
    }
  },

  async incrementMentions(
    channelId: string,
    guildId: string | null,
    mentionType: 'everyone' | 'here',
  ): Promise<boolean> {
    try {
      let userIds: string[] = [];

      if (mentionType === 'everyone' && guildId) {
        const members = await prisma.member.findMany({
          where: { guild_id: guildId },
          select: { user_id: true },
        });
        userIds = members.map((m) => m.user_id);
      } else if (mentionType === 'here' && guildId) {
        const onlineUserIds = [];

        for (const [userId, sessions] of ctx.userSessions) {
          const isVisible = sessions.some(
            (s) => !s.dead && s.presence.status !== 'offline' && s.presence.status !== 'invisible',
          );

          if (isVisible) {
            onlineUserIds.push(userId);
          }
        }

        if (onlineUserIds.length === 0) {
          return false;
        }

        const onlineGuildMembers = await prisma.member.findMany({
          where: {
            guild_id: guildId,
            user_id: { in: onlineUserIds },
          },
          select: { user_id: true },
        });

        userIds = onlineGuildMembers.map((m) => m.user_id);
      }

      if (userIds.length === 0) {
        return false;
      }

      await prisma.$transaction(
        userIds.map((uid) =>
          prisma.acknowledgement.upsert({
            where: { user_id_channel_id: { user_id: uid, channel_id: channelId } },
            update: { mention_count: { increment: 1 } },
            create: {
              user_id: uid,
              channel_id: channelId,
              message_id: '0',
              timestamp: new Date().toISOString(),
              mention_count: 1,
            },
          }),
        ),
      );

      return true;
    } catch (error) {
      logText(error, 'error');
      return false;
    }
  },

  async getRecentMentions(
    userId: string,
    beforeId?: string,
    limit = 25,
    includeRoles = false,
    includeEveryone = false,
    guildId?: string,
  ) {
    try {
      const memberships = await prisma.member.findMany({
        where: { user_id: userId, ...(guildId && { guild_id: guildId }) },
        select: { guild_id: true, roles: true },
      });

      if (!memberships.length) return [];

      const mentionConditions: MessageWhereInput[] = [
        { content: { contains: `<@${userId}>` } },
        { content: { contains: `<@!${userId}>` } },
      ];

      if (includeEveryone) {
        mentionConditions.push({ mention_everyone: true });
      }

      if (includeRoles) {
        for (const membership of memberships) {
          for (const roleId of membership.roles as string[]) {
            mentionConditions.push({
              guild_id: membership.guild_id,
              content: { contains: `<@&${roleId}>` },
            });
          }
        }
      }

      const whereClause: MessageWhereInput = {
        guild_id: { in: memberships.map((m) => m.guild_id) },
        type: MessageType.DEFAULT,
        ...(beforeId && { message_id: { lt: beforeId } }),
        OR: mentionConditions,
      };

      // Over-fetch a little since some of these can land in channels the user can't read
      const candidates = await prisma.message.findMany({
        where: whereClause,
        take: limit * 2,
        orderBy: { message_id: 'desc' },
        include: {
          attachments: true,
        },
      });

      const readable = new Map<string, boolean>();
      const messages: typeof candidates = [];

      for (const msg of candidates) {
        if (messages.length >= limit) break;
        if (!msg.guild_id) continue;

        let canRead = readable.get(msg.channel_id);

        if (canRead === undefined) {
          canRead = await permissions.hasChannelPermissionTo(
            msg.channel_id,
            msg.guild_id,
            userId,
            'READ_MESSAGES',
          );
          readable.set(msg.channel_id, canRead);
        }

        if (canRead) messages.push(msg);
      }

      if (!messages.length) return [];

      const authors = await this._resolveAuthors(messages.map((m) => m.author_id));
      const mentionIds = new Set<string>();

      messages.forEach((msg) => {
        const { mentions } = parseMentions(msg.content || '');
        mentions.forEach((id: string) => mentionIds.add(id));
      });

      const mentionedAccounts = await AccountService.getByIds(Array.from(mentionIds));
      const accountMap = new Map(
        mentionedAccounts.map((a) => [a.id, globalUtils.miniUserObject(a as Account)]),
      );

      const finalMessages: Message[] = [];

      for (const msg of messages) {
        const { mentions: parsedMentionIds, mention_roles } = parseMentions(msg.content || '');
        const mentions = parsedMentionIds
          .map((id: string) => accountMap.get(id))
          .filter(Boolean)
          .filter((x) => x !== undefined);

        const isWebhook = msg.author_id.startsWith('WEBHOOK_');

        finalMessages.push(
          this.formatMessage(
            msg,
            authors.get(msg.author_id) as User,
            mentions,
            mention_roles,
            [],
            isWebhook,
          ),
        );
      }

      return finalMessages;
    } catch (error) {
      logText(error, 'error');
      return [];
    }
  },
  async createSystemMessage(
    guildId: string | null,
    channelId: string,
    type: number,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    props: any[] = [],
  ): Promise<Message | null> {
    try {
      const id = generate();
      const nonce = generate();
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
      const authorId = props[0]?.id ?? generate();
      const date = deconstruct(id).date.toISOString();

      let content = '';
      let mentions: User[] = [];

      // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison
      if (type === MessageType.ADD_TO_GROUP || type === MessageType.REMOVE_FROM_GROUP) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        const addedUser = props[1];

        if (addedUser) {
          // eslint-disable-next-line @typescript-eslint/restrict-template-expressions, @typescript-eslint/no-unsafe-member-access
          content = `<@${addedUser.id}>`;
          mentions = [globalUtils.miniUserObject(addedUser as User)];
        }
      } else if (type === 4) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        content = props[1] ?? '';
      }

      const result = await prisma.$transaction(async (tx) => {
        const message = await tx.message.create({
          data: {
            message_id: id,
            type: type,
            guild_id: guildId,
            channel_id: channelId,
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
            author_id: authorId,
            content: content,
            nonce: nonce,
            timestamp: date,
            mention_everyone: false,
            tts: false,
            embeds: [],
            edited_timestamp: null,
          },
          include: {
            attachments: true,
          },
        });

        await tx.channel.update({
          where: { id: channelId },
          data: { last_message_id: id },
        });

        return message;
      });

      return {
        id: result.message_id,
        channel_id: result.channel_id,
        guild_id: result.guild_id ?? undefined,
        author: (await this._resolveAuthors([result.author_id])).get(result.author_id) as User,
        content: result.content,
        timestamp: result.timestamp,
        edited_timestamp: result.edited_timestamp,
        tts: result.tts,
        mention_everyone: result.mention_everyone,
        mentions,
        mention_roles: [],
        attachments: [],
        embeds: [],
        nonce: result.nonce,
        pinned: false,
        type: result.type,
      };
    } catch (error) {
      logText(error, 'error');
      return null;
    }
  },

  async repairLastMessageId(channelId: string, removedIds: string[]): Promise<void> {
    const channel = await prisma.channel.findUnique({
      where: { id: channelId },
      select: { last_message_id: true },
    });

    if (!channel || !removedIds.includes(channel.last_message_id)) return;

    const latest = await prisma.message.findFirst({
      where: { channel_id: channelId },
      orderBy: { message_id: 'desc' },
      select: { message_id: true },
    });

    await prisma.channel.update({
      where: { id: channelId },
      data: { last_message_id: latest?.message_id ?? '0' },
    });
  },

  async deleteMessage(messageId: string): Promise<boolean> {
    try {
      const deleted = await prisma.message.delete({
        where: {
          message_id: messageId,
        },
        select: { channel_id: true },
      });

      await this.repairLastMessageId(deleted.channel_id, [messageId]);

      return true;
    } catch (error) {
      logText(error, 'error');
      return false;
    }
  },

  async createMessage(
    guildId: string | null,
    channelId: string,
    authorId: string,
    content = '',
    nonce: string | null = null,
    attachments: Attachment[] = [],
    tts = false,
    mentionsData: MentionsData = { mention_everyone: false, mentions: [], mention_roles: [] },
    embeds: EmbedObject[] = [],
  ) {
    try {
      const id = generate();
      const date = deconstruct(id).date.toISOString();
      const isWebhook = authorId.includes('WEBHOOK_');

      const createdMessage = await prisma.$transaction(async (tx) => {
        const msg = await tx.message.create({
          data: {
            message_id: id,
            guild_id: guildId,
            channel_id: channelId,
            author_id: authorId,
            content: content,
            nonce: nonce,
            timestamp: date,
            tts: tts,
            mention_everyone: mentionsData.mention_everyone,
            embeds: embeds as unknown as InputJsonValue,
            attachments: {
              create: attachments.map((att) => ({
                attachment_id: att.id,
                filename: att.name,
                height: att.height,
                width: att.width,
                size: att.size,
                url: att.url,
              })),
            },
          },
          include: {
            attachments: true,
          },
        });

        await tx.channel.update({
          where: { id: channelId },
          data: { last_message_id: id },
        });

        return msg;
      });

      let author: User | null = null;

      if (isWebhook) {
        const [_, webhookId, overrideId] = authorId.split('_');
        const webhook = await prisma.webhook.findUnique({ where: { id: webhookId } });

        if (!webhook) {
          author = {
            id: webhookId,
            avatar: null,
            username: 'Deleted Webhook',
            discriminator: '0000',
            bot: true,
            webhook: true,
          };
        } else {
          const override = overrideId
            ? await prisma.webhookOverride.findUnique({ where: { override_id: overrideId } })
            : null;
          author = {
            id: override?.id ?? webhookId,
            username: override?.username ?? webhook.name,
            avatar: override?.avatar_url ?? webhook.avatar,
            discriminator: '0000',
            bot: true,
            webhook: true,
          };
        }
      } else {
        author = (await this._resolveAuthors([authorId])).get(authorId) as User;
      }

      const mentionAccounts = await AccountService.getByIds(mentionsData.mentions);
      const mentions = mentionAccounts.map((acc) => globalUtils.miniUserObject(acc as Account));

      const formattedMsg = this.formatMessage(
        createdMessage,
        author,
        mentions,
        mentionsData.mention_roles,
        [],
        isWebhook,
      );

      if (isWebhook) {
        formattedMsg.webhook_id = authorId.split('_')[1];
      }

      return formattedMsg;
    } catch (error) {
      logText(error, 'error');
      return null;
    }
  },
  async attachLinkEmbeds(message: Message, guildId: string | null): Promise<void> {
    try {
      const linkEmbeds = await embedder.generateMsgEmbeds(
        message.content,
        message.attachments,
        false,
      );

      if (linkEmbeds.length === 0) return;

      const embeds = [...(message.embeds as unknown as EmbedObject[]), ...linkEmbeds];

      const { count } = await prisma.message.updateMany({
        where: { message_id: message.id },
        data: { embeds: embeds as unknown as InputJsonValue },
      });

      if (count === 0) return;

      const update: Message = { ...message, embeds: embeds as unknown as Embed[] };

      if (guildId) {
        await events.toChannel(guildId, message.channel_id, 'MESSAGE_UPDATE', update);
      } else {
        await events.toPrivateChannel(message.channel_id, 'MESSAGE_UPDATE', update);
      }
    } catch (error) {
      logText(error, 'error');
    }
  },
  async addMessageReaction(
    messageId: string,
    userId: string,
    emojiId: string | null,
    emojiName: string,
  ): Promise<boolean> {
    try {
      const message = await prisma.message.findUnique({
        where: { message_id: messageId },
        select: { reactions: true },
      });

      if (!message) return false;

      let reactions = Array.isArray(message.reactions)
        ? (message.reactions as unknown as Reaction[])
        : [];

      reactions = reactions.filter(
        (x) => !(x.user_id === userId && x.emoji.id === emojiId && x.emoji.name === emojiName),
      );

      reactions.push({
        user_id: userId,
        emoji: {
          id: emojiId,
          name: emojiName,
        },
      });

      await prisma.message.update({
        where: { message_id: messageId },
        data: { reactions: reactions as unknown as InputJsonValue },
      });

      return true;
    } catch (error) {
      logText(error, 'error');
      return false;
    }
  },
  async getMessagesAround(channelId: string, messageId: string, limit = 50): Promise<Message[]> {
    try {
      const halfLimit = Math.floor(limit / 2);
      const [before, after] = await Promise.all([
        prisma.message.findMany({
          where: { channel_id: channelId, message_id: { lte: messageId } },
          orderBy: { message_id: 'desc' },
          take: halfLimit + 1,
          include: { attachments: true },
        }),

        prisma.message.findMany({
          where: { channel_id: channelId, message_id: { gt: messageId } },
          orderBy: { message_id: 'asc' },
          take: halfLimit,
          include: { attachments: true },
        }),
      ]);

      const combined = [...before, ...after].sort((a, b) =>
        b.message_id.localeCompare(a.message_id),
      );

      return await this._formatMessageBatch(combined);
    } catch (error) {
      logText(error, 'error');
      return [];
    }
  },
  async getChannelMessages(
    channelId: string,
    limit = 50,
    beforeId?: string,
    afterId?: string,
    requesterId?: string,
    includeReactions = true,
  ): Promise<Message[]> {
    try {
      const whereClause: MessageWhereInput = { channel_id: channelId };

      if (beforeId && afterId) {
        whereClause.message_id = { lt: beforeId, gt: afterId };
      } else if (beforeId) {
        whereClause.message_id = { lt: beforeId };
      } else if (afterId) {
        whereClause.message_id = { gt: afterId };
      }

      const messages = await prisma.message.findMany({
        where: whereClause,
        take: limit,
        orderBy: { message_id: afterId ? 'asc' : 'desc' },
        include: { attachments: true },
      });

      // If we queried 'after', we need to flip back to descending for the client
      const result = afterId ? messages.reverse() : messages;

      return await this._formatMessageBatch(result, requesterId, includeReactions);
    } catch (error) {
      logText(error, 'error');
      return [];
    }
  },

  async acknowledgeMessage(
    userId: string,
    channelId: string,
    messageId: string,
    mentionCount = 0,
    lastPinTimestamp = '0',
  ): Promise<boolean> {
    try {
      const date = new Date().toISOString();

      await prisma.acknowledgement.upsert({
        where: {
          user_id_channel_id: {
            user_id: userId,
            channel_id: channelId,
          },
        },
        update: {
          message_id: messageId,
          mention_count: mentionCount,
          last_pin_timestamp: lastPinTimestamp,
          timestamp: date,
        },
        create: {
          user_id: userId,
          channel_id: channelId,
          message_id: messageId,
          mention_count: mentionCount,
          last_pin_timestamp: lastPinTimestamp,
          timestamp: date,
        },
      });

      return true;
    } catch (error) {
      logText(error, 'error');
      return false;
    }
  },
  async removeMessageReaction(
    messageId: string,
    userId: string,
    emojiId: string | null,
    emojiName: string,
  ): Promise<boolean> {
    try {
      const message = await prisma.message.findUnique({
        where: { message_id: messageId },
        select: { reactions: true },
      });

      if (!message || !Array.isArray(message.reactions)) return false;

      const currentReactions = message.reactions as unknown as Reaction[];
      const updatedReactions = currentReactions.filter(
        (x) => !(x.user_id === userId && x.emoji.id === emojiId && x.emoji.name === emojiName),
      );

      if (currentReactions.length !== updatedReactions.length) {
        await prisma.message.update({
          where: { message_id: messageId },
          data: { reactions: updatedReactions as unknown as InputJsonValue },
        });
      }

      return true;
    } catch (error) {
      logText(error, 'error');
      return false;
    }
  },
};
