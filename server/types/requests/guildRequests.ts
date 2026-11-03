// types/requests/guildRequests.ts
import { z } from 'zod';

import { ChannelType } from '../../types/channel.ts';

interface Limit {
  min: number;
  max: number;
}

const snowflake = z.string({ error: 'Invalid ID.' }).regex(/^\d{1,24}$/, 'Invalid ID.');
const nullableSnowflake = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
  snowflake.nullish(),
);

const blank = (v: unknown) => (v === '' || v === null ? undefined : v);
const orEmpty = <T extends z.ZodType>(schema: T) => z.preprocess((v) => v ?? {}, schema);
const image = z.string({ error: 'Must be a string.' }).max(1_500_000, 'Image is too large.');

const guildName = (l: Limit) => {
  const msg = `Must be between ${l.min.toString()} and ${l.max.toString()} in length.`;

  return z.string({ error: 'This field is required.' }).min(l.min, msg).max(l.max, msg);
};

export const buildGuildCreateRequest = (nameLimit: Limit) =>
  z.object({
    name: guildName(nameLimit),
    region: z.preprocess(
      blank,
      z.string({ error: 'Must be a string.' }).max(32).default('everything'),
    ),
    icon: image.nullish(),
  });

export const buildGuildUpdateRequest = (nameLimit: Limit) =>
  z.object({
    name: z.preprocess(blank, guildName(nameLimit).optional()),
    region: z.preprocess(blank, z.string({ error: 'Must be a string.' }).max(32).optional()),
    owner_id: z.preprocess(blank, snowflake.optional()),
    afk_channel_id: snowflake.nullish(),
    afk_timeout: z.number({ error: 'Invalid timeout.' }).int().min(60).max(3600).optional(),
    icon: image.nullish(),
    splash: image.nullish(),
    banner: image.nullish(),
    system_channel_id: snowflake.nullish(),
    default_message_notifications: z
      .number({ error: 'Must be between 0 and 3.' })
      .int('Must be between 0 and 3.')
      .min(0, 'Must be between 0 and 3.')
      .max(3, 'Must be between 0 and 3.')
      .optional(),
    verification_level: z
      .number({ error: 'Must be between 0 and 4.' })
      .int('Must be between 0 and 4.')
      .min(0, 'Must be between 0 and 4.')
      .max(4, 'Must be between 0 and 4.')
      .optional(),
    explicit_content_filter: z
      .number({ error: 'Must be between 0 and 2.' })
      .int('Must be between 0 and 2.')
      .min(0, 'Must be between 0 and 2.')
      .max(2, 'Must be between 0 and 2.')
      .optional(),
  });

export const GuildDeleteRequest = orEmpty(
  z.object({
    code: z.preprocess(
      blank,
      z
        .string({ error: 'Invalid code.' })
        .trim()
        .regex(/^\d{6}$/, 'Invalid code.')
        .optional(),
    ),
  }),
);

export const PruneDays = z.coerce
  .number({ error: 'Must be between 1 and 30.' })
  .int()
  .min(1, 'Must be between 1 and 30.')
  .max(30, 'Must be between 1 and 30.');

export const GuildWidgetUpdateRequest = orEmpty(
  z.object({
    channel_id: nullableSnowflake,
    enabled: z.boolean({ error: 'Must be a boolean.' }).optional(),
  }),
);

const CHANNEL_TYPE_ERROR = 'Invalid channel type (Must be one of 0, 2, 4, 5)';

export const buildChannelCreateRequest = (nameLimit: Limit) => {
  const msg = `Must be between ${nameLimit.min.toString()} and ${nameLimit.max.toString()} characters.`;

  return z.object({
    name: z
      .string({ error: 'This field is required.' })
      .min(nameLimit.min, msg)
      .max(nameLimit.max, msg)
      .transform((s) => s.replace(/ /g, '-')),
    type: z.union(
      [
        z.enum(['text', 'voice']),
        z.literal(ChannelType.TEXT),
        z.literal(ChannelType.VOICE),
        z.literal(ChannelType.CATEGORY),
        z.literal(ChannelType.NEWS),
      ],
      { error: CHANNEL_TYPE_ERROR },
    ),
    parent_id: snowflake.nullish(),
    permission_overwrites: z
      .array(
        z.object({
          id: snowflake,
          type: z.union([z.enum(['role', 'member']), z.literal(0), z.literal(1)]),
          allow: z.number().int().min(0).max(2147483647),
          deny: z.number().int().min(0).max(2147483647),
        }),
      )
      .max(100, 'Too many permission overwrites.')
      .default([]),
  });
};

export const ChannelPositionsUpdateRequest = z
  .array(
    z.object({
      id: snowflake,
      position: z.number({ error: 'Invalid position.' }).int().min(0).max(1000).optional(),
      parent_id: snowflake.nullish(),
    }),
    { error: 'Bad payload' },
  )
  .min(1)
  .max(500)
  .refine(
    (items) => new Set(items.map((i) => i.id)).size === items.length,
    'Duplicate channel IDs.',
  );

export const VanityUrlUpdateRequest = orEmpty(
  z.object({
    code: z.preprocess(
      (v) => (v === '' ? null : v),
      z
        .string({ error: 'Vanity URL is taken or invalid.' })
        .regex(/^[a-zA-Z0-9-]{2,32}$/, 'Vanity URL is taken or invalid.')
        .nullish(),
    ),
  }),
);

export type GuildCreateRequest = z.infer<ReturnType<typeof buildGuildCreateRequest>>;
export type GuildUpdateRequest = z.infer<ReturnType<typeof buildGuildUpdateRequest>>;
export type GuildDeleteRequest = z.infer<typeof GuildDeleteRequest>;
export type GuildWidgetUpdateRequest = z.infer<typeof GuildWidgetUpdateRequest>;
export type ChannelCreateRequest = z.infer<ReturnType<typeof buildChannelCreateRequest>>;
export type ChannelPositionsUpdateRequest = z.infer<typeof ChannelPositionsUpdateRequest>;
export type VanityUrlUpdateRequest = z.infer<typeof VanityUrlUpdateRequest>;
