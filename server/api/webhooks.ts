import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';
import { copyFileSync, mkdirSync, promises } from 'fs';
import { lookup } from 'node:dns/promises';
import { constants } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import { isIP } from 'node:net';

import { events } from '../bus/publish.ts';
import ctx from '../context.ts';
import type { EmbedObject } from '../helpers/embedder.ts';
import errors from '../helpers/errors.ts';
import globalUtils from '../helpers/globalutils.ts';
import { logText } from '../helpers/logger.ts';
import md5 from '../helpers/md5.ts';
import { authMiddleware, validateBody, webhookMiddleware } from '../helpers/middlewares.ts';
import permissions from '../helpers/permissions.ts';
import Snowflake from '../helpers/snowflake.ts';
import { prisma } from '../prisma.ts';
import { AuditLogActionType, type AuditLogChange } from '../types/auditlog.ts';
import type { Embed } from '../types/embed.ts';
import {
  buildGiteaWebhookRequest,
  type GiteaWebhookRequest,
  toRichEmbed,
} from '../types/requests/giteaWebhookRequest.ts';
import {
  GITHUB_EVENT_SCHEMAS,
  type GithubForkPayload,
  type GithubIssueCommentPayload,
  type GithubIssuePayload,
  type GithubPullRequestPayload,
  type GithubPushPayload,
  type GithubStarPayload,
  type WebhookEmbedInput,
  type WebhookExecuteRequest,
  WebhookExecuteRequest as WebhookExecuteSchema,
  type WebhookUpdateRequest,
  WebhookUpdateRequest as WebhookUpdateSchema,
} from '../types/requests/webhookRequests.ts';
import { AuditLogService } from './services/auditLogService.ts';
import { ChannelService } from './services/channelService.ts';
import { GuildService } from './services/guildService.ts';
import { MessageService } from './services/messageService.ts';
import { WebhookService } from './services/webhookService.ts';

const router = Router({ mergeParams: true });
const auditReason = (req: Request) =>
  (req.headers['x-audit-log-reason'] as string | undefined) ?? null;

async function webhookManageMiddleware(req: Request, res: Response, next: NextFunction) {
  try {
    const guild = await GuildService.getById(req.webhook.guild_id);

    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (!guild) {
      res.status(404).json(errors.response_404.UNKNOWN_GUILD);
      return;
    }

    const allowed =
      guild.owner_id === req.account.id ||
      (await permissions.hasGuildPermissionTo(guild.id, req.account.id, 'MANAGE_WEBHOOKS'));

    if (!allowed) {
      res.status(403).json(errors.response_403.MISSING_PERMISSIONS);
      return;
    }

    req.guild = guild;
    next();
  } catch (error) {
    logText(error, 'error');

    res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
}

// The token in the URL is the only secret protecting the execute routes
function webhookTokenMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (req.webhook.token !== req.params.webhooktoken) {
    res.status(404).json(errors.response_404.UNKNOWN_WEBHOOK);
    return;
  }

  next();
}

const AVATAR_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

const MAX_AVATAR_BYTES = 2 * 1024 * 1024;

function isPrivateAddress(ip: string): boolean {
  if (ip.includes(':')) {
    const v6 = ip.toLowerCase();

    return (
      v6 === '::1' ||
      v6 === '::' ||
      v6.startsWith('fc') ||
      v6.startsWith('fd') ||
      v6.startsWith('fe80') ||
      v6.startsWith('::ffff:')
    );
  }

  const [a = 0, b = 0] = ip.split('.').map(Number);

  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

async function downloadAvatar(
  rawUrl: string,
): Promise<{ buffer: Buffer; extension: string } | null> {
  const url = new URL(rawUrl);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });

  if (addresses.some((a) => isPrivateAddress(a.address))) {
    return null;
  }

  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) });

  if (!response.ok) {
    return null;
  }

  const type =
    (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const extension = AVATAR_TYPES[type];

  if (!extension) {
    return null;
  }

  if (Number(response.headers.get('content-length') ?? 0) > MAX_AVATAR_BYTES) {
    return null;
  }

  const buffer = Buffer.from(await response.arrayBuffer());

  return buffer.length > MAX_AVATAR_BYTES ? null : { buffer, extension };
}

const proxyUrl = (url?: string | null) => (url ? `/proxy/${encodeURIComponent(url)}` : null);

function buildEmbeds(input: WebhookEmbedInput[]): Embed[] {
  return input.map((embed) => {
    const embedObj: Embed = { type: 'rich', color: embed.color ?? 7506394 };

    if (embed.title) embedObj.title = embed.title;
    if (embed.description) embedObj.description = embed.description;
    if (embed.url) embedObj.url = embed.url;
    if (embed.timestamp) embedObj.timestamp = embed.timestamp;

    if (embed.author) {
      const icon = proxyUrl(embed.author.icon_url);

      embedObj.author = {
        name: embed.author.name ?? null,
        url: embed.author.url ?? null,
        icon_url: icon,
        proxy_icon_url: icon,
      };
    }

    const thumb = proxyUrl(embed.thumbnail?.url);

    if (thumb) embedObj.thumbnail = { url: thumb, proxy_url: thumb };

    const img = proxyUrl(embed.image?.url);

    if (img) embedObj.image = { url: img, proxy_url: img };

    if (embed.footer) {
      const footerIcon = proxyUrl(embed.footer.icon_url);

      embedObj.footer = {
        text: embed.footer.text ?? null,
        icon_url: footerIcon,
        proxy_icon_url: footerIcon,
      };
    }

    if (embed.fields && embed.fields.length > 0) {
      embedObj.fields = embed.fields.map((f) => ({
        name: f.name ?? '',
        value: f.value ?? '',
        inline: !!f.inline,
      }));
    }

    return embedObj;
  });
}

router.patch(
  '/:webhookid',
  authMiddleware,
  webhookMiddleware,
  webhookManageMiddleware,
  validateBody(WebhookUpdateSchema, { channel_id: errors.response_404.UNKNOWN_CHANNEL }),
  async (req: Request, res: Response) => {
    try {
      const webhook = req.webhook;
      const guild = req.guild;
      const { channel_id, name, avatar } = req.body as WebhookUpdateRequest;

      // the target channel must belong to the webhook's own guild
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (channel_id !== undefined && !guild.channels.some((c) => c.id === channel_id)) {
        return res.status(404).json(errors.response_404.UNKNOWN_CHANNEL);
      }

      const tryUpdate = await WebhookService.updateWebhook(
        webhook.id,
        channel_id,
        name,
        avatar ?? null,
      );

      if (!tryUpdate) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      const candidates = [
        { key: 'name', oldValue: webhook.name, newValue: tryUpdate.name },
        { key: 'channel_id', oldValue: webhook.channel_id, newValue: tryUpdate.channel_id },
        { key: 'avatar_hash', oldValue: webhook.avatar, newValue: tryUpdate.avatar },
      ];

      const auditChanges: AuditLogChange[] = [];

      for (const { key, oldValue, newValue } of candidates) {
        if (newValue !== oldValue) {
          auditChanges.push({ key, old_value: oldValue, new_value: newValue });
        }
      }

      if (auditChanges.length > 0) {
        await AuditLogService.insertEntry(
          webhook.guild_id,
          req.account.id,
          webhook.id,
          AuditLogActionType.WEBHOOK_UPDATE,
          auditReason(req),
          auditChanges,
          {},
        );
      }

      return res.status(200).json(tryUpdate);
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.delete(
  '/:webhookid',
  authMiddleware,
  webhookMiddleware,
  webhookManageMiddleware,
  async (req: Request, res: Response) => {
    try {
      const webhook = req.webhook;

      await WebhookService.deleteWebhook(webhook.id);

      await AuditLogService.insertEntry(
        webhook.guild_id,
        req.account.id,
        webhook.id,
        AuditLogActionType.WEBHOOK_DELETE,
        auditReason(req),
        [
          { key: 'name', old_value: webhook.name },
          { key: 'channel_id', old_value: webhook.channel_id },
          { key: 'avatar_hash', old_value: webhook.avatar },
        ],
        {},
      );

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.post(
  '/:webhookid/:webhooktoken',
  webhookMiddleware,
  webhookTokenMiddleware,
  validateBody(WebhookExecuteSchema),
  async (req: Request, res: Response) => {
    try {
      const webhook = req.webhook;
      const body = req.body as WebhookExecuteRequest;

      const channel = await ChannelService.getChannelById(webhook.channel_id); //to-do: this better

      if (!channel) {
        return res.status(404).json(errors.response_404.UNKNOWN_CHANNEL);
      }

      if (req.headers['X-Gitea-Event']) {
        return await handleGiteaWebhook(req, res);
      }

      const override: { username: string | null; avatar_url: string | null } = {
        username: body.username ?? null,
        avatar_url: null,
      };
      let create_override = override.username !== null;

      if (body.avatar_url) {
        create_override = true;

        try {
          const avatar = await downloadAvatar(body.avatar_url);

          if (avatar) {
            const nameHash = md5(globalUtils.generateString(30));
            const dir = `./www_dynamic/avatars/${webhook.id}`;

            mkdirSync(dir, { recursive: true });
            await promises.writeFile(`${dir}/${nameHash}.${avatar.extension}`, avatar.buffer);

            override.avatar_url = nameHash; //to-do: use the uploadService
          }
        } catch (error) {
          logText(error, 'error');
        }
      }

      const override_id = Snowflake.generate();
      const embeds = buildEmbeds((body.embeds ?? []).slice(0, 10));
      const displayName = override.username ?? webhook.name ?? 'Captain Hook';

      const createMessage = await MessageService.createMessage(
        channel.guild_id ?? null,
        channel.id,
        create_override ? `WEBHOOK_${webhook.id}_${override_id}` : `WEBHOOK_${webhook.id}`,
        body.content ?? '',
        body.nonce !== null && body.nonce !== undefined ? String(body.nonce) : '',
        [],
        body.tts ?? false,
        { mention_everyone: false, mentions: [], mention_roles: [] },
        embeds as EmbedObject[],
      );

      if (!createMessage) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      if (create_override) {
        const tryCreateOverride = await WebhookService.createWebhookOverride(
          webhook.id,
          override_id,
          displayName,
          override.avatar_url,
        );

        if (!tryCreateOverride) {
          return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
        }

        createMessage.author.username = displayName;
        createMessage.author.avatar = override.avatar_url;
      }

      await events.toChannel(webhook.guild_id, channel.id, 'MESSAGE_CREATE', createMessage);

      void MessageService.attachLinkEmbeds(createMessage, webhook.guild_id);

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 3)}...` : s);
const githubAuthor = (sender: GithubStarPayload['sender']) => ({
  name: sender.login,
  url: sender.html_url,
  icon_url: sender.avatar_url,
  proxy_icon_url: sender.avatar_url,
});

function handleGithubPush(body: GithubPushPayload): Embed[] {
  if (body.commits.length === 0) return [];

  const repo = body.repository;
  const branch = body.ref.replace('refs/heads/', '');
  const commitCount = body.commits.length;
  const description = body.commits
    .map((commit) => {
      const shortHash = commit.id.slice(0, 7);
      const commitUrl = `${repo.html_url}/commit/${commit.id}`;
      const cleanMessage = (commit.message.split('\n')[0] ?? '').replace(/`/g, '\\`');

      return `[\`${shortHash}\`](${commitUrl}) ${cleanMessage} - ${commit.author.username ?? commit.author.name ?? 'unknown'}`;
    })
    .join('\n');

  const firstCommit = body.commits[0];
  const finalUrl =
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    commitCount === 1 && firstCommit
      ? `${repo.html_url}/commit/${firstCommit.id}`
      : `${repo.html_url}/compare/${body.before.slice(0, 7)}...${body.after.slice(0, 7)}`;

  return [
    {
      type: 'rich',
      color: 7506394,
      title: clip(`[${repo.name}:${branch}] ${commitCount.toString()} new commit(s)`, 256),
      url: finalUrl,
      description: clip(description, 4096),
      author: githubAuthor(body.sender),
    },
  ];
}

function handleGithubStar(body: GithubStarPayload): Embed[] {
  return [
    {
      type: 'rich',
      color: 16769024,
      description: `**${body.sender.login}** starred [${body.repository.full_name}](${body.repository.html_url})`,
      author: githubAuthor(body.sender),
    },
  ];
}

function handleGithubIssueComment(body: GithubIssueCommentPayload): Embed[] {
  return [
    {
      type: 'rich',
      color: 7506394,
      title: clip(
        `[${body.repository.full_name}] New comment on issue #${body.issue.number.toString()}: ${body.issue.title}`,
        256,
      ),
      url: body.comment.html_url,
      description: clip(body.comment.body, 500),
      author: githubAuthor(body.sender),
    },
  ];
}

function handleGithubIssue(body: GithubIssuePayload): Embed[] {
  const { action, issue } = body;

  return [
    {
      type: 'rich',
      color: action === 'opened' ? 44413 : 15024238,
      title: clip(
        `[${body.repository.full_name}] Issue ${action}: #${issue.number.toString()} ${issue.title}`,
        256,
      ),
      url: issue.html_url,
      description: action === 'opened' && issue.body ? clip(issue.body, 4096) : undefined,
      author: githubAuthor(body.sender),
    },
  ];
}

function handleGithubPullRequest(body: GithubPullRequestPayload): Embed[] {
  const { action, pull_request: pr } = body;

  return [
    {
      type: 'rich',
      color: action === 'opened' ? 44413 : 7506394,
      title: clip(
        `[${body.repository.full_name}] Pull request ${action}: #${pr.number.toString()} ${pr.title}`,
        256,
      ),
      url: pr.html_url,
      description: action === 'opened' && pr.body ? clip(pr.body, 4096) : undefined,
      author: githubAuthor(body.sender),
    },
  ];
}

function handleGithubFork(body: GithubForkPayload): Embed[] {
  const { forkee } = body;

  return [
    {
      type: 'rich',
      color: 7506394,
      description: `**${body.sender.login}** forked [${body.repository.full_name}](${body.repository.html_url}) to [${forkee.full_name}](${forkee.html_url})`,
      author: githubAuthor(body.sender),
    },
  ];
}

const validateGitea = (req: Request, res: Response, next: NextFunction): void => {
  const max = ctx.config?.limits.embeds.max;

  if (!max) {
    logText('Failed to get configured limits for embeds', 'error');
    res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    return;
  }

  validateBody(buildGiteaWebhookRequest(max))(req, res, next);
};

const requireGiteaEvent = (req: Request, res: Response, next: NextFunction): void => {
  if (!req.headers['x-gitea-event']) {
    res.status(204).send();
    return;
  }
  next();
};

async function ensureGiteaAvatar(webhookId: string) {
  const dir = `./www_dynamic/avatars/${webhookId}`;

  await mkdir(dir, { recursive: true });
  await copyFile('./www_static/assets/misc/gitea.png', `${dir}/gitea.png`, constants.COPYFILE_EXCL)
    // eslint-disable-next-line @typescript-eslint/use-unknown-in-catch-callback-variable
    .catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'EEXIST') throw e;
    });
}

async function handleGiteaWebhook(req: Request, res: Response) {
  try {
    const webhook = req.webhook;

    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (!webhook) {
      return res.status(404).json(errors.response_404.UNKNOWN_WEBHOOK);
    }

    if (req.params.token !== webhook.token) {
      return res.status(401).json(errors.response_401.UNAUTHORIZED);
    }

    const { content, nonce, tts, embeds } = req.body as GiteaWebhookRequest;
    const override = { username: 'Gitea', avatar_url: 'gitea' };
    const overrideId = Snowflake.generate();

    await ensureGiteaAvatar(webhook.id);

    // override first, so a message never exists without its override
    await prisma.webhookOverride.create({
      data: {
        id: webhook.id,
        override_id: overrideId,
        username: override.username,
        avatar_url: override.avatar_url,
      },
    });

    const message = await MessageService.createMessage(
      webhook.guild_id,
      webhook.channel_id,
      `WEBHOOK_${webhook.id}_${overrideId}`,
      content,
      nonce,
      [],
      tts,
      {
        mention_everyone: false,
        mention_roles: [],
        mentions: [],
      },
      embeds.map(toRichEmbed) as EmbedObject[],
    );

    if (!message) {
      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }

    message.author.username = override.username;
    message.author.avatar = override.avatar_url;

    await events.toChannel(webhook.guild_id, webhook.channel_id, 'MESSAGE_CREATE', message);

    void MessageService.attachLinkEmbeds(message, webhook.guild_id);

    return res.status(204).send();
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
}

router.post(
  '/:webhookid/:token/gitea',
  requireGiteaEvent,
  webhookMiddleware,
  validateGitea,
  handleGiteaWebhook,
);

router.post(
  '/:webhookid/:webhooktoken/github',
  webhookMiddleware,
  webhookTokenMiddleware,
  async (req: Request, res: Response) => {
    try {
      const webhook = req.webhook;
      const event = req.headers['x-github-event'];

      if (typeof event !== 'string' || !Object.hasOwn(GITHUB_EVENT_SCHEMAS, event)) {
        logText(`Unhandled GitHub event: ${String(event)}`, 'warn');

        return res.status(204).send();
      }

      const parsed = GITHUB_EVENT_SCHEMAS[event as keyof typeof GITHUB_EVENT_SCHEMAS].safeParse(
        req.body,
      );

      if (!parsed.success) {
        return res.status(400).json({ code: 400, message: 'Invalid GitHub payload.' });
      }

      const data = parsed.data;
      let embeds: Embed[];

      switch (event) {
        case 'push':
          embeds = handleGithubPush(data as GithubPushPayload);
          break;
        case 'issues':
          embeds = handleGithubIssue(data as GithubIssuePayload);
          break;
        case 'issue_comment':
          embeds = handleGithubIssueComment(data as GithubIssueCommentPayload);
          break;
        case 'pull_request':
          embeds = handleGithubPullRequest(data as GithubPullRequestPayload);
          break;
        case 'watch':
          embeds = handleGithubStar(data);
          break;
        default:
          embeds = handleGithubFork(data as GithubForkPayload);
      }

      if (embeds.length === 0) {
        return res.status(204).send();
      }

      const override = { username: 'GitHub', avatar_url: 'github' };
      const avatarDir = `./www_dynamic/avatars/${webhook.id}`;

      mkdirSync(avatarDir, { recursive: true });

      try {
        copyFileSync('./www_static/assets/misc/github.png', `${avatarDir}/github.png`, 1); // COPYFILE_EXCL
      } catch {
        // already copied
      }

      const override_id = Snowflake.generate();

      const createMessage = await MessageService.createMessage(
        webhook.guild_id,
        webhook.channel_id,
        `WEBHOOK_${webhook.id}_${override_id}`,
        '',
        '',
        [],
        false,
        { mention_everyone: false, mentions: [], mention_roles: [] },
        embeds as EmbedObject[],
      );

      if (!createMessage) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      const tryCreateOverride = await WebhookService.createWebhookOverride(
        webhook.id,
        override_id,
        override.username,
        override.avatar_url,
      );

      if (!tryCreateOverride) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      createMessage.author.username = override.username;
      createMessage.author.avatar = override.avatar_url;

      await events.toChannel(webhook.guild_id, webhook.channel_id, 'MESSAGE_CREATE', createMessage);

      void MessageService.attachLinkEmbeds(createMessage, webhook.guild_id);

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

export default router;
