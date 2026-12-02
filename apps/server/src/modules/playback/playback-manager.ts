import { randomBytes } from 'node:crypto';
import { deriveTimeParam, DeviceError, type DeviceRef, type PlaybackSource, type RecordingInfo, type RecordingSearchResult } from '@unoview/device-sdk';
import type { FastifyBaseLogger } from 'fastify';
import type { GatewayResolver } from '../../context.js';
import { badRequest, deviceErrorToHttp, forbidden, HttpError, notFound } from '../../lib/errors.js';
import type { CameraDto, DeviceService } from '../devices/device-service.js';
import type { MediaResolver } from '../media/media-resolver.js';
import { PLAYBACK_PREFIX } from '../media/stream-manager.js';

export interface PlaybackState {
  id: string;
  cameraId: string;
  state: 'playing' | 'paused' | 'stopped';
  /** Estimated current media time (device clock, UTC). */
  position: string;
  start: string;
  end: string | null;
  scale: number;
  sourceKind: PlaybackSource['kind'];
  supportsScale: boolean;
  supportsReverse: boolean;
  /** Increments every time the media pipeline is rebuilt (seek/resume/speed); clients reconnect on change. */
  generation: number;
  ready: boolean;
  error: string | null;
}

interface Playback {
  id: string;
  userId: string;
  cameraId: string;
  siteId: string;
  playbackDeviceId: string;
  ref: DeviceRef;
  channel: number;
  recordingToken: string | undefined;
  end: Date | undefined;
  scale: number;
  state: 'playing' | 'paused' | 'stopped';
  /** Media time at which the current generation started. */
  basePosition: Date;
  /** Wall time when upstream PLAY succeeded for the current generation. */
  playStartedAt: Date | null;
  pausedPosition: Date | null;
  source: PlaybackSource | null;
  sessionId: string | null;
  pathName: string | null;
  generation: number;
  lastActivity: number;
}

const IDLE_TIMEOUT_MS = 30 * 60_000;
const MAX_PER_USER = 16;

/**
 * Recorded playback.
 *
 *   NVR/camera replay RTSP --(UNOview RTSP proxy: Require onvif-replay, Range clock=...)--> MediaMTX pb_ path --> WebRTC/HLS
 *
 * The NVR used for playback can differ from the device used for live view
 * (camera.playback_device_id), so recordings on an NVR are reachable even when
 * live video comes straight from the camera.
 *
 * Seek / resume / speed change rebuild the pipeline at the new position: a new
 * RTSP PLAY with a new Range is the portable way to reposition ONVIF replay.
 */
export class PlaybackManager {
  private readonly sessions = new Map<string, Playback>();
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly deps: {
      devices: DeviceService;
      gateways: GatewayResolver;
      media: MediaResolver;
      log: FastifyBaseLogger;
    },
  ) {
    this.timer = setInterval(() => void this.reap(), 60_000);
    this.timer.unref();
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    for (const id of [...this.sessions.keys()]) await this.stop(id).catch(() => undefined);
  }

  private async target(camera: CameraDto): Promise<{ ref: DeviceRef; siteId: string; deviceId: string; channel: number }> {
    const deviceId = camera.playbackDeviceId ?? camera.deviceId;
    const { ref, siteId } = await this.deps.devices.ref(deviceId);
    return { ref, siteId, deviceId, channel: camera.playbackDeviceId ? (camera.playbackChannel ?? camera.channel) : camera.channel };
  }

  /** Match device recordings to this camera's channel. */
  private recordingsForCamera(camera: CameraDto, channel: number, all: RecordingInfo[], usingSeparateNvr: boolean): RecordingInfo[] {
    if (camera.recordingToken) return all.filter((r) => r.token === camera.recordingToken);
    if (all.length <= 1) return all;
    if (!usingSeparateNvr) {
      const bySource = all.filter((r) => r.sourceVideoToken && r.sourceVideoToken === camera.videoSourceToken);
      if (bySource.length) return bySource;
    }
    // Common NVR patterns: names/ids ending in the channel number ("CH1", "Channel 1", "..._1").
    const re = new RegExp(`(^|\\D)0*${channel}$`);
    const byName = all.filter((r) => re.test(r.sourceName ?? '') || re.test(r.token) || re.test(r.sourceVideoToken ?? ''));
    if (byName.length) return byName;
    // Last resort: ordinal position.
    const ordinal = [...all].sort((a, b) => a.token.localeCompare(b.token, undefined, { numeric: true }))[channel - 1];
    return ordinal ? [ordinal] : [];
  }

  async search(camera: CameraDto, from: Date, to: Date): Promise<RecordingSearchResult & { channel: number; playbackDeviceId: string }> {
    if (!(to > from)) throw badRequest('"to" must be after "from"');
    if (to.getTime() - from.getTime() > 31 * 24 * 3600_000) throw badRequest('search range must not exceed 31 days');
    const t = await this.target(camera);
    const gw = await this.deps.gateways.forSite(t.siteId);
    let result: RecordingSearchResult;
    try {
      result = await gw.searchRecordings(t.ref, { from, to, channel: t.channel });
    } catch (err) {
      if (err instanceof DeviceError) {
        if (err.code === 'NOT_SUPPORTED') {
          throw new HttpError(501, 'NOT_SUPPORTED', 'this device does not expose ONVIF recording search (Profile G). Assign an NVR as the playback device, or use a vendor adapter.');
        }
        throw deviceErrorToHttp(err);
      }
      throw err;
    }
    const mine = this.recordingsForCamera(camera, t.channel, result.recordings, Boolean(camera.playbackDeviceId));
    const tokens = new Set(mine.map((r) => r.token));
    const notes = [...result.notes];
    if (result.recordings.length > 1 && !camera.recordingToken) notes.push('Recordings were matched to this channel automatically. If the footage belongs to another channel, set the recording token in the camera settings.');
    return { recordings: mine, segments: result.segments.filter((s) => tokens.has(s.recordingToken)), notes, channel: t.channel, playbackDeviceId: t.deviceId };
  }

  async start(userId: string, camera: CameraDto, opts: { start: Date; end?: Date | undefined; scale?: number | undefined; recordingToken?: string | undefined }): Promise<PlaybackState> {
    const mine = [...this.sessions.values()].filter((s) => s.userId === userId && s.state !== 'stopped');
    if (mine.length >= MAX_PER_USER) throw badRequest(`at most ${MAX_PER_USER} concurrent playback sessions`);
    const t = await this.target(camera);
    let recordingToken = opts.recordingToken ?? camera.recordingToken ?? undefined;
    if (!recordingToken) {
      // Find the recording that covers the requested start.
      try {
        const res = await this.search(camera, new Date(opts.start.getTime() - 60_000), opts.end ?? new Date(opts.start.getTime() + 3600_000));
        recordingToken = res.recordings[0]?.token;
      } catch (err) {
        // Vendor adapters can play back without ONVIF search.
        if (!(err instanceof HttpError && err.code === 'NOT_SUPPORTED')) throw err;
      }
    }
    const pb: Playback = {
      id: randomBytes(12).toString('hex'),
      userId,
      cameraId: camera.id,
      siteId: t.siteId,
      playbackDeviceId: t.deviceId,
      ref: t.ref,
      channel: t.channel,
      recordingToken,
      end: opts.end,
      scale: opts.scale ?? 1,
      state: 'playing',
      basePosition: opts.start,
      playStartedAt: null,
      pausedPosition: null,
      source: null,
      sessionId: null,
      pathName: null,
      generation: 0,
      lastActivity: Date.now(),
    };
    this.sessions.set(pb.id, pb);
    try {
      await this.build(pb, opts.start);
    } catch (err) {
      this.sessions.delete(pb.id);
      throw err;
    }
    return this.state(pb.id, userId);
  }

  /** (Re)build the media pipeline at `position`. */
  private async build(pb: Playback, position: Date): Promise<void> {
    await this.teardown(pb);
    const gw = await this.deps.gateways.forSite(pb.siteId);
    let source: PlaybackSource;
    try {
      source = await gw.getPlaybackSource(pb.ref, {
        ...(pb.recordingToken && { recordingToken: pb.recordingToken }),
        channel: pb.channel,
        start: position,
        ...(pb.end && { end: pb.end }),
      });
    } catch (err) {
      if (err instanceof DeviceError) throw deviceErrorToHttp(err);
      throw err;
    }
    if (pb.scale !== 1 && !source.supportsScale) pb.scale = 1;
    if (pb.scale < 0 && !source.supportsReverse) pb.scale = 1;
    const session = await gw.createMediaSession({
      upstreamUri: source.uri,
      credentials: pb.ref.target.credentials,
      mode: source.kind === 'onvif-replay' ? 'onvif-replay' : 'passthrough',
      // Vendor URLs encode the start time: let the proxy resume from the current position after a drop.
      ...(source.kind === 'vendor-rtsp' && deriveTimeParam(source.uri, position) && { timeParam: deriveTimeParam(source.uri, position)! }),
      start: position,
      ...(pb.end && { end: pb.end }),
      scale: pb.scale,
      ttlMs: IDLE_TIMEOUT_MS,
    });
    pb.generation += 1;
    const pathName = `${PLAYBACK_PREFIX}${pb.id}_${pb.generation}`;
    try {
      await (await this.deps.media.forSite(pb.siteId)).upsertPath(pathName, {
        source: session.url,
        sourceOnDemand: true,
        sourceOnDemandStartTimeout: '20s',
        sourceOnDemandCloseAfter: '10s',
        rtspTransport: 'tcp',
      });
    } catch (err) {
      await gw.closeMediaSession(session.id).catch(() => undefined);
      throw err;
    }
    pb.source = source;
    pb.sessionId = session.id;
    pb.pathName = pathName;
    pb.basePosition = position;
    pb.playStartedAt = null;
    pb.state = 'playing';
    pb.pausedPosition = null;
  }

  private async teardown(pb: Playback): Promise<void> {
    if (pb.pathName) {
      const media = await this.deps.media.forSite(pb.siteId).catch(() => null);
      await media?.deletePath(pb.pathName).catch(() => undefined);
    }
    if (pb.sessionId) {
      const gw = await this.deps.gateways.forSite(pb.siteId).catch(() => null);
      await gw?.closeMediaSession(pb.sessionId).catch(() => undefined);
    }
    pb.pathName = null;
    pb.sessionId = null;
  }

  /** Sync with the proxy: the latest upstream PLAY time and the media position it played from. */
  private async refreshPlayStart(pb: Playback): Promise<void> {
    if (!pb.sessionId) return;
    const gw = await this.deps.gateways.forSite(pb.siteId).catch(() => null);
    const info = await gw?.getMediaSession(pb.sessionId).catch(() => undefined);
    if (info?.playStartedAt) {
      pb.playStartedAt = new Date(info.playStartedAt);
      if (info.playPosition) pb.basePosition = new Date(info.playPosition);
    }
  }

  private position(pb: Playback): Date {
    if (pb.state === 'paused' && pb.pausedPosition) return pb.pausedPosition;
    if (!pb.playStartedAt) return pb.basePosition;
    const elapsed = (Date.now() - pb.playStartedAt.getTime()) * pb.scale;
    let pos = new Date(pb.basePosition.getTime() + elapsed);
    if (pb.end && pos > pb.end) pos = pb.end;
    return pos;
  }

  private get(id: string, userId: string): Playback {
    const pb = this.sessions.get(id);
    if (!pb) throw notFound('playback session');
    if (pb.userId !== userId) throw forbidden();
    pb.lastActivity = Date.now();
    return pb;
  }

  /** Current MediaMTX path for a playback (for WHEP/HLS proxying). */
  pathFor(id: string, userId: string): { pathName: string; siteId: string } {
    const pb = this.get(id, userId);
    if (pb.state !== 'playing' || !pb.pathName) throw badRequest('playback is not playing');
    return { pathName: pb.pathName, siteId: pb.siteId };
  }

  async state(id: string, userId: string): Promise<PlaybackState> {
    const pb = this.get(id, userId);
    await this.refreshPlayStart(pb);
    let error: string | null = null;
    let ready = false;
    if (pb.sessionId && pb.pathName) {
      const gw = await this.deps.gateways.forSite(pb.siteId).catch(() => null);
      const info = await gw?.getMediaSession(pb.sessionId).catch(() => undefined);
      error = info?.lastError ?? null;
      ready = (await this.deps.media.forSite(pb.siteId).then((m) => m.pathState(pb.pathName!)).catch(() => null))?.ready ?? false;
    }
    return {
      id: pb.id,
      cameraId: pb.cameraId,
      state: pb.state,
      position: this.position(pb).toISOString(),
      start: pb.basePosition.toISOString(),
      end: pb.end?.toISOString() ?? null,
      scale: pb.scale,
      sourceKind: pb.source?.kind ?? 'onvif-replay',
      supportsScale: pb.source?.supportsScale ?? false,
      supportsReverse: pb.source?.supportsReverse ?? false,
      generation: pb.generation,
      ready,
      error,
    };
  }

  async pause(id: string, userId: string): Promise<PlaybackState> {
    const pb = this.get(id, userId);
    if (pb.state === 'playing') {
      await this.refreshPlayStart(pb);
      const pos = this.position(pb);
      await this.teardown(pb);
      pb.state = 'paused';
      pb.pausedPosition = pos;
    }
    return this.state(id, userId);
  }

  async resume(id: string, userId: string): Promise<PlaybackState> {
    const pb = this.get(id, userId);
    if (pb.state === 'paused') await this.build(pb, pb.pausedPosition ?? pb.basePosition);
    return this.state(id, userId);
  }

  async seek(id: string, userId: string, to: Date): Promise<PlaybackState> {
    const pb = this.get(id, userId);
    if (pb.end && to > pb.end) throw badRequest('seek position is after the end of the playback window');
    await this.build(pb, to);
    return this.state(id, userId);
  }

  async setSpeed(id: string, userId: string, scale: number): Promise<PlaybackState> {
    const pb = this.get(id, userId);
    if (!pb.source?.supportsScale && scale !== 1) throw new HttpError(501, 'NOT_SUPPORTED', 'this playback source does not support speed control');
    if (scale < 0 && !pb.source?.supportsReverse) throw new HttpError(501, 'NOT_SUPPORTED', 'device does not support reverse playback');
    await this.refreshPlayStart(pb);
    const pos = this.position(pb);
    pb.scale = scale;
    if (pb.state === 'playing') await this.build(pb, pos);
    return this.state(id, userId);
  }

  async stop(id: string, userId?: string): Promise<void> {
    const pb = userId ? this.get(id, userId) : this.sessions.get(id);
    if (!pb) return;
    await this.teardown(pb);
    pb.state = 'stopped';
    this.sessions.delete(id);
  }

  async releaseDevice(deviceId: string): Promise<void> {
    for (const pb of [...this.sessions.values()]) if (pb.playbackDeviceId === deviceId) await this.stop(pb.id);
  }

  private async reap(): Promise<void> {
    const cutoff = Date.now() - IDLE_TIMEOUT_MS;
    for (const pb of [...this.sessions.values()]) if (pb.lastActivity < cutoff) await this.stop(pb.id).catch(() => undefined);
  }

  count(): number {
    return this.sessions.size;
  }
}
