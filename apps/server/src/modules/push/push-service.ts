import { createECDH } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../../config.js';
import type { Db } from '../../db/db.js';
import type { CredentialCipher } from '../../lib/crypto.js';
import { badRequest } from '../../lib/errors.js';
import type { AlertDto, AlertEvent, AlertService } from '../alerts/alert-service.js';
import { localTime } from '../alerts/rule-engine.js';
import { ianaTimezone, SEVERITIES, type Severity } from '../alerts/types.js';
import type { AuthUser, PermissionService, Role } from '../auth/auth-service.js';
import { validateEndpoint, type PushSender, type PushTarget } from './sender.js';
import type { SnapshotSigner } from './snapshot-url.js';
import { fromB64u, generateVapidKeys, publicKeyOf, type VapidKeys } from './webpush.js';

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM (00:00-23:59)');

export const settingsSchema = z.object({
  enabled: z.boolean(),
  minSeverity: z.enum(SEVERITIES),
  /** null = every site the user may watch. */
  siteIds: z.array(z.guid()).max(512).nullable(),
  /** null = every camera the user may watch live. */
  cameraIds: z.array(z.guid()).max(512).nullable(),
  /** Local wall-clock window in which only critical alerts are delivered. */
  quietHours: z
    .object({ start: hhmm, end: hhmm, timezone: ianaTimezone.optional() })
    .refine((q) => q.start !== q.end, { message: 'start and end must differ' })
    .nullable(),
});
export type NotificationSettings = z.infer<typeof settingsSchema>;

export const DEFAULT_SETTINGS: NotificationSettings = { enabled: true, minSeverity: 'warning', siteIds: null, cameraIds: null, quietHours: null };

export const subscriptionSchema = z.object({
  endpoint: z.string().max(2048),
  keys: z.object({ p256dh: z.string().min(80).max(100), auth: z.string().min(20).max(30) }),
});

export interface PushPayload {
  alertId: string | null;
  title: string;
  body: string;
  severity: Severity;
  cameraName: string | null;
  at: string;
  tag: string;
  /** Signed, short-lived path on this server (never a device address). */
  image?: string;
}

const RANK: Record<Severity, number> = { info: 0, warning: 1, critical: 2 };
const SEVERITY_WORD: Record<Severity, string> = { info: 'Info', warning: 'Warning', critical: 'Critical' };

const toMinutes = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

export function inQuietHours(q: NonNullable<NotificationSettings['quietHours']>, now: Date, defaultTimezone: string): boolean {
  const { minutes } = localTime(now, q.timezone ?? defaultTimezone);
  const start = toMinutes(q.start);
  const end = toMinutes(q.end);
  return start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}

/**
 * Should this user's settings let this alert through? Permission to view the alert is checked separately.
 * Quiet hours never hold back a critical alert. A camera filter does not apply to device-level alerts.
 */
export function settingsAllow(s: NotificationSettings, alert: Pick<AlertDto, 'severity' | 'siteId' | 'cameraId' | 'deviceLevel'>, now: Date, defaultTimezone: string): boolean {
  if (!s.enabled) return false;
  if (RANK[alert.severity] < RANK[s.minSeverity]) return false;
  if (s.siteIds && !s.siteIds.includes(alert.siteId)) return false;
  if (s.cameraIds && !alert.deviceLevel && (!alert.cameraId || !s.cameraIds.includes(alert.cameraId))) return false;
  if (alert.severity !== 'critical' && s.quietHours && inQuietHours(s.quietHours, now, defaultTimezone)) return false;
  return true;
}

/** "Chrome on Android" style label; the raw User-Agent is not stored. */
export function deviceLabel(userAgent: string | undefined): string {
  const ua = userAgent ?? '';
  const os = /Android/i.test(ua) ? 'Android' : /iPhone|iPad|iPod/i.test(ua) ? 'iOS' : /Windows/i.test(ua) ? 'Windows' : /Mac OS X|Macintosh/i.test(ua) ? 'macOS' : /CrOS/i.test(ua) ? 'ChromeOS' : /Linux/i.test(ua) ? 'Linux' : null;
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\/|Opera/.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\/|CriOS/.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? 'Browser';
}

/** p256dh must be a point on P-256 and auth 16 bytes; anything else cannot be encrypted to. */
function validKeys(p256dh: string, auth: string): boolean {
  try {
    const pub = fromB64u(p256dh);
    if (pub.length !== 65 || pub[0] !== 4 || fromB64u(auth).length !== 16) return false;
    const probe = createECDH('prime256v1');
    probe.generateKeys();
    probe.computeSecret(pub); // throws for a point that is not on the curve
    return true;
  } catch {
    return false;
  }
}

interface SubRow extends PushTarget {
  id: string;
  user_id: string;
}

export interface PushDeps {
  db: Db;
  cipher: CredentialCipher;
  config: AppConfig;
  alerts: AlertService;
  permissions: PermissionService;
  sender: PushSender;
  signer: SnapshotSigner;
  log: FastifyBaseLogger;
  /** Injectable clock (tests). */
  now?: () => Date;
}

export class PushService {
  private vapid: Promise<{ keys: VapidKeys; subject: string }> | null = null;
  private readonly onAlert = (e: AlertEvent) => {
    if (!e.notify) return;
    void this.notify(e.alert).catch((err) => this.deps.log.warn({ err: (err as Error).message }, 'push fan-out failed'));
  };

  constructor(private readonly deps: PushDeps) {}

  start(): void {
    this.deps.alerts.on('alert', this.onAlert);
  }
  stop(): void {
    this.deps.alerts.off('alert', this.onAlert);
  }

  // ---------------- VAPID ----------------

  /** Env keys win; otherwise a pair is generated once and kept in system_settings (private half encrypted). */
  private loadVapid(): Promise<{ keys: VapidKeys; subject: string }> {
    this.vapid ??= (async () => {
      const { config, db, cipher } = this.deps;
      const subject = config.VAPID_SUBJECT;
      if (config.VAPID_PRIVATE_KEY) {
        const publicKey = publicKeyOf(config.VAPID_PRIVATE_KEY);
        if (config.VAPID_PUBLIC_KEY && config.VAPID_PUBLIC_KEY !== publicKey) throw new Error('VAPID_PUBLIC_KEY does not match VAPID_PRIVATE_KEY');
        return { keys: { publicKey, privateKey: config.VAPID_PRIVATE_KEY }, subject };
      }
      const read = async () => {
        const { rows } = await db.query("SELECT key, value FROM system_settings WHERE key IN ('vapid_public_key', 'vapid_private_key')");
        const pub = rows.find((r) => r.key === 'vapid_public_key')?.value as string | undefined;
        const priv = rows.find((r) => r.key === 'vapid_private_key')?.value as string | undefined;
        return pub && priv ? { publicKey: pub, privateKey: cipher.decrypt(priv) } : null;
      };
      let keys = await read();
      if (!keys) {
        const fresh = generateVapidKeys();
        // Both rows in one statement; a concurrent first start loses the race harmlessly and reads the winner's pair.
        await db.query(
          "INSERT INTO system_settings (key, value) VALUES ('vapid_public_key', $1), ('vapid_private_key', $2) ON CONFLICT (key) DO NOTHING",
          [fresh.publicKey, cipher.encrypt(fresh.privateKey)],
        );
        keys = await read();
        if (!keys) throw new Error('could not store VAPID keys');
      }
      return { keys, subject };
    })().catch((err) => {
      this.vapid = null;
      throw err;
    });
    return this.vapid;
  }

  async publicKey(): Promise<string> {
    return (await this.loadVapid()).keys.publicKey;
  }

  // ---------------- subscriptions ----------------

  async upsertSubscription(userId: string, sessionHash: string, input: z.infer<typeof subscriptionSchema>, userAgent: string | undefined): Promise<{ id: string; label: string }> {
    const problem = validateEndpoint(input.endpoint);
    if (problem) throw badRequest(problem);
    if (!validKeys(input.keys.p256dh, input.keys.auth)) throw badRequest('invalid subscription keys');
    const label = deviceLabel(userAgent);
    // The endpoint is unique per browser install; if it moves to another account (shared device), it follows the latest sign-in.
    const { rows } = await this.deps.db.query(
      `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, label, session_hash) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, session_hash = EXCLUDED.session_hash, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, label = EXCLUDED.label, last_error = NULL
       RETURNING id`,
      [userId, input.endpoint, input.keys.p256dh, input.keys.auth, label, sessionHash],
    );
    return { id: rows[0].id, label };
  }

  async removeByEndpoint(userId: string, endpoint: string): Promise<boolean> {
    const { rowCount } = await this.deps.db.query('DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2', [userId, endpoint]);
    return (rowCount ?? 0) > 0;
  }

  async removeById(userId: string, id: string): Promise<boolean> {
    const { rowCount } = await this.deps.db.query('DELETE FROM push_subscriptions WHERE user_id = $1 AND id = $2', [userId, id]);
    return (rowCount ?? 0) > 0;
  }

  async listSubscriptions(userId: string) {
    const { rows } = await this.deps.db.query('SELECT id, endpoint, label, created_at, last_used_at, last_error FROM push_subscriptions WHERE user_id = $1 ORDER BY created_at', [userId]);
    return rows.map((r) => ({
      id: r.id as string,
      endpoint: r.endpoint as string,
      label: r.label as string,
      createdAt: new Date(r.created_at).toISOString(),
      lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
      lastError: (r.last_error as string | null) ?? null,
    }));
  }

  // ---------------- settings ----------------

  private rowToSettings(r: any): NotificationSettings {
    return {
      enabled: r.enabled,
      minSeverity: r.min_severity,
      siteIds: r.site_ids ?? null,
      cameraIds: r.camera_ids ?? null,
      quietHours: r.quiet_start && r.quiet_end ? { start: r.quiet_start, end: r.quiet_end, ...(r.timezone && { timezone: r.timezone }) } : null,
    };
  }

  async getSettings(userId: string): Promise<NotificationSettings> {
    const { rows } = await this.deps.db.query('SELECT * FROM notification_settings WHERE user_id = $1', [userId]);
    return rows[0] ? this.rowToSettings(rows[0]) : DEFAULT_SETTINGS;
  }

  /** Cameras and sites this user may pick in the settings form (only what they may watch live). */
  async options(user: AuthUser): Promise<{ sites: { id: string; name: string }[]; cameras: { id: string; name: string; siteId: string }[] }> {
    const live = await this.deps.permissions.liveCameraIds(user);
    const { rows } = await this.deps.db.query(
      `SELECT c.id, c.name, d.site_id FROM cameras c JOIN devices d ON d.id = c.device_id
       WHERE c.enabled AND ($1::uuid[] IS NULL OR c.id = ANY($1::uuid[])) ORDER BY c.name`,
      [live],
    );
    const siteIds = [...new Set(rows.map((r) => r.site_id as string))];
    const sites = siteIds.length ? (await this.deps.db.query('SELECT id, name FROM sites WHERE id = ANY($1::uuid[]) ORDER BY name', [siteIds])).rows : [];
    return { sites, cameras: rows.map((r) => ({ id: r.id, name: r.name, siteId: r.site_id })) };
  }

  async saveSettings(user: AuthUser, input: NotificationSettings): Promise<NotificationSettings> {
    const opts = await this.options(user);
    if (input.cameraIds?.some((id) => !opts.cameras.some((c) => c.id === id))) throw badRequest('cameraIds contains a camera you cannot watch');
    if (input.siteIds?.some((id) => !opts.sites.some((s) => s.id === id))) throw badRequest('siteIds contains a site you cannot access');
    const q = input.quietHours;
    await this.deps.db.query(
      `INSERT INTO notification_settings (user_id, enabled, min_severity, site_ids, camera_ids, quiet_start, quiet_end, timezone, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
       ON CONFLICT (user_id) DO UPDATE SET enabled = EXCLUDED.enabled, min_severity = EXCLUDED.min_severity, site_ids = EXCLUDED.site_ids,
         camera_ids = EXCLUDED.camera_ids, quiet_start = EXCLUDED.quiet_start, quiet_end = EXCLUDED.quiet_end, timezone = EXCLUDED.timezone, updated_at = now()`,
      [user.id, input.enabled, input.minSeverity, input.siteIds, input.cameraIds, q?.start ?? null, q?.end ?? null, q?.timezone ?? null],
    );
    return this.getSettings(user.id);
  }

  // ---------------- delivery ----------------

  private buildPayload(alert: AlertDto): PushPayload {
    const where = alert.cameraName ?? (alert.deviceLevel ? 'Recorder' : 'Camera');
    return {
      alertId: alert.id,
      title: alert.title.slice(0, 120),
      body: `${SEVERITY_WORD[alert.severity]} · ${where}`.slice(0, 200),
      severity: alert.severity,
      cameraName: alert.cameraName?.slice(0, 80) ?? null,
      at: alert.startedAt,
      tag: alert.id,
      ...(alert.hasSnapshot && { image: this.deps.signer.url(alert.id) }),
    };
  }

  /** Fan a new alert out to every eligible user's devices. Resolves when all attempts finished. */
  async notify(alert: AlertDto): Promise<{ attempted: number; delivered: number; removed: number }> {
    const { db, alerts, config } = this.deps;
    const { rows } = await db.query(
      `SELECT s.id, s.user_id, s.endpoint, s.p256dh, s.auth, u.username, u.display_name, u.role
       FROM push_subscriptions s JOIN users u ON u.id = s.user_id WHERE NOT u.disabled`,
    );
    if (!rows.length) return { attempted: 0, delivered: 0, removed: 0 };
    const now = (this.deps.now ?? (() => new Date()))();
    const userIds = [...new Set(rows.map((r) => r.user_id as string))];
    const settingsRows = new Map((await db.query('SELECT * FROM notification_settings WHERE user_id = ANY($1::uuid[])', [userIds])).rows.map((r) => [r.user_id as string, r]));

    const eligible = new Map<string, boolean>();
    for (const r of rows) {
      const uid = r.user_id as string;
      if (eligible.has(uid)) continue;
      const user: AuthUser = { id: uid, username: r.username, displayName: r.display_name, role: r.role as Role };
      const settings = settingsRows.has(uid) ? this.rowToSettings(settingsRows.get(uid)) : DEFAULT_SETTINGS;
      // Permission goes through alerts.canView: the same rule the list and SSE use.
      let ok = false;
      try {
        ok = (await alerts.canView(user, alert)) && settingsAllow(settings, alert, now, config.SITE_TIMEZONE);
      } catch {
        ok = false;
      }
      eligible.set(uid, ok);
    }

    const targets = (rows as (SubRow & Record<string, unknown>)[]).filter((r) => eligible.get(r.user_id));
    if (!targets.length) return { attempted: 0, delivered: 0, removed: 0 };
    const payload = JSON.stringify(this.buildPayload(alert));
    const critical = alert.severity === 'critical';
    const outcomes = await Promise.all(targets.map((t) => this.deliver(t, payload, critical)));
    return { attempted: outcomes.length, delivered: outcomes.filter((o) => o === 'ok').length, removed: outcomes.filter((o) => o === 'gone').length };
  }

  /** Non-alert notifications (workforce) to specific users, honouring their on/off and quiet-hour settings. */
  async sendToUsers(userIds: string[], message: { title: string; body: string; severity: Severity; tag: string; url: string }): Promise<number> {
    if (!userIds.length) return 0;
    const { db, config } = this.deps;
    const { rows } = await db.query(
      `SELECT s.id, s.user_id, s.endpoint, s.p256dh, s.auth FROM push_subscriptions s JOIN users u ON u.id = s.user_id
       WHERE NOT u.disabled AND s.user_id = ANY($1::uuid[])`,
      [userIds],
    );
    if (!rows.length) return 0;
    const now = (this.deps.now ?? (() => new Date()))();
    const settings = new Map<string, NotificationSettings>();
    for (const id of new Set(rows.map((r) => r.user_id as string))) settings.set(id, await this.getSettings(id));
    const payload = JSON.stringify({ alertId: null, cameraName: null, at: now.toISOString(), ...message });
    const critical = message.severity === 'critical';
    const targets = (rows as SubRow[]).filter((r) => {
      const s = settings.get(r.user_id)!;
      return s.enabled && (critical || !s.quietHours || !inQuietHours(s.quietHours, now, config.SITE_TIMEZONE));
    });
    const outcomes = await Promise.all(targets.map((t) => this.deliver(t, payload, critical)));
    return outcomes.filter((o) => o === 'ok').length;
  }

  /** Send a test notification to every device of one user. */
  async sendTest(userId: string): Promise<{ sent: number; failed: number; removed: number }> {
    const { rows } = await this.deps.db.query('SELECT id, user_id, endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1', [userId]);
    const payload: PushPayload = {
      alertId: null,
      title: 'Test notification',
      body: 'Notifications are working on this device.',
      severity: 'info',
      cameraName: null,
      at: new Date().toISOString(),
      tag: `test-${Date.now()}`,
    };
    const outcomes = await Promise.all((rows as SubRow[]).map((t) => this.deliver(t, JSON.stringify(payload), false)));
    return { sent: outcomes.filter((o) => o === 'ok').length, failed: outcomes.filter((o) => o === 'failed').length, removed: outcomes.filter((o) => o === 'gone').length };
  }

  private async deliver(sub: SubRow, body: string, critical: boolean): Promise<'ok' | 'gone' | 'failed'> {
    const { db, sender, log } = this.deps;
    try {
      const vapid = await this.loadVapid();
      const res = await sender.send(
        { endpoint: sub.endpoint, p256dh: sub.p256dh, auth: sub.auth },
        { body, urgency: critical ? 'high' : 'normal', ttlSec: critical ? 86_400 : 3600 },
        vapid,
      );
      if (res.status >= 200 && res.status < 300) {
        await db.query('UPDATE push_subscriptions SET last_used_at = now(), last_error = NULL WHERE id = $1', [sub.id]);
        return 'ok';
      }
      if (res.status === 404 || res.status === 410) {
        await db.query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id]);
        return 'gone';
      }
      await db.query('UPDATE push_subscriptions SET last_error = $2 WHERE id = $1', [sub.id, `push service answered ${res.status}`]);
      return 'failed';
    } catch (err) {
      // Never log the endpoint (it is a bearer capability); the message from the transport carries no secrets.
      log.warn({ err: (err as Error).message }, 'push delivery failed');
      await db.query('UPDATE push_subscriptions SET last_error = $2 WHERE id = $1', [sub.id, 'delivery failed']).catch(() => undefined);
      return 'failed';
    }
  }
}
