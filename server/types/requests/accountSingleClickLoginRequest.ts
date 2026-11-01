import { z } from 'zod';

export const SingleClickLoginRequest = z.object({
  login: z
    .string({ error: 'This field is required' })
    .min(1, 'This field is required')
    .max(2048, 'Invalid login.'),
});

export type SingleClickLoginRequest = z.infer<typeof SingleClickLoginRequest>;