import { z } from 'zod';

export const MfaTotpLoginRequest = z.object({
  code: z
    .string({ error: 'Invalid code.' })
    .trim()
    .regex(/^\d{6}$/, 'Invalid code.'),
  ticket: z
    .string({ error: 'Invalid ticket.' })
    .trim()
    .min(1, 'Invalid ticket.')
    .max(256, 'Invalid ticket.'),
});

export type MfaTotpLoginRequest = z.infer<typeof MfaTotpLoginRequest>;