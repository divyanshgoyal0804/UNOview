import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { adminOnly, parse, requireUser } from '../../http.js';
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
}
