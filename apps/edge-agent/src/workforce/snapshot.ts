import jpeg from 'jpeg-js';
import type { Frame } from '../analytics/types.js';
import type { Box } from './face.js';

/** Side of the square face crop sent to central: enough for a person to recognise someone, small on the wire. */
export const SHOT_SIZE = 160;
/** Margin around the detected face box (fraction of its larger side, each way): hair, chin and ears help people. */
const MARGIN = 0.35;
const MAX_BYTES = 60 * 1024;

/** Where the square crop of a face box sits in the frame: top-left corner and frame pixels per crop pixel. */
function cropGeometry(box: Box, size: number): { x0: number; y0: number; step: number } {
  const side = Math.max(box.x2 - box.x1, box.y2 - box.y1) * (1 + 2 * MARGIN);
  return { x0: (box.x1 + box.x2) / 2 - side / 2, y0: (box.y1 + box.y2) / 2 - side / 2, step: side / size };
}

/** The face's landmarks in the crop's own pixels (rounded to 0.1 px), so the crop can be aligned again later. */
export function shotLandmarks(box: Box, landmarks: readonly (readonly [number, number])[], size = SHOT_SIZE): [number, number][] {
  const { x0, y0, step } = cropGeometry(box, size);
  return landmarks.map(([x, y]) => [Math.round(((x - x0) / step) * 10) / 10, Math.round(((y - y0) / step) * 10) / 10]);
}

/** Square crop around the face, bilinear-resampled to SHOT_SIZE, as JPEG. Parts outside the frame are black. */
export function faceShotJpeg(frame: Frame, box: Box, size = SHOT_SIZE): Buffer {
  const { x0, y0, step } = cropGeometry(box, size);
  const { width: w, height: h, data } = frame;
  const rgba = Buffer.alloc(size * size * 4, 255);
  const px = (x: number, y: number, c: number) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : data[(y * w + x) * 3 + c]!);
  for (let j = 0; j < size; j++) {
    const sy = y0 + (j + 0.5) * step - 0.5;
    const yi = Math.floor(sy);
    const fy = sy - yi;
    for (let i = 0; i < size; i++) {
      const sx = x0 + (i + 0.5) * step - 0.5;
      const xi = Math.floor(sx);
      const fx = sx - xi;
      const o = (j * size + i) * 4;
      for (let c = 0; c < 3; c++) {
        const top = px(xi, yi, c) * (1 - fx) + px(xi + 1, yi, c) * fx;
        const bottom = px(xi, yi + 1, c) * (1 - fx) + px(xi + 1, yi + 1, c) * fx;
        rgba[o + c] = Math.round(top * (1 - fy) + bottom * fy);
      }
    }
  }
  let out = Buffer.alloc(0);
  for (const q of [85, 70, 50]) {
    out = Buffer.from(jpeg.encode({ data: rgba, width: size, height: size }, q).data);
    if (out.length <= MAX_BYTES) break;
  }
  return out;
}
