/* eslint-disable @typescript-eslint/no-unnecessary-condition */
/* eslint-disable @typescript-eslint/no-unsafe-enum-comparison */
import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';
import type { ZodType } from 'zod';

import { events } from '../bus/publish.ts';
import ctx from '../context.ts';
import errors from '../helpers/errors.ts';
import globalUtils from '../helpers/globalutils.ts';
import lazyRequest from '../helpers/lazyRequest.ts';
import { logText } from '../helpers/logger.ts';
import {
  cacheForMiddleware,
  channelMiddleware,
  channelPermissionsMiddleware,
  instanceMiddleware,
  privateChannelAccessMiddleware,
  rateLimitMiddleware,
  recipientMiddleware,
  validateBody,
} from '../helpers/middlewares.ts';
import permissions from '../helpers/permissions.ts';
import { prisma } from '../prisma.ts';
import { AuditLogActionType, type AuditLogChange } from '../types/auditlog.ts';
import { type Channel, ChannelType, type PermissionOverwrite } from '../types/channel.ts';
import { MessageType } from '../types/message.ts';
import {
  buildChannelUpdateRequest,
  type ChannelInviteCreateRequest,
  ChannelInviteCreateRequest as InviteSchema,
  type ChannelPermissionOverwriteRequest,
  ChannelPermissionOverwriteRequest as OverwriteSchema,
  type ChannelUpdateRequest,
  type ChannelWebhookCreateRequest,
  ChannelWebhookCreateRequest as WebhookSchema,
  PERMISSION_TYPE_ERROR,
} from '../types/requests/channelRequests.ts';
import messages from './messages.js';
import pins from './pins.js';
import { AuditLogService } from './services/auditLogService.ts';
import { ChannelService } from './services/channelService.ts';
import { InviteService } from './services/inviteService.ts';
import { MessageService } from './services/messageService.ts';
import { WebhookService, type WebhookWithCreator } from './services/webhookService.ts';

const router = Router({ mergeParams: true });
const auditReason = (req: Request) =>
  (req.headers['x-audit-log-reason'] as string | undefined) ?? null;
const channelType = (req: Request): number => Number(req.channel.type);
const isGroupDm = (req: Request) => channelType(req) === ChannelType.GROUPDM;

const validateWithNameLimit =
  (build: (limit: { min: number; max: number }) => ZodType) =>
  (req: Request, res: Response, next: NextFunction): void => {
    const limit = ctx.config?.limits.channel_name;

    if (!limit) {
      logText('Failed to get configured limits for channel_name', 'error');
      res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      return;
    }

    validateBody(build(limit))(req, res, next);
  };

router.get(
  '/:channelid',
  channelMiddleware,
  privateChannelAccessMiddleware,
  channelPermissionsMiddleware('READ_MESSAGES'),
  cacheForMiddleware(60 * 5, 'private', false),
  (req: Request, res: Response) => {
    return res
      .status(200)
      .json(globalUtils.personalizeChannelObject(req, req.channel, req.account)); //req.account is a dirty hack ok
  },
);

router.post(
  '/:channelid/typing',
  channelMiddleware,
  privateChannelAccessMiddleware,
  instanceMiddleware('VERIFIED_EMAIL_REQUIRED'),
  channelPermissionsMiddleware('SEND_MESSAGES'),
  rateLimitMiddleware('typing'),
  async (req: Request, res: Response) => {
    try {
      const channel = req.channel;
      const account = req.account;

      const base = {
        channel_id: channel.id,
        guild_id: channel.guild_id,
        user_id: account.id,
        timestamp: new Date().toISOString(),
      };

      if (channel.guild_id) {
        await events.toChannel(req.guild.id, channel.id, 'TYPING_START', {
          ...base,
          member: req.member,
        });
      } else {
        await events.toPrivateChannel(channel.id, 'TYPING_START', {
          ...base,
          member: {
            joined_at: new Date().toISOString(),
            deaf: false,
            mute: false,
            nick: null,
            roles: [],
            user: globalUtils.miniUserObject(account),
          },
        });
      }

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

const GUILD_TRACKED_FIELDS = [
  'name',
  'position',
  'topic',
  'nsfw',
  'rate_limit_per_user',
  'bitrate',
  'user_limit',
] as const;

router.patch(
  '/:channelid',
  channelMiddleware,
  privateChannelAccessMiddleware,
  instanceMiddleware('VERIFIED_EMAIL_REQUIRED'),
  channelPermissionsMiddleware('MANAGE_CHANNELS'),
  rateLimitMiddleware('updateChannel'),
  validateWithNameLimit(buildChannelUpdateRequest),
  async (req: Request, res: Response) => {
    try {
      const channel = req.channel;
      const body = req.body as ChannelUpdateRequest;
      const groupDm = isGroupDm(req);

      if (!channel.guild_id && !groupDm) {
        return res.status(404).json(errors.response_404.UNKNOWN_CHANNEL); //Can only modify guild channels lol -- okay update, they can modify group channels too
      }

      const updated: Channel = { ...channel };

      if (groupDm) {
        // group DMs only have a name and an icon
        if (body.name) updated.name = body.name;
        if (body.icon !== undefined) updated.icon = body.icon;
      } else {
        const type = channelType(req);

        if (body.name) updated.name = body.name.replace(/ /g, '-');
        if (body.position !== undefined) updated.position = body.position;

        if (type === ChannelType.TEXT) {
          if (body.topic !== undefined) updated.topic = body.topic;
          if (body.nsfw !== undefined) updated.nsfw = body.nsfw;
          if (body.rate_limit_per_user !== undefined)
            updated.rate_limit_per_user = body.rate_limit_per_user;
        }

        if (type === ChannelType.VOICE) {
          if (body.user_limit !== undefined) updated.user_limit = body.user_limit;
          if (body.bitrate !== undefined) updated.bitrate = body.bitrate;
        }

        if (body.permission_overwrites) {
          updated.permission_overwrites = body.permission_overwrites as PermissionOverwrite[];
        }
      }

      const outcome = await ChannelService.updateChannel(channel.id, updated);

      if (!outcome) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      if (
        channel.guild_id &&
        channelType(req) === ChannelType.CATEGORY &&
        body.permission_overwrites
      ) {
        await ChannelService.syncCategoryOverwrites(
          channel.guild_id,
          channel.id,
          channel.permission_overwrites ?? [],
          updated.permission_overwrites ?? [],
        );
      }

      if (groupDm) {
        await events.toPrivateChannel(outcome.id, 'CHANNEL_UPDATE', outcome, 'personalizeChannel');

        // "<user> changed the channel name: <name>" / "<user> changed the channel icon."
        const systemMessages: [MessageType, unknown[]][] = [];

        if (updated.name !== channel.name && updated.name) {
          systemMessages.push([MessageType.CHANNEL_NAME_CHANGE, [req.account, updated.name]]);
        }

        if (updated.icon !== channel.icon) {
          systemMessages.push([MessageType.CHANNEL_ICON_CHANGE, [req.account]]);
        }

        for (const [type, props] of systemMessages) {
          const message = await MessageService.createSystemMessage(null, channel.id, type, props);

          if (message) {
            await events.toPrivateChannel(channel.id, 'MESSAGE_CREATE', message);
          }
        }

        return res.status(200).json(outcome);
      }

      const before = channel as unknown as Record<string, unknown>;
      const after = updated as unknown as Record<string, unknown>;
      const auditChanges: AuditLogChange[] = [];

      for (const key of GUILD_TRACKED_FIELDS) {
        if (after[key] !== before[key]) {
          auditChanges.push({ key, old_value: before[key] ?? null, new_value: after[key] ?? null });
        }
      }

      if (auditChanges.length > 0 && channel.guild_id) {
        await AuditLogService.insertEntry(
          channel.guild_id,
          req.account.id,
          channel.id,
          AuditLogActionType.CHANNEL_UPDATE,
          auditReason(req),
          auditChanges,
          {},
        );
      }

      const response: Channel = req.channel_types_are_ints
        ? updated
        : { ...updated, type: channelType(req) === ChannelType.VOICE ? 'voice' : 'text' };

      if (channel.guild_id) {
        await events.toPermission(
          channel.guild_id,
          channel.id,
          'READ_MESSAGES',
          'CHANNEL_UPDATE',
          updated,
          'personalizeChannel',
        );
      }

      return res.status(200).json(response);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.get(
  '/:channelid/invites',
  channelMiddleware,
  instanceMiddleware('VERIFIED_EMAIL_REQUIRED'),
  channelPermissionsMiddleware('MANAGE_CHANNELS'),
  cacheForMiddleware(60 * 5, 'private', false),
  async (req: Request, res: Response) => {
    try {
      return res.status(200).json(await ChannelService.getChannelInvites(req.channel.id));
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.get(
  '/:channelid/call',
  channelMiddleware,
  privateChannelAccessMiddleware,
  async (req: Request, res: Response) => {
    try {
      if (
        req.channel.guild_id ||
        (req.channel.type !== ChannelType.GROUPDM && req.channel.type !== ChannelType.DM)
      ) {
        //When would it not be a DM / group DM channel ?? Just a sanity check Ig
        return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
      }

      const otherUsers = req.channel.recipients?.filter((x) => x.id !== req.account.id);

      if (
        otherUsers &&
        otherUsers.length > 0 &&
        !(await globalUtils.areWeFriends(req.account.id, otherUsers[0].id))
      ) {
        return res.status(200).json({ ringable: false });
      }

      return res.status(200).json({ ringable: true });
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post(
  '/:channelid/call/ring',
  channelMiddleware,
  privateChannelAccessMiddleware,
  async (req: Request, res: Response) => {
    try {
      const channel = req.channel;
      const actor = req.account;

      if (channel.guild_id) {
        return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
      }

      const call_msg = await MessageService.createSystemMessage(
        null,
        channel.id,
        MessageType.CALL,
        [actor],
      );

      if (!call_msg) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      await events.toPrivateChannel(channel.id, 'MESSAGE_CREATE', call_msg);

      const otherRecipients = (channel.recipients ?? []).filter((user) => user.id !== actor.id);

      if (otherRecipients.length === 0) {
        return res.status(204).send();
      }

      const ringPayload = {
        channel_id: channel.id,
        message_id: call_msg.id,
        region: 'sydney',
        ringing: otherRecipients.map((r) => r.id),
      };

      await Promise.all(
        otherRecipients.map((r) => events.toUser(r.id, 'CALL_CREATE', ringPayload)),
      );

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');
      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post(
  '/:channelid/call/stop-ringing',
  channelMiddleware,
  privateChannelAccessMiddleware,
  async (req: Request, res: Response) => {
    try {
      const channel = req.channel;

      await Promise.all(
        (channel.recipients ?? []).map((r) =>
          events.toUser(r.id, 'CALL_DELETE', {
            channel_id: channel.id,
          }),
        ),
      );

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');
      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post(
  '/:channelid/invites',
  channelMiddleware,
  instanceMiddleware('VERIFIED_EMAIL_REQUIRED'),
  channelPermissionsMiddleware('CREATE_INSTANT_INVITE'),
  validateBody(InviteSchema),
  async (req: Request, res: Response) => {
    try {
      const sender = req.account;
      const channel = req.channel;
      const { max_age, max_uses, temporary, xkcdpass, regenerate } =
        req.body as ChannelInviteCreateRequest;

      if (!channel.guild_id) {
        return res.status(400).json(errors.response_400.INVALID_CHANNEL_TYPE_ACTION);
      }

      const perGuildLimit = ctx.config?.limits.invites_per_guild;

      if (!perGuildLimit) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      if (ctx.config?.instance.flags.includes('NO_INVITE_CREATION')) {
        return res.status(400).json({ code: 400, message: 'Creating invites is not allowed.' }); //make an error code
      }

      const guildInviteCount = await prisma.invite.count({
        where: {
          guild_id: channel.guild_id,
        },
      });

      if (guildInviteCount >= perGuildLimit.max) {
        return res.status(400).json({
          code: 400,
          message: `Maximum number of invites per guild exceeded (${perGuildLimit.max.toString()})`,
        });
      }

      const result = await InviteService.createInvite(
        channel.guild_id,
        channel.id,
        sender.id,
        temporary,
        max_uses,
        max_age,
        xkcdpass,
        regenerate,
      );

      if (!result) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      const { invite, created } = result;

      if (!created) {
        return res.status(200).json(invite);
      }

      await AuditLogService.insertEntry(
        channel.guild_id,
        sender.id,
        invite.code,
        AuditLogActionType.INVITE_CREATE,
        null,
        [
          { key: 'code', new_value: invite.code },
          { key: 'channel_id', new_value: channel.id },
          { key: 'max_age', new_value: invite.max_age },
          { key: 'max_uses', new_value: invite.max_uses },
          { key: 'temporary', new_value: invite.temporary },
        ],
        {},
      );

      return res.status(200).json(invite);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.use('/:channelid/messages', channelMiddleware, privateChannelAccessMiddleware, messages);

router.get(
  '/:channelid/webhooks',
  channelMiddleware,
  instanceMiddleware('VERIFIED_EMAIL_REQUIRED'),
  channelPermissionsMiddleware('MANAGE_WEBHOOKS'),
  async (req: Request, res: Response) => {
    try {
      const rows = await prisma.webhook.findMany({ where: { channel_id: req.channel.id } });

      // the old code threw the formatted results away and returned the raw rows
      // if _formatInternalWebhook is async, wrap this in Promise.all
      return res
        .status(200)
        .json(
          rows.map((webhook) =>
            WebhookService._formatInternalWebhook(webhook as WebhookWithCreator),
          ),
        );
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post(
  '/:channelid/webhooks',
  channelMiddleware,
  instanceMiddleware('VERIFIED_EMAIL_REQUIRED'),
  channelPermissionsMiddleware('MANAGE_WEBHOOKS'),
  validateBody(WebhookSchema),
  async (req: Request, res: Response) => {
    try {
      const account = req.account;
      const channel = req.channel;
      const { name } = req.body as ChannelWebhookCreateRequest;

      if (!channel.guild_id) {
        return res.status(400).json(errors.response_400.INVALID_CHANNEL_TYPE_ACTION);
      }

      const webhook = await WebhookService.createWebhook(
        channel.guild_id,
        account.id,
        channel.id,
        name,
      );

      if (!webhook) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      await AuditLogService.insertEntry(
        channel.guild_id,
        account.id,
        webhook.id,
        AuditLogActionType.WEBHOOK_CREATE,
        auditReason(req),
        [
          { key: 'name', new_value: webhook.name },
          { key: 'channel_id', new_value: channel.id },
          { key: 'avatar_hash', new_value: webhook.avatar },
        ],
        {},
      );

      return res.status(200).json(webhook);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.put(
  '/:channelid/permissions/:id',
  channelMiddleware,
  instanceMiddleware('VERIFIED_EMAIL_REQUIRED'),
  channelPermissionsMiddleware('MANAGE_ROLES'),
  validateBody(OverwriteSchema, { type: PERMISSION_TYPE_ERROR }), //cbf so im just doing what discord does
  async (req: Request, res: Response) => {
    try {
      const id = req.params.id as string;
      const channel = req.channel;
      const guild = req.guild;
      const {
        type,
        allow: rawAllow,
        deny: rawDeny,
      } = req.body as ChannelPermissionOverwriteRequest;

      if (!channel.guild_id) {
        return res.status(400).json(errors.response_400.INVALID_CHANNEL_TYPE_ACTION);
      }

      // the target must exist, checked before anything is written
      if (type === 'member' && !guild.members.some((x) => x.user.id === id)) {
        return res.status(404).json(errors.response_404.UNKNOWN_MEMBER);
      }

      const role = type === 'role' ? guild.roles.find((x) => x.id === id) : undefined;

      if (type === 'role' && !role) {
        return res.status(404).json(errors.response_404.UNKNOWN_ROLE);
      }

      // only keep bits that are real permissions
      const knownBits = Object.values(permissions.toObject() as Record<string, number>);
      let allow = 0;
      let deny = 0;

      for (const bit of knownBits) {
        if (rawAllow & bit) allow |= bit;
        if (rawDeny & bit) deny |= bit;
      }

      const overwrites = await ChannelService.getChannelPermissionOverwrites(channel.id);
      const index = overwrites.findIndex((x) => x.id === id);
      const entry = { id, allow, deny, type };
      const typeInt = type === 'role' ? 0 : 1;

      const auditChanges: AuditLogChange[] = [];
      const previous = index === -1 ? undefined : overwrites[index];
      const actorId = req.account.id;
      const privileged =
        guild.owner_id === actorId || (req.is_staff && req.staff_details.privilege >= 3);

      // only permissions you have yourself can be allowed or denied
      if (!privileged) {
        const changed =
          (allow ^ ((previous?.allow ?? 0) satisfies number)) |
          (deny ^ ((previous?.deny ?? 0) satisfies number));

        if ((changed & ~permissions.guildPermissionBits(guild, actorId)) !== 0) {
          return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
        }
      }

      if (!previous) {
        auditChanges.push(
          { key: 'allow', new_value: allow },
          { key: 'deny', new_value: deny },
          { key: 'type', new_value: typeInt },
          { key: 'id', new_value: id },
        );
      } else {
        if (previous.allow !== allow)
          auditChanges.push({ key: 'allow', old_value: previous.allow, new_value: allow });
        if (previous.deny !== deny)
          auditChanges.push({ key: 'deny', old_value: previous.deny, new_value: deny });
      }

      const updatedOverwrites = previous
        ? overwrites.map((o, i) => (i === index ? entry : o))
        : [...overwrites, entry];

      await ChannelService.updateChannelPermissionOverwrites(channel.id, updatedOverwrites);

      if (channelType(req) === ChannelType.CATEGORY) {
        await ChannelService.syncCategoryOverwrites(
          guild.id,
          channel.id,
          overwrites,
          updatedOverwrites,
        );
      }

      if (auditChanges.length > 0) {
        await AuditLogService.insertEntry(
          guild.id,
          req.account.id,
          channel.id,
          previous
            ? AuditLogActionType.CHANNEL_OVERWRITE_UPDATE
            : AuditLogActionType.CHANNEL_OVERWRITE_CREATE,
          auditReason(req),
          auditChanges,
          { id, type: typeInt.toString(), ...(role && { role_name: role.name }) },
        );
      }

      await events.toChannel(
        guild.id,
        channel.id,
        'CHANNEL_UPDATE',
        { ...channel, permission_overwrites: updatedOverwrites },
        'READ_MESSAGES',
        'personalizeChannel',
      );
      await lazyRequest.syncMemberList(guild.id, req.account.id); //do this just in case they deny/allow everyone to view a previously locked off/just unlocked channel

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.delete(
  '/:channelid/permissions/:id',
  channelMiddleware,
  instanceMiddleware('VERIFIED_EMAIL_REQUIRED'),
  channelPermissionsMiddleware('MANAGE_ROLES'),
  async (req: Request, res: Response) => {
    try {
      const id = req.params.id as string;
      const channel = req.channel;

      if (!channel.guild_id) {
        return res.status(400).json(errors.response_400.INVALID_CHANNEL_TYPE_ACTION);
      }

      const overwrites = await ChannelService.getChannelPermissionOverwrites(channel.id);
      const deleted = overwrites.find((x) => x.id === id);

      if (!deleted) {
        return res.status(404).json(errors.response_404.UNKNOWN_OVERWRITE);
      }

      const typeInt = deleted.type === 'role' ? 0 : 1;
      const remaining = overwrites.filter((x) => x.id !== id);

      await ChannelService.updateChannelPermissionOverwrites(channel.id, remaining);

      if (channelType(req) === ChannelType.CATEGORY) {
        await ChannelService.syncCategoryOverwrites(
          req.guild.id,
          channel.id,
          overwrites,
          remaining,
        );
      }

      const role =
        deleted.type === 'role' ? req.guild.roles.find((r) => r.id === deleted.id) : undefined;

      await AuditLogService.insertEntry(
        req.guild.id,
        req.account.id,
        channel.id,
        AuditLogActionType.CHANNEL_OVERWRITE_DELETE,
        auditReason(req),
        [
          { key: 'allow', old_value: deleted.allow },
          { key: 'deny', old_value: deleted.deny },
          { key: 'type', old_value: typeInt },
          { key: 'id', old_value: deleted.id },
        ],
        { id: deleted.id, type: typeInt.toString(), ...(role && { role_name: role.name }) },
      );

      await events.toChannel(req.guild.id, channel.id, 'CHANNEL_UPDATE', {
        ...channel,
        permission_overwrites: remaining,
        type: req.channel_types_are_ints
          ? channelType(req)
          : channelType(req) === ChannelType.VOICE
            ? 'voice'
            : 'text',
      });
      await lazyRequest.syncMemberList(req.guild.id, req.account.id);

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

//TODO: should have its own rate limit
router.put(
  '/:channelid/recipients/:recipientid',
  channelMiddleware,
  instanceMiddleware('VERIFIED_EMAIL_REQUIRED'),
  rateLimitMiddleware('updateMember'),
  recipientMiddleware,
  async (req: Request, res: Response) => {
    try {
      const sender = req.account;
      const channel = req.channel;
      const recipient = req.recipient;
      const current = channel.recipients ?? [];
      const type = channelType(req);

      if (type !== ChannelType.DM && type !== ChannelType.GROUPDM) {
        return res
          .status(403)
          .json({ code: 403, message: 'Cannot add members to this type of channel.' });
      }

      if (!current.some((x) => x.id === sender.id)) {
        return res.status(404).json(errors.response_404.UNKNOWN_CHANNEL);
      }

      if (current.some((x) => x.id === recipient.id)) {
        return res.status(400).json({ code: 400, message: 'That user is already in this group.' });
      }

      if (current.length > 9) {
        return res
          .status(403)
          .json({ code: 403, message: 'Maximum number of members for group reached (10).' });
      }

      const friendTargets = [...current.map((r) => r.id), recipient.id].filter(
        (id) => id !== sender.id,
      );
      const friendChecks = await Promise.all(
        friendTargets.map((id) => globalUtils.areWeFriends(sender.id, id)),
      );

      if (friendChecks.includes(false)) {
        return res
          .status(403)
          .json({ code: 403, message: 'You are not friends with the recipient.' });
      }

      const miniRecipient = globalUtils.miniUserObject(recipient);

      if (type === ChannelType.DM) {
        const memberIds = [...new Set([sender.id, ...current.map((r) => r.id), recipient.id])];

        const group = (await globalUtils.createChannel({
          guildId: null,
          name: null,
          type: ChannelType.GROUPDM,
          recipientIds: memberIds,
          ownerId: sender.id,
        })) as Channel;

        await globalUtils.pingPrivateChannel(group);

        const add_msg = await MessageService.createSystemMessage(
          null,
          group.id,
          MessageType.ADD_TO_GROUP,
          [sender, recipient],
        );

        await events.toPrivateChannel(group.id, 'MESSAGE_CREATE', add_msg);

        return res.status(204).send();
      }

      const recipients = [...current, miniRecipient];

      if (
        !(await ChannelService.updateChannelRecipients(
          channel.id,
          recipients.map((r) => r.id),
        ))
      ) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      await events.toPrivateChannel(
        channel.id,
        'CHANNEL_UPDATE',
        { ...channel, recipients },
        'personalizeChannel',
      );

      await globalUtils.pingPrivateChannelUser(channel.id, recipient.id);

      const add_msg = await MessageService.createSystemMessage(
        null,
        channel.id,
        MessageType.ADD_TO_GROUP,
        [sender, recipient],
      );

      await events.toPrivateChannel(channel.id, 'MESSAGE_CREATE', add_msg);

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.delete(
  '/:channelid/recipients/:recipientid',
  channelMiddleware,
  instanceMiddleware('VERIFIED_EMAIL_REQUIRED'),
  rateLimitMiddleware('updateMember'),
  recipientMiddleware,
  async (req: Request, res: Response) => {
    try {
      const sender = req.account;
      const channel = req.channel;
      const recipient = req.recipient;
      const current = channel.recipients ?? [];

      if (!isGroupDm(req)) {
        return res
          .status(403)
          .json({ code: 403, message: 'Cannot remove members from this type of channel.' });
      }

      if (channel.owner_id !== sender.id) {
        return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
      }

      if (recipient.id === sender.id) {
        return res
          .status(400)
          .json({ code: 400, message: 'Leave the group instead of removing yourself.' });
      }

      if (!current.some((x) => x.id === recipient.id)) {
        return res.status(404).json(errors.response_404.UNKNOWN_MEMBER);
      }

      const recipients = current.filter((r) => r.id !== recipient.id);

      if (
        !(await ChannelService.updateChannelRecipients(
          channel.id,
          recipients.map((r) => r.id),
        ))
      ) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      await ChannelService.closePrivateChannel(recipient.id, channel.id);

      //Notify everyone else
      await events.toPrivateChannel(
        channel.id,
        'CHANNEL_UPDATE',
        { ...channel, recipients },
        'personalizeChannel',
      );

      const remove_msg = await MessageService.createSystemMessage(
        null,
        channel.id,
        MessageType.REMOVE_FROM_GROUP,
        [sender, recipient],
      );

      await events.toPrivateChannel(channel.id, 'MESSAGE_CREATE', remove_msg);

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.delete(
  '/:channelid',
  channelMiddleware,
  instanceMiddleware('VERIFIED_EMAIL_REQUIRED'),
  channelPermissionsMiddleware('MANAGE_CHANNELS'),
  rateLimitMiddleware('deleteChannel'),
  async (req: Request, res: Response) => {
    try {
      const sender = req.account;
      const channel = req.channel;

      if (!channel.guild_id) {
        await ChannelService.closePrivateChannel(sender.id, channel.id);

        if (isGroupDm(req)) {
          const remaining = (channel.recipients ?? [])
            .filter((r) => r.id !== sender.id)
            .map((r) => globalUtils.miniUserObject(r));

          if (remaining.length === 0) {
            await ChannelService.deleteChannel(channel.id); //delete group channel to free up the db

            return res.status(204).send();
          }

          const updated: Channel = { ...channel, recipients: remaining };

          //handover logic
          if (channel.owner_id === sender.id) {
            updated.owner_id = remaining[0].id;

            if (!(await ChannelService.updateChannel(channel.id, updated, true))) {
              return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
            }
          }

          if (
            !(await ChannelService.updateChannelRecipients(
              channel.id,
              remaining.map((r) => r.id),
            ))
          ) {
            return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
          }

          await events.toPrivateChannel(
            channel.id,
            'CHANNEL_UPDATE',
            updated,
            'personalizeChannel',
          );
        }

        return res.status(204).send();
      }

      const guild = req.guild;

      if (guild.channels.length === 1) {
        return res
          .status(400)
          .json({ code: 400, message: 'You cannot delete all channels in this server' });
      } //Should we let them delete all channels in the server?

      const type = channelType(req);
      const auditChanges: AuditLogChange[] = [
        { key: 'name', old_value: channel.name },
        { key: 'type', old_value: type },
        { key: 'parent_id', old_value: channel.parent_id },
      ];

      if (type === ChannelType.TEXT) {
        auditChanges.push({ key: 'topic', old_value: channel.topic ?? '' });

        if (channel.rate_limit_per_user !== undefined) {
          auditChanges.push({ key: 'rate_limit_per_user', old_value: channel.rate_limit_per_user });
        }
      }

      if (type === ChannelType.VOICE) {
        auditChanges.push({ key: 'bitrate', old_value: channel.bitrate ?? 64000 });
        auditChanges.push({ key: 'user_limit', old_value: channel.user_limit ?? 0 });
      }

      if (!(await ChannelService.deleteChannel(channel.id))) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      await events.toGuild(guild.id, 'CHANNEL_DELETE', {
        id: channel.id,
        guild_id: channel.guild_id,
      });

      await AuditLogService.insertEntry(
        channel.guild_id,
        sender.id,
        channel.id,
        AuditLogActionType.CHANNEL_DELETE,
        auditReason(req),
        auditChanges,
        {},
      );

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.use(
  '/:channelid/pins',
  channelMiddleware,
  privateChannelAccessMiddleware,
  instanceMiddleware('VERIFIED_EMAIL_REQUIRED'),
  rateLimitMiddleware('pins'),
  pins,
);

export default router;
