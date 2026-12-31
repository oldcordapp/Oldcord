import express from 'express';

import { authMiddleware, instanceMiddleware, lockdownMiddleware } from '../helpers/middlewares.ts';
const app = express();
import type { Request, Response } from 'express';

import ctx from '../context.ts';
import { generateGatewayURL } from '../helpers/globalutils.ts';
import { prisma } from '../prisma.ts';
import activities from './activities.ts';
import admin from './admin.ts';
import auth from './auth.ts';
import channels from './channels.ts';
import connections from './connections.ts';
import entitlements from './entitlements.ts';
import gifs from './gifs.ts';
import guilds from './guilds.js';
import hypesquad from './hypesquad.ts';
import integrations from './integrations.ts';
import invites from './invites.js';
import oauth2 from './oauth2/index.ts';
import reports from './reports.ts';
import spacebarPing from './spacebar-compat/ping.ts';
import spacebarPolicies from './spacebar-compat/policies.ts';
import store from './store.ts';
import tutorial from './tutorial.ts';
import users from './users/index.ts';
import voice from './voice.ts';
import webhooks from './webhooks.js';

app.use(lockdownMiddleware);
app.use('/auth', auth);
app.use('/connections', instanceMiddleware('VERIFIED_EMAIL_REQUIRED'), connections);

app.get('/incidents/unresolved.json', (_req: Request, res: Response) => {
  return res.status(200).json({
    scheduled_maintenances: [],
    incidents: [],
  });
});

app.get('/scheduled-maintenances/upcoming.json', (_req: Request, res: Response) => {
  return res.status(200).json({
    scheduled_maintenances: [],
  });
});

app.get('/scheduled-maintenances/active.json', (_req: Request, res: Response) => {
  return res.status(200).json({
    scheduled_maintenances: [],
    incidents: [],
  });
});

app.use('/policies', spacebarPolicies);

app.use('/ping', spacebarPing);

app.get('/experiments', (_req: Request, res: Response) => {
  return res.status(200).json({ assignments: [] });
});

app.get('/promotions', (_req: Request, res: Response) => {
  return res.status(200).json([]);
});

function getRelativeTime(date: Date | string): string {
  const now = new Date();
  const past = new Date(date);
  const secondsAgo = Math.floor((now.getTime() - past.getTime()) / 1000);

  if (secondsAgo < 60) return 'just now';

  const minutesAgo = Math.floor(secondsAgo / 60);
  if (minutesAgo < 60) return `${minutesAgo.toString()} minute${minutesAgo === 1 ? '' : 's'} ago`;

  const hoursAgo = Math.floor(minutesAgo / 60);
  if (hoursAgo < 24) return `${hoursAgo.toString()} hour${hoursAgo === 1 ? '' : 's'} ago`;

  const daysAgo = Math.floor(hoursAgo / 24);
  if (daysAgo < 30) return `${daysAgo.toString()} day${daysAgo === 1 ? '' : 's'} ago`;

  const monthsAgo = Math.floor(daysAgo / 30);
  if (monthsAgo < 12) return `${monthsAgo.toString()} month${monthsAgo === 1 ? '' : 's'} ago`;

  const yearsAgo = Math.floor(monthsAgo / 12);
  return `${yearsAgo.toString()} year${yearsAgo === 1 ? '' : 's'} ago`;
}

app.get('/instance_invites', authMiddleware, async (req: Request, res: Response) => {
  const instanceInvites = await prisma.instanceInvite.findMany({
    where: {
      issued_to_userid: req.account.id,
    },
    orderBy: {
      created_at: 'asc',
    },
  });

  if (instanceInvites.length === 0 || ctx.invitesPerUser === 0) {
    return res.status(200).json({
      invites: [],
      max_invites: ctx.invitesPerUser,
    });
  }

  return res.status(200).json({
    max_invites: ctx.invitesPerUser,
    invites: instanceInvites.map((invite, index) => {
      return {
        code: invite.code,
        index: index + 1,
        date: new Date(invite.created_at).toLocaleDateString(),
        timestamp: getRelativeTime(invite.created_at),
        used: invite.used_by_userid != null,
      };
    }),
  });
});

app.get('/applications', (_req: Request, res: Response) => {
  return res.status(200).json([
    {
      id: '333647312157016074',
      name: 'JASON CITRON SIMULATOR 2024 GOTY EDITION',
      icon: 'b542aea677d84898766fb46f3c510665',
      description: 'jasey',
      summary: 'jason boy',
      verify_key: '93661a9eefe452d12f51e129e8d9340e7ca53a770158c0ec7970e701534b7420',
    },
  ]);
});

app.get('/activities', (_req: Request, res: Response) => {
  return res.status(200).json([]);
});

app.get('/game-news', (_req: Request, res: Response) => {
  //const raw = req.query.game_ids;
  //const ids = (Array.isArray(raw) ? raw : raw ? [raw] : []).map(String);

  return res.status(200).json([
    {
      id: '1001',
      game_id: '333647312157016074',
      title: 'Patch 1.0.1: Fixes for Jason Boy',
      description: 'Fixed a bug where Jason was sued. That should not happen.',
      url: 'https://discord.ceo',
      thumbnail: {
        proxy_url:
          'https://bendbulletin.com/wp-content/uploads/sites/10/2025/04/4947d62c4c1e081f82df4f31a4702e44.jpg',
      },
      author: {
        name: 'Jason Maintenance Team | Oldcord',
      },
      type: 'article',
      timestamp: '2026-11-12T08:00:00.000000+00:00',
      flags: 2,
    },
    {
      id: '1001',
      game_id: '333647312157016074',
      title: 'Patch 1.0.1: Fixes for Jason Boy',
      description: 'Fixed a bug where Jason was sued. That should not happen.',
      url: 'https://discord.ceo',
      thumbnail: {
        proxy_url:
          'https://bendbulletin.com/wp-content/uploads/sites/10/2025/04/4947d62c4c1e081f82df4f31a4702e44.jpg',
      },
      author: {
        name: 'Jason Maintenance Team | Oldcord',
      },
      type: 'article',
      timestamp: '2026-11-12T08:00:00.000000+00:00',
      flags: 2,
    },
    {
      id: '1001',
      game_id: '333647312157016074',
      title: 'Patch 1.0.1: Fixes for Jason Boy',
      description: 'Fixed a bug where Jason was sued. That should not happen.',
      url: 'https://discord.ceo',
      thumbnail: {
        proxy_url:
          'https://bendbulletin.com/wp-content/uploads/sites/10/2025/04/4947d62c4c1e081f82df4f31a4702e44.jpg',
      },
      author: {
        name: 'Jason Maintenance Team | Oldcord',
      },
      type: 'article',
      timestamp: '2026-11-12T08:00:00.000000+00:00',
      flags: 2,
    },
    {
      id: '1001',
      game_id: '333647312157016074',
      title: 'Patch 1.0.1: Fixes for Jason Boy',
      description: 'Fixed a bug where Jason was sued. That should not happen.',
      url: 'https://discord.ceo',
      thumbnail: {
        proxy_url:
          'https://bendbulletin.com/wp-content/uploads/sites/10/2025/04/4947d62c4c1e081f82df4f31a4702e44.jpg',
      },
      author: {
        name: 'Jason Maintenance Team | Oldcord',
      },
      type: 'article',
      timestamp: '2026-11-12T08:00:00.000000+00:00',
      flags: 2,
    },
    {
      id: '1001',
      game_id: '333647312157016074',
      title: 'Patch 1.0.1: Fixes for Jason Boy',
      description: 'Fixed a bug where Jason was sued. That should not happen.',
      url: 'https://discord.ceo',
      video: { url: 'https://www.youtube.com/embed/_-2dIuV34cs' },
      thumbnail: {
        proxy_url:
          'https://bendbulletin.com/wp-content/uploads/sites/10/2025/04/4947d62c4c1e081f82df4f31a4702e44.jpg',
      },
      author: {
        name: 'Jason Maintenance Team | Oldcord',
      },
      type: 'video',
      timestamp: '2026-11-12T08:00:00.000000+00:00',
      flags: 4,
    },
  ]);
});

app.get('/applications/detectable', (_req: Request, res: Response) => {
  return res.status(200).json([]);
});

app.get('/games', (_req: Request, res: Response) => {
  return res.status(200).json([]);
});

app.get('/gateway', (req: Request, res: Response) => {
  return res.status(200).json({
    url: generateGatewayURL(req),
  });
});

app.get('/gateway/bot', (req: Request, res: Response) => {
  return res.status(200).json({
    url: generateGatewayURL(req),
    shards: 0,
    session_start_limit: {
      total: 1,
      remaining: 1,
      reset_after: 14400000,
      max_concurrency: 1,
    },
  });
});

app.use('/reports', reports);
app.use('/voice', voice);

app.use(authMiddleware);

app.use('/admin', instanceMiddleware('VERIFIED_EMAIL_REQUIRED'), admin);
app.use('/tutorial', instanceMiddleware('VERIFIED_EMAIL_REQUIRED'), tutorial);
app.use('/hypesquad', instanceMiddleware('VERIFIED_EMAIL_REQUIRED'), hypesquad);
app.use('/users', instanceMiddleware('VERIFIED_EMAIL_REQUIRED'), users);
app.use('/guilds', instanceMiddleware('VERIFIED_EMAIL_REQUIRED'), guilds);
app.use('/channels', instanceMiddleware('VERIFIED_EMAIL_REQUIRED'), channels);
app.use('/gifs', gifs);
app.use('/entitlements', instanceMiddleware('VERIFIED_EMAIL_REQUIRED'), entitlements);
app.use('/activities', instanceMiddleware('VERIFIED_EMAIL_REQUIRED'), activities);
app.use(['/invite', '/invites'], instanceMiddleware('VERIFIED_EMAIL_REQUIRED'), invites);
app.use('/webhooks', instanceMiddleware('VERIFIED_EMAIL_REQUIRED'), webhooks);
app.use('/oauth2', instanceMiddleware('VERIFIED_EMAIL_REQUIRED'), oauth2);
app.use('/store', instanceMiddleware('VERIFIED_EMAIL_REQUIRED'), store);
app.use('/integrations', instanceMiddleware('VERIFIED_EMAIL_REQUIRED'), integrations);

app.use('/track', (_req: Request, res: Response) => {
  return res.status(204).send();
});

app.use('/science', (_req: Request, res: Response) => {
  return res.status(204).send();
});

export default app;
