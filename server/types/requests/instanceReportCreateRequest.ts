import { z } from 'zod';

export const REPORT_PROBLEMS = [
  'Child Sexual Abuse Material (CSAM)',
  'Threat of Self-Harm or Suicide',
  'Terrorism or Violent Extremism',
  'Direct Threats of Violence/Harm',
  'Targeted Harassment or Bullying',
  'Hate Speech or Discrimination',
  'Non-Consensual Intimate Imagery (NCII)',
  'Spam, Scams, or Malware',
  'Copyright or Trademark Infringement',
  'Pornography or Sexually Explicit Content (where prohibited)',
  'Impersonation or Identity Theft',
  'Revealing Private Information (Doxxing)',
  'Other',
] as const;

const text = z
  .string({ error: 'This field is required.' })
  .trim()
  .min(1, 'This field is required.')
  .max(1250, 'Must be between 1 and 1250 characters.');

export const InstanceReportCreateRequest = z.object({
  subject: text,
  description: text,
  problem: z.enum(REPORT_PROBLEMS, { error: 'This field is required.' }),
  email_address: z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z
      .string({ error: 'Must be a string.' })
      .trim()
      .max(254, 'Must be under 254 characters.')
      // eslint-disable-next-line @typescript-eslint/no-deprecated
      .email('Not a well formed email address.')
      .optional(),
  ),
});

export type InstanceReportCreateRequest = z.infer<typeof InstanceReportCreateRequest>;
