import { z } from 'zod';

export const LoginRequest = z.preprocess(
  (v) => {
    if (typeof v !== 'object' || v === null) return v ?? {};
    const body = v as Record<string, unknown>;
    return body.login ? { ...body, email: body.login } : body;
  },
  z.object({
    email: z
      .string({ error: 'This field is required' })
      .min(1, 'This field is required')
      .max(128, 'Invalid email.'),
    login: z.string().max(128).nullish(),
    password: z
      .string({ error: 'This field is required' })
      .min(1, 'This field is required')
      .max(256, 'Invalid password.'),
    captcha_key: z.string().nullish(),
    undelete: z.boolean().nullish(),
    login_source: z.string().max(32).nullish(),
  }),
);

export type LoginRequest = z.infer<typeof LoginRequest>;