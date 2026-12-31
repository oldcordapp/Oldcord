import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';
import type { ZodType } from 'zod';

import { events } from '../bus/publish.ts';
import { clusterVoice } from '../bus/voice.ts';
import ctx from '../context.ts';
import errors from '../helpers/errors.ts';
import globalUtils from '../helpers/globalutils.ts';
import lazyRequest from '../helpers/lazyRequest.js';
import { logText } from '../helpers/logger.ts';
import {
  cacheForMiddleware,
  guildPermissionsMiddleware,
  memberMiddleware,
  rateLimitMiddleware,
  validateBody,
} from '../helpers/middlewares.js';
import permissions from '../helpers/permissions.ts';
import { prisma } from '../prisma.ts';
import { AuditLogActionType, type AuditLogChange } from '../types/auditlog.ts';
import type { Guild } from '../types/guild.ts';
import type { Member } from '../types/member.ts';
import {
  buildMemberUpdateRequest,
  buildNicknameUpdateRequest,
  type MemberUpdateRequest,
  type NicknameUpdateRequest,
} from '../types/requests/memberRequests.ts';
import type { User } from '../types/user.ts';
import { PUBLIC_USER_SELECT } from './services/accountService.ts';
import { AuditLogService } from './services/auditLogService.ts';
import { GuildService } from './services/guildService.ts';
import { RoleService } from './services/roleService.ts';

const router = Router({ mergeParams: true });

type GuildPermission = Parameters<typeof permissions.hasGuildPermissionTo>[2];
type MemberUser = Parameters<typeof globalUtils.miniUserObject>[0];

const auditReason = (req: Request) =>
  (req.headers['x-audit-log-reason'] as string | undefined) ?? null;
const nickFieldErrors = { nick: errors.response_400.INVALID_NICKNAME_LENGTH };

const validateWithNicknameLimit =
  (build: (limit: { min: number; max: number }) => ZodType) =>
  (req: Request, res: Response, next: NextFunction): void => {
    const limit = ctx.config?.limits.nickname;

    if (!limit) {
      logText('Failed to get configured limits for member routes', 'error');
      res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      return;
    }

    validateBody(build(limit), nickFieldErrors)(req, res, next);
  };

router.get('/', (req: Request, res: Response) => {
  const after = typeof req.query.after === 'string' ? req.query.after : null;
  const limitRaw = typeof req.query.limit === 'string' ? parseInt(req.query.limit, 10) : NaN;
  const limit = Number.isNaN(limitRaw) ? 1 : Math.min(Math.max(limitRaw, 1), 1000);

  const sorted = [...req.guild.members].sort((a, b) => {
    const diff = BigInt(a.user.id) - BigInt(b.user.id);
    return diff < 0n ? -1 : diff > 0n ? 1 : 0;
  });

  const filtered = after
    ? sorted.filter((member) => BigInt(member.user.id) > BigInt(after))
    : sorted;

  return res.status(200).json(filtered.slice(0, limit));
});

router.get(
  '/:memberid',
  memberMiddleware,
  cacheForMiddleware(60 * 30, 'private', false),
  (req: Request, res: Response) => {
    return res.status(200).json(req.member);
  },
);

router.delete(
  '/:memberid',
  memberMiddleware,
  guildPermissionsMiddleware('KICK_MEMBERS'),
  rateLimitMiddleware('kickMember'),
  async (req: Request, res: Response) => {
    try {
      const sender = req.account;
      const member = req.member;
      const guild = req.guild;

      if (!member.joined_at) {
        return res.status(404).json(errors.response_404.UNKNOWN_MEMBER);
      }

      const privileged = req.is_staff && req.staff_details.privilege >= 3;

      if (
        member.user.id === guild.owner_id ||
        (!privileged && !permissions.outranks(guild, sender.id, member.user.id))
      ) {
        return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
      }

      await AuditLogService.insertEntry(
        guild.id,
        sender.id,
        member.user.id,
        AuditLogActionType.MEMBER_KICK,
        auditReason(req),
        [],
        {},
      );

      const attempt = await GuildService.leave(member.user.id, guild.id);

      if (!attempt) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      await events.toUser(member.user.id, 'GUILD_DELETE', { id: guild.id });

      await events.toGuild(guild.id, 'GUILD_MEMBER_REMOVE', {
        type: 'kick',
        moderator: globalUtils.miniUserObject(sender),
        user: globalUtils.miniUserObject(member.user),
        guild_id: guild.id,
      });

      await lazyRequest.syncMemberList(guild.id, member.user.id);

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

interface UpdateMemberInput {
  user_id: string;
  roles: string[];
  nick: string | null;
  user: MemberUser;
}

type UpdateMemberResult =
  | { error: typeof errors.response_500.INTERNAL_SERVER_ERROR }
  | {
      roles: string[];
      nick: string | null;
      user: ReturnType<typeof globalUtils.miniUserObject>;
      guild_id: string;
    };

async function updateMember(
  guild_id: string,
  member: UpdateMemberInput,
  changes: { roles?: string[]; nick?: string | null },
): Promise<UpdateMemberResult> {
  let roles = member.roles;
  let nick = member.nick;
  let changed = false;

  if (changes.roles) {
    const current = [...roles].sort();
    const incoming = [...changes.roles].sort();

    if (JSON.stringify(current) !== JSON.stringify(incoming)) {
      const success = await RoleService.setRoles(guild_id, changes.roles, member.user_id);

      if (!success) {
        return { error: errors.response_500.INTERNAL_SERVER_ERROR };
      }

      roles = changes.roles;
      changed = true;
    }
  }

  if (changes.nick !== undefined) {
    // a nickname equal to the username is the same as having none
    const newNick = changes.nick === member.user.username ? null : changes.nick;

    if (newNick !== nick) {
      const success = await GuildService.updateGuildMemberNick(guild_id, member.user_id, newNick);

      if (!success) {
        return { error: errors.response_500.INTERNAL_SERVER_ERROR };
      }

      nick = newNick;
      changed = true;
    }
  }

  const user = globalUtils.miniUserObject(member.user);

  if (changed) {
    await events.toGuild(guild_id, 'GUILD_MEMBER_UPDATE', {
      roles,
      user,
      guild_id,
      nick,
    });
    await lazyRequest.syncMemberList(guild_id, member.user_id);
  }

  return { roles, user, guild_id, nick };
}

const getMemberHighestRole = (member: Member, guild: Guild) => {
  if (member.user.id === guild.owner_id) return 9999; //holy shit

  const memberRoles = guild.roles.filter((r) => member.roles.includes(r.id));

  if (memberRoles.length === 0) return 0;

  return Math.max(...memberRoles.map((r) => r.position));
};

router.patch(
  '/:memberid',
  memberMiddleware,
  guildPermissionsMiddleware('MANAGE_ROLES'),
  guildPermissionsMiddleware('MANAGE_NICKNAMES'),
  rateLimitMiddleware('updateMember'),
  validateWithNicknameLimit(buildMemberUpdateRequest),
  async (req: Request, res: Response) => {
    try {
      const member = req.member;
      const guild = req.guild;
      const actorId = req.account.id;
      const body = req.body as MemberUpdateRequest;
      const reason = auditReason(req);
      let voiceState = clusterVoice.find(guild.id, member.user.id);
      const can = (permission: GuildPermission) =>
        permissions.hasGuildPermissionTo(guild.id, actorId, permission);
      const auditChanges: AuditLogChange[] = [];

      //let moving = false;

      const privileged = req.is_staff && req.staff_details.privilege >= 3;

      if (body.nick !== undefined && body.nick !== (member.nick ?? null)) {
        if (!(await can('MANAGE_NICKNAMES'))) {
          return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
        }

        if (
          member.user.id !== actorId &&
          !privileged &&
          !permissions.outranks(guild, actorId, member.user.id)
        ) {
          return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
        }

        auditChanges.push({ key: 'nick', old_value: member.nick ?? null, new_value: body.nick });
      }

      if (body.mute !== undefined && body.mute !== member.mute) {
        if (!(await can('MUTE_MEMBERS'))) {
          return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
        }

        await prisma.member.update({
          where: { guild_id_user_id: { guild_id: guild.id, user_id: member.user.id } },
          data: { mute: body.mute },
        });

        auditChanges.push({ key: 'mute', old_value: member.mute, new_value: body.mute });
      }

      if (body.deaf !== undefined && body.deaf !== member.deaf) {
        if (!(await can('DEAFEN_MEMBERS'))) {
          return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
        }

        await prisma.member.update({
          where: { guild_id_user_id: { guild_id: guild.id, user_id: member.user.id } },
          data: { deaf: body.deaf },
        });

        auditChanges.push({ key: 'deaf', old_value: member.deaf, new_value: body.deaf });
      }

      if (body.channel_id !== undefined) {
        if (!voiceState?.channel_id) {
          return res.status(400).json({
            code: 400,
            message: 'Target user is not connected to voice.',
          });
        }

        if (body.channel_id !== null && !guild.channels.some((c) => c.id === body.channel_id)) {
          return res.status(404).json(errors.response_404.UNKNOWN_CHANNEL);
        }

        if (body.channel_id !== voiceState.channel_id) {
          if (!(await can('MOVE_MEMBERS'))) {
            return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
          }

          //moving = true;
          auditChanges.push({
            key: 'channel_id',
            old_value: voiceState.channel_id,
            new_value: body.channel_id,
          });
        }
      }

      const roleAuditChanges: AuditLogChange[] = [];

      if (body.roles !== undefined) {
        if (!(await can('MANAGE_ROLES'))) {
          return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
        }

        const knownRoleIds = new Set(guild.roles.map((r) => r.id));

        if (!body.roles.every((id) => knownRoleIds.has(id))) {
          return res.status(404).json(errors.response_404.UNKNOWN_ROLE);
        }

        const oldRoleIds = member.roles;
        const addedRoles = body.roles.filter((id) => !oldRoleIds.includes(id));
        const removedRoles = oldRoleIds.filter((id) => !body.roles?.includes(id));
        const ourMember = guild.members.find((x) => x.user.id === actorId);

        if (!ourMember) {
          return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR); //???
        }

        if (actorId !== guild.owner_id) {
          const actorHighest = getMemberHighestRole(ourMember, guild);
          const targetHighest = getMemberHighestRole(member, guild);

          if (actorHighest <= targetHighest) {
            return res.status(403).json(errors.response_403.MISSING_PERMISSIONS); //Find a more appropriate error here
          }

          for (const roleId of [...addedRoles, ...removedRoles]) {
            const role = guild.roles.find((r) => r.id === roleId);

            if (role && role.position >= actorHighest) {
              return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
            }
          }
        }

        const describe = (ids: string[]) =>
          ids.map((id) => ({
            id,
            name: guild.roles.find((r) => r.id === id)?.name ?? 'Unknown Role',
          }));

        if (addedRoles.length > 0) {
          roleAuditChanges.push({ key: '$add', new_value: describe(addedRoles) });
        }

        if (removedRoles.length > 0) {
          roleAuditChanges.push({ key: '$remove', new_value: describe(removedRoles) });
        }
      }

      const result = await updateMember(
        guild.id,
        {
          user: member.user,
          user_id: member.user.id,
          roles: member.roles,
          nick: member.nick ?? null,
        },
        { roles: body.roles, nick: body.nick },
      );

      if ('error' in result) {
        return res.status(result.error.code).json(result.error);
      }

      if (voiceState) {
        voiceState = await clusterVoice.patch(guild.id, member.user.id, {
          channel_id: body.channel_id ?? voiceState.channel_id ?? null,
          mute: body.mute ?? voiceState.mute,
          deaf: body.deaf ?? voiceState.deaf,
        });
      }

      if (voiceState) {
        await events.toGuild(guild.id, 'VOICE_STATE_UPDATE', {
          guild_id: guild.id,
          channel_id: voiceState.channel_id ?? null,
          user_id: member.user.id,
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
          session_id: voiceState.session_id ?? null,
          deaf: body.deaf ?? member.deaf,
          mute: body.mute ?? member.mute,
          self_deaf: voiceState.self_deaf,
          self_mute: voiceState.self_mute,
          self_video: voiceState.self_video,
          suppress: voiceState.suppress,
        });

        const rtcUrl = globalUtils.generateRTCInternalURL();

        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (rtcUrl && voiceState) {
          await fetch(`http://${rtcUrl}/internal/update`, {
            //to-do handle voice moving
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${process.env.RTC_SECRET_KEY ?? 'CHANGEME'}`,
            },
            body: JSON.stringify({
              user_id: member.user.id,
              channel_id: voiceState.channel_id,
              server_id: guild.id,
              mute: body.mute ?? member.mute,
              deaf: body.deaf ?? member.deaf,
            }),
            signal: AbortSignal.timeout(3000),
          }).catch((_err: unknown) => {
            logText(`Failed to sync mute/deaf state on RTC server`, 'error');
          });
        }
      }

      if (auditChanges.length > 0) {
        await AuditLogService.insertEntry(
          guild.id,
          actorId,
          member.user.id,
          AuditLogActionType.MEMBER_UPDATE,
          reason,
          auditChanges,
          {},
        );
      }

      if (roleAuditChanges.length > 0) {
        await AuditLogService.insertEntry(
          guild.id,
          actorId,
          member.user.id,
          AuditLogActionType.MEMBER_ROLE_UPDATE,
          reason,
          roleAuditChanges,
          {},
        );
      }

      return res.status(200).json({
        user: result.user,
        nick: result.nick,
        guild_id: guild.id,
        roles: result.roles,
        channel_id: voiceState?.channel_id ?? null,
        joined_at: member.joined_at,
        deaf: body.deaf ?? member.deaf,
        mute: body.mute ?? member.mute,
      });
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.patch(
  '/@me/nick',
  guildPermissionsMiddleware('CHANGE_NICKNAME'),
  rateLimitMiddleware('updateNickname'),
  validateWithNicknameLimit(buildNicknameUpdateRequest),
  async (req: Request, res: Response) => {
    try {
      const account = req.account;
      const guild = req.guild;
      const { nick } = req.body as NicknameUpdateRequest;

      const member = await prisma.member.findUnique({
        where: { guild_id_user_id: { guild_id: guild.id, user_id: account.id } },
        select: {
          user: { select: PUBLIC_USER_SELECT },
          nick: true,
          roles: true,
          guild: { select: { id: true } },
        },
      });

      if (!member) {
        return res.status(404).json(errors.response_404.UNKNOWN_MEMBER);
      }

      const result = await updateMember(
        member.guild.id,
        {
          user: member.user as User,
          user_id: member.user.id,
          roles: member.roles as unknown as string[],
          nick: member.nick ?? null,
        },
        { nick },
      );

      if ('error' in result) {
        return res.status(result.error.code).json(result.error);
      }

      return res.status(200).json({ nick: result.nick });
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

export default router;
