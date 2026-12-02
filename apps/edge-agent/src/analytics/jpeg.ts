import jpeg from 'jpeg-js';
import type { Frame } from './types.js';

export const MAX_SNAPSHOT_BYTES = 512 * 1024;
export const MAX_SNAPSHOT_WIDTH = 1280;

export interface Box {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** Draw rectangle outlines (frame pixel coordinates) into a copy of the RGB buffer. */
export function drawBoxes(frame: Frame, boxes: readonly Box[], color: [number, number, number] = [255, 40, 40], thickness = 3): Uint8Array {
  const out = new Uint8Array(frame.data);
  const { width: w, height: h } = frame;
  const put = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = (y * w + x) * 3;
    out[i] = color[0];
    out[i + 1] = color[1];
    out[i + 2] = color[2];
  };
  for (const b of boxes) {
    const x1 = Math.round(b.x1);
    const y1 = Math.round(b.y1);
    const x2 = Math.round(b.x2);
    const y2 = Math.round(b.y2);
    for (let t = 0; t < thickness; t++) {
      for (let x = x1; x <= x2; x++) {
        put(x, y1 + t);
        put(x, y2 - t);
      }
      for (let y = y1; y <= y2; y++) {
        put(x1 + t, y);
        put(x2 - t, y);
      }
    }
  }
  return out;
}

/** Nearest-neighbour downscale to at most MAX_SNAPSHOT_WIDTH (frames are normally 640 wide; this guards bigger sources). */
function fit(rgb: Uint8Array, w: number, h: number): { rgb: Uint8Array; w: number; h: number } {
  if (w <= MAX_SNAPSHOT_WIDTH) return { rgb, w, h };
  const nw = MAX_SNAPSHOT_WIDTH;
  const nh = Math.max(1, Math.round((h * nw) / w));
  const out = new Uint8Array(nw * nh * 3);
  for (let y = 0; y < nh; y++) {
    const sy = Math.min(h - 1, Math.floor((y * h) / nh));
    for (let x = 0; x < nw; x++) {
      const sx = Math.min(w - 1, Math.floor((x * w) / nw));
      const s = (sy * w + sx) * 3;
      const d = (y * nw + x) * 3;
      out[d] = rgb[s]!;
      out[d + 1] = rgb[s + 1]!;
      out[d + 2] = rgb[s + 2]!;
    }
  }
  return { rgb: out, w: nw, h: nh };
}

/** JPEG of the frame with the boxes drawn, <= 512 KB (quality steps down until it fits), <= 1280 px wide. */
export function annotatedJpeg(frame: Frame, boxes: readonly Box[]): Buffer {
  const drawn = fit(drawBoxes(frame, boxes), frame.width, frame.height);
  const rgba = Buffer.alloc(drawn.w * drawn.h * 4, 255);
  for (let i = 0, j = 0; i < drawn.rgb.length; i += 3, j += 4) {
    rgba[j] = drawn.rgb[i]!;
    rgba[j + 1] = drawn.rgb[i + 1]!;
    rgba[j + 2] = drawn.rgb[i + 2]!;
  }
  let out = Buffer.alloc(0);
  for (const q of [80, 60, 40, 25, 10]) {
    out = Buffer.from(jpeg.encode({ data: rgba, width: drawn.w, height: drawn.h }, q).data);
    if (out.length <= MAX_SNAPSHOT_BYTES) break;
  }
  return out;
}
