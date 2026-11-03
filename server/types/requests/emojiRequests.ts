// types/requests/emojiRequests.ts
import { z } from 'zod';

interface Limit {
  min: number;
  max: number;
}

const IMAGE_REGEX = /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/;
const MAX_IMAGE_CHARS = 350_000; // about 256 KB of image data once decoded, adjust to taste

type ImageExtension = 'png' | 'jpeg' | 'gif' | 'webp';

const emojiName = (limit: Limit) => {
  const msg = `Must be between ${limit.min.toString()} and ${limit.max.toString()} characters.`;

  return z
    .string({ error: 'This field is required.' })
    .min(limit.min, msg)
    .max(limit.max, msg)
    .regex(/^\w+$/, 'Only letters, numbers and underscores are allowed.');
};

export function buildEmojiCreateRequest(nameLimit: Limit) {
  return z.object({
    name: emojiName(nameLimit),
    image: z
      .string({ error: 'This field is required.' })
      .max(MAX_IMAGE_CHARS, 'Image is too large.')
      .transform((value, ctx) => {
        const match = IMAGE_REGEX.exec(value);

        if (!match?.[1] || !match[2]) {
          ctx.addIssue({ code: 'custom', message: 'Invalid image.' });
          return z.NEVER;
        }

        return { extension: match[1] as ImageExtension, data: match[2] };
      }),
  });
}

export function buildEmojiUpdateRequest(nameLimit: Limit) {
  return z.object({ name: emojiName(nameLimit) });
}

export type EmojiCreateRequest = z.infer<ReturnType<typeof buildEmojiCreateRequest>>;
export type EmojiUpdateRequest = z.infer<ReturnType<typeof buildEmojiUpdateRequest>>;
