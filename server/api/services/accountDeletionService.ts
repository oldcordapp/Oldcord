import { events } from '../../bus/publish.ts';
import ctx from '../../context.ts';
import globalUtils from '../../helpers/globalutils.ts';
import lazyRequest from '../../helpers/lazyRequest.ts';
import { logText } from '../../helpers/logger.ts';
import { parseRecipientIds } from '../../helpers/privateChannelRecipients.ts';
import { prisma } from '../../prisma.ts';
import type { Account } from '../../types/account.ts';
import { ChannelService } from './channelService.ts';
import { GuildService } from './guildService.ts';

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

export const AccountDeletionService = {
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
    clearVoiceStates(userId);

    await prisma.user.delete({ where: { id: userId } });

    logText(`Deleted account ${userId} and cleaned up everything pointing at it`, 'OLDCORD');

    return AccountDeletionResult.Deleted;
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
      for (const id of parseRecipientIds(group.recipients)) referenced.add(id);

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

async function deleteApplication(applicationId: string, botId: string | null) {
  if (botId) {
    const botUser = await prisma.user.findUnique({ where: { id: botId }, select: { id: true } });

    if (botUser) {
      // A bot that is in servers has a user row: give it the full cleanup.
      await AccountDeletionService.deleteAccount(botId, { transferOwnedGuilds: true });
    } else {
      await events.logout(botId);
    }

    await prisma.bot.deleteMany({ where: { id: botId } });
  }

  await prisma.bot.deleteMany({ where: { application_id: applicationId } });
  await prisma.application.deleteMany({ where: { id: applicationId } });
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
  ).filter((g) => g.owner_id === userId || parseRecipientIds(g.recipients).includes(userId));

  if (groups.length === 0) return;

  const alive = await existingUserIds(groups.flatMap((g) => parseRecipientIds(g.recipients)));
  const isGone = (id: string) => id === userId || !alive.has(id);

  for (const group of groups) {
    await fixGroup(group, isGone);
  }
}

async function fixGroup(group: GroupRow, isGone: (id: string) => boolean): Promise<boolean> {
  const all = parseRecipientIds(group.recipients);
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

function clearVoiceStates(userId: string) {
  for (const [contextId, states] of ctx.guild_voice_states) {
    const index = states.findIndex((state) => state.user_id === userId);

    if (index === -1) continue;

    const [state] = states.splice(index, 1);

    ctx.guild_voice_states.set(contextId, states);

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
