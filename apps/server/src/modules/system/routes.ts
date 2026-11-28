import os from 'node:os';
import type { FastifyInstance } from 'fastify';
import type { RtspReplayProxy } from '@unoview/device-sdk';
import type { AppContext } from '../../context.js';
import { adminOnly } from '../../http.js';

export async function systemRoutes(app: FastifyInstance, ctx: AppContext, proxy: RtspReplayProxy): Promise<void> {
  /** Unauthenticated liveness: reveals nothing beyond "up". */
  app.get('/api/health', async () => {
    let db = false;
    try {
      await ctx.db.query('SELECT 1');
      db = true;
    } catch {
      /* down */
    }
    return { ok: db, db };
  });

  app.get('/api/system/info', { preHandler: adminOnly }, async () => {
    const mediamtx = await ctx.mediamtx.health();
    const { rows } = await ctx.db.query(
      `SELECT (SELECT count(*) FROM devices)::int AS devices, (SELECT count(*) FROM cameras)::int AS cameras,
              (SELECT count(*) FROM users)::int AS users, (SELECT count(*) FROM devices WHERE status = 'online')::int AS online`,
    );
    return {
      version: '0.1.0',
      node: process.version,
      hostname: os.hostname(),
      uptimeSec: Math.round(process.uptime()),
      environment: ctx.config.NODE_ENV,
      mediaGateway: mediamtx,
      rtspProxy: { port: proxy.listeningPort, sessions: proxy.listSessions().length, advertiseHost: ctx.config.RTSP_PROXY_ADVERTISE_HOST },
      livePaths: ctx.streams.list().length,
      playbackSessions: ctx.playback.count(),
      counts: rows[0],
      networkPolicy: { allowedCidrs: ctx.config.DEVICE_ALLOWED_CIDRS, deniedCidrs: ctx.config.DEVICE_DENIED_CIDRS },
      discoveryUnauthenticated: ctx.config.DISCOVERY_DEV_UNAUTHENTICATED,
    };
  });

  app.get('/api/system/audit', { preHandler: adminOnly }, async () => {
    const { rows } = await ctx.db.query(
      'SELECT a.at, a.action, a.target, a.detail, a.ip, u.username FROM audit_log a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.at DESC LIMIT 200',
    );
    return { entries: rows };
  });
}
