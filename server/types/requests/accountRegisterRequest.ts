import { z } from 'zod';

interface Limit { min: number; max: number }

export interface RegisterOptions {
  limits: { email: Limit; password: Limit; username: Limit };
  legacy: boolean; // release_date == 'june_12_2015': email and password are optional and auto-generated
  isInvite: boolean; // referer contains /invite/: unclaimed account, email and password forced to null
  captchaEnabled: boolean;
}

const range = (l: Limit) => `Must be between ${l.min.toString()} and ${l.max.toString()} characters.`;
const blank = (v: unknown) => (v === '' || v === null ? undefined : v);

// Shared by /register and /verify. Only required when the instance has captcha enabled.
export const captchaKey = (enabled: boolean) =>
  enabled
    ? z.string({ error: 'Captcha is required.' }).min(1, 'Captcha is required.')
    : z.string().nullish();

export function buildRegisterRequest(o: RegisterOptions) {
  const email = z
    .string({ error: 'This field is required' })
    .trim()
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    .email('Not a well formed email address.')
    .refine((e) => {
      const local = e.split('@')[0].length;
      return local >= o.limits.email.min && local <= o.limits.email.max;
    }, range(o.limits.email));

  const password = z
    .string({ error: 'This field is required' })
    .min(o.limits.password.min, range(o.limits.password))
    .max(o.limits.password.max, range(o.limits.password));

  const username = z
    .string({ error: 'This field is required' })
    .min(o.limits.username.min, range(o.limits.username))
    .max(o.limits.username.max, range(o.limits.username));

  return z.object({
    email: o.isInvite
      ? z.unknown().transform(() => null)
      : o.legacy
        ? z.preprocess(blank, email.optional())
        : z.preprocess(blank, email),
    password: o.isInvite
      ? z.unknown().transform(() => null)
      : o.legacy
        ? z.preprocess(blank, z.string().max(256).optional())
        : z.preprocess(blank, password),
    username,
    captcha_key: captchaKey(o.captchaEnabled),
    fingerprint: z.string().max(128).nullish(),
    invite: z.string().max(64).nullish(),
    consent: z.boolean().nullish(),
    date_of_birth: z.string().max(32).nullish(),
  });
}

export type RegisterRequest = z.infer<ReturnType<typeof buildRegisterRequest>>;