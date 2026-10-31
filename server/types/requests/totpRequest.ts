import { z } from 'zod';

const totpCode = z
  .string({ error: 'Invalid code.' })
  .trim()
  .regex(/^\d{6}$/, 'Invalid code.');

export const TotpEnableRequest = z.object({
  code: totpCode,
  secret: z
    .string({ error: 'Invalid secret.' })
    .trim()
    .regex(/^[A-Z2-7]{16,128}$/i, 'Invalid secret.'), // base32
});

export const TotpDisableRequest = z.object({
  code: totpCode,
});

export type TotpEnableRequest = z.infer<typeof TotpEnableRequest>;
export type TotpDisableRequest = z.infer<typeof TotpDisableRequest>;