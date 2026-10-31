import { z } from 'zod';

const userId = z.string({ error: 'Must be a string.' }).regex(/^\d{1,24}$/, 'Invalid user ID.');

export const CreatePrivateChannelRequest = z
  .object({
    recipients: z.array(userId, { error: 'Must be an array.' }).optional(),
    recipient_id: userId.optional(),
    recipient: userId.optional(),
  })
  .transform((body) => {
    const list = body.recipient_id
      ? [body.recipient_id]
      : body.recipient
        ? [body.recipient]
        : (body.recipients ?? []);

    return { recipients: [...new Set(list)] };
  })
  .superRefine((body, ctx) => {
    if (body.recipients.length === 0) {
      ctx.addIssue({ code: 'custom', message: 'Invalid recipients.', path: ['recipients'] });
    } else if (body.recipients.length > 9) {
      ctx.addIssue({ code: 'custom', message: 'Too many recipients. (max: 10)', path: ['message'] });
    }
  });

export type CreatePrivateChannelRequest = z.infer<typeof CreatePrivateChannelRequest>;