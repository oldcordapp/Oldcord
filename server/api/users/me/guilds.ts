import type { Request, Response } from 'express';
import { Router } from 'express';

import ctx from '../../../context.ts';
import type { InputJsonValue } from '../../../generated/prisma/client/internal/prismaNamespace.ts';
import dispatcher from '../../../helpers/dispatcher.ts';
import errors from '../../../helpers/errors.ts';
import globalUtils from '../../../helpers/globalutils.ts';
import lazyRequest from '../../../helpers/lazyRequest.ts';
import { logText } from '../../../helpers/logger.ts';
import {
  guildMiddleware,
  rateLimitMiddleware,
  validateBody,
} from '../../../helpers/middlewares.ts';
import { cacheForMiddleware } from '../../../helpers/middlewares.ts';
import { prisma } from '../../../prisma.ts';
import type { GuildSettings } from '../../../types/account.ts';
import { UserGuildSettingsUpdateRequest } from '../../../types/requests/userGuildSettingsUpdateRequest.ts';

const router = Router();

router.delete(
  '/:guildid',
  guildMiddleware,
  rateLimitMiddleware('leaveGuild'),
  async (req: Request, res: Response) => {
    try {
      try {
        const user = req.account;
        const guild = req.guild;

        if (guild.owner_id == user.id) {
          await dispatcher.dispatchEventInGuild(guild.id, 'GUILD_DELETE', {
            id: req.params.guildid,
          });

          await prisma.guild.delete({
            where: {
              id: guild.id,
            },
          });

          return res.status(204).send();
        } else {
          await prisma.member.deleteMany({
            where: {
              user_id: user.id,
              guild_id: guild.id,
            },
          }); //??

          await dispatcher.dispatchEventTo(user.id, 'GUILD_DELETE', {
            id: req.params.guildid,
          });

          await dispatcher.dispatchEventInGuild(guild.id, 'GUILD_MEMBER_REMOVE', {
            type: 'leave',
            user: globalUtils.miniUserObject(user),
            guild_id: String(req.params.guildid),
          });

          await lazyRequest.syncMemberList(req.guild.id, user.id);

          return res.status(204).send();
        }
      } catch (error) {
        logText(error, 'error');

        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json({
        code: 500,
        message: 'Internal Server Error',
      });
    }
  },
);

router.patch(
  '/:guildid/settings',
  guildMiddleware,
  rateLimitMiddleware('updateUsersGuildSettings'),
  validateBody(UserGuildSettingsUpdateRequest),
  async (req: Request, res: Response) => {
    try {
      const user = req.account;
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      const guild = req.guild ?? {
        id: '@me',
      };
      const body = req.body as UserGuildSettingsUpdateRequest;

      const userData = await prisma.user.findUnique({
        where: { id: user.id },
        select: { guild_settings: true },
      });

      const allSettings = (userData?.guild_settings ?? []) as unknown as GuildSettings[];
      let guildSettings = allSettings.find((x) => x.guild_id === guild.id);

      if (!guildSettings) {
        guildSettings = {
          guild_id: guild.id,
          muted: false,
          message_notifications: 2,
          suppress_everyone: false,
          mobile_push: false,
          channel_overrides: [],
          flags: 0,
          hide_muted_channels: false,
          notify_highlights: 0,
          suppress_roles: false,
          version: 6, //??
        };
        allSettings.push(guildSettings);
      }

      if (body.muted !== undefined) guildSettings.muted = body.muted;
      if (body.suppress_everyone !== undefined)
        guildSettings.suppress_everyone = body.suppress_everyone;
      if (body.mobile_push !== undefined) guildSettings.mobile_push = body.mobile_push;
      if (body.message_notifications !== undefined) {
        guildSettings.message_notifications = body.message_notifications;
      }

      if (body.channel_overrides) {
        if (!Array.isArray(guildSettings.channel_overrides)) {
          guildSettings.channel_overrides = [];
        }

        for (const [id, override] of Object.entries(body.channel_overrides)) {
          let channelObj = guildSettings.channel_overrides.find((x) => x.channel_id === id);

          if (!channelObj) {
            channelObj = {
              channel_id: id,
              muted: false,
              collapsed: false,
              flags: 0,
              message_notifications: 0,
            };
            guildSettings.channel_overrides.push(channelObj);
          }

          if (override.muted !== undefined) channelObj.muted = override.muted;
          if (override.message_notifications !== undefined) {
            channelObj.message_notifications = override.message_notifications;
          }
        }
      }

      await prisma.user.update({
        where: { id: user.id },
        data: { guild_settings: allSettings as unknown as InputJsonValue },
      });

      await dispatcher.dispatchEventTo(user.id, 'USER_GUILD_SETTINGS_UPDATE', guildSettings); //not dispatchign come back later

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.get(
  '/premium/subscriptions',
  cacheForMiddleware(60 * 5, 'private', false),
  async (req: Request, res: Response) => {
    if (ctx.config?.instance.flags.includes('INFINITE_BOOSTS')) {
      return res.status(200).json([]);
    }

    const account = req.account;
    const subscriptions = await prisma.guildSubscription.findMany({
      where: { user_id: account.id },
      select: {
        guild_id: true,
        user_id: true,
        subscription_id: true,
        ended: true,
      },
    });

    return res.status(200).json(
      subscriptions.map((sub) => ({
        guild_id: sub.guild_id,
        user_id: sub.user_id,
        id: sub.subscription_id,
        ended: sub.ended,
      })),
    );
  },
);

router.get('/premium/subscriptions/cooldown', (_req: Request, res: Response) => {
  return res.status(200).json({
    ends_at: null,
  });
});

export default router;
