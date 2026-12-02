import { createHash } from 'node:crypto';
import type {
  AdapterContext,
  DeviceAdapter,
  DeviceProbeReport,
  FocusDirection,
  IrisDirection,
  PlaybackRequest,
  PtzController,
  PtzPreset,
  PtzTarget,
  PtzVelocity,
} from '../adapters/adapter.js';
import { AdapterRegistry, probeDevice } from '../adapters/registry.js';
import { DiscoveryService, type DiscoveryOptions, type DiscoveryResult } from '../discovery/ws-discovery.js';
import type { NetworkPolicy } from '../security/network-policy.js';
import { RtspReplayProxy, type ReplaySessionInfo, type ReplaySessionSpec } from '../rtsp/replay-proxy.js';
import {
  DeviceError,
  type DeviceConnectionTarget,
  type PlaybackSource,
  type RecordingSearchQuery,
  type RecordingSearchResult,
  type RecordingSummary,
  type StreamUri,
} from '../types.js';

/** A stored device as the runtime needs it. `key` identifies cache entries. */
export interface DeviceRef {
  key: string;
  adapterId: string;
  target: DeviceConnectionTarget;
}

/**
 * Everything the central application needs from "where the devices are".
 * Implemented locally by DeviceRuntime, and remotely by the server's edge
 * gateway (JSON-RPC over an authenticated outbound WebSocket from the edge agent).
 */
export interface DeviceGateway {
  discover(options: DiscoveryOptions): Promise<DiscoveryResult>;
  probe(target: DeviceConnectionTarget, opts?: { scopes?: string[]; adapterId?: string }): Promise<DeviceProbeReport>;
  getStreamUri(ref: DeviceRef, profileToken: string): Promise<StreamUri>;
  getRecordingSummary(ref: DeviceRef): Promise<RecordingSummary>;
  searchRecordings(ref: DeviceRef, query: RecordingSearchQuery): Promise<RecordingSearchResult>;
  getPlaybackSource(ref: DeviceRef, request: PlaybackRequest): Promise<PlaybackSource>;
  /** Create an RTSP proxy session reachable by the media gateway. */
  createMediaSession(spec: ReplaySessionSpec): Promise<ReplaySessionInfo>;
  getMediaSession(id: string): Promise<ReplaySessionInfo | undefined>;
  closeMediaSession(id: string): Promise<void>;
  invalidate(key: string): Promise<void>;
  /** Lightweight authenticated reachability check used by the health monitor. */
  ping(ref: DeviceRef): Promise<{ latencyMs: number }>;
  /** Continuous move; also the keepalive (the runtime stops the camera if none arrives within PTZ_DEADMAN_MS). */
  ptzMove(ref: DeviceRef, target: PtzTarget, velocity: PtzVelocity, speed?: number): Promise<void>;
  ptzStop(ref: DeviceRef, target: PtzTarget): Promise<void>;
  ptzGetPresets(ref: DeviceRef, target: PtzTarget): Promise<PtzPreset[]>;
  ptzGotoPreset(ref: DeviceRef, target: PtzTarget, presetToken: string): Promise<void>;
  ptzSetPreset(ref: DeviceRef, target: PtzTarget, name: string, presetToken?: string): Promise<PtzPreset>;
  ptzRemovePreset(ref: DeviceRef, target: PtzTarget, presetToken: string): Promise<void>;
  ptzFocus(ref: DeviceRef, target: PtzTarget, dir: FocusDirection): Promise<void>;
  ptzIris(ref: DeviceRef, target: PtzTarget, dir: IrisDirection): Promise<void>;
}

/** A PTZ move/focus/iris command not refreshed within this long is followed by an automatic stop. */
export const PTZ_DEADMAN_MS = 1500;

export interface DeviceRuntimeOptions {
  policy: NetworkPolicy;
  proxy: RtspReplayProxy;
  registry?: AdapterRegistry;
  log?: AdapterContext['log'];
  /** Keep authenticated adapter sessions this long when idle. Default 5 min. */
  adapterIdleMs?: number;
}

interface CachedAdapter {
  adapter: DeviceAdapter;
  fingerprint: string;
  timer: NodeJS.Timeout;
}

/** Local implementation of DeviceGateway (used by the central server and the edge agent). */
export class DeviceRuntime implements DeviceGateway {
  private readonly registry: AdapterRegistry;
  private readonly discovery: DiscoveryService;
  private readonly cache = new Map<string, CachedAdapter>();
  private readonly ctx: AdapterContext;
  /** Dead-man timers keyed by device + channel/profile (+ motion kind). */
  private readonly deadman = new Map<string, NodeJS.Timeout>();

  constructor(private readonly opts: DeviceRuntimeOptions) {
    this.registry = opts.registry ?? new AdapterRegistry();
    this.discovery = new DiscoveryService({ policy: opts.policy });
    this.ctx = { policy: opts.policy, ...(opts.log && { log: opts.log }) };
  }

  get proxy(): RtspReplayProxy {
    return this.opts.proxy;
  }

  discover(options: DiscoveryOptions): Promise<DiscoveryResult> {
    return this.discovery.discover(options);
  }

  probe(target: DeviceConnectionTarget, opts: { scopes?: string[]; adapterId?: string } = {}): Promise<DeviceProbeReport> {
    return probeDevice(this.registry, target, this.ctx, opts);
  }

  private adapterFor(ref: DeviceRef): DeviceAdapter {
    // Fingerprint covers URL + credentials so a credential change drops the cached session.
    const fingerprint = createHash('sha256')
      .update(`${ref.adapterId}\n${ref.target.deviceServiceUrl}\n${ref.target.credentials.username}\n${ref.target.credentials.password}`)
      .digest('hex');
    const existing = this.cache.get(ref.key);
    const idle = this.opts.adapterIdleMs ?? 5 * 60_000;
    if (existing && existing.fingerprint === fingerprint) {
      existing.timer.refresh();
      return existing.adapter;
    }
    if (existing) void this.invalidate(ref.key);
    const adapter = this.registry.create(ref.adapterId, ref.target, this.ctx);
    const timer = setTimeout(() => void this.invalidate(ref.key), idle);
    timer.unref();
    this.cache.set(ref.key, { adapter, fingerprint, timer });
    return adapter;
  }

  /** Run an adapter call; drop the cached session on auth/transport failure so the next call re-initializes. */
  private async withAdapter<T>(ref: DeviceRef, fn: (a: DeviceAdapter) => Promise<T>): Promise<T> {
    const adapter = this.adapterFor(ref);
    try {
      return await fn(adapter);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'AUTH_FAILED' || code === 'UNREACHABLE' || code === 'TIMEOUT') await this.invalidate(ref.key);
      throw err;
    }
  }

  getStreamUri(ref: DeviceRef, profileToken: string): Promise<StreamUri> {
    return this.withAdapter(ref, (a) => a.getStreamUri(profileToken));
  }

  getRecordingSummary(ref: DeviceRef): Promise<RecordingSummary> {
    return this.withAdapter(ref, (a) => a.getRecordingSummary());
  }

  searchRecordings(ref: DeviceRef, query: RecordingSearchQuery): Promise<RecordingSearchResult> {
    return this.withAdapter(ref, (a) => a.searchRecordings(query));
  }

  getPlaybackSource(ref: DeviceRef, request: PlaybackRequest): Promise<PlaybackSource> {
    return this.withAdapter(ref, (a) => a.getPlaybackSource(request));
  }

  async ping(ref: DeviceRef): Promise<{ latencyMs: number }> {
    const started = Date.now();
    await this.withAdapter(ref, (a) => a.getDeviceInformation());
    return { latencyMs: Date.now() - started };
  }

  // ---------------- PTZ ----------------

  private ptzOf(a: DeviceAdapter): PtzController {
    if (!a.ptz) throw new DeviceError('NOT_SUPPORTED', `adapter ${a.id} does not support PTZ`);
    return a.ptz;
  }

  private deadmanKey(ref: DeviceRef, target: PtzTarget, kind: 'move' | 'focus' | 'iris'): string {
    return `${ref.key}|${target.channel}|${target.profileToken ?? ''}|${kind}`;
  }

  private clearDeadman(key: string): void {
    const t = this.deadman.get(key);
    if (t) clearTimeout(t);
    this.deadman.delete(key);
  }

  private armDeadman(key: string, stop: () => Promise<void>): void {
    this.clearDeadman(key);
    const t = setTimeout(() => {
      this.deadman.delete(key);
      stop().catch((err) => this.ctx.log?.('warn', 'PTZ dead-man stop failed', { error: (err as Error).message }));
    }, PTZ_DEADMAN_MS);
    t.unref?.();
    this.deadman.set(key, t);
  }

  async ptzMove(ref: DeviceRef, target: PtzTarget, velocity: PtzVelocity, speed?: number): Promise<void> {
    const key = this.deadmanKey(ref, target, 'move');
    const moving = velocity.pan !== 0 || velocity.tilt !== 0 || velocity.zoom !== 0;
    if (!moving) return this.ptzStop(ref, target);
    await this.withAdapter(ref, (a) => this.ptzOf(a).move(target, velocity, speed));
    this.armDeadman(key, () => this.withAdapter(ref, (a) => this.ptzOf(a).stop(target)));
  }

  async ptzStop(ref: DeviceRef, target: PtzTarget): Promise<void> {
    this.clearDeadman(this.deadmanKey(ref, target, 'move'));
    await this.withAdapter(ref, (a) => this.ptzOf(a).stop(target));
  }

  ptzGetPresets(ref: DeviceRef, target: PtzTarget): Promise<PtzPreset[]> {
    return this.withAdapter(ref, (a) => this.ptzOf(a).getPresets(target));
  }

  ptzGotoPreset(ref: DeviceRef, target: PtzTarget, presetToken: string): Promise<void> {
    return this.withAdapter(ref, (a) => this.ptzOf(a).gotoPreset(target, presetToken));
  }

  ptzSetPreset(ref: DeviceRef, target: PtzTarget, name: string, presetToken?: string): Promise<PtzPreset> {
    return this.withAdapter(ref, (a) => this.ptzOf(a).setPreset(target, name, presetToken));
  }

  ptzRemovePreset(ref: DeviceRef, target: PtzTarget, presetToken: string): Promise<void> {
    return this.withAdapter(ref, (a) => this.ptzOf(a).removePreset(target, presetToken));
  }

  async ptzFocus(ref: DeviceRef, target: PtzTarget, dir: FocusDirection): Promise<void> {
    const key = this.deadmanKey(ref, target, 'focus');
    await this.withAdapter(ref, (a) => this.ptzOf(a).focus(target, dir));
    if (dir === 'stop') this.clearDeadman(key);
    else this.armDeadman(key, () => this.withAdapter(ref, (a) => this.ptzOf(a).focus(target, 'stop')));
  }

  async ptzIris(ref: DeviceRef, target: PtzTarget, dir: IrisDirection): Promise<void> {
    const key = this.deadmanKey(ref, target, 'iris');
    await this.withAdapter(ref, (a) => this.ptzOf(a).iris(target, dir));
    if (dir === 'stop') this.clearDeadman(key);
    else this.armDeadman(key, () => this.withAdapter(ref, (a) => this.ptzOf(a).iris(target, 'stop')));
  }

  async createMediaSession(spec: ReplaySessionSpec): Promise<ReplaySessionInfo> {
    return this.opts.proxy.createSession(spec);
  }

  async getMediaSession(id: string): Promise<ReplaySessionInfo | undefined> {
    return this.opts.proxy.getSession(id);
  }

  async closeMediaSession(id: string): Promise<void> {
    this.opts.proxy.closeSession(id);
  }

  async invalidate(key: string): Promise<void> {
    const entry = this.cache.get(key);
    if (!entry) return;
    this.cache.delete(key);
    clearTimeout(entry.timer);
    await entry.adapter.close();
  }

  async close(): Promise<void> {
    for (const t of this.deadman.values()) clearTimeout(t);
    this.deadman.clear();
    await Promise.all([...this.cache.keys()].map((k) => this.invalidate(k)));
  }
}
