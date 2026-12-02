import type { FastifyBaseLogger } from 'fastify';
import type { DeviceEvent, WatchState } from '@unoview/device-sdk';
import type { GatewayResolver } from '../../context.js';
import type { Db } from '../../db/db.js';
import type { DeviceService } from '../devices/device-service.js';
import type { AlertService } from './alert-service.js';
import { matchRules } from './rule-engine.js';
import type { RuleService } from './rule-service.js';
import type { AlertRule, EngineEvent } from './types.js';

/** Adapters whose devices stream events through the Dahua HTTP API. */
export const EVENT_ADAPTERS = ['dahua-http', 'dahua-compatible'] as const;
export const SNAPSHOT_TIMEOUT_MS = 4000;
export const SNAPSHOT_MAX_BYTES = 512 * 1024;
const MAX_INFLIGHT = 500;
const LOOKUP_TTL_MS = 60_000;

/** Only real JPEGs within the size cap are stored (they are served back as image/jpeg). */
const isJpeg = (b: Buffer) => b.length >= 4 && b.length <= SNAPSHOT_MAX_BYTES && b[0] === 0xff && b[1] === 0xd8;

interface DeviceInfo {
  siteId: string;
  name: string;
}
interface CameraInfo {
  id: string;
  name: string;
  enabled: boolean;
}

export interface WatchStatus {
  deviceId: string;
  state: WatchState;
  message: string | null;
  at: string;
}

/**
 * Owns the event watches (which devices are being listened to) and turns incoming events
 * (device or on-edge analytics, local or via an edge agent) into alerts through the rule engine.
 */
export class EventService {
  private readonly deviceCache = new Map<string, { at: number; info: DeviceInfo | null }>();
  private readonly cameraCache = new Map<string, { at: number; byChannel: Map<number, CameraInfo> }>();
  /** Devices whose credentials were rejected on the event stream: never retried until an operator changes them. */
  private readonly authFailed = new Set<string>();
  private readonly status = new Map<string, WatchStatus>();
  /** Budget for the best-effort recorder still; adjustable for tests. */
  snapshotTimeoutMs = SNAPSHOT_TIMEOUT_MS;
  private inflight = 0;
  private dropped = 0;

  constructor(
    private readonly deps: {
      db: Db;
      devices: DeviceService;
      gateways: GatewayResolver;
      rules: RuleService;
      alerts: AlertService;
      log: FastifyBaseLogger;
      defaultTimezone: string;
      /** false = never start watches (tests, maintenance). Ingest still works. */
      watchEnabled: boolean;
    },
  ) {}

  // ---------------- watch lifecycle ----------------

  /** Start watching every eligible device (server start). */
  async start(): Promise<void> {
    if (!this.deps.watchEnabled) return;
    const { rows } = await this.deps.db.query('SELECT id FROM devices WHERE adapter_id = ANY($1::text[]) AND status <> $2', [EVENT_ADAPTERS, 'auth_failed']);
    await Promise.all(rows.map((r) => this.syncDevice(r.id)));
  }

  async stop(): Promise<void> {
    /* watches live in the gateways; the runtime closes them */
  }

  /**
   * (Re)start the watch for one device after it was added, refreshed or its credentials/options changed.
   * `reset` forgets a previous AUTH_FAILED (the operator supplied new credentials).
   */
  async syncDevice(deviceId: string, opts: { reset?: boolean } = {}): Promise<void> {
    if (!this.deps.watchEnabled) return;
    if (opts.reset) this.authFailed.delete(deviceId);
    this.deviceCache.delete(deviceId);
    this.cameraCache.delete(deviceId);
    try {
      const { rows } = await this.deps.db.query('SELECT adapter_id FROM devices WHERE id = $1', [deviceId]);
      if (!rows[0] || !(EVENT_ADAPTERS as readonly string[]).includes(rows[0].adapter_id)) return;
      if (this.authFailed.has(deviceId)) return;
      const { ref, siteId } = await this.deps.devices.ref(deviceId);
      await (await this.deps.gateways.forSite(siteId)).watchEvents(ref);
    } catch (err) {
      // An offline edge is expected: syncSite() runs when it connects.
      this.deps.log.info({ deviceId, err: (err as Error).message }, 'event watch not started');
    }
  }

  async removeDevice(deviceId: string, siteId: string): Promise<void> {
    this.authFailed.delete(deviceId);
    this.status.delete(deviceId);
    this.deviceCache.delete(deviceId);
    this.cameraCache.delete(deviceId);
    if (!this.deps.watchEnabled) return;
    try {
      await (await this.deps.gateways.forSite(siteId)).unwatchEvents(deviceId);
    } catch {
      /* gateway gone: watch dies with it */
    }
  }

  /** An edge agent (re)connected: ask it to watch every device of its site. */
  async syncSite(siteId: string): Promise<void> {
    if (!this.deps.watchEnabled) return;
    const { rows } = await this.deps.db.query('SELECT id FROM devices WHERE site_id = $1 AND adapter_id = ANY($2::text[])', [siteId, EVENT_ADAPTERS]);
    await Promise.all(rows.map((r) => this.syncDevice(r.id)));
  }

  /** Lifecycle report from the runtime (local) or an edge agent. */
  handleWatchState(deviceId: string, state: WatchState, message?: string): void {
    this.status.set(deviceId, { deviceId, state, message: message ?? null, at: new Date().toISOString() });
    if (state === 'auth_failed') {
      this.authFailed.add(deviceId);
      this.deps.log.warn({ deviceId }, 'event stream credentials rejected; not retrying until credentials change');
    }
  }

  watchStatuses(): WatchStatus[] {
    return [...this.status.values()];
  }

  // ---------------- ingest ----------------

  /** Entry point for every event. `origin.siteId` (edge) guards against an agent reporting for another site's device. */
  ingest(event: DeviceEvent, origin: { siteId?: string } = {}): void {
    if (event.action === 'stop') return;
    if (this.inflight >= MAX_INFLIGHT) {
      if (++this.dropped % 100 === 1) this.deps.log.warn({ dropped: this.dropped }, 'event backlog full; dropping events');
      return;
    }
    this.inflight++;
    this.process(event, origin)
      .catch((err) => this.deps.log.warn({ err: (err as Error).message }, 'event processing failed'))
      .finally(() => this.inflight--);
  }

  /** Awaitable form of `ingest` (tests, callers needing completion). */
  async process(event: DeviceEvent, origin: { siteId?: string } = {}): Promise<void> {
    if (event.action === 'stop') return;
    const device = await this.deviceInfo(event.deviceKey);
    if (!device) return;
    if (origin.siteId && origin.siteId !== device.siteId) {
      this.deps.log.warn({ siteId: origin.siteId }, 'edge agent reported an event for a device of another site; ignored');
      return;
    }
    const rules = (await this.deps.rules.forSite(device.siteId)).filter((r) => r.enabled && r.source === event.source && r.eventKinds.includes(event.kind));
    if (!rules.length) return;

    let camera: CameraInfo | null = null;
    if (event.channel !== null) {
      camera = (await this.cameras(event.deviceKey)).get(event.channel) ?? null;
      if (!camera || !camera.enabled) return; // channel not in the system
    }
    const engineEvent: EngineEvent = {
      siteId: device.siteId,
      cameraId: camera?.id ?? null,
      source: event.source,
      kind: event.kind,
      action: event.action,
      objectType: event.objectType,
      ruleId: event.ruleId,
    };
    const matched = matchRules(engineEvent, rules, new Date(), this.deps.defaultTimezone);
    for (const rule of matched) await this.raise(rule, event, device, camera);
  }

  private async raise(rule: AlertRule, event: DeviceEvent, device: DeviceInfo, camera: CameraInfo | null): Promise<void> {
    const subject = camera?.name ?? device.name;
    await this.deps.alerts.raise({
      siteId: device.siteId,
      cameraId: camera?.id ?? null,
      deviceId: event.deviceKey,
      deviceLevel: event.channel === null,
      source: event.source,
      kind: event.kind,
      title: `${rule.name}: ${subject}`,
      detail: { code: event.code, ...(event.objectType && { objectType: event.objectType }), ...(event.data && { data: event.data }), at: event.at },
      rule: { id: rule.id, severity: rule.severity, cooldownSec: rule.cooldownSec, notify: rule.notify },
      snapshot: () => this.snapshotFor(event, device.siteId),
    });
  }

  /** Analytics events bring their own frame; device events get one still from the recorder (4 s, 512 KB, best effort). */
  private async snapshotFor(event: DeviceEvent, siteId: string): Promise<Buffer | null> {
    if (event.snapshotBase64) {
      const buf = Buffer.from(event.snapshotBase64, 'base64');
      return isJpeg(buf) ? buf : null;
    }
    if (event.channel === null) return null;
    let timer: NodeJS.Timeout | undefined;
    try {
      const work = (async () => {
        const { ref } = await this.deps.devices.ref(event.deviceKey);
        const gw = await this.deps.gateways.forSite(siteId);
        return gw.getSnapshot(ref, event.channel!);
      })();
      work.catch(() => undefined); // late failure after the timeout must not be unhandled
      const timeout = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), this.snapshotTimeoutMs)));
      const img = await Promise.race([work, timeout]);
      if (!img) return null;
      const buf = Buffer.from(img.base64, 'base64');
      return isJpeg(buf) ? buf : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  private async deviceInfo(deviceKey: string): Promise<DeviceInfo | null> {
    const hit = this.deviceCache.get(deviceKey);
    if (hit && Date.now() - hit.at < LOOKUP_TTL_MS) return hit.info;
    const { rows } = /^[0-9a-f-]{36}$/i.test(deviceKey) ? await this.deps.db.query('SELECT site_id, name FROM devices WHERE id = $1', [deviceKey]) : { rows: [] };
    const info = rows[0] ? { siteId: rows[0].site_id as string, name: rows[0].name as string } : null;
    this.deviceCache.set(deviceKey, { at: Date.now(), info });
    return info;
  }

  private async cameras(deviceId: string): Promise<Map<number, CameraInfo>> {
    const hit = this.cameraCache.get(deviceId);
    if (hit && Date.now() - hit.at < LOOKUP_TTL_MS) return hit.byChannel;
    const { rows } = await this.deps.db.query('SELECT id, name, channel, enabled FROM cameras WHERE device_id = $1', [deviceId]);
    const byChannel = new Map<number, CameraInfo>(rows.map((r) => [r.channel as number, { id: r.id, name: r.name, enabled: r.enabled }]));
    this.cameraCache.set(deviceId, { at: Date.now(), byChannel });
    return byChannel;
  }

  /** Forget cached device/camera lookups (camera renamed/removed). */
  invalidate(deviceId?: string): void {
    if (deviceId) {
      this.deviceCache.delete(deviceId);
      this.cameraCache.delete(deviceId);
    } else {
      this.deviceCache.clear();
      this.cameraCache.clear();
    }
  }
}
