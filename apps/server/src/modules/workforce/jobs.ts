/** Periodic work: health monitoring, day finalisation, occupancy snapshots, daily summaries and retention. */
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../../db/db.js';
import { audit } from '../auth/auth-service.js';
import type { AttendanceService } from './attendance-service.js';
import type { NotifyService } from './notify-service.js';
import { STALE_MS, type OccupancyService } from './occupancy-service.js';
import { loadOrg, orgIds, type OrgInfo } from './org.js';
import { toCsv } from './tabular.js';
import { ReportService } from './report-service.js';
import { addDays, localDate, localHm } from './time.js';

const TICK_MS = 60_000;
const EVERY_5_MIN = 5 * 60_000;

export class WorkforceJobs {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private lastHeavy = 0;
  private lastPurge = 0;
  private readonly startedAt: number;

  constructor(
    private readonly deps: {
      db: Db;
      attendance: AttendanceService;
      occupancy: OccupancyService;
      reports: ReportService;
      notify: NotifyService;
      log: FastifyBaseLogger;
      now: () => Date;
      /** Resumes an unfinished face re-computation (edge was offline, or the server restarted). */
      faceReembed?: { resume(orgId?: string): Promise<void> };
      /** Keeps face groups tidy after retention: recount and merge. */
      faceLearning?: { pruneEmployeeSamples(orgId: string): Promise<number>; pruneLabelledGroups(orgId: string): Promise<number>; refreshOrg(orgId: string): Promise<void>; mergeGroups(orgId: string): Promise<number> };
    },
  ) {
    this.startedAt = deps.now().getTime();
  }

  start(): void {
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const now = this.deps.now().getTime();
    try {
      const heavy = now - this.lastHeavy >= EVERY_5_MIN;
      const purge = now - this.lastPurge >= 6 * 3600_000;
      for (const orgId of await orgIds(this.deps.db)) {
        const step = async (name: string, fn: () => Promise<unknown>) => {
          try {
            await fn();
          } catch (err) {
            this.deps.log.warn({ orgId, job: name, err: (err as Error).message }, 'workforce job failed');
            await this.deps.notify.notify({ orgId, branchId: null, type: 'processingFailure', severity: 'critical', title: 'Attendance processing failure', body: `The ${name} job failed. Check the server log.`, dedupeKey: `job:${name}:${Math.floor(now / 3600_000)}` });
          }
        };
        const org = await loadOrg(this.deps.db, orgId);
        await step('face model re-computation', () => this.deps.faceReembed?.resume(orgId) ?? Promise.resolve());
        await step('camera monitoring', () => this.monitor(org));
        await step('daily summary', () => this.summaries(org));
        if (heavy) {
          await step('attendance', () => this.finalise(org));
          await step('visitor monitoring', () => this.overstays(org));
          await step('occupancy snapshot', () => this.deps.occupancy.snapshot(orgId));
        }
        if (purge) await step('retention', () => this.purge(org));
      }
      if (heavy) this.lastHeavy = now;
      if (purge) this.lastPurge = now;
    } catch (err) {
      this.deps.log.warn({ err: (err as Error).message }, 'workforce jobs failed');
    } finally {
      this.running = false;
    }
  }

  /** Open and close coverage gaps for premises cameras, and alert on cameras or edges going quiet. */
  async monitor(org: OrgInfo): Promise<void> {
    const now = this.deps.now();
    // Give agents time to report after a server restart.
    if (now.getTime() - this.startedAt < STALE_MS) return;
    const cameras = await this.deps.occupancy.cameraHealth(org.id);
    const { rows: sites } = await this.deps.db.query(
      `SELECT s.id, s.name, s.mode, s.wf_branch_id AS branch_id, h.reported_at FROM sites s JOIN wf_branches b ON b.id = s.wf_branch_id
       LEFT JOIN wf_edge_health h ON h.site_id = s.id WHERE b.org_id = $1`,
      [org.id],
    );
    const hour = Math.floor(now.getTime() / 3600_000);
    for (const site of sites) {
      const mine = cameras.filter((c) => c.siteId === site.id);
      if (!mine.length || site.mode !== 'edge') continue;
      const edgeDown = !site.reported_at || now.getTime() - site.reported_at.getTime() > STALE_MS;
      if (edgeDown) {
        await this.deps.notify.notify({ orgId: org.id, branchId: site.branch_id, type: 'edgeOffline', severity: 'critical', title: 'Edge agent offline', body: `${site.name} is not reporting; attendance and occupancy there are not live.`, dedupeKey: `edge:${site.id}:${hour}` });
      }
      for (const c of mine) {
        if (c.online) {
          await this.deps.db.query('UPDATE wf_coverage_gaps SET to_at = $2 WHERE camera_id = $1 AND to_at IS NULL', [c.cameraId, now]);
          continue;
        }
        if (c.boundary === 'premises' && c.mode !== 'monitoring' && c.mode !== 'inner') {
          const since = c.lastFrameAt ? new Date(c.lastFrameAt) : new Date(now.getTime() - STALE_MS);
          await this.deps.db.query('INSERT INTO wf_coverage_gaps (site_id, camera_id, from_at, reason) VALUES ($1,$2,$3,$4) ON CONFLICT (camera_id) WHERE to_at IS NULL DO NOTHING', [site.id, c.cameraId, since, edgeDown ? 'edge offline' : 'no frames']);
        }
        if (!edgeDown) {
          await this.deps.notify.notify({ orgId: org.id, branchId: site.branch_id, type: 'cameraOffline', severity: 'warning', title: 'Attendance camera offline', body: `${c.name} (${site.name}) is not delivering frames.`, dedupeKey: `camera:${c.cameraId}:${hour}` });
        }
      }
    }
  }

  /** Recompute today and yesterday so open days close, absences settle and missing checkouts are flagged. */
  async finalise(org: OrgInfo): Promise<void> {
    const now = this.deps.now();
    const today = localDate(now, org.timezone);
    const days = await this.deps.attendance.recompute(org.id, [addDays(today, -1), today]);
    const missing = days.filter((d) => d.closed && d.flags.includes('missing_checkout'));
    if (!missing.length) return;
    const { rows } = await this.deps.db.query('SELECT id, full_name, branch_id FROM wf_employees WHERE id = ANY($1::uuid[])', [missing.map((d) => d.employeeId)]);
    for (const d of missing) {
      const e = rows.find((r) => r.id === d.employeeId);
      if (e) await this.deps.notify.notify({ orgId: org.id, branchId: e.branch_id, type: 'missingCheckout', severity: 'info', title: 'Missing checkout', body: `${e.full_name} has no recorded exit for ${d.date}.`, dedupeKey: `checkout:${d.employeeId}:${d.date}` });
    }
  }

  async overstays(org: OrgInfo): Promise<void> {
    const { rows } = await this.deps.db.query(
      `SELECT id, branch_id, full_name, expected_min FROM wf_visits WHERE org_id = $1 AND status = 'checked_in' AND checked_in_at + make_interval(mins => expected_min) < $2`,
      [org.id, this.deps.now()],
    );
    for (const v of rows) {
      await this.deps.notify.notify({ orgId: org.id, branchId: v.branch_id, type: 'visitorOverstay', severity: 'warning', title: 'Visitor overstaying', body: `${v.full_name} is still checked in after the expected ${v.expected_min} minutes.`, dedupeKey: `overstay:${v.id}` });
    }
  }

  /** Once per day per branch (and once for the whole organisation), at the configured local time. */
  async summaries(org: OrgInfo): Promise<void> {
    const now = this.deps.now();
    const targets = [
      { branchId: null as string | null, timezone: org.timezone, time: org.settings.summaryTime },
      ...[...org.branches.values()].map((b) => ({ branchId: b.id as string | null, timezone: b.timezone, time: b.settings.summaryTime })),
    ];
    for (const t of targets) {
      if (!t.time || localHm(now, t.timezone) < t.time) continue;
      const date = localDate(now, t.timezone);
      // Keyed on the notification: a report someone generated by hand earlier must not swallow the scheduled one.
      const done = await this.deps.db.query('SELECT 1 FROM wf_notifications WHERE org_id = $1 AND dedupe_key = $2', [org.id, `summary:${t.branchId ?? 'org'}:${date}`]);
      if (done.rows.length) continue;
      const report = await this.deps.reports.generate(org.id, t.branchId, date);
      await this.deps.notify.notify({
        orgId: org.id,
        branchId: t.branchId,
        type: 'dailySummary',
        severity: 'info',
        title: `Daily summary: ${report.data.scope}, ${date}`,
        body: report.summary,
        dedupeKey: `summary:${t.branchId ?? 'org'}:${date}`,
        email: { attachments: [{ filename: `summary-${date}.csv`, content: toCsv(ReportService.reportRows(report.data)) }] },
      });
    }
  }

  /** Delete or anonymise what is past its retention period, and any template without active consent. */
  async purge(org: OrgInfo): Promise<void> {
    const { db } = this.deps;
    const r = org.settings.retention;
    const ago = (days: number) => new Date(this.deps.now().getTime() - days * 86_400_000);
    const run = async (sql: string, params: unknown[]) => (await db.query(sql, params)).rowCount ?? 0;
    const removed = {
      unidentified: await run('DELETE FROM wf_events WHERE org_id = $1 AND employee_id IS NULL AND visit_id IS NULL AND occurred_at < $2', [org.id, ago(r.unidentifiedDays)]),
      events: await run('DELETE FROM wf_events WHERE org_id = $1 AND occurred_at < $2', [org.id, ago(r.eventsDays)]),
      visits: await run(
        `UPDATE wf_visits SET full_name = 'Removed visitor', phone = NULL, company = NULL, purpose = NULL, anonymised_at = now(),
           status = CASE WHEN status IN ('pending_approval', 'approved') THEN 'cancelled' ELSE status END
         WHERE org_id = $1 AND anonymised_at IS NULL AND status <> 'checked_in' AND created_at < $2`,
        [org.id, ago(r.visitorDays)],
      ),
      notifications: await run('DELETE FROM wf_notifications WHERE org_id = $1 AND created_at < $2', [org.id, ago(r.notificationsDays)]),
      reports: await run('DELETE FROM wf_reports WHERE org_id = $1 AND generated_at < $2', [org.id, ago(r.reportsDays)]),
      faces: await run(`DELETE FROM wf_face_samples WHERE org_id = $1 AND (employee_id IS NULL OR status <> 'confirmed') AND captured_at < $2
         AND (cluster_id IS NULL OR NOT EXISTS (SELECT 1 FROM wf_face_clusters k WHERE k.id = cluster_id AND k.label IS NOT NULL))`, [org.id, ago(r.facesDays)]),
      snapshots: await run('DELETE FROM wf_occupancy_snapshots WHERE org_id = $1 AND at < $2', [org.id, ago(r.eventsDays)]),
      templates: await run(
        `DELETE FROM wf_face_templates t USING wf_employees e WHERE t.employee_id = e.id AND e.org_id = $1 AND
           (e.status <> 'active' OR NOT EXISTS (SELECT 1 FROM wf_consents c WHERE c.id = t.consent_id AND c.withdrawn_at IS NULL))`,
        [org.id],
      ),      employeeFaces: await run(
        `DELETE FROM wf_face_samples s USING wf_employees e WHERE s.employee_id = e.id AND e.org_id = $1 AND
           (e.status <> 'active' OR NOT EXISTS (SELECT 1 FROM wf_consents c WHERE c.employee_id = e.id AND c.withdrawn_at IS NULL))`,
        [org.id],
      ),
      faceGroups: await run('DELETE FROM wf_face_clusters k WHERE k.org_id = $1 AND NOT EXISTS (SELECT 1 FROM wf_face_samples s WHERE s.cluster_id = k.id) AND k.label IS NULL', [org.id]),
    };
    await this.deps.faceLearning?.pruneEmployeeSamples(org.id);
    await this.deps.faceLearning?.pruneLabelledGroups(org.id);
    await this.deps.faceLearning?.refreshOrg(org.id);
    await this.deps.faceLearning?.mergeGroups(org.id);
    await run('DELETE FROM wf_coverage_gaps g USING sites s, wf_branches b WHERE g.site_id = s.id AND s.wf_branch_id = b.id AND b.org_id = $1 AND g.to_at < $2', [org.id, ago(r.eventsDays)]);
    if (Object.values(removed).some(Boolean)) await audit(db, { action: 'wf.retention', target: org.id, detail: removed });
  }
}
