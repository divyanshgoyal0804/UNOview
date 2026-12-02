import { describe, expect, it } from 'vitest';
import type { NormPoint } from '@unoview/device-sdk';
import { crossedLine, pointInPolygon, sideOfLine } from '../src/analytics/geometry.js';

const square: NormPoint[] = [
  [0.2, 0.2],
  [0.8, 0.2],
  [0.8, 0.8],
  [0.2, 0.8],
];

describe('zone containment', () => {
  it('inside / outside a square', () => {
    expect(pointInPolygon([0.5, 0.5], square)).toBe(true);
    expect(pointInPolygon([0.1, 0.5], square)).toBe(false);
    expect(pointInPolygon([0.5, 0.9], square)).toBe(false);
    expect(pointInPolygon([0.79, 0.21], square)).toBe(true);
  });
  it('concave polygon (L shape)', () => {
    const l: NormPoint[] = [[0.1, 0.1], [0.5, 0.1], [0.5, 0.5], [0.9, 0.5], [0.9, 0.9], [0.1, 0.9]];
    expect(pointInPolygon([0.3, 0.3], l)).toBe(true);
    expect(pointInPolygon([0.7, 0.3], l)).toBe(false); // the notch
    expect(pointInPolygon([0.7, 0.7], l)).toBe(true);
  });
});

describe('line crossing direction (pinned meaning)', () => {
  // a_to_b = toward the RIGHT-hand side when looking from A to B on screen (y down), normal n = (-dy, dx).
  // Vertical line, A on top, B at the bottom: looking down the screen, the right-hand side is screen-LEFT (x smaller).
  const aTop: NormPoint = [0.5, 0.2];
  const bBottom: NormPoint = [0.5, 0.8];
  // Horizontal line, A on the left, B on the right: looking right, the right-hand side is screen-DOWN (y larger).
  const aLeft: NormPoint = [0.2, 0.5];
  const bRight: NormPoint = [0.8, 0.5];

  const cross = (a: NormPoint, b: NormPoint, dir: 'any' | 'a_to_b' | 'b_to_a', from: NormPoint, to: NormPoint) =>
    crossedLine(a, b, dir, from, sideOfLine(a, b, from), to, sideOfLine(a, b, to));

  it('the right-hand side of A->B (A top, B bottom) is screen-left', () => {
    expect(sideOfLine(aTop, bBottom, [0.3, 0.5])).toBeGreaterThan(0);
    expect(sideOfLine(aTop, bBottom, [0.7, 0.5])).toBeLessThan(0);
  });
  it('vertical line A top -> B bottom: moving right-to-left on screen is a_to_b', () => {
    expect(cross(aTop, bBottom, 'a_to_b', [0.7, 0.5], [0.3, 0.5])).toBe(true);
    expect(cross(aTop, bBottom, 'b_to_a', [0.7, 0.5], [0.3, 0.5])).toBe(false);
    expect(cross(aTop, bBottom, 'a_to_b', [0.3, 0.5], [0.7, 0.5])).toBe(false);
    expect(cross(aTop, bBottom, 'b_to_a', [0.3, 0.5], [0.7, 0.5])).toBe(true);
    expect(cross(aTop, bBottom, 'any', [0.3, 0.5], [0.7, 0.5])).toBe(true);
    expect(cross(aTop, bBottom, 'any', [0.7, 0.5], [0.3, 0.5])).toBe(true);
  });
  it('horizontal line A left -> B right: moving down the screen is a_to_b', () => {
    expect(cross(aLeft, bRight, 'a_to_b', [0.5, 0.3], [0.5, 0.7])).toBe(true);
    expect(cross(aLeft, bRight, 'b_to_a', [0.5, 0.3], [0.5, 0.7])).toBe(false);
    expect(cross(aLeft, bRight, 'a_to_b', [0.5, 0.7], [0.5, 0.3])).toBe(false);
    expect(cross(aLeft, bRight, 'b_to_a', [0.5, 0.7], [0.5, 0.3])).toBe(true);
  });
  it('swapping A and B flips the meaning', () => {
    expect(cross(bRight, aLeft, 'a_to_b', [0.5, 0.7], [0.5, 0.3])).toBe(true);
    expect(cross(bRight, aLeft, 'a_to_b', [0.5, 0.3], [0.5, 0.7])).toBe(false);
  });
  it('movement that stays on one side or passes beyond the drawn segment does not count', () => {
    expect(cross(aTop, bBottom, 'any', [0.3, 0.5], [0.4, 0.6])).toBe(false);
    expect(cross(aTop, bBottom, 'any', [0.3, 0.9], [0.7, 0.9])).toBe(false); // crosses the extension below B
    expect(cross(aTop, bBottom, 'any', [0.3, 0.1], [0.7, 0.1])).toBe(false); // above A
  });
  it('a point exactly on the line is no side', () => {
    expect(crossedLine(aTop, bBottom, 'any', [0.3, 0.5], 1, [0.5, 0.5], 0)).toBe(false);
  });
});
