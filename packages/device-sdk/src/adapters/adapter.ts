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

export interface PlaybackRequest {
  /** ONVIF recording token, when known (from searchRecordings). */
  recordingToken?: string;
  /** 1-based channel; vendor fallbacks use this when no recording token exists. */
  channel?: number;
  start: Date;
  end?: Date;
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
