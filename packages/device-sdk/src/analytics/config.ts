import type { EventKind } from '../events/types.js';
import type { DeviceRef } from '../runtime/device-runtime.js';
import type { ScheduleLike } from './schedule.js';

export type NormPoint = [number, number];

/** Normalized 0..1 image coordinates, y down (same contract as the rules editor). */
export interface AnalyticsGeometry {
  zone?: NormPoint[];
  /** `a_to_b` = crossing toward the right-hand side when looking from A to B on screen (y down; normal n = (-dy, dx)). */
  line?: { a: NormPoint; b: NormPoint; direction: 'any' | 'a_to_b' | 'b_to_a' };
}

export interface AnalyticsRuleConfig {
  ruleId: string;
  kinds: EventKind[];
  /** Empty = Human and Vehicle. */
  objectTypes: string[];
  /** null = the whole frame. */
  geometry: AnalyticsGeometry | null;
  minDwellSec: number;
  schedule: ScheduleLike;
}

export interface AnalyticsCameraConfig {
  cameraId: string;
  /** 1-based channel on `ref` (becomes `DeviceEvent.channel`; `ref.key` becomes `deviceKey`). */
  channel: number;
  /** Carries credentials (authenticated WSS only). Never log. */
  ref: DeviceRef;
  /** Sub stream when the camera has one, otherwise the main stream. */
  profileToken: string;
  rules: AnalyticsRuleConfig[];
}

/** Pushed from central to an edge agent by the `setAnalyticsConfig` RPC. Only cameras with >= 1 enabled analytics rule. */
export interface AnalyticsConfig {
  cameras: AnalyticsCameraConfig[];
  /** Frames per second analysed (clamped 1..5 on the edge). */
  fps: number;
  /** Changed-pixel ratio above which the detector runs. */
  motionThreshold: number;
  /** Time zone for rule schedules that name none. */
  timezone: string;
}

/** Answer of `setAnalyticsConfig`. */
export interface AnalyticsStatus {
  enabled: boolean;
  /** Why analytics is off on this edge (FFmpeg/model missing). */
  reason?: string;
  cameras: number;
}
