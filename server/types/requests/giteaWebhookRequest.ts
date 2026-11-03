import { z } from 'zod';

const blank = (v: unknown) => (v === '' || v === null ? undefined : v);
const orEmpty = <T extends z.ZodType>(schema: T) => z.preprocess((v) => v ?? {}, schema);

const text = (max: number) =>
  z.string({ error: 'Must be a string.' }).transform((s) => s.slice(0, max));
const optText = (max: number) => z.preprocess(blank, text(max).optional());
const url = z.preprocess(
  blank,
  z
    .url({ protocol: /^https?$/ })
    .max(2048)
    .optional()
    .catch(undefined),
);

const DEFAULT_COLOR = 7_506_394;

const embedSchema = z.object({
  title: optText(256),
  description: optText(4096),
  url,
  timestamp: z.preprocess(
    blank,
    z
      .string()
      .refine((v) => !Number.isNaN(Date.parse(v)))
      .optional()
      .catch(undefined),
  ),
  color: z.number().int().min(0).max(0xffffff).default(DEFAULT_COLOR).catch(DEFAULT_COLOR),
  author: z
    .object({ name: optText(256), url, icon_url: url })
    .optional()
    .catch(undefined),
  thumbnail: z.object({ url }).optional().catch(undefined),
  image: z.object({ url }).optional().catch(undefined),
  footer: z
    .object({ text: optText(2048), icon_url: url })
    .optional()
    .catch(undefined),
  fields: z.preprocess(
    (v) => v ?? [],
    z
      .array(
        z.object({
          name: z.preprocess(blank, text(256).default('')),
          value: z.preprocess(blank, text(1024).default('')),
          inline: z
            .boolean()
            .nullish()
            .transform((v) => v ?? false),
        }),
      )
      .transform((a) => a.slice(0, 25)),
  ),
});

export const buildGiteaWebhookRequest = (maxEmbeds: number) =>
  orEmpty(
    z
      .object({
        content: z.preprocess(blank, text(2000).default('')),
        tts: z
          .boolean()
          .nullish()
          .transform((v) => v ?? false),
        nonce: z
          .union([z.string(), z.number()])
          .nullish()
          .transform((v) => (v == null ? null : String(v))),
        embeds: z.preprocess(
          (v) => v ?? [],
          z.array(embedSchema).transform((a) => a.slice(0, maxEmbeds)),
        ),
      })
      .refine((b) => b.content.length > 0 || b.embeds.length > 0, {
        message: 'Cannot send an empty message.',
        path: ['content'],
      }),
  );

export type GiteaWebhookRequest = z.infer<ReturnType<typeof buildGiteaWebhookRequest>>;
type GiteaEmbed = GiteaWebhookRequest['embeds'][number];

const proxy = (u?: string) => (u ? `/proxy/${encodeURIComponent(u)}` : null);

export function toRichEmbed(e: GiteaEmbed) {
  return {
    type: 'rich' as const,
    color: e.color,
    ...(e.title && { title: e.title }),
    ...(e.description && { description: e.description }),
    ...(e.url && { url: e.url }),
    ...(e.timestamp && { timestamp: e.timestamp }),
    ...(e.author && {
      author: {
        name: e.author.name ?? null,
        url: e.author.url ?? null,
        icon_url: proxy(e.author.icon_url),
        proxy_icon_url: proxy(e.author.icon_url),
      },
    }),
    ...(e.thumbnail?.url && {
      thumbnail: { url: proxy(e.thumbnail.url), proxy_url: proxy(e.thumbnail.url) },
    }),
    ...(e.image?.url && {
      image: { url: proxy(e.image.url), proxy_url: proxy(e.image.url) },
    }),
    ...(e.footer && {
      footer: {
        text: e.footer.text ?? null,
        icon_url: proxy(e.footer.icon_url),
        proxy_icon_url: proxy(e.footer.icon_url),
      },
    }),
    ...(e.fields.length > 0 && { fields: e.fields }),
  };
}
