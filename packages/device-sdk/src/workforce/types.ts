/** Workforce Intelligence: the wire contract between central and the edge agent. */
import type { NormPoint } from '../analytics/config.js';
import type { DeviceRef } from '../runtime/device-runtime.js';

export type WorkforceCameraMode = 'entry' | 'exit' | 'bidirectional' | 'monitoring' | 'inner';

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
  face:
    | (FaceMatchingConfig & {
        model: string;
        templates: FaceTemplate[];
        /** Real camera samples confirmed by an admin; an employee appears many times. Older agents ignore it. */
        samples?: FaceTemplate[];
      })
    | null;
  /**
   * Opt-in (organisation setting, only with `face`): keep up to `maxShots` face crops (with fingerprints) of a
   * person who is NOT identified, and up to `matchedShots` of one who is, and send them with the crossing so
   * central can group and learn faces. Absent/null = never capture images.
   */
  capture?: { maxShots: number; matchedShots?: number } | null;
}

/** edge → central: face crops of the person in crossing event `eventId`. */
export interface WorkforceFaceShots {
  eventId: string;
  cameraId: string;
  /** ISO time of the crossing. */
  at: string;
  /** Base64 JPEGs, best first. */
  images: string[];
  /** Raw fingerprint per image (base64 little-endian Float32, L2-normalised), same order as `images`. */
  vectors?: string[];
  /** Quality score per image (higher is better), same order as `images`. */
  quality?: number[];
  /** Five face landmarks per image (eyes, nose, mouth corners) in that image's pixels, same order as `images`. */
  landmarks?: [number, number][][];
  /** What the edge concluded about this person. */
  identity?: IdentityStatus;
  /** Best candidate (matched or uncertain). */
  employeeId?: string;
  score?: number;
  /** Embedding model that produced `vectors`. */
  model?: string;
  /**
   * true = a face seen outside any line crossing (any workforce camera, including monitoring ones); `eventId` is a
   * fresh UUID that no `workforce` event uses.
   */
  sighting?: boolean;
}

export interface WorkforceStatus {
  /** Acknowledged after verified weights have been loaded. Missing on legacy agents. */
  loadedModel?: string | null;
  cropRpc?: boolean;
  enabled: boolean;
  reason?: string;
  cameras: number;
  /** null = ready. Otherwise why identification is off while counting still works. */
  faceReason: string | null;
  templates: number;
}

export type IdentityStatus = 'matched' | 'uncertain' | 'unknown' | 'no_face' | 'not_evaluated';

/** One structured observation from the edge. Contains no images and no embeddings (face crops travel separately, opt-in). */
/** Appearance signature: HSV colour histograms of upper and lower body (see apps/edge-agent/src/workforce/appearance.ts). */
export const APPEARANCE_MODEL = 'hsv-v1';
export const APPEARANCE_DIM = 56;

export interface WorkforceEvent {
  /** Absent for legacy SFace agents or when face recognition is off. */
  model?: string;
  /** UUID chosen by the edge: the idempotency key. */
  eventId: string;
  cameraId: string;
  /** ISO-8601 instant of the observation. */
  at: string;
  /** `in`/`out` = crossed the camera's line; `seen` = presence on a monitoring or inside camera. */
  direction: 'in' | 'out' | 'seen';
  trackId: number;
  identity: IdentityStatus;
  /** Set for `matched` and `uncertain` only. */
  employeeId?: string;
  /** Cosine similarity of the best candidate (not a probability). */
  score?: number;
  personScore: number;
  /**
   * Clothing/appearance signature of the person (APPEARANCE_MODEL): base64 little-endian Float32, L2-normalised,
   * APPEARANCE_DIM values. Lets central link a faceless entry to the same person recognised by face elsewhere that day.
   */
  appearance?: string;
}

export interface WorkforceCameraHealth {
  cameraId: string;
  /** ISO time of the last decoded frame, null if none yet. */
  lastFrameAt: string | null;
  framesAnalysed: number;
  avgInferenceMs: number;
  errors: number;
  lastError?: string;
  /** Tracks currently in view (people, not distinct identities). */
  peopleInView?: number;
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

/** One stored 160x160 face crop to fingerprint again (a different face model). */
export interface FaceCropInput {
  jpegBase64: string;
  /** Five landmarks in the crop's pixels (image-left eye, image-right eye, nose, left mouth, right mouth). Detected on the crop when absent. */
  landmarks?: [number, number][];
}

export interface FaceEmbedCropsResult {
  /** Base64 little-endian float32 per input, null where no face could be fingerprinted. */
  vectors: (string | null)[];
  model: string;
}

/** Most crops one faceEmbedCrops call accepts. */
export const FACE_EMBED_CROPS_MAX = 32;

export interface WorkforceRpcHandler {
  setConfig(config: unknown): Promise<WorkforceStatus>;
  /** Enrollment: compute an embedding from one JPEG. The image is discarded afterwards. */
  extractFace(jpegBase64: unknown): Promise<FaceExtractResult>;
  /** Fingerprint stored face crops with the requested model (re-computation after a model switch). */
  embedCrops(items: unknown, model: unknown): Promise<FaceEmbedCropsResult>;
}
