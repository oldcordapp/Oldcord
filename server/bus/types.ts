import type { PermissionKey } from '../helpers/permissions.ts';

/**
 * Who an event is for. Events carry *data and an audience*, never functions,
 * so the same event can later cross a network (NATS) unchanged.
 *
 * - user:    every session of one user (MESSAGE_ACK, USER_UPDATE, DMs fan out to this)
 * - guild:   every session that is a member of the guild (GUILD_UPDATE, ...)
 * - channel: guild members that pass a channel permission check (MESSAGE_CREATE, ...)
 */
export type Audience =
  | { kind: 'user'; userId: string }
  | { kind: 'guild'; guildId: string }
  | { kind: 'channel'; guildId: string; channelId: string; permission: PermissionKey };

/** Internal events: acted on by nodes, never sent to clients. Pretty sure only OLDCORD_ (OC_) LOGOUT is here lol */

export const CONTROL = {
  LOGOUT: 'OC_LOGOUT',
} as const;

/**
 * Named per-recipient transforms, applied on the receiving node right before
 * session.dispatch(). This replaces payload functions, which can't be sent over a
 * network. Add a name here and its implementation in delivery.ts.
 */
export type Variant = 'personalizeChannel';

export interface BusEvent {
  /** Unique per event. Lets a node drop duplicates once there's more than one node. */
  id: string;
  /** config.node.id of the node that published it. */
  origin: string;
  /** Gateway event name, e.g. MESSAGE_CREATE. */
  type: string;
  audience: Audience;
  /** Final payload. Must be JSON-safe: no functions, no class instances, no BigInt. */
  data: unknown;
  /** Optional per-recipient transform, applied to `data` for each session. */
  variant?: Variant;
}

export type BusHandler = (event: BusEvent) => Promise<void> | void;

export interface EventBus {
  /** 'local' or 'nats', for logs. */
  readonly kind: string;

  /**
   * Send an event to everyone subscribed to `subject`.
   *
   * LocalBus resolves once local delivery has finished, which keeps today's ordering:
   * a REST handler that awaits a MESSAGE_CREATE publish and then sends MESSAGE_ACK
   * still delivers them in that order.
   * A network bus resolves once the event has been handed to the network.
   */
  publish(subject: string, event: BusEvent): Promise<void>;

  /** Returns a function that removes the subscription. */
  subscribe(subject: string, handler: BusHandler): () => void;

  close(): Promise<void>;
}

/** Subject names. One per user and one per guild. */
export const subjects = {
  user: (userId: string) => `oc.user.${userId}`,
  guild: (guildId: string) => `oc.guild.${guildId}`,
};
