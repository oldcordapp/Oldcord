import { z } from 'zod';

export const OAuthAuthorizeRequest = z
  .object({
    guild_id: z.string({ error: 'Must be a string.' }).min(1, 'Required').optional(),
    bot_guild_id: z.string({ error: 'Must be a string.' }).min(1, 'Required').optional(),
  })
  .refine((body) => body.guild_id !== undefined || body.bot_guild_id !== undefined, {
    message: 'Required',
    path: ['guild_id'],
  });

export type OAuthAuthorizeRequest = z.infer<typeof OAuthAuthorizeRequest>;