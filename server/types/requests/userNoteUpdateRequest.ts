import { z } from 'zod';

export const UserNoteUpdateRequest = z.object({
  note: z
    .preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
      z
        .string({ error: 'Must be a string.' })
        .max(250, 'User notes must be between 1 and 250 characters.')
        .nullish(),
    )
    .transform((v) => v ?? null),
});

export type UserNoteUpdateRequest = z.infer<typeof UserNoteUpdateRequest>;