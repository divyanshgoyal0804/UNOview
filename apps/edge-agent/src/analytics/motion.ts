import type { Frame } from './types.js';

export interface MotionGateOptions {
  /** Changed-pixel ratio above which motion is declared. Default 0.01. */
  threshold?: number;
  /** Run the detector at least this often even without motion. Default 5000 ms. */
  forceIntervalMs?: number;
  /** Width of the grey comparison image. Default 160. */
  gridWidth?: number;
  /** Grey level change (0..255) that counts as a changed pixel. Default 25. */
  pixelDelta?: number;
}

export interface GateDecision {
  analyse: boolean;
  /** Fraction of changed pixels versus the previous frame (0 for the first frame). */
  ratio: number;
  reason: 'first' | 'motion' | 'periodic' | 'idle';
}

/** Cheap frame difference on a downscaled grey image: decides whether a frame is worth running the detector on. */
export class MotionGate {
  private prev: Uint8Array | null = null;
  private prevW = 0;
  private prevH = 0;
  private lastRunAt = -Infinity;
  private readonly threshold: number;
  private readonly forceIntervalMs: number;
  private readonly gridWidth: number;
  private readonly pixelDelta: number;

  constructor(opts: MotionGateOptions = {}) {
    this.threshold = opts.threshold ?? 0.01;
    this.forceIntervalMs = opts.forceIntervalMs ?? 5000;
    this.gridWidth = opts.gridWidth ?? 160;
    this.pixelDelta = opts.pixelDelta ?? 25;
  }

  evaluate(frame: Frame): GateDecision {
    const grey = this.toGrey(frame);
    const prev = this.prev;
    const sameShape = prev && prev.length === grey.data.length && this.prevW === grey.w && this.prevH === grey.h;
    this.prev = grey.data;
    this.prevW = grey.w;
    this.prevH = grey.h;
    let ratio = 0;
    if (sameShape) {
      let changed = 0;
      for (let i = 0; i < grey.data.length; i++) if (Math.abs(grey.data[i]! - prev![i]!) > this.pixelDelta) changed++;
      ratio = changed / grey.data.length;
    }
    let reason: GateDecision['reason'];
    if (!sameShape) reason = 'first';
    else if (ratio > this.threshold) reason = 'motion';
    else if (frame.at - this.lastRunAt >= this.forceIntervalMs) reason = 'periodic';
    else reason = 'idle';
    const analyse = reason !== 'idle';
    if (analyse) this.lastRunAt = frame.at;
    return { analyse, ratio, reason };
  }

  /** Average 2x2 luma blocks around the sample points of a `gridWidth`-wide grid (keeps sensor noise below the pixel delta). */
  private toGrey(frame: Frame): { data: Uint8Array; w: number; h: number } {
    const w = Math.min(this.gridWidth, frame.width);
    const h = Math.max(1, Math.round((frame.height * w) / frame.width));
    const out = new Uint8Array(w * h);
    const sx = frame.width / w;
    const sy = frame.height / h;
    const src = frame.data;
    for (let y = 0; y < h; y++) {
      const fy = Math.min(frame.height - 2, Math.max(0, Math.floor(y * sy + sy / 2 - 1)));
      for (let x = 0; x < w; x++) {
        const fx = Math.min(frame.width - 2, Math.max(0, Math.floor(x * sx + sx / 2 - 1)));
        let sum = 0;
        for (let dy = 0; dy < 2; dy++) {
          for (let dx = 0; dx < 2; dx++) {
            const i = ((fy + dy) * frame.width + fx + dx) * 3;
            sum += 0.299 * src[i]! + 0.587 * src[i + 1]! + 0.114 * src[i + 2]!;
          }
        }
        out[y * w + x] = sum / 4;
      }
    }
    return { data: out, w, h };
  }
}
