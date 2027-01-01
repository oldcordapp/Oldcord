import { totp } from 'speakeasy';

import { localPresenceOf } from '../../bus/presence.ts';
import { events } from '../../bus/publish.ts';
import { clusterVoice } from '../../bus/voice.ts';
import ctx from '../../context.ts';
import type { Prisma } from '../../generated/prisma/client/client.ts';
import globalUtils from '../../helpers/globalutils.ts';
import lazyRequest from '../../helpers/lazyRequest.ts';
import { logText } from '../../helpers/logger.ts';
import { prisma } from '../../prisma.ts';
import type {
  Account,
  AccountMfaStatus,
  AccountSettings,
  ConnectedAccount,
  ConnectedAccountIntegration,
  GuildSettings,
} from '../../types/account.ts';
import type { Bot } from '../../types/bot.ts';
import type { StaffDetails } from '../../types/staff.ts';
import type { User } from '../../types/user.ts';
import { ChannelService } from './channelService.ts';
import { GuildService } from './guildService.ts';
import { UploadService } from './uploadService.ts';

export const PUBLIC_USER_SELECT = {
  id: true,
  username: true,
  discriminator: true,
  avatar: true,
  bot: true,
};

const FULL_USER_INCLUDE = {
  staff: true,
  sentRelationships: {
    include: { receiver: { select: PUBLIC_USER_SELECT } },
  },
  receivedRelationships: {
    include: { sender: { select: PUBLIC_USER_SELECT } },
  },
}; //To prevent code duplication, selects a full user with public user properties on relationships.

type UserWithStaffProperty = Prisma.UserGetPayload<{ include: { staff: true } }>;

export const DELETED_USER_ID = '456226577798135808';

export const AccountDeletionResult = {
  Deleted: 'deleted',
  NotFound: 'not_found',
  OwnsGuilds: 'owns_guilds',
  IsStaff: 'is_staff',
  Protected: 'protected',
} as const;

export type AccountDeletionResult =
  (typeof AccountDeletionResult)[keyof typeof AccountDeletionResult];

export interface AccountDeletionOptions {
  transferOwnedGuilds: boolean;
}

interface GroupRow {
  id: string;
  owner_id: string;
  recipients: unknown;
}

interface DmRow {
  id: string;
  user1: string;
  user2: string;
}

const MESSAGE_DELETE_ANNOUNCE_PER_CHANNEL = 100;
const MESSAGE_DELETE_ANNOUNCE_TOTAL = 2000;

export const AccountService = {
  /**
      Formats a raw Prisma User (with includes) into the Account type.
      @params user Prisma User Object.
    **/

  _formatFullAccount(user: UserWithStaffProperty): Account {
    return {
      id: user.id,
      username: user.username,
      discriminator: user.discriminator,
      email: user.email ?? '',
      claimed: user.claimed,
      avatar: user.avatar,
      bot: user.bot ?? false,
      premium: user.premium,
      verified: user.verified,
      mfa_enabled: user.mfa_enabled,
      disabled_until: user.disabled_until ?? undefined,
      disabled_reason: user.disabled_reason ?? undefined,
      flags: user.flags,
      public_flags: !user.flags ? undefined : globalUtils.toPublicFlags(user.flags),
      created_at: user.created_at,
      settings: user.settings as unknown as AccountSettings,
      guild_settings: user.guild_settings as unknown as GuildSettings[],
      staff: user.staff ? (user.staff as unknown as StaffDetails) : undefined,
    };
  },

  /**
   * Fetches all public connected accounts from an account.
   * @param userId The given account's ID.
   **/

  async getConnectedAccounts(userId: string): Promise<ConnectedAccount[]> {
    try {
      const accounts = await prisma.connectedAccount.findMany({
        where: { user_id: userId },
      });

      return accounts.map(
        (acc) =>
          ({
            id: acc.account_id,
            type: acc.platform,
            name: acc.username,
            revoked: acc.revoked,
            integrations: acc.integrations as unknown as ConnectedAccountIntegration[],
            visibility: acc.visibility,
            friendSync: acc.friendSync,
          }) as ConnectedAccount,
      );
    } catch (error) {
      logText(error, 'error');

      return [];
    }
  },

  /**
   * Retrieves an account's MFA status.
   * @param Id Account ID
   */

  async getMfa(id: string): Promise<AccountMfaStatus> {
    try {
      const user = await prisma.user.findUnique({
        where: { id: id },
        select: {
          mfa_enabled: true,
          mfa_secret: true,
        },
      });

      if (!user) {
        return {
          mfa_enabled: false,
          mfa_secret: null,
        };
      }

      return {
        mfa_enabled: user.mfa_enabled,
        mfa_secret: user.mfa_secret,
      };
    } catch (error) {
      logText(error, 'error');

      return {
        mfa_enabled: false,
        mfa_secret: null,
      };
    }
  },

  /**
   * Validates a TOTP code on a given account ID.
   * @param id Account ID.
   * @param code TOTP Code.
   * @param overriden_secret Whether the verifier wants to override the TOTP secret being verified on the account.
   */

  async validateTotpCode(
    id: string,
    code: string,
    overriden_secret: string | null = null,
  ): Promise<boolean> {
    try {
      const mfa_status = await this.getMfa(id);

      if (!mfa_status.mfa_secret && !overriden_secret) {
        return false;
      }

      const valid = totp.verify({
        secret: mfa_status.mfa_secret ?? overriden_secret ?? '',
        encoding: 'base32',
        token: code,
      });

      return valid;
    } catch (error) {
      logText(error, 'error');

      return false;
    }
  },

  /**
   * Gets guild settings from an account.
   * @param id Account ID.
   */

  async getGuildSettings(id: string): Promise<GuildSettings[]> {
    try {
      const user = await prisma.user.findUnique({
        where: { id: id },
        select: { guild_settings: true },
      });

      if (!user) {
        return [];
      }

      return user.guild_settings as unknown as GuildSettings[];
    } catch (error) {
      logText(error, 'error');

      return [];
    }
  },

  /**
   * Gets all notes from an account.
   * @param id Account ID.
   */

  async getNotes(id: string): Promise<Record<string, string | null>> {
    try {
      const rows = await prisma.userNote.findMany({
        where: {
          author_id: id,
        },
      });

      if (rows.length === 0) {
        return {};
      }

      return rows.reduce<Record<string, string | null>>((acc, row) => {
        acc[row.user_id] = row.note;

        return acc;
      }, {});
    } catch (error) {
      logText(error, 'error');

      return {};
    }
  },

  /**
   * Retrieves an account, user, or private bot (Bot) object by its ID.
   * @param id Account ID.
   */

  async getById(id: string): Promise<Account | User | Bot | null> {
    try {
      if (!id) return null;

      if (id.startsWith('WEBHOOK_')) {
        const [_, webhookId, overrideId] = id.split('_');
        const webhook = await prisma.webhook.findUnique({
          where: { id: webhookId },
          select: { name: true, avatar: true },
        });

        const override = overrideId
          ? await prisma.webhookOverride.findUnique({
              where: { override_id: overrideId },
            })
          : null;

        return {
          id: webhookId,
          username: override?.username ?? webhook?.name ?? 'Deleted Webhook',
          avatar: override?.avatar_url ?? webhook?.avatar ?? null,
          bot: true,
          webhook: true,
          discriminator: '0000',
        };
      }

      const user = await prisma.user.findUnique({
        where: { id },
        include: FULL_USER_INCLUDE,
      });

      if (user) return this._formatFullAccount(user);

      const bot = await prisma.bot.findUnique({ where: { id } });

      if (bot) return { ...bot, bot: true };

      return null;
    } catch (error) {
      logText(error, 'error');
      return null;
    }
  },

  /**
   * Gets an Account or Bot by its Authorization Token.
   * @param token Account Token.
   */

  async getByToken(token: string): Promise<Account | Bot | null> {
    try {
      if (!token) return null;

      const user = await prisma.user.findUnique({
        where: { token },
        include: FULL_USER_INCLUDE,
      });

      if (user) return this._formatFullAccount(user);

      const cleanToken = token.startsWith('Bot ') ? token.split('Bot ')[1] : token;
      const bot = await prisma.bot.findFirst({ where: { token: cleanToken } });

      if (bot) return { ...bot, bot: true };

      return null;
    } catch (error) {
      logText(error, 'error');
      return null;
    }
  },

  /**
   * Gets an Account by its Email Address.
   * @param email Account Email Address.
   */

  async getByEmail(email: string): Promise<Account | null> {
    try {
      if (!email) return null;

      const user = await prisma.user.findUnique({
        where: { email },
        include: FULL_USER_INCLUDE,
      });

      return user ? this._formatFullAccount(user) : null;
    } catch (error) {
      logText(error, 'error');
      return null;
    }
  },

  /**
   * Retrieves multiple users, bots, or webhooks by an array of IDs.
   * @param ids User IDs.
   */
  async getByIds(ids: string[]): Promise<(User | Bot)[]> {
    try {
      if (ids.length === 0) return [];

      const webhookIds = ids
        .filter((id) => id.startsWith('WEBHOOK_'))
        .map((id) => id.split('_')[1]);
      const standardIds = ids.filter((id) => !id.startsWith('WEBHOOK_'));

      const [users, bots, webhooks] = await Promise.all([
        prisma.user.findMany({
          where: { id: { in: standardIds } },
          select: PUBLIC_USER_SELECT,
        }),
        prisma.bot.findMany({
          where: { id: { in: standardIds } },
          select: {
            id: true,
            username: true,
            discriminator: true,
            avatar: true,
          },
        }),
        prisma.webhook.findMany({
          where: { id: { in: webhookIds } },
          select: { id: true, name: true, avatar: true },
        }),
      ]);

      const results: (User | Bot)[] = [];

      users.forEach((u) =>
        results.push({
          ...u,
          bot: false,
        }),
      );

      bots.forEach((b) =>
        results.push({
          ...b,
          bot: true,
        }),
      );

      webhooks.forEach((w) =>
        results.push({
          id: w.id,
          username: w.name,
          discriminator: '0000',
          avatar: w.avatar,
          bot: true,
          webhook: true,
        }),
      );

      return results;
    } catch (error) {
      logText(error, 'error');
      return [];
    }
  },

  /**
   * Gets an Account by its Username#Tag combo.
   * @param tag Account Username#Tag combo.
   */

  async getByTag(tag: string): Promise<Account | Bot | null> {
    try {
      if (!tag.includes('#')) return null;

      const [username, discriminator] = tag.split('#');

      const user = await prisma.user.findFirst({
        where: {
          username: username,
          discriminator: discriminator,
        },
        include: FULL_USER_INCLUDE,
      });

      if (user) {
        return this._formatFullAccount(user);
      }

      const bot = await prisma.bot.findFirst({
        where: {
          username: username,
          discriminator: discriminator,
        },
      });

      if (bot) {
        return { ...bot, bot: true };
      }

      return null;
    } catch (error) {
      logText(error, 'error');
      return null;
    }
  },

  async deleteAccount(
    userId: string,
    options: AccountDeletionOptions,
  ): Promise<AccountDeletionResult> {
    if (userId === DELETED_USER_ID) return AccountDeletionResult.Protected;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        username: true,
        discriminator: true,
        avatar: true,
        bot: true,
        premium: true,
        flags: true,
        staff: { select: { user_id: true } },
        guilds: { select: { id: true } },
        applications: { select: { id: true, bot: { select: { id: true } } } },
      },
    });

    if (!user) return AccountDeletionResult.NotFound;

    if (user.staff) return AccountDeletionResult.IsStaff;

    if (user.guilds.length > 0 && !options.transferOwnedGuilds) {
      return AccountDeletionResult.OwnsGuilds;
    }

    await events.logout(userId);

    const filePrefixes = await collectUserFiles(userId);
    const mini = globalUtils.miniUserObject(user as unknown as Account);

    for (const app of user.applications) {
      await deleteApplication(app.id, app.bot?.id ?? null);
    }

    for (const guild of user.guilds) {
      await handOverGuild(guild.id, userId);
    }

    await removeRelationships(userId);
    await removeDms(userId);
    await removeFromGroupDms(userId);
    await handleMessages(userId);
    await removeGuildMemberships(userId, mini);
    await clearVoiceStates(userId);

    await prisma.user.delete({ where: { id: userId } });

    UploadService.removeFiles(filePrefixes).catch((err: unknown) => {
      logText(err, 'error');
    });

    logText(`Deleted account ${userId} and cleaned up everything pointing at it`, 'OLDCORD');

    return AccountDeletionResult.Deleted;
  },

  async clearAvatar(userId: string): Promise<void> {
    await UploadService.removeFiles([`avatars/${userId}`]);

    await prisma.$transaction([
      prisma.user.updateMany({ where: { id: userId }, data: { avatar: null } }),
      prisma.bot.updateMany({ where: { id: userId }, data: { avatar: null } }),
    ]);

    await this.broadcastUserUpdate(userId);
  },

  async broadcastUserUpdate(userId: string): Promise<void> {
    const account = (await this.getById(userId)) as Account | null;

    if (!account) return;

    const user = globalUtils.miniUserObject(account);

    await events.toUser(userId, 'USER_UPDATE', {
      ...user,
      email: account.email,
      verified: account.verified,
      claimed: account.claimed,
      mfa_enabled: account.mfa_enabled,
      flags: account.flags,
    });

    const memberships = await prisma.member.findMany({
      where: { user_id: userId },
      select: { guild_id: true, roles: true },
    });

    await Promise.all(
      memberships.map((m) =>
        events.toGuild(m.guild_id, 'GUILD_MEMBER_UPDATE', {
          roles: m.roles as string[],
          user,
          guild_id: m.guild_id,
        }),
      ),
    );

    const presence = localPresenceOf(userId);
    const status = presence && presence.status !== 'invisible' ? presence.status : 'offline';

    await events.toFriends(userId, 'PRESENCE_UPDATE', {
      status,
      game: presence?.game ?? null,
      activities: presence?.activities ?? [],
      guild_id: null,
      user,
      roles: [],
    });
  },

  async deleteBot(botId: string): Promise<void> {
    const bot = await prisma.bot.findUnique({
      where: { id: botId },
      select: { application_id: true },
    });

    await deleteApplication(bot?.application_id ?? botId, botId);
  },

  /* This basically fixes the data left behind by accounts deleted before the cleanup existed. */
  async repairOrphans(): Promise<{ dms: number; groups: number }> {
    const [dms, groups] = await Promise.all([
      prisma.dmChannel.findMany({ select: { id: true, user1: true, user2: true } }),
      prisma.groupChannel.findMany({ select: { id: true, owner_id: true, recipients: true } }),
    ]);

    const referenced = new Set<string>();

    for (const dm of dms) {
      referenced.add(dm.user1);
      referenced.add(dm.user2);
    }

    for (const group of groups) {
      for (const id of ChannelService.parseRecipientIds(group.recipients)) referenced.add(id);

      referenced.add(group.owner_id);
    }

    const alive = await existingUserIds([...referenced]);
    const isGone = (id: string) => !alive.has(id);

    let fixedDms = 0;
    let fixedGroups = 0;

    for (const dm of dms) {
      if (isGone(dm.user1) || isGone(dm.user2)) {
        await closeDm(dm, isGone);
        fixedDms++;
      }
    }

    for (const group of groups) {
      if (await fixGroup(group, isGone)) fixedGroups++;
    }

    return { dms: fixedDms, groups: fixedGroups };
  },
};

async function collectUserFiles(userId: string): Promise<string[]> {
  const prefixes = [`avatars/${userId}`];

  // anonymized messages stay, so their attachments have to as well
  if (ctx.config?.instance.flags.includes('ANONYMIZE_MESSAGES')) return prefixes;

  const attachments = await prisma.attachment.findMany({
    where: { message: { author_id: userId } },
    select: { attachment_id: true, message: { select: { channel_id: true } } },
  });

  return [
    ...prefixes,
    ...attachments.map((a) => `attachments/${a.message.channel_id}/${a.attachment_id}`),
  ];
}

async function deleteApplication(applicationId: string, botId: string | null) {
  if (botId) {
    const botUser = await prisma.user.findUnique({ where: { id: botId }, select: { id: true } });

    if (botUser) {
      // A bot that is in servers has a user row: give it the full cleanup.
      await AccountService.deleteAccount(botId, { transferOwnedGuilds: true });
    } else {
      await events.logout(botId);
    }

    await prisma.bot.deleteMany({ where: { id: botId } });
  }

  await prisma.bot.deleteMany({ where: { application_id: applicationId } });
  await prisma.application.deleteMany({ where: { id: applicationId } });

  UploadService.removeFiles([`applications_icons/${applicationId}`]).catch((err: unknown) => {
    logText(err, 'error');
  });
}

async function handOverGuild(guildId: string, userId: string) {
  const heir = await prisma.member.findFirst({
    where: { guild_id: guildId, user_id: { not: userId }, user: { bot: { not: true } } },
    orderBy: { joined_at: 'asc' },
    select: { user_id: true },
  });

  if (!heir) {
    // Nobody but the owner (and maybe bots) is left: the server goes with them.
    await events.toGuild(guildId, 'GUILD_DELETE', { id: guildId });
    await GuildService.delete(guildId);
    return;
  }

  if (!(await GuildService.transferGuildOwnership(guildId, heir.user_id))) {
    throw new Error(`Could not transfer guild ${guildId} to ${heir.user_id}`);
  }

  const guild = await GuildService.getById(guildId);

  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  if (guild) await events.toGuild(guildId, 'GUILD_UPDATE', guild);
}

async function removeRelationships(userId: string) {
  const where = { OR: [{ user_id_1: userId }, { user_id_2: userId }] };
  const rows = await prisma.relationship.findMany({
    where,
    select: { user_id_1: true, user_id_2: true },
  });

  await prisma.relationship.deleteMany({ where });

  await Promise.all(
    rows.map((row) =>
      events.toUser(
        row.user_id_1 === userId ? row.user_id_2 : row.user_id_1,
        'RELATIONSHIP_REMOVE',
        {
          id: userId,
        },
      ),
    ),
  );
}

async function removeDms(userId: string) {
  const dms = await prisma.dmChannel.findMany({
    where: { OR: [{ user1: userId }, { user2: userId }] },
    select: { id: true, user1: true, user2: true },
  });

  for (const dm of dms) {
    await closeDm(dm, (id) => id === userId);
  }
}

//make sure there are no survivors :evil: (oh and blow them msgs up muthafaka)

async function closeDm(dm: DmRow, isGone: (id: string) => boolean) {
  const survivors = [...new Set([dm.user1, dm.user2])].filter((id) => id && !isGone(id));

  for (const survivor of survivors) {
    await ChannelService.closePrivateChannel(survivor, dm.id);
  }

  await deletePrivateChannel(dm.id);
}

async function removeFromGroupDms(userId: string) {
  // recipients are either JSON or a json string, so filter in code rather than in SQL.
  const groups = (
    await prisma.groupChannel.findMany({
      select: { id: true, owner_id: true, recipients: true },
    })
  ).filter(
    (g) => g.owner_id === userId || ChannelService.parseRecipientIds(g.recipients).includes(userId),
  );

  if (groups.length === 0) return;

  const alive = await existingUserIds(
    groups.flatMap((g) => ChannelService.parseRecipientIds(g.recipients)),
  );
  const isGone = (id: string) => id === userId || !alive.has(id);

  for (const group of groups) {
    await fixGroup(group, isGone);
  }
}

async function fixGroup(group: GroupRow, isGone: (id: string) => boolean): Promise<boolean> {
  const all = ChannelService.parseRecipientIds(group.recipients);
  const remaining = all.filter((id) => !isGone(id));
  const ownerGone = isGone(group.owner_id) || !remaining.includes(group.owner_id);

  if (remaining.length === all.length && !ownerGone) return false;

  if (remaining.length === 0) {
    await deletePrivateChannel(group.id);
    return true;
  }

  await prisma.groupChannel.update({
    where: { id: group.id },
    data: {
      recipients: remaining,
      owner_id: ownerGone ? remaining[0] : group.owner_id,
    },
  });

  const channel = await ChannelService.getChannelById(group.id);

  if (channel) {
    await events.toUsers(remaining, 'CHANNEL_UPDATE', channel, 'personalizeChannel');
  }

  return true;
}

async function deletePrivateChannel(channelId: string) {
  await prisma.$transaction([
    prisma.channel.deleteMany({ where: { id: channelId } }),
    prisma.dmChannel.deleteMany({ where: { id: channelId } }),
    prisma.groupChannel.deleteMany({ where: { id: channelId } }),
  ]);
}

async function handleMessages(userId: string) {
  if (ctx.config?.instance.flags.includes('ANONYMIZE_MESSAGES')) {
    await ensureDeletedUser();
    await prisma.message.updateMany({
      where: { author_id: userId },
      data: { author_id: DELETED_USER_ID },
    });
    return;
  }

  await announceMessageDeletions(userId);
  await prisma.message.deleteMany({ where: { author_id: userId } });
}

async function announceMessageDeletions(userId: string) {
  const recent = await prisma.message.findMany({
    where: { author_id: userId },
    orderBy: { timestamp: 'desc' },
    take: MESSAGE_DELETE_ANNOUNCE_TOTAL,
    select: { message_id: true, channel_id: true, guild_id: true },
  });

  const perChannel = new Map<string, typeof recent>();

  for (const message of recent) {
    const list = perChannel.get(message.channel_id) ?? [];

    if (list.length < MESSAGE_DELETE_ANNOUNCE_PER_CHANNEL) list.push(message);

    perChannel.set(message.channel_id, list);
  }

  for (const [channelId, messages] of perChannel) {
    const guildId = messages[0]?.guild_id ?? null;

    for (const message of messages) {
      const payload = { id: message.message_id, channel_id: channelId, guild_id: guildId };

      if (guildId) {
        await events.toChannel(guildId, channelId, 'MESSAGE_DELETE', payload);
      } else {
        await events.toPrivateChannel(channelId, 'MESSAGE_DELETE', payload);
      }
    }
  }
}

async function ensureDeletedUser() {
  await prisma.user.upsert({
    where: { id: DELETED_USER_ID },
    update: {},
    create: {
      id: DELETED_USER_ID,
      username: 'Deleted User',
      discriminator: '0000',
      created_at: new Date().toISOString(),
      claimed: false,
      verified: false,
      bot: false,
    },
  });
}

async function removeGuildMemberships(
  userId: string,
  user: ReturnType<typeof globalUtils.miniUserObject>,
) {
  const memberships = await prisma.member.findMany({
    where: { user_id: userId },
    select: { guild_id: true },
  });

  await prisma.member.deleteMany({ where: { user_id: userId } });

  for (const { guild_id } of memberships) {
    await events.toGuild(guild_id, 'GUILD_MEMBER_REMOVE', { guild_id, user });
    await lazyRequest.syncMemberList(guild_id, userId);
  }
}

async function clearVoiceStates(userId: string) {
  for (const { state } of await clusterVoice.removeUser(userId)) {
    if (state.guild_id) {
      void events.toGuild(state.guild_id, 'VOICE_STATE_UPDATE', { ...state, channel_id: null });
    }
  }
}

async function existingUserIds(ids: string[]): Promise<Set<string>> {
  const unique = [...new Set(ids)].filter(Boolean);
  const alive = new Set<string>();

  for (let i = 0; i < unique.length; i += 10000) {
    const rows = await prisma.user.findMany({
      where: { id: { in: unique.slice(i, i + 10000) } },
      select: { id: true },
    });

    for (const row of rows) alive.add(row.id);
  }

  return alive;
}
