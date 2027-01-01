import { z } from 'zod';

const snowflake = z.string({ error: 'Must be a string.' }).regex(/^\d{1,24}$/, 'Invalid user ID.');

const rateLimitEntry = z.object({
  timeFrame: z.number().int().positive(),
  maxPerTimeFrame: z.number().int().positive(),
});

const secret = z.string().trim().min(16, 'Must be at least 16 characters.').max(256);

export const lockdownSettings = z.object({
  enabled: z.boolean(),
  block_registrations: z.boolean(),
  ratelimit_divisor: z.number().int().min(1).max(100),
  slowdown_ms: z.number().int().min(0).max(10000),
});

export const AdminSettingsUpdateRequest = z.object({
  token_secret: secret.optional(),
  ack_secret: secret.optional(),
  default_client_build: z.string().trim().min(1).max(64).optional(),
  require_release_date_cookie: z.boolean().optional(),
  trusted_users: z.array(snowflake).max(500).optional(),
  instance: z
    .object({
      name: z.string().trim().min(1).max(100).optional(),
      description: z.string().max(500).optional(),
      flags: z.array(z.string().max(64)).max(100).optional(),
    })
    .optional(),
  limits: z
    .object({
      username: z
        .object({
          min: z.number().int().min(1).max(256),
          max: z.number().int().min(1).max(256),
        })
        .refine((u) => u.min <= u.max, 'min must not be greater than max')
        .optional(),
    })
    .optional(),
  ratelimit_config: z
    .object({ enabled: z.boolean().optional() })
    .catchall(rateLimitEntry)
    .optional(),
  lockdown: lockdownSettings.optional(),
});

export type AdminSettingsUpdateRequest = z.infer<typeof AdminSettingsUpdateRequest>;

export const AdminLockdownUpdateRequest = lockdownSettings;

export type AdminLockdownUpdateRequest = z.infer<typeof AdminLockdownUpdateRequest>;
