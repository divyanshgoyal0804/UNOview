import { existsSync } from 'node:fs';
import os from 'node:os';
import type { Detection, Detector, Frame, ObjectType } from './types.js';

/** COCO class ids kept by the edge, and the object type each stands for. */
export const KEPT_CLASSES: ReadonlyMap<number, { label: string; objectType: ObjectType }> = new Map([
  [0, { label: 'person', objectType: 'Human' }],
  [1, { label: 'bicycle', objectType: 'Vehicle' }],
  [2, { label: 'car', objectType: 'Vehicle' }],
  [3, { label: 'motorcycle', objectType: 'Vehicle' }],
  [5, { label: 'bus', objectType: 'Vehicle' }],
  [7, { label: 'truck', objectType: 'Vehicle' }],
]);

export const YOLOX_INPUT = 640;
const STRIDES = [8, 16, 32];
const NUM_CLASSES = 80;
const ROW = 5 + NUM_CLASSES;

export interface LetterboxResult {
  /** float32 CHW, BGR channel order, values 0..255 (YOLOX applies no normalisation), padded with 114. */
  tensor: Float32Array;
  /** scale applied to the source image (boxes are divided by this). */
  ratio: number;
}

/**
 * YOLOX preprocessing, as in the official ONNXRuntime demo (`preproc`): keep the aspect ratio, scale by
 * r = min(640/h, 640/w) (bilinear), place the image at the top-left of a 640x640 canvas filled with 114,
 * BGR order (OpenCV), HWC -> CHW, no mean/std normalisation.
 */
export function letterbox(frame: Frame, size = YOLOX_INPUT): LetterboxResult {
  const { width: w, height: h, data } = frame;
  const ratio = Math.min(size / h, size / w);
  const nw = Math.max(1, Math.floor(w * ratio));
  const nh = Math.max(1, Math.floor(h * ratio));
  const plane = size * size;
  const tensor = new Float32Array(3 * plane).fill(114);
  const sx = w / nw;
  const sy = h / nh;
  for (let y = 0; y < nh; y++) {
    // half-pixel centres like cv2.resize INTER_LINEAR
    const fy = Math.min(h - 1, Math.max(0, (y + 0.5) * sy - 0.5));
    const y0 = Math.floor(fy);
    const y1 = Math.min(h - 1, y0 + 1);
    const wy = fy - y0;
    for (let x = 0; x < nw; x++) {
      const fx = Math.min(w - 1, Math.max(0, (x + 0.5) * sx - 0.5));
      const x0 = Math.floor(fx);
      const x1 = Math.min(w - 1, x0 + 1);
      const wx = fx - x0;
      const i00 = (y0 * w + x0) * 3;
      const i01 = (y0 * w + x1) * 3;
      const i10 = (y1 * w + x0) * 3;
      const i11 = (y1 * w + x1) * 3;
      const o = y * size + x;
      for (let c = 0; c < 3; c++) {
        const top = data[i00 + c]! * (1 - wx) + data[i01 + c]! * wx;
        const bottom = data[i10 + c]! * (1 - wx) + data[i11 + c]! * wx;
        // source is RGB; the model wants BGR: RGB channel c goes to plane 2 - c
        tensor[(2 - c) * plane + o] = top * (1 - wy) + bottom * wy;
      }
    }
  }
  return { tensor, ratio };
}

let gridCache: { size: number; gx: Float32Array; gy: Float32Array; stride: Float32Array } | null = null;
/** Grid cell x/y and stride of each of the 8400 predictions (strides 8/16/32, row-major per level), as `demo_postprocess`. */
function grids(size: number) {
  if (gridCache?.size === size) return gridCache;
  let n = 0;
  for (const s of STRIDES) n += (size / s) ** 2;
  const gx = new Float32Array(n);
  const gy = new Float32Array(n);
  const stride = new Float32Array(n);
  let k = 0;
  for (const s of STRIDES) {
    const cells = size / s;
    for (let y = 0; y < cells; y++) {
      for (let x = 0; x < cells; x++) {
        gx[k] = x;
        gy[k] = y;
        stride[k] = s;
        k++;
      }
    }
  }
  gridCache = { size, gx, gy, stride };
  return gridCache;
}

export interface DecodeOptions {
  /** objectness x class score threshold. Default 0.4. */
  scoreThreshold?: number;
  /** NMS IoU (within an object type: Human / Vehicle). Default 0.45. */
  nmsIou?: number;
  inputSize?: number;
}

/**
 * Decode raw YOLOX output [1, 8400, 85] (x, y, w, h offsets, objectness, 80 class scores, no sigmoid needed: the
 * exported graph already applies it) into detections in source-frame pixels. Grid/stride decode:
 * centre = (xy + grid) * stride, size = exp(wh) * stride; score = objectness x best class score; only the kept
 * COCO classes survive; NMS within each object type.
 */
export function decodeYolox(output: Float32Array, ratio: number, frameW: number, frameH: number, opts: DecodeOptions = {}): Detection[] {
  const thr = opts.scoreThreshold ?? 0.4;
  const nmsIou = opts.nmsIou ?? 0.45;
  const g = grids(opts.inputSize ?? YOLOX_INPUT);
  const n = g.gx.length;
  if (output.length < n * ROW) throw new Error(`unexpected YOLOX output size ${output.length}`);
  const cands: Detection[] = [];
  for (let i = 0; i < n; i++) {
    const o = i * ROW;
    const obj = output[o + 4]!;
    if (obj < thr) continue; // class score <= 1, so the product cannot reach the threshold
    let best = -1;
    let bestScore = 0;
    for (let c = 0; c < NUM_CLASSES; c++) {
      const s = output[o + 5 + c]!;
      if (s > bestScore) {
        bestScore = s;
        best = c;
      }
    }
    const kept = KEPT_CLASSES.get(best);
    if (!kept) continue;
    const score = obj * bestScore;
    if (score < thr) continue;
    const s = g.stride[i]!;
    const cx = (output[o]! + g.gx[i]!) * s;
    const cy = (output[o + 1]! + g.gy[i]!) * s;
    const bw = Math.exp(output[o + 2]!) * s;
    const bh = Math.exp(output[o + 3]!) * s;
    const x1 = Math.max(0, (cx - bw / 2) / ratio);
    const y1 = Math.max(0, (cy - bh / 2) / ratio);
    const x2 = Math.min(frameW, (cx + bw / 2) / ratio);
    const y2 = Math.min(frameH, (cy + bh / 2) / ratio);
    if (x2 <= x1 || y2 <= y1) continue;
    cands.push({ x1, y1, x2, y2, score, classId: best, label: kept.label, objectType: kept.objectType });
  }
  return nms(cands, nmsIou);
}

export function nms(dets: Detection[], iouThreshold: number): Detection[] {
  const sorted = [...dets].sort((a, b) => b.score - a.score);
  const out: Detection[] = [];
  for (const d of sorted) {
    let suppressed = false;
    for (const k of out) {
      if (k.objectType !== d.objectType) continue; // car/truck/bus guesses for one vehicle collapse into one
      const w = Math.min(k.x2, d.x2) - Math.max(k.x1, d.x1);
      const h = Math.min(k.y2, d.y2) - Math.max(k.y1, d.y1);
      if (w <= 0 || h <= 0) continue;
      const inter = w * h;
      const union = (k.x2 - k.x1) * (k.y2 - k.y1) + (d.x2 - d.x1) * (d.y2 - d.y1) - inter;
      if (inter / union > iouThreshold) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) out.push(d);
  }
  return out;
}

/** The subset of onnxruntime-node used here (kept structural so tests and tsc do not need the native module). */
interface OrtSession {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, { data: Float32Array | ArrayLike<number> }>>;
  release?(): Promise<void>;
}
interface OrtModule {
  InferenceSession: { create(path: string, options?: Record<string, unknown>): Promise<OrtSession> };
  Tensor: new (type: 'float32', data: Float32Array, dims: number[]) => unknown;
}

export interface YoloxOptions extends DecodeOptions {
  modelPath: string;
  /** CPU threads for one inference. Default min(4, cores). */
  threads?: number;
}

/** YOLOX-s via onnxruntime-node (CPU). */
export class YoloxDetector implements Detector {
  private constructor(
    private readonly ort: OrtModule,
    private readonly session: OrtSession,
    private readonly opts: DecodeOptions,
  ) {}

  static async create(opts: YoloxOptions): Promise<YoloxDetector> {
    if (!existsSync(opts.modelPath)) throw new Error(`model file not found: ${opts.modelPath}`);
    const ort = (await import('onnxruntime-node')) as unknown as OrtModule;
    const session = await ort.InferenceSession.create(opts.modelPath, {
      executionProviders: ['cpu'],
      intraOpNumThreads: opts.threads ?? Math.min(4, os.cpus().length),
      graphOptimizationLevel: 'all',
    });
    return new YoloxDetector(ort, session, opts);
  }

  async detect(frame: Frame): Promise<Detection[]> {
    const { tensor, ratio } = letterbox(frame, this.opts.inputSize ?? YOLOX_INPUT);
    const size = this.opts.inputSize ?? YOLOX_INPUT;
    const input = new this.ort.Tensor('float32', tensor, [1, 3, size, size]);
    const result = await this.session.run({ [this.session.inputNames[0]!]: input });
    const out = result[this.session.outputNames[0]!]!;
    const data = out.data instanceof Float32Array ? out.data : Float32Array.from(out.data);
    return decodeYolox(data, ratio, frame.width, frame.height, this.opts);
  }

  async close(): Promise<void> {
    await this.session.release?.();
  }
}
