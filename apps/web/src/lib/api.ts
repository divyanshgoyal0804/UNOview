/** Typed client for the UNOview API. Same-origin; the session lives in an httpOnly cookie. */

export type Role = 'admin' | 'operator' | 'viewer';

export interface User {
  id: string;
  username: string;
  displayName: string | null;
  role: Role;
}

export interface UserRecord extends User {
  disabled: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface ServiceSupport {
  name: string;
  supported: boolean;
  path?: string;
  version?: string;
  reason?: string;
}

export interface Capabilities {
  services: ServiceSupport[];
  media1: boolean;
  media2: boolean;
  ptz: boolean;
  recordingControl: boolean;
  recordingSearch: boolean;
  replay: boolean;
  replayCapabilities?: { reversePlayback: boolean; rtpRtspTcp: boolean; sessionTimeoutRange?: string };
  videoSourceCount: number;
  clockOffsetMs: number | null;
  inferredProfiles: string[];
  vendorApi?: { name: 'dahua-cgi' | 'hikvision-isapi'; liveStreams: boolean; recordingSearch: boolean; playback: boolean };
}

export interface Device {
  id: string;
  siteId: string;
  name: string;
  endpointReference: string | null;
  deviceServiceUrl: string;
  host: string;
  adapterId: string;
  kind: 'camera' | 'nvr' | 'dvr' | 'encoder' | 'unknown';
  manufacturer: string | null;
  model: string | null;
  firmwareVersion: string | null;
  serialNumber: string | null;
  hardwareId: string | null;
  capabilities: Capabilities | null;
  recordingSummary: { dataFrom?: string; dataUntil?: string; numberRecordings: number } | null;
  status: 'online' | 'offline' | 'auth_failed' | 'error' | 'unknown';
  statusMessage: string | null;
  lastProbeAt: string | null;
  createdAt: string;
  cameraCount: number;
  credentialUsername: string | null;
  protocol: DeviceProtocol;
  connectionOptions: { rtspPort?: number; channels?: number };
  lastSeenAt: string | null;
  latencyMs: number | null;
}

export type DeviceProtocol = 'onvif' | 'dahua' | 'hikvision';

export interface Profile {
  token: string;
  name: string;
  mediaService: 'media1' | 'media2' | 'vendor';
  videoSourceToken?: string;
  video?: { encoding: string; width?: number; height?: number; frameRate?: number; bitrateKbps?: number };
  hasPtz: boolean;
  role?: 'main' | 'sub' | 'other';
  streamUri: string | null;
}

export interface Camera {
  id: string;
  deviceId: string;
  siteId: string;
  name: string;
  channel: number;
  enabled: boolean;
  ptz: boolean;
  /** Admin only: null = auto-detect, true/false = forced. */
  ptzOverride?: boolean | null;
  /** The signed-in user may control PTZ on this camera. */
  canPtz?: boolean;
  deviceStatus: Device['status'];
  deviceKind: Device['kind'];
  deviceName: string;
  manufacturer: string | null;
  model: string | null;
  playbackAvailable: boolean;
  playbackDeviceId: string | null;
  playbackChannel: number | null;
  recordingToken?: string | null;
  streams: { role: 'main' | 'sub'; encoding: string | null; width: number | null; height: number | null; frameRate: number | null }[];
}

export interface DiscoveredDevice {
  endpointReference: string;
  xaddrs: string[];
  rejectedXaddrs: { xaddr: string; reason: string }[];
  types: string[];
  scopes: string[];
  scopeInfo: { name?: string; hardware?: string; location?: string; profiles: string[]; types: string[]; manufacturer?: string };
  sourceAddress: string;
  interfaces: string[];
  registeredDeviceId: string | null;
}

export interface DiscoveryResult {
  siteId: string;
  devices: DiscoveredDevice[];
  interfaces: { name: string; address: string; status: 'ok' | 'error'; error?: string; responses: number; sent: number; sendErrors: number }[];
  stats: { responses: number; malformed: number; rejected: number; durationMs: number };
  warnings: string[];
}

export interface LiveStatus {
  state: 'idle' | 'starting' | 'live' | 'error';
  ready: boolean;
  readers: number;
  tracks: string[];
  error: string | null;
}

export interface RecordingInfo {
  token: string;
  sourceName?: string;
  earliest?: string;
  latest?: string;
  status?: string;
  tracks: { token: string; type: string }[];
}

export interface Segment {
  recordingToken: string;
  start: string;
  end: string;
  precision: 'exact' | 'coarse';
}

export interface SearchResult {
  recordings: RecordingInfo[];
  segments: Segment[];
  notes: string[];
  channel: number;
}

export interface PlaybackState {
  id: string;
  cameraId: string;
  state: 'playing' | 'paused' | 'stopped';
  position: string;
  start: string;
  end: string | null;
  scale: number;
  sourceKind: 'onvif-replay' | 'vendor-rtsp';
  supportsScale: boolean;
  supportsReverse: boolean;
  generation: number;
  ready: boolean;
  error: string | null;
}

export interface Site {
  id: string;
  name: string;
  mode: 'local' | 'edge';
  deviceCount: number;
  agent: { id: string; name: string; revoked: boolean; online: boolean; lastSeenAt: string | null; version: string | null; hostname: string | null; mediaHost: string | null } | null;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export interface EdgeLog {
  id: number;
  t: string;
  level: LogLevel;
  source: string;
  msg: string;
}
export interface LogFilters {
  level?: LogLevel;
  source?: string;
  q?: string;
}

export type Severity = 'info' | 'warning' | 'critical';
export type AlertStatus = 'new' | 'acknowledged' | 'resolved';

export interface Alert {
  id: string;
  siteId: string;
  cameraId: string | null;
  cameraName: string | null;
  deviceId: string | null;
  deviceName: string | null;
  ruleId: string | null;
  ruleName: string | null;
  source: 'device' | 'analytics';
  kind: string;
  severity: Severity;
  title: string;
  detail: Record<string, unknown> | null;
  deviceLevel: boolean;
  startedAt: string;
  lastAt: string;
  count: number;
  status: AlertStatus;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  hasSnapshot: boolean;
}

export interface AlertSummary {
  since: string;
  total: number;
  unresolved: number;
  bySeverity: Record<Severity, number>;
  byStatus: Record<AlertStatus, number>;
}

export interface AlertQuery {
  siteId?: string;
  cameraId?: string;
  severity?: Severity;
  status?: AlertStatus;
  from?: string;
  to?: string;
  limit?: number;
  cursor?: string;
}

export const EVENT_KINDS = ['person', 'vehicle', 'motion', 'line_crossing', 'intrusion', 'loitering', 'object_left', 'object_removed', 'face', 'tamper', 'video_loss', 'storage', 'login_failure', 'other'] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export interface ScheduleWindow {
  days: number[];
  start: string;
  end: string;
}
export interface Schedule {
  timezone?: string;
  windows: ScheduleWindow[];
}
export type Point = [number, number];
export interface Geometry {
  zone?: Point[];
  line?: { a: Point; b: Point; direction: 'any' | 'a_to_b' | 'b_to_a' };
}

export interface AlertRule {
  id: string;
  siteId: string;
  name: string;
  enabled: boolean;
  source: 'device' | 'analytics';
  cameraIds: string[] | null;
  eventKinds: EventKind[];
  objectTypes: string[];
  geometry: Geometry | null;
  minDwellSec: number;
  schedule: Schedule;
  severity: Severity;
  cooldownSec: number;
  notify: boolean;
}
export type RuleInput = Omit<AlertRule, 'id' | 'siteId'>;

export interface NotificationSettings {
  enabled: boolean;
  minSeverity: Severity;
  siteIds: string[] | null;
  cameraIds: string[] | null;
  quietHours: { start: string; end: string; timezone?: string } | null;
}
export interface NotificationOptions {
  sites: { id: string; name: string }[];
  cameras: { id: string; name: string; siteId: string }[];
}
export interface PushDevice {
  id: string;
  endpoint: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
  lastError: string | null;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: { path: string; message: string }[],
  ) {
    super(message);
  }
}

let onUnauthorized: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn;
}

export async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as unknown) : null;
  if (!res.ok) {
    const err = (data as { error?: { code: string; message: string; details?: { path: string; message: string }[] } } | null)?.error;
    if (res.status === 401 && !url.endsWith('/login')) onUnauthorized?.();
    throw new ApiError(res.status, err?.code ?? 'HTTP_ERROR', err?.message ?? `request failed (${res.status})`, err?.details);
  }
  return data as T;
}

const enc = encodeURIComponent;

export const api = {
  login: (username: string, password: string) => request<{ user: User }>('POST', '/api/auth/login', { username, password }),
  logout: () => request<{ ok: true }>('POST', '/api/auth/logout'),
  me: () => request<{ user: User }>('GET', '/api/auth/me'),

  cameras: () => request<{ cameras: Camera[] }>('GET', '/api/cameras'),
  camera: (id: string) => request<{ camera: Camera }>('GET', `/api/cameras/${id}`),
  updateCamera: (id: string, patch: Partial<Pick<Camera, 'name' | 'enabled' | 'playbackDeviceId' | 'playbackChannel'>> & { recordingToken?: string | null; ptzOverride?: boolean | null }) =>
    request<{ camera: Camera }>('PATCH', `/api/cameras/${id}`, patch),
  liveStatus: (id: string, stream: 'main' | 'sub') => request<{ status: LiveStatus }>('GET', `/api/cameras/${id}/live/${stream}/status`),

  ptzMove: (id: string, v: { pan: number; tilt: number; zoom: number }) => request<{ ok: true }>('POST', `/api/cameras/${id}/ptz/move`, v),
  ptzStop: (id: string) => request<{ ok: true }>('POST', `/api/cameras/${id}/ptz/stop`, {}),
  ptzPresets: (id: string) => request<{ presets: { token: string; name: string }[] }>('GET', `/api/cameras/${id}/ptz/presets`),
  ptzGoto: (id: string, token: string) => request<{ ok: true }>('POST', `/api/cameras/${id}/ptz/presets/${enc(token)}/goto`, {}),
  ptzSavePreset: (id: string, name: string) => request<{ preset: { token: string; name: string } }>('PUT', `/api/cameras/${id}/ptz/presets`, { name }),
  ptzDeletePreset: (id: string, token: string) => request<{ ok: true }>('DELETE', `/api/cameras/${id}/ptz/presets/${enc(token)}`),
  ptzFocus: (id: string, dir: 'near' | 'far' | 'stop') => request<{ ok: true }>('POST', `/api/cameras/${id}/ptz/focus`, { dir }),
  ptzIris: (id: string, dir: 'open' | 'close' | 'stop') => request<{ ok: true }>('POST', `/api/cameras/${id}/ptz/iris`, { dir }),

  devices: () => request<{ devices: Device[] }>('GET', '/api/devices'),
  device: (id: string) => request<{ device: Device; profiles: Profile[] }>('GET', `/api/devices/${id}`),
  addDevice: (input: {
    siteId?: string;
    deviceServiceUrl?: string;
    host?: string;
    port?: number;
    protocol?: DeviceProtocol;
    rtspPort?: number;
    channels?: number;
    username: string;
    password: string;
    name?: string;
    endpointReference?: string;
    scopes?: string[];
  }) =>
    request<{ device: Device }>('POST', '/api/devices', input),
  refreshDevice: (id: string) => request<{ device: Device }>('POST', `/api/devices/${id}/refresh`),
  renameDevice: (id: string, name: string) => request<{ device: Device }>('PATCH', `/api/devices/${id}`, { name }),
  updateConnection: (id: string, patch: { rtspPort?: number | null; channels?: number | null }) =>
    request<{ device: Device }>('PATCH', `/api/devices/${id}`, patch),
  setCredentials: (id: string, username: string, password: string) => request<{ device: Device }>('PUT', `/api/devices/${id}/credentials`, { username, password }),
  deleteDevice: (id: string) => request<{ ok: true }>('DELETE', `/api/devices/${id}`),

  discover: (q: { siteId?: string; timeoutMs?: number; target?: string; sweep?: string; multicast?: boolean }) => {
    const p = new URLSearchParams();
    if (q.siteId) p.set('siteId', q.siteId);
    if (q.timeoutMs) p.set('timeoutMs', String(q.timeoutMs));
    if (q.target) p.set('target', q.target);
    if (q.sweep) p.set('sweep', q.sweep);
    if (q.multicast === false) p.set('multicast', 'false');
    return request<DiscoveryResult>('GET', `/api/onvif/discover?${p}`);
  },

  recordings: (cameraId: string, from: Date, to: Date) =>
    request<SearchResult>('GET', `/api/cameras/${cameraId}/recordings?from=${enc(from.toISOString())}&to=${enc(to.toISOString())}`),
  startPlayback: (cameraId: string, start: Date, end?: Date) =>
    request<{ playback: PlaybackState }>('POST', `/api/cameras/${cameraId}/playback`, { start: start.toISOString(), ...(end && { end: end.toISOString() }) }),
  playback: (id: string) => request<{ playback: PlaybackState }>('GET', `/api/playback/${id}`),
  pause: (id: string) => request<{ playback: PlaybackState }>('POST', `/api/playback/${id}/pause`),
  resume: (id: string) => request<{ playback: PlaybackState }>('POST', `/api/playback/${id}/resume`),
  seek: (id: string, position: Date) => request<{ playback: PlaybackState }>('POST', `/api/playback/${id}/seek`, { position: position.toISOString() }),
  speed: (id: string, scale: number) => request<{ playback: PlaybackState }>('POST', `/api/playback/${id}/speed`, { scale }),
  stopPlayback: (id: string) => request<{ ok: true }>('DELETE', `/api/playback/${id}`),

  users: () => request<{ users: UserRecord[] }>('GET', '/api/users'),
  createUser: (u: { username: string; password: string; role: Role; displayName?: string }) => request<{ user: UserRecord }>('POST', '/api/users', u),
  updateUser: (id: string, patch: { role?: Role; disabled?: boolean; password?: string }) => request<{ user: UserRecord }>('PATCH', `/api/users/${id}`, patch),
  deleteUser: (id: string) => request<{ ok: true }>('DELETE', `/api/users/${id}`),
  permissions: (id: string) => request<{ permissions: { cameraId: string; canLive: boolean; canPlayback: boolean; canPtz: boolean }[] }>('GET', `/api/users/${id}/permissions`),
  setPermissions: (id: string, permissions: { cameraId: string; canLive: boolean; canPlayback: boolean; canPtz: boolean }[]) =>
    request<{ ok: true }>('PUT', `/api/users/${id}/permissions`, { permissions }),

  sites: () => request<{ sites: Site[] }>('GET', '/api/sites'),
  createSite: (name: string, mode: 'local' | 'edge') => request<{ site: { id: string } }>('POST', '/api/sites', { name, mode }),
  provisionAgent: (siteId: string) => request<{ agentId: string; token: string }>('POST', `/api/sites/${siteId}/edge-agent`, {}),
  siteLogs: (siteId: string, f: LogFilters & { limit?: number; before?: number }) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(f)) if (v !== undefined && v !== '') p.set(k, String(v));
    return request<{ lines: EdgeLog[]; sources: string[]; online: boolean }>('GET', `/api/sites/${siteId}/logs?${p}`);
  },
  revokeAgent: (siteId: string) => request<{ ok: true }>('DELETE', `/api/sites/${siteId}/edge-agent`),

  cameraSnapshotUrl: (id: string, nonce?: number) => `/api/cameras/${id}/snapshot${nonce ? `?t=${nonce}` : ''}`,

  alerts: (q: AlertQuery = {}) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== '') p.set(k, String(v));
    return request<{ alerts: Alert[]; nextCursor: string | null }>('GET', `/api/alerts?${p}`);
  },
  alert: (id: string) => request<{ alert: Alert }>('GET', `/api/alerts/${id}`),
  alertSummary: () => request<AlertSummary>('GET', '/api/alerts/summary'),
  ackAlert: (id: string) => request<{ alert: Alert }>('POST', `/api/alerts/${id}/ack`, {}),
  resolveAlert: (id: string) => request<{ alert: Alert }>('POST', `/api/alerts/${id}/resolve`, {}),
  alertSnapshotUrl: (id: string) => `/api/alerts/${id}/snapshot`,

  rules: (siteId: string) => request<{ rules: AlertRule[] }>('GET', `/api/sites/${siteId}/rules`),
  rule: (siteId: string, id: string) => request<{ rule: AlertRule }>('GET', `/api/sites/${siteId}/rules/${id}`),
  createRule: (siteId: string, rule: RuleInput) => request<{ rule: AlertRule }>('POST', `/api/sites/${siteId}/rules`, rule),
  updateRule: (siteId: string, id: string, patch: Partial<RuleInput>) => request<{ rule: AlertRule }>('PATCH', `/api/sites/${siteId}/rules/${id}`, patch),
  deleteRule: (siteId: string, id: string) => request<{ ok: true }>('DELETE', `/api/sites/${siteId}/rules/${id}`),

  pushPublicKey: () => request<{ publicKey: string }>('GET', '/api/push/public-key'),
  pushDevices: () => request<{ subscriptions: PushDevice[] }>('GET', '/api/push/subscriptions'),
  pushSubscribe: (sub: { endpoint: string; keys: { p256dh: string; auth: string } }) => request<{ subscription: { id: string; label: string } }>('POST', '/api/push/subscriptions', sub),
  pushUnsubscribe: (endpoint: string) => request<{ ok: true }>('DELETE', '/api/push/subscriptions', { endpoint }),
  pushRemoveDevice: (id: string) => request<{ ok: true }>('DELETE', `/api/push/subscriptions/${id}`),
  pushTest: () => request<{ sent: number; failed: number; removed: number }>('POST', '/api/push/test', {}),
  notificationSettings: () => request<{ settings: NotificationSettings; options: NotificationOptions }>('GET', '/api/push/settings'),
  saveNotificationSettings: (s: NotificationSettings) => request<{ settings: NotificationSettings }>('PUT', '/api/push/settings', s),

  systemInfo: () => request<Record<string, any>>('GET', '/api/system/info'),
};
