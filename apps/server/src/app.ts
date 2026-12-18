import { existsSync } from 'node:fs';
import path from 'node:path';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import { DeviceError, DeviceRuntime, MediaMtxClient, NetworkPolicy, RtspReplayProxy, type DeviceGateway } from '@unoview/device-sdk';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppConfig } from './config.js';
import type { AppContext, GatewayResolver } from './context.js';
import { createPool, migrate, type Db } from './db/db.js';
import { SESSION_COOKIE } from './http.js';
import { CredentialCipher } from './lib/crypto.js';
import { deviceErrorToHttp, HttpError } from './lib/errors.js';
import { AuthService, PermissionService } from './modules/auth/auth-service.js';
import { AlertService } from './modules/alerts/alert-service.js';
import { EventService } from './modules/alerts/event-service.js';
import { RuleService } from './modules/alerts/rule-service.js';
import { alertRoutes } from './modules/alerts/routes.js';
import { PushService } from './modules/push/push-service.js';
import { pushRoutes } from './modules/push/routes.js';
import { HttpsPushSender, type PushSender } from './modules/push/sender.js';
import { SnapshotSigner } from './modules/push/snapshot-url.js';
import { authRoutes } from './modules/auth/routes.js';
import { DeviceService } from './modules/devices/device-service.js';
import { HealthMonitor } from './modules/devices/health-monitor.js';
import { deviceRoutes } from './modules/devices/routes.js';
import { discoveryRoutes } from './modules/discovery/routes.js';
import { EdgeHub } from './modules/edge/edge-hub.js';
import { EdgeLogService } from './modules/edge/log-service.js';
import { AnalyticsConfigService } from './modules/analytics/analytics-config.js';
import { edgeRoutes } from './modules/edge/routes.js';
import { createMediaResolver } from './modules/media/media-resolver.js';
import { mediaRoutes, WhepRegistry } from './modules/media/routes.js';
import { StreamManager } from './modules/media/stream-manager.js';
import { PlaybackManager } from './modules/playback/playback-manager.js';
import { playbackRoutes } from './modules/playback/routes.js';
import { ptzRoutes } from './modules/ptz/routes.js';
import { systemRoutes } from './modules/system/routes.js';
import { createWorkforce } from './modules/workforce/module.js';
import type { Mailer } from './modules/workforce/mailer.js';
import { workforceAdminRoutes } from './modules/workforce/routes/admin.js';
import { workforcePeopleRoutes } from './modules/workforce/routes/people.js';
import { workforcePremisesRoutes } from './modules/workforce/routes/premises.js';
import { workforceFaceRoutes } from './modules/workforce/routes/faces.js';

export interface BuildOptions {
  db?: Db;
  /** Replace the local device runtime (tests). */
  localGateway?: DeviceGateway;
  mediamtx?: MediaMtxClient;
  logger?: boolean;
  disableHealthMonitor?: boolean;
  /** Do not start device event watches (tests). Events can still be ingested. */
  disableEventWatch?: boolean;
  /** Replace the HTTPS Web Push sender (tests). */
  pushSender?: PushSender;
  /** Injectable clock for notification quiet hours (tests). */
  now?: () => Date;
  /** Do not run the periodic workforce jobs (tests call them directly). */
  disableWorkforceJobs?: boolean;
  /** Replace SMTP delivery (tests). */
  mailer?: Mailer;
}

export interface BuiltApp {
  app: FastifyInstance;
  ctx: AppContext;
  proxy: RtspReplayProxy;
  runtime: DeviceRuntime;
  close(): Promise<void>;
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export async function buildApp(config: AppConfig, opts: BuildOptions = {}): Promise<BuiltApp> {
  const app = Fastify({
    trustProxy: config.TRUST_PROXY,
    bodyLimit: 256 * 1024,
    logger:
      opts.logger === false
        ? false
        : {
            level: config.LOG_LEVEL,
            // Defence in depth: never log secrets even if someone logs a request object.
            redact: {
              paths: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]', '*.password', '*.pass', '*.images', '*.jpegBase64', '*.contentBase64', '*.templates', '*.credentials', 'credentials', 'password'],
              censor: '[redacted]',
            },
          },
  });

  const db = opts.db ?? createPool(config.DATABASE_URL);
  await migrate(db);

  const policy = new NetworkPolicy({
    allowedCidrs: config.DEVICE_ALLOWED_CIDRS,
    deniedCidrs: config.DEVICE_DENIED_CIDRS,
    allowHostnames: false,
    deniedPorts: config.DEVICE_DENIED_PORTS,
  });
  const proxy = new RtspReplayProxy({
    listenHost: config.RTSP_PROXY_LISTEN_HOST,
    listenPort: config.RTSP_PROXY_PORT,
    advertiseHost: config.RTSP_PROXY_ADVERTISE_HOST,
    policy,
    ...(config.RTSP_PROXY_ALLOWED_CLIENTS.length && { allowedClients: config.RTSP_PROXY_ALLOWED_CLIENTS }),
  });
  await proxy.start();
  proxy.on('sessionError', (sessionId: string, err: Error) => app.log.warn({ sessionId, err: err.message }, 'rtsp proxy session error'));

  // The event service needs the runtime (local watches) and vice versa: bind late.
  const eventSink: { events?: EventService } = {};
  const runtime = new DeviceRuntime({
    policy,
    proxy,
    log: (level, msg, data) => app.log[level]({ ...data }, msg),
    onEvent: (event) => eventSink.events?.ingest(event),
    onWatchState: (key, state, message) => eventSink.events?.handleWatchState(key, state, message),
  });

  const edge = new EdgeHub(db, app.log);
  const edgeLogs = new EdgeLogService(db, opts.now ? () => opts.now!().getTime() : undefined);
  const localGateway = opts.localGateway ?? runtime;
  const gateways: GatewayResolver = {
    async forSite(siteId) {
      return (await edge.siteMode(siteId)) === 'edge' ? edge.gatewayFor(siteId) : localGateway;
    },
  };

  const cipher = new CredentialCipher(config.CREDENTIAL_ENCRYPTION_KEY, config.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS);
  const mediamtx =
    opts.mediamtx ??
    new MediaMtxClient({
      apiUrl: config.MEDIAMTX_API_URL,
      webrtcUrl: config.MEDIAMTX_WEBRTC_URL,
      hlsUrl: config.MEDIAMTX_HLS_URL,
      user: config.MEDIAMTX_API_USER,
      pass: config.MEDIAMTX_API_PASS,
    });
  const media = createMediaResolver(edge, mediamtx);
  const devices = new DeviceService(db, cipher, gateways, config.DEVICE_TIMEOUT_MS);
  const streams = new StreamManager({ db, devices, gateways, media, log: app.log });
  const playback = new PlaybackManager({ devices, gateways, media, log: app.log });
  const auth = new AuthService(db, config.SESSION_TTL_HOURS * 3600_000);

  const permissions = new PermissionService(db);
  const rules = new RuleService(db);
  const alerts = new AlertService(db, permissions);
  const events = new EventService({
    db,
    devices,
    gateways,
    rules,
    alerts,
    log: app.log,
    defaultTimezone: config.SITE_TIMEZONE,
    watchEnabled: !opts.disableEventWatch,
  });
  const snapshotLinks = new SnapshotSigner(config.CREDENTIAL_ENCRYPTION_KEY);
  const push = new PushService({
    db,
    cipher,
    config,
    alerts,
    permissions,
    sender: opts.pushSender ?? new HttpsPushSender(),
    signer: snapshotLinks,
    log: app.log,
    ...(opts.now && { now: opts.now }),
  });
  push.start();
  eventSink.events = events;
  const analytics = new AnalyticsConfigService({
    db,
    devices,
    rules,
    edge,
    log: app.log,
    fps: config.ANALYTICS_FPS,
    motionThreshold: config.ANALYTICS_MOTION_THRESHOLD,
    timezone: config.SITE_TIMEZONE,
  });
  const workforce = createWorkforce({ db, config, devices, edge, push, log: app.log, ...(opts.mailer && { mailer: opts.mailer }), ...(opts.now && { now: opts.now }) });
  rules.onChange = (siteId) => analytics.schedule(siteId);
  devices.onDeviceChanged = ({ deviceId, siteId, kind }) => {
    if (kind === 'removed') void events.removeDevice(deviceId, siteId);
    else void events.syncDevice(deviceId, { reset: true });
    analytics.schedule(siteId);
    workforce.config.schedule(siteId);
  };
  edge.setEventSink({
    onEvent: (siteId, event) => events.ingest(event, { siteId }),
    onWatchState: (_siteId, key, state, message) => events.handleWatchState(key, state, message),
    onConnected: (siteId) => {
      void events.syncSite(siteId);
      void analytics.push(siteId);
      void workforce.config.push(siteId);
      void workforce.faceReembed.resumeSite(siteId).catch((err) => app.log.warn({ err: (err as Error).message }, 'face re-computation not resumed'));
    },
    onLogs: (siteId, lines) => void edgeLogs.ingest(siteId, lines).catch((err) => app.log.warn({ err: (err as Error).message }, 'edge logs not stored')),
    onWorkforceFaces: (siteId, shots) => void workforce.faceLearning.ingest(siteId, shots).catch((err) => app.log.warn({ err: (err as Error).message }, 'face snapshots not stored')),
    onWorkforceEvents: (siteId, batch) => workforce.ingest.ingest(siteId, batch),
    onWorkforceHealth: (siteId, health) => void workforce.ingest.health(siteId, health).catch((err) => app.log.warn({ err: (err as Error).message }, 'workforce health not stored')),
  });

  const ctx: AppContext = {
    config,
    db,
    log: app.log,
    cipher,
    policy,
    auth,
    permissions,
    gateways,
    devices,
    mediamtx,
    media,
    streams,
    playback,
    edge,
    edgeLogs,
    rules,
    alerts,
    events,
    analytics,
    push,
    snapshotLinks,
    workforce,
  };

  const bootstrap = await auth.ensureBootstrapAdmin(config.BOOTSTRAP_ADMIN_USERNAME, config.BOOTSTRAP_ADMIN_PASSWORD);
  if (bootstrap === 'created') app.log.warn('bootstrap admin user created from environment; change its password');
  if (bootstrap === 'skipped') app.log.warn('no users exist; set BOOTSTRAP_ADMIN_USERNAME/PASSWORD or run `npm run create-user`');

  await app.register(cookie);
  await app.register(rateLimit, { max: 600, timeWindow: '1 minute' });
  await app.register(websocket, { options: { maxPayload: 8 * 1024 * 1024 } });

  app.decorateRequest('user', null);
  app.addHook('onRequest', async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    const session = token ? await auth.resolveSession(token) : null;
    req.user = session?.user ?? null;
    if (token && session?.renewedUntil) {
      reply.setCookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'strict', secure: config.COOKIE_SECURE, path: '/', expires: session.renewedUntil });
    }
  });

  // CSRF defence on top of SameSite=Strict: reject cross-origin state-changing requests.
  app.addHook('onRequest', async (req, reply) => {
    if (!MUTATING.has(req.method) || !req.url.startsWith('/api/')) return;
    const origin = req.headers.origin;
    if (!origin) return; // non-browser clients
    const allowed = config.ALLOWED_ORIGINS.length ? config.ALLOWED_ORIGINS.includes(origin) : (() => {
      try {
        return new URL(origin).host === req.headers.host;
      } catch {
        return false;
      }
    })();
    if (!allowed) return reply.code(403).send({ error: { code: 'BAD_ORIGIN', message: 'cross-origin request refused' } });
  });

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
    return payload;
  });

  app.setErrorHandler((err, req, reply) => {
    let e: HttpError | null = null;
    if (err instanceof HttpError) e = err;
    else if (err instanceof DeviceError) e = deviceErrorToHttp(err);
    else if ((err as { statusCode?: number }).statusCode && (err as { statusCode: number }).statusCode < 500) {
      const status = (err as { statusCode: number }).statusCode;
      e = new HttpError(status, status === 429 ? 'RATE_LIMITED' : 'BAD_REQUEST', (err as Error).message);
    }
    if (!e) {
      req.log.error({ err }, 'unhandled error');
      return reply.code(500).send({ error: { code: 'INTERNAL', message: 'internal server error' } });
    }
    if (e.statusCode >= 500) req.log.warn({ code: e.code, msg: e.message }, 'request failed');
    return reply.code(e.statusCode).send({ error: { code: e.code, message: e.message, ...(e.details !== undefined && { details: e.details }) } });
  });

  const whep = new WhepRegistry();
  await authRoutes(app, ctx);
  await discoveryRoutes(app, ctx);
  await deviceRoutes(app, ctx);
  await mediaRoutes(app, ctx, whep);
  await playbackRoutes(app, ctx, whep);
  await ptzRoutes(app, ctx);
  await alertRoutes(app, ctx);
  await pushRoutes(app, ctx);
  await edgeRoutes(app, ctx);
  await workforceAdminRoutes(app, ctx);
  await workforcePeopleRoutes(app, ctx);
  await workforcePremisesRoutes(app, ctx);
  await workforceFaceRoutes(app, ctx);
  await systemRoutes(app, ctx, proxy);

  // Production: serve the built SPA from the same origin.
  if (config.WEB_DIST_DIR && existsSync(config.WEB_DIST_DIR)) {
    await app.register(fastifyStatic, { root: path.resolve(config.WEB_DIST_DIR), wildcard: true, index: ['index.html'] });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'route not found' } });
      return reply.sendFile('index.html');
    });
  }

  const health = new HealthMonitor({ devices, gateways, log: app.log, intervalMs: config.HEALTH_CHECK_INTERVAL_SEC * 1000 });
  ctx.health = health;
  if (!opts.disableHealthMonitor) health.start();
  if (!opts.disableWorkforceJobs) workforce.jobs.start();

  const purge = setInterval(() => void auth.purgeExpiredSessions().catch(() => undefined), 3600_000);
  purge.unref();

  // Alert retention: once shortly after start, then daily.
  const purgeAlerts = () =>
    void alerts
      .purgeOlderThan(config.ALERT_RETENTION_DAYS)
      .then((n) => n && app.log.info({ deleted: n }, 'purged old alerts'))
      .catch((err) => app.log.warn({ err: (err as Error).message }, 'alert retention failed'));
  const retentionTimer = setInterval(purgeAlerts, 24 * 3600_000);
  retentionTimer.unref();
  const retentionFirst = setTimeout(purgeAlerts, 60_000);
  retentionFirst.unref();
  const pruneLogs = () => void edgeLogs.prune(config.EDGE_LOG_RETENTION_HOURS).catch((err) => app.log.warn({ err: (err as Error).message }, 'edge log retention failed'));
  const logTimer = setInterval(pruneLogs, 3600_000);
  logTimer.unref();
  const logFirst = setTimeout(pruneLogs, 90_000);
  logFirst.unref();
  if (!opts.disableEventWatch) void events.start().catch((err) => app.log.warn({ err: (err as Error).message }, 'starting event watches failed'));

  return {
    app,
    ctx,
    proxy,
    runtime,
    async close() {
      clearInterval(purge);
      clearInterval(retentionTimer);
      clearTimeout(retentionFirst);
      clearInterval(logTimer);
      clearTimeout(logFirst);
      push.stop();
      alerts.closeAllStreams();
      analytics.stop();
      workforce.config.stop();
      workforce.jobs.stop();
      health.stop();
      await app.close();
      await playback.close();
      await runtime.close();
      await proxy.stop();
      if (!opts.db) await db.end();
    },
  };
}
