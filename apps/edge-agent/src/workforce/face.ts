/**
 * Face detection (YuNet), alignment, quality gating and embedding (SFace or AuraFace) on CPU through onnxruntime.
 * No liveness / anti-spoofing is performed: a good photograph held up to a camera can be matched.
 */
import type { Frame } from '../analytics/types.js';

export interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}
export type Point = [number, number];

export interface DetectedFace {
  box: Box;
  score: number;
  /** Image-left eye, image-right eye, nose, image-left mouth corner, image-right mouth corner. */
  landmarks: Point[];
}

export type Quality =
  | { ok: true; facePx: number; sharpness: number; brightness: number }
  | { ok: false; reason: string };

export interface FaceEngine {
  /** Faces inside `region` of the frame, in frame coordinates. */
  detect(frame: Frame, region: Box): Promise<DetectedFace[]>;
  quality(frame: Frame, face: DetectedFace, opts: QualityOptions): Quality;
  /** L2-normalised embedding of the aligned face, by `model` (default: the current one). */
  embed(frame: Frame, face: DetectedFace, model?: string): Promise<Float32Array>;
  /** The embedding model in use. */
  readonly model?: string;
  readonly busy?: boolean;
  /** Make `model` the one used by default: loads it, then releases the previous. Throws if it cannot be loaded (the previous stays). */
  setModel?(model: string): Promise<void>;
  close?(): Promise<void>;
}

export interface QualityOptions {
  minFacePx: number;
  minSharpness: number;
}

export const YUNET_INPUT = 640;
export const ALIGNED = 112;

/** Canonical 112x112 landmark positions expected by SFace (the ArcFace template). */
export const FACE_TEMPLATE_POINTS: Point[] = [
  [38.2946, 51.6963],
  [73.5318, 51.5014],
  [56.0252, 71.7366],
  [41.5493, 92.3655],
  [70.7299, 92.2041],
];

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

const iou = (a: Box, b: Box): number => {
  const w = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
  const h = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
  if (w <= 0 || h <= 0) return 0;
  const inter = w * h;
  return inter / ((a.x2 - a.x1) * (a.y2 - a.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - inter);
};

/** Raw YuNet outputs (cls/obj/bbox/kps per stride) to faces in 640x640 input coordinates, with NMS. */
export function decodeYunet(out: Record<string, ArrayLike<number>>, scoreThreshold = 0.7, nmsIou = 0.3): DetectedFace[] {
  const found: DetectedFace[] = [];
  for (const stride of [8, 16, 32]) {
    const cells = YUNET_INPUT / stride;
    const cls = out[`cls_${stride}`]!;
    const obj = out[`obj_${stride}`]!;
    const bbox = out[`bbox_${stride}`]!;
    const kps = out[`kps_${stride}`]!;
    for (let r = 0; r < cells; r++) {
      for (let c = 0; c < cells; c++) {
        const i = r * cells + c;
        const score = Math.sqrt(clamp01(cls[i]!) * clamp01(obj[i]!));
        if (score < scoreThreshold) continue;
        const cx = (c + bbox[i * 4]!) * stride;
        const cy = (r + bbox[i * 4 + 1]!) * stride;
        const w = Math.exp(bbox[i * 4 + 2]!) * stride;
        const h = Math.exp(bbox[i * 4 + 3]!) * stride;
        const landmarks: Point[] = [];
        for (let k = 0; k < 5; k++) landmarks.push([(kps[i * 10 + 2 * k]! + c) * stride, (kps[i * 10 + 2 * k + 1]! + r) * stride]);
        found.push({ box: { x1: cx - w / 2, y1: cy - h / 2, x2: cx + w / 2, y2: cy + h / 2 }, score, landmarks });
      }
    }
  }
  found.sort((a, b) => b.score - a.score);
  return found.filter((f, i) => !found.slice(0, i).some((k) => iou(k.box, f.box) > nmsIou));
}

function sample(frame: Frame, x: number, y: number, c: number): number {
  const { width: w, height: h, data } = frame;
  const fx = Math.min(w - 1, Math.max(0, x));
  const fy = Math.min(h - 1, Math.max(0, y));
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const wx = fx - x0;
  const wy = fy - y0;
  const top = data[(y0 * w + x0) * 3 + c]! * (1 - wx) + data[(y0 * w + x1) * 3 + c]! * wx;
  const bottom = data[(y1 * w + x0) * 3 + c]! * (1 - wx) + data[(y1 * w + x1) * 3 + c]! * wx;
  return top * (1 - wy) + bottom * wy;
}

/** Planar BGR float tensor of `region`, scaled into the top-left of a 640x640 canvas. Upscaling is capped at 4x. */
export function regionTensor(frame: Frame, region: Box): { tensor: Float32Array; scale: number } {
  const w = Math.max(1, region.x2 - region.x1);
  const h = Math.max(1, region.y2 - region.y1);
  const scale = Math.min(4, YUNET_INPUT / w, YUNET_INPUT / h);
  const nw = Math.min(YUNET_INPUT, Math.floor(w * scale));
  const nh = Math.min(YUNET_INPUT, Math.floor(h * scale));
  const plane = YUNET_INPUT * YUNET_INPUT;
  const tensor = new Float32Array(3 * plane);
  for (let y = 0; y < nh; y++) {
    for (let x = 0; x < nw; x++) {
      const sx = region.x1 + (x + 0.5) / scale - 0.5;
      const sy = region.y1 + (y + 0.5) / scale - 0.5;
      const o = y * YUNET_INPUT + x;
      for (let c = 0; c < 3; c++) tensor[(2 - c) * plane + o] = sample(frame, sx, sy, c);
    }
  }
  return { tensor, scale };
}

/** Warp the face onto the 112x112 template with the least-squares similarity transform of its five landmarks. RGB. */
export function alignFace(frame: Frame, landmarks: readonly Point[]): Uint8Array {
  const mean = (pts: readonly Point[]): Point => [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];
  const ms = mean(landmarks);
  const md = mean(FACE_TEMPLATE_POINTS);
  let a = 0;
  let b = 0;
  let norm = 0;
  for (let i = 0; i < 5; i++) {
    const px = landmarks[i]![0] - ms[0];
    const py = landmarks[i]![1] - ms[1];
    const qx = FACE_TEMPLATE_POINTS[i]![0] - md[0];
    const qy = FACE_TEMPLATE_POINTS[i]![1] - md[1];
    a += px * qx + py * qy;
    b += px * qy - py * qx;
    norm += px * px + py * py;
  }
  const out = new Uint8Array(ALIGNED * ALIGNED * 3);
  if (!norm) return out;
  a /= norm;
  b /= norm;
  const det = a * a + b * b || 1;
  for (let y = 0; y < ALIGNED; y++) {
    for (let x = 0; x < ALIGNED; x++) {
      // inverse map: source = R^-1 (destination - destination mean) + source mean
      const dx = x - md[0];
      const dy = y - md[1];
      const sx = (a * dx + b * dy) / det + ms[0];
      const sy = (-b * dx + a * dy) / det + ms[1];
      for (let c = 0; c < 3; c++) out[(y * ALIGNED + x) * 3 + c] = Math.round(sample(frame, sx, sy, c));
    }
  }
  return out;
}

/** Refuse faces a match should not be based on. Occlusion is only caught indirectly (detector confidence). */
export function assessQuality(frame: Frame, face: DetectedFace, aligned: Uint8Array, opts: QualityOptions): Quality {
  const { box, landmarks } = face;
  const facePx = Math.round(Math.min(box.x2 - box.x1, box.y2 - box.y1));
  if (face.score < 0.7) return { ok: false, reason: 'unclear or obstructed' };
  if (facePx < opts.minFacePx) return { ok: false, reason: 'too small' };
  if (box.x1 <= 1 || box.y1 <= 1 || box.x2 >= frame.width - 1 || box.y2 >= frame.height - 1) return { ok: false, reason: 'cut off at the picture edge' };
  const [le, re, nose] = landmarks as [Point, Point, Point];
  const eyes = Math.hypot(re[0] - le[0], re[1] - le[1]);
  if (eyes < (box.x2 - box.x1) * 0.25 || Math.abs(nose[0] - (le[0] + re[0]) / 2) > eyes * 0.4) return { ok: false, reason: 'turned too far from the camera' };

  const grey = new Float32Array(ALIGNED * ALIGNED);
  let sum = 0;
  for (let i = 0; i < grey.length; i++) {
    grey[i] = 0.299 * aligned[i * 3]! + 0.587 * aligned[i * 3 + 1]! + 0.114 * aligned[i * 3 + 2]!;
    sum += grey[i]!;
  }
  const brightness = sum / grey.length;
  if (brightness < 50) return { ok: false, reason: 'too dark' };
  if (brightness > 215) return { ok: false, reason: 'over-exposed' };
  let lap = 0;
  let lap2 = 0;
  let n = 0;
  for (let y = 1; y < ALIGNED - 1; y++) {
    for (let x = 1; x < ALIGNED - 1; x++) {
      const i = y * ALIGNED + x;
      const v = 4 * grey[i]! - grey[i - 1]! - grey[i + 1]! - grey[i - ALIGNED]! - grey[i + ALIGNED]!;
      lap += v;
      lap2 += v * v;
      n++;
    }
  }
  const sharpness = lap2 / n - (lap / n) ** 2;
  if (sharpness < opts.minSharpness) return { ok: false, reason: 'blurred' };
  return { ok: true, facePx, sharpness: Math.round(sharpness), brightness: Math.round(brightness) };
}

export interface OrtSession {
  run(feeds: Record<string, unknown>): Promise<Record<string, { data: ArrayLike<number> }>>;
  inputNames: readonly string[];
  outputNames: readonly string[];
  release?(): Promise<void>;
}
export interface OrtModule {
  InferenceSession: { create(path: string, options?: Record<string, unknown>): Promise<OrtSession> };
  Tensor: new (type: 'float32', data: Float32Array, dims: number[]) => unknown;
}

/** `raw255`: RGB 0..255 as OpenCV feeds SFace. `norm127`: (x - 127.5) / 127.5, the InsightFace/ArcFace convention. */
export type Preprocess = 'raw255' | 'norm127';

/** Planar RGB float tensor (1x3x112x112, without the batch dimension) of an aligned 112x112 RGB face. */
export function embeddingTensor(aligned: Uint8Array, kind: Preprocess): Float32Array {
  const plane = ALIGNED * ALIGNED;
  const tensor = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    for (let c = 0; c < 3; c++) {
      const v = aligned[i * 3 + c]!;
      tensor[c * plane + i] = kind === 'norm127' ? (v - 127.5) / 127.5 : v;
    }
  }
  return tensor;
}

/** What an embedding model needs to be run: loaded lazily by the engine. */
export interface EmbedderSession {
  session: OrtSession;
  dims: number;
  preprocess: Preprocess;
}
export type EmbedderLoader = (model: string) => Promise<EmbedderSession>;

export class OnnxFaceEngine implements FaceEngine {
  private current: string | null = null;
  private readonly embedders = new Map<string, Promise<EmbedderSession>>();
  private chain: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private closing = false;

  // One bounded CPU lane. Each swap waits for every earlier inference to drain.
  private enqueue<T>(work: () => Promise<T>, control = false): Promise<T> {
    if (this.closing || this.pending >= (control ? 12 : 8)) return Promise.reject(new Error('face engine busy or closing'));
    this.pending++;
    const task = this.chain.then(work, work).finally(() => { this.pending--; });
    this.chain = task;
    return task;
  }

  get busy(): boolean { return this.pending > 0; }

  constructor(
    private readonly ort: OrtModule,
    private readonly detector: OrtSession,
    private readonly loadEmbedder: EmbedderLoader,
    private readonly defaultModel = 'sface-2021dec',
  ) {}

  get model(): string {
    return this.current ?? this.defaultModel;
  }

  private embedder(model: string): Promise<EmbedderSession> {
    let p = this.embedders.get(model);
    if (!p) {
      // At most the current model and one other (used for re-computing stored crops) are held.
      for (const other of [...this.embedders.keys()]) if (other !== this.current && other !== model) void this.drop(other);
      p = this.loadEmbedder(model);
      this.embedders.set(model, p);
      p.catch(() => this.embedders.delete(model));
    }
    return p;
  }

  private async drop(model: string): Promise<void> {
    const p = this.embedders.get(model);
    this.embedders.delete(model);
    await (await p?.catch(() => null))?.session.release?.();
  }

  setModel(model: string): Promise<void> {
    return this.enqueue(async () => {
      if (this.current === model) return;
      await this.embedder(model); // throws, leaving the current model in place
      this.current = model;
      for (const other of [...this.embedders.keys()]) if (other !== model) await this.drop(other);
    }, true);
  }

  detect(frame: Frame, region: Box): Promise<DetectedFace[]> {
    return this.enqueue(() => this.detectNow(frame, region));
  }

  private async detectNow(frame: Frame, region: Box): Promise<DetectedFace[]> {
    const r = { x1: Math.max(0, region.x1), y1: Math.max(0, region.y1), x2: Math.min(frame.width, region.x2), y2: Math.min(frame.height, region.y2) };
    if (r.x2 - r.x1 < 16 || r.y2 - r.y1 < 16) return [];
    const { tensor, scale } = regionTensor(frame, r);
    const result = await this.detector.run({ [this.detector.inputNames[0]!]: new this.ort.Tensor('float32', tensor, [1, 3, YUNET_INPUT, YUNET_INPUT]) });
    const out = Object.fromEntries(Object.entries(result).map(([k, v]) => [k, v.data]));
    const map = ([x, y]: Point): Point => [x / scale + r.x1, y / scale + r.y1];
    return decodeYunet(out).map((f) => {
      const a = map([f.box.x1, f.box.y1]);
      const b = map([f.box.x2, f.box.y2]);
      return { box: { x1: a[0], y1: a[1], x2: b[0], y2: b[1] }, score: f.score, landmarks: f.landmarks.map(map) };
    });
  }

  quality(frame: Frame, face: DetectedFace, opts: QualityOptions): Quality {
    return assessQuality(frame, face, alignFace(frame, face.landmarks), opts);
  }

  embed(frame: Frame, face: DetectedFace, model?: string): Promise<Float32Array> {
    return this.enqueue(() => this.embedNow(frame, face, model ?? this.model));
  }

  private async embedNow(frame: Frame, face: DetectedFace, model: string): Promise<Float32Array> {
    const { session, dims, preprocess } = await this.embedder(model);
    const tensor = embeddingTensor(alignFace(frame, face.landmarks), preprocess);
    const result = await session.run({ [session.inputNames[0]!]: new this.ort.Tensor('float32', tensor, [1, 3, ALIGNED, ALIGNED]) });
    const v = Float32Array.from(result[session.outputNames[0]!]!.data);
    if (v.length !== dims) throw new Error(`face model ${model} returned ${v.length} numbers, expected ${dims}`);
    const len = Math.hypot(...v);
    if (!Number.isFinite(len) || !len) throw new Error('invalid face model output');
    return v.map((x) => x / len);
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.chain.catch(() => undefined);
    await this.detector.release?.();
    for (const model of [...this.embedders.keys()]) await this.drop(model);
  }
}
