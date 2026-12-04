/** Workforce Intelligence: the wire contract between central and the edge agent. */
import type { NormPoint } from '../analytics/config.js';
import type { DeviceRef } from '../runtime/device-runtime.js';

export type WorkforceCameraMode = 'entry' | 'exit' | 'bidirectional' | 'monitoring';

export interface WorkforceLine {
  a: NormPoint;
  b: NormPoint;
  /** Which crossing direction means "in" (same convention as analytics lines). */
  inDirection: 'a_to_b' | 'b_to_a';
}

export interface WorkforceCameraConfig {
  cameraId: string;
  channel: number;
  /** Carries camera credentials (authenticated socket only). Never log. */
  ref: DeviceRef;
  profileToken: string;
  mode: WorkforceCameraMode;
  /** Required for entry/exit/bidirectional: presence in the picture alone never means entry or exit. */
  line: WorkforceLine | null;
  fps: number;
  /** Width frames are scaled to before analysis (faces need more pixels than person detection). */
  frameWidth: number;
  /** Seconds in which the same track/person cannot produce another event in the same direction. */
  cooldownSec: number;
  /** Person detections below this score do not produce crossing events. */
  minPersonScore: number;
}

/** An enrolled, consenting employee's template. Sensitive: memory only on the edge, never logged. */
export interface FaceTemplate {
  employeeId: string;
  /** Base64 of a little-endian Float32Array, L2 normalised. */
  vector: string;
}

export interface FaceMatchingConfig {
  /** Cosine similarity at or above which a consistent match is accepted. */
  acceptThreshold: number;
  /** Below `accept` but at or above this, the match is reported as uncertain (human review). */
  reviewThreshold: number;
  /** The best employee must beat the second best by at least this much. */
  margin: number;
  /** Agreeing frames required before a match is accepted. */
  minVotes: number;
  /** Minimum face height in pixels. */
  minFacePx: number;
  /** Minimum sharpness (variance of the Laplacian of the aligned grey face). */
  minSharpness: number;
}

export interface WorkforceConfig {
  cameras: WorkforceCameraConfig[];
  /** null = facial recognition is disabled: people are counted, nobody is identified. */
  face: (FaceMatchingConfig & { model: string; templates: FaceTemplate[] }) | null;
}

export interface WorkforceStatus {
  enabled: boolean;
  reason?: string;
  cameras: number;
  /** null = ready. Otherwise why identification is off while counting still works. */
  faceReason: string | null;
  templates: number;
}

export type IdentityStatus = 'matched' | 'uncertain' | 'unknown' | 'no_face' | 'not_evaluated';

/** One structured observation from the edge. Contains no images and no embeddings. */
export interface WorkforceEvent {
  /** UUID chosen by the edge: the idempotency key. */
  eventId: string;
  cameraId: string;
  /** ISO-8601 instant of the observation. */
  at: string;
  /** `in`/`out` = crossed the camera's line; `seen` = presence on a monitoring camera. */
  direction: 'in' | 'out' | 'seen';
  trackId: number;
  identity: IdentityStatus;
  /** Set for `matched` and `uncertain` only. */
  employeeId?: string;
  /** Cosine similarity of the best candidate (not a probability). */
  score?: number;
  personScore: number;
}

export interface WorkforceCameraHealth {
  cameraId: string;
  /** ISO time of the last decoded frame, null if none yet. */
  lastFrameAt: string | null;
  framesAnalysed: number;
  avgInferenceMs: number;
  errors: number;
  lastError?: string;
}

export interface WorkforceHealth {
  cameras: WorkforceCameraHealth[];
  models: { person: string; face: string; embedding: string };
  /** Events waiting in the edge outbox, and events lost because it was full. */
  queued: number;
  dropped: number;
}

export interface FaceExtractResult {
  ok: boolean;
  /** Why the photo was rejected (quality). */
  reason?: string;
  /** Base64 Float32 embedding, present when ok. */
  vector?: string;
  model?: string;
  quality?: { facePx: number; sharpness: number; brightness: number };
}

export interface WorkforceRpcHandler {
  setConfig(config: unknown): Promise<WorkforceStatus>;
  /** Enrollment: compute an embedding from one JPEG. The image is discarded afterwards. */
  extractFace(jpegBase64: unknown): Promise<FaceExtractResult>;
}
