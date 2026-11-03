import { z } from 'zod';

const snowflake = z.string({ error: 'Invalid ID.' }).regex(/^\d{1,24}$/, 'Invalid ID.');

const httpUrl = z
  .string({ error: 'Must be a string.' })
  .max(2048, 'Must be under 2048 characters.')
  .regex(/^https?:\/\//i, 'Must be an http or https URL.');

const nameMsg = 'Must be between 2 and 25 characters.';

export const WebhookUpdateRequest = z.object({
  channel_id: snowflake,
  name: z.string({ error: nameMsg }).min(2, nameMsg).max(25, nameMsg),
  avatar: z.string({ error: 'Must be a string.' }).max(1_500_000, 'Image is too large.').nullish(), // null clears it
});

const EmbedUrlObject = z.object({ url: httpUrl.nullish() });
const WebhookEmbed = z.object({
  color: z.number().int().min(0).max(0xffffff).nullish(),
  title: z.string().max(256).nullish(),
  description: z.string().max(4096).nullish(),
  url: httpUrl.nullish(),
  timestamp: z.string().max(64).nullish(),
  author: z
    .object({
      name: z.string().max(256).nullish(),
      url: httpUrl.nullish(),
      icon_url: httpUrl.nullish(),
    })
    .nullish(),
  thumbnail: EmbedUrlObject.nullish(),
  image: EmbedUrlObject.nullish(),
  footer: z.object({ text: z.string().max(2048).nullish(), icon_url: httpUrl.nullish() }).nullish(),
  fields: z
    .array(
      z.object({
        name: z.string().max(256).nullish(),
        value: z.string().max(1024).nullish(),
        inline: z.boolean().nullish(),
      }),
    )
    .max(25, 'Too many fields.')
    .nullish(),
});

export const WebhookExecuteRequest = z
  .object({
    content: z
      .string({ error: 'Must be a string.' })
      .max(2000, 'Must be 2000 or fewer characters.')
      .nullish(),
    username: z
      .string({ error: 'Must be a string.' })
      .max(80, 'Must be 80 or fewer characters.')
      .nullish(),
    avatar_url: httpUrl.nullish(),
    tts: z.boolean({ error: 'Must be a boolean.' }).nullish(),
    nonce: z.union([z.string().max(64), z.number()]).nullish(),
    embeds: z
      .array(WebhookEmbed, { error: 'Must be an array.' })
      .max(10, 'Too many embeds. (max: 10)')
      .nullish(),
  })
  .refine((b) => (b.content?.trim().length ?? 0) > 0 || (b.embeds?.length ?? 0) > 0, {
    message: 'Cannot send an empty message.',
    path: ['content'],
  });

const GithubUser = z.object({ login: z.string(), html_url: z.string(), avatar_url: z.string() });
const GithubRepo = z.object({ name: z.string(), full_name: z.string(), html_url: z.string() });
const base = { repository: GithubRepo, sender: GithubUser };

export const GithubPushPayload = z.object({
  ...base,
  ref: z.string(),
  before: z.string(),
  after: z.string(),
  commits: z
    .array(
      z.object({
        id: z.string(),
        message: z.string(),
        author: z.object({ name: z.string().nullish(), username: z.string().nullish() }),
      }),
    )
    .default([]),
});

const issueLike = z.object({
  number: z.number(),
  title: z.string(),
  html_url: z.string(),
  body: z.string().nullish(),
});

export const GithubStarPayload = z.object(base);
export const GithubIssuePayload = z.object({ ...base, action: z.string(), issue: issueLike });
export const GithubIssueCommentPayload = z.object({
  ...base,
  issue: issueLike,
  comment: z.object({ html_url: z.string(), body: z.string() }),
});
export const GithubPullRequestPayload = z.object({
  ...base,
  action: z.string(),
  pull_request: issueLike,
});
export const GithubForkPayload = z.object({
  ...base,
  forkee: z.object({ full_name: z.string(), html_url: z.string() }),
});

export const GITHUB_EVENT_SCHEMAS = {
  push: GithubPushPayload,
  issues: GithubIssuePayload,
  issue_comment: GithubIssueCommentPayload,
  pull_request: GithubPullRequestPayload,
  watch: GithubStarPayload,
  fork: GithubForkPayload,
} as const;

export type WebhookUpdateRequest = z.infer<typeof WebhookUpdateRequest>;
export type WebhookExecuteRequest = z.infer<typeof WebhookExecuteRequest>;
export type WebhookEmbedInput = z.infer<typeof WebhookEmbed>;
export type GithubPushPayload = z.infer<typeof GithubPushPayload>;
export type GithubStarPayload = z.infer<typeof GithubStarPayload>;
export type GithubIssuePayload = z.infer<typeof GithubIssuePayload>;
export type GithubIssueCommentPayload = z.infer<typeof GithubIssueCommentPayload>;
export type GithubPullRequestPayload = z.infer<typeof GithubPullRequestPayload>;
export type GithubForkPayload = z.infer<typeof GithubForkPayload>;
