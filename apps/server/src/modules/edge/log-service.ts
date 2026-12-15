import { EventEmitter } from 'node:events';
import type { EdgeLogLine } from '@unoview/device-sdk';
import type { Db } from '../../db/db.js';

export interface EdgeLogRow {
  id: number;
  siteId: string;
  t: string;
  level: EdgeLogLine['level'];
  source: string;
  msg: string;
}

export interface LogQuery {
  /** Rows with id greater than this (live tail catch-up). */
  after?: number;
  /** Rows with id less than this (scroll back). */
  before?: number;
  limit: number;
  /** Minimum level. */
  level?: EdgeLogLine['level'];
  source?: string;
  q?: string;
}

const RANK = { debug: 0, info: 1, warn: 2, error: 3 } as const;
const MAX_LINES_PER_MESSAGE = 500;
const MAX_MESSAGE_CHARS = 4000;
const MAX_ROWS_PER_SITE = 200_000;
/** Sustained lines/second one site may store; bursts up to 2x. The edge limits itself too, this protects the database. */
const SITE_LINES_PER_SECOND = 200;

/** Stores edge log lines, serves history and fans new lines out to live viewers. */
export class EdgeLogService extends EventEmitter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {
    super();
    this.setMaxListeners(100);
  }

  /** Validate, rate-limit and store lines from an authenticated agent. Bad input is dropped, never thrown on. */
  async ingest(siteId: string, raw: unknown): Promise<number> {
    if (!Array.isArray(raw)) return 0;
    const nowMs = this.now();
    const lines: { ts: string; level: string; source: string; msg: string }[] = [];
    for (const l of raw.slice(0, MAX_LINES_PER_MESSAGE) as Record<string, unknown>[]) {
      if (!l || typeof l.msg !== 'string' || !l.msg) continue;
      const level = typeof l.level === 'string' && l.level in RANK ? l.level : 'info';
      const source = typeof l.source === 'string' && /^[\w.:@-]{1,64}$/.test(l.source) ? l.source : 'agent';
      let t = typeof l.t === 'string' ? Date.parse(l.t) : NaN;
      // Edge clocks drift; keep plausible times so one bad clock cannot hide lines in the past or future.
      if (!Number.isFinite(t) || t < nowMs - 24 * 3600_000 || t > nowMs + 5 * 60_000) t = nowMs;
      lines.push({ ts: new Date(t).toISOString(), level, source, msg: l.msg.slice(0, MAX_MESSAGE_CHARS) });
    }
    const allowed = this.take(siteId, lines.length, nowMs);
    if (allowed < lines.length) lines.length = allowed;
    if (!lines.length) return 0;
    const { rows } = await this.db.query(
      `INSERT INTO edge_logs (site_id, ts, level, source, message)
       SELECT $1, ts, level, source, message
       FROM unnest($2::timestamptz[], $3::text[], $4::text[], $5::text[]) AS t(ts, level, source, message)
       RETURNING id, ts, level, source, message`,
      [siteId, lines.map((l) => l.ts), lines.map((l) => l.level), lines.map((l) => l.source), lines.map((l) => l.msg)],
    );
    // RETURNING order is not guaranteed; ids are monotonic, so sort by id for viewers.
    const out = rows.map((r) => toRow(siteId, r)).sort((a, b) => a.id - b.id);
    this.emit('lines', siteId, out);
    return out.length;
  }

  private take(siteId: string, want: number, nowMs: number): number {
    const cap = SITE_LINES_PER_SECOND * 2;
    const b = this.buckets.get(siteId) ?? { tokens: cap, at: nowMs };
    b.tokens = Math.min(cap, b.tokens + ((nowMs - b.at) / 1000) * SITE_LINES_PER_SECOND);
    b.at = nowMs;
    const n = Math.min(want, Math.floor(b.tokens));
    b.tokens -= n;
    this.buckets.set(siteId, b);
    return n;
  }

  async list(siteId: string, q: LogQuery): Promise<EdgeLogRow[]> {
    const where = ['site_id = $1'];
    const params: unknown[] = [siteId];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replace('?', `$${params.length}`));
    };
    if (q.after !== undefined) add('id > ?', q.after);
    if (q.before !== undefined) add('id < ?', q.before);
    if (q.level) add('level = ANY(?::text[])', (Object.keys(RANK) as (keyof typeof RANK)[]).filter((k) => RANK[k] >= RANK[q.level!]));
    if (q.source) add('source = ?', q.source);
    if (q.q) add("message ILIKE '%' || ? || '%'", q.q.replace(/[\\%_]/g, '\\$&'));
    params.push(q.limit);
    // Live catch-up (`after`) reads oldest-first; everything else newest-first, then flipped for display.
    const asc = q.after !== undefined;
    const { rows } = await this.db.query(
      `SELECT id, ts, level, source, message FROM edge_logs WHERE ${where.join(' AND ')} ORDER BY id ${asc ? 'ASC' : 'DESC'} LIMIT $${params.length}`,
      params,
    );
    const out = rows.map((r) => toRow(siteId, r));
    return asc ? out : out.reverse();
  }

  async sources(siteId: string): Promise<string[]> {
    const { rows } = await this.db.query(
      'SELECT DISTINCT source FROM (SELECT source FROM edge_logs WHERE site_id = $1 ORDER BY id DESC LIMIT 5000) s ORDER BY source',
      [siteId],
    );
    return rows.map((r) => r.source);
  }

  /** Time retention, then the per-site row cap. Returns rows removed. */
  async prune(retentionHours: number): Promise<number> {
    let n = (await this.db.query('DELETE FROM edge_logs WHERE ts < now() - make_interval(hours => $1::int)', [retentionHours])).rowCount ?? 0;
    const { rows } = await this.db.query('SELECT site_id FROM edge_logs GROUP BY site_id HAVING count(*) > $1', [MAX_ROWS_PER_SITE]);
    for (const r of rows) {
      const res = await this.db.query(
        'DELETE FROM edge_logs WHERE site_id = $1 AND id < (SELECT id FROM edge_logs WHERE site_id = $1 ORDER BY id DESC OFFSET $2 LIMIT 1)',
        [r.site_id, MAX_ROWS_PER_SITE],
      );
      n += res.rowCount ?? 0;
    }
    return n;
  }
}

function toRow(siteId: string, r: { id: string | number; ts: Date; level: EdgeLogLine['level']; source: string; message: string }): EdgeLogRow {
  return { id: Number(r.id), siteId, t: new Date(r.ts).toISOString(), level: r.level, source: r.source, msg: r.message };
}
