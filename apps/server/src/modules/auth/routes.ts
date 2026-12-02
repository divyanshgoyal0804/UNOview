import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { adminOnly, authenticated, parse, requireUser, SESSION_COOKIE } from '../../http.js';
import { badRequest } from '../../lib/errors.js';
import { audit } from './auth-service.js';

const loginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(1).max(256),
});

const roleSchema = z.enum(['admin', 'operator', 'viewer']);
const usernameSchema = z
  .string()
  .trim()
  .min(3)
  .max(64)
  .regex(/^[a-zA-Z0-9._@-]+$/, 'letters, digits and . _ @ - only');

export async function authRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.post('/api/auth/login', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const body = parse(loginSchema, req.body);
    const result = await ctx.auth.login(body.username, body.password, { ip: req.ip, userAgent: req.headers['user-agent'] });
    if (!result) {
      await audit(ctx.db, { action: 'auth.login_failed', target: body.username.slice(0, 64), ip: req.ip });
      return reply.code(401).send({ error: { code: 'INVALID_CREDENTIALS', message: 'invalid username or password' } });
    }
    reply.setCookie(SESSION_COOKIE, result.token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: ctx.config.COOKIE_SECURE,
      path: '/',
      expires: result.expiresAt,
    });
    await audit(ctx.db, { userId: result.user.id, action: 'auth.login', ip: req.ip });
    return { user: result.user, expiresAt: result.expiresAt.toISOString() };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) {
      await ctx.auth.logout(token);
      ctx.alerts.closeStreamsForSession(token);
    }
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/auth/me', { preHandler: authenticated }, async (req) => ({ user: requireUser(req) }));

  // ---- user administration (admin) ----
  app.get('/api/users', { preHandler: adminOnly }, async () => ({ users: await ctx.auth.listUsers() }));

  app.post('/api/users', { preHandler: adminOnly }, async (req, reply) => {
    const body = parse(
      z.object({ username: usernameSchema, password: z.string(), role: roleSchema, displayName: z.string().trim().max(128).optional() }),
      req.body,
    );
    const user = await ctx.auth.createUser(body);
    await audit(ctx.db, { userId: requireUser(req).id, action: 'user.create', target: user.id, ip: req.ip });
    return reply.code(201).send({ user });
  });

  app.patch('/api/users/:id', { preHandler: adminOnly }, async (req) => {
    const { id } = parse(z.object({ id: z.guid() }), req.params);
    const body = parse(
      z.object({ role: roleSchema.optional(), disabled: z.boolean().optional(), displayName: z.string().trim().max(128).optional(), password: z.string().optional() }),
      req.body,
    );
    const me = requireUser(req);
    if (id === me.id && (body.disabled || (body.role && body.role !== 'admin'))) throw badRequest('you cannot demote or disable yourself');
    const user = await ctx.auth.updateUser(id, body);
    await audit(ctx.db, { userId: me.id, action: 'user.update', target: id, detail: { fields: Object.keys(body) }, ip: req.ip });
    return { user };
  });

  app.delete('/api/users/:id', { preHandler: adminOnly }, async (req) => {
    const { id } = parse(z.object({ id: z.guid() }), req.params);
    const me = requireUser(req);
    if (id === me.id) throw badRequest('you cannot delete yourself');
    await ctx.auth.deleteUser(id);
    await audit(ctx.db, { userId: me.id, action: 'user.delete', target: id, ip: req.ip });
    return { ok: true };
  });

  app.get('/api/users/:id/permissions', { preHandler: adminOnly }, async (req) => {
    const { id } = parse(z.object({ id: z.guid() }), req.params);
    return { permissions: await ctx.permissions.listForUser(id) };
  });

  app.put('/api/users/:id/permissions', { preHandler: adminOnly }, async (req) => {
    const { id } = parse(z.object({ id: z.guid() }), req.params);
    const body = parse(
      z.object({
        permissions: z
          .array(z.object({ cameraId: z.guid(), canLive: z.boolean(), canPlayback: z.boolean(), canPtz: z.boolean().default(false) }))
          .max(10_000),
      }),
      req.body,
    );
    await ctx.permissions.replaceForUser(id, body.permissions);
    await audit(ctx.db, { userId: requireUser(req).id, action: 'user.permissions', target: id, detail: { count: body.permissions.length }, ip: req.ip });
    return { ok: true };
  });
}
