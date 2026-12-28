/* eslint-disable @typescript-eslint/no-confusing-void-expression */
import { randomUUID } from 'node:crypto';

import ctx from '../context.ts';
import { logText } from '../helpers/logger.ts';
import { prisma } from '../prisma.ts';
import type { Activity, Game, StatusType } from '../types/presence.ts';
import { RelationshipType } from '../types/relationship.ts';
import {
  type Audience,
  type BusEvent,
  CLUSTER,
  CONTROL,
  type EventBus,
  subjects,
} from './types.ts';

export interface NodePresence {
  status: StatusType;
  game: Game | null;
  activities: Activity[];
}

interface PresenceEntry {
  userId: string;
  presence: NodePresence | null;
}

type Deliver = (event: BusEvent) => Promise<void>;

interface NodeWatcher {
  joined: (node: string) => void;
  left: (node: string) => void;
}

const HEARTBEAT_MS = 5000;
const NODE_TIMEOUT_MS = 15000;
const STATUS_ORDER: StatusType[] = ['online', 'dnd', 'idle'];

export function combinePresences(list: (NodePresence | null)[]): NodePresence | null {
  const present = list.filter((p): p is NodePresence => p !== null);

  if (present.length === 0) return null;

  const status = STATUS_ORDER.find((s) => present.some((p) => p.status === s)) ?? 'offline';
  const primary = present.find((p) => p.activities.length > 0) ?? present[0];

  return { status, game: primary.game ?? null, activities: primary.activities };
}

export function localPresenceOf(userId: string): NodePresence | null {
  const sessions = (ctx.userSessions.get(userId) ?? []).filter((s) => !s.dead);

  return combinePresences(
    sessions.map((s) => ({
      status: s.presence.status,
      game: s.presence.game ?? null,
      activities: s.presence.activities,
    })),
  );
}

class ClusterPresence {
  private bus: EventBus | null = null;
  private nodeId = '';
  private deliver: Deliver | null = null;
  private readonly startedAt = Date.now();

  private remote = new Map<string, Map<string, NodePresence>>();
  private nodes = new Map<string, { startedAt: number; lastSeen: number }>();
  private watchers: NodeWatcher[] = [];
  private timer: NodeJS.Timeout | null = null;
  private unsubscribe: (() => void) | null = null;

  start(bus: EventBus, nodeId: string, deliver: Deliver) {
    if (bus.kind === 'local') return;

    this.bus = bus;
    this.nodeId = nodeId;
    this.deliver = deliver;
    this.unsubscribe = bus.subscribe(subjects.cluster, (event) => this.handle(event));

    this.timer = setInterval(() => {
      void this.heartbeat();
      void this.sweep();
    }, HEARTBEAT_MS);

    void this.heartbeat();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);

    this.unsubscribe?.();
    this.timer = null;
    this.unsubscribe = null;
    this.bus = null;
  }

  watchNodes(watcher: NodeWatcher) {
    this.watchers.push(watcher);
  }

  remoteFor(userId: string): NodePresence[] {
    return [...(this.remote.get(userId)?.values() ?? [])];
  }

  nodeList(): string[] {
    return [...this.nodes.keys()];
  }

  async announce(userId: string): Promise<void> {
    if (!this.bus) return;

    const presence = localPresenceOf(userId);

    await this.send(CLUSTER.PRESENCE, {
      userId,
      presence: presence && presence.status !== 'offline' ? presence : null,
    } satisfies PresenceEntry);
  }

  private async heartbeat() {
    if (!this.bus?.isConnected()) return;

    await this.send(CLUSTER.HEARTBEAT, { startedAt: this.startedAt });
  }

  private async sendSnapshot() {
    const entries: PresenceEntry[] = [];

    for (const userId of ctx.userSessions.keys()) {
      const presence = localPresenceOf(userId);

      if (presence && presence.status !== 'offline') entries.push({ userId, presence });
    }

    await this.send(CLUSTER.SNAPSHOT, { entries });
  }

  private handle(event: BusEvent) {
    if (event.origin === this.nodeId) return;

    const node = event.origin;

    switch (event.type) {
      case CLUSTER.HEARTBEAT: {
        const { startedAt } = event.data as { startedAt: number };
        const known = this.nodes.get(node);

        this.nodes.set(node, { startedAt, lastSeen: Date.now() });

        if (known?.startedAt === startedAt) return;

        if (known) {
          logText(`Node "${node}" restarted`, 'OLDCORD');
          this.dropNode(node);

          for (const watcher of this.watchers) watcher.left(node);
        } else {
          logText(`Node "${node}" joined the cluster`, 'OLDCORD');
        }

        void this.sendSnapshot();

        for (const watcher of this.watchers) watcher.joined(node);

        return;
      }
      case CLUSTER.SNAPSHOT: {
        const { entries } = event.data as { entries: PresenceEntry[] };

        this.dropNode(node);

        for (const entry of entries) this.set(node, entry);

        return;
      }
      case CLUSTER.PRESENCE: {
        this.set(node, event.data as PresenceEntry);
        return;
      }
    }
  }

  private set(node: string, { userId, presence }: PresenceEntry) {
    let byNode = this.remote.get(userId);

    if (!presence) {
      byNode?.delete(node);

      if (byNode?.size === 0) this.remote.delete(userId);

      return;
    }

    if (!byNode) {
      byNode = new Map();
      this.remote.set(userId, byNode);
    }

    byNode.set(node, presence);
  }

  private dropNode(node: string): string[] {
    const dropped: string[] = [];

    for (const [userId, byNode] of this.remote) {
      if (!byNode.delete(node)) continue;

      dropped.push(userId);

      if (byNode.size === 0) this.remote.delete(userId);
    }

    return dropped;
  }

  private async sweep() {
    const now = Date.now();

    for (const [node, info] of this.nodes) {
      if (now - info.lastSeen < NODE_TIMEOUT_MS) continue;

      this.nodes.delete(node);

      const dropped = this.dropNode(node);

      for (const watcher of this.watchers) watcher.left(node);

      logText(
        `Node "${node}" stopped responding, marking ${dropped.length.toString()} user(s) offline`,
        'error',
      );

      await this.announceOfflineLocally(dropped);
    }
  }

  private async announceOfflineLocally(userIds: string[]) {
    if (!this.deliver || userIds.length === 0) return;

    for (const userId of userIds) {
      if (combinePresences([localPresenceOf(userId), ...this.remoteFor(userId)])) continue;

      try {
        const [user, memberships, friends] = await Promise.all([
          prisma.user.findUnique({
            where: { id: userId },
            select: { id: true, username: true, discriminator: true, avatar: true, bot: true },
          }),
          prisma.member.findMany({
            where: { user_id: userId },
            select: { guild_id: true, roles: true, nick: true },
          }),
          prisma.relationship.findMany({
            where: {
              type: RelationshipType.FRIEND,
              OR: [{ user_id_1: userId }, { user_id_2: userId }],
            },
            select: { user_id_1: true, user_id_2: true },
          }),
        ]);

        if (!user) continue;

        const offline = { status: 'offline', game: null, activities: [], user };

        for (const m of memberships) {
          const guild: Audience = { kind: 'guild', guildId: m.guild_id };

          await this.deliver(
            this.event(guild, 'PRESENCE_UPDATE', {
              ...offline,
              guild_id: m.guild_id,
              nick: m.nick ?? null,
              roles: m.roles,
            }),
          );
          await this.deliver(this.event(guild, CONTROL.SYNC_MEMBER_LIST, { userId }));
        }

        for (const r of friends) {
          const friendId = r.user_id_1 === userId ? r.user_id_2 : r.user_id_1;

          await this.deliver(
            this.event({ kind: 'user', userId: friendId }, 'PRESENCE_UPDATE', {
              ...offline,
              guild_id: null,
              roles: [],
            }),
          );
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
    if (!this.bus) return;

    await this.bus.publish(subjects.cluster, this.event({ kind: 'cluster' }, type, data));
  }
}

export const clusterPresence = new ClusterPresence();
