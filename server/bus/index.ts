import type { Config } from '../types/config.ts';
import { LocalBus } from './localBus.ts';
import { NatsBus } from './natsBus.ts';
import type { EventBus } from './types.ts';

export { deliverLocally } from './delivery.ts';
export { clusterLimits } from './limits.ts';
export { clusterPresence } from './presence.ts';
export { events } from './publish.ts';
export { sessionIndex } from './sessionIndex.ts';
export type { Audience, BusEvent, EventBus } from './types.ts';
export { clusterVoice } from './voice.ts';

export function createBus(config: Config, nodeId: string): EventBus {
  const bus = config.bus ?? { type: 'local' };

  switch (bus.type) {
    case 'local':
      return new LocalBus();
    case 'nats':
      if (bus.servers.length === 0)
        throw new Error('bus.servers must list at least one NATS server');

      return new NatsBus(bus, nodeId);
    default:
      throw new Error(
        `Unknown bus.type "${String((bus as { type: unknown }).type)}" in config.json`,
      );
  }
}
