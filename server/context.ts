import type { EventBus } from './bus/types.ts';
import type { GatewayServer } from './gateway.ts';
import type Emailer from './helpers/emailer.ts';
import type { MediaRelayServer } from './mrserver.ts';
import type { Config } from './types/config.ts';
import type { Session } from './types/session.ts';
import type { VoiceState } from './types/voice.ts';

interface AppContext {
  gateway: GatewayServer | null;
  sessions: Map<string, Session>;
  userSessions: Map<string, Session[]>;
  slowmodeCache: Map<string, number>;
  guild_voice_states: Map<string, VoiceState[]>;
  gatewayIntentMap: Map<string, number>;
  using_media_relay: boolean;
  emailer: Emailer | null;
  config: Config | null;
  mrServer: MediaRelayServer | null;
  full_url: string;
  invitesPerUser: number;
  protocol_url: string;
  bus: EventBus | null;
  nodeId: string;
}

const ctx: AppContext = {
  gateway: null,
  sessions: new Map(),
  userSessions: new Map(),
  slowmodeCache: new Map(),
  guild_voice_states: new Map(),
  gatewayIntentMap: new Map(),
  using_media_relay: false,
  emailer: null,
  config: null,
  mrServer: null,
  full_url: '',
  invitesPerUser: 0,
  protocol_url: '',
  bus: null,
  nodeId: 'main',
};

export default ctx;
