import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { parse, requireRole } from '../../http.js';

const LOCAL_SITE = '00000000-0000-0000-0000-000000000001';

const list = z
  .union([z.string(), z.array(z.string())])
  .optional()
  .transform((v) => (v === undefined ? [] : (Array.isArray(v) ? v : v.split(',')).map((s) => s.trim()).filter(Boolean)));

const querySchema = z.object({
  siteId: z.guid().default(LOCAL_SITE),
  timeoutMs: z.coerce.number().int().min(300).max(15000).default(3000),
  iface: list,
  target: list.pipe(z.array(z.ipv4()).max(256)),
  sweep: list.pipe(z.array(z.string().regex(/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/)).max(4)),
  multicast: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v !== 'false'),
});

/**
 * GET /api/onvif/discover — WS-Discovery on the site's network.
 * For local sites the server probes directly; for edge sites the edge agent probes.
 * Admin-only. DISCOVERY_DEV_UNAUTHENTICATED opens it in development (refused in production).
 */
export async function discoveryRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const guard = requireRole('admin');
  const preHandler = async (req: FastifyRequest, reply: Parameters<typeof guard>[1]) => {
    if (ctx.config.DISCOVERY_DEV_UNAUTHENTICATED && ctx.config.NODE_ENV !== 'production') return;
    await guard(req, reply);
  };

  app.get('/api/onvif/discover', { preHandler, config: { rateLimit: { max: 12, timeWindow: '1 minute' } } }, async (req) => {
    const q = parse(querySchema, req.query);
    const gateway = await ctx.gateways.forSite(q.siteId);
    const result = await gateway.discover({
      timeoutMs: q.timeoutMs,
      interfaces: q.iface,
      unicastTargets: q.target,
      unicastSweep: q.sweep,
      multicast: q.multicast,
    });
    // Mark devices that are already registered.
    const { rows } = await ctx.db.query('SELECT id, endpoint_reference, host FROM devices WHERE site_id = $1', [q.siteId]);
    const devices = result.devices.map((d) => {
      const hosts = d.xaddrs.map((x) => new URL(x).hostname);
      const existing = rows.find((r) => (r.endpoint_reference && r.endpoint_reference === d.endpointReference) || hosts.includes(r.host));
      return { ...d, registeredDeviceId: existing?.id ?? null };
    });
    return { siteId: q.siteId, ...result, devices };
  });
}
