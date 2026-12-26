import { events } from '../../bus/publish.ts';
import dispatcher from '../../helpers/dispatcher.ts';
import globalUtils from '../../helpers/globalutils.ts';
import { logText } from '../../helpers/logger.ts';
import { prisma } from '../../prisma.ts';
import type { Account, AccountSettings } from '../../types/account.ts';
import type { Member } from '../../types/member.ts';
import { type Relationship, RelationshipType } from '../../types/relationship.ts';
import type { User } from '../../types/user.ts';
import { GuildService } from './guildService.ts';

export const RelationshipService = {
  async getRelationshipsByUserId(userId: string): Promise<Relationship[]> {
    try {
      const relationships = await prisma.relationship.findMany({
        where: {
          OR: [{ user_id_1: userId }, { user_id_2: userId }],
        },
        include: {
          sender: true,
          receiver: true,
        },
      });

      const result: Relationship[] = [];

      for (const rel of relationships) {
        const isInitiator = rel.user_id_1 === userId;
        const otherUser = isInitiator ? rel.receiver : rel.sender;

        let type = rel.type;

        // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison
        if (isInitiator && type === RelationshipType.INCOMING_FR) {
          type = RelationshipType.OUTGOING_FR;
        }

        // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison
        if (type === RelationshipType.BLOCKED && !isInitiator) {
          continue;
        }

        result.push({
          id: otherUser.id,
          // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment
          type: type,
          user: globalUtils.miniUserObject(otherUser as User),
        });
      }

      return result;
    } catch (error) {
      logText(error, 'error');
      return [];
    }
  },

  async modifyRelationship(userId: string, targetId: string, type: number): Promise<boolean> {
    try {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison
      if (type === RelationshipType.NONE) {
        await prisma.relationship.deleteMany({
          where: {
            OR: [
              { user_id_1: userId, user_id_2: targetId },
              { user_id_1: targetId, user_id_2: userId },
            ],
          },
        });
      } else {
        await prisma.relationship.updateMany({
          where: {
            OR: [
              { user_id_1: userId, user_id_2: targetId },
              { user_id_1: targetId, user_id_2: userId },
            ],
          },
          data: { type: type },
        });
      }
      return true;
    } catch (error) {
      logText(error, 'error');
      return false;
    }
  },

  async addRelationship(initiatorId: string, targetId: string, type: number): Promise<boolean> {
    try {
      await prisma.relationship.create({
        data: {
          user_id_1: initiatorId,
          user_id_2: targetId,
          type: type,
        },
      });
      return true;
    } catch (error) {
      logText(error, 'error');
      return false;
    }
  },

  async exchangePresences(a: User, b: User) {
    const presenceOf = (about: User) => ({
      ...globalUtils.getUserPresence({ user: about } as Member),
      guild_id: null,
      roles: [],
    });

    await Promise.all([
      events.toUser(a.id, 'PRESENCE_UPDATE', presenceOf(b)),
      events.toUser(b.id, 'PRESENCE_UPDATE', presenceOf(a)),
    ]);
  },

  async handleFriendRequest(accountId: string, targetId: string) {
    const [account, target, existingRel] = await Promise.all([
      prisma.user.findUnique({
        where: { id: accountId },
        select: { id: true, username: true, discriminator: true, avatar: true, settings: true },
      }),
      prisma.user.findUnique({
        where: { id: targetId },
        select: { id: true, settings: true, username: true, discriminator: true, avatar: true },
      }),
      prisma.relationship.findFirst({
        where: {
          OR: [
            { user_id_1: accountId, user_id_2: targetId },
            { user_id_1: targetId, user_id_2: accountId },
          ],
        },
      }),
    ]);

    if (!account || !target) {
      return { status: 404, code: 404, message: 'User not found' };
    }

    // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison
    if (existingRel && existingRel.type !== RelationshipType.NONE) {
      return { status: 403, code: 403, message: 'Failed to send friend request' };
    }

    const targetSettings = target.settings as AccountSettings;
    const flags = targetSettings.friend_source_flags;

    if (flags && !flags.all) {
      let authorized = false;

      if (flags.mutual_guilds) {
        const mutual = await GuildService.getMutualGuilds(accountId, targetId);

        if (mutual.length > 0) {
          authorized = true;
        }
      }

      const friendIds = async (id: string) => {
        const rows = await prisma.relationship.findMany({
          where: {
            type: RelationshipType.FRIEND,
            OR: [{ user_id_1: id }, { user_id_2: id }],
          },
          select: { user_id_1: true, user_id_2: true },
        });

        return new Set(rows.map((r) => (r.user_id_1 === id ? r.user_id_2 : r.user_id_1)));
      };

      if (!authorized && flags.mutual_friends) {
        const [mine, theirs] = await Promise.all([friendIds(accountId), friendIds(targetId)]);

        authorized = [...mine].some((id) => theirs.has(id));
      }

      if (!authorized) {
        return { status: 403, code: 403, message: 'Failed to send friend request' };
      }
    }

    if (!(await this.addRelationship(accountId, targetId, RelationshipType.INCOMING_FR))) {
      return { status: 500, code: 500, message: 'Internal Server Error' };
    }

    const miniAccount = globalUtils.miniUserObject(account as unknown as Account);
    const miniTarget = globalUtils.miniUserObject(target as unknown as Account);

    await Promise.all([
      dispatcher.dispatchEventTo(accountId, 'RELATIONSHIP_ADD', {
        id: target.id,
        type: RelationshipType.OUTGOING_FR,
        user: miniTarget,
      }),
      dispatcher.dispatchEventTo(targetId, 'RELATIONSHIP_ADD', {
        id: account.id,
        type: RelationshipType.INCOMING_FR,
        user: miniAccount,
      }),
    ]);

    return {
      status: 200,
      code: 200,
    };
  },
};
