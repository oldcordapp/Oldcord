/* eslint-disable @typescript-eslint/no-dynamic-delete */
/* eslint-disable @typescript-eslint/no-unnecessary-condition */
import type { NextFunction, Request, Response } from 'express';
import rateLimit, { ipKeyGenerator, type RateLimitRequestHandler } from 'express-rate-limit';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { ZodError, ZodType } from 'zod';

import { ApiError } from '../api/errors/apiError.js';
import { AccountService } from '../api/services/accountService.ts';
import { ChannelService } from '../api/services/channelService.ts';
import { guildInclude, GuildService } from '../api/services/guildService.ts';
import { InviteService } from '../api/services/inviteService.ts';
import { MessageService } from '../api/services/messageService.ts';
import { OAuthService } from '../api/services/oauthService.ts';
import { WebhookService } from '../api/services/webhookService.ts';
import { ClusterRateLimitStore } from '../bus/limits.ts';
import ctx from '../context.ts';
import { prisma } from '../prisma.ts';
import type { Account, AccountSettings } from '../types/account.ts';
import { ChannelType } from '../types/channel.ts';
import type { Config } from '../types/config.ts';
import type { User } from '../types/user.ts';
import errors from './errors.ts';
import globalUtils, { normalizeChannelType } from './globalutils.ts';
import { logText } from './logger.ts';
import permissions from './permissions.ts';
import { getTimestamps } from './wayback.ts';

const config = globalUtils.config;
const spacebarApis = ['/.well-known/spacebar', '/policies/instance/domains'];
const cached404s = {} as Record<string, number>;
const ASSET_NAME = /^[\w-]+(?:\.[\w-]+)*$/;
const MAX_CACHED_404S = 10000;
const PUBLIC_WEBHOOK_ROUTE = /^\/webhooks\/\d+\/[^/]+(?:\/(?:github|gitea))?\/?$/;
const PUBLIC_INVITE_ROUTE = /^\/invites?\/[^/]+\/?$/;
const PUBLIC_CHANNEL_PERMISSIONS = new Set([
  'READ_MESSAGES',
  'SEND_MESSAGES',
  'READ_MESSAGE_HISTORY',
  'ADD_REACTIONS',
]);

/**
 * Returns a cors middleware for the route, this handles roughly whether other websites can make requests to our API on your behalf.
 */

function corsMiddleware(req: Request, res: Response, next: NextFunction) {
  // Stolen from spacebar because of allowing fermi/flicker support
  res.set('Access-Control-Allow-Credentials', 'true');
  res.set('Access-Control-Allow-Headers', req.header('Access-Control-Request-Headers') ?? '*');
  res.set('Access-Control-Allow-Methods', req.header('Access-Control-Request-Method') ?? '*');
  res.set('Access-Control-Allow-Origin', req.header('Origin') ?? '*');
  res.set('Access-Control-Max-Age', '5'); // dont make it too long so we can change it dynamically

  // TODO: Do CSP without breaking selector

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  next();
}

/**
 * Validates request bodies for a specified Zod Schema. Useful for strictly typing our routes.
 */

function validateBody(schema: ZodType, fieldErrors: Record<string, unknown> = {}) {
  return (req: Request, res: Response, next: NextFunction): void => {
    try {
      req.body = schema.parse(req.body);
      next();
    } catch (error) {
      if (error instanceof ZodError) {
        const firstField = error.issues[0]?.path.join('.') ?? '';

        if (Object.hasOwn(fieldErrors, firstField)) {
          res.status(400).json(fieldErrors[firstField]);
          return;
        }

        const formattedErrors: Record<string, string> = {};
        for (const issue of error.issues) {
          const field = issue.path.join('.');
          if (field) formattedErrors[field] = issue.message;
        }

        res.status(400).json({ code: 400, ...formattedErrors });
        return;
      }

      next(error);
    }
  };
}

function missingField(...fields: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const body = req.body as Record<string, unknown> | undefined;

    for (const field of fields) {
      const value = body?.[field];

      if (value === undefined || value === null || value === '') {
        res.status(400).json({ ...errors.response_400.INVALID_FORM_BODY, missing_field: field });
        return;
      }
    }

    next();
  };
}

/**
 * Returns a valid api version on the routes via an easy to use middleware.. just makes sure it's not being passed some incorrect value.
 */

function apiVersionMiddleware(req: Request, _res: Response, next: NextFunction) {
  const versionRegex = /^\/v(\d+)/;
  const match = versionRegex.exec(req.path);

  if (match) {
    req.apiVersion = parseInt(match[1], 10);

    req.url = req.url.replace(versionRegex, '');
    if (req.url === '') {
      req.url = '/';
    }
  } else {
    req.apiVersion = 3;
  }

  next();
}

/**
 * This handles routes the clients can access without authenticating or providing cookies. It also handles setting up valid selector & release_date cookies for use in later routes.
 */

function clientMiddleware(req: Request, res: Response, next: NextFunction) {
  try {
    if (spacebarApis.includes(req.path)) {
      next();
      return;
    }

    if (
      req.url.includes('/selector') ||
      req.url.includes('/launch') ||
      req.url.includes('/webhooks') ||
      req.url.includes('/instance')
    ) {
      next();
      return;
    }

    const reqHost = (req.headers.origin ?? req.headers.host ?? '').replace(/^(https?:\/\/)?/, '');
    const isInstanceLocal =
      ctx.full_url.includes('localhost') || ctx.full_url.includes('127.0.0.1');
    const isReqLocal = reqHost.includes('localhost') || reqHost.includes('127.0.0.1');
    const isBrowser = /Mozilla|Chrome|Safari|Firefox|Edge/i.test(req.headers['user-agent'] ?? '');

    let isSameHost = false;

    if (ctx.full_url === reqHost) {
      isSameHost = true;
    } else if (isInstanceLocal && isReqLocal) {
      const normalizedInstance = ctx.full_url.replace('localhost', '127.0.0.1');
      const normalizedReq = reqHost.replace('localhost', '127.0.0.1');

      isSameHost = normalizedInstance === normalizedReq;
    } else {
      isSameHost = false;
    }

    let cookies = req.cookies;

    if ((!cookies.release_date && !isSameHost) || !isBrowser) {
      cookies.release_date = config.default_client_build || 'october_5_2017';
      res.cookie('release_date', config.default_client_build || 'october_5_2017');
    }

    if (!cookies.release_date && isSameHost && isBrowser && !config.require_release_date_cookie) {
      res.cookie('release_date', config.default_client_build || 'october_5_2017', {
        maxAge: 100 * 365 * 24 * 60 * 60 * 1000,
      });
    }

    if (
      (!cookies.default_client_build ||
        cookies.default_client_build !== (config.default_client_build || 'october_5_2017')) &&
      isSameHost &&
      isBrowser
    ) {
      res.cookie('default_client_build', config.default_client_build || 'october_5_2017', {
        maxAge: 100 * 365 * 24 * 60 * 60 * 1000,
      });
    }

    cookies = req.cookies;

    const releaseDateCookie = req.cookies.release_date as unknown;
    const build: string =
      typeof releaseDateCookie === 'string'
        ? releaseDateCookie
        : config.default_client_build || 'october_5_2017';

    if (!globalUtils.addClientCapabilities(build, req)) {
      logText('failed to add release_date client capabilities', 'error');

      req.client_build_date = new Date('October 5 2017');
      req.channel_types_are_ints = true;
    }

    next();
    return;
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
}

/**
 * This handles rate-limiting on routes.
 * @param max Max number of requests.
 * @param windowMs Timeframe in milliseconds before the ratelimit expires.
 * @param ignore_trusted There is a trusted list of user IDs which are exempt from ratelimits usually. This will control whether it ignores them from being ratelimited (true) or not. (false)
 */

type RatelimitCategory = keyof Omit<Config['ratelimit_config'], 'enabled'>;

const limiters = new Map<string, { signature: string; handler: RateLimitRequestHandler }>();

function buildLimiter(
  timeframe: RatelimitCategory,
  ignore_trusted: boolean,
  windowMs: number,
  max: number,
): RateLimitRequestHandler {
  return rateLimit({
    windowMs,
    limit: max,
    store: new ClusterRateLimitStore(`${timeframe}:`),
    validate: { creationStack: false },
    keyGenerator: (req: Request) =>
      (req.account as Account | undefined)?.id ?? ipKeyGenerator(req.ip ?? ''),
    skip: (req: Request) => {
      const accountId = (req.account as Account | undefined)?.id;

      return ignore_trusted && !!accountId && !!ctx.config?.trusted_users.includes(accountId);
    },
    handler: (req: Request, res: Response) => {
      const resetTime = req.rateLimit?.resetTime?.getTime();
      const retryAfter = resetTime ? Math.ceil(resetTime - Date.now()) : Math.ceil(windowMs);

      res.status(429).json({
        ...errors.response_429.RATE_LIMITED,
        retry_after: retryAfter,
        global: true,
      });
    },
  });
}

function getLimiter(
  timeframe: RatelimitCategory,
  ignore_trusted: boolean,
  entry: { timeFrame: number; maxPerTimeFrame: number },
): RateLimitRequestHandler {
  const cacheKey = `${timeframe}:${String(ignore_trusted)}`;
  const signature = `${entry.timeFrame.toString()}:${entry.maxPerTimeFrame.toString()}`;
  let limiter = limiters.get(cacheKey);

  if (limiter?.signature !== signature) {
    limiter = {
      signature,
      handler: buildLimiter(timeframe, ignore_trusted, entry.timeFrame, entry.maxPerTimeFrame),
    };
    limiters.set(cacheKey, limiter);
  }

  return limiter.handler;
}

function rateLimitMiddleware(timeframe: RatelimitCategory, ignore_trusted = true) {
  const initialConfig = config.ratelimit_config;
  const initialEntry = initialConfig?.[timeframe];

  if (initialConfig?.enabled && initialEntry?.timeFrame) {
    getLimiter(timeframe, ignore_trusted, initialEntry);
  }

  return function (req: Request, res: Response, next: NextFunction) {
    if (!ctx.config?.ratelimit_config) {
      next();
      return;
    }

    const ratelimitConfig = ctx.config.ratelimit_config;
    const lockdown = ctx.config.lockdown?.enabled ? ctx.config.lockdown : null;
    const baseEntry = ratelimitConfig[timeframe];

    if ((!ratelimitConfig.enabled && !lockdown) || !baseEntry?.timeFrame) {
      next();
      return;
    }

    const divisor = lockdown?.ratelimit_divisor ?? 1;
    const entry =
      divisor > 1
        ? {
            timeFrame: baseEntry.timeFrame,
            maxPerTimeFrame: Math.max(1, Math.floor(baseEntry.maxPerTimeFrame / divisor)),
          }
        : baseEntry;

    return getLimiter(timeframe, ignore_trusted, entry)(req, res, next);
  };
}

async function lockdownMiddleware(req: Request, _res: Response, next: NextFunction) {
  const lockdown = ctx.config?.lockdown;

  if (lockdown?.enabled && lockdown.slowdown_ms > 0 && !req.path.startsWith('/admin')) {
    await new Promise((resolve) => setTimeout(resolve, lockdown.slowdown_ms));
  }

  next();
}

/**
 * Assets middleware, handles downloading emojis, etc from oldcord cdn then wayback machine if not found. It automatically caches 404 also.
 */

async function assetsMiddleware(req: Request, res: Response) {
  try {
    globalUtils.addClientCapabilities(req.cookies.release_date as string, req);

    // The name is written to disk below, so it can't be allowed to contain a path
    if (!ASSET_NAME.test(req.params.asset as string)) {
      return res.status(404).send('File not found');
    }

    if (Object.keys(cached404s).length > MAX_CACHED_404S) {
      for (const key of Object.keys(cached404s)) delete cached404s[key];
    }

    if (cached404s[req.params.asset as string] == 1) {
      return res.status(404).send('File not found');
    }

    if (req.params.asset.includes('.map')) {
      cached404s[req.params.asset as string] = 1;

      return res.status(404).send('File not found');
    }

    const filePath = `./www_dynamic/assets/${req.params.asset as string}`;

    if (existsSync(filePath)) {
      res.sendFile(filePath);
      return;
    }

    let doWayback = true;
    let isOldBucket = false;

    if (
      (req.client_build_date.getFullYear() === 2018 && req.client_build_date.getMonth() >= 6) ||
      req.client_build_date.getFullYear() >= 2019
    ) {
      doWayback = false;
    } //check if older than june 2018 to request from cdn

    async function handleRequest(doWayback: boolean) {
      let timestamp;
      let snapshot_url = `https://cdn.oldcordapp.com/assets/${req.params.asset as string}`; //try download from oldcord cdn first

      if (doWayback) {
        let timestamps = await getTimestamps(
          `https://discordapp.com/assets/${req.params.asset as string}`,
        );

        if (timestamps == null) {
          timestamps = await getTimestamps(
            `https://d3dsisomax34re.cloudfront.net/assets/${req.params.asset as string}`,
          );

          if (timestamps == null) {
            cached404s[req.params.asset as string] = 1;

            return res.status(404).send('File not found');
          }

          isOldBucket = true;
        }

        timestamp = timestamps.first_ts ?? ''; // ??

        if (isOldBucket) {
          snapshot_url = `https://web.archive.org/web/${timestamp}id_/https://d3dsisomax34re.cloudfront.net/assets/${req.params.asset as string}`;
        } else {
          snapshot_url = `https://web.archive.org/web/${timestamp}id_/https://discordapp.com/assets/${req.params.asset as string}`;
        }
      }

      logText(`[LOG] Saving ${req.params.asset as string} from ${snapshot_url}...`, 'debug');

      const r = await fetch(snapshot_url);

      if (!r.ok) {
        if (r.status === 404 && !doWayback) {
          doWayback = true;

          return await handleRequest(doWayback);
        }

        cached404s[req.params.asset as string] = 1;

        return res.status(404).send('File not found');
      }

      const arrayBuffer = await r.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      if (!existsSync('./www_dynamic/assets')) {
        mkdirSync('./www_dynamic/assets', { recursive: true });
      }

      writeFileSync(filePath, buffer);

      logText(
        `[LOG] Saved ${req.params.asset as string} from ${snapshot_url} successfully.`,
        'debug',
      );

      res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type')?.toString() });

      return res.end(buffer);
    }

    await handleRequest(doWayback);
    return;
  } catch (error) {
    logText(error, 'error');

    return res.status(404).send('File not found');
  }
}

/**
 * Blockades (haha funny) certain routes to a level of privilege necessary to individual staff users.
 * @param privilege_needed The level of staff privilege needed to use this route.
 */

function staffAccessMiddleware(privilege_needed: number) {
  return function (req: Request, res: Response, next: NextFunction) {
    try {
      const account = req.account;

      if (!req.is_staff) {
        return res.status(401).json(errors.response_401.UNAUTHORIZED);
      }

      if (req.staff_details.privilege < privilege_needed) {
        return res.status(401).json(errors.response_401.UNAUTHORIZED);
      }

      if (!account.mfa_enabled && ctx.config?.instance.flags.includes('MFA_FOR_ADMIN')) {
        if (req.method === 'GET' && req.url.endsWith('/@me')) {
          next();
          return;
        } //Exclude from the admin info get request

        return res.status(401).json(errors.response_401.UNAUTHORIZED);
      }

      next();
      return;
    } catch (err) {
      logText(err, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  };
}

/**
 * This middleware is used to ensure users requesting to a route must be authenticated unless they hit a strictly public route like GET requests to webhooks and invites.
 */

async function authMiddleware(req: Request, res: Response, next: NextFunction) {
  try {
    if (
      (req.method === 'POST' && PUBLIC_WEBHOOK_ROUTE.test(req.path)) ||
      (req.method === 'GET' && PUBLIC_INVITE_ROUTE.test(req.path))
    ) {
      next();
      return;
    } //exclude executing webhooks by token and fetching invites

    if (spacebarApis.includes(req.path)) {
      next();
      return;
    } // exclude spacebar related apis

    const token = req.headers.authorization;

    req.cannot_pass = false;

    if (!token) {
      return res.status(404).json(errors.response_404.NOT_FOUND); //discord's old api used to just return this if you tried it unauthenticated. so i guess, return that too?
    }

    const account = (await AccountService.getByToken(token)) as Account;

    if (!account) {
      return res.status(401).json(errors.response_401.UNAUTHORIZED);
    }

    req.cannot_pass = !!account.disabled_until;

    const staffDetails = account.staff;

    if (staffDetails) {
      req.is_staff = true;
      req.staff_details = staffDetails;
    }

    if (!account.bot && !req.cannot_pass) {
      const xSuperProperties = req.headers['X-Super-Properties'] as string;
      const userAgent = req.headers['User-Agent'] as string;

      try {
        if (typeof xSuperProperties === 'string' && typeof userAgent === 'string') {
          const validSuperProps = globalUtils.validSuperPropertiesObject(
            xSuperProperties,
            req.originalUrl,
            req.baseUrl,
            userAgent,
          );

          req.cannot_pass = !validSuperProps;
        } else {
          req.cannot_pass = false;
        }
      } catch {
        // ignore
      }
    }

    if (req.cannot_pass) {
      return res.status(401).json(errors.response_401.UNAUTHORIZED);
    }

    req.account = account;

    next();
    return;
  } catch (err) {
    logText(err, 'error');

    return res.status(401).json(errors.response_401.UNAUTHORIZED);
  }
}

/**
 * Prevents the user from requesting further if the instance, or they do not meet a certain flag.
 * @param flag_check The flag to check for.
 */

function instanceMiddleware(flag_check: string) {
  return async function (req: Request, res: Response, next: NextFunction) {
    const check = config.instance.flags.includes(flag_check);

    if (check) {
      if (flag_check === 'VERIFIED_EMAIL_REQUIRED') {
        const account = req.account as Account | undefined;

        if (!account) {
          return res.status(401).json(errors.response_401.UNAUTHORIZED);
        }

        if (account.verified || account.bot) {
          next();
          return;
        }

        return res.status(403).json(errors.response_403.ACCOUNT_VERIFICATION_REQUIRED); //figure this error out
      }

      if (flag_check === 'NO_REGISTRATION') {
        const body = req.body as { instance_invite?: string } | undefined;

        let invite =
          (req.query.instance_invite as string | undefined) ?? body?.instance_invite ?? null;

        if (!invite && req.headers.referer) {
          try {
            invite = new URL(req.headers.referer).searchParams.get('instance_invite');
          } catch {
            // malformed referer, ignore
          }
        }

        if (
          invite &&
          (await prisma.instanceInvite.findUnique({
            where: { code: invite, used_by_userid: null },
          }))
        ) {
          req.instance_invite = invite;
          next();
          return;
        }

        return res.status(400).json({
          email: ['An instance invite is required to register on this instance.'],
        });
      }

      return res.status(400).json({
        code: 400,
        message: globalUtils.flagToReason(flag_check),
      });
    }

    next();
    return;
  };
}

/**
 * This middleware handles cases if guilds do not exist, or if the sender is not authorized to make average requests to that guild.
 */

async function guildMiddleware(req: Request, res: Response, next: NextFunction) {
  const { guildid } = req.params;

  if (guildid && (guildid === '%40me' || guildid === '@me')) {
    next();
    return; //Ignore group dms in this query
  }

  try {
    if (guildid) {
      const guild = await GuildService.getById(guildid as string);

      if (!guild) {
        return res.status(404).json(errors.response_404.UNKNOWN_GUILD);
      }

      req.guild = guild;

      if (req.is_staff) {
        next();
        return;
      }

      const member = guild.members.find((y) => y.user.id == req.account.id);

      if (!member) {
        return res.status(404).json(errors.response_404.UNKNOWN_GUILD);
      }
    }

    next();
    return;
  } catch (error: unknown) {
    if (error instanceof ApiError) {
      return res.status(error.msg.status).json(error.msg.message);
    }

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
}

async function subscriptionMiddleware(req: Request, res: Response, next: NextFunction) {
  const { subscriptionid } = req.params;

  if (subscriptionid) {
    const subscription = await GuildService.getSubscription(subscriptionid as string);

    if (!subscription) {
      return res.status(404).json(errors.response_404.UNKNOWN_SUBSCRIPTION_PLAN);
    }

    req.subscription = subscription;
  }

  next();
  return;
}

function memberMiddleware(req: Request, res: Response, next: NextFunction) {
  const { memberid } = req.params;

  if (memberid) {
    const member = req.guild.members.find((x) => x.user.id === memberid);

    if (!member) {
      return res.status(404).json(errors.response_404.UNKNOWN_MEMBER);
    }

    req.member = member;
  }

  next();
  return;
}

function roleMiddleware(req: Request, res: Response, next: NextFunction) {
  const { roleid } = req.params;

  if (roleid) {
    const role = req.guild.roles.find((x) => x.id === roleid);

    if (!role) {
      return res.status(404).json(errors.response_404.UNKNOWN_ROLE);
    }

    req.role = role;
  }

  next();
  return;
}
/**
 * User middleware is used to check whether the userid in the params is valid and they are in a guild with them in order to make the request.
 */

//What is a better fucking name for this?
async function friendsAndMutualGuildsMiddleware(req: Request, res: Response, next: NextFunction) {
  const account = req.account;
  const { userid } = req.params;

  if (!userid) {
    return res.status(404).json(errors.response_404.UNKNOWN_USER);
  }

  const friends = await globalUtils.areWeFriends(account.id, userid as string);

  if (friends) {
    next();
    return;
  }

  const guilds = await prisma.guild.findMany({
    where: {
      members: {
        some: {
          user_id: userid as string,
        },
      },
    },
    include: {
      members: true,
    },
  });

  if (guilds.length == 0) {
    return res.status(404).json(errors.response_404.UNKNOWN_USER);
  } //investigate later

  const share = guilds.some(
    (guild) =>
      guild.members.length > 0 && guild.members.some((member) => member.user_id === account.id),
  );

  if (!share) {
    return res.status(404).json(errors.response_404.UNKNOWN_USER);
  }

  next();
  return;
}

/**
 * Channel Middleware is necessary to add a channel to a channelid param, and a guild if there isn't one already. Afterwards, it checks if they can READ_MESSAGES in that channel requested before allowing them to continue.
 */

async function userMiddleware(req: Request, res: Response, next: NextFunction) {
  let { userid } = req.params;

  if (userid === '@me') {
    userid = req.account.id;
  }

  if (userid) {
    const user = (await AccountService.getById(userid as string)) as Account;

    if (!user) {
      return res.status(404).json(errors.response_404.UNKNOWN_USER);
    }

    req.user = user;
    req.user_id = user.id;
    req.is_user_staff = !!(req.user.flags && (req.user.flags & (1 << 0)) !== 0);

    if (req.user.id && req.is_user_staff && req.user.staff) req.user_staff_details = req.user.staff;
  }

  next();
  return;
}

async function inviteMiddleware(req: Request, res: Response, next: NextFunction) {
  try {
    const { code } = req.params;

    if (code) {
      const invite = await InviteService.getInviteByCode(code as string);

      if (!invite.code) {
        return res.status(404).json(errors.response_404.UNKNOWN_INVITE);
      }

      if (!req.guild && invite.channel.guild_id) {
        const guild = await GuildService.getById(invite.channel.guild_id);

        if (!guild) {
          return res.status(404).json(errors.response_404.UNKNOWN_GUILD);
        }

        req.guild = guild;
      }

      req.invite = invite;
    }
    next();
    return;
  } catch (error: unknown) {
    if (error instanceof ApiError) {
      return res.status(error.msg.status).json(error.msg.message);
    }

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
}

async function applicationMiddleware(req: Request, res: Response, next: NextFunction) {
  const { applicationid } = req.params;

  if (applicationid) {
    const application = await OAuthService.getApplicationById(applicationid as string);

    if (!application) {
      return res.status(404).json(errors.response_404.UNKNOWN_APPLICATION);
    }

    req.application = application;
  }

  next();
  return;
}

async function recipientMiddleware(req: Request, res: Response, next: NextFunction) {
  const { recipientid } = req.params;

  if (recipientid) {
    const recipient = await AccountService.getById(recipientid as string);

    if (!recipient) {
      return res.status(404).json(errors.response_404.UNKNOWN_USER);
    }

    req.recipient = recipient as User;
  }

  next();
  return;
}

async function messageMiddleware(req: Request, res: Response, next: NextFunction) {
  const { messageid } = req.params;

  if (typeof messageid !== 'string') {
    next();
    return;
  }

  try {
    const rawMessage = await prisma.message.findUnique({
      where: { message_id: messageid },
      include: { attachments: true },
    });

    if (!rawMessage) {
      return res.status(404).json(errors.response_404.UNKNOWN_MESSAGE);
    }

    const channelId = req.channel?.id ?? req.params.channelid;

    if (channelId && rawMessage.channel_id !== channelId) {
      return res.status(404).json(errors.response_404.UNKNOWN_MESSAGE);
    }

    const [message] = await MessageService._formatMessageBatch([rawMessage], req.account.id);

    req.message = message;

    next();
    return;
  } catch (error) {
    logText(error, 'error');
    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
}

async function webhookMiddleware(req: Request, res: Response, next: NextFunction) {
  const { webhookid } = req.params;

  if (webhookid) {
    const webhook = await WebhookService.getWebhookById(webhookid as string);

    if (!webhook) {
      return res.status(404).json(errors.response_404.UNKNOWN_WEBHOOK);
    }

    req.webhook = webhook;
  }

  next();
  return;
}

function privateChannelAccessMiddleware(req: Request, res: Response, next: NextFunction): void {
  const channel = req.channel;

  if (!channel.guild_id && !channel.recipients?.some((r) => r.id === req.account.id)) {
    res.status(404).json(errors.response_404.UNKNOWN_CHANNEL);
    return;
  }

  next();
}

async function channelMiddleware(req: Request, res: Response, next: NextFunction) {
  const { channelid } = req.params;

  if (channelid) {
    try {
      const rawChannel = await prisma.channel.findUnique({
        where: {
          id: channelid as string,
        },
        include: {
          guild: { include: guildInclude },
        },
      });

      if (!rawChannel) {
        return res.status(404).json(errors.response_404.UNKNOWN_CHANNEL);
      }

      req.channel = await ChannelService._formatChannelObject(rawChannel);

      // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-assignment
      req.channel.type = normalizeChannelType(req.channel.type);

      if (rawChannel.id.includes('12792182114301050')) {
        next();
        return;
      }

      if (rawChannel.guild) {
        req.guild = GuildService._formatResponse(rawChannel.guild);

        const sender = req.account;
        const member = req.guild.members.find((m) => m.user.id === sender.id);

        if (!member) {
          return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
        }

        req.member = member;

        const hasPermission = await permissions.hasChannelPermissionTo(
          req.channel.id,
          req.guild.id,
          member.user.id,
          'READ_MESSAGES',
        );

        if (!hasPermission && !req.is_staff) {
          return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
        }
      }
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  }

  next();
  return;
}

/**
 * Checks whether the requester has permission to use a route in a guild.
 * @param permission The permission string to check for in a given guild.
 */

function guildPermissionsMiddleware(permission: string) {
  return async function (req: Request, res: Response, next: NextFunction) {
    const sender = req.account;

    if (!req.params.guildid) {
      next();
      return;
    }

    const guild = req.guild;

    if (guild.owner_id == sender.id || (req.is_staff && req.staff_details.privilege >= 3)) {
      if (
        !sender.mfa_enabled &&
        ctx.config?.instance.flags.includes('MFA_FOR_ADMIN') &&
        req.is_staff
      ) {
        return res.status(403).json(errors.response_403.MFA_REQUIRED);
      }

      next();
      return;
    }

    const check = await permissions.hasGuildPermissionTo(
      req.guild.id,
      sender.id,
      permission as Parameters<typeof permissions.hasGuildPermissionTo>[2],
    );

    if (!check) {
      return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
    }

    next();
    return;
  };
}

/**
 * Sets up caching on a route, this configures the cache-control header properly so CDNs and browsers know what to do.
 * @param maxAge Maximum age (in seconds) the cache will last until it's stale.
 * @param mode Whether the cache is shared (public), or not (private). For API requests, it is recommended this is private.
 * @param immutable Whether the data is not going to be updated even while it's fresh. (Perfect for data pulled from Oldcord/Wayback machine).
 */

function cacheForMiddleware(maxAge: number, mode = 'private', immutable = false) {
  //Cache-Control: public, max-age=604800
  //Cache-Control: public, max-age=604800, immutable

  return function (_req: Request, res: Response, next: NextFunction) {
    res.setHeader(
      'Cache-Control',
      `${mode}, max-age=${maxAge.toString()}, ${immutable ? 'immutable' : ''}`,
    );
    next();
  };
}

/**
 * Channel Permission Middleware verifies if the requester can do something in a certain channel. This is relating to channel overwrites mostly.
 * @param permission The permission to check for in a given text channel.
 */

function channelPermissionsMiddleware(permission: string) {
  return async function (req: Request, res: Response, next: NextFunction) {
    const sender = req.account;

    if (permission == 'MANAGE_MESSAGES' && req.params.messageid) {
      const message = req.message;

      if (req.is_staff && req.staff_details.privilege >= 3) {
        if (!sender.mfa_enabled && ctx.config?.instance.flags.includes('MFA_FOR_ADMIN')) {
          return res.status(403).json(errors.response_403.MFA_REQUIRED);
        }

        next();
        return;
      }

      if (message.author.id == sender.id) {
        next();
        return;
      }
    }

    const channel = req.channel;

    if (req.is_staff && req.staff_details.privilege >= 3) {
      if (!sender.mfa_enabled && ctx.config?.instance.flags.includes('MFA_FOR_ADMIN')) {
        return res.status(403).json(errors.response_403.MFA_REQUIRED);
      }

      next();
      return;
    }

    if (channel.id.includes('12792182114301050') && PUBLIC_CHANNEL_PERMISSIONS.has(permission)) {
      next();
      return;
    }

    if (!channel.guild_id && channel.recipients) {
      if (!channel.recipients.some((r) => r.id === sender.id)) {
        return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
      }

      // webhooks and overwrites only exist in servers
      if (permission == 'MANAGE_WEBHOOKS' || permission == 'MANAGE_ROLES') {
        return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
      }

      if (permission == 'MANAGE_MESSAGES') {
        return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
      }

      if (permission == 'SEND_MESSAGES') {
        if (channel.type == ChannelType.DM) {
          //Permission to DM

          //Need a complete user object for the relationships
          const otherID = channel.recipients[channel.recipients[0].id == sender.id ? 1 : 0].id;
          const other = await prisma.user.findUnique({
            where: {
              id: otherID,
            },
          });

          if (!other) {
            return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
          }

          const friends =
            !sender.bot && !other.bot && (await globalUtils.areWeFriends(sender.id, other.id));

          const guilds = await prisma.guild.findMany({
            where: {
              members: {
                some: {
                  user_id: other.id,
                },
              },
            },
            include: {
              members: true,
            },
          });

          const sharedGuilds = guilds.filter(
            (guild) =>
              guild.members.length > 0 &&
              guild.members.some((member) => member.user_id === sender.id),
          );

          if (!friends) {
            const hasAllowedGuild = sharedGuilds.some((guild) => {
              const senderAllows = !(sender.settings?.restricted_guilds ?? []).includes(guild.id);

              const recipientSettings = other.settings as unknown as AccountSettings | undefined;
              const recipientAllows = !(recipientSettings?.restricted_guilds ?? []).includes(
                guild.id,
              );

              return senderAllows && recipientAllows;
            });

            if (!hasAllowedGuild || ctx.config?.instance.flags.includes('FRIENDSHIP_FOR_DM')) {
              return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
            }
          }
        } else if (channel.type == ChannelType.GROUPDM) {
          //Permission to send in group chat
          if (!channel.recipients.some((x) => x.id == sender.id)) {
            return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
          }
        }
      }

      next();
      return;
    }

    if (channel.guild_id) {
      const memberData = await prisma.member.findUnique({
        where: {
          guild_id_user_id: {
            guild_id: channel.guild_id,
            user_id: sender.id,
          },
        },
        include: {
          guild: {
            select: { verification_level: true, owner_id: true },
          },
        },
      });

      if (!memberData?.guild) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      const guild = memberData.guild;

      const hasRoles = Array.isArray(memberData.roles) && memberData.roles.length > 0;
      const isOwner = guild.owner_id === sender.id;
      const bypass = isOwner || hasRoles || sender.bot;

      const now = Date.now();

      const accountAgeMs = now - Date.parse(sender.created_at);
      const memberAgeMs = now - Date.parse(memberData.joined_at);

      const FIVE_MINS = 5 * 60 * 1000;
      const TEN_MINS = 10 * 60 * 1000;

      if (guild.verification_level > 0 && !bypass) {
        // Level 1: Must have verified email

        if (guild.verification_level === 1) {
          if (
            !sender.verified &&
            ctx.config?.instance.flags.includes('VERIFIED_EMAIL_REQUIRED') &&
            !ctx.config.instance.flags.includes('BYPASS_GUILD_VERIF_LEVEL_1')
          ) {
            return res.status(403).json(errors.response_403.ACCOUNT_VERIFICATION_REQUIRED);
          }
        }

        // Level 2: Must be registered > 5 mins
        if (guild.verification_level === 2) {
          if (
            accountAgeMs < FIVE_MINS &&
            !ctx.config?.instance.flags.includes('BYPASS_GUILD_VERIF_LEVEL_2')
          ) {
            return res.status(403).json(errors.response_403.ACCOUNT_VERIFICATION_REQUIRED);
          }
        }

        // Level 3: Must be member > 10 mins
        if (guild.verification_level === 3) {
          if (
            memberAgeMs < TEN_MINS &&
            !ctx.config?.instance.flags.includes('BYPASS_GUILD_VERIF_LEVEL_3')
          ) {
            return res.status(403).json(errors.response_403.ACCOUNT_VERIFICATION_REQUIRED);
          }
        }

        // Level 4: Verified Phone Required
        if (guild.verification_level === 4) {
          if (
            !sender.mfa_enabled &&
            !ctx.config?.instance.flags.includes('VERIFIED_PHONE_REQUIRED') &&
            !ctx.config?.instance.flags.includes('BYPASS_GUILD_VERIF_LEVEL_4')
          ) {
            return res.status(403).json(errors.response_403.ACCOUNT_VERIFICATION_REQUIRED);
          }
        }
      }
    }

    const check = await permissions.hasChannelPermissionTo(
      channel.id,
      req.guild.id,
      sender.id,
      permission as Parameters<typeof permissions.hasChannelPermissionTo>[3],
    );

    if (!check) {
      return res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
    }

    next();
    return;
  };
}

export {
  apiVersionMiddleware,
  applicationMiddleware,
  assetsMiddleware,
  authMiddleware,
  cacheForMiddleware,
  channelMiddleware,
  channelPermissionsMiddleware,
  clientMiddleware,
  corsMiddleware,
  friendsAndMutualGuildsMiddleware,
  guildMiddleware,
  guildPermissionsMiddleware,
  instanceMiddleware,
  inviteMiddleware,
  lockdownMiddleware,
  memberMiddleware,
  messageMiddleware,
  missingField,
  privateChannelAccessMiddleware,
  rateLimitMiddleware,
  recipientMiddleware,
  roleMiddleware,
  staffAccessMiddleware,
  subscriptionMiddleware,
  userMiddleware,
  validateBody,
  webhookMiddleware,
};
