import { z } from 'zod';

interface Limit {
  min: number;
  max: number;
}

const blank = (v: unknown) => (v === '' || v === null ? undefined : v);
const orEmpty = <T extends z.ZodType>(schema: T) => z.preprocess((v) => v ?? {}, schema);
const clamp = (min: number, max: number) => (n: number) => Math.min(Math.max(n, min), max);
const flag = (fallback: boolean) =>
  z
    .boolean({ error: 'Must be a boolean.' })
    .nullish()
    .transform((v) => v ?? fallback);

const numeric = (v: unknown) =>
  typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)) ? Number(v) : v;

export const buildChannelUpdateRequest = (nameLimit: Limit) => {
  const msg = `Must be between ${nameLimit.min.toString()} and ${nameLimit.max.toString()} characters.`;

  return orEmpty(
    z.object({
      name: z.preprocess(
        blank,
        z
          .string({ error: 'Must be a string.' })
          .min(nameLimit.min, msg)
          .max(nameLimit.max, msg)
          .optional(),
      ),
      icon: z
        .string({ error: 'Must be a string.' })
        .max(1_500_000, 'Image is too large.')
        .nullish(), // null clears it
      position: z
        .preprocess(numeric, z.number({ error: 'Invalid position.' }).int().min(0).max(1000))
        .optional(),
      topic: z
        .string({ error: 'Must be a string.' })
        .max(1024, 'Must be under 1024 characters.')
        .nullish(),
      nsfw: z.boolean({ error: 'Must be a boolean.' }).optional(),
      rate_limit_per_user: z
        .preprocess(
          numeric,
          z.number({ error: 'Must be a number.' }).int().transform(clamp(0, 120)),
        )
        .optional(),
      bitrate: z
        .preprocess(
          numeric,
          z.number({ error: 'Must be a number.' }).int().transform(clamp(8000, 96000)),
        )
        .optional(),
      user_limit: z
        .preprocess(numeric, z.number({ error: 'Must be a number.' }).int().transform(clamp(0, 99)))
        .optional(),
      permission_overwrites: z
        .array(
          z.object({
            id: z.string(),
            type: z.union([z.enum(['role', 'member']), z.literal(0), z.literal(1)]),
            allow: z.number().int().min(0).max(2_147_483_647),
            deny: z.number().int().min(0).max(2_147_483_647),
          }),
        )
        .default([]),
    }),
  );
};

export const ChannelInviteCreateRequest = orEmpty(
  z.object({
    max_age: z.preprocess(
      numeric,
      z
        .number({ error: 'Invalid max_age.' })
        .int()
        .min(0)
        .max(604_800)
        .nullish()
        .transform((v) => v ?? 0),
    ),
    max_uses: z.preprocess(
      numeric,
      z
        .number({ error: 'Invalid max_uses.' })
        .int()
        .min(0)
        .max(100)
        .nullish()
        .transform((v) => v ?? 0),
    ),
    temporary: flag(false),
    xkcdpass: flag(false),
    regenerate: flag(true),
  }),
);

export const ChannelWebhookCreateRequest = orEmpty(
  z.object({
    name: z.preprocess(
      blank,
      z
        .string({ error: 'Must be between 2 and 25 characters.' })
        .min(2, 'Must be between 2 and 25 characters.')
        .max(25, 'Must be between 2 and 25 characters.')
        .default('Captain Hook'),
    ),
  }),
);

export const PERMISSION_TYPE_ERROR = {
  code: 50035,
  message: 'Invalid Form Body',
  errors: {
    type: {
      _errors: [{ code: 'BASE_TYPE_CHOICES', message: 'Value must be one of ("member", "role").' }],
    },
  },
};

const bits = z
  .number({ error: 'Invalid permissions.' })
  .int()
  .min(0)
  .max(2_147_483_647)
  .nullish()
  .transform((v) => v ?? 0);

export const ChannelPermissionOverwriteRequest = orEmpty(
  z.object({
    type: z.preprocess(
      (v) => (v === null ? undefined : v),
      z.enum(['member', 'role']).default('role'),
    ),
    allow: bits,
    deny: bits,
  }),
);

export type ChannelUpdateRequest = z.infer<ReturnType<typeof buildChannelUpdateRequest>>;
export type ChannelInviteCreateRequest = z.infer<typeof ChannelInviteCreateRequest>;
export type ChannelWebhookCreateRequest = z.infer<typeof ChannelWebhookCreateRequest>;
export type ChannelPermissionOverwriteRequest = z.infer<typeof ChannelPermissionOverwriteRequest>;
