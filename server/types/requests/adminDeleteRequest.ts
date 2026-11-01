import { z } from 'zod';

export const AdminDeleteUserRequest = z.object({
  internal_reason: z
    .string({ error: 'Must be a string.' })
    .trim()
    .min(1, 'This field is required')
    .max(500, 'Must be under 500 characters.'),
});

export type AdminDeleteUserRequest = z.infer<typeof AdminDeleteUserRequest>;