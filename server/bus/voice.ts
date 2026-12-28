import { randomUUID } from 'node:crypto';

import { ChannelService } from '../api/services/channelService.ts';
import ctx from '../context.ts';
import { logText } from '../helpers/logger.ts';
import type { VoiceState } from '../types/voice.ts';
import { clusterPresence } from './presence.ts';
import { type Audience, type BusEvent, CLUSTER, type EventBus, subjects } from './types.ts';

type Deliver = (event: BusEvent) => Promise<void>;
type VoicePatch = Partial<Pick<VoiceState, 'channel_id' | 'mute' | 'deaf'>>;

interface VoiceEntry {
  contextId: string;
  state: VoiceState;
}

const keyOf = (contextId: string, userId: string) => `${contextId}:${userId}`;

class ClusterVoice {
  private bus: EventBus | null = null;
  private nodeId = '';
  private deliver: Deliver | null = null;
  private owners = new Map<string, string>();

  start(bus: EventBus, nodeId: string, deliver: Deliver) {
    this.nodeId = nodeId;

    if (bus.kind === 'local') return;

    this.bus = bus;
    this.deliver = deliver;

    bus.subscribe(subjects.voice, (event) => this.handle(event));

    clusterPresence.watchNodes({
      joined: () => void this.sendSnapshot(),
      left: (node) => void this.dropNode(node),
    });
  }

  find(contextId: string, userId: string): VoiceState | undefined {
    return ctx.guild_voice_states.get(contextId)?.find((s) => s.user_id === userId);
  }

  async set(contextId: string, state: VoiceState): Promise<void> {
    this.store(contextId, state, this.nodeId);

    await this.send(CLUSTER.VOICE_SET, { contextId, state } satisfies VoiceEntry);
  }

  //For changes made by someone else (mute, deafen, move), possibly on a node that isn't the owner
  async patch(
    contextId: string,
    userId: string,
    patch: VoicePatch,
  ): Promise<VoiceState | undefined> {
    const state = this.find(contextId, userId);

    if (!state) return undefined;

    Object.assign(state, patch);

    await this.send(CLUSTER.VOICE_PATCH, { contextId, userId, patch });

    return state;
  }

  async remove(contextId: string, userId: string): Promise<VoiceState | undefined> {
    const state = this.drop(contextId, userId);

    if (state) {
      await this.send(CLUSTER.VOICE_REMOVE, { contextId, userId, sessionId: state.session_id });
    }

    return state;
  }

  removeUser(userId: string): Promise<VoiceEntry[]> {
    return this.removeWhere((state) => state.user_id === userId);
  }

  removeSession(sessionId: string): Promise<VoiceEntry[]> {
    return this.removeWhere((state) => state.session_id === sessionId);
  }

  private async removeWhere(matches: (state: VoiceState) => boolean): Promise<VoiceEntry[]> {
    const removed = this.entries().filter(({ state }) => matches(state));

    for (const { contextId, state } of removed) await this.remove(contextId, state.user_id);

    return removed;
  }

  private entries(owner?: string): VoiceEntry[] {
    return [...ctx.guild_voice_states].flatMap(([contextId, states]) =>
      states
        .filter((s) => !owner || this.owners.get(keyOf(contextId, s.user_id)) === owner)
        .map((state) => ({ contextId, state })),
    );
  }

  private store(contextId: string, state: VoiceState, owner: string) {
    const states = ctx.guild_voice_states.get(contextId) ?? [];
    const existing = states.find((s) => s.user_id === state.user_id);

    if (existing) Object.assign(existing, state);
    else states.push(state);

    ctx.guild_voice_states.set(contextId, states);
    this.owners.set(keyOf(contextId, state.user_id), owner);
  }

  private drop(contextId: string, userId: string): VoiceState | undefined {
    const states = ctx.guild_voice_states.get(contextId) ?? [];
    const index = states.findIndex((s) => s.user_id === userId);

    if (index === -1) return undefined;

    const [state] = states.splice(index, 1);

    if (states.length === 0) ctx.guild_voice_states.delete(contextId);

    this.owners.delete(keyOf(contextId, userId));

    return state;
  }

  private async handle(event: BusEvent) {
    if (event.origin === this.nodeId) return;

    switch (event.type) {
      case CLUSTER.VOICE_SET: {
        const { contextId, state } = event.data as VoiceEntry;

        this.store(contextId, state, event.origin);
        return;
      }
      case CLUSTER.VOICE_PATCH: {
        const { contextId, userId, patch } = event.data as {
          contextId: string;
          userId: string;
          patch: VoicePatch;
        };
        const state = this.find(contextId, userId);

        if (!state) return;

        Object.assign(state, patch);

        if (this.owners.get(keyOf(contextId, userId)) === this.nodeId) {
          await this.send(CLUSTER.VOICE_SET, { contextId, state } satisfies VoiceEntry);
        }

        return;
      }
      case CLUSTER.VOICE_REMOVE: {
        const { contextId, userId, sessionId } = event.data as {
          contextId: string;
          userId: string;
          sessionId: string;
        };

        if (this.find(contextId, userId)?.session_id === sessionId) {
          this.drop(contextId, userId);
        }

        return;
      }
      case CLUSTER.VOICE_SNAPSHOT: {
        const { entries } = event.data as { entries: VoiceEntry[] };

        await this.applySnapshot(event.origin, entries);
        return;
      }
    }
  }

  private async applySnapshot(node: string, entries: VoiceEntry[]) {
    const incoming = new Set(entries.map((e) => keyOf(e.contextId, e.state.user_id)));
    const gone = this.entries(node).filter(
      (e) => !incoming.has(keyOf(e.contextId, e.state.user_id)),
    );
    const changed = entries.filter(({ contextId, state }) => {
      const known = this.find(contextId, state.user_id);

      return (
        !known ||
        (Object.keys(state) as (keyof VoiceState)[]).some((key) => known[key] !== state[key])
      );
    });

    for (const { contextId, state } of gone) this.drop(contextId, state.user_id);
    for (const { contextId, state } of entries) this.store(contextId, state, node);

    await this.tellLocalClients([
      ...gone.map(({ contextId, state }) => ({ contextId, state: { ...state, channel_id: null } })),
      ...changed,
    ]);
  }

  private async sendSnapshot() {
    await this.send(CLUSTER.VOICE_SNAPSHOT, { entries: this.entries(this.nodeId) });
  }

  private async dropNode(node: string) {
    const dropped = this.entries(node);

    for (const { contextId, state } of dropped) this.drop(contextId, state.user_id);

    await this.tellLocalClients(
      dropped.map(({ contextId, state }) => ({ contextId, state: { ...state, channel_id: null } })),
    );
  }

  private async tellLocalClients(entries: VoiceEntry[]) {
    for (const { contextId, state } of entries) {
      try {
        const audiences: Audience[] = state.guild_id
          ? [{ kind: 'guild', guildId: state.guild_id }]
          : (await ChannelService.getPrivateChannelRecipientIds(contextId)).map((userId) => ({
              kind: 'user',
              userId,
            }));

        for (const audience of audiences) {
          await this.deliver?.(this.event(audience, 'VOICE_STATE_UPDATE', state));
        }
      } catch (err: unknown) {
        logText(err, 'error');
      }
    }
  }

  private event(audience: Audience, type: string, data: unknown): BusEvent {
    return { id: randomUUID(), origin: this.nodeId, type, audience, data };
  }

  private async send(type: string, data: unknown) {
    if (!this.bus?.isConnected()) return;

    await this.bus.publish(subjects.voice, this.event({ kind: 'cluster' }, type, data));
  }
}

export const clusterVoice = new ClusterVoice();
