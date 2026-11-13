import type { Request, Response } from 'express';
import { Router } from 'express';

import dispatcher from '../../helpers/dispatcher.ts';
import errors from '../../helpers/errors.ts';
import globalUtils from '../../helpers/globalutils.ts';
import { logText } from '../../helpers/logger.ts';
import {
  cacheForMiddleware,
  friendsAndMutualGuildsMiddleware,
  rateLimitMiddleware,
  userMiddleware,
  validateBody,
} from '../../helpers/middlewares.ts';
import { prisma } from '../../prisma.ts';
import type { ConnectedAccount } from '../../types/account.ts';
import { type Channel, ChannelType } from '../../types/channel.ts';
import type { MutualGuild } from '../../types/mutualGuild.ts';
import { RelationshipType } from '../../types/relationship.ts';
import { CreatePrivateChannelRequest } from '../../types/requests/createPrivateChannelRequest.ts';
import type { Session } from '../../types/session.ts';
import type { User } from '../../types/user.ts';
import { PUBLIC_USER_SELECT } from '../services/accountService.ts';
import { ChannelService } from '../services/channelService.ts';
import me from './me/index.js';

const router = Router({
  mergeParams: true,
});

router.use('/@me', me);

router.get(
  '/:userid',
  userMiddleware,
  friendsAndMutualGuildsMiddleware,
  cacheForMiddleware(60 * 5, 'private', false),
  (req: Request, res: Response) => {
    return res.status(200).json(globalUtils.miniUserObject(req.user));
  },
);

const recipientFieldErrors = {
  recipients: errors.response_400.INVALID_RECIPIENTS,
  recipient_id: errors.response_400.INVALID_RECIPIENTS,
  recipient: errors.response_400.INVALID_RECIPIENTS,
};

//new dm system / group dm system
router.post(
  '/:userid/channels',
  userMiddleware,
  rateLimitMiddleware('createPrivateChannel'),
  validateBody(CreatePrivateChannelRequest, recipientFieldErrors),
  async (req: Request, res: Response) => {
    try {
      const { recipients } = req.body as CreatePrivateChannelRequest;
      const account = req.account;

      const requested = [...new Set(recipients)].filter((id) => id !== account.id);

      const found = await prisma.user.findMany({
        where: { id: { in: requested } },
        select: { id: true },
      });

      let others = found.map((u) => u.id);

      if (others.length > 1) {
        const checks = await Promise.all(
          others.map((id) => globalUtils.areWeFriends(account.id, id)),
        );

        others = others.filter((_, i) => checks[i]);
      }

      if (others.length === 0) {
        return res.status(400).json({ code: 400, recipients: 'Invalid recipients.' });
      }

      if (others.length > 9) {
        return res
          .status(400)
          .json({ code: 400, message: 'Maximum number of members for group reached (10).' });
      }

      const type = others.length > 1 ? ChannelType.GROUPDM : ChannelType.DM;
      const memberIds = [account.id, ...others];

      let channel: Channel | null = null;

      if (type === ChannelType.DM) {
        const dm = await prisma.dmChannel.findFirst({
          where: {
            OR: [
              { user1: account.id, user2: others[0] },
              { user1: others[0], user2: account.id },
            ],
          },
        });

        if (dm) {
          const row = await prisma.channel.findUnique({
            where: { id: dm.id },
          });

          if (row) {
            const recipientUsers = await prisma.user.findMany({
              where: { id: { in: [dm.user1, dm.user2] } },
              select: PUBLIC_USER_SELECT,
            });

            channel = {
              id: row.id,
              type: ChannelType.DM,
              guild_id: null,
              last_message_id: row.last_message_id,
              recipients: recipientUsers.map((r) => globalUtils.miniUserObject(r as User)),
              is_private: true,
            } as Channel;
          }
        }
      }

      channel ??= (await globalUtils.createChannel({
        guildId: null,
        name: null,
        type,
        position: 0,
        recipientIds: memberIds,
        ownerId: account.id,
      })) as Channel;

      if (type === ChannelType.GROUPDM) {
        await globalUtils.pingPrivateChannel(channel); // CHANNEL_CREATE to every member
      } else {
        const dmChannel = channel;

        await ChannelService.openPrivateChannel(account.id, dmChannel);

        await dispatcher.dispatchEventTo(account.id, 'CHANNEL_CREATE', (session: Session) =>
          globalUtils.personalizeChannelObject(session.socket, dmChannel, account),
        );
      }

      return res.status(200).json(globalUtils.personalizeChannelObject(req, channel, account));
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.get(
  '/:userid/profile',
  userMiddleware,
  friendsAndMutualGuildsMiddleware,
  async (req: Request, res: Response) => {
    try {
      const account = req.account;
      const user = req.user;
      const ret: {
        mutual_guilds?: MutualGuild[];
        mutual_friends?: User[];
        user?: User;
        connected_accounts?: ConnectedAccount[];
        premium_since?: string;
        premium_type?: number;
        user_profile?: {
          accent_color: number;
          banner: string;
          bio: string;
          emoji: null;
          popout_animation_particle_type: null;
          profile_effect: null;
          pronouns: string;
          theme_colors: string[];
        };
      } = {};

      const guilds = await prisma.guild.findMany({
        where: {
          members: {
            some: {
              user_id: user.id,
            },
          },
        },
        include: {
          members: true,
        },
      });

      const sharedGuilds = guilds.filter(
        (guild) =>
          guild.members.length > 0 && guild.members.some((member) => member.user_id === account.id),
      );

      const mutualGuilds: MutualGuild[] = [];

      for (const sharedGuild of sharedGuilds) {
        const id = sharedGuild.id;
        const member = sharedGuild.members.find((y) => y.user_id == user.id);

        if (!member) continue;

        const nick = member.nick;

        mutualGuilds.push({
          id: id,
          nick: nick,
          roles: member.roles as string[],
        });
      }

      ret.mutual_guilds = req.query.with_mutual_guilds === 'false' ? undefined : mutualGuilds;

      const sharedFriendsRaw = await prisma.user.findMany({
        where: {
          receivedRelationships: {
            some: {
              user_id_1: user.id,
              type: RelationshipType.FRIEND,
            },
          },
          sentRelationships: {
            some: {
              user_id_2: account.id,
              type: RelationshipType.FRIEND,
            },
          },
        },
        select: PUBLIC_USER_SELECT,
      });

      ret.mutual_friends = sharedFriendsRaw.map((friend) =>
        globalUtils.miniUserObject(friend as User),
      );

      const connectedAccounts = await prisma.connectedAccount.findMany({
        where: {
          user_id: user.id,
          visibility: true,
        },
        select: {
          account_id: true,
          username: true,
          platform: true,
          connected_at: true,
          friendSync: true,
        },
      });

      connectedAccounts.map((connectedAccount) => {
        return {
          id: connectedAccount.account_id,
          type: connectedAccount.platform,
          name: connectedAccount.username,
          revoked: false,
          integrations: [],
          visibility: true,
          friendSync: connectedAccount.friendSync,
        } as ConnectedAccount;
      });

      ret.user = globalUtils.miniUserObject(user);

      if (account.id !== user.id) {
        ret.user.flags = user.public_flags;
      }

      ret.connected_accounts = connectedAccounts as unknown as ConnectedAccount[];
      ret.premium_since = new Date().toISOString();

      // v9 responses
      ret.premium_type = 2;
      ret.user_profile = {
        accent_color: 0,
        banner: '',
        bio: '',
        emoji: null,
        popout_animation_particle_type: null,
        profile_effect: null,
        pronouns: '',
        theme_colors: [],
      };

      return res.status(200).json(ret);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.get(
  '/:userid/relationships',
  userMiddleware,
  cacheForMiddleware(60 * 5, 'private', false),
  async (req: Request, res: Response) => {
    try {
      const account = req.account;

      if (account.bot) {
        return res.status(403).json(errors.response_403.BOTS_CANNOT_USE_THIS_ENDPOINT);
      }

      if (req.params.userid === '456226577798135808') {
        return res.status(200).json([]);
      }

      const user = req.user;

      if (user.bot) {
        return res.status(403).json(errors.response_403.BOTS_CANNOT_USE_THIS_ENDPOINT);
      }

      const mutualFriends = await prisma.user.findMany({
        where: {
          AND: [
            {
              OR: [
                {
                  receivedRelationships: {
                    some: { user_id_1: account.id, type: RelationshipType.FRIEND },
                  },
                },
                {
                  sentRelationships: {
                    some: { user_id_2: account.id, type: RelationshipType.FRIEND },
                  },
                },
              ],
            },
            {
              OR: [
                {
                  receivedRelationships: {
                    some: { user_id_1: user.id, type: RelationshipType.FRIEND },
                  },
                },
                {
                  sentRelationships: {
                    some: { user_id_2: user.id, type: RelationshipType.FRIEND },
                  },
                },
              ],
            },
          ],
        },
        select: PUBLIC_USER_SELECT,
      });

      return res.status(200).json(mutualFriends);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

export default router;
