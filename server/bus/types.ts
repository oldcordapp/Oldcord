import type { PermissionKey } from '../helpers/permissions.ts';

export type Audience =
  | { kind: 'user'; userId: string }
  | { kind: 'guild'; guildId: string }
  | { kind: 'channel'; guildId: string; channelId: string; permission: PermissionKey }
  | { kind: 'permission'; guildId: string; channelId: string | null; permission: PermissionKey };

/** Internal events: acted on by nodes, never sent to clients. Pretty sure only OLDCORD_ (OC_) LOGOUT is here lol */

export const CONTROL = {
  LOGOUT: 'OC_LOGOUT',
  SYNC_MEMBER_LIST: 'OC_SYNC_MEMBER_LIST',
} as const;

export type Variant = 'personalizeChannel' | 'personalizeGuild' | 'personalizeMessage';

export interface BusEvent {
  id: string;
  origin: string;
  type: string;
  audience: Audience;
  data: unknown;
  variant?: Variant;
}

export type BusHandler = (event: BusEvent) => Promise<void> | void;

export interface EventBus {
  readonly kind: string;
  publish(subject: string, event: BusEvent): Promise<void>;
  subscribe(subject: string, handler: BusHandler): () => void;
  close(): Promise<void>;
}

export const subjects = {
  user: (userId: string) => `oc.user.${userId}`,
  guild: (guildId: string) => `oc.guild.${guildId}`,
};
