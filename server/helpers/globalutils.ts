import { compareSync, genSalt, hash } from 'bcrypt';
import { createHmac, randomBytes } from 'crypto';
import type { Request } from 'express';
import { existsSync, readFileSync } from 'fs';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import type { WebSocket } from 'ws';
import { z } from 'zod';

import { ChannelService } from '../api/services/channelService.ts';
import { MessageService } from '../api/services/messageService.ts';
import { UploadService } from '../api/services/uploadService.ts';
import { clusterPresence, combinePresences, localPresenceOf } from '../bus/presence.ts';
import { events } from '../bus/publish.ts';
import { prisma } from '../prisma.ts';
import type { Account } from '../types/account.ts';
import { type Channel, ChannelType } from '../types/channel.ts';
import type { Config } from '../types/config.ts';
import type { Embed } from '../types/embed.ts';
import type { Emoji } from '../types/emoji.ts';
import type { GuildRegion } from '../types/guild.ts';
import type { Member } from '../types/member.ts';
import { type Message, MessageType } from '../types/message.ts';
import type { Presence } from '../types/presence.ts';
import type { Reaction } from '../types/reaction.ts';
import { RelationshipType } from '../types/relationship.ts';
import type { User } from '../types/user.ts';
import encode from './base64url.js';
import { logText } from './logger.ts';
import { generate } from './snowflake.js';

const SuperPropsSchema = z.object({
  os: z.string().min(1),
  browser: z.string().min(1),
  device: z.string().catch(''),
  referrer: z.string().catch(''),
  referring_domain: z.string().catch(''),
  browser_user_agent: z.string().min(10),
});

const blockedAddresses = new BlockList();

for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  blockedAddresses.addSubnet(network, prefix, 'ipv4');
}

for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  blockedAddresses.addSubnet(network, prefix, 'ipv6');
}

export class BlockedUrlError extends Error {}

export function isPrivateAddress(address: string): boolean {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);

  if (mapped) return blockedAddresses.check(mapped[1], 'ipv4');

  return blockedAddresses.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

// For URLs users control (link previews, the media proxy, webhook avatars). Every redirect hop is
// checked too, since a public URL can redirect to localhost or the VPC
export async function safeFetch(
  input: string | URL,
  init: RequestInit = {},
  maxRedirects = 5,
): Promise<Response> {
  let url = new URL(input);

  for (let hop = 0; ; hop++) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new BlockedUrlError(`Refusing to fetch a ${url.protocol} URL`);
    }

    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = isIP(host)
      ? [host]
      : (await lookup(host, { all: true })).map((a) => a.address);

    if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
      throw new BlockedUrlError(`Refusing to fetch ${url.hostname}`);
    }

    const response = await fetch(url, { ...init, redirect: 'manual' });
    const location = response.headers.get('location');

    if (response.status < 300 || response.status >= 400 || !location) return response;

    await response.body?.cancel();

    if (hop >= maxRedirects) throw new BlockedUrlError('Too many redirects');

    url = new URL(location, url);
  }
}

export const UpdateAccountResult = {
  InvalidDiscriminator: 0,
  UsernameFull: 1,
  InvalidPassword: 2,
  Success: 3,
  Error: -1,
} as const;

export const CHANNEL_TYPE_BY_LABEL: Record<string, number> = {
  text: ChannelType.TEXT,
  dm: ChannelType.DM,
  voice: ChannelType.VOICE,
  group_dm: ChannelType.GROUPDM,
  category: ChannelType.CATEGORY,
  news: ChannelType.NEWS,
};

export function normalizeChannelType(type: unknown): number {
  if (typeof type === 'number') {
    return Number.isNaN(type) ? ChannelType.TEXT : type;
  }

  if (typeof type === 'string') {
    const byLabel = CHANNEL_TYPE_BY_LABEL[type.toLowerCase()];

    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (byLabel !== undefined) return byLabel;

    const n = Number.parseInt(type, 10);

    if (!Number.isNaN(n)) return n;
  }

  return ChannelType.TEXT;
}

export type UpdateAccountResult = (typeof UpdateAccountResult)[keyof typeof UpdateAccountResult];

const configPath = './config.json';

if (!existsSync(configPath)) {
  console.error(
    'No config.json file exists: Please create one using config.example.json as a template.',
  );
  process.exit(1);
}

const _config = JSON.parse(readFileSync(configPath, 'utf8')) as Config;

const saveAvatar = (accountId: string, dataUri: string): Promise<string> =>
  UploadService.saveImage('avatars', accountId, dataUri);

export function verifyPassword(plain: string | null, hashed: string | null): boolean {
  if (plain === null || hashed === null) {
    throw new Error('Wtf? How?');
  }

  return compareSync(plain, hashed);
}

const PIN_MESSAGE_TYPE_SINCE = new Date(2016, 5, 23);
const VIDEO_ATTACHMENTS_SINCE = new Date(2018, 1, 15);
const VIDEO_ATTACHMENT = /\.(mp4|webm|mov)$/i;

const globalUtils = {
  config: _config,
  badEmails: new Set(),
  nonStandardPort: _config.includePortInUrl
    ? _config.secure
      ? _config.port != 443
      : _config.port != 80
    : false,
  toPublicFlags: (flags: number): number => {
    const PUBLIC_FLAGS_MASK =
      (1 << 0) | // Staff
      (1 << 1) | // Partnered Server Owner
      (1 << 2) | // HypeSquad Events
      (1 << 3) | // Bug Hunter Level 1
      (1 << 6) | // House Bravery
      (1 << 7) | // House Brilliance
      (1 << 8) | // House Balance
      (1 << 9) | // Early Supporter
      (1 << 14); // Bug Hunter Level 2

    const cleanFlags = flags || 0;

    //isolate flags to only stuff which is public
    return cleanFlags & PUBLIC_FLAGS_MASK;
  },
  updateAccount: async (
    account: Account,
    avatar: string | null,
    username: string,
    discriminator: string,
    password: string | null,
    newPassword: string | null,
    newEmail: string | null,
  ): Promise<UpdateAccountResult> => {
    try {
      // This should handle the avatar only, username/discriminator is ignored on this path
      if (!password && !newPassword && !newEmail) {
        if (avatar?.includes('data:image/')) {
          await prisma.user.update({
            where: { id: account.id },
            data: { avatar: await saveAvatar(account.id, avatar) },
          });
        } else if (avatar !== account.avatar) {
          await prisma.user.update({
            where: { id: account.id },
            data: { avatar: null },
          });
        }

        return UpdateAccountResult.Success;
      }

      const nextEmail = newEmail ?? account.email;
      const nextUsername = username || account.username;

      let nextAvatar = avatar ?? account.avatar;
      let nextPassword = newPassword ?? account.password;
      let nextDiscriminator = account.discriminator;
      let nextToken = account.token;

      const userCount = await prisma.user.count({
        where: { username: nextUsername },
      });

      if (userCount >= 9998 && account.username !== nextUsername) {
        return UpdateAccountResult.UsernameFull;
      }

      if (discriminator) {
        const parsed = parseInt(discriminator);

        if (isNaN(parsed) || parsed < 1 || parsed > 9999 || discriminator.length !== 4) {
          return UpdateAccountResult.InvalidDiscriminator;
        }

        const taken = await prisma.user.count({
          where: {
            username: nextUsername,
            discriminator,
            NOT: { id: account.id },
          },
        });

        if (taken !== 0) {
          return UpdateAccountResult.InvalidDiscriminator;
        }

        nextDiscriminator = discriminator;
      }

      const credentialsChanged =
        nextEmail !== account.email ||
        nextPassword !== account.password ||
        nextUsername !== account.username ||
        nextDiscriminator !== account.discriminator;

      if (credentialsChanged) {
        if (nextAvatar?.includes('data:image/')) {
          nextAvatar = await saveAvatar(account.id, nextAvatar);
        }

        if (newPassword != null && newPassword !== account.password) {
          // only verify the old password if the account already has one
          if (account.password && !verifyPassword(password, account.password)) {
            return UpdateAccountResult.InvalidPassword;
          }

          const salt = await genSalt(10);
          const newHash = await hash(newPassword, salt);

          nextToken = generateToken(account.id, newHash);
          nextPassword = newHash;
        } else if (!verifyPassword(password, account.password ?? null)) {
          return UpdateAccountResult.InvalidPassword;
        }

        await prisma.user.update({
          where: { id: account.id },
          data: {
            username: nextUsername,
            discriminator: nextDiscriminator,
            email: nextEmail,
            password: nextPassword,
            avatar: nextAvatar,
            token: nextToken,
          },
        });
      } else if (nextAvatar?.includes('data:image/')) {
        await prisma.user.update({
          where: { id: account.id },
          data: { avatar: await saveAvatar(account.id, nextAvatar) },
        });
      }

      return UpdateAccountResult.Success;
    } catch (error) {
      logText(error, 'error');

      return UpdateAccountResult.Error;
    }
  },
  generateGatewayURL: (req: Request | null): string => {
    let host = req?.headers.host;

    if (host && _config.includePortInWsUrl) {
      host = host.split(':')[0];
    }

    const baseUrl = _config.gateway_url == '' ? (host ?? _config.base_url) : _config.gateway_url;
    const result = `${_config.secure ? 'wss' : 'ws'}://${baseUrl}${_config.includePortInWsUrl && (_config.secure ? _config.ws_port != 443 : _config.ws_port != 80) ? `:${_config.ws_port.toString()}` : ''}`;

    return result;
  },
  generateRTCServerURL: (): string => {
    return _config.signaling_server_url;
  },
  generateRTCInternalURL: (): string => {
    // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
    return _config.signaling_internal_url || _config.signaling_server_url;
  },
  generateString: (length: number): string => {
    let result = '';
    const characters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const charactersLength = characters.length;
    const bytes = randomBytes(length);

    for (let i = 0; i < length; i++) {
      result += characters.charAt(bytes[i] % charactersLength);
    }

    return result;
  },
  getUserPresence: (member: Member): Presence => {
    const userId = member.user.id;
    const combined = combinePresences([
      localPresenceOf(userId),
      ...clusterPresence.remoteFor(userId),
    ]);

    if (combined) {
      return { ...combined, user: globalUtils.miniUserObject(member.user) };
    }

    return {
      status: 'offline',
      game: null,
      activities: [],
      user: globalUtils.miniUserObject(member.user),
    };
  },
  getGuildPresences: async (guild_id: string): Promise<Presence[]> => {
    const guildMembers = await prisma.member.findMany({
      where: {
        guild_id: guild_id,
      },
      include: {
        user: true,
      },
    }); //??

    return guildMembers.map((guildMember) => {
      return {
        ...globalUtils.getUserPresence(guildMember as Member),
        nick: guildMember.nick ?? null,
        roles: guildMember.roles as unknown as string[],
      };
    });
  },
  generateMemorableInviteCode: (): string => {
    const words = [
      'biggs',
      'rosalina',
      'overlord',
      'karthus',
      'terrorblade',
      'archon',
      'phantom',
      'charmander',
      'azmodan',
      'anivia',
      'sephiroth',
      'cloud',
      'illidan',
      'jaina',
      'arthas',
      'sylvanas',
      'thrall',
      'invoker',
      'pudge',
      'crystal',
      'jinx',
      'lux',
      'zed',
      'yasuo',
      'ahri',
      'teemo',
      'moogle',
      'chocobo',
      'tidehunter',
      'meepo',
    ];

    const selected = new Set<string>();

    while (selected.size < 3) {
      selected.add(words[Math.floor(Math.random() * words.length)]);
    }

    return selected.entries().toArray().join('-');
  },
  addClientCapabilities: (client_build: string, obj: Request | WebSocket): boolean => {
    if (!client_build || client_build === 'undefined') {
      client_build = 'october_5_2017';
    }

    const parts = client_build ? client_build.split('_') : null;

    if (!parts || parts.length < 3) {
      obj.client_build = '';
      obj.client_build_date = new Date();
      obj.channel_types_are_ints = false;
      return false;
    }

    const month = parts[0];
    const day = parts[1];
    const year = parts[2];
    const date = new Date(`${month} ${day} ${year}`);
    const plural_recipients =
      (date.getFullYear() == 2016 && date.getMonth() >= 6) || date.getFullYear() >= 2017;

    obj.client_build = client_build;
    obj.client_build_date = date;
    obj.plural_recipients = plural_recipients;
    obj.channel_types_are_ints = plural_recipients;

    return true;
  },
  flagToReason: (flag: string): string => {
    const kvp = {
      NO_REGISTRATION: 'Account registration is currently disabled on this instance.',
      NO_GUILD_CREATION: 'Creating guilds is currenly not allowed on this instance.',
      NO_INVITE_USE: 'You are not allowed to accept this invite.',
      NO_INVITE_CREATION: 'Creating invites is not allowed on this instance.',
    } as Record<string, string>;

    return kvp[flag] ?? 'This is not a valid flag. Try another.';
  },
  getRegions: (): GuildRegion[] => {
    return [
      {
        id: '2016',
        name: '2015-2016',
        optimal: false,
        deprecated: false,
        custom: true,
      },
      {
        id: '2017',
        name: '2015-2017',
        optimal: false,
        deprecated: false,
        custom: true,
      },
      {
        id: '2018',
        name: '2015-2018',
        optimal: false,
        deprecated: false,
        custom: true,
      },
      {
        id: 'everything',
        name: 'Everything',
        optimal: false,
        deprecated: false,
        custom: true,
      },
    ];
  },
  serverRegionToYear: (region: string): string => {
    const regions = globalUtils.getRegions();
    const region_obj = regions.find((x) => x.id.toLowerCase() == region.toLowerCase());

    return region_obj?.name ?? 'everything';
  },
  canUseServer: (year: number, region: string): boolean => {
    const serverRegion = globalUtils.serverRegionToYear(region);

    if (serverRegion.toLowerCase() === 'everything') {
      return true;
    }

    const [firstYear, lastYear] = serverRegion.split('-').map((year) => parseInt(year));

    if (year >= firstYear && year <= lastYear) {
      return true;
    }

    return false;
  },
  generateToken: (user_id: string, password_hash: string): string => {
    //sorry ziad but im stealing this from hummus source, love you
    //oh also this: https://user-images.githubusercontent.com/34555296/120932740-4ca47480-c6f7-11eb-9270-6fb3fbbd856c.png

    const key = `${_config.token_secret}--${password_hash}`;
    const timeStampBuffer = Buffer.allocUnsafe(4);

    timeStampBuffer.writeUInt32BE(Math.floor(Date.now() / 1000) - 1293840);

    const encodedTimeStamp = encode(timeStampBuffer.toString('utf-8'));
    const encodedUserId = encode(user_id);
    const partOne = `${encodedUserId}.${encodedTimeStamp}`;
    const encryptedAuth = createHmac('sha3-224', key).update(partOne).digest();
    const encodedEncryptedAuth = encode(encryptedAuth.toString('utf-8'));
    const partTwo = `${partOne}.${encodedEncryptedAuth}`;

    return partTwo;
  },
  generateAckToken: (user_id: string, message_id: string): string => {
    const key = _config.ack_secret + `--${user_id}`;
    const timeStampBuffer = Buffer.allocUnsafe(4);
    timeStampBuffer.writeUInt32BE(Math.floor(Date.now() / 1000) - 1293840);
    const encodedTimeStamp = encode(timeStampBuffer.toString());
    const encodedIds = encode(message_id);
    const partOne = `${encodedIds}.${encodedTimeStamp}`;
    const encryptedAuth = createHmac('sha3-224', key).update(partOne).digest();
    const encodedEncryptedAuth = encode(encryptedAuth.toString());
    const partTwo = `${partOne}.${encodedEncryptedAuth}`;

    return partTwo;
  },
  replaceAll: (str: string, find: string | RegExp, replace: string): string => {
    if (typeof find === 'string') {
      find = find.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&'); // Escape special characters
      find = new RegExp(find, 'g');
    } else if (!(find instanceof RegExp)) {
      throw new TypeError('find must be a string or a RegExp');
    }

    return str.replace(find, replace);
  },
  createChannel: (params: {
    guildId?: string | null;
    name?: string | null;
    type: number;
    position?: number;
    recipientIds?: string[];
    ownerId?: string | null;
    parentId?: string | null;
  }) => {
    const { guildId, name, type, position = 0, recipientIds = [], ownerId, parentId } = params;
    const channel_id = generate();

    return prisma.$transaction(async (tx) => {
      const dbChannel = await tx.channel.create({
        data: {
          id: channel_id,
          type,
          name: type === 1 || type === 3 ? null : name,
          guild_id: type === 1 || type === 3 ? null : guildId,
          parent_id: type === 1 || type === 3 ? null : parentId,
          position: type === 1 || type === 3 ? 0 : position,
          last_message_id: '0',
          recipients:
            recipientIds.length > 0
              ? {
                  connect: recipientIds.map((id) => ({ id })),
                }
              : undefined,
          bitrate: type === 2 ? 64000 : undefined,
          user_limit: type === 2 ? 0 : undefined,
        },
        include: {
          recipients: true,
        },
      });

      if (type === 1) {
        await tx.dmChannel.create({
          data: { id: channel_id, user1: recipientIds[0], user2: recipientIds[1] },
        });
      } else if (type === 3) {
        await tx.groupChannel.create({
          data: {
            id: channel_id,
            // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
            owner_id: ownerId!, //Group channels should never not have an owner
            name: name ?? '',
            recipients: recipientIds,
          },
        });
      }

      const baseResponse: Channel = {
        id: dbChannel.id,
        // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment
        type: dbChannel.type,
        last_message_id: dbChannel.last_message_id,
        guild_id: null,
      };

      if (type === 1 || type === 3) {
        baseResponse.guild_id = null;
        baseResponse.recipients = dbChannel.recipients.map((recipient) => {
          return globalUtils.miniUserObject(recipient as User);
        });

        if (type === 3) {
          baseResponse.name = dbChannel.name ?? '';
          baseResponse.icon = null;
          baseResponse.owner_id = ownerId;
        }

        return baseResponse;
      }

      return {
        ...baseResponse,
        name: dbChannel.name,
        position: dbChannel.position,
        permission_overwrites: [],

        ...([ChannelType.TEXT, ChannelType.VOICE, ChannelType.CATEGORY, ChannelType.NEWS].includes(
          // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment
          type,
        ) && { guild_id: guildId }),
        // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment
        ...([ChannelType.TEXT, ChannelType.VOICE, ChannelType.NEWS].includes(type) && {
          parent_id: parentId,
        }),
        ...(type === 0 && {
          topic: null,
          rate_limit_per_user: 0,
          nsfw: false,
        }),
        ...(type === 2 && {
          bitrate: 64000,
          user_limit: 0,
        }),
      };
    });
  },
  checkUsername: (
    username: string,
  ): {
    code: number;
    username: string;
  } => {
    const allowed = /^[A-Za-z0-9А-Яа-яЁё\s.]+$/;

    if (!username) {
      return {
        code: 400,
        username: 'This field is required.',
      };
    }

    if (username.length > 32) {
      return {
        code: 400,
        username: 'Maximum character length for usernames reached (32).',
      };
    }

    if (username.length < 2) {
      return {
        code: 400,
        username: 'Minimum character length for usernames not reached (2).',
      };
    }

    if (username.startsWith(' ')) {
      return {
        code: 400,
        username: 'Username cannot start with a space.',
      };
    }

    if (username.endsWith(' ')) {
      return {
        code: 400,
        username: 'Username cannot end with a space.',
      };
    }

    if (!allowed.test(username)) {
      return {
        code: 400,
        username: 'That username is not allowed. Please try another.',
      };
    }

    return {
      code: 200,
      username: '',
    };
  },
  badEmail: async (email: string): Promise<boolean> => {
    try {
      if (globalUtils.badEmails.size === 0) {
        const response = await fetch(
          'https://raw.githubusercontent.com/oldcordapp/disposable-email-domain-list/refs/heads/main/domains.txt',
        );

        if (!response.ok) {
          globalUtils.badEmails = new Set(['example.com']);

          return false;
        }

        const data = await response.text();
        const domains = new Set(data.split('\n').map((domain) => domain.trim()));

        globalUtils.badEmails = domains;
      }

      const domain = email.split('@')[1];

      return globalUtils.badEmails.has(domain);
    } catch (error) {
      logText(error, 'error');

      return true;
    }
  },
  validSuperPropertiesObject: (
    superprops: string,
    _url: string,
    baseUrl: string,
    userAgent: string,
  ): boolean => {
    try {
      if (baseUrl === '/api/auth') {
        return true;
      } //This one usually gives an X Super props which returns nothing useful or usually hinders everything - so may aswell skip it {"os":"Linux","browser":"Firefox","device":"","referrer":"","referring_domain":""}

      if (
        !superprops ||
        !userAgent ||
        typeof superprops !== 'string' ||
        typeof userAgent !== 'string' ||
        superprops === '{}' ||
        superprops.length < 30 ||
        userAgent.length < 10 ||
        superprops.length > 4500
      ) {
        return false;
      }

      const decodedString = Buffer.from(superprops, 'base64').toString('utf-8');

      if (!decodedString || decodedString.length < 5) {
        return false;
      }

      const parsedJson = JSON.parse(decodedString);
      const result = SuperPropsSchema.safeParse(parsedJson);

      if (!result.success) {
        return false;
      }

      const validatedData = result.data;

      if (validatedData.browser_user_agent !== userAgent) {
        return false;
      }

      if (!userAgent.toLowerCase().includes(validatedData.os.toLowerCase())) {
        // noia note: this should prevent fake user agents using linux, etc as a substring when they really are supposed to be windows devices, or whatever.
        return !config.instance.flags.includes('HARDENED_SUPERPROPS_CHECKS'); //to-do: tweak this
      }

      return true;
    } catch (error) {
      logText(error, 'error');

      return false;
    }
  },
  areWeFriends: async (user1_id: string, user2_id: string): Promise<boolean> => {
    const relationship = await prisma.relationship.findFirst({
      where: {
        OR: [
          { user_id_1: user1_id, user_id_2: user2_id },
          { user_id_1: user2_id, user_id_2: user1_id },
        ],
        type: RelationshipType.FRIEND,
      },
    });

    return !!relationship;
  },
  parseMentions: (
    text: string,
  ): {
    mentions: string[];
    mention_roles: string[];
    mention_everyone: boolean;
    mention_here: boolean;
  } => {
    const result = {
      mentions: [],
      mention_roles: [],
      mention_everyone: false,
      mention_here: false,
    };

    if (typeof text !== 'string' || !text) return result;

    let i = 0;
    while (i < text.length) {
      switch (text[i++]) {
        case '\\':
          //Escape: Skip next char
          i++;
          break;

        case '@':
          if (text.startsWith('everyone', i)) {
            //Mention @everyone
            result.mention_everyone = true;
            i += 'everyone'.length;
            break;
          }
          if (text.startsWith('here', i)) {
            //Mention @here
            result.mention_everyone = true;
            result.mention_here = true; //keep this for internal tracking i guess? but @here, and @everyone are bundled under the same logic internally
            i += 'here'.length;
            break;
          }
          break;

        case '<': {
          if (text[i++] != '@') break; //Ignore non-user mentions

          //Check type (optional)
          let targetArray: string[] = result.mentions;
          switch (text[i]) {
            case '!': //Nickname
              i++;
              break;

            case '&': //Role
              targetArray = result.mention_roles;
              i++;
              break;
          }

          //Read snowflake
          let snowflake = '';
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
          while (true) {
            if (i >= text.length) {
              //Snowflake not complete
              snowflake = '';
              break;
            }

            const c = text[i];
            if (c == '>') {
              //Completed valid snowflake
              break;
            }

            if (c >= '0' && c <= '9') {
              snowflake += c;
              i++;
            } else {
              //Invalid snowflake
              snowflake = '';
              break;
            }
          }

          if (snowflake && snowflake.length > 0) targetArray.push(snowflake);

          break;
        }

        case '`': {
          let startTicks = 1;
          const startIndex = i;
          if (text[i++] == '`') {
            startTicks++;
            if (text[i++] == '`') {
              startTicks++;
            }
          }

          let success = false;
          while (i < text.length) {
            if (text[i++] == '`') {
              let endTicks = 1;
              while (endTicks < startTicks) {
                if (text[i++] != '`') break;
                endTicks++;
              }

              if (endTicks >= startTicks && text[i] != '`') {
                success = true;
                break;
              }
            }
          }
          if (!success) i = startIndex;
          break;
        }
      }
    }

    return result;
  },
  pingPrivateChannel: async (channel: Channel) => {
    if (!channel.recipients) return;

    await Promise.all(
      channel.recipients.map((recipient) =>
        globalUtils.pingPrivateChannelUser(channel.id, recipient.id),
      ),
    );
  },
  pingPrivateChannelUser: async (private_channel_id: string, recipient_id: string) => {
    const user = await prisma.user.findUnique({
      where: { id: recipient_id },
      select: { id: true },
    });

    if (!user) {
      return;
    }

    // only users who don't have the channel open yet get a CHANNEL_CREATE
    const sendCreate = !(await ChannelService.isPrivateChannelOpen(
      recipient_id,
      private_channel_id,
    ));

    if (sendCreate) {
      const private_channel = await prisma.channel.findUnique({
        where: { id: private_channel_id },
      });

      if (private_channel) {
        let recipientUsers: User[] = [];

        // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison
        if (private_channel.type === ChannelType.DM) {
          const dmInfo = await prisma.dmChannel.findUnique({
            where: { id: private_channel_id },
          });
          if (dmInfo) {
            const recipientIds = [dmInfo.user1, dmInfo.user2].filter(Boolean);

            recipientUsers = (await prisma.user.findMany({
              where: { id: { in: recipientIds } },
            })) as User[];
          }
          // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison
        } else if (private_channel.type === ChannelType.GROUPDM) {
          const groupInfo = await prisma.groupChannel.findUnique({
            where: { id: private_channel_id },
          });
          if (groupInfo) {
            let recipientIds: string[] = [];
            if (Array.isArray(groupInfo.recipients)) {
              recipientIds = groupInfo.recipients as string[];
            } else if (typeof groupInfo.recipients === 'string') {
              recipientIds = JSON.parse(groupInfo.recipients) as string[];
            }

            recipientUsers = (await prisma.user.findMany({
              where: { id: { in: recipientIds } },
            })) as User[];
          }
        }

        let groupOwnerId: string | undefined = undefined;
        // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison
        if (private_channel.type === ChannelType.GROUPDM) {
          const groupChannelEntry = await prisma.groupChannel.findUnique({
            where: { id: private_channel.id },
          });

          groupOwnerId = groupChannelEntry?.owner_id;
        }

        const formattedChannel: Channel = {
          id: private_channel.id,
          guild_id: null,
          last_message_id: private_channel.last_message_id,
          // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment
          type: private_channel.type,
          name: private_channel.name ?? undefined,
          owner_id: groupOwnerId,
          recipients: recipientUsers.map((u) => ({
            id: u.id,
            username: u.username,
            discriminator: u.discriminator,
            avatar: u.avatar ?? null,
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
            bot: u.bot ?? false,
            premium: u.premium,
            flags: u.flags,
          })),
        };

        await ChannelService.openPrivateChannel(recipient_id, formattedChannel);

        await events.toUser(recipient_id, 'CHANNEL_CREATE', formattedChannel, 'personalizeChannel');
      }
    }
  },
  channelTypeToString: (type: number): string => {
    switch (type) {
      case 0:
        return 'text';
      case 1:
        return 'dm';
      case 2:
        return 'voice';
      case 3:
        return 'group_dm';
      case 4:
        return 'category';
      default:
        return 'text';
    }
  },
  personalizeMessageObject: (
    msg: Message,
    guild_name: string | undefined,
    client_build_date: Date,
  ): Message => {
    const boostLvlConversion = {
      9: 1,
      10: 2,
      11: 3,
    } as Record<number, number>;

    if (msg.id === '643945264868098049') {
      msg.content = msg.content.replace('[YEAR]', client_build_date.getFullYear().toString());
      msg.author.bot = true;
    }

    if (
      client_build_date.getFullYear() < 2019 &&
      msg.type >= MessageType.GUILD_SUBSCRIPTION &&
      guild_name
    ) {
      let levelReachedText = '';

      if (boostLvlConversion[msg.type]) {
        levelReachedText = `${guild_name} has reached Level ${boostLvlConversion[msg.type].toString()}!`;
      }

      msg.content = `${msg.author.username} just boosted the server! ${levelReachedText}`;
      msg.type = MessageType.DEFAULT;
      msg.author = {
        username: 'Oldcord',
        discriminator: '0000',
        bot: true,
        id: '643945264868098049',
        avatar: null,
      };
    }

    if (client_build_date < PIN_MESSAGE_TYPE_SINCE && msg.type === MessageType.PIN) {
      msg.content = `${msg.author.username} pinned a message to this channel.`;
      msg.type = MessageType.DEFAULT;
      msg.author = {
        username: 'Oldcord',
        discriminator: '0000',
        bot: true,
        id: '643945264868098049',
        avatar: null,
      };
    }

    if (
      client_build_date <= new Date(2017, 0, 23) &&
      msg.type === MessageType.GUILD_MEMBER_JOIN &&
      guild_name
    ) {
      msg.content = `${msg.author.username} has joined the server!`;
      msg.type = MessageType.DEFAULT;
      msg.author = {
        username: 'Oldcord',
        discriminator: '0000',
        bot: true,
        id: '643945264868098049',
        avatar: null,
      };
    }

    if (client_build_date < VIDEO_ATTACHMENTS_SINCE && Array.isArray(msg.attachments)) {
      const embeds: Embed[] = Array.isArray(msg.embeds) ? msg.embeds : [];
      const videoEmbeds: Embed[] = msg.attachments
        .filter(
          (a) =>
            VIDEO_ATTACHMENT.test(a.filename) &&
            a.width > 0 &&
            a.height > 0 &&
            !embeds.some((e) => e.video?.url === a.url),
        )
        .map((a) => ({
          type: 'video',
          url: a.url,
          thumbnail: {
            url: `${a.url}?format=jpeg`,
            proxy_url: `${a.proxy_url}?format=jpeg`,
            width: a.width,
            height: a.height,
          },
          video: {
            url: a.url,
            proxy_url: a.proxy_url,
            width: a.width,
            height: a.height,
          },
        }));

      if (videoEmbeds.length > 0) {
        msg.embeds = [...embeds, ...videoEmbeds];
      }
    }

    return msg;
  },
  //probs move this to use request or socket
  personalizePresenceObject: (req: Request | WebSocket, presence: unknown): unknown => {
    const value = presence as (Presence & { game_id?: string | null }) | null;

    if (typeof value !== 'object' || value === null || !('user' in value)) return presence;

    const clone = { ...value };
    const status = typeof clone.status === 'string' ? clone.status.toLowerCase() : null;
    const buildDate = req.client_build_date;

    const isLegacyClient =
      buildDate?.getFullYear() === 2015 ||
      (buildDate?.getFullYear() === 2016 && buildDate.getMonth() < 8) ||
      (buildDate?.getFullYear() === 2016 && buildDate.getMonth() === 8 && buildDate.getDate() < 26);

    if (status === 'offline' || status === 'invisible') {
      clone.status = 'offline';
    } else if (isLegacyClient && status !== null && status !== 'online' && status !== 'idle') {
      clone.status = 'online';
    }

    if (!isLegacyClient) return clone;

    const gameId = clone.game ? (clone.game.application_id ?? clone.game.name) : null;
    const legacy: Record<string, unknown> = { ...clone, game_id: clone.game_id ?? gameId };

    delete legacy.game;
    delete legacy.activities;

    return legacy;
  },
  personalizeChannelObject: (
    req: Request | WebSocket,
    channel: Channel,
    user?: User | null,
  ): Channel | null => {
    const parsedType = normalizeChannelType(channel.type);

    // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison
    if (!req.plural_recipients && !channel.guild_id && parsedType === ChannelType.GROUPDM) {
      return null;
    }

    const clone: Channel & { is_private?: boolean; recipient?: User } = { ...channel };

    if (channel.recipients) {
      if (req.user_id || user) {
        clone.recipients = channel.recipients.filter((r) => r.id !== (req.user_id || user?.id));
      }
    }

    clone.is_private = clone.recipients && clone.recipients.length > 0;

    if (!req.plural_recipients && clone.recipients) {
      clone.recipient = clone.recipients[0];

      delete clone.recipients;
    }

    const useInts = req.channel_types_are_ints ?? true;

    if (!useInts) {
      clone.type = globalUtils.channelTypeToString(parsedType);
    } else {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment
      clone.type = parsedType in ChannelType ? parsedType : ChannelType.TEXT;
    }

    return clone;
  },
  miniUserObject: (user: Account | User): User => {
    return {
      username: user.username,
      discriminator: user.discriminator,
      id: user.id,
      avatar: user.avatar,
      bot: user.bot,
      premium: user.premium ?? true,
      flags: user.flags ?? 0,
      public_flags: user.public_flags ?? undefined,
    };
  },
  getChannelMessages: async (
    channel_id: string,
    requester_id: string,
    limit = 25,
    before_id?: string | null,
    after_id?: string | null,
    includeReactions = false,
  ) => {
    try {
      const where: {
        channel_id: string;
        message_id?: { lt?: string; gt?: string };
      } = { channel_id };

      if (before_id && after_id) {
        where.message_id = { lt: before_id, gt: after_id };
      } else if (before_id) {
        where.message_id = { lt: before_id };
      } else if (after_id) {
        where.message_id = { gt: after_id };
      }

      const messages = await prisma.message.findMany({
        where,
        take: limit,
        orderBy: { message_id: 'desc' },
        include: {
          attachments: true,
        },
      });

      if (!messages.length) return [];

      const uniqueUserIds = new Set<string>();

      messages.forEach((msg) => {
        if (msg.author_id) {
          uniqueUserIds.add(msg.author_id);
        }

        const { mentions } = parseMentions(msg.content);

        mentions.forEach((id) => uniqueUserIds.add(id));
      });

      const users = await prisma.user.findMany({
        where: { id: { in: Array.from(uniqueUserIds) } },
        select: { id: true, username: true, discriminator: true, avatar: true, bot: true },
      });

      const userMap = new Map(users.map((u) => [u.id, u]));

      const finalMessages = await Promise.all(
        messages.map(async (msg) => {
          const currentAuthorId = msg.author_id;
          const isWebhook: boolean = currentAuthorId.startsWith('WEBHOOK_');

          let author = null;

          if (isWebhook) {
            const [, webhookId, overrideId] = currentAuthorId.split('_');
            const targetWebhookId = webhookId;
            const webhook = await prisma.webhook.findUnique({
              where: {
                id: targetWebhookId,
              },
            });

            const override = overrideId
              ? await prisma.webhookOverride.findUnique({
                  where: {
                    id: targetWebhookId,
                    override_id: overrideId,
                  },
                })
              : null;

            author = webhook
              ? {
                  id: targetWebhookId,
                  username: override?.username ?? webhook.name,
                  avatar: override?.avatar_url ?? webhook.avatar,
                  bot: true,
                  webhook: true,
                  discriminator: '0000',
                }
              : {
                  id: targetWebhookId,
                  username: 'Deleted Webhook',
                  discriminator: '0000',
                  bot: true,
                  webhook: true,
                };
          } else {
            author = userMap.get(currentAuthorId) ?? {
              id: '0',
              username: 'Deleted User',
              discriminator: '0000',
              bot: false,
            };
          }

          const { mentions: mentionIds, mention_roles } = parseMentions(msg.content);
          const mentions = mentionIds
            .map((id) => userMap.get(id))
            .filter(Boolean)
            .filter((x) => x !== undefined);

          let reactions: Reaction[] = [];
          if (typeof msg.reactions === 'string') {
            try {
              const parsed = JSON.parse(msg.reactions);
              if (Array.isArray(parsed)) {
                reactions = parsed as Reaction[];
              }
            } catch {
              reactions = [];
            }
          }

          if (includeReactions && reactions.length > 0) {
            const reactionSummary: Record<
              string,
              {
                emoji: Partial<Emoji>;
                count: number;
                me: boolean;
              }
            > = {};

            reactions.forEach((r) => {
              if (r.emoji.name) {
                const key = JSON.stringify(r.emoji);

                if (!(key in reactionSummary)) {
                  reactionSummary[key] = { emoji: r.emoji, count: 0, me: false };
                }

                reactionSummary[key].count++;

                if (r.user_id === requester_id) {
                  reactionSummary[key].me = true;
                }
              }
            });

            reactions = Object.values(reactionSummary);
          }

          return MessageService.formatMessage(
            msg,
            globalUtils.miniUserObject(author as User),
            mentions as User[],
            mention_roles,
            reactions,
            isWebhook,
          );
        }),
      );

      return finalMessages;
    } catch (error) {
      logText(error, 'error');
      return [];
    }
  },
};

export const {
  config,
  badEmails,
  nonStandardPort,
  generateGatewayURL,
  generateRTCServerURL,
  generateString,
  getUserPresence,
  getGuildPresences,
  generateMemorableInviteCode,
  addClientCapabilities,
  flagToReason,
  getRegions,
  serverRegionToYear,
  canUseServer,
  generateAckToken,
  generateToken,
  replaceAll,
  checkUsername,
  badEmail,
  validSuperPropertiesObject,
  areWeFriends,
  parseMentions,
  pingPrivateChannel,
  pingPrivateChannelUser,
  channelTypeToString,
  personalizeMessageObject,
  personalizeChannelObject,
  miniUserObject,
} = globalUtils;

export default globalUtils;
