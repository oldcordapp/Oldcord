import { z } from 'zod';

export const UserConnectionUpdateRequest = z.object({
  visibility: z
    .union([z.literal(0), z.literal(1)], { error: 'Must be 0 or 1.' })
    .optional(),
});

export type UserConnectionUpdateRequest = z.infer<typeof UserConnectionUpdateRequest>;