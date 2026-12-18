/** Live occupancy per site from stored events, with an explicit statement of how fresh the data is. */
import type { Db } from '../../db/db.js';
import { loadOrg, iso, type OrgInfo } from './org.js';
import { replayOccupancy, type OccupancyEvent, type OccupancyResult, type PersonType } from './occupancy.js';
import { addDays, localDate, zonedToUtc } from './time.js';

/** A camera or edge that has not reported for this long is not considered live. */
export const STALE_MS = 2 * 60_000;

/**
 * live = every premises camera is delivering frames; degraded = some are not;
 * stale = none are (the numbers may be old); manual = the site has no premises cameras.
 */
export type Freshness = 'live' | 'degraded' | 'stale' | 'manual';

export interface CameraHealthDto {
  cameraId: string;
  name: string;
  siteId: string;
  mode: string;
  boundary: string;
  online: boolean;
  lastFrameAt: string | null;
  avgInferenceMs: number | null;
  errors: number;
  lastError: string | null;
  /** Tracks in view on the last health report (inside cameras). */
  peopleInView: number | null;
}

export interface SiteOccupancy extends Omit<OccupancyResult, 'peakAt' | 'people' | 'series'> {
  siteId: string;
  siteName: string;
  branchId: string;
  freshness: Freshness;
  lastUpdated: string | null;
  peakAt: string | null;
  people: { key: string; type: PersonType; name: string; locationId: string | null; since: string }[];
  series: { at: string; total: number }[];
  /** People in view of the site's online inside cameras; null when it has none. An estimate: two cameras can see the same person. */
  inView: { people: number; cameras: number; estimate: true } | null;
}

export class OccupancyService {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date,
  ) {}

  async cameraHealth(orgId: string, siteIds?: string[]): Promise<CameraHealthDto[]> {
    const { rows } = await this.db.query(
      `SELECT cam.id, cam.name, d.site_id, c.mode, c.boundary, h.reported_at, h.last_frame_at, h.avg_ms, h.errors, h.last_error, h.people_in_view
       FROM wf_camera_configs c JOIN cameras cam ON cam.id = c.camera_id JOIN devices d ON d.id = cam.device_id
       LEFT JOIN wf_camera_health h ON h.camera_id = cam.id
       WHERE c.org_id = $1 AND c.enabled AND cam.enabled AND ($2::uuid[] IS NULL OR d.site_id = ANY($2::uuid[])) ORDER BY cam.name`,
      [orgId, siteIds ?? null],
    );
    const cutoff = this.now().getTime() - STALE_MS;
    return rows.map((r) => ({
      cameraId: r.id,
      name: r.name,
      siteId: r.site_id,
      mode: r.mode,
      boundary: r.boundary,
      online: Boolean(r.last_frame_at && r.last_frame_at.getTime() >= cutoff && r.reported_at.getTime() >= cutoff),
      lastFrameAt: iso(r.last_frame_at),
      avgInferenceMs: r.avg_ms ?? null,
      errors: r.errors ?? 0,
      lastError: r.last_error ?? null,
      peopleInView: r.people_in_view ?? null,
    }));
  }

  private async sites(orgId: string, branchIds: string[] | null) {
    const { rows } = await this.db.query(
      `SELECT s.id, s.name, s.wf_branch_id AS branch_id FROM sites s JOIN wf_branches b ON b.id = s.wf_branch_id
       WHERE b.org_id = $1 AND ($2::uuid[] IS NULL OR b.id = ANY($2::uuid[])) ORDER BY b.name, s.name`,
      [orgId, branchIds],
    );
    return rows as { id: string; name: string; branch_id: string }[];
  }

  /** Occupancy now, or as it stood over one past local day when `date` is given. */
  async compute(orgId: string, branchIds: string[] | null, opts: { date?: string; sampleMinutes?: number; org?: OrgInfo } = {}): Promise<SiteOccupancy[]> {
    const org = opts.org ?? (await loadOrg(this.db, orgId));
    const sites = await this.sites(orgId, branchIds);
    if (!sites.length) return [];
    const siteIds = sites.map((s) => s.id);
    const realNow = this.now();

    const ranges = new Map(
      sites.map((s) => {
        const branch = org.branches.get(s.branch_id)!;
        const date = opts.date ?? localDate(realNow, branch.timezone);
        const dayStart = zonedToUtc(date, '00:00', branch.timezone);
        const dayEnd = zonedToUtc(addDays(date, 1), '00:00', branch.timezone);
        const now = dayEnd < realNow ? new Date(dayEnd.getTime() - 1) : realNow;
        const from = new Date(Math.min(dayStart.getTime(), now.getTime() - branch.settings.maxPresenceHours * 3600_000));
        return [s.id, { branch, date, dayStart, now, from }];
      }),
    );
    const from = new Date(Math.min(...[...ranges.values()].map((r) => r.from.getTime())));
    const to = new Date(Math.max(...[...ranges.values()].map((r) => r.now.getTime())));

    const [events, corrections, health, lastEvents] = await Promise.all([
      this.db.query(
        `SELECT e.site_id, e.occurred_at, e.direction, e.boundary, e.location_id, e.from_location_id, e.person_type, e.source, e.review,
                e.employee_id, e.visit_id, emp.full_name AS employee_name, v.full_name AS visitor_name
         FROM wf_events e LEFT JOIN wf_employees emp ON emp.id = e.employee_id LEFT JOIN wf_visits v ON v.id = e.visit_id
         WHERE e.org_id = $1 AND e.site_id = ANY($2::uuid[]) AND e.occurred_at >= $3 AND e.occurred_at <= $4
           AND NOT e.suppressed AND e.direction <> 'seen' ORDER BY e.occurred_at`,
        [orgId, siteIds, from, to],
      ),
      this.db.query('SELECT site_id, at, unknown_count FROM wf_occupancy_corrections WHERE org_id = $1 AND at >= $2 AND at <= $3 ORDER BY at', [orgId, from, to]),
      this.cameraHealth(orgId, siteIds),
      this.db.query('SELECT site_id, max(received_at) AS at FROM wf_events WHERE org_id = $1 AND received_at >= $2 GROUP BY site_id', [orgId, from]),
    ]);

    const names = new Map<string, string>();
    return sites.map((site) => {
      const r = ranges.get(site.id)!;
      const list: OccupancyEvent[] = [];
      for (const e of events.rows) {
        if (e.site_id !== site.id || e.occurred_at < r.from || e.occurred_at > r.now) continue;
        const trusted = e.review !== 'pending' && e.review !== 'rejected';
        const personKey = !trusted ? null : e.employee_id ? `e:${e.employee_id}` : e.visit_id ? `v:${e.visit_id}` : null;
        if (personKey) names.set(personKey, e.employee_name ?? e.visitor_name ?? 'Unnamed');
        // A rejected recognition was still a person crossing the line.
        list.push({
          at: e.occurred_at,
          direction: e.direction,
          boundary: e.boundary,
          locationId: e.location_id,
          fromLocationId: e.from_location_id,
          personType: personKey ? e.person_type : 'unknown',
          personKey,
          camera: e.source === 'camera',
        });
      }
      const resets: Date[] = [];
      for (let d = localDate(r.from, r.branch.timezone); d <= r.date; d = addDays(d, 1)) {
        const at = zonedToUtc(d, r.branch.settings.occupancyResetTime, r.branch.timezone);
        if (at >= r.from && at <= r.now) resets.push(at);
      }
      const sampleAt: Date[] = [];
      if (opts.sampleMinutes) {
        for (let t = r.dayStart.getTime(); t <= r.now.getTime(); t += opts.sampleMinutes * 60_000) sampleAt.push(new Date(t));
        // The series always ends at "now", or arrivals since the last half hour would be invisible.
        if (sampleAt.at(-1)?.getTime() !== r.now.getTime()) sampleAt.push(r.now);
      }

      const result = replayOccupancy({
        events: list,
        corrections: corrections.rows.filter((c) => c.site_id === site.id).map((c) => ({ at: c.at, unknownCount: c.unknown_count })),
        resets,
        now: r.now,
        countSince: r.dayStart,
        maxPresenceHours: r.branch.settings.maxPresenceHours,
        sampleAt,
      });

      const cams = health.filter((h) => h.siteId === site.id && h.boundary === 'premises' && h.mode !== 'monitoring' && h.mode !== 'inner');
      const online = cams.filter((c) => c.online).length;
      const freshness: Freshness = !cams.length ? 'manual' : online === cams.length ? 'live' : online ? 'degraded' : 'stale';
      const updated = [lastEvents.rows.find((x) => x.site_id === site.id)?.at, ...cams.map((c) => (c.lastFrameAt ? new Date(c.lastFrameAt) : null))]
        .filter((d): d is Date => Boolean(d))
        .sort((a, b) => b.getTime() - a.getTime())[0];

      const inner = health.filter((h) => h.siteId === site.id && h.boundary === 'premises' && h.mode === 'inner');
      const innerOnline = inner.filter((c) => c.online);
      const inView = inner.length ? { people: innerOnline.reduce((n, c) => n + (c.peopleInView ?? 0), 0), cameras: innerOnline.length, estimate: true as const } : null;

      return {
        ...result,
        inView,
        siteId: site.id,
        siteName: site.name,
        branchId: site.branch_id,
        freshness,
        lastUpdated: iso(updated),
        peakAt: iso(result.peakAt),
        people: result.people.map((p) => ({ key: p.key, type: p.type, name: names.get(p.key) ?? 'Unnamed', locationId: p.locationId, since: p.since.toISOString() })),
        series: result.series.map((s) => ({ at: s.at.toISOString(), total: s.total })),
      };
    });
  }

  /** Sum across sites; the peak is of the summed series so two sites' separate peaks are not added together. */
  static totals(sites: SiteOccupancy[]) {
    const sum = (k: 'total' | 'employees' | 'visitors' | 'contractors' | 'unknown' | 'entries' | 'exits' | 'unattributedExits') => sites.reduce((n, s) => n + s[k], 0);
    const merged = new Map<string, number>();
    for (const s of sites) for (const p of s.series) merged.set(p.at, (merged.get(p.at) ?? 0) + p.total);
    const peak = Math.max(0, sum('total'), ...(merged.size ? merged.values() : sites.length === 1 ? [sites[0]!.peak] : []), ...(sites.length === 1 ? [sites[0]!.peak] : []));
    const order: Freshness[] = ['stale', 'degraded', 'manual', 'live'];
    const freshness = sites.length ? order.find((f) => sites.some((s) => s.freshness === f))! : 'manual';
    return {
      total: sum('total'),
      employees: sum('employees'),
      visitors: sum('visitors'),
      contractors: sum('contractors'),
      unknown: sum('unknown'),
      unattributedExits: sum('unattributedExits'),
      entries: sum('entries'),
      exits: sum('exits'),
      peak,
      inView: sites.some((s) => s.inView) ? { people: sites.reduce((n, s) => n + (s.inView?.people ?? 0), 0), estimate: true as const } : null,
      freshness,
      lastUpdated: sites.map((s) => s.lastUpdated).filter((x): x is string => Boolean(x)).sort().pop() ?? null,
    };
  }

  async snapshot(orgId: string): Promise<SiteOccupancy[]> {
    const sites = await this.compute(orgId, null);
    const at = this.now();
    for (const s of sites) {
      await this.db.query(
        `INSERT INTO wf_occupancy_snapshots (org_id, branch_id, site_id, at, total, employees, visitors, contractors, unknown, freshness)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [orgId, s.branchId, s.siteId, at, s.total, s.employees, s.visitors, s.contractors, s.unknown, s.freshness],
      );
    }
    return sites;
  }
}
