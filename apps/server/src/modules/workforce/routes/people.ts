/** Employees, consent and enrollment, attendance, corrections and self-service. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../../context.js';
import { parse } from '../../../http.js';
import { badRequest, conflict, forbidden, notFound } from '../../../lib/errors.js';
import { branchScope, inBranch, type Access } from '../access.js';
import { employeeCreateSchema, employeePatchSchema, isoDate } from '../employee-service.js';
import { DATE_SQL, iso, loadOrg } from '../org.js';
import { parseCsv, parseXlsx, toCsv, toXlsx, type Cell } from '../tabular.js';
import { addDays } from '../time.js';
import { auth, base, filterQuery, guard, idParam, limited, log, today } from './common.js';

const jpegBase64 = z.string().min(100).max(700_000).refine((s) => s.startsWith('/9j/') && /^[A-Za-z0-9+/]+=*$/.test(s), 'must be a base64 JPEG');
const upload = { bodyLimit: 4 * 1024 * 1024 };
const instant = z.iso.datetime({ offset: true }).transform((s) => new Date(s));

const correctionSchema = z
  .object({
    date: isoDate,
    firstIn: instant.nullable().default(null),
    lastOut: instant.nullable().default(null),
    status: z.enum(['present', 'absent', 'half_day', 'on_leave']).nullable().default(null),
    reason: z.string().trim().min(3).max(500),
  })
  .refine((c) => c.firstIn || c.lastOut || c.status, { message: 'say what should change' })
  .refine((c) => !c.firstIn || !c.lastOut || c.lastOut > c.firstIn, { message: 'check-out is before check-in', path: ['lastOut'] });

export const fileResponse = (rows: Cell[][], format: 'csv' | 'xlsx', name: string) => ({
  type: format === 'csv' ? 'text/csv; charset=utf-8' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  disposition: `attachment; filename="${name}.${format}"`,
  body: format === 'csv' ? toCsv(rows) : toXlsx(rows),
});

export async function workforcePeopleRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const { db } = ctx;
  const wf = ctx.workforce;

  // ---------------- employees ----------------

  app.get(`${base}/employees`, auth, async (req) => {
    const access = await guard(ctx, req, 'employees.read');
    const q = parse(filterQuery, req.query);
    return wf.employees.list(access.orgId, { q: q.q, branchIds: branchScope(access, q.branchId), departmentId: q.departmentId, status: q.status, limit: q.limit, offset: q.offset });
  });

  app.post(`${base}/employees`, auth, async (req, reply) => {
    const access = await guard(ctx, req, 'employees.manage');
    const body = parse(employeeCreateSchema, req.body);
    if (!inBranch(access, body.branchId)) throw forbidden('you do not have access to that branch');
    const id = await wf.employees.create(access.orgId, body);
    await log(ctx, req, access, 'employee_create', id);
    return reply.code(201).send({ id });
  });

  app.post(`${base}/employees/import`, { ...limited(10), ...upload }, async (req) => {
    const access = await guard(ctx, req, 'employees.manage');
    const body = parse(z.object({ format: z.enum(['csv', 'xlsx']), contentBase64: z.string().min(1).max(3_000_000), dryRun: z.boolean().default(false) }), req.body);
    const buf = Buffer.from(body.contentBase64, 'base64');
    let rows: string[][];
    try {
      rows = body.format === 'csv' ? parseCsv(buf.toString('utf8')) : parseXlsx(buf);
    } catch (err) {
      throw badRequest((err as Error).message);
    }
    const result = await wf.employees.import(access, rows, body.dryRun);
    if (!body.dryRun) await log(ctx, req, access, 'employee_import', undefined, { created: result.created, errors: result.errors.length });
    return result;
  });

  app.get(`${base}/employees/:id`, auth, async (req) => {
    const access = await guard(ctx, req);
    const id = idParam(req);
    if (id !== access.employeeId && !access.can('employees.read')) throw forbidden();
    const employee = await wf.employees.get(access, id);
    const biometric = access.can('biometrics.manage') || id === access.employeeId ? await wf.biometrics.status(access.orgId, id) : null;
    return { employee, biometric, faceEnabled: await wf.biometrics.enabledFor(access.orgId, employee.branchId) };
  });

  app.patch(`${base}/employees/:id`, auth, async (req) => {
    const access = await guard(ctx, req, 'employees.manage');
    const id = idParam(req);
    const body = parse(employeePatchSchema, req.body);
    await wf.employees.update(access, id, body);
    await log(ctx, req, access, 'employee_update', id, { fields: Object.keys(body) });
    await wf.config.scheduleOrg(access.orgId);
    return { ok: true };
  });

  app.post(`${base}/employees/:id/status`, auth, async (req) => {
    const access = await guard(ctx, req, 'employees.manage');
    const id = idParam(req);
    const { status } = parse(z.object({ status: z.enum(['active', 'inactive', 'archived']) }), req.body);
    await wf.employees.setStatus(access, id, status, access.user.id);
    await log(ctx, req, access, 'employee_status', id, { status });
    await wf.config.scheduleOrg(access.orgId);
    return { ok: true };
  });

  app.put(`${base}/employees/:id/photo`, { ...limited(60), ...upload }, async (req) => {
    const access = await guard(ctx, req, 'employees.manage');
    const id = idParam(req);
    const { jpegBase64: photo } = parse(z.object({ jpegBase64: jpegBase64.nullable() }), req.body);
    await wf.employees.get(access, id);
    await db.query('UPDATE wf_employees SET photo = $2, updated_at = now() WHERE id = $1', [id, photo ? Buffer.from(photo, 'base64') : null]);
    await log(ctx, req, access, 'employee_photo', id);
    return { ok: true };
  });

  app.get(`${base}/employees/:id/photo`, auth, async (req, reply) => {
    const access = await guard(ctx, req);
    const id = idParam(req);
    if (id !== access.employeeId && !access.can('employees.read')) throw forbidden();
    await wf.employees.get(access, id);
    const { rows } = await db.query('SELECT photo FROM wf_employees WHERE id = $1', [id]);
    if (!rows[0]?.photo) throw notFound('photo');
    return reply.type('image/jpeg').header('Cache-Control', 'private, no-store').send(rows[0].photo);
  });

  // ---------------- consent and enrollment ----------------

  app.post(`${base}/employees/:id/consent`, limited(30), async (req) => {
    const access = await guard(ctx, req, 'biometrics.manage');
    const id = idParam(req);
    await wf.employees.get(access, id);
    const body = parse(z.object({ version: z.string().min(1).max(32), reference: z.string().trim().min(3).max(200) }), req.body);
    await wf.biometrics.grant(access.orgId, id, { method: 'recorded', reference: body.reference, version: body.version, userId: access.user.id, ip: req.ip });
    return { ok: true };
  });

  app.delete(`${base}/employees/:id/consent`, limited(30), async (req) => {
    const access = await guard(ctx, req, 'biometrics.manage');
    const id = idParam(req);
    await wf.employees.get(access, id);
    await wf.biometrics.withdraw(access.orgId, id, access.user.id, req.ip);
    return { ok: true };
  });

  app.post(`${base}/employees/:id/enrollment`, { ...limited(20), ...upload }, async (req) => {
    const access = await guard(ctx, req, 'biometrics.manage');
    const id = idParam(req);
    await wf.employees.get(access, id);
    const { images } = parse(z.object({ images: z.array(jpegBase64).min(1).max(5) }), req.body);
    return wf.biometrics.enroll(access.orgId, id, images, access.user.id, req.ip);
  });

  app.delete(`${base}/employees/:id/enrollment`, limited(30), async (req) => {
    const access = await guard(ctx, req, 'biometrics.manage');
    const id = idParam(req);
    await wf.employees.get(access, id);
    await wf.biometrics.deleteTemplate(access.orgId, id, access.user.id, req.ip);
    return { ok: true };
  });

  // ---------------- attendance ----------------

  app.get(`${base}/attendance`, auth, async (req) => {
    const access = await guard(ctx, req, 'attendance.read');
    const q = parse(filterQuery, req.query);
    const date = q.date ?? (await today(ctx, access.orgId, q.branchId));
    const from = q.from ?? date;
    const to = q.to ?? date;
    if (to < from || addDays(from, 92) < to) throw badRequest('choose a range of at most 92 days');
    if (from === to) await wf.attendance.ensure(access.orgId, from);
    const result = await wf.reports.attendanceRows(access.orgId, { from, to, branchIds: branchScope(access, q.branchId), departmentId: q.departmentId, status: q.status, q: q.q, limit: q.limit, offset: q.offset });
    return { from, to, ...result };
  });

  app.get(`${base}/export/attendance`, limited(20), async (req, reply) => {
    const access = await guard(ctx, req, 'reports.read');
    const q = parse(filterQuery.extend({ format: z.enum(['csv', 'xlsx']).default('csv') }), req.query);
    const from = q.from ?? q.date ?? (await today(ctx, access.orgId));
    const to = q.to ?? from;
    if (to < from || addDays(from, 92) < to) throw badRequest('choose a range of at most 92 days');
    if (from === to) await wf.attendance.ensure(access.orgId, from);
    const rows = await wf.reports.attendanceExport(access.orgId, { from, to, branchIds: branchScope(access, q.branchId), departmentId: q.departmentId, status: q.status, q: q.q });
    await log(ctx, req, access, 'attendance_export', undefined, { from, to, rows: rows.length - 1 });
    const file = fileResponse(rows, q.format, `attendance-${from}${to !== from ? `-to-${to}` : ''}`);
    return reply.type(file.type).header('Content-Disposition', file.disposition).header('Cache-Control', 'no-store').send(file.body);
  });

  /** One employee's days, observations and corrections. */
  const history = async (access: Access, id: string, req: FastifyRequest) => {
    const q = parse(filterQuery, req.query);
    const employee = await wf.employees.get(access, id);
    const to = q.to ?? (await today(ctx, access.orgId, employee.branchId));
    const from = q.from ?? addDays(to, -30);
    if (to < from || addDays(from, 366) < to) throw badRequest('choose a range of at most a year');
    await wf.attendance.recompute(access.orgId, [to], [id]);
    const [days, events, adjustments] = await Promise.all([
      wf.reports.attendanceRows(access.orgId, { from, to, branchIds: null, employeeId: id, limit: 400, offset: 0 }),
      db.query(
        `SELECT e.id, e.occurred_at, e.direction, e.boundary, e.source, e.identity, e.score, e.review, c.name AS camera_name
         FROM wf_events e LEFT JOIN cameras c ON c.id = e.camera_id
         WHERE e.employee_id = $1 AND e.occurred_at >= $2::date - 1 AND e.occurred_at < $3::date + 2 AND NOT e.suppressed ORDER BY e.occurred_at DESC LIMIT 500`,
        [id, from, to],
      ),
      db.query(
        `SELECT a.id, ${DATE_SQL('a.work_date')} AS date, a.first_in, a.last_out, a.status, a.reason, a.state, a.requested_at, a.decided_at, u.username AS decided_by
         FROM wf_adjustments a LEFT JOIN users u ON u.id = a.decided_by WHERE a.employee_id = $1 ORDER BY a.requested_at DESC LIMIT 100`,
        [id],
      ),
    ]);
    return {
      employee: { id: employee.id, fullName: employee.fullName, employeeCode: employee.employeeCode },
      from,
      to,
      days: days.rows,
      events: events.rows.map((e) => ({ id: e.id, at: iso(e.occurred_at), direction: e.direction, boundary: e.boundary, source: e.source, identity: e.identity, score: e.score, review: e.review, cameraName: e.camera_name })),
      adjustments: adjustments.rows.map((a) => ({ id: a.id, date: a.date, firstIn: iso(a.first_in), lastOut: iso(a.last_out), status: a.status, reason: a.reason, state: a.state, requestedAt: iso(a.requested_at), decidedAt: iso(a.decided_at), decidedBy: a.decided_by })),
    };
  };

  app.get(`${base}/employees/:id/attendance`, auth, async (req) => {
    const access = await guard(ctx, req);
    const id = idParam(req);
    if (id !== access.employeeId && !access.can('attendance.read')) throw forbidden();
    return history(access, id, req);
  });

  /** The non-biometric method: a person records the entry or exit. */
  app.post(`${base}/attendance/record`, limited(120), async (req, reply) => {
    const access = await guard(ctx, req, 'attendance.record');
    const body = parse(z.object({ employeeId: z.guid(), direction: z.enum(['in', 'out']), at: instant.optional(), note: z.string().trim().max(300).default('') }), req.body);
    const row = (await db.query('SELECT branch_id, site_id, status FROM wf_employees WHERE id = $1 AND org_id = $2', [body.employeeId, access.orgId])).rows[0];
    if (!row || !inBranch(access, row.branch_id)) throw notFound('employee');
    if (row.status !== 'active') throw conflict('this employee is not active');
    const now = wf.now();
    const at = body.at ?? now;
    if (at.getTime() > now.getTime() + 60_000 || now.getTime() - at.getTime() > 86_400_000) throw badRequest('record entries within the last 24 hours; use a correction for older days');
    const site = row.site_id ?? (await db.query('SELECT id FROM sites WHERE wf_branch_id = $1 ORDER BY created_at LIMIT 1', [row.branch_id])).rows[0]?.id;
    if (!site) throw conflict('this branch has no site yet');
    const { rows } = await db.query(
      `INSERT INTO wf_events (org_id, branch_id, site_id, direction, occurred_at, source, person_type, employee_id, identity, note, created_by)
       VALUES ($1,$2,$3,$4,$5,'manual','employee',$6,'manual',$7,$8) RETURNING id`,
      [access.orgId, row.branch_id, site, body.direction, at, body.employeeId, body.note || null, access.user.id],
    );
    const org = await loadOrg(db, access.orgId);
    await wf.attendance.recompute(access.orgId, [await wf.attendance.workDate(body.employeeId, at, org.branches.get(row.branch_id)!.timezone)], [body.employeeId]);
    await log(ctx, req, access, 'attendance_record', body.employeeId, { direction: body.direction });
    return reply.code(201).send({ id: rows[0].id });
  });

  // ---------------- corrections ----------------

  const insertAdjustment = async (access: Access, employeeId: string, c: z.infer<typeof correctionSchema>, state: 'pending' | 'approved') => {
    if (c.date > (await today(ctx, access.orgId))) throw badRequest('the date is in the future');
    const { rows } = await db.query(
      `INSERT INTO wf_adjustments (org_id, employee_id, work_date, first_in, last_out, status, reason, state, requested_by, decided_by, decided_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
      [access.orgId, employeeId, c.date, c.firstIn, c.lastOut, c.status, c.reason, state, access.user.id, state === 'approved' ? access.user.id : null, state === 'approved' ? wf.now() : null],
    );
    if (state === 'approved') await wf.attendance.recompute(access.orgId, [c.date], [employeeId]);
    return rows[0].id as string;
  };

  app.post(`${base}/employees/:id/corrections`, auth, async (req, reply) => {
    const access = await guard(ctx, req, 'attendance.correct');
    const id = idParam(req);
    const body = parse(correctionSchema, req.body);
    await wf.employees.get(access, id);
    if (id === access.employeeId && access.role !== 'org_admin') throw forbidden('request a correction to your own record; someone else approves it');
    const adjustmentId = await insertAdjustment(access, id, body, 'approved');
    await log(ctx, req, access, 'attendance_correct', id, { date: body.date });
    return reply.code(201).send({ id: adjustmentId });
  });

  app.get(`${base}/corrections`, auth, async (req) => {
    const access = await guard(ctx, req, 'attendance.correct');
    const { rows } = await db.query(
      `SELECT a.id, a.employee_id, e.full_name, e.employee_code, ${DATE_SQL('a.work_date')} AS date, a.first_in, a.last_out, a.status, a.reason, a.requested_at
       FROM wf_adjustments a JOIN wf_employees e ON e.id = a.employee_id
       WHERE a.org_id = $1 AND a.state = 'pending' AND ($2::uuid[] IS NULL OR e.branch_id = ANY($2::uuid[])) ORDER BY a.requested_at LIMIT 200`,
      [access.orgId, access.branchIds],
    );
    return { corrections: rows.map((a) => ({ id: a.id, employeeId: a.employee_id, fullName: a.full_name, employeeCode: a.employee_code, date: a.date, firstIn: iso(a.first_in), lastOut: iso(a.last_out), status: a.status, reason: a.reason, requestedAt: iso(a.requested_at) })) };
  });

  app.post(`${base}/corrections/:id/decide`, auth, async (req) => {
    const access = await guard(ctx, req, 'attendance.correct');
    const id = idParam(req);
    const { approve } = parse(z.object({ approve: z.boolean() }), req.body);
    const row = (await db.query(`SELECT employee_id, ${DATE_SQL('work_date')} AS date FROM wf_adjustments WHERE id = $1 AND org_id = $2`, [id, access.orgId])).rows[0];
    if (!row) throw notFound('correction');
    await wf.employees.get(access, row.employee_id);
    if (row.employee_id === access.employeeId && access.role !== 'org_admin') throw forbidden('someone else has to decide your own request');
    const { rowCount } = await db.query("UPDATE wf_adjustments SET state = $2, decided_by = $3, decided_at = $4 WHERE id = $1 AND state = 'pending'", [id, approve ? 'approved' : 'rejected', access.user.id, wf.now()]);
    if (!rowCount) throw conflict('already decided');
    if (approve) await wf.attendance.recompute(access.orgId, [row.date], [row.employee_id]);
    await log(ctx, req, access, 'correction_decide', id, { approve });
    return { ok: true };
  });

  // ---------------- self-service ----------------

  const self = async (req: FastifyRequest) => {
    const access = await guard(ctx, req);
    if (!access.employeeId) throw notFound('employee record for your sign-in');
    return { access, id: access.employeeId };
  };

  app.get(`${base}/self`, auth, async (req) => {
    const { access, id } = await self(req);
    const employee = await wf.employees.get(access, id);
    return { employee, biometric: await wf.biometrics.status(access.orgId, id), faceEnabled: await wf.biometrics.enabledFor(access.orgId, employee.branchId) };
  });

  app.get(`${base}/self/attendance`, auth, async (req) => {
    const { access, id } = await self(req);
    return history(access, id, req);
  });

  app.post(`${base}/self/consent`, limited(10), async (req) => {
    const { access, id } = await self(req);
    const { version } = parse(z.object({ version: z.string().min(1).max(32), agree: z.literal(true) }), req.body);
    await wf.biometrics.grant(access.orgId, id, { method: 'self', version, userId: access.user.id, ip: req.ip });
    return { ok: true };
  });

  app.delete(`${base}/self/consent`, limited(10), async (req) => {
    const { access, id } = await self(req);
    await wf.biometrics.withdraw(access.orgId, id, access.user.id, req.ip);
    return { ok: true };
  });

  app.post(`${base}/self/corrections`, limited(20), async (req, reply) => {
    const { access, id } = await self(req);
    const body = parse(correctionSchema, req.body);
    return reply.code(201).send({ id: await insertAdjustment(access, id, body, 'pending') });
  });
}
