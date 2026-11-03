import type { NextFunction, Request, Response } from 'express';
import { Router } from 'express';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import type { ZodType } from 'zod';

import ctx from '../context.ts';
import type { Prisma } from '../generated/prisma/client/client.ts';
import dispatcher from '../helpers/dispatcher.ts';
import errors from '../helpers/errors.ts';
import globalUtils from '../helpers/globalutils.ts';
import { logText } from '../helpers/logger.ts';
import { guildPermissionsMiddleware, validateBody } from '../helpers/middlewares.ts';
import Snowflake from '../helpers/snowflake.ts';
import { prisma } from '../prisma.ts';
import { AuditLogActionType } from '../types/auditlog.ts';
import {
  buildEmojiCreateRequest,
  buildEmojiUpdateRequest,
  type EmojiCreateRequest,
  type EmojiUpdateRequest,
} from '../types/requests/emojiRequests.ts';
import { AuditLogService } from './services/auditLogService.ts';

const router = Router({ mergeParams: true });

//to-do move to use a service

interface StoredEmoji {
  id: string;
  name: string;
  user?: ReturnType<typeof globalUtils.miniUserObject>;
}

const auditReason = (req: Request) =>
  (req.headers['x-audit-log-reason'] as string | undefined) ?? null;

const validateWithNameLimit =
  (build: (limit: { min: number; max: number }) => ZodType) =>
  (req: Request, res: Response, next: NextFunction): void => {
    const limit = ctx.config?.limits.emoji_name;

    if (!limit) {
      logText('Failed to get configured limits for emoji routes', 'error');
      res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      return;
    }

    validateBody(build(limit))(req, res, next);
  };

const toClientEmojis = (emojis: StoredEmoji[]) =>
  emojis.map((e) => ({
    ...e,
    roles: [],
    require_colons: true,
    managed: false,
    allNamesString: `:${e.name}:`,
  }));

async function saveEmojis(guildId: string, emojis: StoredEmoji[]) {
  await prisma.guild.update({
    where: { id: guildId },
    data: { custom_emojis: emojis as unknown as Prisma.InputJsonValue },
  });
}

async function dispatchEmojisUpdate(guildId: string, emojis: StoredEmoji[]) {
  await dispatcher.dispatchEventInGuild(guildId, 'GUILD_EMOJIS_UPDATE', {
    guild_id: guildId,
    emojis: toClientEmojis(emojis),
    guild_hashes: {
      version: 1,
      roles: { hash: 'placeholder', omitted: false },
      metadata: { hash: 'placeholder2', omitted: false },
      channels: { hash: 'placeholder3', omitted: false },
    },
  });
}

router.get('/', guildPermissionsMiddleware('MANAGE_EMOJIS'), (req: Request, res: Response) => {
  try {
    return res.status(200).json(req.guild.emojis);
  } catch (error) {
    logText(error, 'error');

    return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
  }
});

router.post(
  '/',
  guildPermissionsMiddleware('MANAGE_EMOJIS'),
  validateWithNameLimit(buildEmojiCreateRequest),
  async (req: Request, res: Response) => {
    try {
      const account = req.account;
      const guild = req.guild;
      const { name, image } = req.body as EmojiCreateRequest;

      const perGuildLimit = ctx.config?.limits.emojis_per_guild;

      if (!perGuildLimit) {
        return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
      }

      const emojis: StoredEmoji[] = guild.emojis as StoredEmoji[];

      if (emojis.length >= perGuildLimit.max) {
        return res.status(404).json({
          code: 404,
          message: `Maximum emojis per guild exceeded (${perGuildLimit.max.toString()})`,
        });
      }

      const emoji_id = Snowflake.generate();
      const dir = './www_dynamic/emojis';
      const filePath = `${dir}/${emoji_id}.${image.extension}`;

      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }

      writeFileSync(filePath, Buffer.from(image.data, 'base64'));

      const newEmoji: StoredEmoji = {
        id: emoji_id,
        name,
        user: globalUtils.miniUserObject(account),
      };
      const updatedEmojis = [...emojis, newEmoji];

      try {
        await saveEmojis(guild.id, updatedEmojis);
      } catch (error) {
        rmSync(filePath, { force: true }); // don't leave an orphaned file behind
        throw error;
      }

      await AuditLogService.insertEntry(
        guild.id,
        account.id,
        emoji_id,
        AuditLogActionType.EMOJI_CREATE,
        auditReason(req),
        [{ key: 'name', new_value: name }],
        {},
      );

      await dispatchEmojisUpdate(guild.id, updatedEmojis);

      return res.status(201).json({
        allNamesString: `:${name}:`,
        guild_id: guild.id,
        id: emoji_id,
        managed: false,
        name,
        require_colons: true,
        roles: [],
        user: newEmoji.user,
      });
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.patch(
  '/:emoji',
  guildPermissionsMiddleware('MANAGE_EMOJIS'),
  validateWithNameLimit(buildEmojiUpdateRequest),
  async (req: Request, res: Response) => {
    try {
      const guild = req.guild;
      const emoji_id = req.params.emoji as string;
      const { name } = req.body as EmojiUpdateRequest;

      const emojis: StoredEmoji[] = guild.emojis as StoredEmoji[];
      const emoji = emojis.find((x) => x.id === emoji_id);

      if (!emoji) {
        return res.status(404).json(errors.response_404.UNKNOWN_EMOJI);
      }

      const updatedEmojis = emojis.map((e) => (e.id === emoji_id ? { ...e, name } : e));

      await saveEmojis(guild.id, updatedEmojis);

      if (name !== emoji.name) {
        await AuditLogService.insertEntry(
          guild.id,
          req.account.id,
          emoji.id,
          AuditLogActionType.EMOJI_UPDATE,
          auditReason(req),
          [{ key: 'name', old_value: emoji.name, new_value: name }],
          {},
        );
      }

      await dispatchEmojisUpdate(guild.id, updatedEmojis);

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

router.delete(
  '/:emoji',
  guildPermissionsMiddleware('MANAGE_EMOJIS'),
  async (req: Request, res: Response) => {
    try {
      const guild = req.guild;
      const emoji_id = req.params.emoji as string;

      const emojis: StoredEmoji[] = guild.emojis as StoredEmoji[];
      const emojiToDelete = emojis.find((x) => x.id === emoji_id);

      if (!emojiToDelete) {
        return res.status(404).json(errors.response_404.UNKNOWN_EMOJI);
      }

      const remaining = emojis.filter((x) => x.id !== emoji_id);

      await saveEmojis(guild.id, remaining);

      await AuditLogService.insertEntry(
        guild.id,
        req.account.id,
        emoji_id,
        AuditLogActionType.EMOJI_DELETE,
        auditReason(req),
        [{ key: 'name', old_value: emojiToDelete.name }],
        {},
      );

      await dispatchEmojisUpdate(guild.id, remaining);

      return res.status(204).send();
    } catch (error) {
      logText(error, 'error');

      return res.status(500).json(errors.response_500.INTERNAL_SERVER_ERROR);
    }
  },
);

export default router;
