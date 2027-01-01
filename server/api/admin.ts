import { type Request, type Response, Router } from 'express';

import { logText } from '../helpers/logger.ts';
import {
  missingField,
  staffAccessMiddleware,
  userMiddleware,
  validateBody,
} from '../helpers/middlewares.ts';

const router = Router({ mergeParams: true });

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { events } from '../bus/publish.ts';
import ctx from '../context.ts';
import type { InputJsonValue } from '../generated/prisma/client/internal/prismaNamespace.ts';
import errors from '../helpers/errors.ts';
import globalUtils from '../helpers/globalutils.ts';
import { deconstruct, generate } from '../helpers/snowflake.ts';
import { prisma } from '../prisma.ts';
import type { Account } from '../types/account.ts';
import { AdminDeleteUserRequest } from '../types/requests/adminDeleteRequest.ts';
import { AdminDisableUserRequest } from '../types/requests/adminDisableUserRequest.ts';
import { AdminReportUpdateRequest } from '../types/requests/adminReportUpdateRequest.ts';
import {
  AdminLockdownUpdateRequest,
  AdminSettingsUpdateRequest,
} from '../types/requests/adminSettingsUpdateRequest.ts';
import { StaffCreateRequest, StaffUpdateRequest } from '../types/requests/staffCreateRequest.ts';
import { type StaffAuditLogEntry } from '../types/staff.ts';
import type { User } from '../types/user.ts';
import { AccountDeletionResult, AccountService } from './services/accountService.ts';
import { guildInclude, GuildService } from './services/guildService.ts';
import { MessageService } from './services/messageService.ts';

/**
 * GET /users/:userid
 * Admin-level user lookup including their guilds and owned bots.
 */

router.get('/users/:userid', staffAccessMiddleware(3), async (req: Request, res: Response) => {
  try {
    const userid = req.params.userid;

    if (!userid) {
      return res.status(404).json(errors.response_404.UNKNOWN_USER);
    }

    const [userRet, guilds] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userid as string },
        select: {
          id: true,
          username: true,
          discriminator: true,
          email: true,
          verified: true,
          claimed: true,
          mfa_enabled: true,
          premium: true,
          created_at: true,
          avatar: true,
          bot: true,
          flags: true,
          disabled_until: true,
          private_channels: true,
          guild_settings: true,
        },
      }),
      prisma.guild.findMany({
        where: { members: { some: { user_id: userid as string } } },
        select: { id: true, name: true, icon: true },
      }),
    ]); //guys. you wont believe what i just found out

    if (!userRet) {
      return res.status(404).json(errors.response_404.UNKNOWN_USER);
    }

    if (userRet.bot) {
      return res.status(400).json(errors.response_400.ADMIN_USE_BOT_TAB);
    } //This is because it has application info, etc

    const bots = await prisma.bot.findMany({
      where: {
        application: {
          owner_id: userRet.id,
        },
      },
      include: {
        application: {
          include: {
            owner: true,
          },
        },
      },
    });

    const formattedBots = bots.map((bot) => ({
      avatar: bot.avatar,
      discriminator: bot.discriminator,
      username: bot.username,
      id: bot.id,
      public: bot.public,
      require_code_grant: bot.require_code_grant,
      application: {
        id: bot.application.id,
        name: bot.application.name,
        icon: bot.application.icon,
        description: bot.application.description,
        redirect_uris: [],
        rpc_application_state: 0,
        rpc_origins: [],
        owner: globalUtils.miniUserObject(bot.application.owner as User),
      },
    }));

    const { ...userWithoutSettings } = userRet;

    const userRetTotal = {
      ...userWithoutSettings,
      guilds,
      bots: formattedBots,
    };

    return res.status(200).json(userRetTotal);
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

/**
 * GET /guilds/:guildid
 * Optimized guild lookup with owner details.
 */

router.get('/bots/:userid', staffAccessMiddleware(3), async (req: Request, res: Response) => {
  try {
    const userid = req.params.userid;

    if (!userid) {
      return res.status(404).json(errors.response_404.UNKNOWN_APPLICATION);
    } // there is no point renaming this shit tbh

    const [userRet, guilds, botUser] = await Promise.all([
      prisma.application.findUnique({
        where: {
          id: userid as string,
        },
        select: {
          id: true,
          owner_id: true,
          name: true,
          icon: true,
          description: true,
          botId: true,
          owner: {
            select: { id: true, username: true, discriminator: true, avatar: true, bot: true },
          },
          bot: {
            select: {
              id: true,
              username: true,
              discriminator: true,
              avatar: true,
              public: true,
              require_code_grant: true,
            },
          },
        },
      }),

      prisma.guild.findMany({
        where: {
          members: {
            some: { user_id: userid as string },
          },
        },
        select: {
          id: true,
          name: true,
          icon: true,
        },
      }),

      prisma.user.findUnique({
        where: { id: userid as string },
        select: { disabled_until: true },
      }),
    ]);

    if (!userRet) {
      return res.status(404).json(errors.response_404.UNKNOWN_APPLICATION);
    }

    const { bot, ...application } = userRet;

    return res.status(200).json({
      ...bot,
      disabled_until: botUser?.disabled_until ?? null,
      application,
      guilds,
    });
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.get('/guilds/:guildid', staffAccessMiddleware(3), async (req: Request, res: Response) => {
  try {
    const { guildid } = req.params;

    const guild = await prisma.guild.findUnique({
      where: { id: guildid as string },
      include: {
        owner: {
          select: { id: true, username: true, discriminator: true, avatar: true, bot: true },
        },
        ...guildInclude,
      },
    });

    if (!guild) return res.status(404).json(errors.response_404.UNKNOWN_GUILD);

    return res.status(200).json({
      ...GuildService._formatResponse(guild),
      creation_date: guild.creation_date,
      owner: globalUtils.miniUserObject(guild.owner as User),
    });
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

function toPublicAccount(account: Account, staffDetails: unknown, needsMfa: boolean) {
  return {
    id: account.id,
    username: account.username,
    email: account.email,
    staff_details: staffDetails,
    needs_mfa: needsMfa,
  };
}

router.get('/@me', staffAccessMiddleware(1), (req: Request, res: Response): Response => {
  try {
    const flags = ctx.config?.instance.flags;

    if (!flags) {
      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }

    const mfa_required_flag = flags.includes('MFA_REQUIRED_FOR_ADMIN');
    const publicAccount = toPublicAccount(req.account, req.staff_details, mfa_required_flag);

    return res.status(200).json(publicAccount);
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.get('/reports', staffAccessMiddleware(1), async (_req: Request, res: Response) => {
  try {
    const reports = await prisma.instanceReport.findMany({
      where: {
        action: 'PENDING',
      },
    });

    return res.status(200).json(reports);
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.patch(
  '/reports/:reportid',
  staffAccessMiddleware(1),
  missingField('action'),
  validateBody(AdminReportUpdateRequest),
  async (req: Request, res: Response) => {
    try {
      const reportid = req.params.reportid;

      if (!reportid) {
        return res.status(404).json(errors.response_404.UNKNOWN_REPORT); // make our own error codes for these
      }

      const body = req.body as AdminReportUpdateRequest;
      const action = body.action;

      await prisma.instanceReport.update({
        where: {
          id: reportid as string,
        },
        data: {
          action: action.toUpperCase(),
        },
      });

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.delete('/guilds/:guildid', staffAccessMiddleware(3), async (req: Request, res: Response) => {
  try {
    const guildid = req.params.guildid;

    if (!guildid) {
      return res.status(400).json(errors.response_404.UNKNOWN_GUILD);
    }

    const guildRet = await prisma.guild.findUnique({
      where: {
        id: guildid as string,
      },
    });

    if (!guildRet) {
      return res.status(400).json(errors.response_404.UNKNOWN_GUILD);
    }

    await events.toGuild(guildid as string, 'GUILD_DELETE', {
      id: guildid,
    }); //Since dispatch event in guild gets the guild, we need to call the event before we delete it for real

    await prisma.guild.delete({
      where: { id: guildid as string },
      include: {
        members: true,
      },
    });

    return res.status(204).send();
  } catch (error) {
    logText(error, 'error');
    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.patch(
  '/users/:userid',
  staffAccessMiddleware(3),
  userMiddleware,
  async (req: Request, res: Response) => {
    try {
      const userid = req.params.userid;
      const body = req.body as {
        username?: string;
        discriminator?: string;
        email?: string;
        verified?: boolean;
        flags?: number;
      };

      const data: {
        username?: string;
        discriminator?: string;
        email?: string;
        verified?: boolean;
        flags?: number;
      } = {};

      if (body.username !== undefined) data.username = body.username;

      if (body.discriminator !== undefined) {
        const n = parseInt(body.discriminator, 10);

        if (!/^\d+$/.test(body.discriminator.trim()) || n < 1 || n > 9999) {
          return res
            .status(400)
            .json({ code: 400, discriminator: 'Discriminator must be between 0001 and 9999.' });
        }

        data.discriminator = String(n).padStart(4, '0');
      }

      if (body.email !== undefined) data.email = body.email;
      if (body.verified !== undefined) data.verified = body.verified;
      if (body.flags !== undefined) data.flags = body.flags;

      await prisma.user.update({
        where: { id: userid as string },
        data,
      });

      await AccountService.broadcastUserUpdate(userid as string);

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.patch('/guilds/:guildid', staffAccessMiddleware(3), async (req: Request, res: Response) => {
  try {
    const guildid = req.params.guildid;
    const body = req.body as { name?: string; features?: string[] };

    const data: { name?: string; features?: InputJsonValue } = {};

    if (body.name !== undefined) data.name = body.name;
    if (body.features !== undefined) data.features = body.features;

    const updatedGuild = await prisma.guild.update({
      where: { id: guildid as string },
      data,
      include: {
        owner: {
          select: { id: true, username: true, discriminator: true, avatar: true, bot: true },
        },
        ...guildInclude,
      },
    });

    await events.toGuild(
      updatedGuild.id,
      'GUILD_UPDATE',
      GuildService._formatResponse(updatedGuild),
    );

    return res.status(204).send();
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.post(
  '/users/:userid/moderate/disable',
  staffAccessMiddleware(3),
  userMiddleware,
  missingField('disabled_until', 'internal_reason'),
  validateBody(AdminDisableUserRequest),
  async (req: Request, res: Response) => {
    try {
      const user = req.user;
      const body = req.body as AdminDisableUserRequest;

      if (user.id === req.account.id || req.is_user_staff) {
        //Should we allow them to disable other staff members?
        return res
          .status(404)
          .json(user.bot ? errors.response_404.UNKNOWN_BOT : errors.response_404.UNKNOWN_USER);
      }

      if (user.disabled_until) {
        return res
          .status(403)
          .json(user.bot ? errors.response_403.BOT_DISABLED : errors.response_403.ACCOUNT_DISABLED);
      }

      const until = body.disabled_until;

      if (!until) {
        return res.status(400).json({
          ...errors.response_400.INVALID_FORM_BODY,
          missing_field: 'disabled_until',
        });
      }

      const audit_log_reason = body.internal_reason;

      if (!audit_log_reason) {
        return res.status(400).json({
          ...errors.response_400.INVALID_FORM_BODY,
          missing_field: 'internal_reason',
        });
      }

      try {
        if (user.id === req.staff_details.user_id || user.id === '643945264868098049') {
          return false;
        } // Safety net

        const disabled_until = until;
        const audit_log_reason = body.internal_reason;
        const disabled_reason = body.disabled_reason ?? audit_log_reason;

        await prisma.user.update({
          where: {
            id: req.params.userid as string,
          },
          data: {
            disabled_until: disabled_until,
            disabled_reason: disabled_reason,
          },
        }); //to-do actually do this properly

        const audit_log = req.staff_details.audit_log;
        const moderation_id = generate();

        const audit_entry = {
          moderation_id: moderation_id,
          timestamp: deconstruct(moderation_id).date.toISOString(),
          action: 'disable_user',
          moderated: {
            id: req.params.userid,
            until_forever: disabled_until === 'FOREVER',
            until_when: disabled_until, // Storing the text 'FOREVER' or actual date in the audit log
          },
          reasoning: audit_log_reason,
        } as StaffAuditLogEntry;

        audit_log.push(audit_entry);

        await prisma.staff.update({
          where: {
            user_id: req.staff_details.user_id,
          },
          data: {
            audit_log: audit_log as unknown as InputJsonValue,
          },
        });

        await events.logout(req.params.userid as string);

        return res.status(200).json(audit_entry);
      } catch (error) {
        logText(error, 'error');
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post(
  '/users/:userid/moderate/enable',
  staffAccessMiddleware(3),
  userMiddleware,
  missingField('internal_reason'),
  validateBody(AdminDeleteUserRequest),
  async (req: Request, res: Response) => {
    try {
      const user = req.user;

      if (user.id === req.account.id || req.is_user_staff) {
        return res
          .status(404)
          .json(user.bot ? errors.response_404.UNKNOWN_BOT : errors.response_404.UNKNOWN_USER);
      }

      if (!user.disabled_until) {
        return res.status(400).json({ code: 400, message: 'This account is not disabled.' });
      }

      const { internal_reason } = req.body as AdminDeleteUserRequest;

      await prisma.user.update({
        where: { id: user.id },
        data: { disabled_until: null, disabled_reason: null },
      });

      const audit_log = req.staff_details.audit_log;
      const moderation_id = generate();

      const audit_entry = {
        moderation_id: moderation_id,
        timestamp: deconstruct(moderation_id).date.toISOString(),
        action: 'enable_user',
        moderated: {
          id: user.id,
        },
        reasoning: internal_reason,
      } as StaffAuditLogEntry;

      audit_log.push(audit_entry);

      await prisma.staff.update({
        where: { user_id: req.staff_details.user_id },
        data: { audit_log: audit_log as unknown as InputJsonValue },
      });

      return res.status(200).json(audit_entry);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.delete(
  '/users/:userid/avatar',
  staffAccessMiddleware(3),
  userMiddleware,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;

      if (user.id === req.account.id || req.is_user_staff) {
        return res
          .status(404)
          .json(user.bot ? errors.response_404.UNKNOWN_BOT : errors.response_404.UNKNOWN_USER);
      }

      await AccountService.clearAvatar(user.id);

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.get('/staff', staffAccessMiddleware(4), async (_req: Request, res: Response) => {
  try {
    const staffMembers = await prisma.staff.findMany({
      select: {
        privilege: true,
        audit_log: true,
        user: {
          select: {
            id: true,
            username: true,
            discriminator: true,
            avatar: true,
          },
        },
      },
    });

    return res.status(200).json(
      staffMembers.map((s) => ({
        id: s.user.id,
        username: s.user.username,
        discriminator: s.user.discriminator,
        avatar: s.user.avatar,
        staff_details: {
          privilege: s.privilege,
          audit_log: s.audit_log ?? [],
        },
      })),
    );
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.get('/staff/audit-logs', staffAccessMiddleware(4), async (_req: Request, res: Response) => {
  try {
    const staffWithLogs = await prisma.staff.findMany({
      where: {
        audit_log: {
          not: {
            equals: [],
          },
        },
      },
      select: {
        audit_log: true,
        user: {
          select: {
            id: true,
            username: true,
            discriminator: true,
          },
        },
      },
    });

    return res.status(200).json(
      staffWithLogs.flatMap((staff) => {
        const entries = staff.audit_log as unknown as StaffAuditLogEntry[];

        return entries.map((logEntry) => ({
          ...logEntry,
          actioned_by: {
            id: staff.user.id,
            username: staff.user.username,
            discriminator: staff.user.discriminator,
          },
        }));
      }),
    );
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.post(
  '/staff',
  staffAccessMiddleware(4),
  missingField('user_id', 'privilege'),
  validateBody(StaffCreateRequest, { privilege: errors.response_400.INVALID_PRIVILEGE }),
  async (req: Request, res: Response) => {
    try {
      const { user_id, privilege } = req.body as StaffCreateRequest;

      if (!user_id || !privilege) {
        return res.status(400).json({
          ...errors.response_400.INVALID_FORM_BODY,
          missing_field: !user_id ? 'user_id' : 'privilege',
        });
      }

      if (privilege > 3 || privilege <= 0) {
        return res.status(400).json(errors.response_400.INVALID_PRIVILEGE);
      }

      const targetUser = await prisma.user.findUnique({
        where: { id: user_id },
        select: { id: true, flags: true },
      });

      if (!targetUser) {
        return res.status(404).json(errors.response_404.UNKNOWN_USER);
      }

      const isAlreadyStaff = ((targetUser.flags || 0) & 1) !== 0;

      if (isAlreadyStaff) {
        return res.status(400).json({
          code: 400,
          message: 'This user is already staff.',
        });
      }

      const newStaffEntry = await prisma.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: user_id },
          data: {
            flags: (targetUser.flags || 0) | 1,
          },
        });

        return await tx.staff.create({
          data: {
            user_id: user_id,
            privilege: privilege,
            audit_log: [],
          },
          include: {
            user: {
              select: {
                id: true,
                username: true,
                discriminator: true,
                avatar: true,
              },
            },
          },
        });
      });

      return res.status(200).json({
        id: newStaffEntry.user.id,
        username: newStaffEntry.user.username,
        discriminator: newStaffEntry.user.discriminator,
        avatar: newStaffEntry.user.avatar,
        staff_details: {
          privilege: newStaffEntry.privilege,
          audit_log: newStaffEntry.audit_log,
        },
      });
    } catch (error) {
      logText(error, 'error');
      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post(
  '/staff/:userid',
  staffAccessMiddleware(4),
  userMiddleware,
  validateBody(StaffUpdateRequest, { privilege: errors.response_400.INVALID_PRIVILEGE }),
  async (req: Request, res: Response) => {
    try {
      const { user, account, is_user_staff } = req;
      const { privilege } = req.body as StaffUpdateRequest;

      if (user.id === account.id || !is_user_staff) {
        return res.status(404).json(errors.response_404.UNKNOWN_USER);
      }

      const updatedStaff = await prisma.staff.update({
        where: {
          user_id: user.id,
        },
        data: {
          privilege: privilege,
        },
        include: {
          user: {
            select: {
              id: true,
              username: true,
              discriminator: true,
              avatar: true,
            },
          },
        },
      });

      return res.status(200).json({
        id: updatedStaff.user.id,
        username: updatedStaff.user.username,
        discriminator: updatedStaff.user.discriminator,
        avatar: updatedStaff.user.avatar,
        staff_details: {
          privilege: updatedStaff.privilege,
          audit_log: updatedStaff.audit_log,
        },
      });
    } catch (error) {
      logText(error, 'error');
      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.delete(
  '/staff/:userid',
  staffAccessMiddleware(4),
  userMiddleware,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;

      if (user.id === req.account.id || !req.is_user_staff) {
        return res.status(404).json(errors.response_404.UNKNOWN_USER);
      }

      await prisma.$transaction([
        prisma.staff.delete({
          where: { user_id: user.id },
        }),
        prisma.user.update({
          where: { id: user.id },
          data: {
            flags: (user.flags ?? 0) & ~1,
          },
        }),
      ]);

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.delete(
  '/staff/:userid/audit-logs',
  staffAccessMiddleware(4),
  userMiddleware,
  async (req: Request, res: Response) => {
    try {
      const user = req.user;

      if (user.id === req.account.id || !req.is_user_staff) {
        return res.status(404).json(errors.response_404.UNKNOWN_USER);
      }

      await prisma.staff.update({
        where: {
          user_id: user.id,
        },
        data: {
          audit_log: [],
        },
      });

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.get('/messages', staffAccessMiddleware(2), async (req: Request, res: Response) => {
  try {
    let channelId: string | null = req.query.channelId as string;
    let messageId: string | null = req.query.messageId as string;
    let context: string | null = req.query.context as string;
    let cdnLink: string | null = req.query.cdnLink as string;

    const normalizeParam = (param: string) => {
      if (param === 'null' || param === 'undefined' || param === '') {
        return null;
      }
      return param;
    };

    channelId = normalizeParam(channelId);
    messageId = normalizeParam(messageId);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    context = normalizeParam(context); //to-do figure out context
    cdnLink = normalizeParam(cdnLink);

    if (!channelId && !messageId && !cdnLink) {
      return res.status(400).json({
        ...errors.response_400.PARAM_MISSING,
        missing_params: ['channelId', 'messageId', 'cdnLink'],
      });
    }

    if (cdnLink) {
      const message = await prisma.message.findFirst({
        where: {
          attachments: {
            some: {
              url: cdnLink,
            },
          },
        },
        include: {
          attachments: true,
        },
      });

      if (message == null) {
        return res.status(404).json(errors.response_404.UNKNOWN_MESSAGE);
      }

      messageId = message.message_id;
      channelId = message.channel_id;
    }

    if (messageId) {
      const message = await prisma.message.findUnique({
        where: {
          message_id: messageId,
        },
      });

      if (message == null) {
        return res.status(404).json(errors.response_404.UNKNOWN_MESSAGE);
      }

      channelId = message.channel_id;
    }

    if (!channelId) {
      return res.status(400).json({
        ...errors.response_400.PARAM_MISSING,
        missing_param: 'channelId',
      });
    }

    const channel = await prisma.channel.findUnique({
      where: {
        id: channelId,
      },
    });

    if (!channel) {
      return res.status(404).json(errors.response_404.UNKNOWN_CHANNEL);
    }

    const messages = messageId
      ? await MessageService.getMessagesAround(channelId, messageId, 50)
      : await MessageService.getChannelMessages(channelId, 25);

    return res.status(200).json(messages.reverse());
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.delete(
  '/messages/:messageid',
  staffAccessMiddleware(2),
  async (req: Request, res: Response) => {
    try {
      const messageid = req.params.messageid;

      if (!messageid) {
        return res.status(404).json(errors.response_404.UNKNOWN_MESSAGE);
      }

      const deletedMsg = await prisma.message.delete({
        where: { message_id: messageid as string },
        select: {
          message_id: true,
          guild_id: true,
          channel_id: true,
        },
      });

      await MessageService.repairLastMessageId(deletedMsg.channel_id, [deletedMsg.message_id]);

      if (!deletedMsg.guild_id) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      const guildRet = await prisma.guild.findUnique({
        where: {
          id: deletedMsg.guild_id,
        },
        include: {
          members: true,
        },
      }); // make this more efficient

      if (!guildRet) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      await events.toGuild(guildRet.id, 'MESSAGE_DELETE', {
        id: deletedMsg.message_id,
        guild_id: deletedMsg.guild_id,
        channel_id: deletedMsg.channel_id,
      });

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post(
  '/users/:userid/moderate/delete',
  staffAccessMiddleware(3),
  userMiddleware,
  missingField('internal_reason'),
  validateBody(AdminDeleteUserRequest),
  async (req: Request, res: Response) => {
    try {
      const user = req.user as User;

      if (user.id === req.account.id || req.is_user_staff) {
        return res
          .status(404)
          .json(user.bot ? errors.response_404.UNKNOWN_BOT : errors.response_404.UNKNOWN_USER);
      }

      const { internal_reason: audit_log_reason } = req.body as AdminDeleteUserRequest;

      if (!audit_log_reason) {
        return res
          .status(400)
          .json(user.bot ? errors.response_404.UNKNOWN_BOT : errors.response_404.UNKNOWN_USER);
      }

      if (user.bot) {
        await AccountService.deleteBot(req.params.userid as string);

        return res.status(204).send();
      }

      try {
        if (
          req.params.userid === req.staff_details.user_id ||
          req.params.userid === '643945264868098049'
        ) {
          return false;
        } // Safety net

        const result = await AccountService.deleteAccount(req.params.userid as string, {
          transferOwnedGuilds: true,
        });

        if (result === AccountDeletionResult.NotFound) {
          return res.status(404).json(errors.response_404.UNKNOWN_USER);
        }

        if (result !== AccountDeletionResult.Deleted) {
          return res
            .status(400)
            .json({ code: 400, message: `Cannot delete this account (${result}).` });
        }

        const audit_log = req.staff_details.audit_log;
        const moderation_id = generate();
        const deconstructed = deconstruct(moderation_id);
        const timestamp = deconstructed.date.toISOString();

        const audit_entry = {
          moderation_id: moderation_id,
          timestamp: timestamp,
          action: 'delete_user',
          moderated: {
            id: req.params.userid,
          },
          reasoning: audit_log_reason,
        } as StaffAuditLogEntry;

        audit_log.push(audit_entry);

        await prisma.staff.update({
          where: {
            user_id: req.staff_details.user_id,
          },
          data: {
            audit_log: audit_log as unknown as InputJsonValue,
          },
        });

        return res.status(200).json(audit_entry);
      } catch (error) {
        logText(error, 'error');

        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

const LOCKDOWN_DEFAULTS = {
  enabled: false,
  block_registrations: true,
  ratelimit_divisor: 5,
  slowdown_ms: 1000,
};

router.get('/lockdown', staffAccessMiddleware(3), (_req: Request, res: Response) => {
  try {
    const configJson = JSON.parse(
      readFileSync(join(process.cwd(), 'config.json'), { encoding: 'utf-8' }),
    ) as Record<string, unknown>;

    return (
      res
        .status(200)
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        .json({ lockdown: { ...LOCKDOWN_DEFAULTS, ...((configJson.lockdown as object) ?? {}) } })
    );
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.post(
  '/lockdown',
  staffAccessMiddleware(3),
  validateBody(AdminLockdownUpdateRequest),
  (req: Request, res: Response) => {
    try {
      const lockdown = req.body as AdminLockdownUpdateRequest;
      const configFile = join(process.cwd(), 'config.json');
      const configJson = JSON.parse(readFileSync(configFile, { encoding: 'utf-8' })) as Record<
        string,
        unknown
      >;

      configJson.lockdown = lockdown;

      writeFileSync(configFile, JSON.stringify(configJson, null, 2), {
        encoding: 'utf-8',
        flag: 'w',
      });

      if (ctx.config) Object.assign(ctx.config, configJson);

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.get('/settings', staffAccessMiddleware(4), (_req: Request, res: Response) => {
  try {
    const configFile = readFileSync(join(process.cwd(), 'config.json'), {
      encoding: 'utf-8',
    });

    const configJson = JSON.parse(configFile);

    return res.status(200).json(configJson);
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.post(
  '/settings',
  staffAccessMiddleware(4),
  validateBody(AdminSettingsUpdateRequest),
  (req: Request, res: Response) => {
    try {
      const isPlainObject = (v: unknown): v is Record<string, unknown> =>
        typeof v === 'object' && v !== null && !Array.isArray(v);
      const changes = req.body as AdminSettingsUpdateRequest;
      const configFile = join(process.cwd(), 'config.json');
      const configJson = JSON.parse(readFileSync(configFile, { encoding: 'utf-8' })) as Record<
        string,
        unknown
      >;

      for (const [key, value] of Object.entries(changes)) {
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (value === undefined) continue;

        const current = configJson[key];

        configJson[key] =
          isPlainObject(value) && isPlainObject(current) ? { ...current, ...value } : value;
      }

      writeFileSync(configFile, JSON.stringify(configJson, null, 2), {
        encoding: 'utf-8',
        flag: 'w',
      });

      if (ctx.config) Object.assign(ctx.config, configJson);

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

export default router;
