import { describe, expect, it } from 'vitest';
import { MotionGate } from '../src/analytics/motion.js';
import type { Frame } from '../src/analytics/types.js';

const W = 640;
const H = 360;
function frame(at: number, box?: { x: number; y: number; w: number; h: number }, base = 40): Frame {
  const data = new Uint8Array(W * H * 3).fill(base);
  if (box) for (let y = box.y; y < box.y + box.h; y++) for (let x = box.x; x < box.x + box.w; x++) data.fill(230, (y * W + x) * 3, (y * W + x) * 3 + 3);
  return { width: W, height: H, data, at };
}

describe('motion gate', () => {
  it('analyses the first frame, then skips a static scene, then analyses on motion', () => {
    const g = new MotionGate({ threshold: 0.01 });
    expect(g.evaluate(frame(0)).reason).toBe('first');
    expect(g.evaluate(frame(500))).toMatchObject({ analyse: false, reason: 'idle', ratio: 0 });
    const m = g.evaluate(frame(1000, { x: 100, y: 100, w: 100, h: 100 }));
    expect(m).toMatchObject({ analyse: true, reason: 'motion' });
    expect(m.ratio).toBeCloseTo((100 * 100) / (W * H), 1);
  });
  it('ignores sensor-noise-sized changes and tiny objects below the threshold', () => {
    const g = new MotionGate({ threshold: 0.01 });
    g.evaluate(frame(0));
    expect(g.evaluate(frame(500, undefined, 50)).analyse).toBe(false); // global +10 brightness
    expect(g.evaluate(frame(1000, { x: 10, y: 10, w: 20, h: 20 })).analyse).toBe(false); // 0.4 % of the picture
  });
  it('runs at least every 5 s without motion, and the clock restarts after a run', () => {
    const g = new MotionGate({ threshold: 0.01 });
    g.evaluate(frame(0));
    for (let t = 500; t < 5000; t += 500) expect(g.evaluate(frame(t)).analyse).toBe(false);
    expect(g.evaluate(frame(5000))).toMatchObject({ analyse: true, reason: 'periodic' });
    expect(g.evaluate(frame(5500)).analyse).toBe(false);
    expect(g.evaluate(frame(10_000)).reason).toBe('periodic');
  });
  it('is configurable and resets when the frame size changes', () => {
    const g = new MotionGate({ threshold: 0.5 });
    g.evaluate(frame(0));
    expect(g.evaluate(frame(500, { x: 0, y: 0, w: 200, h: 200 })).analyse).toBe(false);
    const small: Frame = { width: 100, height: 60, data: new Uint8Array(100 * 60 * 3), at: 600 };
    expect(g.evaluate(small).reason).toBe('first');
  });
});
