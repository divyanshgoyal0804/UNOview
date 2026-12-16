import { describe, expect, it } from 'vitest';
import { cosine, decode, encode, fitSamples, mean, mergePairs, nearest, pickDiverse, SAMPLE_BYTES_BUDGET } from '../src/modules/workforce/face-groups.js';

const unit = (v: number[]) => {
  const f = Float32Array.from(v);
  const n = Math.hypot(...f);
  return f.map((x) => x / n);
};

describe('face grouping maths', () => {
  it('encode/decode round-trips and cosine of unit vectors', () => {
    const v = unit([1, 2, 3, 4]);
    expect([...decode(encode(v))]).toEqual([...v]);
    expect(cosine(v, v)).toBeCloseTo(1, 6);
    expect(cosine(unit([1, 0]), unit([0, 1]))).toBeCloseTo(0, 6);
  });

  it('mean is normalised', () => {
    const m = mean([unit([1, 0]), unit([0, 1])]);
    expect(Math.hypot(...m)).toBeCloseTo(1, 6);
    expect(m[0]).toBeCloseTo(m[1]!, 6);
  });

  it('nearest picks the highest cosine, null when empty', () => {
    const clusters = [
      { id: 'a', centroid: unit([1, 0, 0]) },
      { id: 'b', centroid: unit([0, 1, 0]) },
    ];
    expect(nearest(unit([0.2, 1, 0]), clusters)).toMatchObject({ id: 'b' });
    expect(nearest(unit([1, 0, 0]), [])).toBeNull();
  });

  it('pickDiverse keeps quality order, drops near-duplicates and respects the cap', () => {
    const items = [
      { id: 'low', vector: unit([0, 0, 1]), quality: 1 },
      { id: 'best', vector: unit([1, 0, 0]), quality: 9 },
      { id: 'dup', vector: unit([1, 0.01, 0]), quality: 8 },
      { id: 'other', vector: unit([0, 1, 0]), quality: 5 },
    ];
    expect(pickDiverse(items, 10)).toEqual(['best', 'other', 'low']);
    expect(pickDiverse(items, 2)).toEqual(['best', 'other']);
  });

  it('mergePairs merges the close pair, skips a forbidden pair, uses each cluster once', () => {
    const clusters = [
      { id: 'a', centroid: unit([1, 0, 0]) },
      { id: 'b', centroid: unit([1, 0.05, 0]) },
      { id: 'c', centroid: unit([1, 0, 0.05]) },
      { id: 'd', centroid: unit([0, 1, 0]) },
      { id: 'e', centroid: unit([0, 1, 0.02]) },
    ];
    const pairs = mergePairs(clusters, 0.9, new Set(['d|e']));
    expect(pairs).toHaveLength(1);
    expect(['a', 'b', 'c']).toEqual(expect.arrayContaining(pairs[0]!));
    expect(mergePairs(clusters, 0.9, new Set())).toHaveLength(2);
  });
});

describe('fitting samples into the edge message size', () => {
  const vec = 'A'.repeat(684); // the base64 size of a 128-d fingerprint
  it('takes samples round-robin across employees until the byte budget is spent', () => {
    const per: [string, string[]][] = [
      ['a', [vec, vec, vec]],
      ['b', [vec]],
      ['c', [vec, vec]],
    ];
    expect(fitSamples(per, 1e9)).toHaveLength(6);
    const four = fitSamples(per, 4 * 760);
    expect(four.map((s) => s.employeeId)).toEqual(['a', 'b', 'c', 'a']);
  });
  it('20000 SFace samples would not fit in 8 MiB; the fitted set stays under the budget', () => {
    const per: [string, string[]][] = Array.from({ length: 500 }, (_, i) => [`e${i}`, Array.from({ length: 40 }, () => vec)]);
    const fitted = fitSamples(per, SAMPLE_BYTES_BUDGET);
    expect(JSON.stringify(fitted).length).toBeLessThanOrEqual(SAMPLE_BYTES_BUDGET);
    expect(new Set(fitted.map((s) => s.employeeId)).size).toBe(500); // everyone gets some
  });
});
