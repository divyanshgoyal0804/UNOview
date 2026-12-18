import { transaction } from '../../../db/db.js';
/** Organisation structure, members, shifts, settings and attendance cameras. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../../context.js';
import { adminOnly, parse, requireUser } from '../../../http.js';
import { badRequest, conflict, forbidden, notFound } from '../../../lib/errors.js';
import { audit } from '../../auth/auth-service.js';
import { ianaTimezone } from '../../alerts/types.js';
import { listAccess, ROLE_PERMISSIONS, WF_ROLES, type Access } from '../access.js';
import { isoDate } from '../employee-service.js';
import { DATE_SQL, loadOrg } from '../org.js';
import { DEFAULT_SETTINGS, resolveSettings, settingsPatchSchema, type SettingsPatch } from '../settings.js';
import { auth, base, guard, idParam, log } from './common.js';

const name = z.string().trim().min(1).max(120);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM');

const shiftSchema = z
  .object({
    name,
    startTime: hhmm,
    endTime: hhmm,
    graceInMin: z.number().int().min(0).max(240).default(10),
    graceOutMin: z.number().int().min(0).max(240).default(10),
    breakMin: z.number().int().min(0).max(480).default(0),
    expectedMin: z.number().int().min(1).max(1440),
    halfDayMin: z.number().int().min(0).max(1440),
    workingDays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  })
  .refine((s) => s.startTime !== s.endTime, { message: 'start and end must differ', path: ['endTime'] });

const point = z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]);
const cameraConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    mode: z.enum(['entry', 'exit', 'bidirectional', 'monitoring', 'inner']),
    line: z.object({ a: point, b: point, inDirection: z.enum(['a_to_b', 'b_to_a']) }).nullable().default(null),
    boundary: z.enum(['premises', 'internal']).default('premises'),
    locationId: z.guid().nullable().default(null),
    fromLocationId: z.guid().nullable().default(null),
    fps: z.number().min(1).max(5).default(4),
    frameWidth: z.number().int().min(640).max(1920).default(1280),
    cooldownSec: z.number().int().min(0).max(3600).default(30),
    minPersonScore: z.number().min(0.2).max(0.95).default(0.5),
  })
  .refine((c) => c.mode === 'monitoring' || c.mode === 'inner' || c.line !== null, { message: 'draw the entry/exit line: seeing someone is not enough to record entry or exit', path: ['line'] });

const dup = (err: unknown, what: string): never => {
  if ((err as { code?: string }).code === '23505') throw conflict(`${what} already exists`);
  throw err;
};

export async function workforceAdminRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const { db } = ctx;
  const wf = ctx.workforce;

  app.get('/api/wf/me', auth, async (req) => {
    const user = requireUser(req);
    const orgs = await listAccess(db, user);
    return {
      platformAdmin: user.role === 'admin',
      faceRecognitionAvailable: wf.faceAllowed,
      emailEnabled: wf.emailEnabled,
      orgs: orgs.map((a) => ({
        id: a.orgId,
        name: a.orgName,
        timezone: a.timezone,
        role: a.role,
        branchIds: a.branchIds,
        employeeId: a.employeeId,
        permissions: ROLE_PERMISSIONS[a.role],
      })),
    };
  });

  app.post('/api/wf/orgs', { preHandler: adminOnly }, async (req, reply) => {
    const body = parse(z.object({ name, timezone: ianaTimezone.default(ctx.config.SITE_TIMEZONE) }), req.body);
    try {
      const { rows } = await db.query('INSERT INTO wf_organisations (name, timezone) VALUES ($1, $2) RETURNING id', [body.name, body.timezone]);
      await audit(db, { userId: requireUser(req).id, action: 'wf.org_create', target: rows[0].id, ip: req.ip });
      return reply.code(201).send({ id: rows[0].id });
    } catch (err) {
      return dup(err, 'an organisation with this name');
    }
  });

  app.patch(base, auth, async (req) => {
    const access = await guard(ctx, req, 'config.manage');
    const body = parse(z.object({ name: name.optional(), timezone: ianaTimezone.optional(), settings: settingsPatchSchema.optional() }), req.body);
    const { modelBefore, modelAfter } = await transaction(db, async (c) => {
      const current = (await c.query('SELECT settings FROM wf_organisations WHERE id = $1 FOR UPDATE', [access.orgId])).rows[0].settings as SettingsPatch;
      const settings = merge(current, body.settings);
      // A changed notice is a new version: earlier consents were given to different words.
      if (body.settings?.consentText && body.settings.consentText !== resolveSettings(current).consentText && !body.settings.consentVersion) {
        throw badRequest('give the new consent notice a new version');
      }
      const modelBefore = resolveSettings(current).faceModel;
      await c.query('UPDATE wf_organisations SET name = COALESCE($2, name), timezone = COALESCE($3, timezone), settings = $4 WHERE id = $1', [access.orgId, body.name ?? null, body.timezone ?? null, JSON.stringify(settings)]);
      const modelAfter = resolveSettings(settings).faceModel;
      if (modelBefore !== modelAfter) await wf.faceReembed.start(c, access.orgId, modelAfter);
      return { modelBefore, modelAfter };
    });
    await log(ctx, req, access, 'org_update', access.orgId, { fields: Object.keys(body.settings ?? {}) });
    // A different face model: the stored camera fingerprints are recomputed in the background.
    if (modelAfter !== modelBefore) {
      await log(ctx, req, access, 'face_model_changed', access.orgId, { from: modelBefore, to: modelAfter });
      await wf.faceReembed.resume(access.orgId);
    }
    await wf.config.scheduleOrg(access.orgId);
    return { ok: true };
  });

  const merge = (current: SettingsPatch, patch: SettingsPatch | undefined): SettingsPatch => ({
    ...current,
    ...patch,
    ...((current.alerts || patch?.alerts) && { alerts: { ...current.alerts, ...patch?.alerts } }),
    ...((current.retention || patch?.retention) && { retention: { ...current.retention, ...patch?.retention } }),
  });

  // ---------------- structure ----------------

  app.get(`${base}/structure`, auth, async (req) => {
    const access = await guard(ctx, req);
    const org = await loadOrg(db, access.orgId);
    const manage = access.can('config.manage');
    const [overrides, sites, locations, departments, shifts, holidays, cameras] = await Promise.all([
      db.query('SELECT id, timezone, settings FROM wf_branches WHERE org_id = $1', [access.orgId]),
      db.query(
        `SELECT s.id, s.name, s.mode, s.wf_branch_id AS "branchId" FROM sites s JOIN wf_branches b ON b.id = s.wf_branch_id
         WHERE b.org_id = $1 AND ($2::uuid[] IS NULL OR b.id = ANY($2::uuid[])) ORDER BY s.name`,
        [access.orgId, access.branchIds],
      ),
      db.query('SELECT id, site_id AS "siteId", parent_id AS "parentId", kind, name, capacity, restricted FROM wf_locations WHERE org_id = $1 ORDER BY kind, name', [access.orgId]),
      db.query('SELECT id, name FROM wf_departments WHERE org_id = $1 ORDER BY name', [access.orgId]),
      db.query(
        `SELECT id, name, start_time AS "startTime", end_time AS "endTime", grace_in_min AS "graceInMin", grace_out_min AS "graceOutMin", break_min AS "breakMin",
                expected_min AS "expectedMin", half_day_min AS "halfDayMin", working_days AS "workingDays", archived FROM wf_shifts WHERE org_id = $1 ORDER BY name`,
        [access.orgId],
      ),
      db.query(`SELECT id, branch_id AS "branchId", ${DATE_SQL('date')} AS date, name FROM wf_holidays WHERE org_id = $1 ORDER BY date`, [access.orgId]),
      manage
        ? db.query(
            `SELECT c.id, c.name, c.channel, c.enabled, d.site_id AS "siteId", d.name AS "deviceName",
                    CASE WHEN w.camera_id IS NULL THEN NULL ELSE json_build_object('enabled', w.enabled, 'mode', w.mode, 'line', w.line, 'boundary', w.boundary,
                      'locationId', w.location_id, 'fromLocationId', w.from_location_id, 'fps', w.fps, 'frameWidth', w.frame_width, 'cooldownSec', w.cooldown_sec,
                      'minPersonScore', w.min_person_score) END AS config
             FROM cameras c JOIN devices d ON d.id = c.device_id JOIN sites s ON s.id = d.site_id JOIN wf_branches b ON b.id = s.wf_branch_id
             LEFT JOIN wf_camera_configs w ON w.camera_id = c.id WHERE b.org_id = $1 ORDER BY d.name, c.channel`,
            [access.orgId],
          )
        : Promise.resolve({ rows: [] }),
    ]);
    // Someone who only has their own employee record needs none of the organisation's structure.
    if (access.role === 'employee') {
      return { organisation: { id: org.id, name: org.name, timezone: org.timezone }, branches: [], sites: [], unassignedSites: [], locations: [], departments: [], shifts: [], holidays: [], cameras: [] };
    }
    const visibleSites = new Set(sites.rows.map((s) => s.id));
    const unassigned = access.user.role === 'admin' ? (await db.query('SELECT id, name, mode FROM sites WHERE wf_branch_id IS NULL ORDER BY name')).rows : [];
    return {
      organisation: { id: org.id, name: org.name, timezone: org.timezone, ...(manage && { settings: org.settings, defaults: DEFAULT_SETTINGS }) },
      branches: [...org.branches.values()]
        .filter((b) => access.branchIds === null || access.branchIds.includes(b.id))
        .map((b) => ({ id: b.id, name: b.name, timezone: b.timezone, ...(manage && { overrides: overrides.rows.find((o) => o.id === b.id)?.settings ?? {} }) })),
      sites: sites.rows,
      unassignedSites: unassigned,
      locations: locations.rows.filter((l) => visibleSites.has(l.siteId)),
      departments: departments.rows,
      shifts: shifts.rows,
      holidays: holidays.rows,
      cameras: cameras.rows,
    };
  });

  app.post(`${base}/branches`, auth, async (req, reply) => {
    const access = await guard(ctx, req, 'config.manage');
    const body = parse(z.object({ name, timezone: ianaTimezone.nullable().default(null) }), req.body);
    try {
      const { rows } = await db.query('INSERT INTO wf_branches (org_id, name, timezone) VALUES ($1,$2,$3) RETURNING id', [access.orgId, body.name, body.timezone]);
      await log(ctx, req, access, 'branch_create', rows[0].id);
      return reply.code(201).send({ id: rows[0].id });
    } catch (err) {
      return dup(err, 'a branch with this name');
    }
  });

  app.patch(`${base}/branches/:id`, auth, async (req) => {
    const access = await guard(ctx, req, 'config.manage');
    const id = idParam(req);
    const body = parse(z.object({ name: name.optional(), timezone: ianaTimezone.nullable().optional(), settings: settingsPatchSchema.optional() }), req.body);
    if (body.settings?.faceModel !== undefined) throw badRequest('the face model is an organisation setting');
    const row = (await db.query('SELECT timezone, settings FROM wf_branches WHERE id = $1 AND org_id = $2', [id, access.orgId])).rows[0];
    if (!row) throw notFound('branch');
    // `settings` replaces the branch overrides, so an override can be removed again.
    await db.query('UPDATE wf_branches SET name = COALESCE($2, name), timezone = $3, settings = $4 WHERE id = $1', [id, body.name ?? null, body.timezone === undefined ? row.timezone : body.timezone, JSON.stringify(body.settings ?? row.settings)]);
    await log(ctx, req, access, 'branch_update', id);
    await wf.config.scheduleOrg(access.orgId);
    return { ok: true };
  });

  /** Sites are VMS resources, so only the platform administrator hands them to an organisation. */
  app.put(`${base}/sites/:id`, auth, async (req) => {
    const access = await guard(ctx, req, 'config.manage');
    if (access.user.role !== 'admin') throw forbidden('only the platform administrator can assign sites');
    const id = idParam(req);
    const { branchId } = parse(z.object({ branchId: z.guid().nullable() }), req.body);
    const site = (await db.query('SELECT b.org_id FROM sites s LEFT JOIN wf_branches b ON b.id = s.wf_branch_id WHERE s.id = $1', [id])).rows[0];
    if (!site) throw notFound('site');
    if (site.org_id && site.org_id !== access.orgId) throw conflict('this site belongs to another organisation');
    if (branchId && !(await db.query('SELECT 1 FROM wf_branches WHERE id = $1 AND org_id = $2', [branchId, access.orgId])).rows[0]) throw notFound('branch');
    await db.query('UPDATE sites SET wf_branch_id = $2 WHERE id = $1', [id, branchId]);
    if (!branchId) {
      await db.query('DELETE FROM wf_camera_configs w USING cameras c, devices d WHERE w.camera_id = c.id AND c.device_id = d.id AND d.site_id = $1', [id]);
    }
    await log(ctx, req, access, 'site_assign', id, { branchId });
    wf.config.schedule(id);
    return { ok: true };
  });

  app.post(`${base}/locations`, auth, async (req, reply) => {
    const access = await guard(ctx, req, 'config.manage');
    const body = parse(
      z.object({ siteId: z.guid(), parentId: z.guid().nullable().default(null), kind: z.enum(['building', 'floor', 'zone']), name, capacity: z.number().int().min(1).max(1_000_000).nullable().default(null), restricted: z.boolean().default(false) }),
      req.body,
    );
    if (!(await db.query('SELECT 1 FROM sites s JOIN wf_branches b ON b.id = s.wf_branch_id WHERE s.id = $1 AND b.org_id = $2', [body.siteId, access.orgId])).rows[0]) throw badRequest('unknown site');
    if (body.parentId && !(await db.query('SELECT 1 FROM wf_locations WHERE id = $1 AND org_id = $2 AND site_id = $3', [body.parentId, access.orgId, body.siteId])).rows[0]) throw badRequest('unknown parent location');
    const { rows } = await db.query('INSERT INTO wf_locations (org_id, site_id, parent_id, kind, name, capacity, restricted) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id', [access.orgId, body.siteId, body.parentId, body.kind, body.name, body.capacity, body.restricted]);
    await log(ctx, req, access, 'location_create', rows[0].id);
    return reply.code(201).send({ id: rows[0].id });
  });

  const remove = (path: string, table: string, what: string) =>
    app.delete(`${base}/${path}/:id`, auth, async (req) => {
      const access = await guard(ctx, req, 'config.manage');
      const id = idParam(req);
      const { rowCount } = await db.query(`DELETE FROM ${table} WHERE id = $1 AND org_id = $2`, [id, access.orgId]);
      if (!rowCount) throw notFound(what);
      await log(ctx, req, access, `${what}_delete`, id);
      await wf.config.scheduleOrg(access.orgId);
      return { ok: true };
    });
  remove('locations', 'wf_locations', 'location');
  remove('departments', 'wf_departments', 'department');
  remove('holidays', 'wf_holidays', 'holiday');

  app.post(`${base}/departments`, auth, async (req, reply) => {
    const access = await guard(ctx, req, 'config.manage', 'employees.manage');
    const body = parse(z.object({ name }), req.body);
    try {
      const { rows } = await db.query('INSERT INTO wf_departments (org_id, name) VALUES ($1,$2) RETURNING id', [access.orgId, body.name]);
      return reply.code(201).send({ id: rows[0].id });
    } catch (err) {
      return dup(err, 'a department with this name');
    }
  });

  const shiftValues = (s: z.infer<typeof shiftSchema>) => [s.name, s.startTime, s.endTime, s.graceInMin, s.graceOutMin, s.breakMin, s.expectedMin, s.halfDayMin, s.workingDays];
  /** Shifts, holidays and leave apply to the whole organisation, so branch-limited members cannot change them. */
  const orgWide = (access: Access) => {
    if (access.branchIds !== null) throw forbidden('your access is limited to some branches');
  };

  app.post(`${base}/shifts`, auth, async (req, reply) => {
    const access = await guard(ctx, req, 'shifts.manage');
    orgWide(access);
    const s = parse(shiftSchema, req.body);
    try {
      const { rows } = await db.query(
        `INSERT INTO wf_shifts (name, start_time, end_time, grace_in_min, grace_out_min, break_min, expected_min, half_day_min, working_days, org_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [...shiftValues(s), access.orgId],
      );
      await log(ctx, req, access, 'shift_create', rows[0].id);
      return reply.code(201).send({ id: rows[0].id });
    } catch (err) {
      return dup(err, 'a shift with this name');
    }
  });

  app.put(`${base}/shifts/:id`, auth, async (req) => {
    const access = await guard(ctx, req, 'shifts.manage');
    orgWide(access);
    const id = idParam(req);
    const s = parse(shiftSchema, req.body);
    const { rowCount } = await db.query(
      `UPDATE wf_shifts SET name=$1, start_time=$2, end_time=$3, grace_in_min=$4, grace_out_min=$5, break_min=$6, expected_min=$7, half_day_min=$8, working_days=$9
       WHERE id = $10 AND org_id = $11`,
      [...shiftValues(s), id, access.orgId],
    );
    if (!rowCount) throw notFound('shift');
    await log(ctx, req, access, 'shift_update', id);
    return { ok: true };
  });

  app.delete(`${base}/shifts/:id`, auth, async (req) => {
    const access = await guard(ctx, req, 'shifts.manage');
    orgWide(access);
    const id = idParam(req);
    // Archived, not deleted: past attendance still refers to it.
    const { rowCount } = await db.query('UPDATE wf_shifts SET archived = true WHERE id = $1 AND org_id = $2', [id, access.orgId]);
    if (!rowCount) throw notFound('shift');
    await db.query('UPDATE wf_shift_assignments SET to_date = CURRENT_DATE WHERE shift_id = $1 AND to_date IS NULL AND from_date <= CURRENT_DATE', [id]);
    await log(ctx, req, access, 'shift_archive', id);
    return { ok: true };
  });

  app.post(`${base}/holidays`, auth, async (req, reply) => {
    const access = await guard(ctx, req, 'shifts.manage');
    orgWide(access);
    const body = parse(z.object({ date: isoDate, name, branchId: z.guid().nullable().default(null) }), req.body);
    if (body.branchId && !(await db.query('SELECT 1 FROM wf_branches WHERE id = $1 AND org_id = $2', [body.branchId, access.orgId])).rows[0]) throw badRequest('unknown branch');
    try {
      const { rows } = await db.query('INSERT INTO wf_holidays (org_id, branch_id, date, name) VALUES ($1,$2,$3,$4) RETURNING id', [access.orgId, body.branchId, body.date, body.name]);
      await log(ctx, req, access, 'holiday_create', rows[0].id);
      return reply.code(201).send({ id: rows[0].id });
    } catch (err) {
      return dup(err, 'a holiday on this date');
    }
  });

  app.get(`${base}/leaves`, auth, async (req) => {
    const access = await guard(ctx, req, 'attendance.read');
    const { rows } = await db.query(
      `SELECT l.id, l.employee_id AS "employeeId", e.full_name AS "fullName", ${DATE_SQL('l.from_date')} AS "from", ${DATE_SQL('l.to_date')} AS "to", l.type, l.status
       FROM wf_leaves l JOIN wf_employees e ON e.id = l.employee_id WHERE l.org_id = $1 AND ($2::uuid[] IS NULL OR e.branch_id = ANY($2::uuid[]))
       ORDER BY l.from_date DESC LIMIT 500`,
      [access.orgId, access.branchIds],
    );
    return { leaves: rows };
  });

  app.post(`${base}/leaves`, auth, async (req, reply) => {
    const access = await guard(ctx, req, 'attendance.correct');
    const body = parse(z.object({ employeeId: z.guid(), from: isoDate, to: isoDate, type: z.string().trim().min(1).max(40) }).refine((l) => l.to >= l.from, { message: 'end is before start', path: ['to'] }), req.body);
    await wf.employees.get(access, body.employeeId);
    const { rows } = await db.query('INSERT INTO wf_leaves (org_id, employee_id, from_date, to_date, type) VALUES ($1,$2,$3,$4,$5) RETURNING id', [access.orgId, body.employeeId, body.from, body.to, body.type]);
    await log(ctx, req, access, 'leave_create', rows[0].id);
    return reply.code(201).send({ id: rows[0].id });
  });

  app.delete(`${base}/leaves/:id`, auth, async (req) => {
    const access = await guard(ctx, req, 'attendance.correct');
    const id = idParam(req);
    const row = (await db.query('SELECT employee_id FROM wf_leaves WHERE id = $1 AND org_id = $2', [id, access.orgId])).rows[0];
    if (!row) throw notFound('leave');
    await wf.employees.get(access, row.employee_id);
    await db.query("UPDATE wf_leaves SET status = 'cancelled' WHERE id = $1", [id]);
    await log(ctx, req, access, 'leave_cancel', id);
    return { ok: true };
  });

  // ---------------- members ----------------

  app.get(`${base}/members`, auth, async (req) => {
    const access = await guard(ctx, req, 'config.manage');
    const { rows } = await db.query(
      `SELECT m.user_id AS "userId", u.username, u.display_name AS "displayName", m.role, m.branch_ids AS "branchIds"
       FROM wf_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 ORDER BY u.username`,
      [access.orgId],
    );
    return { members: rows };
  });

  app.put(`${base}/members`, auth, async (req) => {
    const access = await guard(ctx, req, 'config.manage');
    const body = parse(z.object({ username: z.string().trim().min(1).max(64), role: z.enum(WF_ROLES), branchIds: z.array(z.guid()).min(1).max(500).nullable().default(null) }), req.body);
    const user = (await db.query('SELECT id FROM users WHERE lower(username) = lower($1)', [body.username])).rows[0];
    if (!user) throw badRequest('no sign-in with that username (the platform administrator creates users)');
    if (body.branchIds) {
      const { rows } = await db.query('SELECT count(*)::int AS n FROM wf_branches WHERE org_id = $1 AND id = ANY($2::uuid[])', [access.orgId, body.branchIds]);
      if (rows[0].n !== body.branchIds.length) throw badRequest('unknown branch');
    }
    if (body.role === 'branch_manager' && !body.branchIds) throw badRequest('choose the branches this manager is responsible for');
    await db.query(
      'INSERT INTO wf_members (org_id, user_id, role, branch_ids) VALUES ($1,$2,$3,$4) ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role, branch_ids = EXCLUDED.branch_ids',
      [access.orgId, user.id, body.role, body.branchIds],
    );
    await log(ctx, req, access, 'member_set', user.id, { role: body.role });
    return { ok: true };
  });

  app.delete(`${base}/members/:id`, auth, async (req) => {
    const access = await guard(ctx, req, 'config.manage');
    const id = idParam(req);
    const { rowCount } = await db.query('DELETE FROM wf_members WHERE org_id = $1 AND user_id = $2', [access.orgId, id]);
    if (!rowCount) throw notFound('member');
    await log(ctx, req, access, 'member_remove', id);
    return { ok: true };
  });

  // ---------------- attendance cameras ----------------

  const orgCamera = async (orgId: string, cameraId: string) => {
    const { rows } = await db.query(
      'SELECT d.site_id FROM cameras c JOIN devices d ON d.id = c.device_id JOIN sites s ON s.id = d.site_id JOIN wf_branches b ON b.id = s.wf_branch_id WHERE c.id = $1 AND b.org_id = $2',
      [cameraId, orgId],
    );
    if (!rows[0]) throw notFound('camera');
    return rows[0].site_id as string;
  };

  app.put(`${base}/cameras/:id`, auth, async (req) => {
    const access = await guard(ctx, req, 'config.manage');
    const id = idParam(req);
    const c = parse(cameraConfigSchema, req.body);
    const siteId = await orgCamera(access.orgId, id);
    for (const loc of [c.locationId, c.fromLocationId]) {
      if (loc && !(await db.query('SELECT 1 FROM wf_locations WHERE id = $1 AND org_id = $2 AND site_id = $3', [loc, access.orgId, siteId])).rows[0]) throw badRequest('location is not at this camera’s site');
    }
    await db.query(
      `INSERT INTO wf_camera_configs (camera_id, org_id, enabled, mode, line, boundary, location_id, from_location_id, fps, frame_width, cooldown_sec, min_person_score)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (camera_id) DO UPDATE SET org_id = EXCLUDED.org_id, enabled = EXCLUDED.enabled, mode = EXCLUDED.mode, line = EXCLUDED.line, boundary = EXCLUDED.boundary,
         location_id = EXCLUDED.location_id, from_location_id = EXCLUDED.from_location_id, fps = EXCLUDED.fps, frame_width = EXCLUDED.frame_width,
         cooldown_sec = EXCLUDED.cooldown_sec, min_person_score = EXCLUDED.min_person_score, updated_at = now()`,
      [id, access.orgId, c.enabled, c.mode, c.line ? JSON.stringify(c.line) : null, c.boundary, c.locationId, c.fromLocationId, c.fps, c.frameWidth, c.cooldownSec, c.minPersonScore],
    );
    await log(ctx, req, access, 'camera_config', id, { mode: c.mode });
    wf.config.schedule(siteId);
    return { ok: true };
  });

  app.delete(`${base}/cameras/:id`, auth, async (req) => {
    const access = await guard(ctx, req, 'config.manage');
    const id = idParam(req);
    const siteId = await orgCamera(access.orgId, id);
    await db.query('DELETE FROM wf_camera_configs WHERE camera_id = $1', [id]);
    await db.query('UPDATE wf_coverage_gaps SET to_at = now() WHERE camera_id = $1 AND to_at IS NULL', [id]);
    await log(ctx, req, access, 'camera_config_remove', id);
    wf.config.schedule(siteId);
    return { ok: true };
  });
}
