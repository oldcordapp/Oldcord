import type { Prisma } from '../../generated/prisma/client/client.ts';
import errors from '../../helpers/errors.ts';
import globalUtils, {
  generateMemorableInviteCode,
  generateString,
} from '../../helpers/globalutils.ts';
import { logText } from '../../helpers/logger.ts';
import { prisma } from '../../prisma.ts';
import { type Guild } from '../../types/guild.ts';
import type { Invite } from '../../types/invite.ts';
import type { User } from '../../types/user.ts';
import { ApiError } from '../errors/apiError.ts';
import { PUBLIC_USER_SELECT } from './accountService.ts';
import { guildInclude, GuildService } from './guildService.ts';

type InviteWithRelations = Prisma.InviteGetPayload<{
  include: {
    guild: true;
    channel: true;
    inviter: true;
  };
}>;

export const InviteService = {
  _formatInviteGuild(guild: InviteWithRelations['guild']): Invite['guild'] {
    return {
      id: guild.id,
      name: guild.name,
      icon: guild.icon,
      splash: guild.splash ?? null,
      owner_id: guild.owner_id,
      features: Array.isArray(guild.features) ? (guild.features as string[]) : [],
      region: guild.region,
      afk_channel_id: guild.afk_channel_id,
      afk_timeout: guild.afk_timeout,
      // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment
      verification_level: guild.verification_level,
      roles: [],
      members: [],
      channels: [],
    };
  },
  _formatInviteChannel(
    channel: InviteWithRelations['channel'],
    guild_id: string,
  ): Invite['channel'] {
    return {
      id: channel.id,
      name: channel.name ?? 'Channel ' + channel.id,
      guild_id: guild_id,
      // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment
      type: channel.type,
    };
  },
  _formatInviteResponse(invite: InviteWithRelations): Invite {
    return {
      code: invite.code,
      temporary: invite.temporary ?? false,
      revoked: invite.revoked ?? false,
      inviter: globalUtils.miniUserObject(invite.inviter as User),
      max_age: invite.maxAge,
      max_uses: invite.maxUses,
      uses: invite.uses,
      created_at: invite.createdAt,
      guild: this._formatInviteGuild(invite.guild),
      channel: this._formatInviteChannel(invite.channel, invite.guild.id),
    };
  },

  async getVanityInvite(code: string): Promise<Invite | null> {
    const guild = await prisma.guild.findFirst({ where: { vanity_url: code } });

    if (!guild) return null;

    const channel = await prisma.channel.findFirst({
      where: { guild_id: guild.id, type: 0 },
      orderBy: { position: 'asc' },
    });

    if (!channel) return null;

    return {
      code: code,
      temporary: false,
      revoked: false,
      inviter: null,
      max_age: 0,
      max_uses: 0,
      uses: 0,
      expires_at: null,
      guild: this._formatInviteGuild(guild),
      channel: this._formatInviteChannel(channel, guild.id),
    };
  },

  async getInviteByCode(code: string): Promise<Invite> {
    const invite = await prisma.invite.findUnique({
      where: {
        code: code,
      },
      include: {
        guild: {
          include: {
            channels: true,
            roles: true,
          },
        },
        inviter: true,
        channel: true,
      },
    });

    if (!invite) {
      const vanity = await this.getVanityInvite(code);

      if (vanity) return vanity;

      throw new ApiError({
        status: 404,
        message: errors.response_404.UNKNOWN_INVITE,
      });
    }

    return this._formatInviteResponse(invite);
  },
  async useInvite(
    code: string,
    user_id: string,
  ): Promise<
    | Guild
    | {
        status: number;
        error: string | null;
      }
  > {
    const invite = await prisma.invite.findUnique({
      where: { code },
      include: {
        guild: { include: guildInclude },
        inviter: true,
      },
    });

    const guild =
      invite?.guild ??
      (await prisma.guild.findFirst({ where: { vanity_url: code }, include: guildInclude }));

    if (!guild) return { status: 404, error: 'UNKNOWN_INVITE' };

    const canJoin = await GuildService.canJoin(user_id, guild.id);

    if (!canJoin.canJoin) {
      return { status: 403, error: canJoin.reason ?? 'Unknown Error' };
    }

    if (invite?.maxUses && invite.maxUses > 0 && invite.uses && invite.uses >= invite.maxUses) {
      return { status: 403, error: 'INVITE_MAX_USES_REACHED' };
    }

    const result = await GuildService.addMember(user_id, guild.id, guild);

    if (result.status !== 200 || !result.data) {
      return { status: result.status, error: result.error?.message ?? 'Internal Server Error' };
    }

    if (invite) {
      await prisma.invite.update({
        where: { code },
        data: { uses: { increment: 1 } },
      });
    }

    return result.data;
  },
  async createInvite(
    guild_id: string,
    channel_id: string,
    sender_id: string,
    temporary: boolean,
    max_uses: number,
    max_age: number,
    xkcdpass: boolean,
    regenerate: boolean,
  ): Promise<{ invite: Invite; created: boolean } | null> {
    try {
      const sender = await prisma.user.findUnique({
        where: {
          id: sender_id,
        },
        select: PUBLIC_USER_SELECT,
      });

      if (!sender) {
        return null;
      }

      if (!regenerate) {
        const existing = await prisma.invite.findFirst({
          where: {
            guild_id: guild_id,
            channel_id: channel_id,
            inviter_id: sender_id,
            maxUses: max_uses,
            maxAge: max_age,
            xkcdpass: xkcdpass,
            temporary: temporary,
            revoked: false,
          },
          include: {
            guild: true,
            channel: true,
            inviter: true,
          },
        });

        if (existing) {
          return {
            invite: this._formatInviteResponse({ ...existing, inviter: existing.inviter }),
            created: false,
          };
        }
      }

      const code = xkcdpass ? generateMemorableInviteCode() : generateString(16);
      const newInvite = await prisma.invite.create({
        data: {
          code: code,
          guild_id: guild_id,
          channel_id: channel_id,
          inviter_id: sender_id,
          temporary: temporary,
          revoked: false,
          uses: 0,
          maxUses: max_uses,
          maxAge: max_age,
          xkcdpass: xkcdpass,
          createdAt: new Date().toISOString(),
        },
        include: {
          guild: true,
          channel: true,
          inviter: true,
        },
      });

      return {
        invite: this._formatInviteResponse({ ...newInvite, inviter: newInvite.inviter }),
        created: true,
      };
    } catch (error) {
      logText(error, 'error');
      return null;
    }
  },
};
