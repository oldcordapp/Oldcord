import { z } from 'zod';

const bool = z.boolean({ error: 'Must be a boolean.' });

export const UserSettingsUpdateRequest = z.object({
  status: z.preprocess(
    (v) => (typeof v === 'string' ? v.toLowerCase() : v),
    z.enum(['online', 'idle', 'dnd', 'invisible'], { error: 'Invalid status.' }),
  ).optional(),
  theme: z.enum(['dark', 'light'], { error: 'Invalid theme.' }).optional(),
  locale: z.string().min(2).max(10).optional(),
  timezone_offset: z.number().int().min(-1440).max(1440).optional(),
  afk_timeout: z.number().int().min(0).max(86400).optional(),
  message_display_compact: bool.optional(),
  inline_attachment_media: bool.optional(),
  inline_embed_media: bool.optional(),
  render_embeds: bool.optional(),
  render_reactions: bool.optional(),
  convert_emoticons: bool.optional(),
  enable_tts_command: bool.optional(),
  show_current_game: bool.optional(),
  developer_mode: bool.optional(),
  detect_platform_accounts: bool.optional(),
  default_guilds_restricted: bool.optional(),
  explicit_content_filter: z.number().int().min(0).max(2).optional(),
  restricted_guilds: z.array(z.string()).max(200).optional(),
  guild_positions: z.array(z.string()).max(200).optional(),
  friend_source_flags: z
    .object({
      all: bool.optional(),
      mutual_friends: bool.optional(),
      mutual_guilds: bool.optional(),
    })
    .optional(),
});

export type UserSettingsUpdateRequest = z.infer<typeof UserSettingsUpdateRequest>;