import { z } from 'zod';

export const OAuthApplicationUpdateRequest = z.object({
  name: z
    .string({ error: 'Must be a string.' })
    .trim()
    .min(2, 'Must be between 2 and 30 characters.')
    .max(30, 'Must be between 2 and 30 characters.')
    .optional(),
  description: z
    .string({ error: 'Must be a string.' })
    .max(400, 'Must be under 400 characters.')
    .optional(),
  icon: z.string({ error: 'Must be a string.' }).optional(),
  bot_public: z.boolean().optional(),
  bot_require_code_grant: z.boolean().optional(),
});

export type OAuthApplicationUpdateRequest = z.infer<typeof OAuthApplicationUpdateRequest>;