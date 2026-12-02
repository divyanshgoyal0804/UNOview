import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { PtzTarget } from '@unoview/device-sdk';
import type { AppContext } from '../../context.js';
import { authenticated, parse, requireUser, SESSION_COOKIE } from '../../http.js';
import { conflict, forbidden } from '../../lib/errors.js';
import { audit } from '../auth/auth-service.js';

const idParam = z.object({ id: z.guid() });
const axis = z.number().min(-1).max(1);
const presetToken = z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/);

/** Moves are a 2 Hz keepalive while a button is held: generous, bounded, and counted per session (the user is not resolved yet at rate-limit time). */
const moveLimit = {
  max: 600,
  timeWindow: '1 minute',
  keyGenerator: (req: FastifyRequest) => `ptz-move:${req.cookies?.[SESSION_COOKIE] ?? req.ip}`,
};

export async function ptzRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  /** Resolve camera + gateway for a PTZ call, enforcing permission and availability. */
  const resolve = async (req: FastifyRequest) => {
    const user = requireUser(req);
    const { id } = parse(idParam, req.params);
    const camera = await ctx.devices.getCamera(id); // 404 for unknown cameras
    if (!(await ctx.permissions.canPtz(user, id))) throw forbidden('no PTZ permission for this camera');
    if (!camera.ptz) throw conflict('PTZ is not available for this camera');
    const { ref, siteId } = await ctx.devices.ref(camera.deviceId);
    const gateway = await ctx.gateways.forSite(siteId);
    const target: PtzTarget = { channel: camera.channel, ...(camera.mainProfileToken && { profileToken: camera.mainProfileToken }) };
    return { user, camera, ref, gateway, target };
  };

  app.post('/api/cameras/:id/ptz/move', { preHandler: authenticated, config: { rateLimit: moveLimit } }, async (req) => {
    const body = parse(z.object({ pan: axis.default(0), tilt: axis.default(0), zoom: axis.default(0), speed: z.number().int().min(1).max(8).optional() }), req.body);
    const { gateway, ref, target } = await resolve(req);
    await gateway.ptzMove(ref, target, { pan: body.pan, tilt: body.tilt, zoom: body.zoom }, body.speed);
    return { ok: true };
  });

  app.post('/api/cameras/:id/ptz/stop', { preHandler: authenticated }, async (req) => {
    const { gateway, ref, target } = await resolve(req);
    await gateway.ptzStop(ref, target);
    return { ok: true };
  });

  app.get('/api/cameras/:id/ptz/presets', { preHandler: authenticated }, async (req) => {
    const { gateway, ref, target } = await resolve(req);
    return { presets: await gateway.ptzGetPresets(ref, target) };
  });

  app.post('/api/cameras/:id/ptz/presets/:token/goto', { preHandler: authenticated }, async (req) => {
    const { token } = parse(z.object({ token: presetToken }), req.params);
    const { gateway, ref, target } = await resolve(req);
    await gateway.ptzGotoPreset(ref, target, token);
    return { ok: true };
  });

  app.put('/api/cameras/:id/ptz/presets', { preHandler: authenticated }, async (req) => {
    const body = parse(z.object({ name: z.string().trim().min(1).max(64), token: presetToken.optional() }), req.body);
    const { gateway, ref, target, user, camera } = await resolve(req);
    const preset = await gateway.ptzSetPreset(ref, target, body.name, body.token);
    await audit(ctx.db, { userId: user.id, action: 'ptz.preset.save', target: camera.id, detail: { token: preset.token, name: preset.name }, ip: req.ip });
    return { preset };
  });

  app.delete('/api/cameras/:id/ptz/presets/:token', { preHandler: authenticated }, async (req) => {
    const { token } = parse(z.object({ token: presetToken }), req.params);
    const { gateway, ref, target, user, camera } = await resolve(req);
    await gateway.ptzRemovePreset(ref, target, token);
    await audit(ctx.db, { userId: user.id, action: 'ptz.preset.delete', target: camera.id, detail: { token }, ip: req.ip });
    return { ok: true };
  });

  app.post('/api/cameras/:id/ptz/focus', { preHandler: authenticated, config: { rateLimit: moveLimit } }, async (req) => {
    const { dir } = parse(z.object({ dir: z.enum(['near', 'far', 'stop']) }), req.body);
    const { gateway, ref, target } = await resolve(req);
    await gateway.ptzFocus(ref, target, dir);
    return { ok: true };
  });

  app.post('/api/cameras/:id/ptz/iris', { preHandler: authenticated, config: { rateLimit: moveLimit } }, async (req) => {
    const { dir } = parse(z.object({ dir: z.enum(['open', 'close', 'stop']) }), req.body);
    const { gateway, ref, target } = await resolve(req);
    await gateway.ptzIris(ref, target, dir);
    return { ok: true };
  });
}
