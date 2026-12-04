import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../../../context.js';
import { authenticated, parse, requireUser } from '../../../http.js';
import { audit } from '../../auth/auth-service.js';
import { accessFor, need, type Access, type Permission } from '../access.js';
import { isoDate } from '../employee-service.js';
import { loadOrg } from '../org.js';
import { localDate } from '../time.js';

export const base = '/api/wf/orgs/:orgId';
export const auth = { preHandler: authenticated };
/** Sensitive operations get their own, much lower, rate limit. */
export const limited = (max: number) => ({ preHandler: authenticated, config: { rateLimit: { max, timeWindow: '1 minute' } } });

const params = z.looseObject({ orgId: z.guid() });

/** Resolve the caller's access to the organisation in the URL; at least one of `permissions` is required. */
export async function guard(ctx: AppContext, req: FastifyRequest, ...permissions: Permission[]): Promise<Access> {
  const access = await accessFor(ctx.db, requireUser(req), parse(params, req.params).orgId);
  if (permissions.length) need(access, ...permissions);
  return access;
}

export const idParam = (req: FastifyRequest, name = 'id'): string => parse(z.looseObject({ [name]: z.guid() }), req.params)[name] as string;

export const log = (ctx: AppContext, req: FastifyRequest, access: Access, action: string, target?: string, detail?: Record<string, unknown>) =>
  audit(ctx.db, { userId: access.user.id, action: `wf.${action}`, target, detail: { orgId: access.orgId, ...detail }, ip: req.ip });

export async function today(ctx: AppContext, orgId: string, branchId?: string): Promise<string> {
  const org = await loadOrg(ctx.db, orgId);
  return localDate(ctx.workforce.now(), (branchId && org.branches.get(branchId)?.timezone) || org.timezone);
}

export const filterQuery = z.object({
  date: isoDate.optional(),
  from: isoDate.optional(),
  to: isoDate.optional(),
  branchId: z.guid().optional(),
  departmentId: z.guid().optional(),
  status: z.string().max(32).optional(),
  q: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});
