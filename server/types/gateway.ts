import * as z from 'zod';

import type { Activity, Game, Presence } from './presence.ts';

// TODO: Add in all payloads

const heartbeatPayload = z.object({
  op: z.literal(1),
  d: z.number().nullish(),
  s: z.int().nullish(),
  t: z.string().nullish(),
});

const identifyPayload = z.object({
  op: z.literal(2),
  d: z.object({
    token: z.string(),
    properties: z.looseObject({}).nullish(),
    compress: z.boolean().nullish(),
    large_threshold: z.number().nullish(),
    shard: z.tuple([z.number(), z.number()]).nullish(),
    intents: z.number().nullish(),
    presence: z.looseObject({}).nullish(),
  }),
  s: z.int().nullish(),
  t: z.string().nullish(),
});

const resumePayload = z.object({
  op: z.literal(6),
  d: z.object({
    token: z.string(),
    session_id: z.string(),
    seq: z.number().nullable(),
  }),
  s: z.int().nullish(),
  t: z.string().nullish(),
});

const heartbeatInfoPayload = z.object({
  op: z.literal(10),
  d: z.object({
    heartbeat_interval: z.int(),
    _trace: z.array(z.string()),
  }),
  s: z.int().nullish(),
  t: z.string().nullish(),
});

const STRICT_OPCODES = new Set([1, 2, 6, 10]);

export const FallbackGatewayPayloadSchema = z.object({
  op: z.number().refine((op) => !STRICT_OPCODES.has(op)),
  d: z.unknown().optional(),
  s: z.number().nullable().optional(),
  t: z.string().nullable().optional(),
});

export const GatewayPayloadSchema = z.union([
  z.discriminatedUnion('op', [
    heartbeatPayload,
    identifyPayload,
    resumePayload,
    heartbeatInfoPayload,
  ]),
  FallbackGatewayPayloadSchema,
]);

export type GatewayPayload = z.infer<typeof GatewayPayloadSchema>;

const strictSchemas: Record<number, z.ZodType<GatewayPayload> | undefined> = {
  1: heartbeatPayload,
  2: identifyPayload,
  6: resumePayload,
  10: heartbeatInfoPayload,
};

export function parseGatewayPayload(raw: unknown): GatewayPayload {
  const op = (raw as { op?: number } | null)?.op ?? -1;
  return (strictSchemas[op] ?? FallbackGatewayPayloadSchema).parse(raw);
}

export enum GatewayOpcode {
  DISPATCH = 0,
  HEARTBEAT = 1,
  IDENTIFY = 2,
  PRESENCE_UPDATE = 3,
  VOICE_STATE_UPDATE = 4,
  RESUME = 6,
  RECONNECT = 7,
  REQUEST_GUILD_MEMBERS = 8,
  INVALID_SESSION = 9,
  HELLO = 10,
  HEARTBEAT_ACK = 11,
  LAZY_UPDATE = 12,
  GUILD_SUBSCRIPTIONS = 14,
}

export interface GatewayEvent {
  type: string;
  payload: unknown;
  seq: number;
}

export type GatewayIdentifyPacket = GatewayPacket<{
  token: string;
  properties: {
    $os: string;
    $browser: string;
    $device: string;
  };
  compress?: boolean;
  large_threshold?: number;
  shard?: [number, number];
  presence?: Presence;
  intents?: number;
}>;

export type GatewayHelloPacket = GatewayPacket<{
  heartbeat_interval: number;
}>;

export type GatewayHeartbeatPacket = GatewayPacket<number | null> & { op: GatewayOpcode.HEARTBEAT };
export type GatewayHeartbeatAck = GatewayPacket<number | null> & {
  op: GatewayOpcode.HEARTBEAT_ACK;
};

export type GatewayPresencePacket = GatewayPacket<{
  status?: 'online' | 'dnd' | 'idle' | 'invisible' | 'offline';
  since?: number | null;
  activities?: Activity[];
  afk?: boolean;
  game?: Game | null;
  game_id?: string | null;
  idle_since?: number | null;
}>;

export type GatewayVoiceStatePacket = GatewayPacket<{
  guild_id: string | null;
  channel_id: string | null;
  self_mute: boolean;
  self_deaf: boolean;
  self_video?: boolean;
}>;

export type GatewayLazyFetchPacket = GatewayPacket<string[]>;

export type GatewayMemberChunksPacket = GatewayPacket<{
  guild_id: string;
  channels?: Record<string, [number, number][]>;
  typing?: boolean;
  threads?: boolean;
  activities?: boolean;
}>;

export type GatewayResumePacket = GatewayPacket<{
  token: string;
  session_id: string;
  seq: number;
}>;

export interface GatewayPacket<T = unknown> {
  op: GatewayOpcode;
  d: T;
  s?: number | null;
  t?: string | null;
}
