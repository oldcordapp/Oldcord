import { z } from 'zod';

import { StaffPrivilegeLevel } from '../../types/staff.ts';

const snowflake = z.string({ error: 'Must be a string.' }).regex(/^\d{1,24}$/, 'Invalid user ID.');

const privilege = z
  .number({ error: 'Invalid privilege.' })
  .int('Invalid privilege.')
  .min(1, 'Invalid privilege.')
  .max(StaffPrivilegeLevel.ADMIN, 'Invalid privilege.');

export const StaffCreateRequest = z.object({
  user_id: snowflake,
  privilege,
});

export const StaffUpdateRequest = z.object({ privilege });

export type StaffCreateRequest = z.infer<typeof StaffCreateRequest>;
export type StaffUpdateRequest = z.infer<typeof StaffUpdateRequest>;