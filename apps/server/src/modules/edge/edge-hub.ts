import { randomBytes } from 'node:crypto';
import {
  decodeMessage,
  EDGE_PROTOCOL_VERSION,
  encodeMessage,
  rpcErrorToDeviceError,
  type DeviceGateway,
  type EdgeMessage,
  type MediaGateway,
  type RpcMethod,
  type AnalyticsConfig,
  type AnalyticsStatus,
  type DeviceEvent,
  type WatchState,
  type FaceCropInput,
  type FaceEmbedCropsResult,
  type FaceExtractResult,
  type WorkforceConfig,
  type WorkforceStatus,
} from '@unoview/device-sdk';
import type { FastifyBaseLogger } from 'fastify';
import type { WebSocket } from 'ws';
import type { Db } from '../../db/db.js';
import { randomToken, safeEqual, sha256 } from '../../lib/crypto.js';
import { notFound, unavailable } from '../../lib/errors.js';
import { EdgeMediaGateway } from '../media/edge-media-gateway.js';
import { parseDeviceEvent } from '../alerts/event-schema.js';

const TIMEOUTS: Partial<Record<RpcMethod, number>> = { discover: 25_000, probe: 90_000, searchRecordings: 90_000, faceEmbedCrops: 180_000 };

/** What central does with edge-originated messages (wired to the EventService in app.ts). */
export interface EdgeEventSink {
  onEvent(siteId: string, event: DeviceEvent): void;
  onWatchState(siteId: string, deviceKey: string, state: WatchState, message?: string): void;
  /** The agent said hello (connected and protocol-compatible). */
  onConnected(siteId: string): void;
  /** Attendance observations; resolves with the event ids the agent may forget. */
  onWorkforceEvents?(siteId: string, events: unknown[]): Promise<string[]>;
  onWorkforceHealth?(siteId: string, health: unknown): void;
  /** Opt-in face crops of an unidentified person. */
  onWorkforceFaces?(siteId: string, shots: unknown): void;
  /** Log lines shipped from the edge machine. */
  onLogs?(siteId: string, lines: unknown): void;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/** One connected edge agent; implements DeviceGateway by RPC. */
export class EdgeConnection {
  private readonly pending = new Map<string, Pending>();
  readonly gateway: DeviceGateway;
  readonly media: MediaGateway;
  hello: Extract<EdgeMessage, { type: 'hello' }> | null = null;
  private alive = true;
  private readonly heartbeat: NodeJS.Timeout;

  constructor(
    readonly agentId: string,
    readonly siteId: string,
    private readonly socket: WebSocket,
    private readonly log: FastifyBaseLogger,
    private readonly onClose: () => void,
    private readonly sink: () => EdgeEventSink | undefined,
  ) {
    this.media = new EdgeMediaGateway((method, params) => this.call(method, params));
    const call = (method: RpcMethod) => (...params: unknown[]) => this.call(method, params);
    this.gateway = {
      discover: call('discover') as DeviceGateway['discover'],
      probe: call('probe') as DeviceGateway['probe'],
      getStreamUri: call('getStreamUri') as DeviceGateway['getStreamUri'],
      getRecordingSummary: call('getRecordingSummary') as DeviceGateway['getRecordingSummary'],
      searchRecordings: call('searchRecordings') as DeviceGateway['searchRecordings'],
      getPlaybackSource: call('getPlaybackSource') as DeviceGateway['getPlaybackSource'],
      createMediaSession: call('createMediaSession') as DeviceGateway['createMediaSession'],
      getMediaSession: call('getMediaSession') as DeviceGateway['getMediaSession'],
      closeMediaSession: call('closeMediaSession') as DeviceGateway['closeMediaSession'],
      invalidate: call('invalidate') as DeviceGateway['invalidate'],
      ping: call('ping') as DeviceGateway['ping'],
      ptzMove: call('ptzMove') as DeviceGateway['ptzMove'],
      ptzStop: call('ptzStop') as DeviceGateway['ptzStop'],
      ptzGetPresets: call('ptzGetPresets') as DeviceGateway['ptzGetPresets'],
      ptzGotoPreset: call('ptzGotoPreset') as DeviceGateway['ptzGotoPreset'],
      ptzSetPreset: call('ptzSetPreset') as DeviceGateway['ptzSetPreset'],
      ptzRemovePreset: call('ptzRemovePreset') as DeviceGateway['ptzRemovePreset'],
      ptzFocus: call('ptzFocus') as DeviceGateway['ptzFocus'],
      ptzIris: call('ptzIris') as DeviceGateway['ptzIris'],
      watchEvents: call('watchEvents') as DeviceGateway['watchEvents'],
      unwatchEvents: call('unwatchEvents') as DeviceGateway['unwatchEvents'],
      getSnapshot: call('getSnapshot') as DeviceGateway['getSnapshot'],
    };
    socket.on('message', (data) => this.onMessage(String(data)));
    socket.on('pong', () => (this.alive = true));
    socket.on('close', () => this.shutdown());
    socket.on('error', () => this.shutdown());
    this.heartbeat = setInterval(() => {
      if (!this.alive) {
        socket.terminate();
        return;
      }
      this.alive = false;
      socket.ping();
    }, 20_000);
    this.heartbeat.unref();
  }

  private shutdown(): void {
    clearInterval(this.heartbeat);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(unavailable('edge agent disconnected'));
    }
    this.pending.clear();
    this.onClose();
  }

  close(): void {
    this.socket.close(4000, 'replaced');
  }

  private onMessage(text: string): void {
    let msg: EdgeMessage;
    try {
      msg = decodeMessage(text);
    } catch {
      this.log.warn({ agentId: this.agentId }, 'invalid message from edge agent');
      return;
    }
    if (msg.type === 'hello') {
      if (msg.protocol !== EDGE_PROTOCOL_VERSION) {
        this.socket.close(4002, 'protocol version mismatch');
        return;
      }
      this.hello = msg;
      this.sink()?.onConnected(this.siteId);
      return;
    }
    // Events/watch states are only trusted after a compatible hello. The site comes from the
    // authenticated connection, never from the message.
    if (msg.type === 'event') {
      if (!this.hello) return;
      const event = parseDeviceEvent(msg.event);
      if (event) this.sink()?.onEvent(this.siteId, event);
      else this.log.warn({ agentId: this.agentId }, 'invalid event from edge agent');
      return;
    }
    if (msg.type === 'watch') {
      if (!this.hello || typeof msg.key !== 'string') return;
      this.sink()?.onWatchState(this.siteId, msg.key, msg.state, typeof msg.message === 'string' ? msg.message.slice(0, 300) : undefined);
      return;
    }
    if (msg.type === 'res') {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(rpcErrorToDeviceError(msg.error));
    }
    if (msg.type === 'workforce') {
      if (!this.hello || !Array.isArray(msg.events)) return;
      void this.sink()
        ?.onWorkforceEvents?.(this.siteId, msg.events)
        .then((ids) => {
          if (ids.length && this.socket.readyState === this.socket.OPEN) this.socket.send(encodeMessage({ type: 'workforceAck', ids }));
        })
        .catch((err) => this.log.warn({ agentId: this.agentId, err: (err as Error).message }, 'workforce events not stored'));
      return;
    }
    if (msg.type === 'workforceHealth') {
      if (this.hello) this.sink()?.onWorkforceHealth?.(this.siteId, msg.health);
      return;
    }
    if (msg.type === 'workforceFaces') {
      if (this.hello) this.sink()?.onWorkforceFaces?.(this.siteId, msg);
      return;
    }
    if (msg.type === 'log') {
      if (this.hello) this.sink()?.onLogs?.(this.siteId, msg.lines);
      return;
    }
    // Edge agents may not send requests to the central service.
  }

  /** Push the analytics configuration (credentials inside; the socket is the authenticated WSS). */
  setAnalyticsConfig(config: AnalyticsConfig): Promise<AnalyticsStatus> {
    return this.call('setAnalyticsConfig', [config]);
  }

  setWorkforceConfig(config: WorkforceConfig): Promise<WorkforceStatus> {
    return this.call('setWorkforceConfig', [config]);
  }

  faceExtract(jpegBase64: string): Promise<FaceExtractResult> {
    return this.call('faceExtract', [jpegBase64]);
  }

  faceEmbedCrops(items: FaceCropInput[], model: string): Promise<FaceEmbedCropsResult> {
    return this.call('faceEmbedCrops', [items, model]);
  }

  call(method: RpcMethod, params: unknown[]): Promise<any> {
    const id = randomBytes(8).toString('hex');
    const wire = encodeMessage({ type: 'req', id, method, params });
    if (Buffer.byteLength(wire) > 8 * 1024 * 1024) return Promise.reject(unavailable('edge message exceeds the transport limit'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(unavailable(`edge agent did not answer ${method} in time`));
      }, TIMEOUTS[method] ?? 30_000);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.send(wire);
    });
  }
}

export class EdgeHub {
  private readonly connections = new Map<string, EdgeConnection>(); // by siteId
  private sink: EdgeEventSink | undefined;

  constructor(
    private readonly db: Db,
    private readonly log: FastifyBaseLogger,
  ) {}

  setEventSink(sink: EdgeEventSink): void {
    this.sink = sink;
  }

  /** Create (or rotate) the agent credential for an edge site. The token is returned once. */
  async provision(siteId: string, name: string): Promise<{ agentId: string; token: string }> {
    const secret = randomToken(32);
    const { rows } = await this.db.query(
      `INSERT INTO edge_agents (site_id, name, token_hash) VALUES ($1, $2, $3)
       ON CONFLICT (site_id) DO UPDATE SET token_hash = EXCLUDED.token_hash, name = EXCLUDED.name, revoked = false
       RETURNING id`,
      [siteId, name, sha256(secret)],
    );
    const agentId: string = rows[0].id;
    this.connections.get(siteId)?.close();
    return { agentId, token: `${agentId}.${secret}` };
  }

  async revoke(siteId: string): Promise<void> {
    await this.db.query('UPDATE edge_agents SET revoked = true WHERE site_id = $1', [siteId]);
    this.connections.get(siteId)?.close();
  }

  /** Verify `Bearer <agentId>.<secret>`. */
  async authenticate(authorization: string | undefined): Promise<{ agentId: string; siteId: string } | null> {
    const m = /^Bearer ([0-9a-f-]{36})\.([A-Za-z0-9_-]{20,128})$/.exec(authorization ?? '');
    if (!m) return null;
    const { rows } = await this.db.query('SELECT id, site_id, token_hash, revoked FROM edge_agents WHERE id = $1', [m[1]]);
    const r = rows[0];
    if (!r || r.revoked || !safeEqual(r.token_hash, sha256(m[2]!))) return null;
    return { agentId: r.id, siteId: r.site_id };
  }

  attach(agentId: string, siteId: string, socket: WebSocket, remoteIp: string): void {
    this.connections.get(siteId)?.close();
    const conn = new EdgeConnection(agentId, siteId, socket, this.log, () => {
      if (this.connections.get(siteId) === conn) this.connections.delete(siteId);
      this.log.info({ agentId, siteId }, 'edge agent disconnected');
    }, () => this.sink);
    this.connections.set(siteId, conn);
    this.log.info({ agentId, siteId, remoteIp }, 'edge agent connected');
    void this.db.query('UPDATE edge_agents SET last_seen_at = now() WHERE id = $1', [agentId]);
    const t = setInterval(() => {
      if (this.connections.get(siteId) !== conn) return clearInterval(t);
      if (conn.hello) {
        void this.db.query('UPDATE edge_agents SET last_seen_at = now(), agent_version = $2, agent_hostname = $3, media_host = $4 WHERE id = $1', [
          agentId,
          conn.hello.agentVersion,
          conn.hello.hostname,
          conn.hello.mediaHost,
        ]);
      }
    }, 30_000);
    t.unref();
  }

  gatewayFor(siteId: string): DeviceGateway {
    const conn = this.connections.get(siteId);
    if (!conn) throw unavailable('the edge agent for this site is offline');
    return conn.gateway;
  }

  mediaFor(siteId: string): MediaGateway {
    const conn = this.connections.get(siteId);
    if (!conn) throw unavailable('the edge agent for this site is offline');
    return conn.media;
  }

  /** Send analytics config to the site's agent. Rejects when offline or the agent has no analytics module. */
  setAnalyticsConfig(siteId: string, config: AnalyticsConfig): Promise<AnalyticsStatus> {
    const conn = this.connections.get(siteId);
    if (!conn) return Promise.reject(unavailable('the edge agent for this site is offline'));
    return conn.setAnalyticsConfig(config);
  }

  setWorkforceConfig(siteId: string, config: WorkforceConfig): Promise<WorkforceStatus> {
    const conn = this.connections.get(siteId);
    if (!conn) return Promise.reject(unavailable('the edge agent for this site is offline'));
    return conn.setWorkforceConfig(config);
  }

  faceExtract(siteId: string, jpegBase64: string): Promise<FaceExtractResult> {
    const conn = this.connections.get(siteId);
    if (!conn) return Promise.reject(unavailable('the edge agent for this site is offline'));
    return conn.faceExtract(jpegBase64);
  }

  faceEmbedCrops(siteId: string, items: FaceCropInput[], model: string): Promise<FaceEmbedCropsResult> {
    const conn = this.connections.get(siteId);
    if (!conn) return Promise.reject(unavailable('the edge agent for this site is offline'));
    return conn.faceEmbedCrops(items, model);
  }

  /** Opaque connection identity. Capabilities from a previous socket must never authorise an RPC. */
  workforceSession(siteId: string): object | null {
    const client = this.connections.get(siteId);
    return client?.hello ? client : null;
  }

  isOnline(siteId: string): boolean {
    return this.connections.has(siteId);
  }

  async listSites(): Promise<unknown[]> {
    const { rows } = await this.db.query(
      `SELECT s.*, a.id AS agent_id, a.name AS agent_name, a.revoked, a.last_seen_at, a.agent_version, a.agent_hostname, a.media_host,
              (SELECT count(*) FROM devices d WHERE d.site_id = s.id)::int AS device_count
       FROM sites s LEFT JOIN edge_agents a ON a.site_id = s.id ORDER BY s.created_at`,
    );
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      mode: r.mode,
      deviceCount: r.device_count,
      createdAt: new Date(r.created_at).toISOString(),
      agent: r.agent_id
        ? {
            id: r.agent_id,
            name: r.agent_name,
            revoked: r.revoked,
            online: this.isOnline(r.id),
            lastSeenAt: r.last_seen_at ? new Date(r.last_seen_at).toISOString() : null,
            version: r.agent_version,
            hostname: r.agent_hostname,
            mediaHost: r.media_host,
          }
        : null,
    }));
  }

  async siteMode(siteId: string): Promise<'local' | 'edge'> {
    const { rows } = await this.db.query('SELECT mode FROM sites WHERE id = $1', [siteId]);
    if (!rows[0]) throw notFound('site');
    return rows[0].mode;
  }
}
