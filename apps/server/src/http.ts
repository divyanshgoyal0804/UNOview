import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { AuthUser, Role } from './modules/auth/auth-service.js';
import { badRequest, forbidden, unauthorized } from './lib/errors.js';

export const SESSION_COOKIE = 'uv_session';

declare module 'fastify' {
  interface FastifyRequest {
    user: AuthUser | null;
  }
}

/** Parse and validate input; zod issues are returned to the client as a 400. */
export function parse<T extends z.ZodType>(schema: T, data: unknown): z.infer<T> {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw badRequest(
      'invalid request',
      result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    );
  }
  return result.data;
}

export function requireUser(req: FastifyRequest): AuthUser {
  if (!req.user) throw unauthorized();
  return req.user;
}

/** preHandler factory enforcing authentication and (optionally) a role. */
export function requireRole(...roles: Role[]) {
  return async (req: FastifyRequest, _reply: FastifyReply) => {
    const user = requireUser(req);
    if (roles.length && !roles.includes(user.role)) throw forbidden();
  };
}

export const authenticated = requireRole();
export const adminOnly = requireRole('admin');
