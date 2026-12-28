import type { ClientRateLimitInfo, Options, Store } from 'express-rate-limit';
import { randomUUID } from 'node:crypto';

import ctx from '../context.ts';
import { type BusEvent, CLUSTER, type EventBus, subjects } from './types.ts';

interface RateWindow {
  start: number;
  ms: number;
  hits: number;
}

type HitEntry = [key: string, start: number, ms: number, hits: number];

const FLUSH_MS = 100;
const SWEEP_MS = 30_000;
const MAX_SLOWMODE_MS = 6 * 60 * 60 * 1000;

//Windows are aligned to the epoch so every node agrees on where one starts without talking to each other
const windowStart = (now: number, ms: number) => Math.floor(now / ms) * ms;

class ClusterLimits {
  private bus: EventBus | null = null;
  private nodeId = '';
  private windows = new Map<string, RateWindow>();
  private pending = new Map<string, RateWindow>();
  private flushTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private unsubscribe: (() => void) | null = null;

  start(bus: EventBus, nodeId: string) {
    this.sweepTimer ??= setInterval(() => {
      this.sweep();
    }, SWEEP_MS);
    this.sweepTimer.unref();

    if (bus.kind === 'local') return;

    this.bus = bus;
    this.nodeId = nodeId;
    this.unsubscribe = bus.subscribe(subjects.limits, (event) => {
      this.handle(event);
    });
    this.flushTimer = setInterval(() => {
      void this.flush();
    }, FLUSH_MS);
    this.flushTimer.unref();
  }

  stop() {
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.sweepTimer) clearInterval(this.sweepTimer);

    this.unsubscribe?.();
    this.flushTimer = null;
    this.sweepTimer = null;
    this.unsubscribe = null;
    this.bus = null;
  }

  hit(key: string, ms: number, now = Date.now()): ClientRateLimitInfo {
    const start = windowStart(now, ms);
    let window = this.windows.get(key);

    if (window?.start !== start) {
      window = { start, ms, hits: 0 };
      this.windows.set(key, window);
    }

    window.hits++;

    if (this.bus) {
      const queued = this.pending.get(key);

      if (queued?.start === start) queued.hits++;
      else this.pending.set(key, { start, ms, hits: 1 });
    }

    return { totalHits: window.hits, resetTime: new Date(start + ms) };
  }

  unhit(key: string) {
    const window = this.windows.get(key);

    if (window && window.hits > 0) window.hits--;

    const queued = this.pending.get(key);

    if (queued && queued.hits > 0) queued.hits--;
  }

  peek(key: string, now = Date.now()): ClientRateLimitInfo | undefined {
    const window = this.windows.get(key);

    if (!window || window.start + window.ms <= now) return undefined;

    return { totalHits: window.hits, resetTime: new Date(window.start + window.ms) };
  }

  reset(key: string) {
    this.windows.delete(key);
    this.pending.delete(key);
  }

  noteSlowmode(key: string, at = Date.now()) {
    ctx.slowmodeCache.set(key, at);

    void this.send(CLUSTER.SLOWMODE, { key, at });
  }

  private handle(event: BusEvent) {
    if (event.origin === this.nodeId) return;

    switch (event.type) {
      case CLUSTER.RATELIMIT_HITS: {
        const { hits } = event.data as { hits: HitEntry[] };

        for (const [key, start, ms, count] of hits) {
          const window = this.windows.get(key);

          if (!window || window.start < start) {
            this.windows.set(key, { start, ms, hits: count });
          } else if (window.start === start) {
            window.hits += count;
          }
        }

        return;
      }
      case CLUSTER.SLOWMODE: {
        const { key, at } = event.data as { key: string; at: number };

        if (at > (ctx.slowmodeCache.get(key) ?? 0)) ctx.slowmodeCache.set(key, at);

        return;
      }
    }
  }

  private async flush() {
    if (this.pending.size === 0) return;

    const hits: HitEntry[] = [];

    for (const [key, window] of this.pending) {
      if (window.hits > 0) hits.push([key, window.start, window.ms, window.hits]);
    }

    this.pending.clear();

    if (hits.length > 0) await this.send(CLUSTER.RATELIMIT_HITS, { hits });
  }

  private sweep(now = Date.now()) {
    for (const [key, window] of this.windows) {
      if (window.start + window.ms <= now) this.windows.delete(key);
    }

    for (const [key, at] of ctx.slowmodeCache) {
      if (now - at > MAX_SLOWMODE_MS) ctx.slowmodeCache.delete(key);
    }
  }

  private async send(type: string, data: unknown) {
    if (!this.bus?.isConnected()) return;

    await this.bus.publish(subjects.limits, {
      id: randomUUID(),
      origin: this.nodeId,
      type,
      audience: { kind: 'cluster' },
      data,
    });
  }
}

export const clusterLimits = new ClusterLimits();

export class ClusterRateLimitStore implements Store {
  readonly localKeys = false;
  readonly prefix: string;
  private windowMs = 60_000;

  constructor(prefix: string) {
    this.prefix = prefix;
  }

  init(options: Options) {
    this.windowMs = options.windowMs;
  }

  get(key: string) {
    return clusterLimits.peek(this.prefix + key);
  }

  increment(key: string) {
    return clusterLimits.hit(this.prefix + key, this.windowMs);
  }

  decrement(key: string) {
    clusterLimits.unhit(this.prefix + key);
  }

  resetKey(key: string) {
    clusterLimits.reset(this.prefix + key);
  }
}
