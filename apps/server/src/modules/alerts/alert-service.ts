import { EventEmitter } from 'node:events';
import type { Db } from '../../db/db.js';
import { sha256 } from '../../lib/crypto.js';
import { conflict, notFound } from '../../lib/errors.js';
import type { AuthUser, PermissionService } from '../auth/auth-service.js';
import type { AlertStatus, Severity } from './types.js';

export interface AlertDto {
  id: string;
  siteId: string;
  cameraId: string | null;
  cameraName: string | null;
  deviceId: string | null;
  deviceName: string | null;
  ruleId: string | null;
  ruleName: string | null;
  source: 'device' | 'analytics';
  kind: string;
  severity: Severity;
  title: string;
  detail: Record<string, unknown> | null;
  /** Storage/login events concern the recorder, not a camera: admins only. */
  deviceLevel: boolean;
  startedAt: string;
  lastAt: string;
  count: number;
  status: AlertStatus;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  resolvedBy: string | null;
  resolvedAt: string | null;
  hasSnapshot: boolean;
}

/**
 * Emitted on `AlertService` for every alert change. This is THE hook for notifiers (Web Push, Task 5):
 * `alerts.on('alert', (e) => ...)`. Push only when `e.notify` is true (a brand-new alert whose rule has
 * notify enabled); repeats inside the cooldown arrive as `type: 'updated'` with `reason: 'repeat'`, `notify: false`.
 */
export interface AlertEvent {
  type: 'created' | 'updated';
  reason: 'new' | 'repeat' | 'ack' | 'resolve';
  alert: AlertDto;
  notify: boolean;
}

export interface RaiseInput {
  siteId: string;
  cameraId: string | null;
  deviceId: string | null;
  deviceLevel: boolean;
  source: 'device' | 'analytics';
  kind: string;
  title: string;
  detail: Record<string, unknown> | null;
  rule: { id: string; severity: Severity; cooldownSec: number; notify: boolean };
  /** Fetch a still only when a new alert is actually created (never for repeats). Must resolve within its own timeout. */
  snapshot: () => Promise<Buffer | null>;
}

export interface AlertFilters {
  siteId?: string | undefined;
  cameraId?: string | undefined;
  severity?: Severity | undefined;
  status?: AlertStatus | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
}

const SELECT = `
  SELECT a.id, a.site_id, a.camera_id, a.device_id, a.rule_id, a.device_level, a.source, a.kind, a.severity, a.title, a.detail,
         a.count, a.status, a.acknowledged_at, a.resolved_at, (a.snapshot IS NOT NULL) AS has_snapshot,
         to_char(a.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS started_raw,
         to_char(a.last_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_raw,
         c.name AS camera_name, d.name AS device_name, r.name AS rule_name, ua.username AS ack_by, ur.username AS resolved_by
  FROM alerts a
  LEFT JOIN cameras c ON c.id = a.camera_id
  LEFT JOIN devices d ON d.id = a.device_id
  LEFT JOIN alert_rules r ON r.id = a.rule_id
  LEFT JOIN users ua ON ua.id = a.acknowledged_by
  LEFT JOIN users ur ON ur.id = a.resolved_by`;

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

function rowToAlert(r: any): AlertDto {
  return {
    id: r.id,
    siteId: r.site_id,
    cameraId: r.camera_id,
    cameraName: r.camera_name,
    deviceId: r.device_id,
    deviceName: r.device_name,
    ruleId: r.rule_id,
    ruleName: r.rule_name,
    source: r.source,
    kind: r.kind,
    severity: r.severity,
    title: r.title,
    detail: r.detail,
    deviceLevel: r.device_level,
    startedAt: r.started_raw,
    lastAt: r.last_raw,
    count: r.count,
    status: r.status,
    acknowledgedBy: r.ack_by,
    acknowledgedAt: iso(r.acknowledged_at),
    resolvedBy: r.resolved_by,
    resolvedAt: iso(r.resolved_at),
    hasSnapshot: r.has_snapshot,
  };
}

export function encodeCursor(startedRaw: string, id: string): string {
  return Buffer.from(`${startedRaw}|${id}`).toString('base64url');
}
export function decodeCursor(cursor: string): { startedRaw: string; id: string } | null {
  const m = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)\|([0-9a-f-]{36})$/.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  return m ? { startedRaw: m[1]!, id: m[2]! } : null;
}

export class AlertService extends EventEmitter {
  /** Serializes the cooldown check + insert per (rule, camera/device) so concurrent events cannot double-create. */
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly db: Db,
    private readonly permissions: PermissionService,
  ) {
    super();
    this.setMaxListeners(0);
  }

  override on(event: 'alert', listener: (e: AlertEvent) => void): this {
    return super.on(event, listener);
  }
  override off(event: 'alert', listener: (e: AlertEvent) => void): this {
    return super.off(event, listener);
  }

  // ---- SSE stream registry (so logout can cut the stream immediately) ----
  private readonly streams = new Map<string, Set<() => void>>();

  /** Register a stream's close function for a session token; returns the unregister function. */
  registerStream(sessionToken: string, close: () => void): () => void {
    const key = sha256(sessionToken);
    const set = this.streams.get(key) ?? new Set();
    set.add(close);
    this.streams.set(key, set);
    return () => {
      set.delete(close);
      if (!set.size) this.streams.delete(key);
    };
  }

  closeStreamsForSession(sessionToken: string): void {
    for (const close of [...(this.streams.get(sha256(sessionToken)) ?? [])]) close();
  }

  closeAllStreams(): void {
    for (const set of [...this.streams.values()]) for (const close of [...set]) close();
  }

  private publish(e: AlertEvent): void {
    for (const l of this.listeners('alert')) {
      try {
        (l as (e: AlertEvent) => void)(e);
      } catch {
        /* a failing subscriber must not break alerting */
      }
    }
  }

  private serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.locks.set(key, next);
    void next.finally(() => {
      if (this.locks.get(key) === next) this.locks.delete(key);
    }).catch(() => undefined);
    return next;
  }

  /**
   * Create an alert, or bump the one for this (rule, camera) while inside the rule's cooldown.
   * The cooldown window is fixed from the alert's start (not sliding on last_at): continuous activity
   * yields one alert + notification per cooldown period instead of a single alert that never ends.
   */
  async raise(input: RaiseInput): Promise<{ alert: AlertDto; created: boolean }> {
    const key = `${input.rule.id}|${input.cameraId ?? ''}|${input.cameraId ? '' : (input.deviceId ?? '')}`;
    return this.serialize(key, async () => {
      if (input.rule.cooldownSec > 0) {
        const { rows } = await this.db.query(
          `UPDATE alerts SET count = count + 1, last_at = now()
           WHERE id = (SELECT id FROM alerts WHERE rule_id = $1 AND camera_id IS NOT DISTINCT FROM $2 AND ($3::uuid IS NULL OR device_id = $3::uuid)
                         AND started_at > now() - make_interval(secs => $4) ORDER BY started_at DESC LIMIT 1)
           RETURNING id`,
          [input.rule.id, input.cameraId, input.cameraId ? null : input.deviceId, input.rule.cooldownSec],
        );
        if (rows[0]) {
          const alert = await this.getDto(rows[0].id);
          this.publish({ type: 'updated', reason: 'repeat', alert, notify: false });
          return { alert, created: false };
        }
      }
      const snapshot = await input.snapshot().catch(() => null);
      const { rows } = await this.db.query(
        `INSERT INTO alerts (site_id, camera_id, device_id, rule_id, device_level, source, kind, severity, title, detail, snapshot)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [input.siteId, input.cameraId, input.deviceId, input.rule.id, input.deviceLevel, input.source, input.kind, input.rule.severity, input.title.slice(0, 300), input.detail ? JSON.stringify(input.detail) : null, snapshot],
      );
      const alert = await this.getDto(rows[0].id);
      this.publish({ type: 'created', reason: 'new', alert, notify: input.rule.notify });
      return { alert, created: true };
    });
  }

  private async getDto(id: string): Promise<AlertDto> {
    const { rows } = await this.db.query(`${SELECT} WHERE a.id = $1`, [id]);
    if (!rows[0]) throw notFound('alert');
    return rowToAlert(rows[0]);
  }

  /** May this user see this alert? Admins: all. Others: camera alerts for cameras they may watch live. */
  async canView(user: AuthUser, alert: Pick<AlertDto, 'cameraId' | 'deviceLevel'>): Promise<boolean> {
    if (user.role === 'admin') return true;
    if (alert.deviceLevel || !alert.cameraId) return false;
    return this.permissions.canAccessCamera(user, alert.cameraId, 'live');
  }

  /** SQL predicate (+ params) limiting alert rows to what the user may see. */
  private async scope(user: AuthUser, params: unknown[]): Promise<string> {
    if (user.role === 'admin') return 'true';
    const ids = await this.permissions.liveCameraIds(user);
    if (ids === null) return 'a.camera_id IS NOT NULL AND NOT a.device_level';
    params.push(ids);
    return `a.camera_id = ANY($${params.length}::uuid[]) AND NOT a.device_level`;
  }

  async list(user: AuthUser, filters: AlertFilters, opts: { limit: number; cursor?: string | undefined }): Promise<{ alerts: AlertDto[]; nextCursor: string | null }> {
    const params: unknown[] = [];
    const where: string[] = [await this.scope(user, params)];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replace('?', `$${params.length}`));
    };
    if (filters.siteId) add('a.site_id = ?', filters.siteId);
    if (filters.cameraId) add('a.camera_id = ?', filters.cameraId);
    if (filters.severity) add('a.severity = ?', filters.severity);
    if (filters.status) add('a.status = ?', filters.status);
    if (filters.from) add('a.started_at >= ?', filters.from);
    if (filters.to) add('a.started_at < ?', filters.to);
    if (opts.cursor) {
      const c = decodeCursor(opts.cursor);
      if (!c) throw conflict('invalid cursor');
      params.push(c.startedRaw, c.id);
      where.push(`(a.started_at, a.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
    }
    params.push(opts.limit + 1);
    const { rows } = await this.db.query(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY a.started_at DESC, a.id DESC LIMIT $${params.length}`, params);
    const page = rows.slice(0, opts.limit).map(rowToAlert);
    const last = rows[opts.limit - 1];
    return { alerts: page, nextCursor: rows.length > opts.limit && last ? encodeCursor(last.started_raw, last.id) : null };
  }

  /** Visible alert or 404 (never reveal that a hidden alert exists). */
  async getVisible(user: AuthUser, id: string): Promise<AlertDto> {
    const alert = await this.getDto(id);
    if (!(await this.canView(user, alert))) throw notFound('alert');
    return alert;
  }

  async snapshot(user: AuthUser, id: string): Promise<Buffer> {
    await this.getVisible(user, id);
    return this.snapshotById(id);
  }

  /** Raw JPEG with no permission check: callers must have authorised the request (signed link). */
  async snapshotById(id: string): Promise<Buffer> {
    const { rows } = await this.db.query('SELECT snapshot FROM alerts WHERE id = $1', [id]);
    if (!rows[0]?.snapshot) throw notFound('snapshot');
    return rows[0].snapshot;
  }

  async acknowledge(user: AuthUser, id: string): Promise<AlertDto> {
    await this.getVisible(user, id);
    const { rowCount } = await this.db.query("UPDATE alerts SET status = 'acknowledged', acknowledged_by = $2, acknowledged_at = now() WHERE id = $1 AND status = 'new'", [id, user.id]);
    const alert = await this.getDto(id);
    if (rowCount) this.publish({ type: 'updated', reason: 'ack', alert, notify: false });
    return alert;
  }

  async resolve(user: AuthUser, id: string): Promise<AlertDto> {
    await this.getVisible(user, id);
    const { rowCount } = await this.db.query(
      `UPDATE alerts SET status = 'resolved', resolved_by = $2, resolved_at = now(),
         acknowledged_by = COALESCE(acknowledged_by, $2), acknowledged_at = COALESCE(acknowledged_at, now())
       WHERE id = $1 AND status <> 'resolved'`,
      [id, user.id],
    );
    const alert = await this.getDto(id);
    if (rowCount) this.publish({ type: 'updated', reason: 'resolve', alert, notify: false });
    return alert;
  }

  /** Counts for the last 24 hours, limited to what the user may see (Overview page). */
  async summary(user: AuthUser): Promise<{ since: string; total: number; unresolved: number; bySeverity: Record<Severity, number>; byStatus: Record<AlertStatus, number> }> {
    const params: unknown[] = [];
    const scope = await this.scope(user, params);
    const { rows } = await this.db.query(
      `SELECT a.severity, a.status, count(*)::int AS n FROM alerts a WHERE ${scope} AND a.started_at >= now() - interval '24 hours' GROUP BY 1, 2`,
      params,
    );
    const bySeverity: Record<Severity, number> = { info: 0, warning: 0, critical: 0 };
    const byStatus: Record<AlertStatus, number> = { new: 0, acknowledged: 0, resolved: 0 };
    for (const r of rows) {
      bySeverity[r.severity as Severity] += r.n;
      byStatus[r.status as AlertStatus] += r.n;
    }
    const total = rows.reduce((n, r) => n + r.n, 0);
    return { since: new Date(Date.now() - 24 * 3600_000).toISOString(), total, unresolved: byStatus.new + byStatus.acknowledged, bySeverity, byStatus };
  }

  /** Delete alerts (and their snapshots) whose last activity is older than `days`. */
  async purgeOlderThan(days: number): Promise<number> {
    const { rowCount } = await this.db.query("DELETE FROM alerts WHERE last_at < now() - make_interval(days => $1)", [days]);
    return rowCount ?? 0;
  }
}
