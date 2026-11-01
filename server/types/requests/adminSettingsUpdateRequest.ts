import { z } from 'zod';

const snowflake = z.string({ error: 'Must be a string.' }).regex(/^\d{1,24}$/, 'Invalid user ID.');

const rateLimitEntry = z.object({
  timeFrame: z.number().int().positive(),
  maxPerTimeFrame: z.number().int().positive(),
});

export const AdminSettingsUpdateRequest = z.object({
  default_client_build: z.string().trim().min(1).max(64).optional(),
  require_release_date_cookie: z.boolean().optional(),
  trusted_users: z.array(snowflake).max(500).optional(),
  instance: z.object({ flags: z.array(z.string().max(64)).max(100).optional() }).optional(),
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
});

export type AdminSettingsUpdateRequest = z.infer<typeof AdminSettingsUpdateRequest>;