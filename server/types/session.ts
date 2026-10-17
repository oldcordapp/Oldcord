import type { WebSocket } from "ws";

import type { Account } from "./account.ts";
import type { Application } from "./application.ts";
import type { GatewayEvent } from "./gateway.ts";
import type { Guild } from "./guild.ts";
import type { Member } from "./member.ts";
import type { Game, Presence, StatusType } from "./presence.ts";
import type { ReadState } from "./readState.ts";

export interface MemberListGroupItem {
  group: {
    id: string;
    count: number;
  };
}

export interface MemberListMemberItem {
  member: Member & { presence?: StatusType | null };
}

export type MemberListItem = MemberListGroupItem | MemberListMemberItem;

export interface ChannelSubscription {
  ranges: [number, number][];
}

export type GuildSubscriptions = Record<string, ChannelSubscription>;

export type UserSubscriptions = Record<string, GuildSubscriptions>;

export interface Session {
    id: string;
    socket: WebSocket;
    token: string;
    user: Account;
    seq: number;
    time: number;
    ready: boolean;
    presence: Presence;
    type: 'gateway' | 'voice'; //or voice
    dead: boolean;
    lastMessage: number
    ratelimited: boolean;
    last_idle: number;
    channel_id: string;
    guild_id: string;
    eventsBuffer: GatewayEvent[];
    unavailable_guilds: Guild[];
    presences: Presence[];
    read_states: ReadState[];
    subscriptions: UserSubscriptions;
    memberListCache: Record<string, MemberListItem[]>;
    guildCache: Guild[];
    apiVersion: number;
    capabilities: Date | null;
    application?: Application | null;

    onClose(): void;
    updatePresence(status: string, game: Game | null, save_presence: boolean, bypass_check: boolean): Promise<void>;
    dispatch(type: string, payload: unknown): Promise<void>;
    dispatchPresenceUpdate(presenceOverride?: string | null): Promise<void>;
    dispatchSelfUpdate(): Promise<void>;
    terminate(): Promise<void>;
    send(payload: unknown): void;
    start(): void;
    readyUp(body: unknown): void;
    resume(seq: number, socket: WebSocket): void;
    prepareReady(): Promise<void>;
}