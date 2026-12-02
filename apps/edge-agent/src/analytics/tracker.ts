import type { Detection, ObjectType } from './types.js';

export interface Track {
  id: number;
  objectType: ObjectType;
  label: string;
  box: { x1: number; y1: number; x2: number; y2: number };
  score: number;
  /** Box bottom-centre (pixels): where the object stands. */
  point: [number, number];
  firstSeenAt: number;
  lastSeenAt: number;
  hits: number;
  /** Matched by the latest update (false = alive but not detected in it). */
  seen: boolean;
  /** Analysed time (ms) the track went unmatched; expiry compares against this. */
  missedMs: number;
}

export function iou(a: { x1: number; y1: number; x2: number; y2: number }, b: { x1: number; y1: number; x2: number; y2: number }): number {
  const w = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1);
  const h = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
  if (w <= 0 || h <= 0) return 0;
  const inter = w * h;
  const union = (a.x2 - a.x1) * (a.y2 - a.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - inter;
  return union > 0 ? inter / union : 0;
}

export interface TrackerOptions {
  /** Minimum IoU for a detection to continue a track. */
  minIou?: number;
  /** A track unmatched for this long (analysed time) is dropped. */
  maxAgeMs?: number;
}

/**
 * Greedy IoU tracker. Detections only continue a track of the same object type (Human/Vehicle).
 * Expiry counts *analysed* time: the motion gate skips frames of a quiet scene, and that silence must not
 * end the track of someone standing still.
 */
export class IouTracker {
  private tracks: Track[] = [];
  private nextId = 1;
  private lastUpdateAt: number | null = null;
  private readonly minIou: number;
  private readonly maxAgeMs: number;

  constructor(opts: TrackerOptions = {}) {
    this.minIou = opts.minIou ?? 0.3;
    this.maxAgeMs = opts.maxAgeMs ?? 2000;
  }

  /** Live tracks (matched or recently lost). */
  get active(): readonly Track[] {
    return this.tracks;
  }

  update(detections: readonly Detection[], at: number): Track[] {
    const elapsed = this.lastUpdateAt === null ? 0 : Math.max(0, at - this.lastUpdateAt);
    this.lastUpdateAt = at;

    const pairs: { t: number; d: number; v: number }[] = [];
    this.tracks.forEach((track, t) =>
      detections.forEach((det, d) => {
        if (det.objectType !== track.objectType) return;
        const v = iou(track.box, det);
        if (v >= this.minIou) pairs.push({ t, d, v });
      }),
    );
    pairs.sort((x, y) => y.v - x.v);
    const usedT = new Set<number>();
    const usedD = new Set<number>();
    for (const p of pairs) {
      if (usedT.has(p.t) || usedD.has(p.d)) continue;
      usedT.add(p.t);
      usedD.add(p.d);
      const track = this.tracks[p.t]!;
      const det = detections[p.d]!;
      track.box = { x1: det.x1, y1: det.y1, x2: det.x2, y2: det.y2 };
      track.score = det.score;
      track.label = det.label;
      track.point = [(det.x1 + det.x2) / 2, det.y2];
      track.lastSeenAt = at;
      track.hits++;
      track.seen = true;
      track.missedMs = 0;
    }
    for (let t = 0; t < this.tracks.length; t++) {
      if (usedT.has(t)) continue;
      const track = this.tracks[t]!;
      track.seen = false;
      track.missedMs += elapsed;
    }
    this.tracks = this.tracks.filter((t) => t.missedMs <= this.maxAgeMs);
    detections.forEach((det, d) => {
      if (usedD.has(d)) return;
      this.tracks.push({
        id: this.nextId++,
        objectType: det.objectType,
        label: det.label,
        box: { x1: det.x1, y1: det.y1, x2: det.x2, y2: det.y2 },
        score: det.score,
        point: [(det.x1 + det.x2) / 2, det.y2],
        firstSeenAt: at,
        lastSeenAt: at,
        hits: 1,
        seen: true,
        missedMs: 0,
      });
    });
    return this.tracks.filter((t) => t.seen);
  }

  reset(): void {
    this.tracks = [];
    this.lastUpdateAt = null;
  }
}
