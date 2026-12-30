/* eslint-disable @typescript-eslint/no-unsafe-enum-comparison */
import type { NextFunction, Request, Response } from 'express';
import { json, Router } from 'express';
import ffmpeg from 'fluent-ffmpeg';
const { ffprobe } = ffmpeg;
import { mkdir, writeFile } from 'fs/promises';
import { Jimp } from 'jimp';
import multer, { MulterError } from 'multer';
import { extname, join } from 'path';
import type { ZodType } from 'zod';

import { clusterLimits } from '../bus/limits.ts';
import { events } from '../bus/publish.ts';
import ctx from '../context.ts';
import type { EmbedObject } from '../helpers/embedder.ts';
import errors from '../helpers/errors.ts';
import globalUtils, { normalizeChannelType } from '../helpers/globalutils.ts';
import { logText } from '../helpers/logger.ts';
import {
  channelPermissionsMiddleware,
  instanceMiddleware,
  messageMiddleware,
  rateLimitMiddleware,
  validateBody,
} from '../helpers/middlewares.ts';
import permissions from '../helpers/permissions.ts';
import Snowflake from '../helpers/snowflake.ts';
import { prisma } from '../prisma.ts';
import type { Account, AccountSettings } from '../types/account.ts';
import type { Attachment } from '../types/attachment.ts';
import { AuditLogActionType, type AuditLogOptions } from '../types/auditlog.ts';
import { type Channel, ChannelType } from '../types/channel.ts';
import type { Embed } from '../types/embed.ts';
import type { Guild } from '../types/guild.ts';
import type { Message } from '../types/message.ts';
import { RelationshipType } from '../types/relationship.ts';
import {
  buildMessageCreateRequest,
  buildMessageUpdateRequest,
  type MessageAckRequest,
  MessageAckRequest as MessageAckSchema,
  type MessageBulkDeleteRequest,
  MessageBulkDeleteRequest as MessageBulkDeleteSchema,
  type MessageCreateRequest,
  type MessageEmbedInput,
  type MessageUpdateRequest,
} from '../types/requests/messageRequests.ts';
import { HttpError } from './errors/httpError.ts';
import reactions from './reactions.ts';
import { AuditLogService } from './services/auditLogService.ts';
import { ChannelService } from './services/channelService.ts';
import { GuildService } from './services/guildService.ts';
import { MessageService } from './services/messageService.ts';
import { UploadService } from './services/uploadService.ts';

const router = Router({ mergeParams: true });

interface Limit {
  min: number;
  max: number;
}

const MAX_ATTACHMENTS = 10;
const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);
const isVoiceChannel = (channel: Channel) =>
  normalizeChannelType(channel.type) === ChannelType.VOICE;

const validateWithMessageLimit =
  (build: (limit: Limit) => ZodType) =>
  (req: Request, res: Response, next: NextFunction): void => {
    const limit = ctx.config?.limits.messages;

    if (!limit) {
      logText('Failed to get configured limits for message routes', 'error');
      res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      return;
    }

    validateBody(build(limit))(req, res, next);
  };

function messageInChannelMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (req.message.channel_id !== req.channel.id) {
    res.status(404).json(errors.response_404.UNKNOWN_MESSAGE);
    return;
  }

  next();
}

function handleJsonAndMultipart(req: Request, res: Response, next: NextFunction): void {
  if (!req.headers['content-type']?.startsWith('multipart/form-data')) {
    json()(req, res, next);
    return;
  }

  const maxSize = ctx.config?.limits.attachments.max_size;

  if (!maxSize) {
    logText('Failed to get configured limits for attachments', 'error');
    res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    return;
  }

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: maxSize,
      files: MAX_ATTACHMENTS,
      fields: 20,
      fieldSize: 1_000_000,
      parts: 40,
    },
  }).any();

  upload(req, res, (err: unknown) => {
    if (err instanceof MulterError) {
      res.status(400).json({
        code: 400,
        message:
          err.code === 'LIMIT_FILE_SIZE'
            ? `Message attachments cannot be larger than ${maxSize.toString()} bytes.`
            : 'Invalid upload.',
      });
      return;
    }

    if (err) {
      next(err);
      return;
    }

    next();
  });
}

function mergePayloadJson(req: Request, res: Response, next: NextFunction): void {
  const body = req.body as Record<string, unknown> | undefined;
  const raw = body?.payload_json;

  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);

      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('payload_json must be an object');
      }

      req.body = { ...body, ...parsed };
    } catch {
      res.status(400).json({ message: 'Invalid payload_json format' });
      return;
    }
  }

  next();
}

type Mentions = ReturnType<typeof globalUtils.parseMentions>;

async function resolveMentions(
  content: string,
  channel: Channel,
  guild: Guild | undefined,
  accountId: string,
): Promise<Mentions> {
  const mentions = globalUtils.parseMentions(content);

  if (channel.recipients || !guild) {
    mentions.mention_everyone = false;
    mentions.mention_here = false;
    mentions.mention_roles = [];

    return mentions;
  }

  if (mentions.mention_everyone || mentions.mention_here) {
    const canMentionEveryone = await permissions.hasChannelPermissionTo(
      channel.id,
      guild.id,
      accountId,
      'MENTION_EVERYONE',
    );

    if (!canMentionEveryone) {
      mentions.mention_everyone = false;
      mentions.mention_here = false;
    }
  }

  mentions.mention_roles = mentions.mention_roles.filter(
    (roleId) => guild.roles.find((r) => r.id === roleId)?.mentionable,
  );

  return mentions;
}

async function validateDMRules(account: Account, channel: Channel): Promise<boolean> {
  try {
    const recipients = channel.recipients ?? [];

    if (recipients.length !== 2 || normalizeChannelType(channel.type) === ChannelType.GROUPDM) {
      return true;
    }

    const recipientID = recipients.find((r) => r.id !== account.id)?.id;

    if (!recipientID) {
      return false;
    }

    const relationships = await prisma.relationship.findMany({
      where: {
        OR: [
          { user_id_1: account.id, user_id_2: recipientID },
          { user_id_1: recipientID, user_id_2: account.id },
        ],
      },
      select: { type: true },
    });

    if (relationships.some((r) => r.type === RelationshipType.BLOCKED)) {
      return false;
    }

    if (relationships.some((r) => r.type === RelationshipType.FRIEND)) {
      return true;
    }

    const mutualGuilds = await GuildService.getMutualGuilds(account.id, recipientID);

    if (mutualGuilds.length === 0) {
      return false;
    }

    const recipient = await prisma.user.findUnique({
      where: { id: recipientID },
      select: { settings: true },
    });

    const recipientSettings = recipient?.settings as unknown as AccountSettings | null | undefined;

    return mutualGuilds.some((guild) => {
      const senderAllows = !account.settings.restricted_guilds?.includes(guild.id);
      const recipientAllows = !recipientSettings?.restricted_guilds?.includes(guild.id);

      return senderAllows && recipientAllows;
    });
  } catch (error) {
    logText(error, 'error');

    return false;
  }
}

const proxyUrl = (url?: string | null) => (url ? `/proxy/${encodeURIComponent(url)}` : null);
const clampDimension = (v?: number | null) => Math.min(Math.max(v ?? 400, 400), 800);

function processEmbeds(input: MessageEmbedInput[]): Embed[] {
  const max = ctx.config?.max_message_embeds ?? 10;

  return input.slice(0, max).map((embed) => {
    const embedObj = { type: 'rich', color: embed.color ?? 7506394 } as Embed;

    if (embed.title) embedObj.title = embed.title;
    if (embed.description) embedObj.description = embed.description;
    if (embed.url) embedObj.url = embed.url;
    if (embed.timestamp) embedObj.timestamp = embed.timestamp;

    if (embed.author) {
      const icon = proxyUrl(embed.author.icon_url);

      embedObj.author = {
        name: embed.author.name ?? null,
        url: embed.author.url ?? null,
        icon_url: icon,
        proxy_icon_url: icon,
      };
    }

    const thumb = proxyUrl(embed.thumbnail?.url);

    if (thumb) {
      embedObj.thumbnail = {
        url: thumb,
        proxy_url: thumb,
        width: clampDimension(embed.thumbnail?.width),
        height: clampDimension(embed.thumbnail?.height),
      };
    }

    const img = proxyUrl(embed.image?.url);

    if (img) {
      embedObj.image = {
        url: img,
        proxy_url: img,
        width: clampDimension(embed.image?.width),
        height: clampDimension(embed.image?.height),
      };
    }

    if (embed.footer) {
      const footerIcon = proxyUrl(embed.footer.icon_url);

      embedObj.footer = {
        text: embed.footer.text ?? null,
        icon_url: footerIcon,
        proxy_icon_url: footerIcon,
      };
    }

    if (embed.fields && embed.fields.length > 0) {
      embedObj.fields = embed.fields.map((f) => ({
        name: f.name ?? '',
        value: f.value ?? '',
        inline: !!f.inline,
      }));
    }

    return embedObj;
  });
}

const attachmentDir = (channelId: string, fileId: string) =>
  join('.', 'www_dynamic', 'attachments', channelId, fileId);

const attachmentOrigin = () =>
  `${globalUtils.config.secure ? 'https' : 'http'}://${globalUtils.config.base_url}${globalUtils.nonStandardPort ? `:${String(ctx.config?.port)}` : ''}`;

const removeAttachments = (channelId: string, ids: string[]) =>
  Promise.all(
    ids.map(async (id) => {
      const prefix = `attachments/${channelId}/${id}`;
      const keys = await UploadService.list(`${prefix}/`);

      await UploadService.removePrefix(prefix);
      await UploadService.purgeCdn(keys.map((key) => `${attachmentOrigin()}/${key}`));
    }),
  );

async function getVideoDimensions(
  filePath: string,
  folder: string,
): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    ffmpeg(filePath)
      .on('end', () => {
        ffprobe(filePath, (_err, metadata) => {
          const stream = metadata.streams.find((x) => x.codec_type === 'video');

          resolve({ width: stream?.width ?? 500, height: stream?.height ?? 500 });
        });
      })
      .on('error', () => {
        resolve({ width: 500, height: 500 });
      })
      .screenshots({ count: 1, timemarks: ['1'], filename: 'thumbnail.png', folder });
  });
}

async function saveAttachment(
  file: Express.Multer.File,
  fileId: string,
  channelId: string,
  maxSize: number,
): Promise<Attachment> {
  if (file.size > maxSize) {
    throw new HttpError(
      400,
      `Message attachments cannot be larger than ${maxSize.toString()} bytes.`,
    );
  }

  const sanitizedName = file.originalname
    .replace(/ /g, '_')
    .replace(/[^A-Za-z0-9_\-.()[\]]/g, '')
    .slice(-120);

  if (!sanitizedName || /^\.+$/.test(sanitizedName)) {
    throw new HttpError(400, 'Invalid filename');
  }

  const dir = attachmentDir(channelId, fileId);
  const filePath = join(dir, sanitizedName);

  await mkdir(dir, { recursive: true });
  await writeFile(filePath, file.buffer);

  const detail: Attachment = {
    id: fileId,
    size: file.size,
    name: sanitizedName,
    filename: sanitizedName,
    url: `${attachmentOrigin()}/attachments/${channelId}/${fileId}/${sanitizedName}`,
    proxy_url: `${attachmentOrigin()}/attachments/${channelId}/${fileId}/${sanitizedName}`,
    width: 0,
    height: 0,
  };

  const fileExt = extname(sanitizedName).toLowerCase();

  try {
    if (['.png', '.jpg', '.jpeg', '.bmp', '.tiff', '.gif'].includes(fileExt)) {
      const image = await Jimp.read(file.buffer);

      detail.width = image.bitmap.width;
      detail.height = image.bitmap.height;
    } else if (['.mp4', '.webm'].includes(fileExt)) {
      const meta = await getVideoDimensions(filePath, dir);

      detail.width = meta.width;
      detail.height = meta.height;
    }
  } catch {
    logText(`Failed to get metadata for file: ${sanitizedName}`, 'warn');

    detail.width = 500;
    detail.height = 500;
  }

  await UploadService.persistLocalDir(dir, `attachments/${channelId}/${fileId}`);

  return detail;
}

async function processAttachments(
  files: Express.Multer.File[],
  channelId: string,
): Promise<Attachment[]> {
  if (files.length === 0) return [];

  const maxSize = ctx.config?.limits.attachments.max_size;

  if (!maxSize) {
    throw new Error('Failed to get configured limits for attachments');
  }

  const prepared = files.map((file) => ({ file, id: Snowflake.generate() }));

  try {
    return await Promise.all(
      prepared.map(({ file, id }) => saveAttachment(file, id, channelId, maxSize)),
    );
  } catch (error) {
    await removeAttachments(
      channelId,
      prepared.map((p) => p.id),
    );

    throw error;
  }
}

router.use(
  '/:messageid/reactions',
  instanceMiddleware('VERIFIED_EMAIL_REQUIRED'),
  messageMiddleware,
  reactions,
);

router.get(
  '/',
  channelPermissionsMiddleware('READ_MESSAGES'),
  async (req: Request, res: Response) => {
    try {
      const creator = req.account;
      const channel = req.channel;

      if (
        isVoiceChannel(channel) &&
        !ctx.config?.instance.flags.includes('VOICE_CHANNEL_MESSAGES')
      ) {
        return res.status(400).json(errors.response_400.INVALID_CHANNEL_TYPE_ACTION);
      }

      const limit = Math.min(Math.max(parseInt(str(req.query.limit) ?? '50', 10) || 50, 1), 200);
      const around = str(req.query.around);
      const before = str(req.query.before);
      const after = str(req.query.after);

      let includeReactions = false;
      let guild_name: string | null = null;

      if (channel.guild_id) {
        const basic_guild = await prisma.guild.findFirst({
          where: { id: channel.guild_id },
          select: { exclusions: true, name: true },
        });

        if (basic_guild) {
          includeReactions = (basic_guild.exclusions as string[]).includes('reactions');
          guild_name = basic_guild.name;
        }
      }

      if (!includeReactions && channel.recipients) {
        includeReactions = true;
      }

      const messages: Message[] = around
        ? await MessageService.getMessagesAround(channel.id, around, limit)
        : await MessageService.getChannelMessages(
            channel.id,
            limit,
            before,
            after,
            creator.id,
            includeReactions,
          );

      const personalized = messages.map((m) => {
        const formatted = globalUtils.personalizeMessageObject(
          m,
          guild_name ?? undefined,
          req.client_build_date,
        );
        const author = formatted.author;

        author.public_flags = globalUtils.toPublicFlags(author.flags ?? 0);

        if (author.id !== creator.id) {
          delete author.flags;
        }

        return formatted;
      });

      return res.status(200).json(personalized);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.get(
  '/search',
  channelPermissionsMiddleware('READ_MESSAGES'),
  rateLimitMiddleware('messageSearching'),
  async (req: Request, res: Response) => {
    try {
      const type = normalizeChannelType(req.channel.type);

      if (type !== ChannelType.DM && type !== ChannelType.GROUPDM) {
        return res.status(403).json({
          code: 403,
          message: 'You cannot use this route outside of DMs/group DMs.',
        }); //?? what is the error here
      }

      const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);
      const content = str(req.query.content);

      const offset = Math.max(parseInt(str(req.query.offset) ?? '0', 10) || 0, 0);
      const limit_calc = parseInt(str(req.query.limit) ?? '25', 10);
      const limit = limit_calc > 0 && limit_calc <= 25 ? limit_calc : 25;
      const has = [req.query.has].flat().filter((x): x is string => typeof x === 'string');
      const include_nsfw = req.query.include_nsfw === 'true';

      const results = await ChannelService.getChannelMessages(
        req.channel.id,
        str(req.query.author_id),
        content,
        str(req.query.mentions), //user_id
        include_nsfw,
        str(req.query.max_id),
        str(req.query.min_id),
        limit,
        offset,
        has,
      );

      const hits: unknown[][] = [];

      for (const result of results.messages) {
        const { reactions: _reactions, ...rest } = result;

        hits.push([{ ...rest, hit: true }]);
      }

      return res.status(200).json({
        messages: hits,
        analytics_id: null,
        total_results: results.totalCount,
        doing_deep_historical_index: false,
        documents_indexed: true,
      });
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post(
  '/',
  instanceMiddleware('VERIFIED_EMAIL_REQUIRED'),
  channelPermissionsMiddleware('SEND_MESSAGES'),
  rateLimitMiddleware('sendMessage'),
  handleJsonAndMultipart,
  mergePayloadJson,
  validateWithMessageLimit(buildMessageCreateRequest),
  async (req: Request, res: Response) => {
    try {
      const account = req.account;
      const channel = req.channel;
      const body = req.body as MessageCreateRequest;
      const files = Array.isArray(req.files) ? req.files : [];
      const guild: Guild | undefined = channel.recipients ? undefined : req.guild;

      if (isVoiceChannel(channel)) {
        return res.status(400).json(errors.response_400.CANNOT_SEND_MESSAGES_IN_NON_TEXT_CHANNEL); //I mean we're cool with you doing that and everything but realistically, who is going to read these messages?
      } //To-do allow this because of Flicker.

      const { content } = body;
      let { tts } = body;

      if (!content && body.embeds.length === 0 && files.length === 0) {
        return res.status(400).json(errors.response_400.CANNOT_SEND_EMPTY_MESSAGE);
      }

      const mentions_data = await resolveMentions(content, channel, guild, account.id);

      if (!guild) {
        //DM/Group channel rules
        if (!(await validateDMRules(account, channel))) {
          return res.status(403).json(errors.response_403.CANNOT_SEND_MESSAGES_TO_THIS_USER);
        }
      } else {
        //Guild rules
        const hasEmojiFormat = /<:[\w-]+:\d+>/.test(content);

        if (hasEmojiFormat && guild.exclusions?.includes('custom_emoji')) {
          return res.status(400).json({
            code: 400,
            message: 'Custom emojis are disabled in this server due to its maximum support',
          });
        }

        const can = (permission: Parameters<typeof permissions.hasChannelPermissionTo>[3]) =>
          permissions.hasChannelPermissionTo(channel.id, guild.id, account.id, permission);

        if (tts && !(await can('SEND_TTS_MESSAGES'))) {
          tts = false; // not allowed
        }

        const slowmode = channel.rate_limit_per_user ?? 0;

        if (slowmode > 0 && !(await can('MANAGE_CHANNELS')) && !(await can('MANAGE_MESSAGES'))) {
          const key = `${account.id}-${channel.id}`;
          const ratelimit = slowmode * 1000;
          const currentTime = Date.now();
          const difference = currentTime - (ctx.slowmodeCache.get(key) ?? 0);

          if (difference < ratelimit) {
            return res.status(429).json({
              ...errors.response_429.SLOWMODE_RATE_LIMIT,
              retry_after: ratelimit - difference,
            });
          }

          clusterLimits.noteSlowmode(key, currentTime);
        } //Slowmode implementation
      }

      //So... discord removed the ability for users to create embeds in their messages way back in like 2020, killing the whole motive of self bots, but here at Oldcord, we don't care - just don't abuse our API.
      const embeds = processEmbeds(body.embeds);

      let file_details: Attachment[];

      try {
        file_details = await processAttachments(files, channel.id);
      } catch (error) {
        if (error instanceof HttpError) {
          return res.status(error.status).json({ code: error.status, message: error.message });
        }

        throw error;
      }

      //Write message
      const message = await MessageService.createMessage(
        channel.guild_id ?? null,
        channel.id,
        account.id,
        content,
        body.nonce,
        file_details,
        tts,
        mentions_data,
        embeds as EmbedObject[],
      );

      if (!message) {
        await removeAttachments(
          channel.id,
          file_details.map((f) => f.id),
        );
        logText('Message creation failed', 'error');

        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      if (guild && (mentions_data.mention_everyone || mentions_data.mention_here)) {
        await MessageService.incrementMentions(
          channel.id,
          guild.id,
          mentions_data.mention_here ? 'here' : 'everyone',
        );
      }

      if (guild) {
        await events.toChannel(guild.id, channel.id, 'MESSAGE_CREATE', message);
      } else {
        await globalUtils.pingPrivateChannel(channel);
        await events.toPrivateChannel(channel.id, 'MESSAGE_CREATE', message);
      }

      void MessageService.attachLinkEmbeds(message, guild?.id ?? null);

      if (!(await MessageService.acknowledgeMessage(account.id, channel.id, message.id, 0))) {
        logText('Message acknowledgement failed', 'error');

        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      await events.toUser(account.id, 'MESSAGE_ACK', {
        channel_id: channel.id,
        message_id: message.id,
        manual: false, //This is for if someone clicks mark as read
      });

      return res.status(200).json(message);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.delete(
  '/:messageid',
  messageMiddleware,
  messageInChannelMiddleware,
  instanceMiddleware('VERIFIED_EMAIL_REQUIRED'),
  channelPermissionsMiddleware('MANAGE_MESSAGES'),
  rateLimitMiddleware('deleteMessage'),
  async (req: Request, res: Response) => {
    try {
      const account = req.account;
      const message = req.message;
      const channel = req.channel;

      if (!channel.recipients && !channel.guild_id) {
        return res.status(404).json(errors.response_404.UNKNOWN_CHANNEL);
      }

      if (channel.recipients && message.author.id !== account.id) {
        return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
      }

      if (!(await MessageService.deleteMessage(message.id))) {
        logText('Message deletion failed', 'error');

        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      removeAttachments(
        channel.id,
        message.attachments.map((a) => a.id),
      ).catch((err: unknown) => {
        logText(err, 'error');
      });

      // logged after the delete succeeds, so the log never describes something that didn't happen
      const guildId = channel.guild_id;

      if (guildId && account.id !== message.author.id) {
        const recentLog = await AuditLogService.findRecent(
          guildId,
          account.id,
          AuditLogActionType.MESSAGE_DELETE,
          message.author.id,
        );

        if (recentLog && (recentLog.options as AuditLogOptions).channel_id === channel.id) {
          await AuditLogService.incrementCount(recentLog.id);
        } else {
          await AuditLogService.insertEntry(
            guildId,
            account.id,
            message.author.id,
            AuditLogActionType.MESSAGE_DELETE,
            null,
            [],
            { channel_id: channel.id, count: '1' },
          );
        }
      }

      const payload = { id: message.id, guild_id: channel.guild_id, channel_id: channel.id };

      if (channel.recipients) {
        await events.toPrivateChannel(channel.id, 'MESSAGE_DELETE', payload);
      } else {
        await events.toChannel(req.guild.id, channel.id, 'MESSAGE_DELETE', payload);
      }

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.patch(
  '/:messageid',
  messageMiddleware,
  messageInChannelMiddleware,
  instanceMiddleware('VERIFIED_EMAIL_REQUIRED'),
  rateLimitMiddleware('updateMessage'),
  validateWithMessageLimit(buildMessageUpdateRequest),
  async (req: Request, res: Response) => {
    try {
      const caller = req.account;
      const message = req.message;
      const channel = req.channel;
      const { content } = req.body as MessageUpdateRequest;

      if (!channel.recipients && !channel.guild_id) {
        return res.status(404).json(errors.response_404.UNKNOWN_CHANNEL);
      }

      if (message.author.id !== caller.id) {
        return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
      }

      const mentions = await resolveMentions(
        content,
        channel,
        channel.recipients ? undefined : req.guild,
        caller.id,
      );

      const update = await MessageService.updateMessage(message.id, content, mentions);

      if (!update) {
        logText('Message update failed', 'error');

        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      if (channel.recipients) {
        await events.toPrivateChannel(channel.id, 'MESSAGE_UPDATE', update);
      } else {
        await events.toChannel(req.guild.id, channel.id, 'MESSAGE_UPDATE', update);
      }

      return res.status(200).json(update);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post(
  '/bulk-delete',
  instanceMiddleware('VERIFIED_EMAIL_REQUIRED'),
  rateLimitMiddleware('bulkDeleteMessage'),
  validateBody(MessageBulkDeleteSchema, {
    message_ids: errors.response_400.INVALID_BULK_DELETE_COUNT,
  }),
  async (req: Request, res: Response) => {
    try {
      const account = req.account;
      const channel = req.channel;
      const { message_ids } = req.body as MessageBulkDeleteRequest;

      // bulk delete only exists for server channels
      if (!channel.guild_id) {
        return res.status(400).json(errors.response_400.INVALID_CHANNEL_TYPE_ACTION);
      }

      const canDelete = await permissions.hasChannelPermissionTo(
        channel.id,
        channel.guild_id,
        account.id,
        'MANAGE_MESSAGES',
      );

      // without MANAGE_MESSAGES, only your own messages are touched (as before)
      const targets = await prisma.message.findMany({
        where: {
          message_id: { in: message_ids },
          channel_id: channel.id,
          ...(!canDelete && { author_id: account.id }),
        },
        select: { message_id: true, attachments: { select: { attachment_id: true } } },
      });

      const deletedIds = targets.map((t) => t.message_id);

      if (deletedIds.length === 0) {
        return res.status(204).send();
      }

      await prisma.message.deleteMany({
        where: { message_id: { in: deletedIds }, channel_id: channel.id },
      });

      await MessageService.repairLastMessageId(channel.id, deletedIds);

      removeAttachments(
        channel.id,
        targets.flatMap((t) => t.attachments.map((a) => a.attachment_id)),
      ).catch((err: unknown) => {
        logText(err, 'error');
      });

      if (canDelete) {
        await AuditLogService.insertEntry(
          channel.guild_id,
          account.id,
          null,
          AuditLogActionType.MESSAGE_BULK_DELETE,
          null,
          [],
          { count: deletedIds.length.toString(), channel_id: channel.id },
        );
      }

      await events.toGuild(channel.guild_id, 'MESSAGE_DELETE_BULK', {
        ids: deletedIds,
        channel_id: channel.id,
        guild_id: channel.guild_id,
      });

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

// The message itself doesn't need to exist, clients can still hold a deleted last_message_id
router.post(
  '/:messageid/ack',
  instanceMiddleware('VERIFIED_EMAIL_REQUIRED'),
  rateLimitMiddleware('ackMessage'),
  validateBody(MessageAckSchema),
  async (req: Request, res: Response) => {
    try {
      const account = req.account;
      const channel = req.channel;
      const messageId = req.params.messageid as string;
      const { manual } = req.body as MessageAckRequest;

      if (!/^\d{1,20}$/.test(messageId)) {
        return res.status(404).json(errors.response_404.UNKNOWN_MESSAGE);
      }

      if (!(await MessageService.acknowledgeMessage(account.id, channel.id, messageId, 0))) {
        logText('Message acknowledgement failed', 'error');

        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      await events.toUser(account.id, 'MESSAGE_ACK', {
        channel_id: channel.id,
        message_id: messageId,
        manual, //This is for if someone clicks mark as read
      });

      return res.status(200).json({ token: globalUtils.generateAckToken(account.id, messageId) });
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

export default router;
