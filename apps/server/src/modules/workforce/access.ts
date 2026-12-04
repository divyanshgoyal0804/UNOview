/**
 * Tenant isolation and workforce RBAC. Every workforce route resolves an `Access` for its organisation and
 * every query filters by that organisation (and the member's branches).
 */
import type { Db } from '../../db/db.js';
import { forbidden, notFound } from '../../lib/errors.js';
import type { AuthUser } from '../auth/auth-service.js';

export const WF_ROLES = ['org_admin', 'hr_admin', 'branch_manager', 'security_manager', 'security_guard', 'employee'] as const;
export type WfRole = (typeof WF_ROLES)[number];

export const PERMISSIONS = [
  'config.manage', // organisation structure, cameras, members, settings
  'employees.read',
  'employees.manage',
  'biometrics.manage', // record consent, enroll, delete templates
  'attendance.read',
  'attendance.correct',
  'shifts.manage',
  'attendance.record', // manual (non-biometric) check in / out
  'visitors.read',
  'visitors.manage',
  'visitors.approve',
  'occupancy.read', // totals
  'occupancy.people', // names of who is inside
  'occupancy.correct',
  'events.review', // see and resolve entry/exit observations
  'reports.read',
  'health.read',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_PERMISSIONS: Record<WfRole, readonly Permission[]> = {
  org_admin: PERMISSIONS,
  hr_admin: ['employees.read', 'employees.manage', 'biometrics.manage', 'attendance.read', 'attendance.correct', 'attendance.record', 'shifts.manage', 'events.review', 'reports.read', 'occupancy.read', 'health.read'],
  branch_manager: ['employees.read', 'attendance.read', 'visitors.read', 'occupancy.read', 'occupancy.people', 'reports.read'],
  security_manager: ['visitors.read', 'visitors.manage', 'visitors.approve', 'occupancy.read', 'occupancy.people', 'occupancy.correct', 'events.review', 'attendance.record', 'health.read'],
  security_guard: ['visitors.read', 'visitors.manage', 'occupancy.read'],
  employee: [],
};

export interface Access {
  user: AuthUser;
  orgId: string;
  role: WfRole;
  /** null = every branch. */
  branchIds: string[] | null;
  /** The employee record linked to this login, if any (self-service). */
  employeeId: string | null;
  can(p: Permission): boolean;
}

function toAccess(user: AuthUser, orgId: string, role: WfRole, branchIds: string[] | null, employeeId: string | null): Access {
  const set = new Set(ROLE_PERMISSIONS[role]);
  return { user, orgId, role, branchIds: role === 'org_admin' ? null : branchIds, employeeId, can: (p) => set.has(p) };
}

/** Organisations the user belongs to. The platform admin administers all of them. */
export async function listAccess(db: Db, user: AuthUser): Promise<(Access & { orgName: string; timezone: string })[]> {
  const { rows } = await db.query(
    `SELECT o.id, o.name, o.timezone, m.role, m.branch_ids, e.id AS employee_id
     FROM wf_organisations o
     LEFT JOIN wf_members m ON m.org_id = o.id AND m.user_id = $1
     LEFT JOIN wf_employees e ON e.org_id = o.id AND e.user_id = $1 AND e.status <> 'archived'
     WHERE $2 OR m.user_id IS NOT NULL OR e.id IS NOT NULL
     ORDER BY o.name`,
    [user.id, user.role === 'admin'],
  );
  return rows.map((r) => ({
    ...toAccess(user, r.id, user.role === 'admin' ? 'org_admin' : ((r.role as WfRole | null) ?? 'employee'), r.branch_ids, r.employee_id),
    orgName: r.name,
    timezone: r.timezone,
  }));
}

/** 404 (not 403) for organisations the user has no part in, so their existence is not revealed. */
export async function accessFor(db: Db, user: AuthUser, orgId: string): Promise<Access> {
  const found = (await listAccess(db, user)).find((a) => a.orgId === orgId);
  if (!found) throw notFound('organisation');
  return found;
}

export function need(access: Access, ...permissions: Permission[]): void {
  if (!permissions.some((p) => access.can(p))) throw forbidden();
}

export function inBranch(access: Access, branchId: string): boolean {
  return access.branchIds === null || access.branchIds.includes(branchId);
}

/** The branch filter to apply: the requested one if allowed, else every branch the member may see (null = all). */
export function branchScope(access: Access, requested?: string): string[] | null {
  if (!requested) return access.branchIds;
  if (!inBranch(access, requested)) throw forbidden('you do not have access to that branch');
  return [requested];
}
