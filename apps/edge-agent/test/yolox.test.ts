import { describe, expect, it } from 'vitest';
import { decodeYolox, KEPT_CLASSES, letterbox, nms } from '../src/analytics/yolox.js';
import type { Detection, Frame } from '../src/analytics/types.js';

const ROW = 85;
/** Write one raw prediction for grid index `i` (YOLOX layout: x,y offsets, log w,h, objectness, 80 class scores). */
function put(out: Float32Array, i: number, p: { dx: number; dy: number; w: number; h: number; obj: number; cls: number; score: number }) {
  const o = i * ROW;
  out[o] = p.dx;
  out[o + 1] = p.dy;
  out[o + 2] = Math.log(p.w);
  out[o + 3] = Math.log(p.h);
  out[o + 4] = p.obj;
  out[o + 5 + p.cls] = p.score;
}
function box(d: Detection | undefined, x1: number, y1: number, x2: number, y2: number) {
  expect([d!.x1, d!.y1, d!.x2, d!.y2].map((v) => Math.round(v * 100) / 100)).toEqual([x1, y1, x2, y2]);
}
const empty = () => new Float32Array(8400 * ROW);
// index layout: stride 8 = 80x80 cells (0..6399), stride 16 = 40x40 (6400..7999), stride 32 = 20x20 (8000..8399)
const idx8 = (gx: number, gy: number) => gy * 80 + gx;
const idx16 = (gx: number, gy: number) => 6400 + gy * 40 + gx;
const idx32 = (gx: number, gy: number) => 8000 + gy * 20 + gx;

describe('YOLOX decode', () => {
  it('grid/stride decoding at each stride, score = objectness x class, mapped back by the letterbox ratio', () => {
    const out = empty();
    // stride 8, cell (10, 20), centre = (10+0.5)*8 = 84, (20+0.25)*8 = 162, size 40x80 -> person
    put(out, idx8(10, 20), { dx: 0.5, dy: 0.25, w: 5, h: 10, obj: 0.9, cls: 0, score: 0.8 });
    // stride 16, cell (20, 10), centre = (20+0)*16 = 320, (10+0)*16 = 160, size 64x32 -> car
    put(out, idx16(20, 10), { dx: 0, dy: 0, w: 4, h: 2, obj: 0.95, cls: 2, score: 0.9 });
    // stride 32, cell (5, 5), centre = 5*32 = 160 (offset 0) both, size 128x128 -> truck
    put(out, idx32(5, 5), { dx: 0, dy: 0, w: 4, h: 4, obj: 0.8, cls: 7, score: 0.9 });
    const d = decodeYolox(out, 1, 640, 360).sort((a, b) => a.classId - b.classId);
    expect(d.map((x) => x.label)).toEqual(['person', 'car', 'truck']);
    box(d[0], 64, 122, 104, 202);
    expect(d[0]!.objectType).toBe('Human');
    expect(d[0]!.score).toBeCloseTo(0.72, 5);
    box(d[1], 288, 144, 352, 176);
    box(d[2], 96, 96, 224, 224);
    expect(d[2]!.objectType).toBe('Vehicle');
    // the same output for a frame that was scaled by 0.5 maps back to 2x pixels
    const half = decodeYolox(out, 0.5, 1280, 720).sort((a, b) => a.classId - b.classId);
    box(half[0], 128, 244, 208, 404);
  });
  it('drops low scores, non-kept classes, and clips boxes to the frame', () => {
    const out = empty();
    put(out, idx8(10, 10), { dx: 0, dy: 0, w: 3, h: 3, obj: 0.9, cls: 0, score: 0.4 }); // 0.36 < 0.4
    put(out, idx8(30, 10), { dx: 0, dy: 0, w: 3, h: 3, obj: 0.9, cls: 16, score: 0.95 }); // dog
    put(out, idx8(0, 0), { dx: 0, dy: 0, w: 10, h: 10, obj: 0.9, cls: 5, score: 0.9 }); // bus overlapping the corner
    const d = decodeYolox(out, 1, 640, 360);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ label: 'bus', x1: 0, y1: 0 });
    expect(decodeYolox(out, 1, 640, 360, { scoreThreshold: 0.3 }).map((x) => x.label).sort()).toEqual(['bus', 'person']);
  });
  it('keeps exactly person, bicycle, car, motorcycle, bus, truck', () => {
    expect([...KEPT_CLASSES.entries()].map(([id, v]) => `${id}:${v.label}:${v.objectType}`)).toEqual([
      '0:person:Human', '1:bicycle:Vehicle', '2:car:Vehicle', '3:motorcycle:Vehicle', '5:bus:Vehicle', '7:truck:Vehicle',
    ]);
  });
  it('NMS at IoU 0.45 within an object type (a car/truck double guess is one vehicle)', () => {
    const base: Detection = { x1: 0, y1: 0, x2: 100, y2: 100, score: 0.9, classId: 0, label: 'person', objectType: 'Human' };
    const out = nms(
      [
        base,
        { ...base, x1: 10, x2: 110, score: 0.8 }, // IoU 0.82 with base -> suppressed
        { ...base, x1: 70, x2: 170, score: 0.7 }, // IoU 0.18 -> kept
        { ...base, x1: 10, x2: 110, score: 0.6, classId: 2, label: 'car', objectType: 'Vehicle' }, // other object type -> kept
        { ...base, x1: 12, x2: 112, score: 0.5, classId: 7, label: 'truck', objectType: 'Vehicle' }, // same box as the car, other class -> suppressed
      ],
      0.45,
    );
    expect(out.map((d) => d.score)).toEqual([0.9, 0.7, 0.6]);
  });
  it('two overlapping cells of one object produce one detection', () => {
    const out = empty();
    put(out, idx8(10, 10), { dx: 0, dy: 0, w: 5, h: 10, obj: 0.9, cls: 0, score: 0.9 });
    put(out, idx8(11, 10), { dx: 0, dy: 0, w: 5, h: 10, obj: 0.8, cls: 0, score: 0.9 });
    expect(decodeYolox(out, 1, 640, 360)).toHaveLength(1);
  });
  it('rejects an output of the wrong size', () => {
    expect(() => decodeYolox(new Float32Array(100), 1, 640, 360)).toThrow();
  });
});

describe('YOLOX preprocessing', () => {
  const plane = 640 * 640;
  it('letterboxes to 640x640 with 114 padding bottom/right, BGR order, no normalisation', () => {
    // 640x360 solid RGB (10, 20, 30): r = min(640/360, 640/640) = 1, image at the top-left
    const frame: Frame = { width: 640, height: 360, data: new Uint8Array(640 * 360 * 3), at: 0 };
    for (let i = 0; i < frame.data.length; i += 3) frame.data.set([10, 20, 30], i);
    const { tensor, ratio } = letterbox(frame);
    expect(ratio).toBe(1);
    expect(tensor).toHaveLength(3 * plane);
    const at = (c: number, x: number, y: number) => tensor[c * plane + y * 640 + x]!;
    expect([at(0, 5, 5), at(1, 5, 5), at(2, 5, 5)]).toEqual([30, 20, 10]); // B, G, R planes, raw 0..255 values
    expect([at(0, 5, 400), at(1, 5, 400), at(2, 5, 400)]).toEqual([114, 114, 114]); // pad below the image
    expect(at(0, 639, 359)).toBe(30);
    expect(at(0, 639, 360)).toBe(114);
  });
  it('scales a larger frame down by r = min(640/h, 640/w) keeping the aspect ratio', () => {
    const frame: Frame = { width: 1280, height: 720, data: new Uint8Array(1280 * 720 * 3).fill(200), at: 0 };
    const { tensor, ratio } = letterbox(frame);
    expect(ratio).toBe(0.5);
    expect(tensor[0 * plane + 100 * 640 + 100]).toBeCloseTo(200, 3);
    expect(tensor[0 * plane + 359 * 640 + 639]).toBeCloseTo(200, 3);
    expect(tensor[0 * plane + 360 * 640 + 0]).toBe(114);
  });
  it('a vertical (portrait) frame is padded on the right', () => {
    const frame: Frame = { width: 360, height: 640, data: new Uint8Array(360 * 640 * 3).fill(50), at: 0 };
    const { tensor, ratio } = letterbox(frame);
    expect(ratio).toBe(1);
    expect(tensor[0 * plane + 10 * 640 + 359]).toBe(50);
    expect(tensor[0 * plane + 10 * 640 + 360]).toBe(114);
  });
});
