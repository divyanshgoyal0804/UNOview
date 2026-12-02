import type { AnalyticsCameraConfig, AnalyticsConfig, AnalyticsRuleConfig } from '@unoview/device-sdk';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../../db/db.js';
import type { DeviceService } from '../devices/device-service.js';
import type { EdgeHub } from '../edge/edge-hub.js';
import type { RuleService } from '../alerts/rule-service.js';

const DEBOUNCE_MS = 300;

/**
 * Builds the on-edge analytics configuration of a site (enabled analytics rules x the cameras they cover)
 * and pushes it to the site's edge agent: on connect and after every rule/device change.
 */
export class AnalyticsConfigService {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly lastStatus = new Map<string, { enabled: boolean; reason?: string | undefined; cameras: number }>();

  constructor(
    private readonly deps: {
      db: Db;
      devices: DeviceService;
      rules: RuleService;
      edge: EdgeHub;
      log: FastifyBaseLogger;
      fps: number;
      motionThreshold: number;
      timezone: string;
      /** false = never push (tests that do not exercise analytics). */
      enabled?: boolean;
      debounceMs?: number;
    },
  ) {}

  async build(siteId: string): Promise<AnalyticsConfig> {
    const rules = await this.deps.rules.analyticsRules(siteId);
    const cameras: AnalyticsCameraConfig[] = [];
    if (rules.length) {
      const { rows } = await this.deps.db.query(
        `SELECT c.id, c.device_id, c.channel, c.main_profile_token, c.sub_profile_token
         FROM cameras c JOIN devices d ON d.id = c.device_id
         WHERE d.site_id = $1 AND c.enabled ORDER BY d.id, c.channel`,
        [siteId],
      );
      for (const r of rows) {
        const profileToken: string | null = r.sub_profile_token ?? r.main_profile_token;
        if (!profileToken) continue;
        const camRules: AnalyticsRuleConfig[] = rules
          .filter((x) => x.cameraIds === null || x.cameraIds.includes(r.id))
          .map((x) => ({
            ruleId: x.id,
            kinds: x.eventKinds,
            objectTypes: x.objectTypes,
            geometry: (x.geometry as AnalyticsRuleConfig['geometry']) ?? null,
            minDwellSec: x.minDwellSec,
            schedule: x.schedule,
          }));
        if (!camRules.length) continue;
        const { ref } = await this.deps.devices.ref(r.device_id);
        cameras.push({ cameraId: r.id, channel: r.channel, ref, profileToken, rules: camRules });
      }
    }
    return { cameras, fps: this.deps.fps, motionThreshold: this.deps.motionThreshold, timezone: this.deps.timezone };
  }

  /** Push now. Quietly does nothing when the site has no connected agent (it is pushed again on connect). */
  async push(siteId: string): Promise<void> {
    if (this.deps.enabled === false || !this.deps.edge.isOnline(siteId)) return;
    try {
      const config = await this.build(siteId);
      const status = await this.deps.edge.setAnalyticsConfig(siteId, config);
      const prev = this.lastStatus.get(siteId);
      this.lastStatus.set(siteId, status);
      if (!prev || prev.enabled !== status.enabled || prev.cameras !== status.cameras) {
        this.deps.log.info({ siteId, cameras: status.cameras, enabled: status.enabled, ...(status.reason && { reason: status.reason }) }, 'edge analytics configured');
      }
    } catch (err) {
      // Never include the config (credentials) in logs.
      this.deps.log.info({ siteId, err: (err as Error).message }, 'edge analytics config not delivered');
    }
  }

  /** Coalesce bursts of rule edits into one push. */
  schedule(siteId: string): void {
    if (this.deps.enabled === false) return;
    clearTimeout(this.timers.get(siteId));
    const t = setTimeout(() => {
      this.timers.delete(siteId);
      void this.push(siteId);
    }, this.deps.debounceMs ?? DEBOUNCE_MS);
    t.unref();
    this.timers.set(siteId, t);
  }

  statusOf(siteId: string) {
    return this.lastStatus.get(siteId) ?? null;
  }

  stop(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}
