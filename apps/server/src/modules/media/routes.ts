import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { authenticated, parse, requireUser } from '../../http.js';
import { badRequest, forbidden, HttpError, notFound } from '../../lib/errors.js';
import { MediaMtxError } from '@unoview/device-sdk';
import { iceServersFor } from './ice.js';

interface WhepSession {
  userId: string;
  siteId: string;
  /** MediaMTX session location on the site's media gateway; server-side only. */
  sessionKey: string;
  pathName: string;
  createdAt: number;
}

/**
 * Browser-facing WHEP signalling proxy. The browser only ever sees
 * /api/media/whep/<opaque id>; MediaMTX paths, its credentials and camera
 * addresses are never exposed. Media (SRTP) flows browser <-> MediaMTX ICE port.
 */
export class WhepRegistry {
  private readonly sessions = new Map<string, WhepSession>();

  add(s: Omit<WhepSession, 'createdAt'>): string {
    this.gc();
    const id = randomBytes(16).toString('hex');
    this.sessions.set(id, { ...s, createdAt: Date.now() });
    return id;
  }

  get(id: string, userId: string): WhepSession {
    const s = this.sessions.get(id);
    if (!s) throw notFound('WHEP session');
    if (s.userId !== userId) throw forbidden();
    return s;
  }

  delete(id: string): void {
    this.sessions.delete(id);
  }

  private gc(): void {
    const cutoff = Date.now() - 24 * 3600_000;
    for (const [id, s] of this.sessions) if (s.createdAt < cutoff) this.sessions.delete(id);
  }
}

const streamParams = z.object({ id: z.guid(), stream: z.enum(['main', 'sub']) });

/** Proxy a WHEP offer for a MediaMTX path and answer the browser. */
export async function answerWhep(
  ctx: AppContext,
  registry: WhepRegistry,
  reply: FastifyReply,
  userId: string,
  siteId: string,
  pathName: string,
  offer: unknown,
  /** Explains a failure in device terms (e.g. the RTSP proxy's last upstream error). */
  explain?: () => Promise<string | null>,
): Promise<FastifyReply> {
  if (typeof offer !== 'string' || !offer.startsWith('v=0')) throw badRequest('expected an SDP offer (application/sdp)');
  try {
    const res = await (await ctx.media.forSite(siteId)).whepOffer(pathName, offer);
    if (!res.sessionKey) throw new HttpError(502, 'MEDIA_GATEWAY', 'media gateway returned no session location');
    const id = registry.add({ userId, siteId, sessionKey: res.sessionKey, pathName });
    reply.code(201).header('Content-Type', 'application/sdp').header('Location', `/api/media/whep/${id}`);
    if (res.etag) reply.header('ETag', res.etag);
    if (res.link) reply.header('Link', res.link);
    return reply.send(res.answer);
  } catch (err) {
    if (err instanceof MediaMtxError) {
      // 404/504 from MediaMTX = the source did not start (device unreachable, wrong port, starting).
      const cause = (await explain?.().catch(() => null)) ?? null;
      if (err.status === 404 || err.status === 504 || (err.status === 400 && /timed out|no stream|not ready/i.test(err.message))) {
        throw new HttpError(503, 'STREAM_UNAVAILABLE', cause ? `the device stream could not be opened: ${cause}` : 'the stream is not available yet (device unreachable or still starting)');
      }
      throw new HttpError(502, 'MEDIA_GATEWAY', err.message);
    }
    throw err;
  }
}

export async function mediaRoutes(app: FastifyInstance, ctx: AppContext, registry: WhepRegistry): Promise<void> {
  app.addContentTypeParser(['application/sdp', 'application/trickle-ice-sdpfrag'], { parseAs: 'string', bodyLimit: 64 * 1024 }, (_req, body, done) =>
    done(null, body),
  );

  const camFor = async (userId: AuthLike, cameraId: string, kind: 'live' | 'playback') => {
    if (!(await ctx.permissions.canAccessCamera(userId, cameraId, kind))) throw forbidden('no permission for this camera');
    return ctx.devices.getCamera(cameraId);
  };
  type AuthLike = ReturnType<typeof requireUser>;

  app.post('/api/cameras/:id/live/:stream/whep', { preHandler: authenticated }, async (req, reply) => {
    const user = requireUser(req);
    const { id, stream } = parse(streamParams, req.params);
    const camera = await camFor(user, id, 'live');
    const pathName = await ctx.streams.ensure(camera, stream);
    return answerWhep(ctx, registry, reply, user.id, camera.siteId, pathName, req.body, async () => (await ctx.streams.status(id, stream)).error);
  });

  app.patch('/api/media/whep/:sid', { preHandler: authenticated }, async (req, reply) => {
    const user = requireUser(req);
    const { sid } = parse(z.object({ sid: z.string().regex(/^[0-9a-f]{32}$/) }), req.params);
    const s = registry.get(sid, user.id);
    const status = await (await ctx.media.forSite(s.siteId)).whepSession(s.sessionKey, 'PATCH', String(req.body ?? ''), 'application/trickle-ice-sdpfrag', req.headers['if-match']);
    return reply.code(status === 204 || status === 200 ? 204 : status).send();
  });

  app.delete('/api/media/whep/:sid', { preHandler: authenticated }, async (req, reply) => {
    const user = requireUser(req);
    const { sid } = parse(z.object({ sid: z.string().regex(/^[0-9a-f]{32}$/) }), req.params);
    const s = registry.get(sid, user.id);
    registry.delete(sid);
    await ctx.media.forSite(s.siteId).then((m) => m.whepSession(s.sessionKey, 'DELETE')).catch(() => undefined);
    return reply.code(200).send({ ok: true });
  });

  // HLS fallback: playlist and segments proxied with auth.
  app.get('/api/cameras/:id/live/:stream/hls/:file', { preHandler: authenticated }, async (req, reply) => {
    const user = requireUser(req);
    const { id, stream, file } = parse(streamParams.extend({ file: z.string().regex(/^[\w.-]{1,128}$/) }), req.params);
    const camera = await camFor(user, id, 'live');
    await refuseRemoteHls(ctx, camera.siteId);
    const pathName = await ctx.streams.ensure(camera, stream);
    return proxyHls(ctx, reply, pathName, file, req.url);
  });

  app.get('/api/media/ice-servers', { preHandler: authenticated }, async (req, reply) => {
    const user = requireUser(req);
    reply.header('Cache-Control', 'no-store');
    return { iceServers: iceServersFor(ctx.config, user.id) };
  });

  app.get('/api/cameras/:id/live/:stream/status', { preHandler: authenticated }, async (req) => {
    const user = requireUser(req);
    const { id, stream } = parse(streamParams, req.params);
    await camFor(user, id, 'live');
    return { status: await ctx.streams.status(id, stream) };
  });
}

export async function proxyHls(ctx: AppContext, reply: FastifyReply, pathName: string, file: string, url: string): Promise<FastifyReply> {
  const qIndex = url.indexOf('?');
  const query = qIndex >= 0 ? url.slice(qIndex) : '';
  const res = await ctx.mediamtx.hlsFetch(pathName, file, query);
  reply.code(res.status);
  for (const h of ['content-type', 'cache-control']) {
    const v = res.headers.get(h);
    if (v) reply.header(h, v);
  }
  return reply.send(Buffer.from(await res.arrayBuffer()));
}

/** Remote sites serve WebRTC straight from the edge machine; there is no HLS there. */
export async function refuseRemoteHls(ctx: AppContext, siteId: string): Promise<void> {
  if (await ctx.media.isRemote(siteId)) throw new HttpError(409, 'REMOTE_WEBRTC_ONLY', 'this camera is at a remote site and is available over WebRTC only');
}
