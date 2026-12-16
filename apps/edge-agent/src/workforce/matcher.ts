import type { FaceMatchingConfig, FaceTemplate, IdentityStatus } from '@unoview/device-sdk';

export class TemplateIndex {
  private readonly entries: { employeeId: string; vector: Float32Array }[];

  constructor(templates: readonly FaceTemplate[]) {
    this.entries = templates.map((t) => {
      const buf = Buffer.from(t.vector, 'base64');
      const vector = new Float32Array(Math.floor(buf.length / 4));
      for (let i = 0; i < vector.length; i++) vector[i] = buf.readFloatLE(i * 4);
      return { employeeId: t.employeeId, vector };
    });
  }

  get size(): number {
    return this.entries.length;
  }

  /**
   * Best employee and the runner-up cosine similarity (all vectors are unit length). An employee may have many
   * samples: each employee counts with their closest sample, so the runner-up is always somebody else.
   */
  search(v: Float32Array): { employeeId: string; score: number; second: number } | null {
    const perEmployee = new Map<string, number>();
    for (const e of this.entries) {
      if (e.vector.length !== v.length) continue;
      let s = 0;
      for (let i = 0; i < v.length; i++) s += v[i]! * e.vector[i]!;
      const prev = perEmployee.get(e.employeeId);
      if (prev === undefined || s > prev) perEmployee.set(e.employeeId, s);
    }
    let best: { employeeId: string; score: number } | null = null;
    let second = -1;
    for (const [employeeId, s] of perEmployee) {
      if (!best || s > best.score) {
        if (best) second = best.score;
        best = { employeeId, score: s };
      } else if (s > second) second = s;
    }
    return best && { ...best, second };
  }
}

export interface Identity {
  identity: IdentityStatus;
  employeeId?: string;
  score?: number;
}

/**
 * Combines the faces of one track. A match is accepted only when enough frames agree, each clears the accept
 * threshold and beats the runner-up by the margin, and nobody else was ever accepted for the same track.
 */
export class IdentityVoter {
  attempts = 0;
  private readonly strong = new Map<string, number>();
  private candidate: { employeeId: string; score: number } | null = null;
  private seen = 0;

  constructor(
    private readonly index: TemplateIndex,
    private readonly cfg: Pick<FaceMatchingConfig, 'acceptThreshold' | 'reviewThreshold' | 'margin' | 'minVotes'>,
  ) {}

  add(vector: Float32Array): void {
    this.seen++;
    const hit = this.index.search(vector);
    if (!hit || hit.score < this.cfg.reviewThreshold) return;
    if (!this.candidate || hit.score > this.candidate.score) this.candidate = { employeeId: hit.employeeId, score: hit.score };
    if (hit.score >= this.cfg.acceptThreshold && hit.score - hit.second >= this.cfg.margin) {
      this.strong.set(hit.employeeId, (this.strong.get(hit.employeeId) ?? 0) + 1);
    }
  }

  result(): Identity {
    if (!this.seen) return { identity: 'no_face' };
    if (!this.candidate) return { identity: 'unknown' };
    const score = Math.round(this.candidate.score * 1000) / 1000;
    const agreed = this.strong.size === 1 && (this.strong.get(this.candidate.employeeId) ?? 0) >= this.cfg.minVotes;
    return { identity: agreed ? 'matched' : 'uncertain', employeeId: this.candidate.employeeId, score };
  }
}
