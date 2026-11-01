import { z } from 'zod';

interface Limit { min: number; max: number }

export function buildPasswordResetRequest(passwordLimit?: Limit) {
  let password = z.string({ error: 'This field is required.' });

  if (passwordLimit) {
    const msg = `Must be between ${passwordLimit.min.toString()} and ${passwordLimit.max.toString()} characters.`;
    
    password = password.min(passwordLimit.min, msg).max(passwordLimit.max, msg);
  } else {
    password = password.min(1, 'This field is required.').max(256, 'Must be under 256 characters.');
  }

  return z.object({
    token: z
      .string({ error: 'This field is required.' })
      .trim()
      .min(1, 'This field is required.')
      .max(128, 'Invalid password reset token.'),
    password,
  });
}

export type PasswordResetRequest = z.infer<ReturnType<typeof buildPasswordResetRequest>>;