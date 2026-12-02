import type { Db, Queryable } from '../../db/db.js';
import { badRequest, notFound } from '../../lib/errors.js';
import type { AlertRule, RuleInput } from './types.js';

const CACHE_MS = 30_000;

/** Rules seeded for every new site (mirrors migration 004). `person after hours` stays off until an admin enables it. */
export const DEFAULT_RULES: RuleInput[] = [
  { name: 'Camera tampered', enabled: true, source: 'device', cameraIds: null, eventKinds: ['tamper'], objectTypes: [], geometry: null, minDwellSec: 0, schedule: { windows: [] }, severity: 'critical', cooldownSec: 300, notify: true },
  { name: 'Video lost', enabled: true, source: 'device', cameraIds: null, eventKinds: ['video_loss'], objectTypes: [], geometry: null, minDwellSec: 0, schedule: { windows: [] }, severity: 'critical', cooldownSec: 300, notify: true },
  { name: 'Recorder storage problem', enabled: true, source: 'device', cameraIds: null, eventKinds: ['storage'], objectTypes: [], geometry: null, minDwellSec: 0, schedule: { windows: [] }, severity: 'critical', cooldownSec: 3600, notify: true },
  {
    name: 'Person after hours',
    enabled: false,
    source: 'device',
    cameraIds: null,
    eventKinds: ['person', 'intrusion', 'line_crossing'],
    objectTypes: ['Human'],
    geometry: null,
    minDwellSec: 0,
    schedule: { windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: '22:00', end: '06:00' }] },
    severity: 'warning',
    cooldownSec: 120,
    notify: true,
  },
];

function rowToRule(r: any): AlertRule {
  return {
    id: r.id,
    siteId: r.site_id,
    name: r.name,
    enabled: r.enabled,
    source: r.source,
    cameraIds: r.camera_ids ?? null,
    eventKinds: r.event_kinds,
    objectTypes: r.object_types,
    geometry: r.geometry ?? null,
    minDwellSec: r.min_dwell_sec,
    schedule: r.schedule,
    severity: r.severity,
    cooldownSec: r.cooldown_sec,
    notify: r.notify,
  };
}

/** Alert rule storage with a short-lived per-site cache for the hot event path. */
export class RuleService {
  private cache = new Map<string, { at: number; rules: AlertRule[] }>();
  /** Fired after every rule change (analytics config push in Task 6 hooks here). */
  onChange?: (siteId: string) => void;

  constructor(private readonly db: Db) {}

  invalidate(siteId?: string): void {
    if (siteId) this.cache.delete(siteId);
    else this.cache.clear();
  }

  /** Enabled-or-not rules of a site, cached for 30 s (invalidated on every change made through this service). */
  async forSite(siteId: string): Promise<AlertRule[]> {
    const hit = this.cache.get(siteId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.rules;
    const rules = await this.list(siteId);
    this.cache.set(siteId, { at: Date.now(), rules });
    return rules;
  }

  async list(siteId: string): Promise<AlertRule[]> {
    const { rows } = await this.db.query('SELECT * FROM alert_rules WHERE site_id = $1 ORDER BY created_at, name', [siteId]);
    return rows.map(rowToRule);
  }

  async get(siteId: string, id: string): Promise<AlertRule> {
    const { rows } = await this.db.query('SELECT * FROM alert_rules WHERE site_id = $1 AND id = $2', [siteId, id]);
    if (!rows[0]) throw notFound('rule');
    return rowToRule(rows[0]);
  }

  /** All enabled analytics rules across sites (edge analytics config, Task 6). */
  async analyticsRules(siteId: string): Promise<AlertRule[]> {
    return (await this.forSite(siteId)).filter((r) => r.enabled && r.source === 'analytics');
  }

  private async assertCameras(db: Queryable, siteId: string, cameraIds: string[] | null): Promise<void> {
    if (!cameraIds?.length) return;
    const { rows } = await db.query('SELECT c.id FROM cameras c JOIN devices d ON d.id = c.device_id WHERE d.site_id = $1 AND c.id = ANY($2::uuid[])', [siteId, cameraIds]);
    if (rows.length !== new Set(cameraIds).size) throw badRequest('cameraIds must be cameras of this site');
  }

  async create(siteId: string, input: RuleInput): Promise<AlertRule> {
    const site = await this.db.query('SELECT 1 FROM sites WHERE id = $1', [siteId]);
    if (!site.rows[0]) throw notFound('site');
    await this.assertCameras(this.db, siteId, input.cameraIds);
    const { rows } = await this.db.query(
      `INSERT INTO alert_rules (site_id, name, enabled, source, camera_ids, event_kinds, object_types, geometry, min_dwell_sec, schedule, severity, cooldown_sec, notify)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [siteId, input.name, input.enabled, input.source, input.cameraIds, input.eventKinds, input.objectTypes, input.geometry ? JSON.stringify(input.geometry) : null, input.minDwellSec, JSON.stringify(input.schedule), input.severity, input.cooldownSec, input.notify],
    );
    this.invalidate(siteId);
    this.onChange?.(siteId);
    return rowToRule(rows[0]);
  }

  async update(siteId: string, id: string, patch: Partial<RuleInput>): Promise<AlertRule> {
    const current = await this.get(siteId, id);
    const next: RuleInput = { ...current, ...patch };
    await this.assertCameras(this.db, siteId, next.cameraIds);
    const { rows } = await this.db.query(
      `UPDATE alert_rules SET name=$3, enabled=$4, source=$5, camera_ids=$6, event_kinds=$7, object_types=$8, geometry=$9, min_dwell_sec=$10,
         schedule=$11, severity=$12, cooldown_sec=$13, notify=$14, updated_at=now() WHERE site_id=$1 AND id=$2 RETURNING *`,
      [siteId, id, next.name, next.enabled, next.source, next.cameraIds, next.eventKinds, next.objectTypes, next.geometry ? JSON.stringify(next.geometry) : null, next.minDwellSec, JSON.stringify(next.schedule), next.severity, next.cooldownSec, next.notify],
    );
    this.invalidate(siteId);
    this.onChange?.(siteId);
    return rowToRule(rows[0]);
  }

  async remove(siteId: string, id: string): Promise<void> {
    const { rowCount } = await this.db.query('DELETE FROM alert_rules WHERE site_id = $1 AND id = $2', [siteId, id]);
    if (!rowCount) throw notFound('rule');
    this.invalidate(siteId);
    this.onChange?.(siteId);
  }

  /** Seed the default rules for a freshly created site. */
  async seedDefaults(siteId: string): Promise<void> {
    for (const r of DEFAULT_RULES) await this.create(siteId, r);
  }
}
