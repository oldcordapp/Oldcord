import { Router } from 'express';

const router = Router();

import type { NextFunction, Request, Response } from 'express';
import { totp } from 'speakeasy';

import ctx from '../context.ts';
import errors from '../helpers/errors.js';
import globalUtils from '../helpers/globalutils.js';
import { logText } from '../helpers/logger.ts';
import { instanceMiddleware, rateLimitMiddleware, validateBody } from '../helpers/middlewares.js';
import { verify } from '../helpers/recaptcha.js';
import { prisma } from '../prisma.ts';
import { ForgotPasswordRequest } from '../types/requests/accountForgotPasswordRequest.ts';
import { LoginRequest } from '../types/requests/accountLoginRequest.ts';
import { MfaTotpLoginRequest } from '../types/requests/accountMfaTotpLoginRequest.ts';
import {
  buildPasswordResetRequest,
  type PasswordResetRequest,
} from '../types/requests/accountPasswordResetRequest.ts';
import type { AccountRegisterPayload } from '../types/requests/accountRegisterPayload.ts';
import {
  buildRegisterRequest,
  type RegisterRequest,
} from '../types/requests/accountRegisterRequest.ts';
import { SingleClickLoginRequest } from '../types/requests/accountSingleClickLoginRequest.ts';
import { VerifyEmailRequest } from '../types/requests/accountVerifyEmailRequest.ts';
import { ApiError } from './errors/apiError.ts';
import { AuthService } from './services/authService.ts';

const isInviteRequest = (req: Request) => !!req.header('referer')?.includes('/invite/');

const MAX_MFA_ATTEMPTS = 5;
const mfaAttempts = new Map<string, number>();

const isCaptchaEnabled = () => {
  return process.env.CAPTCHA_SITE_KEY &&
    process.env.CAPTCHA_SITE_KEY !== '' &&
    process.env.CAPTCHA_SECRET_KEY &&
    process.env.CAPTCHA_SECRET_KEY !== ''
    ? true
    : false;
};

function registrationLockdown(_req: Request, res: Response, next: NextFunction): void {
  const lockdown = ctx.config?.lockdown;

  if (lockdown?.enabled && lockdown.block_registrations) {
    res.status(400).json({
      email: ['Registrations are temporarily closed on this instance.'],
    });
    return;
  }

  next();
}

function validateRegister(req: Request, res: Response, next: NextFunction): void {
  const limits = ctx.config?.limits;

  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (!limits?.email || !limits.password || !limits.username) {
    logText('Failed to get configured limits for register route', 'error');
    res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    return;
  }

  validateBody(
    buildRegisterRequest({
      limits: { email: limits.email, password: limits.password, username: limits.username },
      legacy: req.client_build === 'june_12_2015',
      isInvite: isInviteRequest(req),
      captchaEnabled: isCaptchaEnabled(),
    }),
  )(req, res, next);
}

const validateVerify = (req: Request, res: Response, next: NextFunction) => {
  validateBody(VerifyEmailRequest(isCaptchaEnabled()))(req, res, next);
};

router.post(
  '/register/single-click',
  registrationLockdown,
  instanceMiddleware('NO_REGISTRATION'),
  rateLimitMiddleware('registration'),
  async (_req: Request, res: Response) => {
    try {
      const result = await AuthService.registerSingleClick();

      return res.status(200).json({
        token: result.token,
        login: result.login,
      });
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post(
  '/register',
  registrationLockdown,
  instanceMiddleware('NO_REGISTRATION'),
  rateLimitMiddleware('registration'),
  validateRegister,
  async (req: Request, res: Response) => {
    try {
      const body = req.body as RegisterRequest;

      if (req.client_build === 'june_12_2015' && !isInviteRequest(req)) {
        body.email ??= `june_12_2015_app${globalUtils.generateString(10)}@oldcordapp.com`;
        body.password ??= globalUtils.generateString(20);
      }

      if (body.email && (await globalUtils.badEmail(body.email))) {
        return res.status(400).json({
          code: 400,
          email: 'That email address is not allowed. Try another.',
        });
      }

      const goodUsername = globalUtils.checkUsername(body.username);

      if (goodUsername.code !== 200) {
        return res.status(goodUsername.code).json(goodUsername);
      }

      //Before July 2016 Discord had no support for Recaptcha.
      //We get around this by redirecting clients on 2015/2016 who wish to make an account to a working 2018 client then back to their original clients after they make their account/whatever.

      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      if (isCaptchaEnabled() && !(await verify(body.captcha_key!))) {
        return res.status(400).json({ captcha_key: 'Invalid captcha response.' });
      }

      const token = await AuthService.register(body as AccountRegisterPayload);

      if (token.status !== 200) {
        return res.status(token.status).json(token.error);
      }

      if (req.instance_invite) {
        const userId = await prisma.user.findUnique({
          where: {
            token: token.token,
          },
          select: {
            id: true,
          },
        });

        if (userId) {
          await prisma.instanceInvite.update({
            where: {
              code: req.instance_invite,
            },
            data: {
              used_by_userid: userId.id,
            },
          });
        }
      }

      return res.status(200).json({ token: token.token });
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post(
  '/login',
  rateLimitMiddleware('registration'),
  validateBody(LoginRequest),
  async (req: Request, res: Response) => {
    try {
      const body = req.body as LoginRequest;

      if (body.login) {
        body.email = body.login;
      }

      const result = await AuthService.login(body, req.headers.referer);

      return res.status(200).json(result);
    } catch (error: unknown) {
      if (error instanceof ApiError) {
        return res.status(error.status).json(error.msg.message);
      }

      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post(
  '/login/single-click',
  rateLimitMiddleware('registration'),
  validateBody(SingleClickLoginRequest),
  async (req: Request, res: Response) => {
    try {
      const { login } = req.body as SingleClickLoginRequest;
      const result = await AuthService.loginSingleClick(login);

      return res.status(200).json({
        token: result.token,
      });
    } catch (error: unknown) {
      if (error instanceof ApiError) {
        return res.status(error.msg.status).json(error.msg.message);
      }

      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

const mfaFieldErrors = {
  code: errors.response_400.INVALID_TWOFA_CODE,
  ticket: errors.response_400.INVALID_TWOFA_TICKET,
};

router.post(
  '/mfa/totp',
  rateLimitMiddleware('registration'),
  validateBody(MfaTotpLoginRequest, mfaFieldErrors),
  async (req: Request, res: Response) => {
    try {
      const { code, ticket } = req.body as MfaTotpLoginRequest;

      const ticketData = await prisma.mfaLoginTicket.findUnique({
        where: { mfa_ticket: ticket },
        include: { user: true },
      });

      if (!ticketData?.user) {
        return res.status(400).json(errors.response_400.INVALID_TWOFA_TICKET);
      }

      const user = ticketData.user;

      if (!user.mfa_enabled || !user.mfa_secret) {
        return res.status(400).json(errors.response_400.TWOFA_NOT_ENABLED);
      }

      const valid = totp.verify({
        secret: user.mfa_secret,
        encoding: 'base32',
        token: code,
      });

      if (!valid) {
        const attempts = (mfaAttempts.get(ticket) ?? 0) + 1;

        if (attempts >= MAX_MFA_ATTEMPTS) {
          mfaAttempts.delete(ticket);
          await prisma.mfaLoginTicket.deleteMany({ where: { mfa_ticket: ticket } });
        } else {
          mfaAttempts.set(ticket, attempts);
        }

        return res.status(400).json(errors.response_400.INVALID_TWOFA_CODE);
      }

      mfaAttempts.delete(ticket);

      await prisma.mfaLoginTicket.delete({
        where: { mfa_ticket: ticket },
      });

      return res.status(200).json({
        token: user.token,
      });
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post('/logout', rateLimitMiddleware('registration'), (_req: Request, res: Response) => {
  return res.status(204).send();
});

router.post(
  '/forgot',
  rateLimitMiddleware('registration'),
  validateBody(ForgotPasswordRequest),
  async (req: Request, res: Response) => {
    try {
      const { email } = req.body as ForgotPasswordRequest;

      const account = await prisma.user.findUnique({
        where: {
          email: email,
        },
      });

      // single-click accounts have no real mailbox and their login lives in email_token
      if (!account || account.email?.endsWith('@email.oldcord')) {
        return res.status(400).json({
          code: 400,
          email: 'Email does not exist.',
        });
      }

      if (account.disabled_until) {
        return res.status(403).json({
          code: 20013,
          email: 'This account is disabled',
        }); //needs to be email: here not message:
      } //figure this original one out from 2017

      let emailToken: string | null = globalUtils.generateString(60);

      if (process.env.MAIL_ENABLED?.toLowerCase() !== 'true') {
        emailToken = null;
      }

      if (emailToken != null) {
        await ctx.emailer?.sendForgotPassword(email, emailToken, account);

        await prisma.user.update({
          where: {
            id: account.id,
          },
          data: {
            email_token: emailToken,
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

const validatePasswordReset = (req: Request, res: Response, next: NextFunction) => {
  validateBody(buildPasswordResetRequest(ctx.config?.limits.password))(req, res, next);
};

router.post(
  '/reset',
  rateLimitMiddleware(
    'registration', //to-do; make it have its own ratelimit
  ),
  validatePasswordReset,
  async (req: Request, res: Response) => {
    try {
      const { token, password } = req.body as PasswordResetRequest;

      const account = await prisma.user.findFirst({
        where: {
          email_token: token,
        },
      });

      if (!account) {
        return res.status(400).json({
          code: 400,
          message: 'Invalid password reset token.',
        });
      } //to-do: figure out this error msg from 2017

      const newToken = await AuthService.changePassword(account.id, password);

      if (!newToken) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      await prisma.user.update({
        where: { id: account.id },
        data: { email_token: null },
      });

      return res.status(200).json({
        token: newToken,
      });
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post('/fingerprint', (_req: Request, res: Response) => {
  return res.status(200).json({
    fingerprint: null,
  });
});

router.post(
  '/verify',
  rateLimitMiddleware('registration'),
  validateVerify,
  async (req: Request, res: Response) => {
    try {
      const { token, captcha_key } = req.body as VerifyEmailRequest;

      const auth_token = req.headers.authorization;

      if (!auth_token) {
        return res.status(401).json(errors.response_401.UNAUTHORIZED);
      }

      const account = await prisma.user.findUnique({
        where: {
          token: auth_token,
        },
      });

      if (!account) {
        return res.status(401).json(errors.response_401.UNAUTHORIZED);
      }

      if (isCaptchaEnabled()) {
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        const verifyAnswer = await verify(captcha_key!);

        if (!verifyAnswer) {
          return res.status(400).json({
            captcha_key: 'Invalid captcha response.',
          });
        }
      }

      const tryUseEmailToken = await prisma.user.updateMany({
        where: {
          id: account.id,
          email_token: token,
        },
        data: {
          email_token: null,
          verified: true,
        },
      });

      if (tryUseEmailToken.count == 0) {
        return res.status(400).json({
          token: 'Invalid email verification token.',
        }); //Figure out this error
      }

      return res.status(200).json({
        token: req.headers.authorization,
      });
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post(
  '/verify/resend',
  rateLimitMiddleware('registration'),
  async (req: Request, res: Response) => {
    try {
      const auth_token = req.headers.authorization;

      if (!auth_token) {
        return res.status(401).json(errors.response_401.UNAUTHORIZED);
      }

      const account = await prisma.user.findUnique({
        where: {
          token: auth_token,
        },
        select: {
          id: true,
          username: true,
          discriminator: true,
          verified: true,
          email_token: true,
          email: true,
        },
      });

      if (!account) {
        return res.status(401).json(errors.response_401.UNAUTHORIZED);
      }

      if (account.verified) {
        return res.status(204).send();
      }

      if (process.env.MAIL_ENABLED?.toLowerCase() !== 'true') {
        return res.status(204).send();
      }

      let emailToken = account.email_token;
      let newEmailToken = false;

      if (!emailToken) {
        emailToken = globalUtils.generateString(60);
        newEmailToken = true;
      }

      const trySendRegEmail = await ctx.emailer?.sendRegistrationEmail(
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
        account.email!,
        emailToken,
        {
          username: account.username,
          discriminator: account.discriminator,
        },
      );

      if (!trySendRegEmail) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      if (newEmailToken) {
        const tryUpdate = await prisma.user.updateMany({
          where: {
            id: account.id,
          },
          data: {
            email_token: emailToken,
          },
        });

        if (tryUpdate.count == 0) {
          return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
        }
      }

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

export default router;
