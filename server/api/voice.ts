import type { Request, Response } from 'express';
import { Router } from 'express';

import { getRegions } from '../helpers/globalutils.js';
import { logText } from '../helpers/logger.ts';
import { cacheForMiddleware } from '../helpers/middlewares.ts';
import { AccountService } from './services/accountService.ts';
const router = Router({ mergeParams: true });

router.get(
  '/regions',
  cacheForMiddleware(60 * 60 * 5, 'private', false),
  (_req: Request, res: Response) => {
    return res.status(200).json(getRegions());
  },
);

const STUN_SERVERS = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
  'stun:stun.cloudflare.com:3478',
  'stun:stun.services.mozilla.com:3478',
];

interface IceServer {
  url: string;
  username: string;
  credential: string;
}

interface CloudflareIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

const TURN_TTL = 60 * 60 * 24;
const TURN_REFRESH_MARGIN = 60 * 60;

const turnCache = new Map<string, { servers: IceServer[]; expiresAt: number }>();

async function getTurnServers(userId: string): Promise<{ servers: IceServer[]; ttl: number }> {
  const { TURN_ENABLED, TURN_KEY_ID, TURN_KEY_TOKEN } = process.env;

  if (TURN_ENABLED?.toLowerCase() !== 'true' || !TURN_KEY_ID || !TURN_KEY_TOKEN) {
    return { servers: [], ttl: TURN_TTL };
  }

  const now = Date.now();
  const cached = turnCache.get(userId);

  if (cached && cached.expiresAt - now > TURN_REFRESH_MARGIN * 1000) {
    return {
      servers: cached.servers,
      ttl: Math.floor((cached.expiresAt - now) / 1000) - TURN_REFRESH_MARGIN,
    };
  }

  for (const [id, entry] of turnCache) {
    if (entry.expiresAt <= now) turnCache.delete(id);
  }

  try {
    const response = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${TURN_KEY_ID}/credentials/generate-ice-servers`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TURN_KEY_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl: TURN_TTL, customIdentifier: userId }),
        signal: AbortSignal.timeout(3000),
      },
    );

    if (!response.ok) {
      logText(`Cloudflare TURN credential request failed (${response.status.toString()})`, 'error');
      return { servers: [], ttl: 60 };
    }

    const { iceServers } = (await response.json()) as { iceServers: CloudflareIceServer[] };

    // Old clients read a single url per entry, so every TURN url gets its own entry
    const servers = iceServers
      .filter((entry) => entry.username && entry.credential)
      .flatMap((entry) =>
        [entry.urls].flat().map((url) => ({
          url,
          username: entry.username ?? '',
          credential: entry.credential ?? '',
        })),
      );

    turnCache.set(userId, { servers, expiresAt: now + TURN_TTL * 1000 });

    return { servers, ttl: TURN_TTL - TURN_REFRESH_MARGIN };
  } catch (error) {
    logText(error, 'error');
    return { servers: [], ttl: 60 };
  }
}

router.get('/ice', async (req: Request, res: Response) => {
  const token = req.headers.authorization;
  const account = token
    ? ((await AccountService.getByToken(token)) as { id: string; bot?: boolean } | null)
    : null;
  const turn =
    account && !account.bot ? await getTurnServers(account.id) : { servers: [], ttl: TURN_TTL };

  return res.status(200).json({
    ttl: turn.ttl,
    servers: [
      ...STUN_SERVERS.map((url) => ({ url, username: '', credential: '' })),
      ...turn.servers,
    ],
  });
});

export default router;
