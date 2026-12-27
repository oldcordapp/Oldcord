import { connect, type NatsConnection, type Subscription } from '@nats-io/transport-node';

import { logText } from '../helpers/logger.ts';
import { LocalBus } from './localBus.ts';
import type { BusEvent, BusHandler, EventBus } from './types.ts';

export interface NatsBusOptions {
  servers: string[];
  token?: string;
  user?: string;
  pass?: string;
}

export class NatsBus implements EventBus {
  readonly kind = 'nats';

  private local = new LocalBus();
  private subscriptions = new Map<string, Subscription>();
  private nc: NatsConnection | null = null;
  private closing = false;
  private options: NatsBusOptions;
  private nodeId: string;

  constructor(options: NatsBusOptions, nodeId: string) {
    this.options = options;
    this.nodeId = nodeId;

    this.connect().catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);

      logText(`Could not connect to NATS: ${message}`, 'error');
    });
  }

  async publish(subject: string, event: BusEvent): Promise<void> {
    let payload: string;

    try {
      payload = JSON.stringify(event);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);

      logText(`Bus event ${event.type} on ${subject} could not be serialized: ${message}`, 'error');
      return;
    }

    await this.local.publish(subject, event);

    if (!this.nc || this.nc.isClosed()) {
      logText(
        `Bus event ${event.type} on ${subject} was not sent to other nodes: NATS is not connected`,
        'error',
      );
      return;
    }

    try {
      this.nc.publish(subject, payload);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);

      logText(
        `Bus event ${event.type} on ${subject} was not sent to other nodes: ${message}`,
        'error',
      );
    }
  }

  subscribe(subject: string, handler: BusHandler): () => void {
    const unsubscribeLocal = this.local.subscribe(subject, handler);

    if (!this.subscriptions.has(subject) && this.nc) {
      this.subscriptions.set(subject, this.subscribeRemote(this.nc, subject));
    }

    return () => {
      unsubscribeLocal();

      if (this.local.hasSubscribers(subject)) return;

      this.subscriptions.get(subject)?.unsubscribe();
      this.subscriptions.delete(subject);
    };
  }

  isConnected(): boolean {
    return !!this.nc && !this.nc.isClosed();
  }

  async close(): Promise<void> {
    this.closing = true;
    this.subscriptions.clear();

    await this.local.close();

    if (this.nc && !this.nc.isClosed()) {
      await this.nc.drain();
    }
  }

  private async connect(): Promise<void> {
    const nc = await connect({
      servers: this.options.servers,
      name: `oldcord-${this.nodeId}`,
      token: this.options.token,
      user: this.options.user,
      pass: this.options.pass,
      noEcho: true,
      maxReconnectAttempts: -1,
      waitOnFirstConnect: true,
    });

    if (this.closing) {
      await nc.close();
      return;
    }

    this.nc = nc;

    //Sessions that connected before NATS was up subscribed locally only
    for (const subject of this.local.subjects()) {
      if (!this.subscriptions.has(subject)) {
        this.subscriptions.set(subject, this.subscribeRemote(nc, subject));
      }
    }

    logText(`Connected to NATS at ${nc.getServer()}`, 'OLDCORD');

    void this.watchStatus(nc);

    void nc.closed().then((err) => {
      if (this.closing) return;

      logText(`NATS connection closed${err ? `: ${err.message}` : ''}`, 'error');
    });
  }

  private subscribeRemote(nc: NatsConnection, subject: string): Subscription {
    return nc.subscribe(subject, {
      callback: (err, msg) => {
        if (err) {
          logText(`NATS subscription ${subject} failed: ${err.message}`, 'error');
          return;
        }

        let event: BusEvent;

        try {
          event = msg.json<BusEvent>();
        } catch {
          logText(`Dropped malformed bus event on ${subject}`, 'error');
          return;
        }

        if (event.origin === this.nodeId) return;

        void this.local.publish(subject, event);
      },
    });
  }

  private async watchStatus(nc: NatsConnection) {
    for await (const status of nc.status()) {
      switch (status.type) {
        case 'disconnect':
          logText(`Lost connection to NATS (${status.server}), reconnecting`, 'error');
          break;
        case 'reconnect':
          logText(`Reconnected to NATS (${status.server})`, 'OLDCORD');
          break;
        case 'error':
          logText(`NATS error: ${status.error.message}`, 'error');
          break;
        default:
          break;
      }
    }
  }
}
