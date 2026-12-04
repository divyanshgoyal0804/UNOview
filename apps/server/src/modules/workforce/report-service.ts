/** Dashboard figures, attendance tables and the daily summary, all from stored records. */
import type { Db } from '../../db/db.js';
import type { AttendanceService } from './attendance-service.js';
import { DATE_SQL, iso, loadOrg } from './org.js';
import { OccupancyService } from './occupancy-service.js';
import type { Cell } from './tabular.js';
import { addDays, dateRange, localDate, localHm, zonedToUtc } from './time.js';

export interface AttendanceFilters {
  from: string;
  to: string;
  branchIds: string[] | null;
  departmentId?: string | undefined;
  status?: string | undefined;
  q?: string | undefined;
  employeeId?: string | undefined;
  limit: number;
  offset: number;
}

const RECORDED = "('present', 'late', 'half_day', 'incomplete')";

export class ReportService {
  constructor(
    private readonly db: Db,
    private readonly attendance: AttendanceService,
    private readonly occupancy: OccupancyService,
    private readonly now: () => Date,
  ) {}

  async attendanceRows(orgId: string, f: AttendanceFilters) {
    const where = ['a.org_id = $1', 'a.work_date BETWEEN $2 AND $3', '($4::uuid[] IS NULL OR a.branch_id = ANY($4::uuid[]))'];
    const params: unknown[] = [orgId, f.from, f.to, f.branchIds];
    if (f.departmentId) where.push(`a.department_id = $${params.push(f.departmentId)}`);
    if (f.status === 'late') where.push('a.late');
    else if (f.status) where.push(`a.status = $${params.push(f.status)}`);
    if (f.employeeId) where.push(`a.employee_id = $${params.push(f.employeeId)}`);
    if (f.q) {
      const n = params.push(`%${f.q.replace(/[\\%_]/g, '\\$&')}%`);
      where.push(`(e.full_name ILIKE $${n} OR e.employee_code ILIKE $${n})`);
    }
    const from = `FROM wf_attendance_days a JOIN wf_employees e ON e.id = a.employee_id JOIN wf_branches b ON b.id = a.branch_id
      LEFT JOIN wf_departments d ON d.id = a.department_id LEFT JOIN wf_shifts s ON s.id = a.shift_id WHERE ${where.join(' AND ')}`;
    const total = (await this.db.query(`SELECT count(*)::int AS n ${from}`, params)).rows[0].n as number;
    params.push(f.limit, f.offset);
    const { rows } = await this.db.query(
      `SELECT a.*, ${DATE_SQL('a.work_date')} AS date, e.employee_code, e.full_name, e.attendance_method, b.name AS branch_name, d.name AS department_name, s.name AS shift_name
       ${from} ORDER BY a.work_date DESC, e.full_name, e.id LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return {
      total,
      rows: rows.map((r) => ({
        employeeId: r.employee_id as string,
        employeeCode: r.employee_code as string,
        fullName: r.full_name as string,
        date: r.date as string,
        branchId: r.branch_id as string,
        branchName: r.branch_name as string,
        departmentName: r.department_name as string | null,
        shiftName: r.shift_name as string | null,
        method: r.attendance_method as string,
        status: r.status as string,
        late: r.late as boolean,
        early: r.early as boolean,
        inside: r.inside as boolean,
        closed: r.closed as boolean,
        firstIn: iso(r.first_in),
        lastOut: iso(r.last_out),
        premisesSec: r.premises_sec as number,
        outsideSec: r.outside_sec as number | null,
        workSec: r.work_sec as number,
        expectedSec: r.expected_sec as number,
        lateSec: r.late_sec as number,
        earlySec: r.early_sec as number,
        overtimeSec: r.overtime_sec as number,
        sessions: r.sessions as { in: string; out: string | null }[],
        flags: r.flags as string[],
        verification: r.verification as string,
      })),
    };
  }

  async attendanceExport(orgId: string, f: Omit<AttendanceFilters, 'limit' | 'offset'>): Promise<Cell[][]> {
    const org = await loadOrg(this.db, orgId);
    const { rows } = await this.attendanceRows(orgId, { ...f, limit: 100_000, offset: 0 });
    const hm = (sec: number) => `${Math.floor(sec / 3600)}:${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}`;
    const time = (v: string | null, branchId: string) => (v ? localHm(new Date(v), org.branches.get(branchId)?.timezone ?? org.timezone) : '');
    return [
      ['Date', 'Employee ID', 'Employee name', 'Department', 'Branch', 'First check-in', 'Last check-out', 'Premises time', 'Net working', 'Late (min)', 'Early departure (min)', 'Overtime', 'Status', 'Verification', 'Notes'],
      ...rows.map((r) => [
        r.date, r.employeeCode, r.fullName, r.departmentName, r.branchName, time(r.firstIn, r.branchId), time(r.lastOut, r.branchId), hm(r.premisesSec), hm(r.workSec),
        Math.round(r.lateSec / 60), Math.round(r.earlySec / 60), hm(r.overtimeSec), r.status, r.verification, r.flags.join(' '),
      ]),
    ];
  }

  private async counts(orgId: string, date: string, branchIds: string[] | null) {
    const { rows } = await this.db.query(
      `SELECT count(*) FILTER (WHERE scheduled)::int AS scheduled,
              count(*) FILTER (WHERE status IN ${RECORDED})::int AS present,
              count(*) FILTER (WHERE status = 'absent')::int AS absent,
              count(*) FILTER (WHERE late)::int AS late,
              count(*) FILTER (WHERE early)::int AS early,
              count(*) FILTER (WHERE status = 'expected')::int AS expected,
              count(*) FILTER (WHERE status = 'on_leave')::int AS on_leave,
              count(*) FILTER (WHERE status = 'pending_verification' OR verification = 'pending')::int AS pending,
              count(*) FILTER (WHERE inside)::int AS inside,
              count(*) FILTER (WHERE last_out IS NOT NULL AND NOT inside)::int AS departed,
              count(*) FILTER (WHERE status = 'incomplete')::int AS incomplete
       FROM wf_attendance_days WHERE org_id = $1 AND work_date = $2 AND ($3::uuid[] IS NULL OR branch_id = ANY($3::uuid[]))`,
      [orgId, date, branchIds],
    );
    return rows[0] as Record<'scheduled' | 'present' | 'absent' | 'late' | 'early' | 'expected' | 'on_leave' | 'pending' | 'inside' | 'departed' | 'incomplete', number>;
  }

  private async dayBounds(orgId: string, date: string, branchIds: string[] | null) {
    const org = await loadOrg(this.db, orgId);
    const tz = (branchIds?.length === 1 && org.branches.get(branchIds[0]!)?.timezone) || org.timezone;
    return { org, tz, from: zonedToUtc(date, '00:00', tz), to: zonedToUtc(addDays(date, 1), '00:00', tz) };
  }

  async overview(orgId: string, date: string, branchIds: string[] | null) {
    await this.attendance.ensure(orgId, date);
    const { org, from, to } = await this.dayBounds(orgId, date, branchIds);
    const [counts, employees, visits, pendingEvents, sites] = await Promise.all([
      this.counts(orgId, date, branchIds),
      this.db.query("SELECT count(*)::int AS n FROM wf_employees WHERE org_id = $1 AND status = 'active' AND ($2::uuid[] IS NULL OR branch_id = ANY($2::uuid[]))", [orgId, branchIds]),
      this.db.query(
        `SELECT count(*) FILTER (WHERE created_at >= $3 AND created_at < $4)::int AS registered,
                count(*) FILTER (WHERE checked_in_at >= $3 AND checked_in_at < $4)::int AS arrived,
                count(*) FILTER (WHERE status = 'checked_in')::int AS inside,
                count(*) FILTER (WHERE status = 'pending_approval')::int AS pending_approval,
                count(*) FILTER (WHERE status = 'checked_in' AND checked_in_at + make_interval(mins => expected_min) < $5)::int AS overdue
         FROM wf_visits WHERE org_id = $1 AND ($2::uuid[] IS NULL OR branch_id = ANY($2::uuid[]))`,
        [orgId, branchIds, from, to, this.now()],
      ),
      this.db.query("SELECT count(*)::int AS n FROM wf_events WHERE org_id = $1 AND review = 'pending' AND ($2::uuid[] IS NULL OR branch_id = ANY($2::uuid[]))", [orgId, branchIds]),
      this.occupancy.compute(orgId, branchIds, { date, sampleMinutes: 30, org }),
    ]);
    return {
      date,
      totalEmployees: employees.rows[0].n as number,
      attendance: counts,
      visitors: visits.rows[0] as { registered: number; arrived: number; inside: number; pending_approval: number; overdue: number },
      pendingReviews: pendingEvents.rows[0].n as number,
      occupancy: OccupancyService.totals(sites),
    };
  }

  async analytics(orgId: string, from: string, to: string, branchIds: string[] | null) {
    await this.attendance.ensure(orgId, to);
    const { org, tz } = await this.dayBounds(orgId, to, branchIds);
    const start = zonedToUtc(from, '00:00', tz);
    const end = zonedToUtc(addDays(to, 1), '00:00', tz);
    const params = [orgId, from, to, branchIds];
    const group = (select: string, join: string, by: string) =>
      this.db.query(
        `SELECT ${select} AS name, count(*) FILTER (WHERE a.scheduled)::int AS scheduled, count(*) FILTER (WHERE a.status IN ${RECORDED})::int AS present,
                count(*) FILTER (WHERE a.status = 'absent')::int AS absent, count(*) FILTER (WHERE a.late)::int AS late,
                count(*) FILTER (WHERE a.status = 'pending_verification')::int AS pending
         FROM wf_attendance_days a ${join} WHERE a.org_id = $1 AND a.work_date BETWEEN $2 AND $3 AND ($4::uuid[] IS NULL OR a.branch_id = ANY($4::uuid[]))
         GROUP BY ${by} ORDER BY 1`,
        params,
      );
    const hourly = (col: 'first_in' | 'last_out') =>
      this.db.query(
        `SELECT EXTRACT(HOUR FROM a.${col} AT TIME ZONE COALESCE(b.timezone, o.timezone))::int AS hour, count(*)::int AS n
         FROM wf_attendance_days a JOIN wf_branches b ON b.id = a.branch_id JOIN wf_organisations o ON o.id = a.org_id
         WHERE a.org_id = $1 AND a.work_date BETWEEN $2 AND $3 AND ($4::uuid[] IS NULL OR a.branch_id = ANY($4::uuid[])) AND a.${col} IS NOT NULL
         GROUP BY 1 ORDER BY 1`,
        params,
      );
    const [daily, departments, branches, arrivals, exits, visitors, snapshots] = await Promise.all([
      group(DATE_SQL('a.work_date'), '', 'a.work_date'),
      group("COALESCE(d.name, 'No department')", 'LEFT JOIN wf_departments d ON d.id = a.department_id', 'd.name'),
      group('b.name', 'JOIN wf_branches b ON b.id = a.branch_id', 'b.name'),
      hourly('first_in'),
      hourly('last_out'),
      this.db.query(
        `SELECT to_char(checked_in_at AT TIME ZONE $5, 'YYYY-MM-DD') AS date, count(*)::int AS n FROM wf_visits
         WHERE org_id = $1 AND checked_in_at >= $2 AND checked_in_at < $3 AND ($4::uuid[] IS NULL OR branch_id = ANY($4::uuid[])) GROUP BY 1`,
        [orgId, start, end, branchIds, tz],
      ),
      this.occupancy.compute(orgId, branchIds, { date: to, sampleMinutes: 30, org }),
    ]);
    const merged = new Map<string, number>();
    for (const s of snapshots) for (const p of s.series) merged.set(p.at, (merged.get(p.at) ?? 0) + p.total);
    const pct = (r: { present: number; scheduled: number }) => (r.scheduled ? Math.min(100, Math.round((r.present / r.scheduled) * 100)) : null);
    const hours = (rows: { hour: number; n: number }[]) => Array.from({ length: 24 }, (_, h) => ({ hour: h, count: rows.find((r) => r.hour === h)?.n ?? 0 }));
    const byDate = new Map(daily.rows.map((r) => [r.name as string, r]));
    return {
      from,
      to,
      daily: dateRange(from, to).map((date) => {
        const r = byDate.get(date) ?? { scheduled: 0, present: 0, absent: 0, late: 0, pending: 0 };
        return { date, scheduled: r.scheduled, present: r.present, absent: r.absent, late: r.late, pending: r.pending, percentage: pct(r) };
      }),
      departments: departments.rows.map((r) => ({ ...r, percentage: pct(r) })),
      branches: branches.rows.map((r) => ({ ...r, percentage: pct(r) })),
      arrivalsByHour: hours(arrivals.rows),
      exitsByHour: hours(exits.rows),
      visitorsByDay: dateRange(from, to).map((date) => ({ date, count: visitors.rows.find((r) => r.date === date)?.n ?? 0 })),
      occupancy: [...merged].sort().map(([at, total]) => ({ at, total })),
    };
  }

  /** Build (without storing) the daily summary for the organisation or one branch. */
  async summary(orgId: string, branchId: string | null, date: string) {
    const branchIds = branchId ? [branchId] : null;
    // Fresh figures for the days still in progress; older days are only filled in, never rewritten.
    const recent = date >= addDays(localDate(this.now(), (await loadOrg(this.db, orgId)).timezone), -1);
    await (recent ? this.attendance.recompute(orgId, [date]) : this.attendance.ensure(orgId, date));
    const { org, from, to, tz } = await this.dayBounds(orgId, date, branchIds);
    const overview = await this.overview(orgId, date, branchIds);
    const analytics = await this.analytics(orgId, date, date, branchIds);
    const [sites, cameras, edges, verify, contractors] = await Promise.all([
      this.occupancy.compute(orgId, branchIds, { date, sampleMinutes: 15, org }),
      this.occupancy.cameraHealth(orgId),
      this.db.query(
        `SELECT s.name, h.reported_at, h.dropped FROM sites s JOIN wf_branches b ON b.id = s.wf_branch_id LEFT JOIN wf_edge_health h ON h.site_id = s.id
         WHERE b.org_id = $1 AND s.mode = 'edge' AND ($2::uuid[] IS NULL OR b.id = ANY($2::uuid[]))`,
        [orgId, branchIds],
      ),
      this.attendanceRows(orgId, { from: date, to: date, branchIds, limit: 100_000, offset: 0 }),
      this.db.query(
        `SELECT count(*)::int AS n FROM wf_visits WHERE org_id = $1 AND status = 'checked_in' AND category IN ('contractor', 'maintenance') AND ($2::uuid[] IS NULL OR branch_id = ANY($2::uuid[]))`,
        [orgId, branchIds],
      ),
    ]);
    const siteIds = new Set(sites.map((s) => s.siteId));
    const gaps = await this.db.query(
      `SELECT count(DISTINCT g.camera_id)::int AS cameras FROM wf_coverage_gaps g WHERE g.site_id = ANY($1::uuid[]) AND g.from_at < $3 AND (g.to_at IS NULL OR g.to_at > $2)`,
      [[...siteIds], from, to],
    );
    const totals = OccupancyService.totals(sites);
    const needsVerification = verify.rows.filter((r) => r.status === 'pending_verification' || r.verification === 'pending');
    const connectivity = [
      ...cameras.filter((c) => siteIds.has(c.siteId) && !c.online).map((c) => `Camera "${c.name}" is not delivering frames`),
      ...edges.rows.filter((e) => !e.reported_at || this.now().getTime() - e.reported_at.getTime() > 120_000).map((e) => `Edge agent at "${e.name}" has not reported recently`),
      ...edges.rows.filter((e) => e.dropped > 0).map((e) => `Edge agent at "${e.name}" has dropped ${e.dropped} observations`),
      ...(gaps.rows[0].cameras ? [`${gaps.rows[0].cameras} camera(s) had gaps in coverage during the day`] : []),
    ];
    const a = overview.attendance;
    const data = {
      date,
      timezone: tz,
      scope: branchId ? org.branches.get(branchId)!.name : org.name,
      generatedAt: this.now().toISOString(),
      scheduled: a.scheduled,
      present: a.present,
      absent: a.absent,
      noRecord: a.absent + a.expected,
      late: a.late,
      earlyDepartures: a.early,
      onLeave: a.on_leave,
      incomplete: a.incomplete,
      employeesInside: a.inside,
      employeesLeft: a.departed,
      visitorsRegistered: overview.visitors.registered,
      visitorsArrived: overview.visitors.arrived,
      visitorsInside: overview.visitors.inside,
      contractorsInside: contractors.rows[0].n as number,
      entries: totals.entries,
      exits: totals.exits,
      peakOccupancy: totals.peak,
      departments: analytics.departments,
      branches: analytics.branches,
      connectivity,
      pendingVerification: needsVerification.slice(0, 200).map((r) => ({ employeeCode: r.employeeCode, fullName: r.fullName, status: r.status, flags: r.flags })),
      pendingVerificationCount: needsVerification.length,
    };
    const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
    const lines = [
      `${data.scope} daily summary, ${date}:`,
      '',
      `${n(data.present, 'employee', 'employees')} recorded attendance (${data.scheduled} scheduled).`,
      `${n(data.absent, 'employee has', 'employees have')} no recorded attendance.`,
      `${n(data.late, 'employee', 'employees')} arrived after their scheduled shift.`,
      `${n(data.earlyDepartures, 'employee', 'employees')} left early.`,
      `${n(data.employeesInside, 'employee is', 'employees are')} still inside; ${data.employeesLeft} have left.`,
      `${n(data.visitorsRegistered, 'visitor was', 'visitors were')} registered.`,
      `${n(data.visitorsInside, 'visitor remains', 'visitors remain')} inside the premises (${data.contractorsInside} contractors or maintenance).`,
      `${data.entries} entries and ${data.exits} exits. Peak occupancy was ${n(data.peakOccupancy, 'person', 'people')}.`,
      `${n(data.pendingVerificationCount, 'attendance record requires', 'attendance records require')} verification.`,
      ...(connectivity.length ? ['', 'Data quality:', ...connectivity.map((c) => `- ${c}`)] : []),
    ];
    return { data, summary: lines.join('\n') };
  }

  /** Generate and store; regenerating replaces the stored report for that day. */
  async generate(orgId: string, branchId: string | null, date: string) {
    const { data, summary } = await this.summary(orgId, branchId, date);
    const { rows } = await this.db.query(
      `INSERT INTO wf_reports (org_id, branch_id, report_date, data, summary, generated_at) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (org_id, COALESCE(branch_id, '00000000-0000-0000-0000-000000000000'::uuid), report_date)
       DO UPDATE SET data = EXCLUDED.data, summary = EXCLUDED.summary, generated_at = EXCLUDED.generated_at RETURNING id`,
      [orgId, branchId, date, JSON.stringify(data), summary, this.now()],
    );
    return { id: rows[0].id as string, data, summary };
  }

  async history(orgId: string, branchIds: string[] | null) {
    const { rows } = await this.db.query(
      `SELECT r.id, r.branch_id, b.name AS branch_name, ${DATE_SQL('r.report_date')} AS date, r.summary, r.generated_at
       FROM wf_reports r LEFT JOIN wf_branches b ON b.id = r.branch_id
       WHERE r.org_id = $1 AND ($2::uuid[] IS NULL OR r.branch_id = ANY($2::uuid[])) ORDER BY r.report_date DESC, b.name NULLS FIRST LIMIT 200`,
      [orgId, branchIds],
    );
    return rows.map((r) => ({ id: r.id, branchId: r.branch_id, branchName: r.branch_name, date: r.date, summary: r.summary, generatedAt: r.generated_at.toISOString() }));
  }

  static reportRows(data: Record<string, unknown>): Cell[][] {
    const rows: Cell[][] = [['Metric', 'Value']];
    for (const [k, v] of Object.entries(data)) if (typeof v !== 'object') rows.push([k, v as Cell]);
    for (const [title, list] of [['Department', data.departments], ['Branch', data.branches]] as const) {
      rows.push([], [title, 'Scheduled', 'Present', 'Absent', 'Late', 'Pending']);
      for (const d of (list as any[]) ?? []) rows.push([d.name, d.scheduled, d.present, d.absent, d.late, d.pending]);
    }
    rows.push([], ['Needs verification', 'Name', 'Status', 'Reasons']);
    for (const p of (data.pendingVerification as any[]) ?? []) rows.push([p.employeeCode, p.fullName, p.status, p.flags.join(' ')]);
    rows.push([], ['Data quality']);
    for (const c of (data.connectivity as string[]) ?? []) rows.push([c]);
    return rows;
  }
}
