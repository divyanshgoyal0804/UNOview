/** Visitor registration, approval and check-in/out. Visitors are identified by pass or by a person, never by face. */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { Db, Queryable } from '../../db/db.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { inBranch, type Access } from './access.js';
import { iso, loadOrg } from './org.js';

export const VISITOR_CATEGORIES = ['guest', 'vendor', 'contractor', 'delivery', 'interview', 'maintenance', 'other'] as const;
const text = (max: number) => z.string().trim().max(max).transform((v) => v || null).nullable().default(null);

export const visitCreateSchema = z.object({
  siteId: z.guid(),
  locationId: z.guid().nullable().default(null),
  fullName: z.string().trim().min(1).max(160),
  phone: text(32),
  company: text(160),
  purpose: text(300),
  category: z.enum(VISITOR_CATEGORIES).default('guest'),
  hostEmployeeId: z.guid().nullable().default(null),
  expectedAt: z.iso.datetime({ offset: true }).nullable().default(null),
  expectedMin: z.number().int().min(5).max(10_080).default(120),
  source: z.enum(['reception', 'pre_registration', 'camera_review']).default('reception'),
});
export type VisitInput = z.infer<typeof visitCreateSchema>;

export const personTypeFor = (category: string): 'visitor' | 'contractor' => (category === 'contractor' || category === 'maintenance' ? 'contractor' : 'visitor');

/** Unambiguous characters only, so a pass code can be typed at reception. */
function passCode(): string {
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  return [...randomBytes(10)].map((b) => alphabet[b % alphabet.length]).join('');
}

const SELECT = `
  SELECT v.*, s.name AS site_name, b.name AS branch_name, h.full_name AS host_name, l.name AS location_name
  FROM wf_visits v
  JOIN wf_branches b ON b.id = v.branch_id
  LEFT JOIN sites s ON s.id = v.site_id
  LEFT JOIN wf_employees h ON h.id = v.host_employee_id
  LEFT JOIN wf_locations l ON l.id = v.location_id`;

export function visitDto(r: any, now: Date) {
  const overdue = r.status === 'checked_in' && r.checked_in_at && now.getTime() - r.checked_in_at.getTime() > r.expected_min * 60_000;
  return {
    id: r.id as string,
    branchId: r.branch_id as string,
    branchName: r.branch_name as string,
    siteId: r.site_id as string | null,
    siteName: r.site_name as string | null,
    locationName: r.location_name as string | null,
    fullName: r.full_name as string,
    phone: r.phone as string | null,
    company: r.company as string | null,
    purpose: r.purpose as string | null,
    category: r.category as string,
    hostEmployeeId: r.host_employee_id as string | null,
    hostName: r.host_name as string | null,
    status: r.status as string,
    source: r.source as string,
    passCode: r.pass_code as string,
    expectedAt: iso(r.expected_at),
    expectedMin: r.expected_min as number,
    checkedInAt: iso(r.checked_in_at),
    checkedOutAt: iso(r.checked_out_at),
    createdAt: iso(r.created_at)!,
    overdue: Boolean(overdue),
  };
}

export class VisitorService {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date,
  ) {}

  async list(orgId: string, branchIds: string[] | null, f: { status?: string | undefined; from?: Date | undefined; to?: Date | undefined; q?: string | undefined; active?: boolean | undefined }) {
    const where = ['v.org_id = $1', '($2::uuid[] IS NULL OR v.branch_id = ANY($2::uuid[]))'];
    const params: unknown[] = [orgId, branchIds];
    if (f.active) where.push("v.status = 'checked_in'");
    if (f.status) where.push(`v.status = $${params.push(f.status)}`);
    if (f.from) where.push(`COALESCE(v.checked_in_at, v.expected_at, v.created_at) >= $${params.push(f.from)}`);
    if (f.to) where.push(`COALESCE(v.checked_in_at, v.expected_at, v.created_at) < $${params.push(f.to)}`);
    if (f.q) {
      const n = params.push(`%${f.q.replace(/[\\%_]/g, '\\$&')}%`);
      where.push(`(v.full_name ILIKE $${n} OR v.company ILIKE $${n} OR v.pass_code ILIKE $${n})`);
    }
    const { rows } = await this.db.query(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY v.created_at DESC LIMIT 500`, params);
    return rows.map((r) => visitDto(r, this.now()));
  }

  private async row(access: Access, id: string, db: Queryable = this.db) {
    const { rows } = await db.query(`${SELECT} WHERE v.id = $1 AND v.org_id = $2`, [id, access.orgId]);
    if (!rows[0] || !inBranch(access, rows[0].branch_id)) throw notFound('visit');
    return rows[0];
  }

  async get(access: Access, id: string) {
    return visitDto(await this.row(access, id), this.now());
  }

  async byCode(access: Access, code: string) {
    const { rows } = await this.db.query('SELECT id FROM wf_visits WHERE pass_code = $1 AND org_id = $2', [code.trim().toUpperCase(), access.orgId]);
    if (!rows[0]) throw notFound('pass');
    return this.get(access, rows[0].id);
  }

  async create(access: Access, input: VisitInput): Promise<string> {
    const site = (await this.db.query('SELECT s.wf_branch_id AS branch_id FROM sites s JOIN wf_branches b ON b.id = s.wf_branch_id WHERE s.id = $1 AND b.org_id = $2', [input.siteId, access.orgId])).rows[0];
    if (!site || !inBranch(access, site.branch_id)) throw badRequest('unknown site');
    if (input.hostEmployeeId && !(await this.db.query('SELECT 1 FROM wf_employees WHERE id = $1 AND org_id = $2', [input.hostEmployeeId, access.orgId])).rows[0]) throw badRequest('unknown host');
    if (input.locationId && !(await this.db.query('SELECT 1 FROM wf_locations WHERE id = $1 AND org_id = $2 AND site_id = $3', [input.locationId, access.orgId, input.siteId])).rows[0]) throw badRequest('unknown location');
    const org = await loadOrg(this.db, access.orgId);
    const approvalRequired = org.branches.get(site.branch_id)!.settings.visitorApprovalRequired;
    const { rows } = await this.db.query(
      `INSERT INTO wf_visits (org_id, branch_id, site_id, location_id, full_name, phone, company, purpose, category, host_employee_id, status, source, pass_code, expected_at, expected_min, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [access.orgId, site.branch_id, input.siteId, input.locationId, input.fullName, input.phone, input.company, input.purpose, input.category, input.hostEmployeeId,
        approvalRequired ? 'pending_approval' : 'approved', input.source, passCode(), input.expectedAt, input.expectedMin, access.user.id],
    );
    return rows[0].id;
  }

  async decide(access: Access, id: string, approve: boolean): Promise<void> {
    await this.row(access, id);
    const { rowCount } = await this.db.query(
      "UPDATE wf_visits SET status = $2, approved_by = $3, approved_at = $4 WHERE id = $1 AND status = 'pending_approval'",
      [id, approve ? 'approved' : 'rejected', access.user.id, this.now()],
    );
    if (!rowCount) throw conflict('this visit is not waiting for approval');
  }

  async cancel(access: Access, id: string): Promise<void> {
    await this.row(access, id);
    const { rowCount } = await this.db.query("UPDATE wf_visits SET status = 'cancelled' WHERE id = $1 AND status IN ('pending_approval', 'approved')", [id]);
    if (!rowCount) throw conflict('only a visit that has not started can be cancelled');
  }

  private async record(v: any, direction: 'in' | 'out', at: Date, source: 'manual' | 'pass', userId: string): Promise<void> {
    await this.db.query(
      `INSERT INTO wf_events (org_id, branch_id, site_id, location_id, direction, occurred_at, source, person_type, visit_id, identity, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'manual',$10)`,
      [v.org_id, v.branch_id, v.site_id, direction === 'in' ? v.location_id : null, direction, at, source, personTypeFor(v.category), v.id, userId],
    );
  }

  async checkIn(access: Access, id: string, source: 'manual' | 'pass'): Promise<void> {
    const v = await this.row(access, id);
    if (!v.site_id) throw conflict('the site of this visit no longer exists');
    const at = this.now();
    const { rowCount } = await this.db.query("UPDATE wf_visits SET status = 'checked_in', checked_in_at = $2 WHERE id = $1 AND status = 'approved'", [id, at]);
    if (!rowCount) throw conflict(v.status === 'pending_approval' ? 'this visit still needs approval' : `this visit is ${v.status.replace('_', ' ')}`);
    await this.record(v, 'in', at, source, access.user.id);
  }

  async checkOut(access: Access, id: string, source: 'manual' | 'pass', reason = 'checked out'): Promise<void> {
    const v = await this.row(access, id);
    const at = this.now();
    const { rowCount } = await this.db.query("UPDATE wf_visits SET status = 'checked_out', checked_out_at = $2, close_reason = $3 WHERE id = $1 AND status = 'checked_in'", [id, at, reason]);
    if (!rowCount) throw conflict('this visitor is not checked in');
    if (v.site_id) await this.record(v, 'out', at, source, access.user.id);
  }
}
