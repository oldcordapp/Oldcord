import { z } from 'zod';

export const DisableDeleteRequest = z.object({
  password: z
    .string({ error: 'This field is required' })
    .min(1, 'This field is required')
    .max(256, 'Invalid password.'),
});

export type DisableDeleteRequest = z.infer<typeof DisableDeleteRequest>;
