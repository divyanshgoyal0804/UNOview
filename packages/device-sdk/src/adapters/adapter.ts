import type {
  DeviceCapabilities,
  DeviceConnectionTarget,
  DeviceInformation,
  DeviceKind,
  MediaProfile,
  PlaybackSource,
  RecordingSearchQuery,
  RecordingSearchResult,
  RecordingSummary,
  StreamUri,
  VideoSource,
} from '../types.js';
import type { NetworkPolicy } from '../security/network-policy.js';
import type { AdapterEvent } from '../events/types.js';

export interface PlaybackRequest {
  /** ONVIF recording token, when known (from searchRecordings). */
  recordingToken?: string;
  /** 1-based channel; vendor fallbacks use this when no recording token exists. */
  channel?: number;
  start: Date;
  end?: Date;
}

/** Which PTZ unit to drive: a 1-based NVR channel and/or an ONVIF profile token. */
export interface PtzTarget {
  channel: number;
  profileToken?: string;
}

/** Continuous-move velocity, each axis in [-1, 1] (pan right+, tilt up+, zoom in+). */
export interface PtzVelocity {
  pan: number;
  tilt: number;
  zoom: number;
}

export interface PtzPreset {
  token: string;
  name: string;
}

export type FocusDirection = 'near' | 'far' | 'stop';
export type IrisDirection = 'open' | 'close' | 'stop';

/** PTZ operations. Implementations throw `DeviceError('NOT_SUPPORTED')` for what the device cannot do. */
export interface PtzController {
  /** Start/refresh a continuous move. `speed` (1-8) overrides the speed derived from the velocity (Dahua). */
  move(target: PtzTarget, velocity: PtzVelocity, speed?: number): Promise<void>;
  stop(target: PtzTarget): Promise<void>;
  getPresets(target: PtzTarget): Promise<PtzPreset[]>;
  gotoPreset(target: PtzTarget, presetToken: string): Promise<void>;
  /** Save the current position. Overwrites `presetToken` when given, otherwise creates a new preset. */
  setPreset(target: PtzTarget, name: string, presetToken?: string): Promise<PtzPreset>;
  removePreset(target: PtzTarget, presetToken: string): Promise<void>;
  focus(target: PtzTarget, dir: FocusDirection): Promise<void>;
  iris(target: PtzTarget, dir: IrisDirection): Promise<void>;
}

export interface SnapshotImage {
  contentType: 'image/jpeg';
  data: Buffer;
}

/** A vendor event stream. `watch` resolves when the stream ends and rejects with DeviceError on failure. */
export interface EventStream {
  watch(opts: {
    signal?: AbortSignal;
    /** Called once the stream is established (after authentication). */
    onOpen?: () => void;
    onEvent: (event: AdapterEvent) => void;
    heartbeatTimeoutMs?: number;
  }): Promise<void>;
  /** One still image for a 1-based channel (<= 512 KB, 4 s). */
  snapshot(channel: number): Promise<SnapshotImage>;
}

/**
 * Normalized device adapter. The application only ever talks to devices
 * through this interface, so a proprietary SDK integration (Hikvision ISAPI,
 * Dahua HTTP API, Axis VAPIX ...) can be added without touching callers.
 *
 * Every method throws `DeviceError` with a normalized code on failure.
 * Methods for optional features throw `DeviceError('NOT_SUPPORTED')`.
 */
export interface DeviceAdapter {
  /** Adapter identifier, e.g. `onvif`, `cpplus`. */
  readonly id: string;
  getDeviceInformation(): Promise<DeviceInformation>;
  getCapabilities(): Promise<DeviceCapabilities>;
  getVideoSources(): Promise<VideoSource[]>;
  getMediaProfiles(): Promise<MediaProfile[]>;
  getStreamUri(profileToken: string): Promise<StreamUri>;
  getRecordingSummary(): Promise<RecordingSummary>;
  searchRecordings(query: RecordingSearchQuery): Promise<RecordingSearchResult>;
  getPlaybackSource(request: PlaybackRequest): Promise<PlaybackSource>;
  /** Present when the adapter can drive PTZ (the device may still lack a PTZ unit). */
  readonly ptz?: PtzController;
  /** Present when the adapter can stream device events and fetch snapshots. */
  readonly events?: EventStream;
  close(): Promise<void>;
}

export interface AdapterContext {
  policy: NetworkPolicy;
  /** Structured logger; must never receive credentials. */
  log?: (level: 'debug' | 'info' | 'warn', msg: string, data?: Record<string, unknown>) => void;
}

export interface DeviceAdapterFactory {
  readonly id: string;
  /**
   * Score how well this adapter fits a device (0 = not applicable).
   * Called with information obtained by the generic ONVIF adapter.
   */
  score(info: DeviceInformation, scopes: string[]): number;
  create(target: DeviceConnectionTarget, ctx: AdapterContext): DeviceAdapter;
}

/** Full identification report produced when a device is added/refreshed. */
export interface DeviceProbeReport {
  adapterId: string;
  kind: DeviceKind;
  information: DeviceInformation;
  capabilities: DeviceCapabilities;
  videoSources: VideoSource[];
  profiles: MediaProfile[];
  streams: StreamUri[];
  recordingSummary?: RecordingSummary;
  /** Non-fatal step failures (e.g. profile X had no stream URI). */
  warnings: string[];
}
