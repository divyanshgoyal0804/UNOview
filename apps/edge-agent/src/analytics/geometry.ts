import type { NormPoint } from '@unoview/device-sdk';

/** Ray casting point-in-polygon (normalized coordinates, closed polygon, boundary counts as inside on a best-effort basis). */
export function pointInPolygon(p: NormPoint, poly: readonly NormPoint[]): boolean {
  const [px, py] = p;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/**
 * Side of the directed line A->B a point is on: `dot(p - a, n)` with n = (-dy, dx), the right-hand normal
 * when looking from A to B on screen (y axis down). Positive = right-hand side.
 */
export function sideOfLine(a: NormPoint, b: NormPoint, p: NormPoint): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  return dx * (p[1] - a[1]) - dy * (p[0] - a[0]);
}

export type LineDirection = 'any' | 'a_to_b' | 'b_to_a';

/**
 * Did the movement `prev -> now` cross the finite segment A-B in an accepted direction?
 * `prevSide` / `nowSide` are `sideOfLine` values (non-zero). `a_to_b` = moving from the left-hand side to the
 * right-hand side of A->B as seen on screen, i.e. side goes negative -> positive.
 */
export function crossedLine(a: NormPoint, b: NormPoint, direction: LineDirection, prev: NormPoint, prevSide: number, now: NormPoint, nowSide: number): boolean {
  if (prevSide === 0 || nowSide === 0 || prevSide > 0 === nowSide > 0) return false;
  const toRight = prevSide < 0 && nowSide > 0;
  if (direction === 'a_to_b' && !toRight) return false;
  if (direction === 'b_to_a' && toRight) return false;
  // Where the movement meets the infinite line, and is that within the drawn segment?
  const u = prevSide / (prevSide - nowSide);
  const x = prev[0] + u * (now[0] - prev[0]);
  const y = prev[1] + u * (now[1] - prev[1]);
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return false;
  const t = ((x - a[0]) * dx + (y - a[1]) * dy) / len2;
  return t >= 0 && t <= 1;
}
