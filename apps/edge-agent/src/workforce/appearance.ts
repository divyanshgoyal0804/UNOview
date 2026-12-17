/**
 * Clothing signature of a tracked person: two 28-bin HSV histograms (upper and lower body), square-rooted and
 * L2-normalised. Used by central to link sightings of the same person across cameras; never to identify anyone.
 */
import type { Frame } from '../analytics/types.js';

const BINS = 28;
export const SIGNATURE_LENGTH = BINS * 2;

function bin(r: number, g: number, b: number): number {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const v = max / 255;
  const s = max === 0 ? 0 : d / max;
  if (v < 0.15) return 0;
  if (s < 0.2) return v < 0.45 ? 1 : v < 0.75 ? 2 : 3;
  let h: number;
  if (max === r) h = 60 * (((g - b) / d + 6) % 6);
  else if (max === g) h = 60 * ((b - r) / d + 2);
  else h = 60 * ((r - g) / d + 4);
  const hBin = Math.min(11, Math.floor(h / 30));
  return 4 + hBin * 2 + (s < 0.55 ? 0 : 1);
}

export function appearanceSignature(frame: Frame, box: { x1: number; y1: number; x2: number; y2: number }): Float32Array | null {
  const x1 = Math.max(0, Math.floor(box.x1));
  const y1 = Math.max(0, Math.floor(box.y1));
  const x2 = Math.min(frame.width, Math.ceil(box.x2));
  const y2 = Math.min(frame.height, Math.ceil(box.y2));
  const w = x2 - x1;
  const h = y2 - y1;
  if (h < 60 || w < 20) return null;
  const out = new Float32Array(SIGNATURE_LENGTH);
  const cx1 = Math.round(x1 + w * 0.2);
  const cx2 = Math.round(x1 + w * 0.8);
  const regions: [number, number][] = [
    [Math.round(y1 + h * 0.15), Math.round(y1 + h * 0.5)],
    [Math.round(y1 + h * 0.5), Math.round(y1 + h * 0.85)],
  ];
  regions.forEach(([ya, yb], r) => {
    const hist = new Float32Array(BINS);
    let n = 0;
    for (let y = ya; y < yb; y += 2) {
      for (let x = cx1; x < cx2; x += 2) {
        const o = (y * frame.width + x) * 3;
        hist[bin(frame.data[o]!, frame.data[o + 1]!, frame.data[o + 2]!)]!++;
        n++;
      }
    }
    if (n) for (let i = 0; i < BINS; i++) out[r * BINS + i] = Math.sqrt(hist[i]! / n);
  });
  return normalise(out);
}

function normalise(v: Float32Array): Float32Array | null {
  const norm = Math.hypot(...v);
  if (!norm) return null;
  return v.map((x) => x / norm);
}

/** Running sum of signatures; `result()` is their normalised sum. */
export class SignatureAccumulator {
  private sum = new Float32Array(SIGNATURE_LENGTH);
  count = 0;
  add(sig: Float32Array | null): void {
    if (!sig) return;
    for (let i = 0; i < sig.length; i++) this.sum[i]! += sig[i]!;
    this.count++;
  }
  result(): Float32Array | null {
    return this.count ? normalise(this.sum) : null;
  }
}

export function addSignature(acc: SignatureAccumulator, sig: Float32Array | null): void {
  acc.add(sig);
}

/** Base64 of the little-endian Float32 values (same encoding as face vectors). */
export function encodeSignature(v: Float32Array): string {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64');
}
