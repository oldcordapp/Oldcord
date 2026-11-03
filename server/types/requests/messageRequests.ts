import { z } from 'zod';

interface Limit {
  min: number;
  max: number;
}

const snowflake = z.string({ error: 'Invalid ID.' }).regex(/^\d{1,24}$/, 'Invalid ID.');
const orEmpty = <T extends z.ZodType>(schema: T) => z.preprocess((v) => v ?? {}, schema);

const boolish = (v: unknown) => (v === 'true' ? true : v === 'false' ? false : v);

const httpUrl = z
  .string({ error: 'Must be a string.' })
  .max(2048, 'Must be under 2048 characters.')
  .regex(/^https?:\/\//i, 'Must be an http or https URL.');

const dimension = z.number().int().min(0).max(10_000).nullish();
const EmbedMedia = z.object({ url: httpUrl.nullish(), width: dimension, height: dimension });

export const MessageEmbed = z.object({
  color: z.number().int().min(0).max(0xffffff).nullish(),
  title: z.string().max(256).nullish(),
  description: z.string().max(4096).nullish(),
  url: httpUrl.nullish(),
  timestamp: z
    .string()
    .max(64)
    .refine((s) => !Number.isNaN(Date.parse(s)), 'Invalid timestamp.')
    .nullish(),
  author: z
    .object({
      name: z.string().max(256).nullish(),
      url: httpUrl.nullish(),
      icon_url: httpUrl.nullish(),
    })
    .nullish(),
  thumbnail: EmbedMedia.nullish(),
  image: EmbedMedia.nullish(),
  footer: z.object({ text: z.string().max(2048).nullish(), icon_url: httpUrl.nullish() }).nullish(),
  fields: z
    .array(
      z.object({
        name: z.string().max(256).nullish(),
        value: z.string().max(1024).nullish(),
        inline: z.boolean().nullish(),
      }),
    )
    .max(25, 'Too many fields.')
    .nullish(),
});

const content = (limit: Limit, required: boolean) => {
  const msg = `Must be between ${limit.min.toString()} and ${limit.max.toString()} characters.`;
  const minLength = required ? Math.max(limit.min, 1) : limit.min;

  return z
    .string({ error: required ? 'This field is required.' : 'Must be a string.' })
    .trim()
    .max(limit.max, msg)
    .refine((s) => (required || s.length > 0 ? s.length >= minLength : true), msg);
};

export const buildMessageCreateRequest = (limit: Limit) =>
  orEmpty(
    z.object({
      content: content(limit, false)
        .nullish()
        .transform((v) => v ?? ''),
      nonce: z
        .union([z.string().max(64), z.number()], { error: 'Invalid nonce.' })
        .nullish()
        .transform((v) => (v === null || v === undefined ? null : String(v))),
      tts: z
        .preprocess(boolish, z.boolean({ error: 'Must be a boolean.' }).nullish())
        .transform((v) => v ?? false),
      embeds: z
        .array(MessageEmbed, { error: 'Must be an array.' })
        .max(100, 'Too many embeds.')
        .nullish()
        .transform((v) => v ?? []),
    }),
  );

export const buildMessageUpdateRequest = (limit: Limit) =>
  orEmpty(z.object({ content: content(limit, true) }));

export const MessageBulkDeleteRequest = orEmpty(
  z.object({
    message_ids: z
      .array(snowflake, { error: 'Invalid message IDs.' })
      .min(2)
      .max(100)
      .refine((ids) => new Set(ids).size === ids.length, 'Duplicate message IDs.'),
  }),
);

export const MessageAckRequest = orEmpty(
  z.object({
    manual: z
      .unknown()
      .transform((v) => v === true)
      .optional(),
    token: z.string().nullish().optional(),
  }),
);

export type MessageEmbedInput = z.infer<typeof MessageEmbed>;
export type MessageCreateRequest = z.infer<ReturnType<typeof buildMessageCreateRequest>>;
export type MessageUpdateRequest = z.infer<ReturnType<typeof buildMessageUpdateRequest>>;
export type MessageBulkDeleteRequest = z.infer<typeof MessageBulkDeleteRequest>;
export type MessageAckRequest = z.infer<typeof MessageAckRequest>;
