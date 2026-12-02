import { DeviceError } from '@unoview/device-sdk';
import type { FastifyBaseLogger } from 'fastify';
import type { GatewayResolver } from '../../context.js';
import type { Db } from '../../db/db.js';
import { badRequest, deviceErrorToHttp } from '../../lib/errors.js';
import type { CameraDto, DeviceService } from '../devices/device-service.js';
import type { MediaResolver } from './media-resolver.js';

export type StreamRole = 'main' | 'sub';

interface LiveEntry {
  pathName: string;
  sessionId: string;
  siteId: string;
  deviceId: string;
  cameraId: string;
  stream: StreamRole;
  upstreamUri: string;
  sourceUrl: string;
  createdAt: Date;
}

export interface LiveStatus {
  state: 'idle' | 'starting' | 'live' | 'error';
  ready: boolean;
  readers: number;
  tracks: string[];
  error: string | null;
}

export const LIVE_PREFIX = 'live_';
export const PLAYBACK_PREFIX = 'pb_';

/**
 * Live stream lifecycle.
 *
 *   camera RTSP --(UNOview RTSP proxy, passthrough, credentials held here)--> MediaMTX path --> WebRTC/HLS
 *
 * One MediaMTX path per camera+stream: MediaMTX holds a single upstream
 * connection and fans out to every viewer (no duplicate camera connections).
 * `sourceOnDemand` means the camera is only pulled while someone is watching.
 */
export class StreamManager {
  private readonly entries = new Map<string, LiveEntry>();
  private readonly inflight = new Map<string, Promise<LiveEntry>>();

  constructor(
    private readonly deps: {
      db: Db;
      devices: DeviceService;
      gateways: GatewayResolver;
      media: MediaResolver;
      log: FastifyBaseLogger;
    },
  ) {}

  static pathName(cameraId: string, stream: StreamRole): string {
    return `${LIVE_PREFIX}${cameraId.replace(/-/g, '')}_${stream}`;
  }

  /** Remove paths left over from a previous server process on the central MediaMTX (their proxy sessions are gone). */
  async reconcile(): Promise<number> {
    const gw = this.deps.media.local;
    const names = await gw.listConfiguredPaths();
    const stale = names.filter((n) => n.startsWith(LIVE_PREFIX) || n.startsWith(PLAYBACK_PREFIX));
    for (const n of stale) await gw.deletePath(n);
    return stale.length;
  }

  async ensure(camera: CameraDto, stream: StreamRole, opts: { force?: boolean } = {}): Promise<string> {
    if (!camera.enabled) throw badRequest('camera is disabled');
    const key = `${camera.id}:${stream}`;
    const pending = this.inflight.get(key);
    if (pending) return (await pending).pathName;
    const run = this.ensureInner(camera, stream, key, opts.force ?? false).finally(() => this.inflight.delete(key));
    this.inflight.set(key, run);
    return (await run).pathName;
  }

  private async ensureInner(camera: CameraDto, stream: StreamRole, key: string, force: boolean): Promise<LiveEntry> {
    const existing = this.entries.get(key);
    const gateway = await this.deps.gateways.forSite(camera.siteId);
    const media = await this.deps.media.forSite(camera.siteId);
    if (existing && !force) {
      const session = await gateway.getMediaSession(existing.sessionId).catch(() => undefined);
      if (session) {
        // Self-heal: the media gateway may have restarted and lost its dynamic paths.
        if (!(await media.hasPath(existing.pathName))) {
          await media.upsertPath(existing.pathName, this.pathConfig(existing.sourceUrl));
          this.deps.log.warn({ pathName: existing.pathName }, 'media gateway path was missing; re-created');
        }
        return existing;
      }
    }

    const profileToken = stream === 'sub' ? (camera.subProfileToken ?? camera.mainProfileToken) : camera.mainProfileToken;
    if (!profileToken) throw badRequest('camera has no media profile for this stream');

    const { ref } = await this.deps.devices.ref(camera.deviceId);
    let upstreamUri: string | null = null;
    if (!force) {
      const { rows } = await this.deps.db.query('SELECT stream_uri FROM media_profiles WHERE device_id = $1 AND token = $2', [camera.deviceId, profileToken]);
      upstreamUri = rows[0]?.stream_uri ?? null;
    }
    if (!upstreamUri) {
      try {
        upstreamUri = (await gateway.getStreamUri(ref, profileToken)).uri;
      } catch (err) {
        if (err instanceof DeviceError) throw deviceErrorToHttp(err);
        throw err;
      }
      await this.deps.db.query('UPDATE media_profiles SET stream_uri = $3 WHERE device_id = $1 AND token = $2', [camera.deviceId, profileToken, upstreamUri]);
    }

    const session = await gateway.createMediaSession({
      upstreamUri,
      credentials: ref.target.credentials,
      mode: 'passthrough',
      ttlMs: null,
    });
    const pathName = StreamManager.pathName(camera.id, stream);
    try {
      await media.upsertPath(pathName, this.pathConfig(session.url));
    } catch (err) {
      await gateway.closeMediaSession(session.id).catch(() => undefined);
      throw err;
    }
    if (existing) await gateway.closeMediaSession(existing.sessionId).catch(() => undefined);
    const entry: LiveEntry = {
      pathName,
      sessionId: session.id,
      siteId: camera.siteId,
      deviceId: camera.deviceId,
      cameraId: camera.id,
      stream,
      upstreamUri,
      sourceUrl: session.url,
      createdAt: new Date(),
    };
    this.entries.set(key, entry);
    this.deps.log.info({ cameraId: camera.id, stream, pathName }, 'live path configured');
    return entry;
  }

  private pathConfig(source: string) {
    return { source, sourceOnDemand: true, sourceOnDemandStartTimeout: '15s', sourceOnDemandCloseAfter: '15s', rtspTransport: 'tcp' as const };
  }

  async status(cameraId: string, stream: StreamRole): Promise<LiveStatus> {
    const entry = this.entries.get(`${cameraId}:${stream}`);
    if (!entry) return { state: 'idle', ready: false, readers: 0, tracks: [], error: null };
    const [state, session] = await Promise.all([
      this.deps.media.forSite(entry.siteId).then((m) => m.pathState(entry.pathName)).catch(() => null),
      (await this.deps.gateways.forSite(entry.siteId)).getMediaSession(entry.sessionId).catch(() => undefined),
    ]);
    const error = session?.lastError ?? null;
    const ready = state?.ready ?? false;
    return {
      state: ready ? 'live' : error ? 'error' : state && state.readers > 0 ? 'starting' : 'idle',
      ready,
      readers: state?.readers ?? 0,
      tracks: state?.tracks ?? [],
      error,
    };
  }

  /** Tear down everything for a device (deleted, credentials changed, re-probed). */
  async releaseDevice(deviceId: string): Promise<void> {
    for (const [key, entry] of [...this.entries]) {
      if (entry.deviceId !== deviceId) continue;
      this.entries.delete(key);
      const media = await this.deps.media.forSite(entry.siteId).catch(() => null);
      await media?.deletePath(entry.pathName).catch(() => undefined);
      const gw = await this.deps.gateways.forSite(entry.siteId).catch(() => null);
      await gw?.closeMediaSession(entry.sessionId).catch(() => undefined);
    }
  }

  list(): LiveEntry[] {
    return [...this.entries.values()];
  }
}
