import { z } from 'zod';

import { captchaKey } from './accountRegisterRequest.ts';

export const VerifyEmailRequest = (captchaEnabled: boolean) =>
  z.object({
    token: z
      .string({ error: 'This field is required.' })
      .trim()
      .min(1, 'This field is required.')
      .max(128, 'Invalid email verification token.'),
    captcha_key: captchaKey(captchaEnabled),
  });

export type VerifyEmailRequest = z.infer<ReturnType<typeof VerifyEmailRequest>>;
