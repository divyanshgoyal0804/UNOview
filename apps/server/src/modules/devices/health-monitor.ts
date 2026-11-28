import type { FastifyBaseLogger } from 'fastify';
import type { GatewayResolver } from '../../context.js';
import { statusFromError, type DeviceService } from './device-service.js';

/**
 * Background device health monitor for continuous operation.
 *
 * Every `intervalMs` each device gets one lightweight authenticated request
 * (GetDeviceInformation / vendor equivalent). Status changes are written to the
 * database and announced through `onChange`.
 *
 * Devices whose credentials were rejected are NOT retried automatically: many
 * NVR/DVR firmwares lock the account after a few failed logins. An operator
 * fixes the credentials (which re-probes the device) instead.
 */
export class HealthMonitor {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  lastRunAt: Date | null = null;

  constructor(
    private readonly deps: {
      devices: DeviceService;
      gateways: GatewayResolver;
      log: FastifyBaseLogger;
      intervalMs: number;
      concurrency?: number;
      onChange?: (deviceId: string) => void;
    },
  ) {}

  start(): void {
    if (this.timer || this.deps.intervalMs <= 0) return;
    this.timer = setInterval(() => void this.runOnce(), this.deps.intervalMs);
    this.timer.unref();
    setTimeout(() => void this.runOnce(), 5_000).unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async runOnce(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const all = (await this.deps.devices.allRefs()).filter((d) => d.status !== 'auth_failed');
      const queue = [...all];
      const worker = async () => {
        for (let item = queue.shift(); item; item = queue.shift()) {
          let changed = false;
          try {
            const gw = await this.deps.gateways.forSite(item.siteId);
            const { latencyMs } = await gw.ping(item.ref);
            changed = await this.deps.devices.recordHealth(item.id, { ok: true, latencyMs });
          } catch (err) {
            const code = (err as { code?: string }).code;
            const s =
              code === 'UNAVAILABLE'
                ? { status: 'offline', message: 'edge agent for this site is offline' }
                : statusFromError(err);
            changed = await this.deps.devices.recordHealth(item.id, { ok: false, ...s });
          }
          if (changed) {
            this.deps.log.info({ deviceId: item.id }, 'device health changed');
            this.deps.onChange?.(item.id);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(this.deps.concurrency ?? 4, Math.max(1, all.length)) }, worker));
      this.lastRunAt = new Date();
    } catch (err) {
      this.deps.log.warn({ err: (err as Error).message }, 'health monitor run failed');
    } finally {
      this.running = false;
    }
  }
}
