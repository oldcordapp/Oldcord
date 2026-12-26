import type { Config } from '../types/config.ts';
import { LocalBus } from './localBus.ts';
import type { EventBus } from './types.ts';

export { deliverLocally } from './delivery.ts';
export { events } from './publish.ts';
export { sessionIndex } from './sessionIndex.ts';
export type { Audience, BusEvent, EventBus } from './types.ts';

/**
 * Picks the bus from config. Missing "bus" means local, so configs written before
 * this change keep working.
 */
export function createBus(config: Config): EventBus {
  const type = config.bus?.type ?? 'local';

  switch (type) {
    case 'local':
      return new LocalBus();
    case 'nats':
      // Later: `return await NatsBus.connect(config.bus.servers)` in ./natsBus.ts,
      // loading the optional `nats` package with a dynamic import() like erlpack.
      throw new Error('bus.type "nats" is not implemented yet. Use "local".');
    default:
      throw new Error(`Unknown bus.type "${String(type)}" in config.json`);
  }
}
