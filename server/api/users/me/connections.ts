import type { Request, Response } from 'express';
import { Router } from 'express';

import { events } from '../../../bus/publish.ts';
import errors from '../../../helpers/errors.ts';
import globalUtils from '../../../helpers/globalutils.ts';
import { logText } from '../../../helpers/logger.ts';
import { cacheForMiddleware, validateBody } from '../../../helpers/middlewares.ts';
import { prisma } from '../../../prisma.ts';
import { UserConnectionUpdateRequest } from '../../../types/requests/userConnectionUpdateRequest.js';

const router = Router();

router.get(
  '/',
  cacheForMiddleware(60 * 5, 'private', false),
  async (req: Request, res: Response) => {
    try {
      const account = req.account;

      if (account.bot) {
        return res.status(403).json(errors.response_403.BOTS_CANNOT_USE_THIS_ENDPOINT);
      }

      const connectedAccounts = await prisma.connectedAccount.findMany({
        where: {
          user_id: account.id,
        },
      });

      return res.status(200).json(
        connectedAccounts.map((conn) => ({
          id: conn.account_id,
          type: conn.platform,
          name: conn.username,
          revoked: conn.revoked,
          integrations: conn.integrations ?? [],
          visibility: conn.visibility ? 1 : 0,
          friendSync: conn.friendSync,
        })),
      );
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.delete('/:platform/:connectionid', async (req: Request, res: Response) => {
  try {
    const account = req.account;
    const { platform, connectionid } = req.params;

    if (account.bot) {
      return res.status(403).json(errors.response_403.BOTS_CANNOT_USE_THIS_ENDPOINT);
    }

    const config = globalUtils.config.integration_config.find((x) => x.platform === platform);

    if (!config) {
      return res.status(400).json({
        code: 400,
        message: 'This platform is not currently supported.',
      });
    }

    const deleteResult = await prisma.connectedAccount.deleteMany({
      where: {
        account_id: connectionid as string,
        platform: platform as string,
        user_id: account.id,
      },
    });

    if (deleteResult.count === 0) {
      return res.status(404).json(errors.response_404.UNKNOWN_CONNECTION);
    }

    await events.toUser(account.id, 'USER_CONNECTIONS_UPDATE', {});

    const connectedAccounts = await prisma.connectedAccount.findMany({
      where: { user_id: account.id },
      select: {
        account_id: true,
        platform: true,
        username: true,
        revoked: true,
        integrations: true,
        visibility: true,
        friendSync: true,
      },
    });

    return res.status(200).json(
      connectedAccounts.map((conn) => ({
        id: conn.account_id,
        type: conn.platform,
        name: conn.username,
        revoked: conn.revoked,
        integrations: conn.integrations ?? [],
        visibility: conn.visibility ? 1 : 0,
        friendSync: conn.friendSync,
      })),
    );
  } catch (error) {
    logText(error, 'error');
    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.patch(
  '/:platform/:connectionid',
  validateBody(UserConnectionUpdateRequest),
  async (req: Request, res: Response) => {
    try {
      const account = req.account;
      const { platform, connectionid } = req.params;
      const { visibility } = req.body as UserConnectionUpdateRequest;

      if (account.bot) {
        return res.status(403).json(errors.response_403.BOTS_CANNOT_USE_THIS_ENDPOINT);
      }

      const config = globalUtils.config.integration_config.find((x) => x.platform === platform);

      if (!config) {
        return res.status(400).json({
          code: 400,
          message: 'This platform is not currently supported.',
        });
      }

      const updateResult = await prisma.connectedAccount.updateMany({
        where: {
          account_id: connectionid as string,
          platform: platform as string,
          user_id: account.id,
        },
        data: {
          visibility: visibility === 1,
        },
      });

      if (updateResult.count === 0) {
        return res.status(404).json(errors.response_404.UNKNOWN_CONNECTION);
      }

      await events.toUser(account.id, 'USER_CONNECTIONS_UPDATE', {});

      const connectedAccounts = await prisma.connectedAccount.findMany({
        where: { user_id: account.id },
        select: {
          account_id: true,
          platform: true,
          username: true,
          revoked: true,
          integrations: true,
          visibility: true,
          friendSync: true,
        },
      });

      return res.status(200).json(
        connectedAccounts.map((conn) => ({
          id: conn.account_id,
          type: conn.platform,
          name: conn.username,
          revoked: conn.revoked,
          integrations: conn.integrations ?? [],
          visibility: conn.visibility ? 1 : 0,
          friendsync: conn.friendSync,
        })),
      );
    } catch (error) {
      logText(error, 'error');
      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

export default router;
