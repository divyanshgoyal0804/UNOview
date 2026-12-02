/** Normalized device / analytics event shared by every adapter, the edge protocol and the central rule engine. */
export const EVENT_KINDS = [
  'person',
  'vehicle',
  'motion',
  'line_crossing',
  'intrusion',
  'loitering',
  'object_left',
  'object_removed',
  'face',
  'tamper',
  'video_loss',
  'storage',
  'login_failure',
  'other',
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export type EventAction = 'start' | 'stop' | 'pulse';
export type EventSource = 'device' | 'analytics';

export interface DeviceEvent {
  /** `DeviceRef.key` of the device (NVR/camera) the event belongs to. */
  deviceKey: string;
  /** 1-based channel on that device; null for device-level events (storage, login failure). */
  channel: number | null;
  /** Vendor event code, e.g. `CrossLineDetection`; analytics events use the rule's kind. */
  code: string;
  kind: EventKind;
  action: EventAction;
  /** ISO-8601 instant. */
  at: string;
  /** `device` = the recorder's own analytics, `analytics` = on-edge ML. */
  source: EventSource;
  /** Human | Vehicle | ... when known. */
  objectType?: string;
  /** Analytics events: the rule that produced the detection (central still applies schedule/cooldown). */
  ruleId?: string;
  /** Small vendor payload (capped); never contains credentials. */
  data?: Record<string, unknown>;
  /** Analytics events: JPEG of the frame (base64, <= 512 KB). */
  snapshotBase64?: string;
}

/** What an adapter's event stream yields; the runtime fills in `deviceKey` and `source`. */
export type AdapterEvent = Omit<DeviceEvent, 'deviceKey' | 'source'>;

/** Lifecycle of an event watch, reported by the runtime (and forwarded by the edge agent). */
export type WatchState = 'connected' | 'reconnecting' | 'auth_failed' | 'unsupported' | 'stopped';
