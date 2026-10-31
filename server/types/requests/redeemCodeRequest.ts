import { z } from 'zod';

export const RedeemCodeRequest = z.object({
  code: z
    .string({ error: 'Must be a string.' })
    .trim()
    .min(1, 'This field is required')
    .max(64, 'Must be under 64 characters')
    .regex(/^[A-Za-z0-9-]+$/, 'Invalid code.'),
});

export type RedeemCodeRequest = z.infer<typeof RedeemCodeRequest>;