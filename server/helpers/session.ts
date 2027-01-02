/* eslint-disable @typescript-eslint/no-unsafe-enum-comparison */
/* eslint-disable @typescript-eslint/no-unnecessary-condition */
import type { InputJsonValue } from '@prisma/client/runtime/client';
import * as erlpack from 'erlpack';
import type { WebSocket } from 'ws';
import { constants, deflateSync, type InputType } from 'zlib';

import { AccountService } from '../api/services/accountService.ts';
import {
  ChannelService,
  isNormalizedPrivateChannels,
  parsePrivateChannelIds,
} from '../api/services/channelService.ts';
import { guildInclude, GuildService } from '../api/services/guildService.ts';
import { OAuthService } from '../api/services/oauthService.ts';
import { RelationshipService } from '../api/services/relationshipService.ts';
import { clusterPresence } from '../bus/presence.ts';
import { events } from '../bus/publish.ts';
import { sessionIndex } from '../bus/sessionIndex.ts';
import ctx from '../context.ts';
import { prisma } from '../prisma.ts';
import type { Account } from '../types/account.ts';
import type { Application } from '../types/application.ts';
import { type Channel, ChannelType } from '../types/channel.ts';
import type { GatewayEvent } from '../types/gateway.ts';
import { type Guild } from '../types/guild.ts';
import type { Member } from '../types/member.ts';
import type { Activity, Game, Presence, StatusType } from '../types/presence.ts';
import type { ReadState } from '../types/readState.ts';
import { RelationshipType } from '../types/relationship.ts';
import type { Session, UserSubscriptions } from '../types/session.ts';
import type { User } from '../types/user.ts';
import type { Webhook } from '../types/webhook.ts';
import globalUtils from './globalutils.ts';
import Intents, { IntentBit } from './intents.ts';
import lazyRequest, { type MemberListItem } from './lazyRequest.ts';
import { logText } from './logger.ts';
import permissions from './permissions.ts';

let erlpackModule: typeof erlpack | null = null;

try {
  erlpackModule = await import('erlpack');
} catch {
  console.info('erlpack is not installed, desktop clients will not be able to connect.');
  erlpackModule = null;
}

//Adapted from Hummus' handling of sessions & whatnot

const BUFFER_LIMIT = 500; //max dispatch event backlog before terminating?
const SESSION_TIMEOUT = 10 * 1000; //10 seconds brooo

class session implements Session {
  public id: string;
  public socket: WebSocket;
  public user: Account;
  public ready: boolean;
  public presence: Presence;
  public type: 'gateway' | 'voice';
  public dead: boolean;
  public ratelimited: boolean;
  public unavailable_guilds: Guild[];
  public presences: Presence[];
  public read_states: ReadState[];
  public guildCache: Guild[];
  public apiVersion: number;
  public application: Application | null;
  public timeout: NodeJS.Timeout | null = null;

  public lastMessage: number;
  public seq: number;
  public eventsBuffer: GatewayEvent[];
  public token: string;
  public time: number;
  public last_idle: number;
  public channel_id: string;
  public guild_id: string;
  public subscriptions: UserSubscriptions;
  public memberListCache: Record<string, MemberListItem[]>;
  public capabilities: Date | null;

  constructor(
    id: string,
    socket: WebSocket,
    user: Account,
    token: string,
    ready: boolean,
    presence: Presence,
    type: 'gateway' | 'voice',
    guild_id = '0',
    channel_id = '0',
    apiVersion = 3,
    capabilities: Date | null, //client's date now, we arent supporting capabilities.
  ) {
    this.id = id;
    this.socket = socket;
    this.token = token;
    this.user = user;
    this.seq = 0;
    this.time = Date.now();
    this.ready = ready;
    this.presence = presence;
    this.type = type;
    this.dead = false;
    this.lastMessage = Date.now();
    this.ratelimited = false;
    this.last_idle = 0;
    this.channel_id = channel_id;
    this.guild_id = guild_id;
    this.eventsBuffer = [];
    this.unavailable_guilds = [];
    this.presences = [];
    this.read_states = [];
    this.subscriptions = {};
    this.memberListCache = {};
    this.guildCache = [];
    this.apiVersion = apiVersion;
    this.capabilities = capabilities; // Build date (specific build capabilities). We can use it to give builds/capability flag specific JSON object props.
    this.application = null;
  }
  onClose() {
    this.dead = true;
    this.timeout = setTimeout(() => void this.terminate(), SESSION_TIMEOUT);
  }

  isSameGame(g1: Activity, g2: Activity): boolean {
    return (
      g1.name === g2.name &&
      g1.type === g2.type &&
      g1.url === g2.url &&
      g1.details === g2.details &&
      g1.state === g2.state &&
      g1.application_id === g2.application_id &&
      JSON.stringify(g1.assets) === JSON.stringify(g2.assets)
    );
  }

  async updatePresence(
    status: string,
    game: Game | null = null,
    save_presence = true,
    bypass_check = false,
  ) {
    if (this.type !== 'gateway') {
      return;
    }

    try {
      const next = status.toLowerCase();

      if (!['online', 'idle', 'invisible', 'offline', 'dnd'].includes(next)) return;

      const isStatusSame = this.presence.status.toLowerCase() === next;
      const isGameSame =
        this.presence.game && game
          ? this.isSameGame(this.presence.game, game)
          : !this.presence.game && !game;

      if (isStatusSame && isGameSame && !bypass_check) {
        return;
      }

      // only persist and notify the client when the saved status actually changed.
      // The 2015 clients (More specifically August 10, 2015) answer every USER_SETTINGS_UPDATE with another op 3.
      const saved = this.user.settings.status;

      if (next !== 'offline' && save_presence && saved && saved !== next) {
        this.user.settings.status = next;

        await prisma.user.update({
          where: { id: this.user.id },
          data: { settings: this.user.settings as unknown as InputJsonValue },
        });

        await this.dispatch('USER_SETTINGS_UPDATE', this.user.settings);
      }

      this.presence.status = next as StatusType;
      this.presence.activities = game ? [game] : [];
      this.presence.game = game;

      const broadcastStatus = next === 'invisible' ? 'offline' : next;

      await this.dispatchPresenceUpdate(broadcastStatus);
    } catch (error) {
      logText(error, 'error');
    }
  }

  async dispatch(type: string, payload: unknown) {
    // check so a guild joined while READY is being built isn't missed.
    if (
      this.type === 'gateway' &&
      typeof payload === 'object' &&
      payload !== null &&
      'id' in payload
    ) {
      const guildPayload = payload as { id: string; unavailable?: boolean };

      if (type === 'GUILD_CREATE') {
        sessionIndex.addGuild(this, guildPayload.id);
      } else if (type === 'GUILD_DELETE' && !guildPayload.unavailable) {
        sessionIndex.removeGuild(this, guildPayload.id);
      }

      if (
        type === 'USER_UPDATE' &&
        this.type === 'gateway' &&
        typeof payload === 'object' &&
        payload !== null
      ) {
        const update = payload as Partial<Account> & { id?: string };

        if (update.id === this.user.id) {
          const { username, discriminator, avatar, email, flags, verified, mfa_enabled } = update;

          this.user = {
            ...this.user,
            ...(username !== undefined && { username }),
            ...(discriminator !== undefined && { discriminator }),
            ...(avatar !== undefined && { avatar }),
            ...(email !== undefined && { email }),
            ...(flags !== undefined && { flags }),
            ...(verified !== undefined && { verified }),
            ...(mfa_enabled !== undefined && { mfa_enabled }),
          };
        }
      }
    }

    if (this.type !== 'gateway' || !this.ready || this.dead) {
      return;
    }

    //Evaluate dynamic payload
    if (typeof payload === 'function') {
      payload = await payload.call(this);
    }

    payload =
      type === 'PRESENCE_UPDATE'
        ? this.flattenLegacyPresenceUpdate(
            globalUtils.personalizePresenceObject(this.socket, payload),
          )
        : this.personalizePresences(payload);

    const userBitfield = ctx.gatewayIntentMap.get(this.user.id);

    const DEFAULT_BOT_INTENTS = ctx.config?.default_bot_intents ?? {
      value: 46847,
    };

    const DEFAULT_USER_INTENTS = ctx.config?.default_user_intents ?? {
      value: 67108863,
    };

    if (ctx.config?.intents_required && userBitfield === undefined) {
      return;
    }

    const activeBitfield =
      userBitfield ?? (this.user.bot ? DEFAULT_BOT_INTENTS.value : DEFAULT_USER_INTENTS.value); //This should cover everything we care about if a user & no intents

    const handler = Intents.ComplexEvents[type];

    let requiredBit;

    if (type in Intents.ComplexEvents) {
      requiredBit = handler(payload);
    } else {
      requiredBit = Intents.EventToBit[type];
    }

    if (requiredBit) {
      if ((activeBitfield & requiredBit) === 0) {
        return;
      }
    } //gateway intents of course

    const hasContentIntent = (activeBitfield & IntentBit.MESSAGE_CONTENT) !== 0;

    if (!hasContentIntent && (type === 'MESSAGE_CREATE' || type === 'MESSAGE_UPDATE')) {
      payload = {
        ...(payload as Record<string, unknown>),
        content: '',
        embeds: [],
        attachments: [],
      };
    } //scrub message contents from update/edit if they arent subscribed

    const sequence = ++this.seq;

    if (this.eventsBuffer.length > BUFFER_LIMIT) {
      this.eventsBuffer.shift();
      this.eventsBuffer.push({
        type: type,
        payload: payload,
        seq: sequence,
      });
    } else {
      this.eventsBuffer.push({
        type: type,
        payload: payload,
        seq: sequence,
      });
    }

    if (payload) {
      this.send({
        op: 0,
        t: type,
        s: sequence,
        d: payload,
      });
    }
  }
  async dispatchPresenceUpdate(presenceOverride: string | null = null) {
    if (this.type !== 'gateway') return;

    let broadcastStatus = (presenceOverride ??
      (this.presence.status === 'invisible' ? 'offline' : this.presence.status)) as StatusType;

    if (broadcastStatus === 'invisible') {
      broadcastStatus = 'offline';
    } // poor practice i know. we should probably remove the presence override anyhow.

    await clusterPresence.announce(this.user.id);

    const memberships = await prisma.member.findMany({
      where: { user_id: this.user.id },
      select: { guild_id: true, roles: true, nick: true },
    });

    const user = globalUtils.miniUserObject(this.user);

    for (const membership of memberships) {
      await events.toGuild(membership.guild_id, 'PRESENCE_UPDATE', {
        status: broadcastStatus,
        game: this.presence.game ?? null,
        activities: this.presence.activities,
        guild_id: membership.guild_id,
        user,
        nick: membership.nick ?? null,
        roles: membership.roles,
      });

      await lazyRequest.syncMemberList(membership.guild_id, this.user.id);
    }

    await events.toFriends(this.user.id, 'PRESENCE_UPDATE', {
      status: broadcastStatus,
      game: this.presence.game ?? null,
      activities: this.presence.activities,
      guild_id: null,
      user: user,
      roles: [],
    });
  }
  async terminate() {
    if (!this.dead) return; //resumed in time, lucky bastard

    let uSessions = ctx.userSessions.get(this.user.id);

    if (uSessions) {
      uSessions = uSessions.filter((s) => s.id !== this.id);

      if (uSessions.length >= 1) {
        ctx.userSessions.set(this.user.id, uSessions);
      } else {
        ctx.userSessions.delete(this.user.id);
      }
    }

    ctx.sessions.delete(this.id);
    sessionIndex.removeSession(this);

    if (this.type === 'gateway') {
      if (!uSessions || uSessions.length === 0) {
        await this.updatePresence('offline', null);
      } else {
        const lastSession = uSessions[uSessions.length - 1];

        await this.updatePresence(lastSession.presence.status, lastSession.presence.game);
      }
    }
  }
  send(payload: unknown) {
    if (this.dead) return;
    if (this.ratelimited) return;

    let data = payload;

    if (this.socket.wantsEtf && this.type === 'gateway' && erlpackModule !== null) {
      data = erlpackModule.pack(data);
    }

    if (this.socket.wantsZlib && this.type === 'gateway') {
      //Closely resembles Discord's zlib implementation from https://gist.github.com/devsnek/4e094812a4798d8f10428d04ee02cab7
      const serialized = this.socket.wantsEtf
        ? (data as Buffer | ArrayBufferView)
        : JSON.stringify(data);

      let buffer = deflateSync(serialized as InputType, {
        chunkSize: 65535,
        flush: constants.Z_SYNC_FLUSH,
        finishFlush: constants.Z_SYNC_FLUSH,
        level: constants.Z_BEST_COMPRESSION,
      });

      if (!this.socket.zlibHeader) {
        buffer = buffer.subarray(2, buffer.length);
      } else {
        this.socket.zlibHeader = false;
      }

      this.socket.send(buffer);
    } else {
      const finalPayload = this.socket.wantsEtf ? data : JSON.stringify(data);

      this.socket.send(finalPayload as string | ArrayBufferView);
    }

    this.lastMessage = Date.now();
  }
  start() {
    ctx.sessions.set(this.id, this);

    if (this.type === 'gateway') {
      let uSessions = ctx.userSessions.get(this.user.id);

      uSessions ??= [];

      uSessions.push(this);
      ctx.userSessions.set(this.user.id, uSessions);
      sessionIndex.addSession(this);
    }
  }

  //June/July 2015 read PRESENCE_UPDATE as the user object itself with status/game_id merged in
  flattenLegacyPresenceUpdate(payload: unknown): unknown {
    const buildDate = this.socket.client_build_date;

    if (!buildDate || buildDate >= new Date(2015, 7, 10)) return payload;

    const value = payload as { user?: unknown } | null;

    if (
      typeof value !== 'object' ||
      value === null ||
      typeof value.user !== 'object' ||
      value.user === null
    ) {
      return payload;
    }

    const { user, ...rest } = value as { user: Record<string, unknown> } & Record<string, unknown>;

    return { ...rest, ...user };
  }

  personalizePresences(payload: unknown): unknown {
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return payload;

    const value = payload as { presences?: unknown; guilds?: unknown };

    if (!Array.isArray(value.presences) && !Array.isArray(value.guilds)) return payload;

    const result: Record<string, unknown> = { ...value };

    if (Array.isArray(value.presences)) {
      result.presences = value.presences.map((p) =>
        globalUtils.personalizePresenceObject(this.socket, p),
      );
    }

    if (Array.isArray(value.guilds)) {
      result.guilds = value.guilds.map((g) => this.personalizePresences(g));
    }

    return result;
  }
  readyUp(body: unknown) {
    if (this.type === 'gateway') {
      this.send({
        op: 0,
        s: ++this.seq,
        t: 'READY',
        d: this.personalizePresences(body),
      });
    }

    this.ready = true;
  }
  resume(seq: number, socket: WebSocket) {
    if (this.timeout) {
      clearTimeout(this.timeout);
      this.timeout = null;
    }

    this.socket = socket;
    this.dead = false;

    if (this.type === 'gateway') {
      const items = this.eventsBuffer.filter((s) => s.seq > seq);

      for (const k of items) {
        void this.dispatch(k.type, k.payload);
      }

      void this.dispatch('RESUMED', {
        _trace: [JSON.stringify(['oldcord-v4', { micros: 0, calls: ['oldcord-v4'] }])],
      });

      void this.updatePresence(this.presence.status, this.presence.game, false);
    }
  }
  async prepareReady() {
    if (this.type !== 'gateway') {
      return;
    }

    const readyGuilds: Guild[] = [];
    const merged_members: Member[][] = [];
    const allUsers = new Map<string, User>();

    try {
      const month = this.socket.client_build_date?.getMonth() ?? 10;
      const year = this.socket.client_build_date?.getFullYear() ?? 2017;

      const guilds_rows = await prisma.guild.findMany({
        where: {
          members: { some: { user_id: this.user.id } },
        },
        include: guildInclude,
      });

      sessionIndex.addGuilds(
        this,
        guilds_rows.map((g) => g.id),
      );

      for (const guild_row of guilds_rows) {
        const guild = GuildService._formatResponse(guild_row);

        if (this.user.bot) {
          this.guildCache.push(guild);
          continue; //for bots dont go further
        }

        if (guild.unavailable) {
          this.unavailable_guilds.push(guild);
          continue;
        }

        if (guild.webhooks && Array.isArray(guild.webhooks)) {
          guild.webhooks = guild.webhooks.map((webhook: Webhook) => {
            const sanitizedWebhook = { ...webhook };
            delete sanitizedWebhook.token;

            return sanitizedWebhook;
          });
        }

        const formattedMembers = guild_row.members.map((m) => {
          const miniUser = globalUtils.miniUserObject(m.user as User);

          allUsers.set(miniUser.id, miniUser);

          return {
            user: miniUser,
            roles: Array.isArray(m.roles) ? m.roles : [],
            nick: m.nick ?? null,
            joined_at: m.joined_at,
            deaf: m.deaf || false,
            mute: m.mute || false,
          } as Member;
        });

        merged_members.push(formattedMembers);

        if (guild.region != 'everything' && !globalUtils.canUseServer(year, guild.region)) {
          const msgid = `12792182114301050${Math.round(Math.random() * 100).toString()}`;

          guild.channels = [
            {
              type: this.socket.channel_types_are_ints ? ChannelType.TEXT : 'text',
              name: 'readme',
              topic: `This server only supports ${globalUtils.serverRegionToYear(guild.region)} builds! Please change your client and try again.`,
              last_message_id: msgid,
              id: msgid,
              parent_id: null,
              guild_id: guild.id,
              permission_overwrites: [],
              nsfw: false,
              rate_limit_per_user: 0,
            },
          ];

          guild.roles = [
            {
              id: guild.id,
              name: '@everyone',
              permissions: 104186945,
              position: 0,
              color: 0,
              hoist: false,
              mentionable: false,
            },
          ];

          guild.name = `${globalUtils.serverRegionToYear(guild.region)} ONLY! CHANGE BUILD`;
          guild.owner_id = '643945264868098049';

          guild.properties = {
            name: guild.name,
            icon: guild.icon,
            owner_id: guild.owner_id,
            banner: guild.banner ?? null,
            splash: guild.splash ?? null,
            preferred_locale: 'en-US',
            afk_channel_id: guild.afk_channel_id ?? null,
            afk_timeout: guild.afk_timeout,
            system_channel_id: guild.system_channel_id ?? null,
            verification_level: guild.verification_level,
          };

          // v9 things
          guild.guild_scheduled_events = [];
          guild.stage_instances = [];

          continue;
        }

        let guild_presences = await globalUtils.getGuildPresences(guild.id);

        if (guild_presences.length == 0) continue;

        if (guild_presences.length >= 100) {
          const myPresence = guild_presences.find((x) => x.user.id === this.user.id);
          guild_presences = myPresence ? [myPresence] : [];
        }

        for (const presence of guild_presences) {
          if (this.presences.find((x) => x.user.id === presence.user.id)) continue;

          this.presences.push({
            game: null,
            user: globalUtils.miniUserObject(presence.user as unknown as User),
            activities: [],
            status: presence.status,
          });
        }

        for (const channel of guild.channels) {
          if ((year === 2017 && month < 9) || year < 2017) {
            if (channel.type === ChannelType.CATEGORY) {
              guild.channels = guild.channels.filter((x) => x.id !== channel.id);
            }
          }

          if (year < 2019 && channel.type === ChannelType.NEWS) {
            channel.type = ChannelType.TEXT;
          }

          if (!this.socket.channel_types_are_ints) {
            channel.type = channel.type == ChannelType.VOICE ? 'voice' : 'text';
          }

          const can_see = await permissions.hasChannelPermissionTo(
            channel.id,
            guild.id,
            this.user.id,
            'READ_MESSAGES',
          );

          if (!can_see) {
            guild.channels = guild.channels.filter((x) => x.id !== channel.id);

            continue;
          }

          const ack = await prisma.acknowledgement.findUnique({
            where: {
              user_id_channel_id: {
                user_id: this.user.id,
                channel_id: channel.id,
              },
            },
          });

          const getLatestAcknowledgement: ReadState | null = ack
            ? {
                id: ack.channel_id,
                mention_count: ack.mention_count,
                last_message_id: ack.message_id,
                last_pin_timestamp: ack.last_pin_timestamp ?? '0',
              }
            : null;

          this.read_states.push(
            getLatestAcknowledgement ?? {
              id: channel.id,
              last_message_id: channel.last_message_id ?? null,
              last_pin_timestamp: '0',
              mention_count: 0,
            },
          );
        }

        guild.properties = {
          name: guild.name,
          icon: guild.icon,
          owner_id: guild.owner_id,
          banner: guild.banner ?? null,
          splash: guild.splash ?? null,
          preferred_locale: 'en-US',
          afk_channel_id: guild.afk_channel_id,
          afk_timeout: guild.afk_timeout,
          system_channel_id: guild.system_channel_id ?? null,
          verification_level: guild.verification_level,
        };

        // v9 things
        guild.guild_scheduled_events = [];
        guild.stage_instances = [];

        guild.voice_states = ctx.guild_voice_states.get(guild.id) ?? []; //just in case

        readyGuilds.push(guild);
      }

      const tutorial = {
        indicators_suppressed: true,
        indicators_confirmed: [
          'direct-messages',
          'voice-conversations',
          'organize-by-topic',
          'writing-messages',
          'instant-invite',
          'server-settings',
          'create-more-servers',
          'friends-list',
          'whos-online',
          'create-first-server',
        ],
      };

      let chans: Channel[] | string[] = [];

      if (this.user.bot) {
        const botDms = await prisma.dmChannel.findMany({
          where: {
            OR: [{ user1: this.user.id }, { user2: this.user.id }],
          },
        });

        chans = botDms.map((dm) => dm.id);
      } else {
        const result = await prisma.user.findUnique({
          where: { id: this.user.id },
          select: { private_channels: true },
        });

        const ids = parsePrivateChannelIds(result?.private_channels);

        chans = ids;

        if (result && !isNormalizedPrivateChannels(result.private_channels, ids)) {
          await prisma.user.update({
            where: { id: this.user.id },
            data: { private_channels: ids },
          });
        }
      }

      const filteredDMs: Channel[] = [];
      const users = new Set();

      for (const entry of chans) {
        let chan: Channel | null = null;

        if (typeof entry === 'string') {
          chan = await ChannelService.getChannelById(entry);
        } else {
          chan = entry;
        }

        if (!chan) {
          continue;
        }

        if (Number(chan.type) === ChannelType.DM && (chan.recipients?.length ?? 0) < 2) {
          continue;
        }

        chan = globalUtils.personalizeChannelObject(this.socket, chan);

        if (!chan) {
          continue;
        }

        // thanks spacebar

        const channelUsers = chan.recipients;

        if (channelUsers && channelUsers.length > 0)
          channelUsers.forEach((user) => users.add(user));

        filteredDMs.push(chan);

        const dmAck = await prisma.acknowledgement.findUnique({
          where: {
            user_id_channel_id: {
              user_id: this.user.id,
              channel_id: chan.id,
            },
          },
        });

        this.read_states.push(
          dmAck
            ? {
                id: dmAck.channel_id,
                mention_count: dmAck.mention_count,
                last_message_id: dmAck.message_id,
                last_pin_timestamp: dmAck.last_pin_timestamp ?? '0',
              }
            : {
                id: chan.id,
                last_message_id: chan.last_message_id ?? null,
                last_pin_timestamp: '0',
                mention_count: 0,
              },
        );
      }

      const connectedAccounts = await AccountService.getConnectedAccounts(this.user.id);
      const guildSettings = this.user.guild_settings;
      const notes = await AccountService.getNotes(this.user.id);
      const relationships = await RelationshipService.getRelationshipsByUserId(this.user.id);

      this.application = await OAuthService.getApplicationById(this.user.id);

      // friends' current presences, so friends with no mutual guild don't look offline until they change
      for (const rel of relationships) {
        if (rel.type !== RelationshipType.FRIEND) {
          continue;
        }

        if (this.presences.some((p) => p.user.id === rel.id)) {
          continue;
        }

        const presence = globalUtils.getUserPresence({ user: rel.user } as Member);

        if (presence.status !== 'offline' && presence.status !== 'invisible') {
          this.presences.push(presence);
        }
      }

      this.readyUp({
        v: this.apiVersion,
        guilds: readyGuilds,
        presences: this.presences,
        private_channels: filteredDMs,
        relationships: relationships,
        read_state:
          this.apiVersion >= 9
            ? { entries: this.read_states, partial: false, version: 1 }
            : this.read_states,
        tutorial: tutorial,
        user: {
          id: this.user.id,
          username: this.user.username,
          avatar: this.user.avatar,
          email: this.user.email ?? null,
          discriminator: this.user.discriminator,

          verified: this.user.verified ?? true,
          bot: this.user.bot || false,
          flags: this.user.flags ?? 0,
          premium: this.user.premium ?? true,

          claimed: this.user.claimed ?? true,

          mfa_enabled: this.user.mfa_enabled ?? false,
          // v9 responses
          premium_type: 2,
          nsfw_allowed: true,
        },
        user_settings: {
          ...this.user.settings,
          guild_folders: [],
        },
        session_id: this.id,
        friend_suggestion_count: 0,
        notes: notes,
        analytics_token: globalUtils.generateString(20),
        experiments: month == 3 && year == 2018 ? ['2018-4_april-fools'] : [], //for 2018 clients
        connected_accounts: connectedAccounts,
        guild_experiments: [],
        user_guild_settings:
          this.apiVersion >= 9
            ? { entries: guildSettings, partial: false, version: 1 }
            : guildSettings,
        heartbeat_interval: 45 * 1000,
        // v9 responses
        resume_gateway_url: globalUtils.generateGatewayURL(null), // we should have a better way for this
        sessions: [
          { session_id: this.id, client_info: { client: 'unknown', os: 'unknown', version: null } },
        ],
        merged_members: merged_members,
        users: Array.from(users),
        notification_settings: { flags: null },
        game_relationships: [],
        application: this.application ? { id: this.application.id, flags: 0 } : null,
        _trace: [JSON.stringify(['oldcord-v4', { micros: 0, calls: ['oldcord-v4'] }])],
      });

      for (const guild of this.unavailable_guilds) {
        await this.dispatch('GUILD_DELETE', {
          id: guild.id,
          unavailable: true,
        });
      }

      if (this.user.bot) {
        for (const guild of this.guildCache) {
          await this.dispatch('GUILD_CREATE', guild);
        }

        await this.updatePresence('online', null, false); //bots never seem to send this after coming online
      } //ok
    } catch (error) {
      logText(error, 'error');
    }
  }
}

export default session;
