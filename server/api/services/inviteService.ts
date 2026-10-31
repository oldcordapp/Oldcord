import type { Prisma } from "../../generated/prisma/client/client.ts";
import errors from "../../helpers/errors.ts";
import globalUtils, { generateMemorableInviteCode, generateString } from "../../helpers/globalutils.ts";
import { logText } from "../../helpers/logger.ts";
import { prisma } from "../../prisma.ts";
import { type Guild } from "../../types/guild.ts";
import type { Invite } from "../../types/invite.ts";
import type { User } from "../../types/user.ts";
import { ApiError } from "../errors/apiError.ts";
import { PUBLIC_USER_SELECT } from "./accountService.ts";
import { guildInclude, GuildService } from "./guildService.ts";

type InviteWithRelations = Prisma.InviteGetPayload<{
    include: {
        guild: true;
        channel: true;
        inviter: true;
    };
}>;

export const InviteService = {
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
            guild: {
                id: invite.guild.id,
                name: invite.guild.name,
                icon: invite.guild.icon,
                splash: invite.guild.splash ?? null,
                owner_id: invite.guild.owner_id,
                features: Array.isArray(invite.guild.features) ? (invite.guild.features as string[]) : [],
                region: invite.guild.region,
                afk_channel_id: invite.guild.afk_channel_id,
                afk_timeout: invite.guild.afk_timeout,
                // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment
                verification_level: invite.guild.verification_level,
                roles: [],
                members: [],
                channels: []
            },
            channel: {
                id: invite.channel.id,
                name: invite.channel.name ?? "Channel " + invite.channel.id,
                guild_id: invite.guild.id,
                // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment
                type: invite.channel.type,
            }
        };
    },

    async getInviteByCode(code: string): Promise<Invite> {
        const invite = await prisma.invite.findUnique({
            where: { code },
            include: {
                guild: {
                    include: {
                        channels: true,
                        roles: true,
                    }
                },
                inviter: true,
                channel: true,
            }
        });

        if (!invite) {
            throw new ApiError({
                status: 404,
                message: errors.response_404.UNKNOWN_INVITE,
            });
        }

        return this._formatInviteResponse(invite);
    },
    async useInvite(code: string, user_id: string): Promise<Guild | {
        status: number,
        error: string | null
    }> {
        const invite = await prisma.invite.findUnique({
            where: { code },
            include: {
                guild: { include: guildInclude },
                inviter: true,
            }
        });

        if (!invite) return { status: 404, error: 'UNKNOWN_INVITE' };

        const canJoin = await GuildService.canJoin(user_id, invite.guild.id);

        if (!canJoin.canJoin) {
            return { status: 403, error: canJoin.reason ?? "Unknown Error" };
        }

        if (invite.maxUses && invite.maxUses > 0 && invite.uses && invite.uses >= invite.maxUses) {
            return { status: 403, error: 'INVITE_MAX_USES_REACHED' };
        }

        const result = await GuildService.addMember(user_id, invite.guild.id, invite.guild);

        if (result.status !== 200 || !result.data) {
            return { status: result.status, error: result.error?.message ?? 'Internal Server Error' };
        }

        await prisma.invite.update({
            where: { code },
            data: { uses: { increment: 1 } }
        });

        return result.data;
    },
    async createInvite(guild_id: string, channel_id: string, sender_id: string, temporary: boolean, max_uses: number, max_age: number, xkcdpass: boolean, regenerate: boolean): Promise<Invite | null> {
        try {
            const sender = await prisma.user.findUnique({
                where: {
                    id: sender_id
                },
                select: PUBLIC_USER_SELECT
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
                        revoked: false
                    },
                    include: {
                        guild: true,
                        channel: true,
                        inviter: true
                    }
                });

                if (existing) {
                    return this._formatInviteResponse({ ...existing, inviter: existing.inviter });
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
                    createdAt: new Date().toISOString()
                },
                include: {
                    guild: true,
                    channel: true,
                    inviter: true
                }
            });

            return this._formatInviteResponse({ ...newInvite, inviter: newInvite.inviter });
        } catch (error) {
            logText(error, 'error');
            return null;
        }
    }
};