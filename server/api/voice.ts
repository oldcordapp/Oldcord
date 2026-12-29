import type { Request, Response } from 'express';
import { Router } from 'express';

import { getRegions } from '../helpers/globalutils.js';
import { cacheForMiddleware } from '../helpers/middlewares.ts';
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

router.get('/ice', (_req: Request, res: Response) => {
  return res.status(200).json({
    ttl: 60 * 60 * 24,
    servers: STUN_SERVERS.map((url) => ({ url, username: '', credential: '' })),
  });
});

export default router;
