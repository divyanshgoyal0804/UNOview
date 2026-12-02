import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { authenticated, parse, requireUser } from '../../http.js';
import { forbidden } from '../../lib/errors.js';
import { answerWhep, proxyHls, refuseRemoteHls, type WhepRegistry } from '../media/routes.js';

const isoDate = z
  .string()
  .datetime({ offset: true })
  .transform((s) => new Date(s));
const pbParam = z.object({ id: z.string().regex(/^[0-9a-f]{24}$/) });
const scale = z.number().refine((n) => n !== 0 && Math.abs(n) <= 16, 'scale must be non-zero, |scale| <= 16');

export async function playbackRoutes(app: FastifyInstance, ctx: AppContext, whep: WhepRegistry): Promise<void> {
  const cameraFor = async (user: ReturnType<typeof requireUser>, id: string) => {
    if (!(await ctx.permissions.canAccessCamera(user, id, 'playback'))) throw forbidden('no playback permission for this camera');
    return ctx.devices.getCamera(id);
  };

  app.get('/api/cameras/:id/recordings', { preHandler: authenticated }, async (req) => {
    const user = requireUser(req);
    const { id } = parse(z.object({ id: z.guid() }), req.params);
    const q = parse(z.object({ from: isoDate, to: isoDate }), req.query);
    const camera = await cameraFor(user, id);
    const result = await ctx.playback.search(camera, q.from, q.to);
    return user.role === 'admin' ? result : { ...result, recordings: result.recordings.map(({ sourceId: _s, ...r }) => r) };
  });

  app.post('/api/cameras/:id/playback', { preHandler: authenticated }, async (req, reply) => {
    const user = requireUser(req);
    const { id } = parse(z.object({ id: z.guid() }), req.params);
    const body = parse(z.object({ start: isoDate, end: isoDate.optional(), scale: scale.optional(), recordingToken: z.string().max(128).optional() }), req.body);
    const camera = await cameraFor(user, id);
    const state = await ctx.playback.start(user.id, camera, body);
    return reply.code(201).send({ playback: state });
  });

  app.get('/api/playback/:id', { preHandler: authenticated }, async (req) => {
    const { id } = parse(pbParam, req.params);
    return { playback: await ctx.playback.state(id, requireUser(req).id) };
  });

  app.post('/api/playback/:id/pause', { preHandler: authenticated }, async (req) => {
    const { id } = parse(pbParam, req.params);
    return { playback: await ctx.playback.pause(id, requireUser(req).id) };
  });

  app.post('/api/playback/:id/resume', { preHandler: authenticated }, async (req) => {
    const { id } = parse(pbParam, req.params);
    return { playback: await ctx.playback.resume(id, requireUser(req).id) };
  });

  app.post('/api/playback/:id/seek', { preHandler: authenticated }, async (req) => {
    const { id } = parse(pbParam, req.params);
    const body = parse(z.object({ position: isoDate }), req.body);
    return { playback: await ctx.playback.seek(id, requireUser(req).id, body.position) };
  });

  app.post('/api/playback/:id/speed', { preHandler: authenticated }, async (req) => {
    const { id } = parse(pbParam, req.params);
    const body = parse(z.object({ scale }), req.body);
    return { playback: await ctx.playback.setSpeed(id, requireUser(req).id, body.scale) };
  });

  app.delete('/api/playback/:id', { preHandler: authenticated }, async (req) => {
    const { id } = parse(pbParam, req.params);
    await ctx.playback.stop(id, requireUser(req).id);
    return { ok: true };
  });

  app.post('/api/playback/:id/whep', { preHandler: authenticated }, async (req, reply) => {
    const user = requireUser(req);
    const { id } = parse(pbParam, req.params);
    const { pathName, siteId } = ctx.playback.pathFor(id, user.id);
    return answerWhep(ctx, whep, reply, user.id, siteId, pathName, req.body, async () => (await ctx.playback.state(id, user.id)).error);
  });

  app.get('/api/playback/:id/hls/:file', { preHandler: authenticated }, async (req, reply) => {
    const user = requireUser(req);
    const { id, file } = parse(pbParam.extend({ file: z.string().regex(/^[\w.-]{1,128}$/) }), req.params);
    const { pathName, siteId } = ctx.playback.pathFor(id, user.id);
    await refuseRemoteHls(ctx, siteId);
    return proxyHls(ctx, reply, pathName, file, req.url);
  });
}
