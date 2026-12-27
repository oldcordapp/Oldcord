import { logText } from '../helpers/logger.ts';
import type { BusEvent, BusHandler, EventBus } from './types.ts';

export class LocalBus implements EventBus {
  readonly kind = 'local';

  private handlers = new Map<string, Set<BusHandler>>();

  async publish(subject: string, event: BusEvent): Promise<void> {
    const set = this.handlers.get(subject);

    if (!set || set.size === 0) return; // nobody on this node cares

    await Promise.all(
      [...set].map(async (handler) => {
        try {
          await handler(event);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);

          logText(`Bus handler failed for ${event.type} on ${subject}: ${message}`, 'error');
        }
      }),
    );
  }

  subscribe(subject: string, handler: BusHandler): () => void {
    let set = this.handlers.get(subject);

    if (!set) {
      set = new Set();
      this.handlers.set(subject, set);
    }

    set.add(handler);

    return () => {
      const current = this.handlers.get(subject);

      if (!current) return;

      current.delete(handler);

      if (current.size === 0) this.handlers.delete(subject);
    };
  }

  hasSubscribers(subject: string): boolean {
    return (this.handlers.get(subject)?.size ?? 0) > 0;
  }

  subjects(): string[] {
    return [...this.handlers.keys()];
  }

  isConnected(): boolean {
    return true;
  }

  close(): Promise<void> {
    this.handlers.clear();

    return Promise.resolve();
  }
}
