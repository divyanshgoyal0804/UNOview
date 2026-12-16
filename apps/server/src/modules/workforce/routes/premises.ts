/** Visitors, entry/exit review, occupancy, dashboards, reports, health and notifications. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../../context.js';
import { parse } from '../../../http.js';
import { badRequest, notFound } from '../../../lib/errors.js';
import { branchScope, inBranch, need } from '../access.js';
import { isoDate } from '../employee-service.js';
import { iso, loadOrg, DATE_SQL } from '../org.js';
import { OccupancyService } from '../occupancy-service.js';
import { ReportService } from '../report-service.js';
import { addDays, zonedToUtc } from '../time.js';
import { visitCreateSchema } from '../visitor-service.js';
import { fileResponse } from './people.js';
import { auth, base, filterQuery, guard, idParam, limited, log, today } from './common.js';

export async function workforcePremisesRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const { db } = ctx;
  const wf = ctx.workforce;

  // ---------------- visitors ----------------

  app.get(`${base}/visits`, auth, async (req) => {
    const access = await guard(ctx, req, 'visitors.read');
    const q = parse(filterQuery.extend({ active: z.enum(['true', 'false']).optional() }), req.query);
    const org = await loadOrg(db, access.orgId);
    const day = (d: string) => zonedToUtc(d, '00:00', org.timezone);
    const from = q.date ?? q.from;
    const to = q.date ?? q.to;
    return {
      visits: await wf.visitors.list(access.orgId, branchScope(access, q.branchId), {
        status: q.status,
        q: q.q,
        active: q.active === 'true',
        from: from ? day(from) : undefined,
        to: to ? day(addDays(to, 1)) : undefined,
      }),
    };
  });

  /** Names only, for the host picker: reception does not get employee records. */
  app.get(`${base}/hosts`, auth, async (req) => {
    const access = await guard(ctx, req, 'visitors.manage', 'visitors.read', 'attendance.record');
    const { q } = parse(z.object({ q: z.string().trim().max(100).default('') }), req.query);
    const { rows } = await db.query(
      `SELECT id, full_name AS "fullName", employee_code AS "employeeCode" FROM wf_employees
       WHERE org_id = $1 AND status = 'active' AND ($2::uuid[] IS NULL OR branch_id = ANY($2::uuid[])) AND (full_name ILIKE $3 OR employee_code ILIKE $3)
       ORDER BY full_name LIMIT 50`,
      [access.orgId, access.branchIds, `%${q.replace(/[\\%_]/g, '\\$&')}%`],
    );
    return { hosts: rows };
  });

  app.post(`${base}/visits`, auth, async (req, reply) => {
    const access = await guard(ctx, req, 'visitors.manage');
    const body = parse(visitCreateSchema, req.body);
    const id = await wf.visitors.create(access, body);
    await log(ctx, req, access, 'visit_register', id);
    return reply.code(201).send({ visit: await wf.visitors.get(access, id) });
  });

  app.post(`${base}/visits/pass`, limited(60), async (req) => {
    const access = await guard(ctx, req, 'visitors.manage');
    const body = parse(z.object({ code: z.string().trim().min(4).max(32), action: z.enum(['lookup', 'checkin', 'checkout']).default('lookup') }), req.body);
    const visit = await wf.visitors.byCode(access, body.code);
    if (body.action === 'checkin') await wf.visitors.checkIn(access, visit.id, 'pass');
    if (body.action === 'checkout') await wf.visitors.checkOut(access, visit.id, 'pass');
    if (body.action !== 'lookup') await log(ctx, req, access, `visit_${body.action}`, visit.id, { by: 'pass' });
    return { visit: await wf.visitors.get(access, visit.id) };
  });

  app.post(`${base}/visits/:id/:action`, auth, async (req) => {
    const access = await guard(ctx, req);
    const { id, action } = parse(z.looseObject({ id: z.guid(), action: z.enum(['approve', 'reject', 'checkin', 'checkout', 'cancel']) }), req.params);
    need(access, action === 'approve' || action === 'reject' ? 'visitors.approve' : 'visitors.manage');
    if (action === 'approve' || action === 'reject') await wf.visitors.decide(access, id, action === 'approve');
    else if (action === 'checkin') await wf.visitors.checkIn(access, id, 'manual');
    else if (action === 'checkout') await wf.visitors.checkOut(access, id, 'manual');
    else await wf.visitors.cancel(access, id);
    await log(ctx, req, access, `visit_${action}`, id);
    return { visit: await wf.visitors.get(access, id) };
  });

  // ---------------- entry / exit observations ----------------

  app.get(`${base}/events`, auth, async (req) => {
    const access = await guard(ctx, req, 'events.review');
    const q = parse(filterQuery.extend({ filter: z.enum(['all', 'pending', 'unidentified']).default('all') }), req.query);
    const org = await loadOrg(db, access.orgId);
    const date = q.date ?? (await today(ctx, access.orgId, q.branchId));
    const tz = (q.branchId && org.branches.get(q.branchId)?.timezone) || org.timezone;
    const where = ['e.org_id = $1', '($2::uuid[] IS NULL OR e.branch_id = ANY($2::uuid[]))'];
    const params: unknown[] = [access.orgId, branchScope(access, q.branchId)];
    if (q.filter === 'pending') where.push("e.review = 'pending'");
    else {
      where.push(`e.occurred_at >= $${params.push(zonedToUtc(date, '00:00', tz))}`, `e.occurred_at < $${params.push(zonedToUtc(addDays(date, 1), '00:00', tz))}`);
      if (q.filter === 'unidentified') where.push("e.employee_id IS NULL AND e.visit_id IS NULL AND e.review <> 'rejected'");
    }
    const { rows } = await db.query(
      `SELECT e.id, e.occurred_at, e.direction, e.boundary, e.source, e.person_type, e.identity, e.score, e.review, e.suppressed,
              (SELECT count(*) FROM wf_face_samples f WHERE f.event_id = e.id AND f.org_id = e.org_id)::int AS faces,
              c.name AS camera_name, s.name AS site_name, emp.id AS employee_id, emp.full_name AS employee_name, v.id AS visit_id, v.full_name AS visitor_name
       FROM wf_events e JOIN sites s ON s.id = e.site_id LEFT JOIN cameras c ON c.id = e.camera_id
       LEFT JOIN wf_employees emp ON emp.id = e.employee_id LEFT JOIN wf_visits v ON v.id = e.visit_id
       WHERE ${where.join(' AND ')} ORDER BY e.occurred_at DESC, e.id LIMIT $${params.push(q.limit)} OFFSET $${params.push(q.offset)}`,
      params,
    );
    return {
      events: rows.map((r) => ({
        id: r.id, at: iso(r.occurred_at), direction: r.direction, boundary: r.boundary, source: r.source, personType: r.person_type, identity: r.identity,
        score: r.score, review: r.review, suppressed: r.suppressed, cameraName: r.camera_name, siteName: r.site_name,
        employeeId: r.employee_id, employeeName: r.employee_name, visitId: r.visit_id, visitorName: r.visitor_name, faces: r.faces,
      })),
    };
  });

  /** Face crop of an unidentified person (opt-in capture). Every view is written to the audit log. */
  app.get(`${base}/events/:id/faces/:seq`, auth, async (req, reply) => {
    const access = await guard(ctx, req, 'events.review');
    const id = idParam(req);
    const { seq } = parse(z.looseObject({ seq: z.coerce.number().int().min(0).max(9) }), req.params);
    const jpeg = await wf.faceLearning.faceImage(access, id, seq);
    await log(ctx, req, access, 'face_snapshot_view', id, { seq });
    return reply.header('Content-Type', 'image/jpeg').header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff').send(jpeg);
  });

  app.delete(`${base}/events/:id/faces`, auth, async (req) => {
    const access = await guard(ctx, req, 'events.review');
    const id = idParam(req);
    const deleted = await wf.faceLearning.deleteFaces(access, id);
    await log(ctx, req, access, 'face_snapshot_delete', id, { deleted });
    return { ok: true, deleted };
  });

  app.post(`${base}/events/:id/review`, auth, async (req) => {
    const access = await guard(ctx, req, 'events.review');
    const id = idParam(req);
    const body = parse(z.object({ action: z.enum(['confirm', 'reject', 'assign_employee', 'assign_visit']), employeeId: z.guid().optional(), visitId: z.guid().optional() }), req.body);
    await wf.ingest.review(access, id, body);
    await log(ctx, req, access, 'event_review', id, { action: body.action });
    return { ok: true };
  });

  // ---------------- occupancy ----------------

  app.get(`${base}/occupancy`, auth, async (req) => {
    const access = await guard(ctx, req, 'occupancy.read');
    const q = parse(filterQuery, req.query);
    const branchIds = branchScope(access, q.branchId);
    const sites = await wf.occupancy.compute(access.orgId, branchIds, { sampleMinutes: 30 });
    const cameras = await wf.occupancy.cameraHealth(access.orgId, sites.map((s) => s.siteId));
    const people = access.can('occupancy.people');
    return {
      asOf: wf.now().toISOString(),
      totals: OccupancyService.totals(sites),
      sites: sites.map((s) => ({ ...s, people: people ? s.people : [] })),
      cameras,
    };
  });

  app.get(`${base}/occupancy/history`, auth, async (req) => {
    const access = await guard(ctx, req, 'occupancy.read');
    const q = parse(filterQuery, req.query);
    const date = q.date ?? (await today(ctx, access.orgId, q.branchId));
    const { rows } = await db.query(
      `SELECT at, sum(total)::int AS total, sum(employees)::int AS employees, sum(visitors + contractors)::int AS visitors, sum(unknown)::int AS unknown
       FROM wf_occupancy_snapshots WHERE org_id = $1 AND ($2::uuid[] IS NULL OR branch_id = ANY($2::uuid[]))
         AND at >= $3::date - 1 AND at < $3::date + 2 GROUP BY at ORDER BY at`,
      [access.orgId, branchScope(access, q.branchId), date],
    );
    return { date, snapshots: rows.map((r) => ({ ...r, at: r.at.toISOString() })) };
  });

  /** Reconciliation after missed detections: set how many unidentified people are really there. */
  app.post(`${base}/occupancy/corrections`, auth, async (req, reply) => {
    const access = await guard(ctx, req, 'occupancy.correct');
    const body = parse(z.object({ siteId: z.guid(), unknownCount: z.number().int().min(0).max(100_000), reason: z.string().trim().min(3).max(300) }), req.body);
    const site = (await db.query('SELECT s.wf_branch_id AS branch_id FROM sites s JOIN wf_branches b ON b.id = s.wf_branch_id WHERE s.id = $1 AND b.org_id = $2', [body.siteId, access.orgId])).rows[0];
    if (!site || !inBranch(access, site.branch_id)) throw notFound('site');
    await db.query('INSERT INTO wf_occupancy_corrections (org_id, site_id, unknown_count, reason, at, created_by) VALUES ($1,$2,$3,$4,$5,$6)', [access.orgId, body.siteId, body.unknownCount, body.reason, wf.now(), access.user.id]);
    await log(ctx, req, access, 'occupancy_correct', body.siteId, { unknownCount: body.unknownCount });
    return reply.code(201).send({ ok: true });
  });

  /** Someone listed as inside has left without being recognised. */
  app.post(`${base}/occupancy/mark-left`, auth, async (req) => {
    const access = await guard(ctx, req, 'occupancy.correct');
    const body = parse(z.object({ siteId: z.guid(), key: z.string().regex(/^[ev]:[0-9a-f-]{36}$/) }), req.body);
    const sites = await wf.occupancy.compute(access.orgId, access.branchIds);
    const site = sites.find((s) => s.siteId === body.siteId);
    const person = site?.people.find((p) => p.key === body.key);
    if (!site || !person) throw notFound('person');
    const id = body.key.slice(2);
    const at = wf.now();
    if (body.key.startsWith('v:')) {
      await wf.visitors.checkOut(access, id, 'manual', 'marked as left');
    } else {
      await db.query(
        `INSERT INTO wf_events (org_id, branch_id, site_id, direction, occurred_at, source, person_type, employee_id, identity, note, created_by)
         VALUES ($1,$2,$3,'out',$4,'manual','employee',$5,'manual','marked as left',$6)`,
        [access.orgId, site.branchId, site.siteId, at, id, access.user.id],
      );
      const org = await loadOrg(db, access.orgId);
      await wf.attendance.recompute(access.orgId, [await wf.attendance.workDate(id, at, org.branches.get(site.branchId)!.timezone)], [id]);
    }
    await log(ctx, req, access, 'occupancy_mark_left', id);
    return { ok: true };
  });

  // ---------------- dashboards and reports ----------------

  app.get(`${base}/overview`, auth, async (req) => {
    const access = await guard(ctx, req, 'reports.read');
    const q = parse(filterQuery, req.query);
    return wf.reports.overview(access.orgId, q.date ?? (await today(ctx, access.orgId, q.branchId)), branchScope(access, q.branchId));
  });

  app.get(`${base}/analytics`, auth, async (req) => {
    const access = await guard(ctx, req, 'reports.read');
    const q = parse(filterQuery, req.query);
    const to = q.to ?? (await today(ctx, access.orgId, q.branchId));
    const from = q.from ?? addDays(to, -13);
    if (to < from || addDays(from, 92) < to) throw badRequest('choose a range of at most 92 days');
    return wf.reports.analytics(access.orgId, from, to, branchScope(access, q.branchId));
  });

  app.get(`${base}/reports`, auth, async (req) => {
    const access = await guard(ctx, req, 'reports.read');
    const q = parse(filterQuery, req.query);
    return { reports: await wf.reports.history(access.orgId, branchScope(access, q.branchId)) };
  });

  app.post(`${base}/reports`, limited(20), async (req, reply) => {
    const access = await guard(ctx, req, 'reports.read');
    const body = parse(z.object({ date: isoDate.optional(), branchId: z.guid().nullable().default(null) }), req.body);
    // A branch-limited member cannot produce the organisation-wide report.
    if (!body.branchId && access.branchIds !== null) throw badRequest('choose a branch');
    branchScope(access, body.branchId ?? undefined);
    if (body.branchId && !(await loadOrg(db, access.orgId)).branches.has(body.branchId)) throw notFound('branch');
    const date = body.date ?? (await today(ctx, access.orgId, body.branchId ?? undefined));
    if (date > (await today(ctx, access.orgId, body.branchId ?? undefined))) throw badRequest('the date is in the future');
    const report = await wf.reports.generate(access.orgId, body.branchId, date);
    await log(ctx, req, access, 'report_generate', report.id, { date });
    return reply.code(201).send(report);
  });

  const storedReport = async (access: Awaited<ReturnType<typeof guard>>, id: string) => {
    const { rows } = await db.query(`SELECT branch_id, ${DATE_SQL('report_date')} AS date, data, summary FROM wf_reports WHERE id = $1 AND org_id = $2`, [id, access.orgId]);
    const r = rows[0];
    if (!r || (access.branchIds !== null && (!r.branch_id || !inBranch(access, r.branch_id)))) throw notFound('report');
    return r;
  };

  app.get(`${base}/reports/:id`, auth, async (req) => {
    const access = await guard(ctx, req, 'reports.read');
    const r = await storedReport(access, idParam(req));
    return { date: r.date, data: r.data, summary: r.summary };
  });

  app.get(`${base}/reports/:id/download`, limited(30), async (req, reply) => {
    const access = await guard(ctx, req, 'reports.read');
    const id = idParam(req);
    const { format } = parse(z.object({ format: z.enum(['csv', 'xlsx', 'txt']).default('csv') }), req.query);
    const r = await storedReport(access, id);
    await log(ctx, req, access, 'report_download', id);
    if (format === 'txt') return reply.type('text/plain; charset=utf-8').header('Content-Disposition', `attachment; filename="summary-${r.date}.txt"`).send(r.summary);
    const file = fileResponse(ReportService.reportRows(r.data), format, `summary-${r.date}`);
    return reply.type(file.type).header('Content-Disposition', file.disposition).header('Cache-Control', 'no-store').send(file.body);
  });

  // ---------------- health and notifications ----------------

  app.get(`${base}/health`, auth, async (req) => {
    const access = await guard(ctx, req, 'health.read');
    const { rows } = await db.query(
      `SELECT s.id, s.name, s.mode, h.reported_at, h.models, h.queued, h.dropped, h.status
       FROM sites s JOIN wf_branches b ON b.id = s.wf_branch_id LEFT JOIN wf_edge_health h ON h.site_id = s.id
       WHERE b.org_id = $1 AND ($2::uuid[] IS NULL OR b.id = ANY($2::uuid[])) ORDER BY s.name`,
      [access.orgId, access.branchIds],
    );
    return {
      edges: rows.map((r) => ({ siteId: r.id, siteName: r.name, mode: r.mode, online: ctx.edge.isOnline(r.id), reportedAt: iso(r.reported_at), models: r.models, queued: r.queued ?? 0, dropped: r.dropped ?? 0, status: r.status })),
      cameras: await wf.occupancy.cameraHealth(access.orgId, rows.map((r) => r.id)),
    };
  });

  app.get(`${base}/notifications`, auth, async (req) => {
    const access = await guard(ctx, req);
    return { notifications: await wf.notify.list(access) };
  });

  app.post(`${base}/notifications/read`, auth, async (req) => {
    const access = await guard(ctx, req);
    await wf.notify.markAllRead(access);
    return { ok: true };
  });
}
