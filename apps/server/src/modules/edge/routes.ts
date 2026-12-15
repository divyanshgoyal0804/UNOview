import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { adminOnly, parse, requireUser, SESSION_COOKIE } from '../../http.js';
import { badRequest } from '../../lib/errors.js';
import { audit } from '../auth/auth-service.js';

export async function edgeRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  /**
   * Edge agents dial OUT to this endpoint (no inbound access to the customer network needed).
   * Authentication: `Authorization: Bearer <agentId>.<secret>` checked before the upgrade completes.
   */
  app.get(
    '/api/edge/connect',
    {
      websocket: true,
      preValidation: async (req, reply) => {
        const auth = await ctx.edge.authenticate(req.headers.authorization);
        if (!auth) {
          await audit(ctx.db, { action: 'edge.auth_failed', ip: req.ip });
          return reply.code(401).send({ error: { code: 'UNAUTHENTICATED', message: 'invalid edge agent credentials' } });
        }
        (req as unknown as { edgeAuth: typeof auth }).edgeAuth = auth;
      },
    },
    (socket, req) => {
      const auth = (req as unknown as { edgeAuth: { agentId: string; siteId: string } }).edgeAuth;
      ctx.edge.attach(auth.agentId, auth.siteId, socket, req.ip);
    },
  );

  app.get('/api/sites', { preHandler: adminOnly }, async () => ({ sites: await ctx.edge.listSites() }));

  app.post('/api/sites', { preHandler: adminOnly }, async (req, reply) => {
    const body = parse(z.object({ name: z.string().trim().min(1).max(128), mode: z.enum(['local', 'edge']) }), req.body);
    const { rows } = await ctx.db.query('INSERT INTO sites (name, mode) VALUES ($1, $2) RETURNING id', [body.name, body.mode]);
    await ctx.rules.seedDefaults(rows[0].id);
    await audit(ctx.db, { userId: requireUser(req).id, action: 'site.create', target: rows[0].id, ip: req.ip });
    return reply.code(201).send({ site: { id: rows[0].id, ...body } });
  });

  /** Issue (or rotate) the edge agent token. Shown once; only its hash is stored. */
  app.post('/api/sites/:id/edge-agent', { preHandler: adminOnly }, async (req, reply) => {
    const { id } = parse(z.object({ id: z.guid() }), req.params);
    const body = parse(z.object({ name: z.string().trim().min(1).max(128).default('edge-agent') }), req.body ?? {});
    if ((await ctx.edge.siteMode(id)) !== 'edge') throw badRequest('site is not an edge site');
    const cred = await ctx.edge.provision(id, body.name);
    await audit(ctx.db, { userId: requireUser(req).id, action: 'edge.provision', target: id, ip: req.ip });
    return reply.code(201).send({ agentId: cred.agentId, token: cred.token, note: 'store this token in the edge agent config; it is not shown again' });
  });

  app.delete('/api/sites/:id/edge-agent', { preHandler: adminOnly }, async (req) => {
    const { id } = parse(z.object({ id: z.guid() }), req.params);
    await ctx.edge.revoke(id);
    await audit(ctx.db, { userId: requireUser(req).id, action: 'edge.revoke', target: id, ip: req.ip });
    return { ok: true };
  });

  // ---------------- edge machine logs (admin only: they describe the customer's network) ----------------

  const siteParam = z.object({ id: z.guid() });
  const logFilters = z.object({
    level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
    source: z.string().max(64).optional(),
    q: z.string().trim().max(200).optional(),
  });

  /** History, newest page by default; `before` scrolls back, `after` catches up from a known line. */
  app.get('/api/sites/:id/logs', { preHandler: adminOnly }, async (req) => {
    const { id } = parse(siteParam, req.params);
    await ctx.edge.siteMode(id);
    const q = parse(
      logFilters.extend({
        limit: z.coerce.number().int().min(1).max(1000).default(300),
        before: z.coerce.number().int().min(1).optional(),
        after: z.coerce.number().int().min(0).optional(),
      }),
      req.query,
    );
    const { limit, before, after, level, source, q: text } = q;
    const lines = await ctx.edgeLogs.list(id, { limit, ...(before !== undefined && { before }), ...(after !== undefined && { after }), ...(level && { level }), ...(source && { source }), ...(text && { q: text }) });
    return { lines, sources: await ctx.edgeLogs.sources(id), online: ctx.edge.isOnline(id) };
  });

  /**
   * Live tail (server-sent events). `after` = last line id the page already has; missed lines are replayed first, then
   * new ones stream as `log` events. Ends on logout / expired session.
   */
  app.get('/api/sites/:id/logs/stream', { preHandler: adminOnly }, async (req, reply) => {
    const { id } = parse(siteParam, req.params);
    await ctx.edge.siteMode(id);
    const { after, level, source, q: text } = parse(logFilters.extend({ after: z.coerce.number().int().min(0).default(0) }), req.query);
    const token = req.cookies[SESSION_COOKIE] ?? '';
    const RANK = { debug: 0, info: 1, warn: 2, error: 3 } as const;
    const wants = (l: { level: keyof typeof RANK; source: string; msg: string }) =>
      (!level || RANK[l.level] >= RANK[level]) && (!source || l.source === source) && (!text || l.msg.toLowerCase().includes(text.toLowerCase()));

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    raw.write('retry: 3000\n: connected\n\n');

    let closed = false;
    let lastId = after;
    let ready = false;
    const buffered: ReturnType<typeof Object>[] = [];
    const write = (lines: { id: number; level: keyof typeof RANK; source: string; msg: string }[]) => {
      const fresh = lines.filter((l) => l.id > lastId);
      if (!fresh.length || closed) return;
      lastId = fresh[fresh.length - 1]!.id;
      const shown = fresh.filter(wants);
      if (shown.length) raw.write(`event: log\ndata: ${JSON.stringify({ lines: shown, online: ctx.edge.isOnline(id) })}\n\n`);
    };
    const onLines = (siteId: string, lines: Parameters<typeof write>[0]) => {
      if (siteId !== id) return;
      if (ready) write(lines);
      else buffered.push(lines);
    };
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      ctx.edgeLogs.off('lines', onLines);
      unregister();
      raw.end();
    };
    const heartbeat = setInterval(() => {
      void ctx.auth.sessionValid(token).then((ok) => (ok ? !closed && raw.write(`: hb ${ctx.edge.isOnline(id) ? 'online' : 'offline'}\n\n`) : close()), () => undefined);
    }, ctx.config.ALERT_STREAM_HEARTBEAT_MS);
    const unregister = ctx.alerts.registerStream(token, close);
    ctx.edgeLogs.on('lines', onLines);
    req.raw.on('close', close);

    // Subscribe first, then replay what the page missed, then flush anything that arrived meanwhile (deduplicated by id).
    try {
      if (after > 0) {
        const missed = await ctx.edgeLogs.list(id, { after, limit: 1000, ...(level && { level }), ...(source && { source }), ...(text && { q: text }) });
        write(missed);
        if (missed.length) lastId = Math.max(lastId, missed[missed.length - 1]!.id);
      }
    } catch {
      /* the live part still works */
    }
    ready = true;
    for (const b of buffered.splice(0)) write(b as Parameters<typeof write>[0]);
  });
}
