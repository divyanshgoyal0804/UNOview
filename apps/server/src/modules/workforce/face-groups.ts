/** Fingerprint maths for grouping faces and choosing which samples an edge matches against. */

/** Face crops kept per crossing of someone the edge identified. */
export const MATCHED_SHOTS = 2;
/** Camera samples per employee sent to an edge. */
export const MAX_SAMPLES_PER_EMPLOYEE = 40;
/** A labelled group (a known non-employee) keeps this many of its most recent pictures. */
export const MAX_LABELLED_SAMPLES = 100;
/** Camera samples per site config, all employees together (the edge accepts at most 20000). */
export const MAX_SAMPLES_TOTAL = 20000;
/** Bytes of samples in one edge config. The edge socket refuses messages over 8 MiB, which would disconnect the site. */
export const SAMPLE_BYTES_BUDGET = 6 * 1024 * 1024;
/** Bytes of a whole edge config message we aim to stay under. */
export const CONFIG_BYTES_LIMIT = 7 * 1024 * 1024;
/** Two samples at least this similar are the same picture for matching purposes. */
export const DUPLICATE_SIMILARITY = 0.92;
/** Groups closer than the accept threshold plus this are merged by the nightly pass. */
export const MERGE_EXTRA = 0.05;

/** Fingerprint length per embedding model; fingerprints of other models are not accepted. */
export const MODEL_DIMENSIONS: Record<string, number> = { 'sface-2021dec': 128, 'auraface-v1': 512 };

/** A fingerprint from an edge we can store and send on: right size for its model, finite, unit length. */
export function validFingerprint(v: Float32Array, model: string): boolean {
  if (v.length !== MODEL_DIMENSIONS[model]) return false;
  let n = 0;
  for (const x of v) {
    if (!Number.isFinite(x)) return false;
    n += x * x;
  }
  return Math.abs(Math.sqrt(n) - 1) <= 0.01;
}

/** A matched sample at or above this score is confirmed without review. */
export function autoConfirmScore(acceptThreshold: number): number {
  return Math.max(acceptThreshold + 0.15, 0.6);
}

/** Base64 little-endian Float32. */
export function decode(b64: string): Float32Array {
  const buf = Buffer.from(b64, 'base64');
  if (buf.length < 16 || buf.length % 4 || buf.toString('base64') !== b64) throw new Error('invalid fingerprint');
  const out = new Float32Array(buf.length / 4);
  for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4);
  return out;
}

export function encode(v: Float32Array): string {
  const buf = Buffer.alloc(v.length * 4);
  v.forEach((x, i) => buf.writeFloatLE(x, i * 4));
  return buf.toString('base64');
}

export function normalise(v: Float32Array): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map((x) => x / n);
}

export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return -1;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

/** Normalised mean; `weights` default to 1 each. */
export function mean(vs: Float32Array[], weights?: number[]): Float32Array {
  const out = new Float32Array(vs[0]?.length ?? 0);
  vs.forEach((v, j) => v.forEach((x, i) => (out[i]! += x * (weights?.[j] ?? 1))));
  return normalise(out);
}

export function nearest(v: Float32Array, clusters: readonly { id: string; centroid: Float32Array }[]): { id: string; score: number } | null {
  let best: { id: string; score: number } | null = null;
  for (const c of clusters) {
    const s = cosine(v, c.centroid);
    if (!best || s > best.score) best = { id: c.id, score: s };
  }
  return best;
}

/** Best quality first, skipping anything nearly identical to a sample already picked. */
export function pickDiverse(items: readonly { id: string; vector: Float32Array; quality: number }[], cap: number, dup = DUPLICATE_SIMILARITY): string[] {
  const picked: { id: string; vector: Float32Array }[] = [];
  for (const it of [...items].sort((a, b) => b.quality - a.quality)) {
    if (picked.length >= cap) break;
    if (picked.some((p) => cosine(p.vector, it.vector) >= dup)) continue;
    picked.push(it);
  }
  return picked.map((p) => p.id);
}

export const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** Greedy, most similar first: pairs of groups to merge, never a forbidden pair, each group at most once. */
export function mergePairs(clusters: readonly { id: string; centroid: Float32Array }[], threshold: number, forbidden: ReadonlySet<string>): [string, string][] {
  const candidates: { a: string; b: string; s: number }[] = [];
  for (let i = 0; i < clusters.length; i++) {
    for (let j = i + 1; j < clusters.length; j++) {
      const s = cosine(clusters[i]!.centroid, clusters[j]!.centroid);
      if (s >= threshold && !forbidden.has(pairKey(clusters[i]!.id, clusters[j]!.id))) candidates.push({ a: clusters[i]!.id, b: clusters[j]!.id, s });
    }
  }
  candidates.sort((x, y) => y.s - x.s);
  const used = new Set<string>();
  const out: [string, string][] = [];
  for (const c of candidates) {
    if (used.has(c.a) || used.has(c.b)) continue;
    used.add(c.a);
    used.add(c.b);
    out.push([c.a, c.b]);
  }
  return out;
}

export function fingerprint(value: unknown, model: string): Float32Array | null {
  if (typeof value !== 'string' || value.length > 4096) return null;
  try {
    const v = decode(value);
    return validFingerprint(v, model) ? v : null;
  } catch { return null; }
}

/**
 * Samples (each employee's list already in priority order) taken round-robin, so that when the budget runs out
 * everyone still has their best samples rather than some employees having all of theirs and others none.
 */
export function fitSamples(perEmployee: readonly [string, readonly string[]][], maxBytes: number, maxCount = MAX_SAMPLES_TOTAL): { employeeId: string; vector: string }[] {
  const out: { employeeId: string; vector: string }[] = [];
  let bytes = 2;
  for (let round = 0; ; round++) {
    let any = false;
    for (const [employeeId, vectors] of perEmployee) {
      const v = vectors[round];
      if (v === undefined) continue;
      any = true;
      const b = Buffer.byteLength(JSON.stringify({ employeeId, vector: v })) + (out.length ? 1 : 0);
      if (bytes + b > maxBytes || out.length >= maxCount) return out;
      bytes += b;
      out.push({ employeeId, vector: v });
    }
    if (!any) return out;
  }
}
