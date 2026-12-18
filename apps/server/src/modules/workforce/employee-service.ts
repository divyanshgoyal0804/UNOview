/** Employee records, shift assignment and bulk import. Employees are deactivated or archived, never deleted. */
import { z } from 'zod';
import type { Db, Queryable } from '../../db/db.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { inBranch, type Access } from './access.js';
import { DATE_SQL } from './org.js';

export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD').refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)), 'not a date');
const optionalText = (max: number) => z.string().trim().max(max).transform((v) => v || null).nullable();

export const employeeFields = {
  employeeCode: z.string().trim().min(1).max(64),
  fullName: z.string().trim().min(1).max(160),
  branchId: z.guid(),
  siteId: z.guid().nullable(),
  locationId: z.guid().nullable(),
  departmentId: z.guid().nullable(),
  designation: optionalText(120),
  email: z.email().max(254).nullable(),
  phone: optionalText(32),
  managerId: z.guid().nullable(),
  username: optionalText(64),
  joinedOn: isoDate.nullable(),
  shiftId: z.guid().nullable(),
  workingDays: z.array(z.number().int().min(0).max(6)).min(1).max(7).nullable(),
  expectedMin: z.number().int().min(1).max(1440).nullable(),
  graceInMin: z.number().int().min(0).max(240).nullable(),
};

export const employeeCreateSchema = z.object({
  employeeCode: employeeFields.employeeCode,
  fullName: employeeFields.fullName,
  branchId: employeeFields.branchId,
  siteId: employeeFields.siteId.default(null),
  locationId: employeeFields.locationId.default(null),
  departmentId: employeeFields.departmentId.default(null),
  designation: employeeFields.designation.default(null),
  email: employeeFields.email.default(null),
  phone: employeeFields.phone.default(null),
  managerId: employeeFields.managerId.default(null),
  username: employeeFields.username.default(null),
  joinedOn: employeeFields.joinedOn.default(null),
  shiftId: employeeFields.shiftId.default(null),
  workingDays: employeeFields.workingDays.default(null),
  expectedMin: employeeFields.expectedMin.default(null),
  graceInMin: employeeFields.graceInMin.default(null),
});
export const employeePatchSchema = z.object(employeeFields).partial();
export type EmployeeInput = z.infer<typeof employeeCreateSchema>;
type EmployeePatch = z.infer<typeof employeePatchSchema>;

const COLUMNS: Record<string, string> = {
  employeeCode: 'employee_code',
  fullName: 'full_name',
  branchId: 'branch_id',
  siteId: 'site_id',
  locationId: 'location_id',
  departmentId: 'department_id',
  designation: 'designation',
  email: 'email',
  phone: 'phone',
  managerId: 'manager_id',
  joinedOn: 'joined_on',
  workingDays: 'working_days',
  expectedMin: 'expected_min',
  graceInMin: 'grace_in_min',
};

const SELECT = `
  SELECT e.id, e.employee_code, e.full_name, e.branch_id, b.name AS branch_name, e.site_id, e.location_id, e.department_id, d.name AS department_name,
         e.designation, e.email, e.phone, e.manager_id, m.full_name AS manager_name, u.username, e.status, e.attendance_method,
         e.working_days, e.expected_min, e.grace_in_min, ${DATE_SQL('e.joined_on')} AS joined_on, ${DATE_SQL('e.left_on')} AS left_on,
         e.photo IS NOT NULL AS has_photo,
         (EXISTS (SELECT 1 FROM wf_face_templates t WHERE t.employee_id = e.id AND t.model = COALESCE(org.settings->>'faceModel','sface-2021dec'))
          OR EXISTS (SELECT 1 FROM wf_face_samples fs WHERE fs.employee_id = e.id AND fs.org_id = e.org_id AND fs.status = 'confirmed'
            AND fs.vector_enc IS NOT NULL AND fs.model = COALESCE(org.settings->>'faceModel','sface-2021dec'))) AS enrolled,
         CASE WHEN EXISTS (SELECT 1 FROM wf_consents c WHERE c.employee_id = e.id AND c.withdrawn_at IS NULL) THEN 'granted'
              WHEN EXISTS (SELECT 1 FROM wf_consents c WHERE c.employee_id = e.id) THEN 'withdrawn' ELSE 'none' END AS consent,
         sa.shift_id, sa.shift_name
  FROM wf_employees e
  JOIN wf_organisations org ON org.id = e.org_id
  JOIN wf_branches b ON b.id = e.branch_id
  LEFT JOIN wf_departments d ON d.id = e.department_id
  LEFT JOIN wf_employees m ON m.id = e.manager_id
  LEFT JOIN users u ON u.id = e.user_id
  LEFT JOIN LATERAL (
    SELECT a.shift_id, s.name AS shift_name FROM wf_shift_assignments a JOIN wf_shifts s ON s.id = a.shift_id
    WHERE a.employee_id = e.id AND a.from_date <= CURRENT_DATE + 1 AND (a.to_date IS NULL OR a.to_date >= CURRENT_DATE) ORDER BY a.from_date DESC LIMIT 1
  ) sa ON true`;

const toDto = (r: any) => ({
  id: r.id as string,
  employeeCode: r.employee_code as string,
  fullName: r.full_name as string,
  branchId: r.branch_id as string,
  branchName: r.branch_name as string,
  siteId: r.site_id as string | null,
  locationId: r.location_id as string | null,
  departmentId: r.department_id as string | null,
  departmentName: r.department_name as string | null,
  designation: r.designation as string | null,
  email: r.email as string | null,
  phone: r.phone as string | null,
  managerId: r.manager_id as string | null,
  managerName: r.manager_name as string | null,
  username: r.username as string | null,
  status: r.status as 'active' | 'inactive' | 'archived',
  attendanceMethod: r.attendance_method as 'face' | 'manual',
  workingDays: r.working_days as number[] | null,
  expectedMin: r.expected_min as number | null,
  graceInMin: r.grace_in_min as number | null,
  joinedOn: r.joined_on as string | null,
  leftOn: r.left_on as string | null,
  hasPhoto: r.has_photo as boolean,
  enrolled: r.enrolled as boolean,
  consent: r.consent as 'none' | 'granted' | 'withdrawn',
  shiftId: r.shift_id as string | null,
  shiftName: r.shift_name as string | null,
});
export type EmployeeDto = ReturnType<typeof toDto>;

export interface EmployeeFilters {
  q?: string | undefined;
  branchIds: string[] | null;
  departmentId?: string | undefined;
  status?: string | undefined;
  limit: number;
  offset: number;
}

export class EmployeeService {
  constructor(
    private readonly db: Db,
    private readonly today: () => string,
  ) {}

  async list(orgId: string, f: EmployeeFilters): Promise<{ employees: EmployeeDto[]; total: number }> {
    const where = ['e.org_id = $1', '($2::uuid[] IS NULL OR e.branch_id = ANY($2::uuid[]))'];
    const params: unknown[] = [orgId, f.branchIds];
    if (f.departmentId) where.push(`e.department_id = $${params.push(f.departmentId)}`);
    if (f.status) where.push(`e.status = $${params.push(f.status)}`);
    else where.push("e.status <> 'archived'");
    if (f.q) {
      const n = params.push(`%${f.q.replace(/[\\%_]/g, '\\$&')}%`);
      where.push(`(e.full_name ILIKE $${n} OR e.employee_code ILIKE $${n})`);
    }
    const total = (await this.db.query(`SELECT count(*)::int AS n FROM wf_employees e WHERE ${where.join(' AND ')}`, params)).rows[0].n;
    params.push(f.limit, f.offset);
    const { rows } = await this.db.query(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY e.full_name, e.id LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    return { employees: rows.map(toDto), total };
  }

  /** 404 for other organisations and for branches the member cannot see. */
  async get(access: Access, id: string): Promise<EmployeeDto> {
    const { rows } = await this.db.query(`${SELECT} WHERE e.id = $1 AND e.org_id = $2`, [id, access.orgId]);
    if (!rows[0] || (!inBranch(access, rows[0].branch_id) && access.employeeId !== id)) throw notFound('employee');
    return toDto(rows[0]);
  }

  /** Every referenced record must belong to the same organisation. */
  private async checkRefs(db: Queryable, orgId: string, branchId: string, p: EmployeePatch, selfId?: string): Promise<string | null | undefined> {
    const exists = async (sql: string, params: unknown[], what: string) => {
      if (!(await db.query(sql, params)).rows[0]) throw badRequest(`${what} does not belong to this organisation or branch`);
    };
    await exists('SELECT 1 FROM wf_branches WHERE id = $1 AND org_id = $2', [branchId, orgId], 'branch');
    if (p.siteId) await exists('SELECT 1 FROM sites WHERE id = $1 AND wf_branch_id = $2', [p.siteId, branchId], 'site');
    if (p.locationId) await exists('SELECT 1 FROM wf_locations l JOIN sites s ON s.id = l.site_id WHERE l.id = $1 AND l.org_id = $2 AND s.wf_branch_id = $3', [p.locationId, orgId, branchId], 'location');
    if (p.departmentId) await exists('SELECT 1 FROM wf_departments WHERE id = $1 AND org_id = $2', [p.departmentId, orgId], 'department');
    if (p.shiftId) await exists('SELECT 1 FROM wf_shifts WHERE id = $1 AND org_id = $2 AND NOT archived', [p.shiftId, orgId], 'shift');
    if (p.managerId) {
      if (p.managerId === selfId) throw badRequest('an employee cannot be their own manager');
      await exists('SELECT 1 FROM wf_employees WHERE id = $1 AND org_id = $2', [p.managerId, orgId], 'manager');
    }
    if (p.username === undefined) return undefined;
    if (p.username === null) return null;
    const user = (await db.query('SELECT id FROM users WHERE lower(username) = lower($1)', [p.username])).rows[0];
    if (!user) throw badRequest('no sign-in with that username (the platform administrator creates users)');
    return user.id;
  }

  async assignShift(db: Queryable, employeeId: string, shiftId: string | null, from: string): Promise<void> {
    // Earlier assignments keep describing the past.
    await db.query('DELETE FROM wf_shift_assignments WHERE employee_id = $1 AND from_date >= $2', [employeeId, from]);
    await db.query("UPDATE wf_shift_assignments SET to_date = $2::date - 1 WHERE employee_id = $1 AND (to_date IS NULL OR to_date >= $2::date)", [employeeId, from]);
    if (shiftId) await db.query('INSERT INTO wf_shift_assignments (employee_id, shift_id, from_date) VALUES ($1, $2, $3)', [employeeId, shiftId, from]);
  }

  private duplicate(err: unknown): never {
    const e = err as { code?: string; constraint?: string };
    if (e.code === '23505') throw conflict(e.constraint === 'wf_employees_user' ? 'that sign-in is already linked to another employee' : 'an employee with this ID already exists');
    throw err;
  }

  async create(orgId: string, input: EmployeeInput, db: Queryable = this.db): Promise<string> {
    const userId = await this.checkRefs(db, orgId, input.branchId, input);
    const cols = ['org_id', 'user_id'];
    const values: unknown[] = [orgId, userId ?? null];
    for (const [key, col] of Object.entries(COLUMNS)) {
      cols.push(col);
      values.push((input as unknown as Record<string, unknown>)[key]);
    }
    try {
      const { rows } = await db.query(`INSERT INTO wf_employees (${cols.join(', ')}) VALUES (${values.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, values);
      if (input.shiftId) await this.assignShift(db, rows[0].id, input.shiftId, input.joinedOn ?? this.today());
      return rows[0].id;
    } catch (err) {
      this.duplicate(err);
    }
  }

  async update(access: Access, id: string, patch: EmployeePatch): Promise<void> {
    const current = await this.get(access, id);
    const branchId = patch.branchId ?? current.branchId;
    if (!inBranch(access, branchId)) throw badRequest('you do not have access to that branch');
    const moved = branchId !== current.branchId;
    const effective: EmployeePatch = moved ? { siteId: null, locationId: null, ...patch } : patch;
    const userId = await this.checkRefs(this.db, access.orgId, branchId, effective, id);
    const sets = ['updated_at = now()'];
    const values: unknown[] = [id, access.orgId];
    for (const [key, col] of Object.entries(COLUMNS)) {
      const v = (effective as Record<string, unknown>)[key];
      if (v !== undefined) sets.push(`${col} = $${values.push(v)}`);
    }
    if (userId !== undefined) sets.push(`user_id = $${values.push(userId)}`);
    try {
      await this.db.query(`UPDATE wf_employees SET ${sets.join(', ')} WHERE id = $1 AND org_id = $2`, values);
    } catch (err) {
      this.duplicate(err);
    }
    if (effective.shiftId !== undefined && effective.shiftId !== current.shiftId) await this.assignShift(this.db, id, effective.shiftId, this.today());
  }

  /** Deactivating or archiving removes the face template and camera samples; attendance history stays. */
  async setStatus(access: Access, id: string, status: 'active' | 'inactive' | 'archived', userId: string): Promise<void> {
    await this.get(access, id);
    await this.db.query(
      `UPDATE wf_employees SET status = $2, left_on = CASE WHEN $2 = 'active' THEN NULL ELSE COALESCE(left_on, $3::date) END, updated_at = now() WHERE id = $1`,
      [id, status, this.today()],
    );
    if (status !== 'active') {
      await this.db.query('DELETE FROM wf_face_templates WHERE employee_id = $1', [id]);
      await this.db.query('DELETE FROM wf_face_samples WHERE employee_id = $1', [id]);
      await this.db.query("UPDATE wf_employees SET attendance_method = 'manual' WHERE id = $1", [id]);
      if (status === 'archived') await this.db.query('UPDATE wf_consents SET withdrawn_at = now(), withdrawn_by = $2 WHERE employee_id = $1 AND withdrawn_at IS NULL', [id, userId]);
    }
  }

  /**
   * Import rows (first row = headers). All-or-nothing: any error rolls the whole file back so a partial import
   * never has to be untangled. Never enrolls anyone.
   */
  async import(access: Access, rows: string[][], dryRun: boolean): Promise<{ created: number; errors: { row: number; message: string }[] }> {
    const [header, ...data] = rows;
    if (!header) throw badRequest('the file is empty');
    if (data.length > 5000) throw badRequest('import at most 5000 employees at a time');
    const key = (h: string) => h.trim().toLowerCase().replace(/[^a-z]/g, '');
    const aliases: Record<string, string> = {
      employeeid: 'employeeCode', employeecode: 'employeeCode', id: 'employeeCode', fullname: 'fullName', name: 'fullName', branch: 'branch', department: 'department',
      designation: 'designation', email: 'email', phone: 'phone', joiningdate: 'joinedOn', joinedon: 'joinedOn', shift: 'shift', managerid: 'manager', manager: 'manager', username: 'username',
    };
    const fields = header.map((h) => aliases[key(h)]);
    for (const required of ['employeeCode', 'fullName', 'branch']) {
      if (!fields.includes(required)) throw badRequest(`missing column: ${required === 'employeeCode' ? 'Employee ID' : required === 'fullName' ? 'Full name' : 'Branch'}`);
    }
    const client = await this.db.connect();
    const errors: { row: number; message: string }[] = [];
    let created = 0;
    try {
      await client.query('BEGIN');
      const names = async (sql: string) => new Map<string, string>((await client.query(sql, [access.orgId])).rows.map((r) => [(r.name as string).toLowerCase(), r.id as string]));
      const branches = await names('SELECT id, name FROM wf_branches WHERE org_id = $1');
      const departments = await names('SELECT id, name FROM wf_departments WHERE org_id = $1');
      const shifts = await names('SELECT id, name FROM wf_shifts WHERE org_id = $1 AND NOT archived');
      const managers: { id: string; code: string; row: number }[] = [];

      for (let i = 0; i < data.length; i++) {
        const row = i + 2;
        const rec: Record<string, string> = {};
        data[i]!.forEach((v, c) => fields[c] && (rec[fields[c]!] = v.trim()));
        await client.query('SAVEPOINT row');
        try {
          const branchId = branches.get((rec.branch ?? '').toLowerCase());
          if (!branchId || !inBranch(access, branchId)) throw badRequest(`unknown branch "${rec.branch ?? ''}"`);
          let departmentId: string | null = null;
          if (rec.department) {
            departmentId = departments.get(rec.department.toLowerCase()) ?? null;
            if (!departmentId) {
              departmentId = (await client.query('INSERT INTO wf_departments (org_id, name) VALUES ($1, $2) RETURNING id', [access.orgId, rec.department.slice(0, 120)])).rows[0].id as string;
              departments.set(rec.department.toLowerCase(), departmentId);
            }
          }
          let shiftId: string | null = null;
          if (rec.shift) {
            shiftId = shifts.get(rec.shift.toLowerCase()) ?? null;
            if (!shiftId) throw badRequest(`unknown shift "${rec.shift}"`);
          }
          // Excel stores a typed date as a day number counted from 1899-12-30.
          if (/^\d{5}$/.test(rec.joinedOn ?? '')) rec.joinedOn = new Date(Date.UTC(1899, 11, 30) + Number(rec.joinedOn) * 86_400_000).toISOString().slice(0, 10);
          const parsed = employeeCreateSchema.safeParse({
            employeeCode: rec.employeeCode, fullName: rec.fullName, branchId, departmentId, shiftId,
            designation: rec.designation || null, email: rec.email || null, phone: rec.phone || null, joinedOn: rec.joinedOn || null, username: rec.username || null,
          });
          if (!parsed.success) throw badRequest(parsed.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; '));
          const id = await this.create(access.orgId, parsed.data, client);
          if (rec.manager) managers.push({ id, code: rec.manager, row });
          created++;
          await client.query('RELEASE SAVEPOINT row');
        } catch (err) {
          await client.query('ROLLBACK TO SAVEPOINT row');
          if (errors.length < 50) errors.push({ row, message: (err as Error).message });
        }
      }
      for (const m of managers) {
        const { rowCount } = await client.query(
          `UPDATE wf_employees e SET manager_id = x.id FROM wf_employees x WHERE e.id = $1 AND x.org_id = $2 AND lower(x.employee_code) = lower($3) AND x.id <> e.id`,
          [m.id, access.orgId, m.code],
        );
        if (!rowCount && errors.length < 50) errors.push({ row: m.row, message: `unknown manager "${m.code}"` });
      }
      if (dryRun || errors.length) await client.query('ROLLBACK');
      else await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    return { created: errors.length && !dryRun ? 0 : created, errors };
  }
}
