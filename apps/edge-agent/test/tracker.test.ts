import { describe, expect, it } from 'vitest';
import { iou, IouTracker } from '../src/analytics/tracker.js';
import type { Detection } from '../src/analytics/types.js';

const det = (x1: number, y1: number, x2: number, y2: number, objectType: 'Human' | 'Vehicle' = 'Human'): Detection => ({
  x1, y1, x2, y2, score: 0.9, classId: objectType === 'Human' ? 0 : 2, label: objectType === 'Human' ? 'person' : 'car', objectType,
});

describe('IoU', () => {
  it('basic values', () => {
    expect(iou({ x1: 0, y1: 0, x2: 10, y2: 10 }, { x1: 0, y1: 0, x2: 10, y2: 10 })).toBe(1);
    expect(iou({ x1: 0, y1: 0, x2: 10, y2: 10 }, { x1: 20, y1: 20, x2: 30, y2: 30 })).toBe(0);
    expect(iou({ x1: 0, y1: 0, x2: 10, y2: 10 }, { x1: 5, y1: 0, x2: 15, y2: 10 })).toBeCloseTo(1 / 3, 5);
  });
});

describe('IouTracker', () => {
  it('keeps the id of a moving object and gives new objects new ids', () => {
    const t = new IouTracker();
    const a = t.update([det(100, 100, 150, 250)], 0)[0]!;
    const b = t.update([det(110, 100, 160, 250)], 500)[0]!;
    expect(b.id).toBe(a.id);
    expect(b.hits).toBe(2);
    expect(b.firstSeenAt).toBe(0);
    expect(b.point).toEqual([135, 250]); // bottom centre
    const seen = t.update([det(115, 100, 165, 250), det(400, 100, 450, 250)], 1000);
    expect(seen.map((x) => x.id).sort()).toEqual([a.id, a.id + 1]);
  });
  it('matches greedily by best IoU and does not mix types', () => {
    const t = new IouTracker();
    const [p] = t.update([det(100, 100, 150, 250)], 0);
    const seen = t.update([det(100, 100, 150, 250, 'Vehicle')], 500);
    expect(seen[0]!.id).not.toBe(p!.id);
  });
  it('expires a track after 2 s unseen and not before', () => {
    const t = new IouTracker();
    const id = t.update([det(0, 0, 50, 100)], 0)[0]!.id;
    t.update([], 1000);
    expect(t.active.map((x) => x.id)).toContain(id);
    t.update([], 2000);
    expect(t.active.map((x) => x.id)).toContain(id); // exactly 2 s
    t.update([], 2500);
    expect(t.active).toHaveLength(0);
    expect(t.update([det(0, 0, 50, 100)], 3000)[0]!.id).not.toBe(id);
  });
  it('resumes the same track after a gap shorter than the limit', () => {
    const t = new IouTracker();
    const id = t.update([det(0, 0, 50, 100)], 0)[0]!.id;
    t.update([], 500);
    expect(t.update([det(2, 0, 52, 100)], 1000)[0]!.id).toBe(id);
  });
  it('time skipped by the motion gate does not count toward expiry', () => {
    // frames analysed 5 s apart because nothing moved: the tracker sees one update with a 5 s gap and a match
    const t = new IouTracker();
    const id = t.update([det(0, 0, 50, 100)], 0)[0]!.id;
    expect(t.update([det(0, 0, 50, 100)], 5000)[0]!.id).toBe(id);
  });
  it('a low IoU starts a new track', () => {
    const t = new IouTracker();
    const id = t.update([det(0, 0, 50, 100)], 0)[0]!.id;
    expect(t.update([det(40, 0, 90, 100)], 500)[0]!.id).not.toBe(id);
  });
});
