import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';

import { events } from '../bus/publish.ts';
import ctx from '../context.ts';
import errors from '../helpers/errors.ts';
import globalUtils from '../helpers/globalutils.ts';
import lazyRequest from '../helpers/lazyRequest.ts';
import { logText } from '../helpers/logger.ts';
import {
  guildPermissionsMiddleware,
  rateLimitMiddleware,
  roleMiddleware,
  validateBody,
} from '../helpers/middlewares.ts';
import permissions from '../helpers/permissions.ts';
import { prisma } from '../prisma.ts';
import { AuditLogActionType, type AuditLogChange } from '../types/auditlog.ts';
import {
  buildRoleUpdateRequest,
  RoleBulkPositionUpdateRequest,
  type RoleUpdateRequest,
} from '../types/requests/roleUpdateRequest.ts';
import { AuditLogService } from './services/auditLogService.ts';
import { RoleService } from './services/roleService.ts';

const router = Router({ mergeParams: true });

const isPrivileged = (req: Request) =>
  req.guild.owner_id === req.account.id || (req.is_staff && req.staff_details.privilege >= 3);

router.get('/', (req: Request, res: Response) => {
  return res.status(200).json(req.guild.roles);
});

router.get('/:roleid', roleMiddleware, (req: Request, res: Response) => {
  return res.status(200).json(req.role);
});

const validateRoleUpdate = (req: Request, res: Response, next: NextFunction) => {
  const nameLimit = ctx.config?.limits.role_name;

  if (!nameLimit) {
    res.status(400).json({
      code: 400,
      message: 'Failed to get configured min-max limits for role_name length',
    });
    return;
  }

  validateBody(buildRoleUpdateRequest(nameLimit))(req, res, next);
};

router.patch(
  '/:roleid',
  guildPermissionsMiddleware('MANAGE_ROLES'),
  rateLimitMiddleware('updateRole'),
  roleMiddleware,
  validateRoleUpdate,
  async (req: Request, res: Response) => {
    try {
      const guild = req.guild;
      const role = req.role;
      const body = req.body as RoleUpdateRequest;

      if (role.id === guild.id && body.name !== undefined && body.name !== '@everyone') {
        return res.status(403).json({ code: 403, name: 'Cannot modify name of everyone role.' });
      }

      if (!isPrivileged(req)) {
        const actorHighest = permissions.highestRolePosition(guild, req.account.id);
        const actorBits = permissions.guildPermissionBits(guild, req.account.id);

        if (
          (role.id !== guild.id && role.position >= actorHighest) ||
          (body.position !== undefined && body.position >= actorHighest)
        ) {
          return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
        }

        // you can't grant a permission you don't have yourself
        if (
          body.permissions !== undefined &&
          (body.permissions & ~role.permissions & ~actorBits) !== 0
        ) {
          return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
        }
      }

      const auditChanges: AuditLogChange[] = [];
      const fields = ['name', 'color', 'hoist', 'mentionable', 'permissions'] as const;

      for (const key of fields) {
        const newValue = body[key];
        const oldValue = role[key];

        if (newValue !== undefined && newValue !== oldValue) {
          auditChanges.push({ key, old_value: oldValue, new_value: newValue });
        }
      }

      const updated = {
        ...role,
        name: body.name ?? role.name,
        color: body.color ?? role.color,
        hoist: body.hoist ?? role.hoist,
        mentionable: body.mentionable ?? role.mentionable,
        permissions: body.permissions ?? role.permissions,
        position: body.position ?? role.position,
      };

      const attempt = await RoleService.updateRole(role.id, updated);

      if (!attempt) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      if (auditChanges.length > 0) {
        await AuditLogService.insertEntry(
          guild.id,
          req.account.id,
          role.id,
          AuditLogActionType.ROLE_UPDATE,
          (req.headers['x-audit-log-reason'] as string | undefined) ?? null,
          auditChanges,
          {},
        );
      }

      await events.toGuild(guild.id, 'GUILD_ROLE_UPDATE', {
        guild_id: guild.id,
        role: updated,
      });

      await lazyRequest.resyncMemberList(guild.id);

      return res.status(200).json(updated);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.delete(
  '/:roleid',
  guildPermissionsMiddleware('MANAGE_ROLES'),
  rateLimitMiddleware('deleteRole'),
  roleMiddleware,
  async (req: Request, res: Response) => {
    try {
      const guild = req.guild;
      const role = req.role;

      if (role.id === guild.id) {
        return res.status(400).json({ code: 400, message: 'Cannot delete the everyone role.' });
      }

      if (
        !isPrivileged(req) &&
        role.position >= permissions.highestRolePosition(guild, req.account.id)
      ) {
        return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
      }

      const members_with_role = guild.members.filter((x) => x.roles.some((y) => y === role.id));

      const auditChanges = [
        { key: 'name', old_value: role.name },
        { key: 'permissions', old_value: role.permissions },
        { key: 'color', old_value: role.color },
        { key: 'hoist', old_value: role.hoist },
        { key: 'mentionable', old_value: role.mentionable },
      ];

      await AuditLogService.insertEntry(
        req.params.guildid as string,
        req.account.id,
        role.id,
        AuditLogActionType.ROLE_DELETE,
        (req.headers['x-audit-log-reason'] as string) || null,
        auditChanges,
        {},
      );

      const attempt = await RoleService.deleteRole(req.params.roleid as string);

      if (!attempt) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      await events.toGuild(guild.id, 'GUILD_ROLE_DELETE', {
        guild_id: req.params.guildid,
        role_id: req.params.roleid,
      });

      if (members_with_role.length > 0) {
        for (const member_with_role of members_with_role) {
          let member_with_roles = member_with_role.roles;

          member_with_roles = member_with_roles.filter((x) => x !== role.id);

          await events.toGuild(guild.id, 'GUILD_MEMBER_UPDATE', {
            roles: member_with_roles,
            user: globalUtils.miniUserObject(member_with_role.user),
            guild_id: guild.id,
            nick: member_with_role.nick,
          });
        }
      }

      await lazyRequest.resyncMemberList(guild.id);

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.patch(
  '/',
  guildPermissionsMiddleware('MANAGE_ROLES'),
  rateLimitMiddleware('updateRole'),
  validateBody(RoleBulkPositionUpdateRequest, {
    '': {
      code: 400,
      message: 'Bad payload',
    },
  }),
  async (req: Request, res: Response) => {
    try {
      const guild = req.guild;
      const roles = req.body as RoleBulkPositionUpdateRequest;

      if (!Array.isArray(roles)) {
        return res.status(400).json({
          code: 400,
          message: 'Bad payload',
        });
      } //figure this one out

      const privileged = isPrivileged(req);
      const actorHighest = permissions.highestRolePosition(guild, req.account.id);

      for (const item of roles) {
        const existing = guild.roles.find((r) => r.id === item.id);

        if (!existing) {
          return res.status(404).json(errors.response_404.UNKNOWN_ROLE);
        }

        if (existing.position === item.position) continue;

        if (
          existing.id === guild.id ||
          (!privileged && (existing.position >= actorHighest || item.position >= actorHighest))
        ) {
          return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
        }
      }

      const updatedRoles = await prisma.$transaction(
        roles.map((role) =>
          prisma.role.update({
            where: { role_id: role.id },
            data: { position: role.position },
            select: {
              role_id: true,
              name: true,
              permissions: true,
              position: true,
              color: true,
              hoist: true,
              mentionable: true,
            },
          }),
        ),
      );

      const formattedRoles = updatedRoles.map((r) => ({
        id: r.role_id,
        name: r.name,
        permissions: r.permissions,
        position: r.position,
        color: r.color,
        hoist: r.hoist,
        mentionable: r.mentionable,
      }));

      await Promise.all(
        formattedRoles.map((role) =>
          events.toGuild(guild.id, 'GUILD_ROLE_UPDATE', {
            guild_id: guild.id,
            role: role,
          }),
        ),
      );

      await lazyRequest.resyncMemberList(guild.id);

      return res.status(200).json(formattedRoles);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post(
  '/',
  guildPermissionsMiddleware('MANAGE_ROLES'),
  rateLimitMiddleware('createRole'),
  async (req: Request, res: Response) => {
    try {
      const guild = req.guild;
      const limits = ctx.config?.limits;

      if (!limits?.role_name) {
        return res.status(400).json({
          code: 400,
          message: 'Failed to get configured limits for createRole route',
        });
      }

      const rolesPerGuildLimit = limits.role_name;

      if (guild.roles.length >= rolesPerGuildLimit.max) {
        return res.status(400).json({
          code: 400,
          message: `Maximum number of roles per guild exceeded (${rolesPerGuildLimit.max.toString()})`,
        });
      }

      const role = await RoleService.createRole(req.params.guildid as string, 'new role', 1); //Make it appear at the bottom of the list

      if (role == null) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      const auditChanges = [
        { key: 'name', new_value: role.name },
        { key: 'permissions', new_value: role.permissions },
        { key: 'color', new_value: role.color },
        { key: 'hoist', new_value: role.hoist },
        { key: 'mentionable', new_value: role.mentionable },
      ];

      await AuditLogService.insertEntry(
        req.params.guildid as string,
        req.account.id,
        role.id,
        AuditLogActionType.ROLE_CREATE,
        (req.headers['x-audit-log-reason'] as string) || null,
        auditChanges,
        {},
      );

      await events.toGuild(guild.id, 'GUILD_ROLE_UPDATE', {
        guild_id: guild.id,
        role: role,
      });

      return res.status(200).json(role);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

export default router;
