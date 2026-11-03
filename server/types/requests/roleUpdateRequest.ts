import { z } from 'zod';

interface Limit {
  min: number;
  max: number;
}

const roleId = z.string({ error: 'Invalid role ID.' }).regex(/^\d{1,24}$/, 'Invalid role ID.');

export const RoleBulkPositionUpdateRequest = z
  .array(
    z.object({
      id: roleId,
      position: z
        .number({ error: 'Invalid position.' })
        .int('Invalid position.')
        .min(0, 'Invalid position.')
        .max(1000, 'Invalid position.'),
    }),
    { error: 'Bad payload' },
  )
  .min(1)
  .max(250)
  .refine((items) => new Set(items.map((i) => i.id)).size === items.length, 'Duplicate role IDs.');

export type RoleBulkPositionUpdateRequest = z.infer<typeof RoleBulkPositionUpdateRequest>;

export function buildRoleUpdateRequest(nameLimit: Limit) {
  const msg = `Must be between ${nameLimit.min.toString()} and ${nameLimit.max.toString()} characters.`;

  return z.object({
    name: z
      .string({ error: 'Must be a string.' })
      .min(nameLimit.min, msg)
      .max(nameLimit.max, msg)
      .optional(),
    color: z
      .number({ error: 'Invalid color.' })
      .int('Invalid color.')
      .min(0, 'Invalid color.')
      .max(0xffffff, 'Invalid color.')
      .optional(),
    hoist: z.boolean({ error: 'Must be a boolean.' }).optional(),
    mentionable: z.boolean({ error: 'Must be a boolean.' }).optional(),
    permissions: z
      .number({ error: 'Invalid permissions.' })
      .int('Invalid permissions.')
      .min(0, 'Invalid permissions.')
      .max(2147483647, 'Invalid permissions.')
      .optional(),
    position: z
      .number({ error: 'Invalid position.' })
      .int('Invalid position.')
      .min(0, 'Invalid position.')
      .max(1000, 'Invalid position.')
      .optional(),
  });
}

export type RoleUpdateRequest = z.infer<ReturnType<typeof buildRoleUpdateRequest>>;
