import { z } from "zod";

export const ForgotPasswordRequest = z.object({
  email: z
    .string({ error: 'This field is required.' })
    .trim()
    .min(1, 'This field is required.')
    .max(64, 'Must be under 64 characters.')
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    .email('Not a well formed email address.'),
});

export type ForgotPasswordRequest = z.infer<typeof ForgotPasswordRequest>;