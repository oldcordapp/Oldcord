import { z } from 'zod';

export const OAuthApplicationCreateRequest = z.object({
  name: z
    .string({ error: 'This field is required' })
    .trim()
    .min(2, 'Must be between 2 and 30 characters.')
    .max(30, 'Must be between 2 and 30 characters.'),
});

export type OAuthApplicationCreateRequest = z.infer<typeof OAuthApplicationCreateRequest>;