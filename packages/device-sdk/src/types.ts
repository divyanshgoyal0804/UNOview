/**
 * Normalized, vendor-neutral device model.
 *
 * Everything above the adapter layer (server, edge agent, UI) speaks only these
 * types. ONVIF- or vendor-specific structures must never leak past an adapter.
 */

/** A device found by WS-Discovery (not yet authenticated). */
export interface DiscoveredDevice {
  /** WS-Addressing EndpointReference address, usually `urn:uuid:...`. Stable device identity. */
  endpointReference: string;
  /** Device service URLs advertised in XAddrs (already validated against network policy). */
  xaddrs: string[];
  /** XAddrs that were advertised but rejected by the network policy, with reason. */
  rejectedXaddrs: { xaddr: string; reason: string }[];
  /** QName types from <d:Types>, e.g. `dn:NetworkVideoTransmitter`. */
  types: string[];
  /** Raw scope URIs. */
  scopes: string[];
  /** Convenience fields decoded from well-known `onvif://www.onvif.org/...` scopes. */
  scopeInfo: ScopeInfo;
  metadataVersion: number | null;
  /** IPv4 source address of the UDP response. */
  sourceAddress: string;
  /** Local interfaces that received a response from this device. */
  interfaces: string[];
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface ScopeInfo {
  name?: string;
  hardware?: string;
  location?: string;
  /** Profiles advertised in scopes: S, G, T, M, C, A, D, Q ... */
  profiles: string[];
  /** Scope `type` values, e.g. video_encoder, Network_Video_Recorder, ptz. */
  types: string[];
  manufacturer?: string;
}

export interface DeviceCredentials {
  username: string;
  password: string;
}

/** Settings for adapters that do not discover everything themselves (vendor HTTP APIs). */
export interface DeviceConnectionOptions {
  /** RTSP port for live/playback URLs. Default 554. */
  rtspPort?: number;
  /** Channel count override when the device cannot report it. */
  channels?: number;
}

/** Connection target for an adapter. */
export interface DeviceConnectionTarget {
  /**
   * ONVIF: device service URL, e.g. http://192.168.1.64/onvif/device_service.
   * Vendor HTTP adapters: the device web base URL, e.g. http://192.168.1.64:80/.
   */
  deviceServiceUrl: string;
  credentials: DeviceCredentials;
  /** Per-request timeout. */
  timeoutMs?: number;
  options?: DeviceConnectionOptions;
}

export interface DeviceInformation {
  manufacturer: string;
  model: string;
  firmwareVersion: string;
  serialNumber: string;
  hardwareId: string;
}

export type DeviceKind = 'camera' | 'nvr' | 'dvr' | 'encoder' | 'unknown';

export type ServiceName =
  | 'device'
  | 'media'
  | 'media2'
  | 'ptz'
  | 'imaging'
  | 'events'
  | 'analytics'
  | 'deviceIO'
  | 'recording'
  | 'search'
  | 'replay'
  | 'receiver';

export interface ServiceSupport {
  name: ServiceName;
  supported: boolean;
  /** Service XAddr path only (no host), host is always the configured device host. */
  path?: string;
  version?: string;
  /** Why the service is treated as unsupported, when known. */
  reason?: string;
}

export interface DeviceCapabilities {
  services: ServiceSupport[];
  media1: boolean;
  media2: boolean;
  ptz: boolean;
  /** Recording control service present (Profile G recording). */
  recordingControl: boolean;
  /** Search service present (FindRecordings / FindEvents). */
  recordingSearch: boolean;
  /** Replay service present (GetReplayUri). */
  replay: boolean;
  /** Replay service capabilities, when retrievable. */
  replayCapabilities?: {
    reversePlayback: boolean;
    sessionTimeoutRange?: string;
    rtpRtspTcp: boolean;
  };
  /** Number of video sources the device reports (NVR channels show up here). */
  videoSourceCount: number;
  /** Device clock offset in ms (device - local). Large values break WS-Security. */
  clockOffsetMs: number | null;
  /** Profiles implied by available services (heuristic, not a conformance claim). */
  inferredProfiles: string[];
  /** Set when live/search/playback use a vendor API instead of (or in addition to) ONVIF. */
  vendorApi?: { name: 'dahua-cgi' | 'hikvision-isapi'; liveStreams: boolean; recordingSearch: boolean; playback: boolean };
}

export interface VideoEncoding {
  encoding: string; // H264, H265, JPEG, MPEG4 ...
  width?: number;
  height?: number;
  frameRate?: number;
  bitrateKbps?: number;
  govLength?: number;
  profile?: string;
}

export interface MediaProfile {
  token: string;
  name: string;
  /** Which media service the profile was read from (`vendor` = vendor URL scheme, no ONVIF). */
  mediaService: 'media1' | 'media2' | 'vendor';
  videoSourceToken?: string;
  video?: VideoEncoding;
  audio?: { encoding: string; sampleRate?: number; bitrate?: number };
  hasPtz: boolean;
  /** Heuristic stream role: main = highest resolution per source. */
  role?: 'main' | 'sub' | 'other';
}

export interface VideoSource {
  token: string;
  width?: number;
  height?: number;
  frameRate?: number;
}

/** A stream URI as returned by the device. Contains no credentials. */
export interface StreamUri {
  profileToken: string;
  uri: string;
  transport: 'RTSP' | 'RtspUnicast' | 'RTSP-over-HTTP';
  /** Set when the device URI pointed at a host other than the device and was rewritten/rejected. */
  rewritten?: boolean;
}

export interface RecordingTrack {
  token: string;
  type: 'Video' | 'Audio' | 'Metadata' | string;
  description?: string;
  dataFrom?: string;
  dataTo?: string;
}

export interface RecordingInfo {
  token: string;
  sourceId?: string;
  sourceName?: string;
  sourceDescription?: string;
  /** Video source token on NVR (maps recording to channel when present). */
  sourceVideoToken?: string;
  earliest?: string;
  latest?: string;
  status?: string;
  content?: string;
  tracks: RecordingTrack[];
}

export interface RecordingSegment {
  recordingToken: string;
  start: string;
  end: string;
  /**
   * `exact`: from FindEvents DataPresence events.
   * `coarse`: derived from recording earliest/latest intersected with query range.
   */
  precision: 'exact' | 'coarse';
}

export interface RecordingSearchQuery {
  from: Date;
  to: Date;
  /** Restrict to these recording tokens. */
  recordingTokens?: string[];
  /** 1-based channel; vendor adapters search only this channel (ONVIF adapters ignore it). */
  channel?: number;
  maxResults?: number;
}

export interface RecordingSearchResult {
  recordings: RecordingInfo[];
  segments: RecordingSegment[];
  /** Notes about fallbacks the adapter took (shown to operators). */
  notes: string[];
}

export interface RecordingSummary {
  dataFrom?: string;
  dataUntil?: string;
  numberRecordings: number;
}

/**
 * How to fetch recorded media. `onvif-replay` requires RTSP extensions
 * (Require: onvif-replay, Range: clock=...), which the RTSP replay proxy injects.
 * `vendor-rtsp` is a vendor URL that encodes time in the URL itself.
 */
export interface PlaybackSource {
  kind: 'onvif-replay' | 'vendor-rtsp';
  uri: string;
  recordingToken?: string;
  /** Requested start in UTC. */
  start: Date;
  end?: Date;
  /** Whether Scale (speed) is expected to be honoured. */
  supportsScale: boolean;
  supportsReverse: boolean;
}

export type DeviceErrorCode =
  | 'AUTH_FAILED'
  | 'CLOCK_SKEW'
  | 'TIMEOUT'
  | 'UNREACHABLE'
  | 'NOT_SUPPORTED'
  | 'DEVICE_FAULT'
  | 'BAD_RESPONSE'
  | 'POLICY_VIOLATION';

export class DeviceError extends Error {
  override readonly name = 'DeviceError';
  constructor(
    readonly code: DeviceErrorCode,
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
  }
}
