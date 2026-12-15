import type { FastifyBaseLogger } from 'fastify';
import type { DeviceGateway, MediaMtxClient, NetworkPolicy } from '@unoview/device-sdk';
import type { AppConfig } from './config.js';
import type { Db } from './db/db.js';
import type { CredentialCipher } from './lib/crypto.js';
import type { AlertService } from './modules/alerts/alert-service.js';
import type { EventService } from './modules/alerts/event-service.js';
import type { RuleService } from './modules/alerts/rule-service.js';
import type { SnapshotSigner } from './modules/push/snapshot-url.js';
import type { PushService } from './modules/push/push-service.js';
import type { AuthService, PermissionService } from './modules/auth/auth-service.js';
import type { DeviceService } from './modules/devices/device-service.js';
import type { HealthMonitor } from './modules/devices/health-monitor.js';
import type { AnalyticsConfigService } from './modules/analytics/analytics-config.js';
import type { EdgeHub } from './modules/edge/edge-hub.js';
import type { EdgeLogService } from './modules/edge/log-service.js';
import type { MediaResolver } from './modules/media/media-resolver.js';
import type { StreamManager } from './modules/media/stream-manager.js';
import type { Workforce } from './modules/workforce/module.js';
import type { PlaybackManager } from './modules/playback/playback-manager.js';

/** Resolves which gateway can reach a site's devices: the local runtime or an edge agent. */
export interface GatewayResolver {
  forSite(siteId: string): Promise<DeviceGateway>;
}

export interface AppContext {
  config: AppConfig;
  db: Db;
  log: FastifyBaseLogger;
  cipher: CredentialCipher;
  policy: NetworkPolicy;
  auth: AuthService;
  permissions: PermissionService;
  gateways: GatewayResolver;
  devices: DeviceService;
  /** The central MediaMTX (local sites). Use `media.forSite()` for anything site-specific. */
  mediamtx: MediaMtxClient;
  media: MediaResolver;
  streams: StreamManager;
  playback: PlaybackManager;
  edge: EdgeHub;
  /** Log lines shipped from edge machines. */
  edgeLogs: EdgeLogService;
  rules: RuleService;
  /** Alert store + typed `alert` emitter (notifier hook). */
  alerts: AlertService;
  /** Device event watches and the events -> rules -> alerts pipeline. */
  events: EventService;
  /** Pushes on-edge analytics configuration (rules x cameras) to edge agents. */
  analytics: AnalyticsConfigService;
  /** Web Push subscriptions, settings and alert fan-out. */
  push: PushService;
  /** Signs short-lived alert snapshot links for notifications. */
  snapshotLinks: SnapshotSigner;
  health?: HealthMonitor;
  workforce: Workforce;
}
