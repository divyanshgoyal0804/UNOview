import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { adminOnly, authenticated, parse, requireUser } from '../../http.js';
import { badRequest, forbidden, HttpError } from '../../lib/errors.js';
import { audit } from '../auth/auth-service.js';
import type { CameraDto } from './device-service.js';

const LOCAL_SITE = '00000000-0000-0000-0000-000000000001';
const idParam = z.object({ id: z.guid() });

const addSchema = z
  .object({
    siteId: z.guid().default(LOCAL_SITE),
    /** Either a full device service URL, or host (+port/https) to build the default ONVIF path. */
    deviceServiceUrl: z.string().url().max(512).optional(),
    host: z.union([z.ipv4(), z.ipv6()]).optional(),
    /** HTTP port of the ONVIF service / vendor web API. */
    port: z.number().int().min(1).max(65535).optional(),
    https: z.boolean().optional(),
    /** onvif (default) | dahua (CP Plus/Dahua NVR, XVR, DVR without ONVIF) | hikvision (ISAPI). */
    protocol: z.enum(['onvif', 'dahua', 'hikvision']).default('onvif'),
    rtspPort: z.number().int().min(1).max(65535).optional(),
    channels: z.number().int().min(1).max(256).optional(),
    username: z.string().min(1).max(128),
    password: z.string().min(1).max(256),
    name: z.string().trim().max(128).optional(),
    endpointReference: z.string().max(256).optional(),
    scopes: z.array(z.string().max(512)).max(64).optional(),
  })
  .refine((v) => v.deviceServiceUrl || v.host, { message: 'deviceServiceUrl or host is required' });

/** Non-admins must not learn internal network addresses: strip device-level details. */
function cameraForUser(c: CameraDto, role: string, canPtz: boolean): CameraDto | Omit<CameraDto, 'videoSourceToken' | 'mainProfileToken' | 'subProfileToken' | 'recordingToken' | 'ptzOverride'> {
  if (role === 'admin') return { ...c, canPtz: true };
  const { videoSourceToken: _a, mainProfileToken: _b, subProfileToken: _c, recordingToken: _d, ptzOverride: _e, ...rest } = c;
  return { ...rest, canPtz };
}

export async function deviceRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  // ---------- devices (admin) ----------
  app.get('/api/devices', { preHandler: adminOnly }, async () => ({ devices: await ctx.devices.list() }));

  app.get('/api/devices/:id', { preHandler: adminOnly }, async (req) => {
    const { id } = parse(idParam, req.params);
    const [device, profiles] = await Promise.all([ctx.devices.get(id), ctx.devices.profiles(id)]);
    // Stream URIs are credential-free, but still internal addresses: admin-only route.
    return { device, profiles };
  });

  app.post('/api/devices', { preHandler: adminOnly, config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const body = parse(addSchema, req.body);
    let url = body.deviceServiceUrl;
    if (!url) {
      const scheme = body.https ? 'https' : 'http';
      const port = body.port ? `:${body.port}` : '';
      const host = body.host!.includes(':') ? `[${body.host}]` : body.host;
      url = body.protocol === 'onvif' ? `${scheme}://${host}${port}/onvif/device_service` : `${scheme}://${host}${port}/`;
    } else if (body.protocol !== 'onvif') {
      url = `${new URL(url).origin}/`;
    }
    const policy = ctx.policy.checkUrl(url, 'soap');
    if (!policy.ok) throw badRequest(`device address rejected: ${policy.reason}`);
    const device = await ctx.devices.add({
      siteId: body.siteId,
      deviceServiceUrl: url,
      protocol: body.protocol,
      options: { ...(body.rtspPort && { rtspPort: body.rtspPort }), ...(body.channels && { channels: body.channels }) },
      username: body.username,
      password: body.password,
      name: body.name,
      endpointReference: body.endpointReference,
      scopes: body.scopes,
    });
    await audit(ctx.db, { userId: requireUser(req).id, action: 'device.add', target: device.id, detail: { host: device.host, model: device.model }, ip: req.ip });
    return reply.code(201).send({ device });
  });

  app.post('/api/devices/:id/refresh', { preHandler: adminOnly }, async (req) => {
    const { id } = parse(idParam, req.params);
    await ctx.streams.releaseDevice(id);
    const device = await ctx.devices.refresh(id);
    return { device };
  });

  app.put('/api/devices/:id/credentials', { preHandler: adminOnly }, async (req) => {
    const { id } = parse(idParam, req.params);
    const body = parse(z.object({ username: z.string().min(1).max(128), password: z.string().min(1).max(256) }), req.body);
    await ctx.streams.releaseDevice(id);
    const device = await ctx.devices.updateCredentials(id, body.username, body.password);
    await audit(ctx.db, { userId: requireUser(req).id, action: 'device.credentials', target: id, ip: req.ip });
    return { device };
  });

  app.patch('/api/devices/:id', { preHandler: adminOnly }, async (req) => {
    const { id } = parse(idParam, req.params);
    const body = parse(
      z.object({
        name: z.string().trim().min(1).max(128).optional(),
        rtspPort: z.number().int().min(1).max(65535).nullable().optional(),
        channels: z.number().int().min(1).max(256).nullable().optional(),
      }),
      req.body,
    );
    let device = body.name ? await ctx.devices.rename(id, body.name) : await ctx.devices.get(id);
    if (body.rtspPort !== undefined || body.channels !== undefined) {
      await ctx.streams.releaseDevice(id);
      device = await ctx.devices.updateOptions(id, {
        ...(body.rtspPort !== undefined && { rtspPort: body.rtspPort ?? undefined }),
        ...(body.channels !== undefined && { channels: body.channels ?? undefined }),
      });
    }
    return { device };
  });

  app.delete('/api/devices/:id', { preHandler: adminOnly }, async (req) => {
    const { id } = parse(idParam, req.params);
    await ctx.streams.releaseDevice(id);
    await ctx.playback.releaseDevice(id);
    await ctx.devices.remove(id);
    await audit(ctx.db, { userId: requireUser(req).id, action: 'device.delete', target: id, ip: req.ip });
    return { ok: true };
  });

  // ---------- cameras (permission-filtered) ----------
  app.get('/api/cameras', { preHandler: authenticated }, async (req) => {
    const user = requireUser(req);
    const visible = await ctx.permissions.visibleCameraIds(user);
    const cameras = await ctx.devices.listCameras(visible);
    const ptzIds = await ctx.permissions.ptzCameraIds(user);
    return { cameras: cameras.map((c) => cameraForUser(c, user.role, ptzIds === null || ptzIds.has(c.id))) };
  });

  app.get('/api/cameras/:id', { preHandler: authenticated }, async (req) => {
    const user = requireUser(req);
    const { id } = parse(idParam, req.params);
    if (!(await ctx.permissions.canAccessCamera(user, id, 'live')) && !(await ctx.permissions.canAccessCamera(user, id, 'playback'))) throw forbidden();
    return { camera: cameraForUser(await ctx.devices.getCamera(id), user.role, await ctx.permissions.canPtz(user, id)) };
  });

  /** A current still frame (JPEG) straight from the device; used for the zone editor. Needs live permission. */
  app.get('/api/cameras/:id/snapshot', { preHandler: authenticated, config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const user = requireUser(req);
    const { id } = parse(idParam, req.params);
    const camera = await ctx.devices.getCamera(id);
    if (!(await ctx.permissions.canAccessCamera(user, id, 'live'))) throw forbidden();
    const { ref, siteId } = await ctx.devices.ref(camera.deviceId);
    const img = await (await ctx.gateways.forSite(siteId)).getSnapshot(ref, camera.channel);
    const buf = Buffer.from(img.base64, 'base64');
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) throw new HttpError(502, 'BAD_SNAPSHOT', 'the device did not return a JPEG image');
    return reply.header('Content-Type', 'image/jpeg').header('Cache-Control', 'no-store').send(buf);
  });

  app.patch('/api/cameras/:id', { preHandler: adminOnly }, async (req) => {
    const { id } = parse(idParam, req.params);
    const body = parse(
      z.object({
        name: z.string().trim().min(1).max(128).optional(),
        enabled: z.boolean().optional(),
        playbackDeviceId: z.guid().nullable().optional(),
        playbackChannel: z.number().int().min(1).max(512).nullable().optional(),
        recordingToken: z.string().max(128).nullable().optional(),
        /** null = auto-detect; true/false force PTZ on/off. */
        ptzOverride: z.boolean().nullable().optional(),
      }),
      req.body,
    );
    const camera = await ctx.devices.updateCamera(id, body);
    if (body.enabled === false) await ctx.streams.releaseDevice(camera.deviceId);
    return { camera };
  });
}
