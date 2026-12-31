import { randomBytes } from 'crypto';
import { type Request, type Response, Router } from 'express';

import { events } from '../bus/publish.ts';
import errors from '../helpers/errors.ts';
import globalUtils from '../helpers/globalutils.ts';
import Twitch from '../helpers/integrations/twitch.ts';
import { prisma } from '../prisma.ts';
import { AccountService } from './services/accountService.ts';

const router = Router({ mergeParams: true });
const integrationConfig = globalUtils.config.integration_config;

export interface PendingCallback {
  account_id: string;
  platform: string;
  expires_at: number;
}

const PENDING_CALLBACK_TTL = 10 * 60 * 1000;

//to-do move to use a service

const pendingCallbacks = new Map<string, PendingCallback>();

function prunePendingCallbacks() {
  const now = Date.now();

  for (const [state, pending] of pendingCallbacks) {
    if (pending.expires_at <= now) pendingCallbacks.delete(state);
  }
}

router.get('/:platform/authorize', async (req: Request, res: Response) => {
  const token = req.query.token as string;
  const platform = req.params.platform as string;

  if (!token) {
    res.status(401).json(errors.response_401.UNAUTHORIZED);
    return;
  }

  const checkPlatform = integrationConfig.find((x) => x.platform == platform);

  if (!checkPlatform) {
    res.status(400).json({
      code: 400,
      message: 'This platform is not currently supported by Oldcord. Try again later.',
    });
    return;
  }

  if (!checkPlatform.client_id || !checkPlatform.redirect_uri) {
    res.status(400).json({
      code: 400,
      message: 'This platform is currently incorrectly setup by this instance. Try again later.',
    });
    return;
  }

  const account = await AccountService.getByToken(token);

  if (!account || account.bot) {
    res.status(401).json(errors.response_401.UNAUTHORIZED);
    return;
  }

  prunePendingCallbacks();

  const state = randomBytes(16).toString('hex');

  pendingCallbacks.set(state, {
    account_id: account.id,
    platform: platform,
    expires_at: Date.now() + PENDING_CALLBACK_TTL,
  });

  res.redirect(
    `https://id.twitch.tv/oauth2/authorize?response_type=code&client_id=${checkPlatform.client_id}&redirect_uri=${encodeURI(checkPlatform.redirect_uri)}&scope=channel_subscriptions+channel_check_subscription+channel%3Aread%3Asubscriptions&state=${state}`,
  );
});

router.get('/:platform/callback', async (req: Request, res: Response) => {
  const code = req.query.code as string;
  const platform = req.params.platform as string;
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  const pending = pendingCallbacks.get(state);

  pendingCallbacks.delete(state);

  if (!pending || pending.expires_at <= Date.now() || pending.platform !== platform) {
    return res.status(401).json(errors.response_401.UNAUTHORIZED);
  }

  const account = await AccountService.getById(pending.account_id);

  if (!account) {
    return res.status(401).json(errors.response_401.UNAUTHORIZED);
  }

  if (platform != 'twitch') {
    return res.status(400).json({
      code: 400,
      message: 'Unsupported platform',
    });
  } //Whats the error here?

  if (!code) {
    return res.status(400).json({
      code: 400,
      message: 'Something went wrong while connecting your account. Try again later.',
    });
  }

  const twitch = new Twitch(code);
  const access_token = await twitch.getAccessToken();

  if (access_token == null) {
    return res.status(400).json({
      code: 400,
      message: 'Something went wrong while connecting your account. Try again later.',
    });
  }

  const user = await twitch.getUser(access_token);

  if (user == null) {
    return res.status(400).json({
      code: 400,
      message: 'Something went wrong while connecting your account. Try again later.',
    });
  }

  await prisma.connectedAccount.upsert({
    where: {
      user_id_platform: {
        user_id: account.id,
        platform: platform,
      },
    },
    update: {
      username: user.login,
      account_id: user.id,
    },
    create: {
      user_id: account.id,
      account_id: user.id,
      username: user.login,
      platform: platform,
      connected_at: new Date().toISOString(),
    },
  });

  await events.toUser(account.id, 'USER_CONNECTIONS_UPDATE', {});

  return res.status(200).json({
    code: 200,
    message: 'Success',
  });
});

export default router;
