import type { Request, Response } from 'express';
import { Router } from 'express';

import errors from '../../helpers/errors.js';
import { logText } from '../../helpers/logger.ts';
import { validateBody } from '../../helpers/middlewares.ts';
import { OAuthAuthorizeRequest } from '../../types/requests/oauthAuthorizeRequest.ts';
import { ApiError } from '../errors/apiError.ts';
import { OAuthService } from '../services/oauthService.ts';
import applications from './applications.js';
import tokens from './tokens.ts';

const router = Router({ mergeParams: true });

router.use('/applications', applications);
router.use('/tokens', tokens);
router.get('/authorize', async (req: Request, res: Response) => {
  try {
    const { client_id, scope } = req.query;
    const account = req.account;

    if (account.bot) {
      return res.status(403).json(errors.response_403.BOTS_CANNOT_USE_THIS_ENDPOINT);
    }

    if (!client_id) {
      return res.status(400).json({ code: 400, client_id: 'Required' });
    }

    if (!scope) {
      return res.status(400).json({ code: 400, scope: 'Required' });
    }

    const oauthDetails = await OAuthService.getOAuthDetails(
      client_id as string,
      scope as string,
      account.id,
      req.is_staff,
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      req.staff_details?.privilege || 0,
    );

    return res.status(200).json(oauthDetails);
  } catch (err) {
    if (err instanceof ApiError) {
      return res.status(err.msg.status).json(err.msg.message);
    }

    logText(err, 'error');
    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.post(
  '/authorize',
  validateBody(OAuthAuthorizeRequest),
  async (req: Request, res: Response) => {
    try {
      const { client_id } = req.query;
      const { guild_id, bot_guild_id } = req.body as OAuthAuthorizeRequest;
      // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
      const targetGuildId = (bot_guild_id ?? guild_id)!;
      const account = req.account;

      const result = await OAuthService.authorizeBotToGuild(
        client_id as string,
        targetGuildId,
        account.id,
      );

      if (result.status !== 200) {
        return res.status(result.status).json(result.error);
      }

      return res.json({
        location: `${req.protocol}://${req.get('host') ?? 'localhost'}/oauth2/authorized`,
      });
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        return res.status(err.msg.status).json(err.msg.message);
      }

      logText(err, 'error');
      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

export default router;
