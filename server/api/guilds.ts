import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';
import type { ZodType } from 'zod';

import ctx from '../context.ts';
import type { Prisma } from '../generated/prisma/client/client.ts';
import dispatcher from '../helpers/dispatcher.ts';
import errors from '../helpers/errors.ts';
import globalUtils from '../helpers/globalutils.ts';
import lazyRequest from '../helpers/lazyRequest.ts';
import { logText } from '../helpers/logger.ts';
import {
  cacheForMiddleware,
  guildMiddleware,
  guildPermissionsMiddleware,
  instanceMiddleware,
  rateLimitMiddleware,
  subscriptionMiddleware,
  validateBody,
} from '../helpers/middlewares.ts';
import permissions from '../helpers/permissions.ts';
import { prisma } from '../prisma.ts';
import { AuditLogActionType, type AuditLogChange } from '../types/auditlog.ts';
import { ChannelType, type PermissionOverwrite } from '../types/channel.ts';
import type { Guild } from '../types/guild.ts';
import {
  buildChannelCreateRequest,
  buildGuildCreateRequest,
  buildGuildUpdateRequest,
  type ChannelCreateRequest,
  ChannelPositionsUpdateRequest as ChannelPositionsSchema,
  type ChannelPositionsUpdateRequest,
  type GuildCreateRequest,
  type GuildDeleteRequest,
  GuildDeleteRequest as GuildDeleteSchema,
  type GuildUpdateRequest,
  GuildWidgetUpdateRequest as GuildWidgetSchema,
  type GuildWidgetUpdateRequest,
  PruneDays,
  VanityUrlUpdateRequest as VanityUrlSchema,
  type VanityUrlUpdateRequest,
} from '../types/requests/guildRequests.ts';
import type { Session } from '../types/session.ts';
import type { User } from '../types/user.ts';
import bans from './bans.ts';
import emojis from './emojis.ts';
import members from './members.ts';
import roles from './roles.js';
import { AccountService } from './services/accountService.ts';
import { AuditLogService } from './services/auditLogService.ts';
import { ChannelService } from './services/channelService.ts';
import { GuildService } from './services/guildService.ts';

const router = Router({ mergeParams: true });

interface Limit {
  min: number;
  max: number;
}

const auditReason = (req: Request) =>
  (req.headers['x-audit-log-reason'] as string | undefined) ?? null;
const badPayload = { code: 400, message: 'Bad payload' };

const validateWithLimit =
  (key: 'guild_name' | 'channel_name', build: (limit: Limit) => ZodType) =>
  (req: Request, res: Response, next: NextFunction): void => {
    const limit = ctx.config?.limits[key];

    if (!limit) {
      logText(`Failed to get configured limits for ${key}`, 'error');
      res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      return;
    }

    validateBody(build(limit))(req, res, next);
  };

// 2016 clients get feature exclusions depending on the month
function regionExclusions(region: string, date: Date): string[] {
  const month = date.getMonth();

  if (region !== '2016' || date.getFullYear() !== 2016) return [];

  if (month > 3 && month <= 10) {
    return ['system_messages', 'custom_emoji', 'mention_indicators', 'reactions', 'categories'];
  }

  if (month > 10) return ['reactions', 'categories'];

  return [];
}

router.get(
  '/:guildid',
  guildMiddleware,
  cacheForMiddleware(60 * 10, 'private', false),
  (req: Request, res: Response) => {
    return res.status(200).json(req.guild);
  },
);

router.post(
  '/',
  instanceMiddleware('NO_GUILD_CREATION'),
  rateLimitMiddleware('createGuild'),
  validateWithLimit('guild_name', buildGuildCreateRequest),
  async (req: Request, res: Response) => {
    try {
      const creator = req.account;
      const client_date = req.client_build_date;
      const body = req.body as GuildCreateRequest;

      if (
        body.region !== 'everything' &&
        !globalUtils.canUseServer(client_date.getFullYear(), body.region)
      ) {
        return res.status(400).json({
          name: 'Year must be your current client build year or pick everything.',
        });
      }

      const guild = await GuildService.createGuild(
        creator.id,
        body.icon ?? null,
        body.name,
        body.region,
        regionExclusions(body.region, client_date),
        client_date,
      );

      if (!guild) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      const firstChannel = guild.channels[0];

      if (!req.channel_types_are_ints) {
        firstChannel.type = 'text';
      }

      const status = guild.presences?.[0]?.status ?? 'offline';
      const isOnline = status !== 'offline';
      const owner = guild.members[0]?.user;
      const joined_at = new Date().toISOString();

      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      const memberItem = owner
        ? {
            member: {
              user: globalUtils.miniUserObject(owner),
              roles: [],
              presence: {
                user: globalUtils.miniUserObject(owner),
                status,
                activities: [],
                game: null,
              },
              joined_at,
              mute: false,
              deaf: false,
            },
          }
        : null;

      const onlineCount = isOnline ? 1 : 0;
      const offlineCount = isOnline ? 0 : 1;

      const items = [
        { group: { id: 'online', count: onlineCount } },
        ...(isOnline && memberItem ? [memberItem] : []),
        { group: { id: 'offline', count: offlineCount } },
        ...(!isOnline && memberItem ? [memberItem] : []),
      ];

      await dispatcher.dispatchEventTo(creator.id, 'GUILD_CREATE', guild);
      await dispatcher.dispatchEventTo(creator.id, 'GUILD_MEMBER_LIST_UPDATE', {
        id: 'everyone',
        guild_id: guild.id,
        member_count: 1,
        groups: [
          { id: 'online', count: onlineCount },
          { id: 'offline', count: offlineCount },
        ],
        ops: [{ op: 'SYNC', range: [0, 99], items }],
      });

      return res.status(200).json(guild);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

async function guildDeleteRequest(req: Request, res: Response) {
  try {
    const user = req.account;
    const guild = req.guild;
    const { code } = req.body as GuildDeleteRequest;

    if (guild.owner_id === user.id) {
      if (code) {
        const valid = await AccountService.validateTotpCode(user.id, code);

        if (!valid) {
          return res.status(400).json(errors.response_400.INVALID_TWOFA_CODE);
        }
      }

      await dispatcher.dispatchEventInGuild(guild.id, 'GUILD_DELETE', { id: guild.id });

      if (!(await GuildService.delete(guild.id))) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      return res.status(204).send();
    }

    if (!(await GuildService.leave(user.id, guild.id))) {
      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }

    await dispatcher.dispatchEventTo(user.id, 'GUILD_DELETE', { id: guild.id });
    await dispatcher.dispatchEventInGuild(guild.id, 'GUILD_MEMBER_REMOVE', {
      type: 'leave',
      user: globalUtils.miniUserObject(user),
      guild_id: guild.id,
    });
    await lazyRequest.syncMemberList(guild.id, user.id);

    return res.status(204).send();
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
}

const deleteCodeErrors = { code: errors.response_400.INVALID_TWOFA_CODE };

//later 2016 guild deletion support - why the fuck do they do it like this?
router.post(
  '/:guildid/delete',
  rateLimitMiddleware('deleteGuild'),
  guildMiddleware,
  validateBody(GuildDeleteSchema, deleteCodeErrors),
  guildDeleteRequest,
);

router.delete(
  '/:guildid',
  rateLimitMiddleware('deleteGuild'),
  guildMiddleware,
  validateBody(GuildDeleteSchema, deleteCodeErrors),
  guildDeleteRequest,
);

// UNFORTUNAAAATELY to keep the data fresh it is best advised that we dont cache the response at all.

router.get(
  '/:guildid/messages/search',
  guildMiddleware,
  guildPermissionsMiddleware('READ_MESSAGE_HISTORY'),
  rateLimitMiddleware('messageSearching'),
  async (req: Request, res: Response) => {
    try {
      const account = req.account;
      const guild = req.guild;
      const channelsMap = new Map(guild.channels.map((c) => [c.id, c]));

      const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);

      const content = str(req.query.content);
      const channel_id = str(req.query.channel_id);

      if (channel_id && !channelsMap.has(channel_id)) {
        return res.status(404).json(errors.response_404.UNKNOWN_CHANNEL);
      }

      const offset = Math.max(parseInt(str(req.query.offset) ?? '0', 10) || 0, 0);
      const limit_calc = parseInt(str(req.query.limit) ?? '50', 10);
      const limit = limit_calc > 0 && limit_calc <= 50 ? limit_calc : 50;
      const has = [req.query.has].flat().filter((x): x is string => typeof x === 'string');
      const include_nsfw = req.query.include_nsfw === 'true';

      const results = await GuildService.getGuildMessages(
        guild.id,
        str(req.query.author_id),
        content,
        channel_id,
        str(req.query.mentions), //user_id
        include_nsfw,
        str(req.query.max_id),
        str(req.query.min_id),
        limit,
        offset,
        has,
      );

      const hits: unknown[][] = [];
      let minus = 0;

      for (const result of results.messages) {
        const channel = channelsMap.get(result.channel_id);

        if (!channel) continue;

        const canRead = await permissions.hasChannelPermissionTo(
          channel.id,
          guild.id,
          account.id,
          'READ_MESSAGES',
        );

        if (canRead) {
          const { reactions: _reactions, ...rest } = result;

          hits.push([{ ...rest, hit: true }]);
        } else {
          minus++;
        }
      }

      return res.status(200).json({
        messages: hits,
        analytics_id: null,
        total_results: results.totalCount - minus,
        doing_deep_historical_index: false,
        documents_indexed: true,
      });
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

const AUDITED_GUILD_FIELDS = [
  'name',
  'afk_channel_id',
  'afk_timeout',
  'icon',
  'splash',
  'banner',
  'default_message_notifications',
  'verification_level',
  'explicit_content_filter',
  'system_channel_id',
] as const;

router.patch(
  '/:guildid',
  guildMiddleware,
  guildPermissionsMiddleware('MANAGE_GUILD'),
  rateLimitMiddleware('updateGuild'),
  validateWithLimit('guild_name', buildGuildUpdateRequest),
  async (req: Request, res: Response) => {
    try {
      const sender = req.account;
      const guild = req.guild;
      const body = req.body as GuildUpdateRequest;

      if (body.region && body.region !== guild.region && body.region !== 'everything') {
        return res.status(400).json({
          region:
            'Cannot change the oldcord year region for this server at this time. Try again later.',
        });
      }

      // ---------- Ownership transfer (nothing else is applied when owner_id is sent) ----------
      if (body.owner_id) {
        if (guild.owner_id !== sender.id) {
          return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
        }

        if (body.owner_id === sender.id) {
          return res.status(400).json({
            code: 400,
            message: 'Cannot change the new owner to the current owner',
          });
        }

        if (!guild.members.some((x) => x.user.id === body.owner_id)) {
          return res.status(404).json(errors.response_404.UNKNOWN_MEMBER);
        }

        if (!(await GuildService.transferGuildOwnership(guild.id, body.owner_id))) {
          return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
        }

        await AuditLogService.insertEntry(
          guild.id,
          sender.id,
          guild.id,
          AuditLogActionType.GUILD_UPDATE,
          null,
          [{ key: 'owner_id', old_value: guild.owner_id, new_value: body.owner_id }],
          {},
        );

        const transferred = await GuildService.getById(guild.id);

        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (!transferred) {
          return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
        }

        await dispatcher.dispatchEventInGuild(guild.id, 'GUILD_UPDATE', transferred);

        return res.status(200).json(transferred);
      }

      const channelIds = new Set(guild.channels.map((c) => c.id));

      for (const id of [body.afk_channel_id, body.system_channel_id]) {
        if (id && !channelIds.has(id)) {
          return res.status(404).json(errors.response_404.UNKNOWN_CHANNEL);
        }
      }

      const current = guild as unknown as Record<string, unknown>;
      const auditChanges: AuditLogChange[] = [];

      for (const key of AUDITED_GUILD_FIELDS) {
        const newValue = body[key];

        if (newValue !== undefined && newValue !== current[key]) {
          auditChanges.push({ key, old_value: current[key], new_value: newValue });
        }
      }

      const update = await GuildService.updateGuild(
        guild.id,
        body.afk_channel_id ?? null,
        body.afk_timeout ?? 300,
        body.icon ?? null,
        body.splash ?? null,
        body.banner ?? null,
        body.name ?? '',
        body.default_message_notifications ?? 0,
        body.verification_level ?? 0,
        body.explicit_content_filter ?? 0,
        body.system_channel_id ?? null,
      );

      if (!update) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      if (auditChanges.length > 0) {
        await AuditLogService.insertEntry(
          guild.id,
          sender.id,
          guild.id,
          AuditLogActionType.GUILD_UPDATE,
          auditReason(req),
          auditChanges,
          {},
        );
      }

      const updated = await GuildService.getById(guild.id);

      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (!updated) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      await dispatcher.dispatchEventInGuild(guild.id, 'GUILD_UPDATE', updated);

      return res.status(200).json(updated);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

// members with no roles who haven't been seen for `days` days, never the owner
const pruneWhere = (guild: Guild, days: number): Prisma.MemberWhereInput => ({
  guild_id: guild.id,
  user_id: { not: guild.owner_id },
  roles: { equals: [] },
  user: { last_seen_at: { lt: new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString() } },
});

const parseDays = (req: Request) =>
  PruneDays.safeParse(req.query.days ?? (req.body as { days?: unknown } | undefined)?.days ?? 7);

router.get(
  '/:guildid/prune',
  guildMiddleware,
  guildPermissionsMiddleware('KICK_MEMBERS'),
  async (req: Request, res: Response) => {
    try {
      const days = PruneDays.safeParse(req.query.days ?? 7);

      if (!days.success) {
        return res.status(400).json({ code: 400, days: 'Must be between 1 and 30.' });
      }

      const count = await prisma.member.count({ where: pruneWhere(req.guild, days.data) });

      return res.status(200).json({ pruned: count });
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post(
  '/:guildid/prune',
  guildMiddleware,
  guildPermissionsMiddleware('MANAGE_GUILD'),
  async (req: Request, res: Response) => {
    try {
      const guild = req.guild;
      const parsed = parseDays(req);

      if (!parsed.success) {
        return res.status(400).json({ code: 400, days: 'Must be between 1 and 30.' });
      }

      const days = parsed.data;

      const toPrune = await prisma.member.findMany({
        where: pruneWhere(guild, days),
        select: {
          user_id: true,
          user: {
            select: { username: true, discriminator: true, avatar: true, bot: true, id: true },
          },
        },
      });

      if (toPrune.length > 0) {
        await prisma.member.deleteMany({
          where: { guild_id: guild.id, user_id: { in: toPrune.map((m) => m.user_id) } },
        });

        for (const member of toPrune) {
          await dispatcher.dispatchEventInGuild(guild.id, 'GUILD_MEMBER_REMOVE', {
            type: 'prune',
            user: globalUtils.miniUserObject(member.user as User),
            guild_id: guild.id,
          });
        }

        await AuditLogService.insertEntry(
          guild.id,
          req.account.id,
          null,
          AuditLogActionType.MEMBER_PRUNE,
          auditReason(req),
          [],
          { delete_member_days: days.toString(), members_removed: toPrune.length.toString() },
        );
      }

      await lazyRequest.syncMemberList(guild.id, req.account.id);

      return res.status(200).json({ pruned: toPrune.length });
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.put(
  '/:guildid/premium/subscriptions',
  guildMiddleware,
  rateLimitMiddleware('subscriptions'),
  async (req: Request, res: Response) => {
    try {
      const tryBoostServer = await GuildService.createGuildSubscription(
        req.account.id,
        req.guild.id,
      );

      if (!tryBoostServer) {
        return res.status(400).json({
          code: 400,
          message: 'Failed to boost. Please try again.', //find the actual fail msg??
        });
      }

      return res.status(200).json(tryBoostServer);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.delete(
  '/:guildid/premium/subscriptions/:subscriptionid',
  guildMiddleware,
  subscriptionMiddleware,
  rateLimitMiddleware('subscriptions'),
  async (req: Request, res: Response) => {
    try {
      await GuildService.removeSubscription(req.subscription);

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.get(
  '/:guildid/premium/subscriptions',
  guildMiddleware,
  cacheForMiddleware(60 * 5, 'private', false),
  async (req: Request, res: Response) => {
    try {
      return res.status(200).json(await GuildService.getGuildSubscriptions(req.guild.id));
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.get(
  '/:guildid/embed',
  guildMiddleware,
  cacheForMiddleware(60 * 30, 'private', false),
  async (req: Request, res: Response) => {
    try {
      const widget = await GuildService.getGuildWidget(req.guild.id);

      if (!widget) {
        return res.status(200).json({
          enabled: false,
          channel_id: null,
        });
      }

      return res.status(200).json(widget);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.patch(
  '/:guildid/embed',
  guildMiddleware,
  guildPermissionsMiddleware('MANAGE_GUILD'),
  validateBody(GuildWidgetSchema),
  async (req: Request, res: Response) => {
    try {
      const guild = req.guild;
      const { channel_id, enabled } = req.body as GuildWidgetUpdateRequest;

      if (channel_id && !guild.channels.some((c) => c.id === channel_id)) {
        return res.status(404).json(errors.response_404.UNKNOWN_CHANNEL);
      }

      const update = await GuildService.updateGuildWidget(
        guild.id,
        channel_id ?? '',
        enabled ?? false,
      );

      if (!update) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      } //should we return something specific here? like 404 no guild widget found or?

      return res.status(200).json(update);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.get(
  '/:guildid/audit-logs',
  guildMiddleware,
  guildPermissionsMiddleware('VIEW_AUDIT_LOG'),
  cacheForMiddleware(60 * 5, 'private', false),
  async (req: Request, res: Response) => {
    try {
      const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);
      const limit = Math.min(Math.max(parseInt(str(req.query.limit) ?? '50', 10) || 50, 1), 100);
      const actionRaw = parseInt(str(req.query.action_type) ?? '', 10);

      const entries = await AuditLogService.getAuditLogEntries(
        req.guild.id,
        limit,
        Number.isNaN(actionRaw) ? undefined : actionRaw,
        str(req.query.before),
        str(req.query.user_id),
        req.client_build_date,
      );

      return res.status(200).json(entries);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.get(
  '/:guildid/invites',
  guildMiddleware,
  guildPermissionsMiddleware('MANAGE_GUILD'),
  async (req: Request, res: Response) => {
    try {
      return res.status(200).json(await GuildService.getGuildInvites(req.guild.id));
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post(
  '/:guildid/channels',
  guildMiddleware,
  guildPermissionsMiddleware('MANAGE_CHANNELS'),
  rateLimitMiddleware('createChannel'),
  validateWithLimit('channel_name', buildChannelCreateRequest),
  async (req: Request, res: Response) => {
    try {
      const guild = req.guild;
      const body = req.body as ChannelCreateRequest;

      const perGuildLimit = ctx.config?.limits.channels_per_guild;

      if (!perGuildLimit) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      const channels = guild.channels;

      if (channels.length >= perGuildLimit.max) {
        return res.status(400).json({
          code: 400,
          message: `Maximum number of channels per guild exceeded (${perGuildLimit.max.toString()})`,
        });
      }

      const numberType =
        typeof body.type === 'string'
          ? body.type === 'text'
            ? ChannelType.TEXT
            : ChannelType.VOICE
          : body.type;

      let parent_id: string | null = null;

      if (body.parent_id) {
        if (!channels.some((x) => x.id === body.parent_id && x.type === ChannelType.CATEGORY)) {
          return res.status(404).json(errors.response_404.UNKNOWN_CHANNEL);
        }

        if (
          numberType !== ChannelType.TEXT &&
          numberType !== ChannelType.VOICE &&
          numberType !== ChannelType.NEWS
        ) {
          return res.status(400).json({
            code: 400,
            message: "You're a wizard harry, how the bloody hell did you manage to do that?",
          });
        }

        parent_id = body.parent_id;
      }

      const channel = await ChannelService.createChannel(
        guild.id,
        body.name,
        numberType,
        channels.length + 1,
        [],
        null,
        parent_id,
        body.permission_overwrites as PermissionOverwrite[],
      );

      if (!channel) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      // clients that sent 'text' or 'voice' get that style back
      channel.type = typeof body.type === 'string' ? body.type : numberType;

      await AuditLogService.insertEntry(
        guild.id,
        req.account.id,
        channel.id,
        AuditLogActionType.CHANNEL_CREATE,
        auditReason(req),
        [
          { key: 'name', new_value: body.name },
          { key: 'type', new_value: numberType },
          { key: 'parent_id', new_value: parent_id },
        ],
        {},
      );

      await dispatcher.dispatchEventInGuild(guild.id, 'CHANNEL_CREATE', function (this: Session) {
        return globalUtils.personalizeChannelObject(this.socket, channel);
      });

      return res.status(200).json(channel);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.patch(
  '/:guildid/channels',
  guildMiddleware,
  guildPermissionsMiddleware('MANAGE_CHANNELS'),
  rateLimitMiddleware('updateChannel'),
  validateBody(ChannelPositionsSchema, { '': badPayload }),
  async (req: Request, res: Response) => {
    try {
      const guild = req.guild;
      const items = req.body as ChannelPositionsUpdateRequest;
      const channels = guild.channels;

      // every channel must exist before anything is changed
      if (!items.every((i) => channels.some((c) => c.id === i.id))) {
        return res.status(404).json(errors.response_404.UNKNOWN_CHANNEL);
      }

      const ret = [];

      for (const item of items) {
        const channel = channels.find((x) => x.id === item.id);

        if (!channel) continue;

        const auditChanges: AuditLogChange[] = [];

        if (item.position !== undefined && channel.position !== item.position) {
          auditChanges.push({
            key: 'position',
            old_value: channel.position,
            new_value: item.position,
          });
        }

        if (item.parent_id !== undefined && channel.parent_id !== item.parent_id) {
          auditChanges.push({
            key: 'parent_id',
            old_value: channel.parent_id,
            new_value: item.parent_id,
          });
        }

        // a copy, so the cached channel isn't changed before the DB write succeeds
        const updated = { ...channel };

        if (item.position !== undefined) updated.position = item.position;

        if (item.parent_id === null) {
          updated.parent_id = null;
        } else if (
          item.parent_id &&
          channels.some((x) => x.id === item.parent_id && x.type === ChannelType.CATEGORY)
        ) {
          updated.parent_id = item.parent_id;
        }

        if (!(await ChannelService.updateChannel(updated.id, updated))) {
          return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
        }

        if (auditChanges.length > 0) {
          await AuditLogService.insertEntry(
            guild.id,
            req.account.id,
            updated.id,
            AuditLogActionType.CHANNEL_UPDATE,
            auditReason(req),
            auditChanges,
            {},
          );
        }

        if (!req.channel_types_are_ints) {
          updated.type = updated.type === ChannelType.VOICE ? 'voice' : 'text';
        }

        ret.push(updated);

        await dispatcher.dispatchEventToAllPerms(
          guild.id,
          updated.id,
          'READ_MESSAGES',
          'CHANNEL_UPDATE',
          updated,
        );
      }

      return res.status(200).json(ret);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post('/:guildid/ack', (_req: Request, res: Response) => {
  return res.status(204).send(); //to-do
});

router.use('/:guildid/roles', guildMiddleware, roles);
router.use('/:guildid/members', guildMiddleware, members);
router.use('/:guildid/bans', guildMiddleware, bans);
router.use('/:guildid/emojis', guildMiddleware, emojis);

//too little to make a route for it,

router.get(
  '/:guildid/webhooks',
  guildMiddleware,
  guildPermissionsMiddleware('MANAGE_WEBHOOKS'),
  cacheForMiddleware(60 * 5, 'private', false),
  (req: Request, res: Response) => {
    return res.status(200).json(req.guild.webhooks);
  },
);

router.get(
  '/:guildid/regions',
  guildMiddleware,
  cacheForMiddleware(60 * 60 * 5, 'private', false),
  (_req: Request, res: Response) => {
    return res.status(200).json(globalUtils.getRegions());
  },
);

router.get(
  '/:guildid/integrations',
  guildMiddleware,
  guildPermissionsMiddleware('MANAGE_GUILD'),
  (_req: Request, res: Response) => {
    return res.status(200).json([]);
  },
); //Stubbed for now

router.get(
  '/:guildid/vanity-url',
  guildMiddleware,
  guildPermissionsMiddleware('ADMINISTRATOR'),
  cacheForMiddleware(60 * 10, 'private', false),
  (req: Request, res: Response) => {
    return res.status(200).json({ code: req.guild.vanity_url_code });
  },
);

router.patch(
  '/:guildid/vanity-url',
  guildMiddleware,
  guildPermissionsMiddleware('ADMINISTRATOR'),
  validateBody(VanityUrlSchema, {
    code: { code: 400, message: 'Vanity URL is taken or invalid.' },
  }),
  async (req: Request, res: Response) => {
    try {
      const code = (req.body as VanityUrlUpdateRequest).code ?? null;

      const result = await GuildService.updateGuildVanity(req.guild.id, code);

      if (result.error === 'VANITY_ALREADY_EXISTS') {
        return res.status(400).json({ code: 400, message: 'Vanity URL is taken or invalid.' });
      }

      if (!result.success) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      req.guild.vanity_url_code = code;

      return res.status(200).json({ code: result.vanity_url });
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.get('/:guildid/application-command-index', (_req: Request, res: Response) => {
  return res.status(403).json({
    code: 403,
    message:
      'This is a v9 endpoint, we will not implement the full set of v9. Do not make an issue about this.',
  });
});

export default router;
