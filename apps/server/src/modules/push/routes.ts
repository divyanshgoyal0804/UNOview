import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { authenticated, parse, requireUser, SESSION_COOKIE } from '../../http.js';
import { sha256 } from '../../lib/crypto.js';
import { notFound } from '../../lib/errors.js';
import { settingsSchema, subscriptionSchema } from './push-service.js';

export async function pushRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const push = ctx.push;

  app.get('/api/push/public-key', { preHandler: authenticated }, async () => ({ publicKey: await push.publicKey() }));

  app.get('/api/push/subscriptions', { preHandler: authenticated }, async (req) => ({ subscriptions: await push.listSubscriptions(requireUser(req).id) }));

  app.post('/api/push/subscriptions', { preHandler: authenticated }, async (req, reply) => {
    const body = parse(subscriptionSchema, req.body);
    const sub = await push.upsertSubscription(requireUser(req).id, sha256(req.cookies[SESSION_COOKIE] ?? ''), body, req.headers['user-agent']);
    return reply.code(201).send({ subscription: sub });
  });

  app.delete('/api/push/subscriptions', { preHandler: authenticated }, async (req) => {
    const { endpoint } = parse(z.object({ endpoint: z.string().max(2048) }), req.body);
    return { ok: true, removed: await push.removeByEndpoint(requireUser(req).id, endpoint) };
  });

  app.delete('/api/push/subscriptions/:id', { preHandler: authenticated }, async (req) => {
    const { id } = parse(z.object({ id: z.guid() }), req.params);
    if (!(await push.removeById(requireUser(req).id, id))) throw notFound('subscription');
    return { ok: true };
  });

  app.post('/api/push/test', { preHandler: authenticated, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req) => push.sendTest(requireUser(req).id));

  app.get('/api/push/settings', { preHandler: authenticated }, async (req) => {
    const user = requireUser(req);
    return { settings: await push.getSettings(user.id), options: await push.options(user) };
  });

  app.put('/api/push/settings', { preHandler: authenticated }, async (req) => {
    const user = requireUser(req);
    return { settings: await push.saveSettings(user, parse(settingsSchema, req.body)) };
  });
}
