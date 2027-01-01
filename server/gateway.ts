import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { Server } from 'node:http';
import type { WebSocket } from 'ws';
import { WebSocketServer } from 'ws';
import zlib from 'zlib';

import { events } from './bus/publish.ts';
import { clusterVoice } from './bus/voice.ts';
import ctx from './context.ts';
import { gatewayHandlers } from './handlers/gateway.js';
import globalUtils from './helpers/globalutils.js';
import { logText } from './helpers/logger.ts';
import { GatewayOpcode, type GatewayPayload, parseGatewayPayload } from './types/gateway.ts';

let erlpack: typeof import('erlpack') | null = null;

try {
  erlpack = await import('erlpack');
} catch {
  // shut up eslint
}

const FastDeflation = false;

const DeflationSettings = {
  chunkSize: 65535,
  flush: zlib.constants.Z_SYNC_FLUSH,
  finishFlush: zlib.constants.Z_SYNC_FLUSH,
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
  level: FastDeflation ? zlib.constants.Z_BEST_SPEED : zlib.constants.Z_BEST_COMPRESSION,
};

const HEARTBEAT_INTERVAL = 45000;
const TIMEOUT_MAX = 65000;

const QUIET_OPCODES: number[] = [
  GatewayOpcode.HEARTBEAT,
  GatewayOpcode.IDENTIFY,
  GatewayOpcode.RESUME,
];

export class GatewayServer extends EventEmitter {
  public server: WebSocketServer | null = null;
  private debugLogs = false;

  public debug(message: string) {
    if (this.debugLogs) {
      logText(message, 'GATEWAY');
    }
  }

  public sendPayload(socket: WebSocket, payload: GatewayPayload) {
    const data: string | Buffer =
      socket.wantsEtf && erlpack ? erlpack.pack(payload) : JSON.stringify(payload);

    if (socket.wantsZlib) {
      zlib.deflate(data, DeflationSettings, (err, buffer) => {
        if (err) {
          socket.close(4000, 'Invalid payload');
          return;
        }

        let out = buffer;

        if (!socket.zlibHeader) {
          out = buffer.subarray(2);
        } else {
          socket.zlibHeader = false;
        }

        socket.send(out);
      });
    } else {
      socket.send(data);
    }
  }

  public handleClientConnect(socket: WebSocket, req: IncomingMessage) {
    const reqHost = req.headers.origin ?? req.headers.host;
    const isInstanceLocal = ctx.full_url.includes('localhost');
    const isReqLocal = reqHost?.includes('localhost') ?? reqHost?.includes('127.0.0.1');
    const isBrowser = /Mozilla|Chrome|Safari|Firefox|Edge/i.test(String(req.headers['user-agent']));

    let isSameHost = false;

    if (ctx.full_url === reqHost) {
      isSameHost = true;
    } else if (isInstanceLocal && isReqLocal) {
      const normalizedInstance = ctx.full_url.replace('localhost', '127.0.0.1');
      const normalizedReq = reqHost?.replace('localhost', '127.0.0.1');

      isSameHost = normalizedInstance === normalizedReq;
    } else {
      isSameHost = false;
    }

    let cookies = req.headers.cookie ?? '';

    if (!cookies || !isBrowser) {
      cookies = `release_date=october_5_2017;default_client_build=${globalUtils.config.default_client_build};`;
    }

    if (!cookies && isSameHost && isBrowser && !globalUtils.config.require_release_date_cookie) {
      cookies = `release_date=${globalUtils.config.default_client_build};default_client_build=${globalUtils.config.default_client_build};`;
    }

    if (!cookies || !isBrowser) {
      cookies = `release_date=october_5_2017;default_client_build=${globalUtils.config.default_client_build};`;
    }

    const cookieStore = this.parseCookies(cookies);

    if (
      !cookies &&
      isSameHost &&
      isBrowser &&
      !cookies.includes('release_date') &&
      !globalUtils.config.require_release_date_cookie
    ) {
      cookieStore.release_date = globalUtils.config.default_client_build;
    }

    if (!cookieStore.release_date) {
      cookies += `release_date=october_5_2017;`;
      cookieStore.release_date = 'october_5_2017';
    }

    if (!globalUtils.addClientCapabilities(cookieStore.release_date, socket)) {
      socket.close(4000, 'Invalid release_date');
      return;
    }

    const params = new URLSearchParams(req.url?.split('?')[1]);

    socket.wantsZlib = params.get('compress') === 'zlib-stream';
    socket.zlibHeader = socket.wantsZlib;
    socket.wantsEtf = params.get('encoding') === 'etf';
    socket.apiVersion = Number(params.get('v')) || 6;
    socket.cookieStore = cookieStore;
    socket.inCall = false;

    this.setupHeartbeat(socket);

    this.sendPayload(socket, {
      op: GatewayOpcode.HELLO,
      s: null,
      d: {
        heartbeat_interval: HEARTBEAT_INTERVAL,
        _trace: [JSON.stringify(['oldcord-v4', { micros: 0, calls: ['oldcord-v4'] }])],
      },
    });

    socket.on('message', (data) => void this.handleClientMessage(socket, data as Buffer));
    socket.on('close', () => void this.handleClientClose(socket));
  }

  private setupHeartbeat(socket: WebSocket) {
    const startTimeout = () => {
      if (!socket.hb) return;

      socket.hb.timeout = setTimeout(() => {
        socket.close(4009, 'Session timed out');
      }, TIMEOUT_MAX);
    };

    const reset = () => {
      if (socket.hb) {
        if (socket.hb.timeout) {
          clearTimeout(socket.hb.timeout);
        }
        startTimeout();
      }
    };

    const acknowledge = (d: number) => {
      const ack = { op: GatewayOpcode.HEARTBEAT_ACK, d: d };

      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (socket.session) {
        socket.session.send(ack);
      } else {
        this.sendPayload(socket, ack);
      }
    };

    socket.hb = {
      reset: reset,
      acknowledge: acknowledge,
      timeout: null,
    };

    reset();
  }

  private async handleClientMessage(socket: WebSocket, data: Buffer) {
    socket.hb?.reset();

    let packet: GatewayPayload;

    try {
      const raw =
        socket.wantsEtf && erlpack ? erlpack.unpack(data) : JSON.parse(data.toString('utf-8'));
      packet = parseGatewayPayload(raw);
    } catch (error) {
      this.debug(`Invalid payload: ${error instanceof Error ? error.message : String(error)}`);

      socket.close(4002, 'Invalid payload');
      return;
    }

    try {
      const handler = gatewayHandlers[packet.op];

      if (!QUIET_OPCODES.includes(packet.op)) {
        this.debug(
          `Incoming -> ${socket.wantsEtf ? JSON.stringify(packet) : data.toString('utf-8')}`,
        );
      } //ignore heartbeats, and identify/resume since they contain tokens

      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (handler) {
        await handler(socket, packet as never);
      }
    } catch (error) {
      logText(error, 'error');

      socket.close(4000, 'Invalid payload');
    }
  }

  private parseCookies(cookies: string): Record<string, string> {
    const raw = cookies || '';

    return raw.split(';').reduce<Record<string, string>>((acc, c) => {
      const [k, v] = c.split('=').map((s) => s.trim());
      if (k) acc[k] = v;
      return acc;
    }, {});
  }

  public async handleClientClose(socket: WebSocket) {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (!socket.session) return;

    // An old socket closing after its session resumed on a new one
    if (socket.session.socket !== socket) return;

    socket.session.onClose();

    //Matched by session, so closing one client doesn't pull the user out of a call on another
    for (const { contextId, state } of await clusterVoice.removeSession(socket.session.id)) {
      const left = { ...state, channel_id: null };

      if (state.guild_id) await events.toGuild(state.guild_id, 'VOICE_STATE_UPDATE', left);
      else await events.toPrivateChannel(contextId, 'VOICE_STATE_UPDATE', left);
    }
  }

  public ready(server: Server, debugLogs = false) {
    this.debugLogs = debugLogs;
    this.server = new WebSocketServer({ server, perMessageDeflate: false });

    this.server.on('listening', () => {
      this.debug('Listening for connections');
    });

    this.server.on('connection', (ws, req) => {
      this.handleClientConnect(ws, req);
    });
  }
}

export default new GatewayServer();
