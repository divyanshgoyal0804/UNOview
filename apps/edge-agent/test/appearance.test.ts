import { describe, expect, it } from 'vitest';
import type { Frame } from '../src/analytics/types.js';
import { appearanceSignature } from '../src/workforce/appearance.js';

const person = (top: [number, number, number], bottom: [number, number, number], noise = 0): Frame => {
  const w = 320;
  const h = 240;
  const data = new Uint8Array(w * h * 3).fill(90);
  for (let y = 40; y < 200; y++) {
    for (let x = 100; x < 180; x++) {
      const c = y < 120 ? top : bottom;
      const o = (y * w + x) * 3;
      for (let k = 0; k < 3; k++) data[o + k] = Math.max(0, Math.min(255, c[k]! + (noise && (x + y) % 7 === 0 ? noise : 0)));
    }
  }
  return { width: w, height: h, data, at: 0 };
};
const box = { x1: 100, y1: 40, x2: 180, y2: 200 };
const cos = (a: Float32Array, b: Float32Array) => a.reduce((s, v, i) => s + v * b[i]!, 0);

describe('appearance signature', () => {
  it('has 56 values and unit norm', () => {
    const s = appearanceSignature(person([200, 30, 30], [30, 80, 150]), box)!;
    expect(s).toHaveLength(56);
    expect(Math.hypot(...s)).toBeCloseTo(1, 5);
  });
  it('is stable for the same clothing in two frames', () => {
    const a = appearanceSignature(person([200, 30, 30], [30, 80, 150]), box)!;
    const b = appearanceSignature(person([205, 35, 28], [28, 84, 155], 6), box)!;
    expect(cos(a, b)).toBeGreaterThanOrEqual(0.95);
  });
  it('tells a red top from a blue top', () => {
    const a = appearanceSignature(person([200, 30, 30], [30, 80, 150]), box)!;
    const b = appearanceSignature(person([30, 30, 200], [30, 80, 150]), box)!;
    expect(cos(a, b)).toBeLessThan(0.8);
  });
  it('returns null for a tiny box', () => {
    const f = person([200, 30, 30], [30, 80, 150]);
    expect(appearanceSignature(f, { x1: 100, y1: 40, x2: 180, y2: 80 })).toBeNull();
    expect(appearanceSignature(f, { x1: 100, y1: 40, x2: 112, y2: 200 })).toBeNull();
  });
});
