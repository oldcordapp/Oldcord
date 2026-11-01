import { z } from 'zod';

const reason = (max: number) =>
  z
    .string({ error: 'Must be a string.' })
    .trim()
    .min(1, 'This field is required')
    .max(max, `Must be under ${max.toString()} characters.`);

export const AdminDisableUserRequest = z.object({
  disabled_until: z.preprocess(
    (v) => (typeof v === 'string' && v.trim().toLowerCase() === 'forever' ? 'FOREVER' : v),
    z
      .string({ error: 'Must be "FOREVER" or a future date.' })
      .refine(
        (v) => v === 'FOREVER' || (!Number.isNaN(Date.parse(v)) && Date.parse(v) > Date.now()),
        'Must be "FOREVER" or a future date.',
      ),
  ),
  internal_reason: reason(500),
  disabled_reason: reason(500).optional(),
});

export type AdminDisableUserRequest = z.infer<typeof AdminDisableUserRequest>;