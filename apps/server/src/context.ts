import type { FastifyBaseLogger } from 'fastify';
import type { DeviceGateway, NetworkPolicy } from '@unoview/device-sdk';
import type { AppConfig } from './config.js';
import type { Db } from './db/db.js';
import type { CredentialCipher } from './lib/crypto.js';
import type { AuthService, PermissionService } from './modules/auth/auth-service.js';
import type { DeviceService } from './modules/devices/device-service.js';
import type { HealthMonitor } from './modules/devices/health-monitor.js';
import type { EdgeHub } from './modules/edge/edge-hub.js';
import type { MediaMtxClient } from './modules/media/mediamtx-client.js';
import type { StreamManager } from './modules/media/stream-manager.js';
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
  mediamtx: MediaMtxClient;
  streams: StreamManager;
  playback: PlaybackManager;
  edge: EdgeHub;
  health?: HealthMonitor;
}
