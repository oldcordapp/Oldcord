import { compareSync, genSalt, hash } from "bcrypt";

import ctx from "../../context.ts";
import errors from "../../helpers/errors.ts";
import { config,generateString, generateToken } from "../../helpers/globalutils.ts";
import { logText } from "../../helpers/logger.ts";
import { generate } from "../../helpers/snowflake.ts";
import { prisma } from "../../prisma.ts";
import type { LoginRequest } from "../../types/requests/accountLoginRequest.ts";
import type { AccountRegisterPayload } from "../../types/requests/accountRegisterPayload.ts";
import type { LoginMFARequiredResponse } from "../../types/responses/loginMFARequiredResponse.ts";
import type { LoginSuccessResponse } from "../../types/responses/loginSuccessResponse.ts";
import { ApiError } from "../errors/apiError.ts";
import { GuildService } from "./guildService.ts";
import { InviteService } from "./inviteService.ts";

export const AuthService = {
    async register(data: AccountRegisterPayload): Promise<{
        status: number,
        error?: unknown,
        token?: string;
    }> {
        try {
            const existingEmail = await prisma.user.findUnique({
                where: { email: data.email }
            });

            if (existingEmail) {
                return {
                    status: 400,
                    error: {
                        email: [
                            "Email is already in use"
                        ]
                    }
                };
            }

            const userCount = await prisma.user.count({ where: { username: data.username } });

            if (userCount >= 9999) {
                return {
                    status: 400,
                    error: errors.response_400.TOO_MANY_USERS
                }
            }

            const id = generate();
            const salt = await genSalt(10);
            const pwHash = await hash(data.password || generateString(20), salt);
            const emailToken = config.email_config.enabled ? generateString(60) : null;
            const discriminator = Math.floor(1000 + Math.random() * 9000).toString();

            const newUser = await prisma.user.create({
                data: {
                    id,
                    username: data.username,
                    discriminator,
                    email: data.email,
                    password: data.password ? pwHash : null,
                    token: generateToken(id, pwHash),
                    created_at: new Date().toISOString(),
                    verified: !config.email_config.enabled,
                    email_token: emailToken,
                    settings: {
                        show_current_game: false,
                        inline_attachment_media: true,
                        inline_embed_media: true,
                        render_embeds: true,
                        render_reactions: true,
                        sync: true,
                        theme: "dark",
                        enable_tts_command: true,
                        message_display_compact: false,
                        locale: "en-US",
                        convert_emoticons: true,
                        restricted_guilds: [],
                        allow_email_friend_request: false,
                        friend_source_flags: { all: true },
                        developer_mode: true,
                        guild_positions: [],
                        detect_platform_accounts: false,
                        status: "online"
                    }
                }
            });

            if (emailToken) {
                await ctx.emailer?.sendRegistrationEmail(data.email, emailToken, newUser);
            }

            if (data.invite) {
                await InviteService.useInvite(data.invite, newUser.id);
            }

            const autoJoinGuild = config.instance.flags.filter((x) =>
                x.toLowerCase().includes('autojoin:'),
            );

            if (autoJoinGuild.length > 0) {
                const guildId = autoJoinGuild[0].split(':')[1];

                await GuildService.addMember(newUser.id, guildId);
            }

            return {
                status: 200,
                // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
                token: newUser.token!
            };
        }
        catch (error) {
            logText(error, 'error');

            return {
                status: 500,
                error: errors.response_500.INTERNAL_SERVER_ERROR
            }
        }
    },

    async changePassword(id: string, new_password: string): Promise<string | null> {
        try {
            const salt = await genSalt(10);
            const newPwHash = await hash(new_password, salt);
            const token = generateToken(id, newPwHash);

            await prisma.user.update({
                where: { id },
                data: {
                    verified: true,
                    password: newPwHash,
                    token,
                },
            });

            return token;
        } catch (error) {
            logText(error, 'error');

            return null;
        }
    },
    
    async registerSingleClick(): Promise<{
        token: string;
        login: string;
    }> {
        function randomUsername(): string {
            const first_words = [
                "pumpkin", "warrior", "alligator", "shadow", "iron",
                "swift", "brave", "frost", "neon", "cosmic"
            ];

            const second_words = [
                "slayer", "hunter", "knight", "diver", "spirit",
                "beast", "pilot", "ghost", "rebel", "seeker"
            ];

            const first = first_words[Math.floor(Math.random() * first_words.length)];
            const second = second_words[Math.floor(Math.random() * second_words.length)];
            const numbers = Math.floor(Math.random() * 9989) + 10;

            return `${first}_${second}_${numbers.toString()}`;
        }

        const username = randomUsername();
        const login = generateString(50);
        const id = generate();
        const salt = await genSalt(10);
        const pwHash = await hash(generateString(500), salt);
        const discriminator = Math.floor(1000 + Math.random() * 9000).toString();
        const newUser = await prisma.user.create({
            data: {
                id,
                username,
                discriminator,
                email: `${username}@email.oldcord`,
                password: pwHash,
                token: generateToken(id, pwHash),
                created_at: new Date().toISOString(),
                verified: !config.email_config.enabled,
                email_token: login,
                settings: {
                    show_current_game: false,
                    inline_attachment_media: true,
                    inline_embed_media: true,
                    render_embeds: true,
                    render_reactions: true,
                    sync: true,
                    theme: "dark",
                    enable_tts_command: true,
                    message_display_compact: false,
                    locale: "en-US",
                    convert_emoticons: true,
                    restricted_guilds: [],
                    allow_email_friend_request: false,
                    friend_source_flags: { all: true },
                    developer_mode: true,
                    guild_positions: [],
                    detect_platform_accounts: false,
                    status: "online"
                }
            }
        });

        const autoJoinGuild = config.instance.flags.filter((x) =>
            x.toLowerCase().includes('autojoin:'),
        );

        if (autoJoinGuild.length > 0) {
            const guildId = autoJoinGuild[0].split(':')[1];

            await GuildService.addMember(newUser.id, guildId);
        }

        return {
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
            token: newUser.token!, //It will never not be null?
            login: login
        };
    },

    async loginSingleClick(login: string): Promise<LoginSuccessResponse> {
        const user = await prisma.user.findFirst({
            where: { 
                email_token: login
            }
        });

        if (!user) {
            throw new ApiError({
                status: 400,
                message: {
                    code: 400,
                    login: 'Login is invalid.'
                }
            });
        }

        return {
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
            token: user.token!,
            settings: {}
        }
    },

    async login(data: LoginRequest, referer?: string): Promise<LoginSuccessResponse | LoginMFARequiredResponse> {
        const email = data.login ?? data.email;

        if (!email || !data.password) {
           throw new ApiError({ status: 400, message: { code: 400, email: !email ? 'Field required' : undefined, password: !data.password ? 'Field required' : undefined }}, 400);
        }

        const user = await prisma.user.findUnique({
            where: { email },
            include: { staff: true }
        });

        if (!user?.password || !compareSync(data.password, user.password)) {
            throw new ApiError({
                status: 400,
                message: {
                    code: 400,
                    email: 'Email and/or password is invalid.', 
                    password: 'Email and/or password is invalid.' 
                }
            }, 400);
        }

        if (user.disabled_until != null) {
            throw new ApiError({
                status: 400,
                message: {
                    code: 400,
                    email: 'This account has been disabled.'
                }
            }, 400);
        }

        if (referer?.includes('redirect_to=%2Fadmin')) {
            if (!user.staff) {
                console.log(
                    `[${user.id}] ${user.username}#${user.discriminator} just tried to login to the Oldcord instance staff admin panel without permission. Further investigation necessary.`,
                );

                throw new ApiError({
                    status: 400,
                    message: {
                        code: 400,
                        email: 'This account is not instance staff. This incident has been logged.'
                    }
                }, 400)
            }
        }

        if (user.mfa_enabled && user.mfa_secret) {
            const mfaTicket = generateString(40);

            await prisma.mfaLoginTicket.create({
                data: {
                    user_id: user.id,
                    mfa_ticket: mfaTicket
                }
            });

            return { mfa: true, ticket: mfaTicket, sms: false };
        }

        return {
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
            token: user.token!,
            settings: {}
        };
    }
};