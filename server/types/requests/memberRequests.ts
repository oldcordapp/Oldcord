import { z } from 'zod';

interface Limit {
  min: number;
  max: number;
}

const snowflake = z.string({ error: 'Invalid ID.' }).regex(/^\d{1,24}$/, 'Invalid ID.');

const nick = (limit: Limit, required: boolean) => {
  const msg = `Must be between ${limit.min.toString()} and ${limit.max.toString()} characters.`;

  const inner = z
    .string({ error: required ? 'This field is required.' : 'Must be a string.' })
    .min(limit.min, msg)
    .max(limit.max, msg)
    .nullable();

  return z.preprocess((v) => (v === '' ? null : v), required ? inner : inner.optional());
};

export function buildMemberUpdateRequest(nickLimit: Limit) {
  return z.object({
    nick: nick(nickLimit, false),
    roles: z
      .array(snowflake, { error: 'Must be an array of role IDs.' })
      .max(250, 'Too many roles.')
      .refine((ids) => new Set(ids).size === ids.length, 'Duplicate role IDs.')
      .optional(),
    mute: z.boolean({ error: 'Must be a boolean.' }).optional(),
    deaf: z.boolean({ error: 'Must be a boolean.' }).optional(),
    channel_id: snowflake.nullable().optional(), // null disconnects the member
  });
}

export function buildNicknameUpdateRequest(nickLimit: Limit) {
  return z.object({ nick: nick(nickLimit, true) });
}

export type MemberUpdateRequest = z.infer<ReturnType<typeof buildMemberUpdateRequest>>;
export type NicknameUpdateRequest = z.infer<ReturnType<typeof buildNicknameUpdateRequest>>;
