import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';

import globalUtils, {
  generateString,
  UpdateAccountResult,
  verifyPassword,
} from '../../../helpers/globalutils.ts';
import { logText } from '../../../helpers/logger.ts';
import {
  applicationMiddleware,
  cacheForMiddleware,
  rateLimitMiddleware,
  userMiddleware,
  validateBody,
} from '../../../helpers/middlewares.ts';

const router = Router();

import { compareSync } from 'bcrypt';
import { totp } from 'speakeasy';
import { z } from 'zod';

import { AccountDeletionResult, AccountService } from '../../../api/services/accountService.ts';
import { MessageService } from '../../../api/services/messageService.ts';
import { UploadService } from '../../../api/services/uploadService.ts';
import { localPresenceOf } from '../../../bus/presence.ts';
import { events } from '../../../bus/publish.ts';
import ctx from '../../../context.ts';
import type { InputJsonValue } from '../../../generated/prisma/client/internal/prismaNamespace.ts';
import errors from '../../../helpers/errors.ts';
import md5 from '../../../helpers/md5.ts';
import { prisma } from '../../../prisma.ts';
import type { Account, AccountSettings } from '../../../types/account.ts';
import { DisableDeleteRequest } from '../../../types/requests/disableDeleteRequest.ts';
import { RedeemCodeRequest } from '../../../types/requests/redeemCodeRequest.ts';
import { TotpDisableRequest, TotpEnableRequest } from '../../../types/requests/totpRequest.ts';
import { UserNoteUpdateRequest } from '../../../types/requests/userNoteUpdateRequest.ts';
import { UserSettingsUpdateRequest } from '../../../types/requests/userSettingsUpdateRequest.js';
import relationships from '../relationships.js';
import billing from './billing.ts';
import connections from './connections.ts';
import guilds from './guilds.ts';

interface UsernameLimit {
  min: number;
  max: number;
}

const emptyToUndefined = (v: unknown) => (v === '' || v === null ? undefined : v);
const nullToUndefined = (v: unknown) => (v === null ? undefined : v);

const AVATAR_REGEX =
  /^(?:data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+|[A-Za-z0-9_-]{1,64})$/;

const SELF_SELECT = {
  id: true,
  username: true,
  discriminator: true,
  avatar: true,
  email: true,
  flags: true,
  verified: true,
  mfa_enabled: true,
  token: true,
} as const;

const fieldRequired = (field: string) => ({ code: 400, [field]: 'This field is required' });

function buildUserUpdateRequest(usernameLimit?: UsernameLimit) {
  let username = z.string({ error: 'Must be a string.' });

  if (usernameLimit) {
    const msg = `Must be between ${usernameLimit.min.toString()} and ${usernameLimit.max.toString()} characters.`;

    username = username.min(usernameLimit.min, msg).max(usernameLimit.max, msg);
  }

  const password = z.string({ error: 'Must be a string.' }).max(64, 'Must be under 64 characters');

  return z
    .object({
      username: z.preprocess(emptyToUndefined, username.optional()),
      discriminator: z.preprocess(
        emptyToUndefined,
        z.string({ error: 'A valid discriminator is required.' }).optional(),
      ),
      avatar: z.preprocess(
        nullToUndefined,
        z.union([z.literal(''), z.string().regex(AVATAR_REGEX, 'Invalid image.')]).optional(),
      ),
      email: z.preprocess(
        (v) => (typeof v === 'string' && v.trim() === '' ? undefined : emptyToUndefined(v)),
        z
          .string({ error: 'Not a well formed email address.' })
          .trim()
          .min(2, 'Must be between 2 and 32 characters')
          .max(32, 'Must be between 2 and 32 characters')
          // eslint-disable-next-line @typescript-eslint/no-deprecated
          .email('Not a well formed email address.')
          .optional(),
      ),
      password: z.preprocess(emptyToUndefined, password.optional()),
      new_password: z.preprocess(emptyToUndefined, password.optional()),
    })
    .superRefine((body, refinement) => {
      if (body.discriminator === undefined) return;

      const n = parseInt(body.discriminator, 10);

      if (!/^\d{4}$/.test(body.discriminator) || n < 1 || n > 9999) {
        refinement.addIssue({
          code: 'custom',
          message: 'A valid discriminator is required.',
          path: ['username'],
        });
      }
    });
}

type UserUpdateRequest = z.infer<ReturnType<typeof buildUserUpdateRequest>>;

const validateUserUpdate = (req: Request, res: Response, next: NextFunction) => {
  validateBody(buildUserUpdateRequest(ctx.config?.limits.username))(req, res, next);
};

async function saveBotAvatar(accountId: string, avatar: string | null): Promise<string | null> {
  if (!avatar?.startsWith('data:image/')) return avatar;

  const match = /^data:image\/(png|jpeg|gif|webp);base64,(.+)$/.exec(avatar);
  if (!match) return avatar;

  const extension = match[1] === 'jpeg' ? 'jpg' : match[1];
  const hash = md5(generateString(30));

  await UploadService.put(
    `avatars/${accountId}/${hash}.${extension}`,
    Buffer.from(match[2], 'base64'),
  );

  return hash;
}

type SelfFields = Pick<
  Account,
  | 'avatar'
  | 'discriminator'
  | 'email'
  | 'flags'
  | 'id'
  | 'token'
  | 'username'
  | 'verified'
  | 'mfa_enabled'
>;

function selfPayload(a: SelfFields) {
  return {
    avatar: a.avatar,
    discriminator: a.discriminator,
    email: a.email,
    flags: a.flags,
    id: a.id,
    token: a.token,
    username: a.username,
    verified: a.verified,
    mfa_enabled: a.mfa_enabled,
    claimed: true,
  };
}

const totpFieldErrors = {
  code: errors.response_400.INVALID_TWOFA_CODE,
  secret: errors.response_400.INVALID_TWOFA_SECRET,
};

router.use('/relationships', relationships);
router.use('/connections', connections);
router.use('/guilds', guilds);
router.use('/billing', billing);

router.get('/', cacheForMiddleware(60 * 5, 'private', false), (req: Request, res: Response) => {
  try {
    const {
      id,
      username,
      discriminator,
      email,
      verified,
      avatar,
      bot,
      created_at,
      flags,
      public_flags,
      premium,
    } = req.account;

    const userProfile = {
      id,
      username,
      discriminator,
      email,
      verified,
      avatar,
      bot,
      created_at,
      flags,
      public_flags,
      premium,
    };

    return res.status(200).json(userProfile);
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.patch(
  '/',
  rateLimitMiddleware('updateMe'),
  validateUserUpdate,
  async (req: Request, res: Response) => {
    try {
      const account = req.account;
      const body = req.body as UserUpdateRequest;

      if (account.bot) {
        if (!ctx.config?.limits.username) {
          return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
        }

        const username = body.username ?? account.username;
        const goodUsername = globalUtils.checkUsername(username);

        if (goodUsername.code !== 200) {
          return res.status(goodUsername.code).json(goodUsername);
        }

        let avatar = account.avatar ?? null;

        if (body.avatar === '') {
          avatar = null;
        } else if (body.avatar) {
          avatar = body.avatar;
        }

        avatar = await saveBotAvatar(account.id, avatar);

        await prisma.$transaction([
          prisma.bot.update({ where: { id: account.id }, data: { avatar, username } }),
          prisma.user.update({ where: { id: account.id }, data: { avatar, username } }),
        ]);

        return res.status(200).json({ ...account, username, avatar });
      }

      const stored = await prisma.user.findUnique({
        where: { id: account.id },
        select: { ...SELF_SELECT, password: true },
      });

      if (!stored) {
        return res.status(401).json(errors.response_401.UNAUTHORIZED);
      }

      const hasEmail = !!stored.email;
      const hasPassword = !!stored.password;

      const username = body.username ?? stored.username;
      const discriminator = body.discriminator ?? stored.discriminator;
      const newEmail = body.email && body.email !== stored.email ? body.email : null;

      const currentPassword = hasPassword ? (body.password ?? null) : null;
      const newPassword = hasPassword ? (body.new_password ?? null) : (body.password ?? null);

      const identityChanged =
        username !== stored.username || discriminator !== stored.discriminator;
      const sensitive = identityChanged || newEmail !== null || newPassword !== null;

      if (sensitive) {
        // an account without a password has to set one, and claiming needs email + password
        if (!hasPassword && !newPassword) {
          return res.status(400).json(fieldRequired('password'));
        }

        if (!hasEmail && !newEmail) {
          return res.status(400).json(fieldRequired('email'));
        }

        if (hasEmail && !body.email) {
          return res.status(400).json(fieldRequired('email'));
        }

        if (hasPassword) {
          if (!currentPassword) {
            return res.status(400).json(fieldRequired('password'));
          }

          // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
          if (!compareSync(currentPassword, stored.password!)) {
            return res.status(400).json({ code: 400, password: 'Incorrect password' });
          }
        }

        if (username !== stored.username) {
          const goodUsername = globalUtils.checkUsername(username);

          if (goodUsername.code !== 200) {
            return res.status(goodUsername.code).json(goodUsername);
          }
        }

        if (newEmail) {
          if (
            ctx.config?.instance.flags.includes('ENFORCE_BAD_EMAILS') &&
            (await globalUtils.badEmail(newEmail))
          ) {
            return res.status(400).json({
              code: 400,
              email: 'That email address is not allowed. Try another.',
            });
          }

          if (await prisma.user.findUnique({ where: { email: newEmail }, select: { id: true } })) {
            return res.status(400).json({ code: 400, email: 'Email is already registered.' });
          }
        }
      }

      const result = await globalUtils.updateAccount(
        stored as unknown as Account,
        body.avatar ?? null,
        sensitive ? username : stored.username,
        sensitive ? discriminator : stored.discriminator,
        sensitive ? currentPassword : null,
        sensitive ? newPassword : null,
        sensitive ? newEmail : null,
      );

      if (result !== UpdateAccountResult.Success) {
        if (result === UpdateAccountResult.InvalidPassword) {
          return res.status(400).json({ code: 400, password: 'Incorrect password' });
        }

        if (result === UpdateAccountResult.InvalidDiscriminator) {
          return res.status(400).json({ code: 400, username: 'Username#Tag combo already taken.' });
        }

        if (result === UpdateAccountResult.UsernameFull) {
          return res.status(400).json(errors.response_400.TOO_MANY_USERS);
        }

        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      // a new or changed email has to be verified again
      if (newEmail) {
        await prisma.user.update({ where: { id: stored.id }, data: { verified: false } });
      }

      const row = await prisma.user.findUnique({ where: { id: stored.id }, select: SELF_SELECT });

      if (!row) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      const payload = selfPayload(row as unknown as SelfFields);

      await events.toUser(row.id, 'USER_UPDATE', payload);

      const full = await AccountService.getById(row.id);

      if (full) {
        const memberships = await prisma.member.findMany({
          where: { user_id: full.id },
          select: { guild_id: true, roles: true },
        });

        const user = globalUtils.miniUserObject(full as Account);

        await Promise.all(
          memberships.map((m) =>
            events.toGuild(m.guild_id, 'GUILD_MEMBER_UPDATE', {
              roles: m.roles as string[],
              user,
              guild_id: m.guild_id,
            }),
          ),
        );

        const presence = localPresenceOf(full.id);
        const status = presence && presence.status !== 'invisible' ? presence.status : 'offline';

        await events.toFriends(full.id, 'PRESENCE_UPDATE', {
          status,
          game: presence?.game ?? null,
          activities: presence?.activities ?? [],
          guild_id: null,
          user,
          roles: [],
        });
      }

      return res.status(200).json(payload);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

//Or this
router.get(
  '/settings',
  cacheForMiddleware(60 * 5, 'private', false),
  (req: Request, res: Response) => {
    try {
      const account = req.account;

      return res.status(200).json(account.settings);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.patch(
  '/settings',
  validateBody(UserSettingsUpdateRequest),
  async (req: Request, res: Response) => {
    try {
      const account = req.account;
      const body = req.body as UserSettingsUpdateRequest;

      const new_settings: AccountSettings = { ...account.settings, ...body } as AccountSettings; //masterful move

      await prisma.user.update({
        where: { id: account.id },
        data: { settings: new_settings as unknown as InputJsonValue },
      });

      await events.toUser(account.id, 'USER_SETTINGS_UPDATE', new_settings);

      if (body.status) {
        const userSessions = ctx.userSessions.get(account.id);

        if (userSessions && userSessions.length > 0) {
          for (const session of userSessions) {
            session.presence.status = body.status;
          }

          await userSessions[0].dispatchPresenceUpdate(body.status);
        }
      }

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.get(/\/settings-proto\/.*/, (_req: Request, res: Response) => {
  try {
    return res.status(200).json({
      settings: {
        versions: {
          dataVersion: 0,
        },
        favoriteGifs: {},
        favoriteStickers: {},
        stickerFrecency: {},
        favoriteEmojis: {},
        emojiFrecency: {
          emojis: {},
        },
        guildAndChannelFrecency: {},
        emojiReactionFrecency: {},
      },
    });
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json({
      code: 500,
      message: 'Internal Server Error',
    });
  }
});

router.patch(/\/settings-proto\/.*/, (_req: Request, res: Response) => {
  try {
    return res.status(403).json({
      code: 403,
      message:
        'This is a v9 endpoint, we will not implement the full set of v9. Do not make an issue about this.',
    });
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.put(
  '/notes/:userid',
  userMiddleware,
  validateBody(UserNoteUpdateRequest),
  async (req: Request, res: Response) => {
    try {
      const account = req.account;
      const user = req.user;
      const { note: new_notes } = req.body as UserNoteUpdateRequest;

      await prisma.userNote.upsert({
        where: {
          user_id_author_id: {
            user_id: user.id,
            author_id: account.id,
          },
        },
        update: {
          note: new_notes,
        },
        create: {
          user_id: user.id,
          author_id: account.id,
          note: new_notes,
        },
      });

      await events.toUser(account.id, 'USER_NOTE_UPDATE', {
        id: user.id,
        note: new_notes,
      });

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
); //too little for its own file

//Leaving guilds in late 2016

router.get(
  '/mentions',
  cacheForMiddleware(60 * 5, 'private', false),
  async (req: Request, res: Response) => {
    try {
      const account = req.account;
      const limit = parseInt(req.query.limit as string) || 25;
      const guild_id = req.query.guild_id;
      const include_roles = (req.query.roles ?? '') === 'true';
      const include_everyone_mentions = req.query.everyone !== 'false';
      const before = req.query.before;

      const recentMentions = await MessageService.getRecentMentions(
        account.id,
        before ? (before as string) : undefined,
        limit > 100 ? 100 : limit,
        include_roles,
        include_everyone_mentions,
        guild_id ? (guild_id as string) : undefined,
      );

      return res.status(200).json(recentMentions);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.get('/activities', (_req: Request, res: Response) => {
  return res.status(200).json([]);
});

router.get(
  '/applications/:applicationid/entitlements',
  applicationMiddleware,
  (req: Request, res: Response) => {
    return res.status(200).json([
      {
        id: '1523600000000000000',
        sku_id: '521842865731534868',
        application_id: req.params.applicationid,
        user_id: req.account.id || '0',
        type: 1,
        deleted: false,
      },
    ]);
  },
);

router.get('/activities/statistics/applications', (_req: Request, res: Response) => {
  return res.status(200).json([]);
});

router.get('/library', (_req, res) =>
  res.json([
    {
      application: {
        id: '333647312157016074',
        name: 'JASON CITRON SIMULATOR 2024 GOTY EDITION',
        icon: 'b542aea677d84898766fb46f3c510665',
        description: 'jasey',
        summary: 'jason boy',
        primary_sku_id: '333647312157016074',
        verify_key: '93661a9eefe452d12f51e129e8d9340e7ca53a770158c0ec7970e701534b7420',
      },
      branch_id: '333647312157016074',
      branch: { id: '333647312157016074', name: 'master' },
      sku_id: '333647312157016074',
      flags: 8,
      created_at: '2018-12-01T00:00:00.000000+00:00',
    },
  ]),
);

router.get('/feed', (_req: Request, res: Response) => {
  return res.status(200).json([]);
});

router.get('/feed/settings', (_req: Request, res: Response) => {
  return res.status(200).json([]);
});

router.get('/entitlements/gifts', (_req: Request, res: Response) => {
  return res.status(200).json([]);
});

router.post(
  '/entitlements/redeem-code',
  validateBody(RedeemCodeRequest),
  (req: Request, res: Response) => {
    const { code: codeRedeemed } = req.body as RedeemCodeRequest;

    const successfulEntitlementResponse = [
      {
        id: '1523600000000000000',
        sku_id: '521842865731534868',
        application_id: '333647312157016074',
        user_id: req.account.id,
        type: 1,
        deleted: false,
        gift_code: codeRedeemed,
        application: {
          id: '333647312157016074',
          name: 'JASON CITRON SIMULATOR 2024 GOTY EDITION',
          icon: 'b542aea677d84898766fb46f3c510665',
          description: 'jasey',
        }, //WUMP-AAAA-BBBB-CCCC
        sku: {
          id: '521842865731534868',
          name: 'JASON CITRON SIMULATOR 2024 GOTY EDITION',
          type: 1,
        },
      },
    ];

    return res.status(200).json(successfulEntitlementResponse);
  },
);

router.get('/affinities/users', (_req: Request, res: Response) => {
  return res.status(200).json({
    user_affinities: [],
    inverse_user_affinities: [],
  });
});

router.get('/affinities/guilds', (_req: Request, res: Response) => {
  return res.status(200).json({
    guild_affinities: [],
  });
});

router.post(
  '/mfa/totp/enable',
  rateLimitMiddleware('registration'),
  validateBody(TotpEnableRequest, totpFieldErrors), //Needs to use its own RL
  async (req: Request, res: Response) => {
    try {
      const { code, secret } = req.body as TotpEnableRequest;
      const account = req.account;

      const user_mfa = (await prisma.user.findUnique({
        where: { id: account.id },
        select: { mfa_enabled: true, mfa_secret: true },
      })) ?? { mfa_enabled: false, mfa_secret: null };

      if (user_mfa.mfa_enabled) {
        return res.status(400).json(errors.response_400.TWOFA_ALREADY_ENABLED);
      }

      const valid = totp.verify({
        secret,
        encoding: 'base32',
        token: code,
      });

      if (!valid) {
        return res.status(400).json(errors.response_400.INVALID_TWOFA_CODE);
      }

      await prisma.user.update({
        where: {
          id: account.id,
        },
        data: {
          mfa_enabled: true,
          mfa_secret: secret,
        },
      });

      account.token = undefined;
      account.password = undefined;
      account.disabled_until = undefined;
      account.disabled_reason = undefined;
      account.mfa_enabled = true;

      await events.toUser(account.id, 'USER_UPDATE', account);

      return res.status(200).json({
        token: req.headers.authorization,
        backup_codes: [
          {
            code: 'not-working-rn',
            consumed: false,
          },
        ],
      });
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post('/delete', validateBody(DisableDeleteRequest), async (req: Request, res: Response) => {
  try {
    const { password } = req.body as DisableDeleteRequest;
    const dbPassword = await prisma.user.findUnique({
      where: {
        token: req.headers.authorization,
      },
      select: {
        password: true,
        id: true,
      },
    });

    if (!dbPassword?.password) {
      return res.status(400).json(errors.response_400.INVALID_PASSWORD);
    }

    if (!verifyPassword(password, dbPassword.password)) {
      return res.status(400).json(errors.response_400.INVALID_PASSWORD);
    }

    const result = await AccountService.deleteAccount(dbPassword.id, {
      transferOwnedGuilds: false,
    });

    if (result === AccountDeletionResult.OwnsGuilds) {
      return res.status(400).json({
        code: 400,
        message: 'You must transfer ownership of any owned servers before deleting your account.',
      });
    }

    if (result === AccountDeletionResult.IsStaff) {
      return res.status(403).json({
        code: 403,
        message: 'Staff accounts must be removed from staff before they can be deleted.',
      });
    }

    if (result !== AccountDeletionResult.Deleted) {
      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }

    return res.status(204).send();
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.post('/disable', validateBody(DisableDeleteRequest), async (req: Request, res: Response) => {
  try {
    const { password } = req.body as DisableDeleteRequest;
    const dbPassword = await prisma.user.findUnique({
      where: {
        token: req.headers.authorization,
      },
      select: {
        password: true,
        id: true,
      },
    });

    if (!dbPassword?.password) {
      return res.status(400).json(errors.response_400.INVALID_PASSWORD);
    }

    if (!verifyPassword(password, dbPassword.password)) {
      return res.status(400).json(errors.response_400.INVALID_PASSWORD);
    }

    const disabledUntilDate = new Date(Date.now());

    disabledUntilDate.setMonth(disabledUntilDate.getMonth() + 1);

    await events.logout(dbPassword.id);

    await prisma.user.update({
      where: {
        token: req.headers.authorization,
      },
      data: {
        disabled_reason: `Self disable until ${disabledUntilDate.toISOString()} then deletion.`,
        disabled_until: disabledUntilDate.toISOString(),
      },
    });

    return res.status(204).send();
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.post(
  '/mfa/totp/disable',
  rateLimitMiddleware('registration'),
  validateBody(TotpDisableRequest, { code: errors.response_400.INVALID_TWOFA_CODE }),
  async (req: Request, res: Response) => {
    try {
      const { code } = req.body as TotpDisableRequest;
      const account = req.account;

      if (!code) {
        return res.status(400).json(errors.response_400.INVALID_TWOFA_CODE);
      }

      let user_mfa = await prisma.user.findUnique({
        where: {
          id: account.id,
        },
        select: {
          mfa_enabled: true,
          mfa_secret: true,
        },
      });

      user_mfa ??= {
        mfa_enabled: false,
        mfa_secret: null,
      };

      if (!user_mfa.mfa_enabled) {
        return res.status(400).json(errors.response_400.TWOFA_NOT_ENABLED);
      }

      const valid = totp.verify({
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        secret: user_mfa.mfa_secret!,
        encoding: 'base32',
        token: code,
      }); //I KNOW I KNOW

      if (!valid) {
        return res.status(400).json(errors.response_400.INVALID_TWOFA_CODE);
      }

      await prisma.user.update({
        where: {
          id: account.id,
        },
        data: {
          mfa_enabled: false,
          mfa_secret: null,
        },
      });

      account.token = undefined;
      account.password = undefined;
      account.disabled_until = undefined;
      account.disabled_reason = undefined;
      account.mfa_enabled = false;

      await events.toUser(account.id, 'USER_UPDATE', account);

      return res.status(200).json(account);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

export default router;
