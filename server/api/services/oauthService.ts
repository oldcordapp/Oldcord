import { genSalt, hash } from 'bcrypt';

import type { Prisma } from '../../generated/prisma/client/client.ts';
import errors from '../../helpers/errors.ts';
import globalUtils, { generateString, generateToken } from '../../helpers/globalutils.ts';
import { logText } from '../../helpers/logger.ts';
import permissions from '../../helpers/permissions.ts';
import { generate } from '../../helpers/snowflake.ts';
import { prisma } from '../../prisma.ts';
import type { Application } from '../../types/application.ts';
import { AuditLogActionType } from '../../types/auditlog.ts';
import type { User } from '../../types/user.ts';
import { ApiError } from '../errors/apiError.ts';
import { PUBLIC_USER_SELECT } from './accountService.ts';
import { AuditLogService } from './auditLogService.ts';
import { GuildService } from './guildService.ts';

type ApplicationWithBot = Prisma.ApplicationGetPayload<{ include: { bot: true; owner: true } }>;
type SanitizedBot = Omit<
  NonNullable<ApplicationWithBot['bot']>,
  'public' | 'require_code_grant' | 'token'
>;
type OAuthApplication = Omit<ApplicationWithBot, 'bot'> & {
  bot: SanitizedBot | null;
  redirect_uris: string[];
  rpc_application_state: number;
  rpc_origins: string[];
  bot_public?: boolean;
  bot_require_code_grant?: boolean;
};

export const OAuthService = {
  async createApplication(ownerId: string, name: string) {
    const Id = generate();
    const secret = generateString(20);
    const application = await prisma.application.create({
      data: {
        id: Id,
        owner_id: ownerId,
        name: name,
        secret: secret,
        description: '',
      },
      select: {
        owner: true,
      },
    });

    return {
      id: Id,
      name: name,
      icon: null,
      description: '',
      redirect_uris: [],
      rpc_application_state: 0,
      rpc_origins: [],
      secret: secret,
      owner: globalUtils.miniUserObject(application.owner as User),
    };
  },

  async deleteApplication(applicationId: string) {
    await prisma.$transaction([
      prisma.bot.deleteMany({ where: { id: applicationId } }),
      prisma.application.deleteMany({ where: { id: applicationId } }),
      prisma.user.deleteMany({ where: { id: applicationId, bot: true } }),
    ]);
  },

  formatApplication(app: ApplicationWithBot) {
    if (app.bot) {
      const { public: is_public, require_code_grant, ...botData } = app.bot;

      return {
        ...{
          id: app.id,
          name: app.name,
          icon: app.icon,
          description: app.description,
          redirect_uris: [],
          rpc_application_state: 0,
          rpc_origins: [],
          secret: app.secret,
          owner: globalUtils.miniUserObject(app.owner as User),
        },
        bot: botData,
        bot_public: is_public,
        bot_require_code_grant: require_code_grant,
      };
    }

    return {
      id: app.id,
      name: app.name,
      icon: app.icon,
      description: app.description,
      redirect_uris: [],
      rpc_application_state: 0,
      rpc_origins: [],
      secret: app.secret,
      owner: globalUtils.miniUserObject(app.owner as User),
    }; // ok this is getting repetitive
  },

  async createBot(application: Pick<Application, 'id' | 'name'>) {
    const salt = await genSalt(10);
    const pwHash = await hash(generateString(30), salt);
    const discriminator = Math.floor(1000 + Math.random() * 9000).toString();
    const token = generateToken(application.id, pwHash);

    await prisma.user.create({
      data: {
        id: application.id,
        username: application.name,
        discriminator,
        avatar: null,
        bot: true,
        verified: true,
        created_at: new Date().toISOString(),
        token: token,
      },
    });

    return prisma.bot.create({
      data: {
        id: application.id,
        application_id: application.id,
        username: application.name,
        discriminator,
        token,
      },
    });
  },

  async getOAuthDetails(
    clientId: string,
    scope: string,
    account_id: string,
    isStaff: boolean,
    staffPrivilege: number,
  ) {
    const dbApplication = await prisma.application.findUnique({
      where: { id: clientId },
      include: { bot: true, owner: true },
    });

    if (!dbApplication) {
      throw new ApiError(
        {
          status: 404,
          message: errors.response_404.UNKNOWN_APPLICATION,
        },
        404,
      );
    }

    const application: OAuthApplication = {
      ...{
        id: dbApplication.id,
        name: dbApplication.name,
        icon: dbApplication.icon,
        description: dbApplication.description,
        redirect_uris: [],
        rpc_application_state: 0,
        rpc_origins: [],
        secret: dbApplication.secret,
        owner: globalUtils.miniUserObject(dbApplication.owner as User),
      },
      redirect_uris: [],
      rpc_application_state: 0,
      rpc_origins: [],
    } as unknown as OAuthApplication; //Should probably be its own mini Application Object helper function

    if (scope.includes('bot')) {
      const bot = dbApplication.bot;

      if (!bot || (!bot.public && dbApplication.owner_id !== account_id)) {
        throw new ApiError(
          {
            status: 404,
            message: errors.response_404.UNKNOWN_APPLICATION,
          },
          404,
        );
      }

      // There is no code grant flow yet, so a bot that requires one can't be added through the bot scope
      if (bot.require_code_grant) {
        throw new ApiError(
          {
            status: 400,
            message: errors.response_400.OAUTH2_APPLICATION_REQUIRES_CODE_GRANT,
          },
          400,
        );
      }

      const { public: is_public, require_code_grant, token: _token, ...botData } = bot;

      application.bot = botData;
      application.bot_public = is_public;
      application.bot_require_code_grant = require_code_grant;
    }

    const account = await prisma.user.findUnique({
      where: {
        id: account_id,
      },
      select: PUBLIC_USER_SELECT,
    });

    const guilds = await prisma.guild.findMany({
      where: {
        members: { some: { user_id: account_id } },
      },
      include: {
        members: { where: { user_id: account_id } },
      },
    });

    const isStaffOverride = isStaff && staffPrivilege >= 3;
    const canManage = await Promise.all(
      guilds.map(
        async (guild) =>
          guild.owner_id === account_id ||
          isStaffOverride ||
          (await permissions.hasGuildPermissionTo(guild.id, account_id, 'ADMINISTRATOR')) ||
          (await permissions.hasGuildPermissionTo(guild.id, account_id, 'MANAGE_GUILD')),
      ),
    );

    const authorizedGuilds = guilds
      .filter((_, i) => canManage[i])
      .map((guild) => ({
        id: guild.id,
        icon: guild.icon,
        name: guild.name,
        permissions: 2146958719,
        region: null,
      }));

    return {
      authorized: false,
      application,
      bot: application.bot ?? null,
      user: account,
      guilds: authorizedGuilds,
      redirect_uri: null,
    };
  },

  async authorizeBotToGuild(
    clientId: string,
    guildId: string,
    userId: string,
  ): Promise<{
    status: number;
    error: {
      code: number;
      message: string;
    } | null;
  }> {
    const application = await prisma.application.findUnique({
      where: { id: clientId },
      include: { bot: true },
    });

    if (!application?.bot || (!application.bot.public && application.owner_id !== userId)) {
      return {
        status: 404,
        error: errors.response_404.UNKNOWN_APPLICATION,
      };
    }

    if (application.bot.require_code_grant) {
      return {
        status: 400,
        error: errors.response_400.OAUTH2_APPLICATION_REQUIRES_CODE_GRANT,
      };
    }

    const canJoinGuild = await GuildService.canJoin(application.bot.id, guildId);

    if (!canJoinGuild.canJoin) {
      return { status: 404, error: errors.response_404.UNKNOWN_GUILD };
    }

    const guild = await prisma.guild.findUnique({
      where: { id: guildId },
      include: {
        members: { where: { OR: [{ user_id: userId }, { user_id: application.bot.id }] } },
        bans: { where: { user_id: application.bot.id } },
      },
    });

    if (!guild) {
      return { status: 404, error: errors.response_404.UNKNOWN_GUILD };
    }

    const authorizingUser = guild.members.find((m) => m.user_id === userId);
    const botAlreadyThere = guild.members.find((m) => m.user_id === application.bot?.id);

    if (!authorizingUser || botAlreadyThere || guild.bans.length > 0) {
      return { status: 403, error: errors.response_403.MISSING_PERMISSIONS };
    }

    const hasPermission =
      guild.owner_id === userId ||
      (await permissions.hasGuildPermissionTo(guildId, userId, 'MANAGE_GUILD'));

    if (!hasPermission) {
      return { status: 403, error: errors.response_403.MISSING_PERMISSIONS };
    } //redundant checks but remove later

    const result = await GuildService.addMember(application.bot.id, guild.id);

    if (result.status !== 200) {
      return {
        status: result.status,
        error: result.error,
      };
    }

    await AuditLogService.insertEntry(
      guildId,
      userId,
      application.bot.id,
      AuditLogActionType.BOT_ADD,
      null,
      [],
      {},
    );

    return { status: 200, error: null };
  },

  async getApplicationById(applicationId: string): Promise<Application | null> {
    try {
      const app = await prisma.application.findUnique({
        where: { id: applicationId },
        include: {
          owner: true,
          bot: true,
        },
      });

      if (!app?.owner) {
        return null;
      }

      return {
        id: app.id,
        name: app.name,
        bot: app.bot ? { ...app.bot, bot: true } : undefined,
        icon: app.icon,
        description: app.description,
        redirect_uris: [],
        rpc_application_state: 0,
        rpc_origins: [],
        secret: app.secret,
        owner: globalUtils.miniUserObject(app.owner as User),
      };
    } catch (error) {
      logText(error, 'error');

      return null;
    }
  },
};
