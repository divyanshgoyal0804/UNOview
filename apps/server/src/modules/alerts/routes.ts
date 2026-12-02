import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { adminOnly, authenticated, parse, requireUser, SESSION_COOKIE } from '../../http.js';
import { badRequest, forbidden } from '../../lib/errors.js';
import { audit } from '../auth/auth-service.js';
import { ALERT_STATUSES, ruleCreateSchema, rulePatchSchema, SEVERITIES } from './types.js';

const idParam = z.object({ id: z.guid() });
const siteParam = z.object({ siteId: z.guid() });
const ruleParams = z.object({ siteId: z.guid(), ruleId: z.guid() });

const listQuery = z.object({
  siteId: z.guid().optional(),
  cameraId: z.guid().optional(),
  severity: z.enum(SEVERITIES).optional(),
  status: z.enum(ALERT_STATUSES).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(200).optional(),
});

export async function alertRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  // ---------------- alerts (any signed-in user; filtered by camera access) ----------------

  app.get('/api/alerts', { preHandler: authenticated }, async (req) => {
    const q = parse(listQuery, req.query);
    const { limit, cursor, ...filters } = q;
    return ctx.alerts.list(requireUser(req), filters, { limit, cursor });
  });

  app.get('/api/alerts/summary', { preHandler: authenticated }, async (req) => ctx.alerts.summary(requireUser(req)));

  /**
   * Server-sent events: `alert.created` / `alert.updated` (data = {alert, reason}), a comment heartbeat,
   * permission-filtered per event. The stream ends on logout or when the session expires/is disabled.
   */
  app.get('/api/alerts/stream', { preHandler: authenticated }, async (req, reply) => {
    const user = requireUser(req);
    const token = req.cookies[SESSION_COOKIE] ?? '';
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    raw.write('retry: 5000\n: connected\n\n');

    let closed = false;
    let queue: Promise<void> = Promise.resolve();
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      ctx.alerts.off('alert', onAlert);
      unregister();
      raw.end();
    };
    const write = (chunk: string) => {
      if (!closed) raw.write(chunk);
    };
    const onAlert = (e: Parameters<Parameters<typeof ctx.alerts.on>[1]>[0]) => {
      // Serialize so permission lookups cannot reorder events.
      queue = queue.then(async () => {
        if (closed || !(await ctx.alerts.canView(user, e.alert))) return;
        write(`event: alert.${e.type}\ndata: ${JSON.stringify({ reason: e.reason, alert: e.alert })}\n\n`);
      }).catch(() => undefined);
    };
    const heartbeat = setInterval(() => {
      void ctx.auth.sessionValid(token).then((ok) => (ok ? write(': hb\n\n') : close()), () => undefined);
    }, ctx.config.ALERT_STREAM_HEARTBEAT_MS);
    const unregister = ctx.alerts.registerStream(token, close);
    ctx.alerts.on('alert', onAlert);
    req.raw.on('close', close);
  });

  app.get('/api/alerts/:id', { preHandler: authenticated }, async (req) => {
    const { id } = parse(idParam, req.params);
    return { alert: await ctx.alerts.getVisible(requireUser(req), id) };
  });

  /**
   * Snapshot JPEG. Two ways in: the session cookie (the app), or a short-lived signed link (`exp` + `sig`, bound to
   * this alert id) that notifications carry so a service worker can show the image without a cookie.
   */
  app.get('/api/alerts/:id/snapshot', async (req, reply) => {
    const { id } = parse(idParam, req.params);
    const { sig, exp } = parse(z.object({ sig: z.string().max(128).optional(), exp: z.coerce.number().int().optional() }), req.query);
    let jpeg: Buffer;
    if (sig !== undefined || exp !== undefined) {
      if (sig === undefined || exp === undefined || !ctx.snapshotLinks.verify(id, sig, exp)) throw forbidden('snapshot link is invalid or has expired');
      jpeg = await ctx.alerts.snapshotById(id);
      reply.header('Cache-Control', 'private, max-age=300');
    } else {
      jpeg = await ctx.alerts.snapshot(requireUser(req), id);
      reply.header('Cache-Control', 'private, max-age=3600');
    }
    return reply.header('Content-Type', 'image/jpeg').send(jpeg);
  });

  app.post('/api/alerts/:id/ack', { preHandler: authenticated }, async (req) => {
    const { id } = parse(idParam, req.params);
    const user = requireUser(req);
    const alert = await ctx.alerts.acknowledge(user, id);
    await audit(ctx.db, { userId: user.id, action: 'alert.ack', target: id, ip: req.ip });
    return { alert };
  });

  app.post('/api/alerts/:id/resolve', { preHandler: authenticated }, async (req) => {
    const { id } = parse(idParam, req.params);
    const user = requireUser(req);
    const alert = await ctx.alerts.resolve(user, id);
    await audit(ctx.db, { userId: user.id, action: 'alert.resolve', target: id, ip: req.ip });
    return { alert };
  });

  /** Diagnostics: state of every event watch reported to central (admin). */
  app.get('/api/alerts/watchers', { preHandler: adminOnly }, async () => ({ watchers: ctx.events.watchStatuses() }));

  // ---------------- rules (admin) ----------------

  app.get('/api/sites/:siteId/rules', { preHandler: adminOnly }, async (req) => {
    const { siteId } = parse(siteParam, req.params);
    return { rules: await ctx.rules.list(siteId) };
  });

  app.post('/api/sites/:siteId/rules', { preHandler: adminOnly }, async (req, reply) => {
    const { siteId } = parse(siteParam, req.params);
    const body = parse(ruleCreateSchema, req.body);
    const rule = await ctx.rules.create(siteId, body);
    await audit(ctx.db, { userId: requireUser(req).id, action: 'rule.create', target: rule.id, detail: { siteId, name: rule.name }, ip: req.ip });
    return reply.code(201).send({ rule });
  });

  app.get('/api/sites/:siteId/rules/:ruleId', { preHandler: adminOnly }, async (req) => {
    const { siteId, ruleId } = parse(ruleParams, req.params);
    return { rule: await ctx.rules.get(siteId, ruleId) };
  });

  const patch = async (req: Parameters<typeof requireUser>[0]) => {
    const { siteId, ruleId } = parse(ruleParams, req.params);
    const body = parse(rulePatchSchema, req.body);
    if (!Object.keys(body).length) throw badRequest('nothing to update');
    const rule = await ctx.rules.update(siteId, ruleId, body as never);
    await audit(ctx.db, { userId: requireUser(req).id, action: 'rule.update', target: ruleId, detail: { siteId, fields: Object.keys(body) }, ip: req.ip });
    return { rule };
  };
  app.patch('/api/sites/:siteId/rules/:ruleId', { preHandler: adminOnly }, patch);
  app.put('/api/sites/:siteId/rules/:ruleId', { preHandler: adminOnly }, patch);

  app.delete('/api/sites/:siteId/rules/:ruleId', { preHandler: adminOnly }, async (req) => {
    const { siteId, ruleId } = parse(ruleParams, req.params);
    await ctx.rules.remove(siteId, ruleId);
    await audit(ctx.db, { userId: requireUser(req).id, action: 'rule.delete', target: ruleId, detail: { siteId }, ip: req.ip });
    return { ok: true };
  });
}
