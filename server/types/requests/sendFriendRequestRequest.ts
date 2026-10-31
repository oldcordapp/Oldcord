import { z } from 'zod';

const blankToUndefined = (v: unknown) => (v === '' || v === null ? undefined : v);

export const SendFriendRequestRequest = z
  .object({
    email: z.preprocess(
      blankToUndefined,
      z.string({ error: 'Must be a string.' }).trim().max(64, 'Must be under 64 characters').optional(),
    ),
    username: z.preprocess(
      blankToUndefined,
      z.string({ error: 'Must be a string.' }).trim().min(1).max(64, 'Must be under 64 characters').optional(),
    ),
    discriminator: z.preprocess(
      (v) => (typeof v === 'number' ? v.toString() : blankToUndefined(v)),
      z
        .string({ error: 'A valid discriminator is required.' })
        .regex(/^\d{1,4}$/, 'A valid discriminator is required.')
        .refine((d) => parseInt(d, 10) >= 1, 'A valid discriminator is required.')
        .transform((d) => d.padStart(4, '0'))
        .optional(),
    ),
  })
  .superRefine((body, ctx) => {
    if (!body.email && !(body.username && body.discriminator)) {
      ctx.addIssue({
        code: 'custom',
        message: 'An email or username and discriminator combo is required.',
        path: ['message'],
      });
    }
  });

export type SendFriendRequestRequest = z.infer<typeof SendFriendRequestRequest>;