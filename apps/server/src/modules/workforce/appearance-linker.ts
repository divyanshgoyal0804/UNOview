/**
 * Attributes faceless crossings to employees recognised by face elsewhere the same day, by clothing colour.
 * The result is never silent: a linked crossing counts for attendance but stays "pending" until a reviewer confirms it.
 */
import { APPEARANCE_DIM } from '@unoview/device-sdk';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../../db/db.js';
import type { AttendanceService } from './attendance-service.js';
import type { OrgInfo } from './org.js';

/** Events further apart than this are never compared. */
export const LINK_WINDOW_MS = 6 * 3600_000;
/** The best employee must beat the runner-up by at least this much. */
export const LINK_MARGIN = 0.03;

/** Decodes an appearance signature; null unless it is APPEARANCE_DIM finite floats of (nearly) unit length. */
export function decodeAppearance(b64: string | null | undefined): Float32Array | null {
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  if (buf.length !== APPEARANCE_DIM * 4) return null;
  const v = new Float32Array(APPEARANCE_DIM);
  let sum = 0;
  for (let i = 0; i < APPEARANCE_DIM; i++) {
    const x = buf.readFloatLE(i * 4);
    if (!Number.isFinite(x)) return null;
    v[i] = x;
    sum += x * x;
  }
  return Math.abs(Math.sqrt(sum) - 1) <= 0.02 ? v : null;
}

/** The input when valid, otherwise null. */
export const validAppearance = (b64: string | undefined): string | null => (decodeAppearance(b64) ? (b64 as string) : null);

export function cosine(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

export interface Anchor {
  employeeId: string;
  at: number;
  vec: Float32Array;
}

/** The employee a faceless signature belongs to, or null when nobody is close enough or two people are. */
export function chooseEmployee(vec: Float32Array, at: number, anchors: Anchor[], threshold: number): { employeeId: string; similarity: number } | null {
  const best = new Map<string, number>();
  for (const a of anchors) {
    if (Math.abs(a.at - at) > LINK_WINDOW_MS) continue;
    const sim = cosine(vec, a.vec);
    if (sim > (best.get(a.employeeId) ?? -Infinity)) best.set(a.employeeId, sim);
  }
  const ranked = [...best.entries()].sort((x, y) => y[1] - x[1]);
  const top = ranked[0];
  if (!top || top[1] < threshold) return null;
  if (ranked[1] && top[1] - ranked[1][1] < LINK_MARGIN) return null;
  return { employeeId: top[0], similarity: top[1] };
}

export interface Linked {
  orgId: string;
  date: string;
  employeeId: string;
}

export class AppearanceLinker {
  constructor(
    private readonly db: Db,
    private readonly attendance: Pick<AttendanceService, 'workDate'>,
    private readonly log: FastifyBaseLogger,
  ) {}

  /** `fresh` are events just stored with a valid signature. Returns the employee days that changed. */
  async link(fresh: { id: string; orgId: string; branchId: string }[], orgs: Map<string, OrgInfo>): Promise<Linked[]> {
    const out: Linked[] = [];
    const byBranch = new Map<string, { orgId: string; branchId: string; ids: string[] }>();
    for (const f of fresh) {
      const g = byBranch.get(f.branchId) ?? { orgId: f.orgId, branchId: f.branchId, ids: [] };
      g.ids.push(f.id);
      byBranch.set(f.branchId, g);
    }
    for (const g of byBranch.values()) {
      const branch = orgs.get(g.orgId)?.branches.get(g.branchId);
      if (!branch || !branch.settings.faceRecognition || !branch.settings.appearanceLinking) continue;
      try {
        out.push(...(await this.linkBranch(g, branch.timezone, branch.settings.appearanceThreshold)));
      } catch (err) {
        this.log.warn({ err: (err as Error).message }, 'appearance linking failed for a branch');
      }
    }
    return out;
  }

  private async linkBranch(g: { orgId: string; branchId: string; ids: string[] }, timezone: string, threshold: number): Promise<Linked[]> {
    const range = (await this.db.query('SELECT min(occurred_at) AS lo, max(occurred_at) AS hi FROM wf_events WHERE id = ANY($1)', [g.ids])).rows[0];
    if (!range?.lo) return [];
    const lo = new Date(new Date(range.lo).getTime() - LINK_WINDOW_MS);
    const hi = new Date(new Date(range.hi).getTime() + LINK_WINDOW_MS);
    const common = `org_id = $1 AND branch_id = $2 AND occurred_at BETWEEN $3 AND $4 AND appearance IS NOT NULL AND review <> 'rejected'`;
    const candidates = (
      await this.db.query(
        `SELECT id, occurred_at, appearance FROM wf_events WHERE ${common} AND direction IN ('in','out') AND boundary = 'premises'
           AND employee_id IS NULL AND visit_id IS NULL AND identity IN ('no_face','unknown') AND NOT suppressed ORDER BY occurred_at LIMIT 5000`,
        [g.orgId, g.branchId, lo, hi],
      )
    ).rows;
    if (!candidates.length) return [];
    const anchors: Anchor[] = [];
    const rows = (
      await this.db.query(
        `SELECT employee_id, occurred_at, appearance FROM wf_events WHERE ${common} AND identity = 'matched' AND employee_id IS NOT NULL LIMIT 20000`,
        [g.orgId, g.branchId, lo, hi],
      )
    ).rows;
    for (const r of rows) {
      const vec = decodeAppearance(r.appearance);
      if (vec) anchors.push({ employeeId: r.employee_id, at: new Date(r.occurred_at).getTime(), vec });
    }
    if (!anchors.length) return [];

    const out: Linked[] = [];
    for (const c of candidates) {
      const vec = decodeAppearance(c.appearance);
      if (!vec) continue;
      const at = new Date(c.occurred_at);
      const pick = chooseEmployee(vec, at.getTime(), anchors, threshold);
      if (!pick) continue;
      const done = await this.db.query(
        `UPDATE wf_events SET employee_id = $2, person_type = 'employee', identity = 'appearance', score = $3, review = 'pending'
         WHERE id = $1 AND employee_id IS NULL AND visit_id IS NULL AND review <> 'rejected'`,
        [c.id, pick.employeeId, Math.round(pick.similarity * 1000) / 1000],
      );
      if (done.rowCount) out.push({ orgId: g.orgId, employeeId: pick.employeeId, date: await this.attendance.workDate(pick.employeeId, at, timezone) });
    }
    return out;
  }
}
