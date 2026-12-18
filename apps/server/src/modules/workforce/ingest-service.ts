/**
 * Edge observations -> stored events. Central decides what each one means: it verifies the camera and the
 * employee's consent, suppresses duplicates, recomputes attendance and raises alerts. Idempotent by event id.
 */
import type { WorkforceEvent, WorkforceHealth } from '@unoview/device-sdk';
import { AppearanceLinker, validAppearance } from './appearance-linker.js';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import type { Db } from '../../db/db.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';
import { inBranch, type Access } from './access.js';
import type { AttendanceService } from './attendance-service.js';
import type { BiometricService } from './biometric-service.js';
import type { NotifyService } from './notify-service.js';
import type { OccupancyService } from './occupancy-service.js';
import { loadOrg, type OrgInfo } from './org.js';
import { localDate, localHm } from './time.js';
import { personTypeFor } from './visitor-service.js';

export const workforceEventSchema = z.object({
  eventId: z.guid(),
  cameraId: z.guid(),
  at: z.iso.datetime(),
  direction: z.enum(['in', 'out', 'seen']),
  trackId: z.number().int().min(0).max(2_000_000_000),
  model: z.string().max(64).optional(),
  identity: z.enum(['matched', 'uncertain', 'unknown', 'no_face', 'not_evaluated']),
  employeeId: z.guid().optional(),
  score: z.number().min(-1).max(1).optional(),
  personScore: z.number().min(0).max(1),
  appearance: z.string().max(1000).optional(),
});

export const workforceHealthSchema = z.object({
  cameras: z
    .array(
      z.object({
        cameraId: z.guid(),
        lastFrameAt: z.iso.datetime().nullable(),
        framesAnalysed: z.number().int().min(0),
        avgInferenceMs: z.number().min(0),
        errors: z.number().int().min(0),
        lastError: z.string().max(300).optional(),
        peopleInView: z.number().int().min(0).max(10000).optional(),
      }),
    )
    .max(256),
  models: z.object({ person: z.string().max(200), face: z.string().max(200), embedding: z.string().max(200) }),
  queued: z.number().int().min(0),
  dropped: z.number().int().min(0),
});

/** Observations older than this are refused (an edge clock far off, or a very stale queue). */
export const MAX_AGE_MS = 7 * 86_400_000;
export const MAX_SKEW_MS = 5 * 60_000;

export interface CameraRow {
  camera_id: string;
  name: string;
  org_id: string;
  branch_id: string;
  boundary: 'premises' | 'internal';
  mode: string;
  location_id: string | null;
  from_location_id: string | null;
  restricted: boolean;
  location_name: string | null;
}

export class IngestService {
  /** One batch per site at a time, so duplicate checks see earlier inserts. */
  private readonly chains = new Map<string, Promise<unknown>>();

  private readonly linker: AppearanceLinker;

  constructor(
    private readonly deps: {
      db: Db;
      attendance: AttendanceService;
      biometrics: BiometricService;
      occupancy: OccupancyService;
      notify: NotifyService;
      log: FastifyBaseLogger;
      now: () => Date;
    },
  ) {
    this.linker = new AppearanceLinker(deps.db, deps.attendance, deps.log);
  }

  /**
   * Returns the ids the edge may drop: stored ones and permanently invalid ones. An id that is missing from the
   * answer (database trouble) is sent again later.
   */
  ingest(siteId: string, raw: unknown[]): Promise<string[]> {
    const prev = this.chains.get(siteId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(() => this.process(siteId, raw.slice(0, 200)));
    this.chains.set(siteId, next);
    return next;
  }

  /** Workforce cameras of a site that belong to the organisation of the site's branch. */
  async cameras(siteId: string): Promise<Map<string, CameraRow>> {
    const { rows } = await this.deps.db.query<CameraRow>(
      `SELECT c.camera_id, cam.name, c.org_id, s.wf_branch_id AS branch_id, c.boundary, c.mode, c.location_id, c.from_location_id,
              COALESCE(l.restricted, false) AS restricted, l.name AS location_name
       FROM wf_camera_configs c JOIN cameras cam ON cam.id = c.camera_id JOIN devices d ON d.id = cam.device_id
       JOIN sites s ON s.id = d.site_id JOIN wf_branches b ON b.id = s.wf_branch_id AND b.org_id = c.org_id
       LEFT JOIN wf_locations l ON l.id = c.location_id
       WHERE d.site_id = $1 AND c.enabled AND cam.enabled`,
      [siteId],
    );
    return new Map(rows.map((r) => [r.camera_id, r]));
  }

  private async process(siteId: string, raw: unknown[]): Promise<string[]> {
    const { db } = this.deps;
    const ack: string[] = [];
    const cameras = await this.cameras(siteId);
    const orgs = new Map<string, OrgInfo>();
    const touched = new Map<string, { orgId: string; date: string; employeeId: string }>();
    const alerts: (() => Promise<unknown>)[] = [];
    const stored: { id: string; orgId: string; branchId: string }[] = [];
    let orgForOccupancy: { orgId: string; branchId: string } | null = null;

    for (const item of raw) {
      const parsed = workforceEventSchema.safeParse(item);
      if (!parsed.success) {
        const id = (item as { eventId?: unknown })?.eventId;
        if (typeof id === 'string') ack.push(id);
        this.deps.log.warn({ siteId }, 'invalid workforce event from edge');
        continue;
      }
      const ev: WorkforceEvent = parsed.data as WorkforceEvent;
      try {
        const camera = cameras.get(ev.cameraId);
        const at = new Date(ev.at);
        const age = this.deps.now().getTime() - at.getTime();
        if (!camera || age > MAX_AGE_MS || age < -MAX_SKEW_MS) {
          ack.push(ev.eventId);
          this.deps.log.warn({ siteId, cameraId: ev.cameraId, reason: camera ? 'timestamp out of range' : 'camera not configured' }, 'workforce event refused');
          continue;
        }
        let org = orgs.get(camera.org_id);
        if (!org) orgs.set(camera.org_id, (org = await loadOrg(db, camera.org_id)));
        const branch = org.branches.get(camera.branch_id)!;

        // Identity is only honoured while recognition is on and this person's consent is active.
        let employeeId: string | null = null;
        const model = ev.model ?? 'sface-2021dec';
        const compatible = model === org.settings.faceModel;
        let identity = compatible ? ev.identity : 'not_evaluated';
        if (model === 'auraface-v1' && identity === 'matched') identity = 'uncertain';
        if (ev.employeeId && (identity === 'matched' || identity === 'uncertain')) {
          const ok =
            this.deps.biometrics.allowed(branch.settings) &&
            (await db.query(
              `SELECT 1 FROM wf_employees e JOIN wf_consents c ON c.employee_id = e.id AND c.withdrawn_at IS NULL
               WHERE e.id = $1 AND e.org_id = $2 AND e.status = 'active' AND e.attendance_method = 'face'
                 AND e.branch_id = $3 AND (e.site_id IS NULL OR e.site_id = $4)
                 AND EXISTS (SELECT 1 FROM wf_organisations o WHERE o.id = e.org_id AND COALESCE(o.settings->>'faceModel','sface-2021dec') = $5)`,
              [ev.employeeId, camera.org_id, camera.branch_id, siteId, model],
            )).rows.length > 0;
          if (ok) employeeId = ev.employeeId;
          else identity = 'unknown';
        } else if (identity === 'matched' || identity === 'uncertain') identity = 'unknown';

        const direction = camera.mode === 'monitoring' || camera.mode === 'inner' ? 'seen' : ev.direction;
        const window = branch.settings.duplicateWindowSec;
        const duplicate =
          direction !== 'seen' && employeeId && window > 0
            ? (await db.query(
                `SELECT 1 FROM wf_events WHERE employee_id = $1 AND site_id = $2 AND direction = $3 AND boundary = $4 AND NOT suppressed
                   AND occurred_at BETWEEN $5::timestamptz - make_interval(secs => $6) AND $5::timestamptz + make_interval(secs => $6) LIMIT 1`,
                [employeeId, siteId, direction, camera.boundary, at, window],
              )).rows.length > 0
            : false;

        const inserted = await db.query(
          `INSERT INTO wf_events (id, org_id, branch_id, site_id, camera_id, boundary, location_id, from_location_id, direction, occurred_at, source, person_type,
             employee_id, identity, score, person_score, track_id, review, suppressed, appearance, face_model)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'camera',$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) ON CONFLICT (id) DO NOTHING`,
          [ev.eventId, camera.org_id, camera.branch_id, siteId, ev.cameraId, camera.boundary, camera.location_id, camera.from_location_id, direction, at,
            employeeId && identity === 'matched' ? 'employee' : 'unknown', employeeId, identity, ev.score ?? null, ev.personScore, ev.trackId,
            identity === 'uncertain' && employeeId ? 'pending' : 'none', duplicate, compatible && this.deps.biometrics.allowed(branch.settings) ? validAppearance(ev.appearance) : null, ev.model ?? (ev.employeeId ? model : null)],
        );
        if (employeeId) {
          const date = await this.deps.attendance.workDate(employeeId, at, branch.timezone);
          touched.set(`${employeeId}|${date}`, { orgId: camera.org_id, date, employeeId });
        }
        ack.push(ev.eventId);
        if (inserted.rowCount && !duplicate && validAppearance(ev.appearance)) stored.push({ id: ev.eventId, orgId: camera.org_id, branchId: camera.branch_id });
        if (!inserted.rowCount || duplicate) continue;

        const base = { orgId: camera.org_id, branchId: camera.branch_id };
        const where = `${camera.name}, ${localHm(at, branch.timezone)}`;
        // Alerts are for things that just happened, not for a backlog arriving after an outage.
        if (age < 15 * 60_000 && direction !== 'seen') {
          orgForOccupancy = base;
          const unidentified = !employeeId && (identity === 'unknown' || identity === 'no_face');
          if (direction === 'in' && camera.boundary === 'premises') {
            if (unidentified) {
              alerts.push(() => this.deps.notify.notify({ ...base, type: 'unknownVisitor', severity: 'warning', title: 'Unidentified person entered', body: `${where}. Register the visitor or review the entry.`, dedupeKey: `unknown:${ev.cameraId}:${Math.floor(at.getTime() / 600_000)}` }));
            }
            const hm = localHm(at, branch.timezone);
            const { start, end } = branch.settings.businessHours;
            const open = start <= end ? hm >= start && hm < end : hm >= start || hm < end;
            if (!open) alerts.push(() => this.deps.notify.notify({ ...base, type: 'offHoursEntry', severity: 'warning', title: 'Entry outside business hours', body: where, dedupeKey: `offhours:${ev.cameraId}:${Math.floor(at.getTime() / 900_000)}` }));
          }
          if (camera.restricted && direction === 'in' && !employeeId) {
            alerts.push(() => this.deps.notify.notify({ ...base, type: 'restrictedZone', severity: 'critical', title: `Unverified person in restricted zone`, body: `${camera.location_name ?? 'Restricted zone'}: ${where}`, dedupeKey: `restricted:${camera.location_id}:${Math.floor(at.getTime() / 600_000)}` }));
          }
        }
      } catch (err) {
        // Not acknowledged: the edge sends it again.
        this.deps.log.warn({ siteId, err: (err as Error).message }, 'storing workforce event failed');
        const camera = cameras.get(ev.cameraId);
        if (camera) {
          void this.deps.notify.notify({ orgId: camera.org_id, branchId: camera.branch_id, type: 'processingFailure', severity: 'critical', title: 'Attendance processing failure', body: 'An observation from the edge could not be stored; it will be retried.', dedupeKey: `ingest:${siteId}:${Math.floor(this.deps.now().getTime() / 3600_000)}` });
        }
      }
    }

    // Faceless crossings may now be attributable to people recognised in this batch (or the reverse).
    try {
      for (const t of await this.linker.link(stored, orgs)) touched.set(`${t.employeeId}|${t.date}`, t);
    } catch (err) {
      this.deps.log.warn({ err: (err as Error).message }, 'appearance linking failed');
    }

    // One recomputation per organisation and date, however many people arrived in the batch.
    const groups = new Map<string, { orgId: string; date: string; ids: string[] }>();
    for (const t of touched.values()) {
      const key = `${t.orgId}|${t.date}`;
      const group = groups.get(key) ?? { orgId: t.orgId, date: t.date, ids: [] };
      group.ids.push(t.employeeId);
      groups.set(key, group);
    }
    for (const g of groups.values()) {
      try {
        const days = await this.deps.attendance.recompute(g.orgId, [g.date], g.ids);
        for (const d of days) {
          if (!d.late || !d.firstIn || d.date !== localDate(this.deps.now(), orgs.get(g.orgId)!.timezone)) continue;
          const emp = (await db.query('SELECT full_name, branch_id FROM wf_employees WHERE id = $1', [d.employeeId])).rows[0];
          alerts.push(() => this.deps.notify.notify({ orgId: g.orgId, branchId: emp.branch_id, type: 'lateArrival', severity: 'info', title: 'Late arrival', body: `${emp.full_name} arrived ${Math.round(d.lateSec / 60)} min after shift start.`, dedupeKey: `late:${d.employeeId}:${d.date}` }));
        }
      } catch (err) {
        // The periodic job recomputes again; the events themselves are stored.
        this.deps.log.warn({ err: (err as Error).message }, 'attendance recompute failed');
      }
    }
    for (const alert of alerts) await alert();
    if (orgForOccupancy) await this.checkOccupancyLimit(orgForOccupancy.orgId, orgForOccupancy.branchId).catch(() => undefined);
    return ack;
  }

  async checkOccupancyLimit(orgId: string, branchId: string): Promise<void> {
    const org = await loadOrg(this.deps.db, orgId);
    const branch = org.branches.get(branchId);
    if (!branch) return;
    const limit = branch.settings.occupancyLimit;
    const capacities = (await this.deps.db.query('SELECT id, name, site_id, capacity FROM wf_locations WHERE org_id = $1 AND capacity IS NOT NULL', [orgId])).rows;
    if (!limit && !capacities.length) return;
    const sites = await this.deps.occupancy.compute(orgId, [branchId], { org });
    const hour = Math.floor(this.deps.now().getTime() / 3600_000);
    const total = sites.reduce((n, s) => n + s.total, 0);
    if (limit && total > limit) {
      await this.deps.notify.notify({ orgId, branchId, type: 'occupancyLimit', severity: 'critical', title: 'Occupancy limit exceeded', body: `${branch.name}: ${total} people inside, limit ${limit}.`, dedupeKey: `occupancy:${branchId}:${hour}` });
    }
    for (const c of capacities) {
      const count = sites.find((s) => s.siteId === c.site_id)?.byLocation[c.id] ?? 0;
      if (count > c.capacity) {
        await this.deps.notify.notify({ orgId, branchId, type: 'occupancyLimit', severity: 'critical', title: 'Zone capacity exceeded', body: `${c.name}: ${count} people, capacity ${c.capacity}.`, dedupeKey: `capacity:${c.id}:${hour}` });
      }
    }
  }

  async health(siteId: string, raw: unknown): Promise<void> {
    const parsed = workforceHealthSchema.safeParse(raw);
    if (!parsed.success) return;
    const h = parsed.data as WorkforceHealth;
    const now = this.deps.now();
    await this.deps.db.query(
      `INSERT INTO wf_edge_health (site_id, reported_at, models, queued, dropped) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (site_id) DO UPDATE SET reported_at = EXCLUDED.reported_at, models = EXCLUDED.models, queued = EXCLUDED.queued, dropped = EXCLUDED.dropped`,
      [siteId, now, JSON.stringify(h.models), h.queued, h.dropped],
    );
    const cameras = await this.cameras(siteId);
    for (const c of h.cameras) {
      const camera = cameras.get(c.cameraId);
      if (!camera) continue;
      await this.deps.db.query(
        `INSERT INTO wf_camera_health (camera_id, reported_at, last_frame_at, frames_analysed, avg_ms, errors, last_error, people_in_view) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (camera_id) DO UPDATE SET reported_at = EXCLUDED.reported_at, last_frame_at = EXCLUDED.last_frame_at, frames_analysed = EXCLUDED.frames_analysed,
           avg_ms = EXCLUDED.avg_ms, errors = EXCLUDED.errors, last_error = EXCLUDED.last_error, people_in_view = EXCLUDED.people_in_view`,
        [c.cameraId, now, c.lastFrameAt, c.framesAnalysed, Math.round(c.avgInferenceMs), c.errors, c.lastError ?? null, c.peopleInView ?? null],
      );
      if (c.errors > 0 && c.framesAnalysed === 0) {
        await this.deps.notify.notify({ orgId: camera.org_id, branchId: camera.branch_id, type: 'aiFailure', severity: 'critical', title: 'AI inference failing', body: `${camera.name}: ${c.lastError ?? 'inference errors'}`, dedupeKey: `ai:${c.cameraId}:${Math.floor(now.getTime() / 3600_000)}` });
      }
    }
  }

  // ---------------- human review ----------------

  async review(access: Access, eventId: string, input: { action: 'confirm' | 'reject' | 'assign_employee' | 'assign_visit'; employeeId?: string | undefined; visitId?: string | undefined }): Promise<void> {
    const { db } = this.deps;
    const ev = (await db.query('SELECT * FROM wf_events WHERE id = $1 AND org_id = $2', [eventId, access.orgId])).rows[0];
    if (!ev || !inBranch(access, ev.branch_id)) throw notFound('event');
    const set = async (sql: string, params: unknown[]) => {
      await db.query(`UPDATE wf_events SET ${sql}, reviewed_by = $2, reviewed_at = $3 WHERE id = $1`, [eventId, access.user.id, this.deps.now(), ...params]);
    };
    const affected = new Set<string>(ev.employee_id ? [ev.employee_id] : []);

    if (input.action === 'confirm') {
      if (!ev.employee_id || ev.review !== 'pending') throw conflict('there is no suggested identity to confirm');
      await set("review = 'confirmed', person_type = 'employee'", []);
    } else if (input.action === 'reject') {
      await set("review = 'rejected', employee_id = NULL, visit_id = NULL, person_type = 'unknown', note = $4", [ev.employee_id ? 'identity rejected' : 'dismissed']);
    } else if (input.action === 'assign_employee') {
      const emp = (await db.query('SELECT id, branch_id FROM wf_employees WHERE id = $1 AND org_id = $2', [input.employeeId ?? null, access.orgId])).rows[0];
      if (!emp || !inBranch(access, emp.branch_id)) throw badRequest('unknown employee');
      affected.add(emp.id);
      await set("review = 'confirmed', employee_id = $4, visit_id = NULL, person_type = 'employee', identity = 'manual'", [emp.id]);
    } else {
      const visit = (await db.query('SELECT * FROM wf_visits WHERE id = $1 AND org_id = $2', [input.visitId ?? null, access.orgId])).rows[0];
      if (!visit || !inBranch(access, visit.branch_id)) throw badRequest('unknown visit');
      if (visit.status === 'pending_approval' || visit.status === 'rejected' || visit.status === 'cancelled') throw conflict('that visit is not approved');
      await set("review = 'confirmed', visit_id = $4, employee_id = NULL, person_type = $5, identity = 'manual'", [visit.id, personTypeFor(visit.category)]);
      // The camera crossing is the visit's arrival or departure.
      if (ev.direction === 'in') await db.query("UPDATE wf_visits SET status = 'checked_in', checked_in_at = $2 WHERE id = $1 AND status = 'approved'", [visit.id, ev.occurred_at]);
      if (ev.direction === 'out') await db.query("UPDATE wf_visits SET status = 'checked_out', checked_out_at = $2, close_reason = 'exit camera, verified' WHERE id = $1 AND status = 'checked_in'", [visit.id, ev.occurred_at]);
    }

    const org = await loadOrg(db, access.orgId);
    const timezone = org.branches.get(ev.branch_id)!.timezone;
    for (const employeeId of affected) {
      await this.deps.attendance.recompute(access.orgId, [await this.deps.attendance.workDate(employeeId, ev.occurred_at, timezone)], [employeeId]);
    }
  }
}
