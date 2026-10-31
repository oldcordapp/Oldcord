import { z } from 'zod';

const messageNotifications = z
  .number({ error: 'Must be a number.' })
  .int('Must be an integer.')
  .min(0, 'Must be between 0 and 3.')
  .max(3, 'Must be between 0 and 3.');

const ChannelOverride = z.object({
  muted: z.boolean({ error: 'Must be a boolean.' }).optional(),
  message_notifications: messageNotifications.optional(),
});

export const UserGuildSettingsUpdateRequest = z.object({
  muted: z.boolean({ error: 'Must be a boolean.' }).optional(),
  suppress_everyone: z.boolean({ error: 'Must be a boolean.' }).optional(),
  mobile_push: z.boolean({ error: 'Must be a boolean.' }).optional(),
  message_notifications: messageNotifications.optional(),
  channel_overrides: z.record(z.string(), ChannelOverride).optional(),
});

export type UserGuildSettingsUpdateRequest = z.infer<typeof UserGuildSettingsUpdateRequest>;