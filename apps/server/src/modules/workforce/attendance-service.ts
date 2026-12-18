/** Authoritative attendance: gathers the evidence for many employees at once and stores one record per day. */
import type { Db } from '../../db/db.js';
import { computeDay, dayWindow, workDateFor, type Adjustment, type DayResult, type ShiftRules } from './attendance-engine.js';
import { DATE_SQL, loadOrg, type BranchInfo } from './org.js';
import { addDays, localDate } from './time.js';

interface EmployeeRow {
  id: string;
  branch_id: string;
  department_id: string | null;
  site_id: string | null;
  status: string;
  attendance_method: 'face' | 'manual';
  working_days: number[] | null;
  expected_min: number | null;
  grace_in_min: number | null;
  joined: string | null;
  left_on: string | null;
  created_at: Date;
  enrolled: boolean;
}

interface Assignment {
  employee_id: string;
  shift_id: string;
  from_date: string;
  to_date: string | null;
  rules: ShiftRules;
}

const toRules = (r: any): ShiftRules => ({
  start: r.start_time,
  end: r.end_time,
  graceInMin: r.grace_in_min,
  graceOutMin: r.grace_out_min,
  breakMin: r.break_min,
  expectedMin: r.expected_min,
  halfDayMin: r.half_day_min,
  workingDays: r.working_days,
});

export interface ComputedDay extends DayResult {
  employeeId: string;
  date: string;
}

export class AttendanceService {
  /** Recomputations of one organisation run one after another so an older result cannot overwrite a newer one. */
  private readonly queue = new Map<string, Promise<unknown>>();

  constructor(
    private readonly db: Db,
    private readonly now: () => Date,
  ) {}

  private async assignments(employeeIds: string[]): Promise<Map<string, Assignment[]>> {
    const { rows } = await this.db.query(
      `SELECT a.employee_id, a.shift_id, ${DATE_SQL('a.from_date')} AS from_date, ${DATE_SQL('a.to_date')} AS to_date,
              s.start_time, s.end_time, s.grace_in_min, s.grace_out_min, s.break_min, s.expected_min, s.half_day_min, s.working_days
       FROM wf_shift_assignments a JOIN wf_shifts s ON s.id = a.shift_id WHERE a.employee_id = ANY($1::uuid[]) ORDER BY a.from_date`,
      [employeeIds],
    );
    const out = new Map<string, Assignment[]>();
    for (const r of rows) {
      const list = out.get(r.employee_id) ?? [];
      list.push({ employee_id: r.employee_id, shift_id: r.shift_id, from_date: r.from_date, to_date: r.to_date, rules: toRules(r) });
      out.set(r.employee_id, list);
    }
    return out;
  }

  /** The shift in force on a date (the latest assignment wins). */
  private static shiftOn(list: Assignment[] | undefined, date: string): Assignment | null {
    return [...(list ?? [])].reverse().find((a) => a.from_date <= date && (a.to_date === null || a.to_date >= date)) ?? null;
  }

  /** The work date an observation at `at` belongs to for this employee. */
  async workDate(employeeId: string, at: Date, timezone: string): Promise<string> {
    const list = (await this.assignments([employeeId])).get(employeeId);
    const today = localDate(at, timezone);
    for (const date of [today, addDays(today, -1), addDays(today, 1)]) {
      const shift = AttendanceService.shiftOn(list, date)?.rules ?? null;
      if (workDateFor(at, timezone, shift) === date) return date;
    }
    return today;
  }

  recompute(orgId: string, dates: string[], employeeIds?: string[]): Promise<ComputedDay[]> {
    const prev = this.queue.get(orgId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => this.run(orgId, dates, employeeIds));
    this.queue.set(orgId, next);
    return next;
  }

  private async run(orgId: string, dates: string[], employeeIds?: string[]): Promise<ComputedDay[]> {
    if (!dates.length || employeeIds?.length === 0) return [];
    const now = this.now();
    const org = await loadOrg(this.db, orgId);
    const { rows: employees } = await this.db.query<EmployeeRow>(
      `SELECT e.id, e.branch_id, e.department_id, e.site_id, e.status, e.attendance_method, e.working_days, e.expected_min, e.grace_in_min,
              ${DATE_SQL('e.joined_on')} AS joined, ${DATE_SQL('e.left_on')} AS left_on, e.created_at,
              (EXISTS (SELECT 1 FROM wf_face_templates t WHERE t.employee_id = e.id AND t.model = $3)
                OR EXISTS (SELECT 1 FROM wf_face_samples s WHERE s.employee_id = e.id AND s.model = $3 AND s.vector_enc IS NOT NULL AND s.status = 'confirmed')) AS enrolled
       FROM wf_employees e WHERE e.org_id = $1 AND ($2::uuid[] IS NULL OR e.id = ANY($2::uuid[]))`,
      [orgId, employeeIds ?? null, org.settings.faceModel],
    );
    if (!employees.length) return [];
    const ids = employees.map((e) => e.id);
    const sorted = [...dates].sort();
    const first = sorted[0]!;
    const last = sorted[sorted.length - 1]!;
    const rangeFrom = new Date(Date.parse(`${first}T00:00:00Z`) - 2 * 86_400_000);
    const rangeTo = new Date(Date.parse(`${last}T00:00:00Z`) + 3 * 86_400_000);

    const [assignments, events, holidays, leaves, adjustments, gaps, unidentified, covered] = await Promise.all([
      this.assignments(ids),
      this.db.query(
        `SELECT id, employee_id, occurred_at, direction, review FROM wf_events
         WHERE org_id = $1 AND employee_id = ANY($2::uuid[]) AND occurred_at >= $3 AND occurred_at < $4
           AND boundary = 'premises' AND NOT suppressed AND review <> 'rejected'
           AND (direction <> 'seen' OR ((identity = 'matched' OR review = 'confirmed') AND camera_id IN (SELECT camera_id FROM wf_camera_configs WHERE org_id = $1 AND mode = 'inner')))
         ORDER BY occurred_at`,
        [orgId, ids, rangeFrom, rangeTo],
      ),
      this.db.query(`SELECT branch_id, ${DATE_SQL('date')} AS date FROM wf_holidays WHERE org_id = $1 AND date BETWEEN $2 AND $3`, [orgId, first, last]),
      this.db.query(
        `SELECT employee_id, ${DATE_SQL('from_date')} AS f, ${DATE_SQL('to_date')} AS t FROM wf_leaves
         WHERE org_id = $1 AND status = 'approved' AND from_date <= $3 AND to_date >= $2`,
        [orgId, first, last],
      ),
      this.db.query(
        `SELECT employee_id, ${DATE_SQL('work_date')} AS date, first_in, last_out, status FROM wf_adjustments
         WHERE org_id = $1 AND state = 'approved' AND work_date BETWEEN $2 AND $3 ORDER BY decided_at`,
        [orgId, first, last],
      ),
      this.db.query(
        `SELECT g.site_id, s.wf_branch_id AS branch_id, g.from_at, g.to_at FROM wf_coverage_gaps g JOIN sites s ON s.id = g.site_id
         JOIN wf_branches b ON b.id = s.wf_branch_id WHERE b.org_id = $1 AND g.from_at < $3 AND (g.to_at IS NULL OR g.to_at > $2)`,
        [orgId, rangeFrom, rangeTo],
      ),
      this.db.query(
        `SELECT branch_id, occurred_at FROM wf_events WHERE org_id = $1 AND occurred_at >= $2 AND occurred_at < $3 AND boundary = 'premises'
           AND direction = 'in' AND NOT suppressed AND visit_id IS NULL AND review <> 'rejected' AND (employee_id IS NULL OR review = 'pending') ORDER BY occurred_at`,
        [orgId, rangeFrom, rangeTo],
      ),
      this.db.query(
        `SELECT DISTINCT s.wf_branch_id AS branch_id FROM wf_camera_configs c JOIN cameras cam ON cam.id = c.camera_id
         JOIN devices d ON d.id = cam.device_id JOIN sites s ON s.id = d.site_id
         WHERE c.org_id = $1 AND c.enabled AND cam.enabled AND c.boundary = 'premises' AND c.mode NOT IN ('monitoring', 'inner')`,
        [orgId],
      ),
    ]);

    const eventsBy = new Map<string, { id: string; at: Date; direction: 'in' | 'out' | 'seen'; verified: boolean }[]>();
    for (const r of events.rows) {
      const list = eventsBy.get(r.employee_id) ?? [];
      list.push({ id: r.id, at: r.occurred_at, direction: r.direction, verified: r.review !== 'pending' });
      eventsBy.set(r.employee_id, list);
    }
    const coveredBranches = new Set(covered.rows.map((r) => r.branch_id as string));
    const adjustmentBy = new Map<string, Adjustment>();
    for (const r of adjustments.rows) adjustmentBy.set(`${r.employee_id}|${r.date}`, { firstIn: r.first_in, lastOut: r.last_out, status: r.status });

    const results: (ComputedDay & { branchId: string; departmentId: string | null; shiftId: string | null })[] = [];
    for (const e of employees) {
      const branch: BranchInfo | undefined = org.branches.get(e.branch_id);
      if (!branch) continue;
      const startDate = e.joined ?? localDate(e.created_at, branch.timezone);
      for (const date of sorted) {
        if (date > localDate(now, branch.timezone)) continue;
        const assignment = AttendanceService.shiftOn(assignments.get(e.id), date);
        let shift = assignment?.rules ?? null;
        if (shift) {
          shift = {
            ...shift,
            ...(e.grace_in_min !== null && { graceInMin: e.grace_in_min }),
            ...(e.expected_min !== null && { expectedMin: e.expected_min }),
            ...(e.working_days && { workingDays: e.working_days }),
          };
        }
        const window = dayWindow(date, branch.timezone, shift);
        const mine = (eventsBy.get(e.id) ?? []).filter((x) => x.at >= window.from && x.at < window.to);
        const adjustment = adjustmentBy.get(`${e.id}|${date}`) ?? null;
        // No record is invented for people who were not employed on that date.
        const employed = e.status === 'active' && date >= startDate && (!e.left_on || date <= e.left_on);
        if (!employed && !mine.length && !adjustment) continue;

        const face = e.attendance_method === 'face';
        const inWindow = (at: Date) => at >= window.from && at < window.to;
        const result = computeDay({
          date,
          timezone: branch.timezone,
          shift,
          events: mine,
          holiday: holidays.rows.some((h) => h.date === date && (h.branch_id === null || h.branch_id === e.branch_id)),
          leave: leaves.rows.some((l) => l.employee_id === e.id && l.f <= date && l.t >= date),
          adjustment,
          now,
          method: e.attendance_method,
          enrolled: e.enrolled,
          evidence: {
            // Camera problems only undermine people whose attendance depends on cameras.
            coverageGap: face && (!coveredBranches.has(e.branch_id) || gaps.rows.some((g) => g.branch_id === e.branch_id && g.from_at < window.to && (g.to_at ?? now) > window.from)),
            unidentifiedEntries: face && unidentified.rows.some((u) => u.branch_id === e.branch_id && inWindow(u.occurred_at)),
          },
          requireCleanEvidence: branch.settings.requireCleanEvidence,
          maxPresenceHours: branch.settings.maxPresenceHours,
          defaults: { workingDays: e.working_days ?? undefined, expectedMin: e.expected_min ?? undefined },
        });
        results.push({ ...result, employeeId: e.id, date, branchId: e.branch_id, departmentId: e.department_id, shiftId: assignment?.shift_id ?? null });
      }
    }
    await this.store(orgId, results);
    return results;
  }

  private async store(orgId: string, results: (ComputedDay & { branchId: string; departmentId: string | null; shiftId: string | null })[]): Promise<void> {
    for (let i = 0; i < results.length; i += 500) {
      const rows = results.slice(i, i + 500).map((r) => ({
        employee_id: r.employeeId,
        work_date: r.date,
        branch_id: r.branchId,
        department_id: r.departmentId,
        shift_id: r.shiftId,
        status: r.status,
        scheduled: r.scheduled,
        closed: r.closed,
        inside: r.inside,
        late: r.late,
        early: r.early,
        first_in: r.firstIn,
        last_out: r.lastOut,
        premises_sec: r.premisesSec,
        outside_sec: r.outsideSec,
        work_sec: r.workSec,
        expected_sec: r.expectedSec,
        late_sec: r.lateSec,
        early_sec: r.earlySec,
        overtime_sec: r.overtimeSec,
        sessions: r.sessions,
        flags: r.flags,
        verification: r.verification,
      }));
      await this.db.query(
        `INSERT INTO wf_attendance_days (employee_id, work_date, org_id, branch_id, department_id, shift_id, status, scheduled, closed, inside, late, early,
           first_in, last_out, premises_sec, outside_sec, work_sec, expected_sec, late_sec, early_sec, overtime_sec, sessions, flags, verification, computed_at)
         SELECT employee_id, work_date, $1, branch_id, department_id, shift_id, status, scheduled, closed, inside, late, early,
           first_in, last_out, premises_sec, outside_sec, work_sec, expected_sec, late_sec, early_sec, overtime_sec, sessions,
           ARRAY(SELECT jsonb_array_elements_text(flags)), verification, now()
         FROM jsonb_to_recordset($2::jsonb) AS r(employee_id uuid, work_date date, branch_id uuid, department_id uuid, shift_id uuid, status text, scheduled boolean,
           closed boolean, inside boolean, late boolean, early boolean, first_in timestamptz, last_out timestamptz, premises_sec int, outside_sec int, work_sec int,
           expected_sec int, late_sec int, early_sec int, overtime_sec int, sessions jsonb, flags jsonb, verification text)
         ON CONFLICT (employee_id, work_date) DO UPDATE SET branch_id = EXCLUDED.branch_id, department_id = EXCLUDED.department_id, shift_id = EXCLUDED.shift_id,
           status = EXCLUDED.status, scheduled = EXCLUDED.scheduled, closed = EXCLUDED.closed, inside = EXCLUDED.inside, late = EXCLUDED.late, early = EXCLUDED.early,
           first_in = EXCLUDED.first_in, last_out = EXCLUDED.last_out, premises_sec = EXCLUDED.premises_sec, outside_sec = EXCLUDED.outside_sec, work_sec = EXCLUDED.work_sec,
           expected_sec = EXCLUDED.expected_sec, late_sec = EXCLUDED.late_sec, early_sec = EXCLUDED.early_sec, overtime_sec = EXCLUDED.overtime_sec,
           sessions = EXCLUDED.sessions, flags = EXCLUDED.flags, verification = EXCLUDED.verification, computed_at = now()`,
        [orgId, JSON.stringify(rows)],
      );
    }
  }

  /**
   * Make sure the records for a date exist and are recent. Past days are only filled in where missing or not yet
   * final, so history is not rewritten when shifts change later.
   */
  async ensure(orgId: string, date: string, maxAgeMs = 60_000): Promise<void> {
    const { rows } = await this.db.query(
      `SELECT count(*)::int AS n, min(computed_at) AS oldest, bool_and(closed) AS closed,
              (SELECT count(*)::int FROM wf_employees e WHERE e.org_id = $1 AND e.status = 'active'
                 AND COALESCE(e.joined_on, e.created_at::date) <= $2::date) AS expected
       FROM wf_attendance_days WHERE org_id = $1 AND work_date = $2`,
      [orgId, date],
    );
    const r = rows[0];
    const complete = r.n >= r.expected && r.n > 0;
    if (complete && (r.closed || this.now().getTime() - new Date(r.oldest).getTime() < maxAgeMs)) return;
    await this.recompute(orgId, [date]);
  }
}
