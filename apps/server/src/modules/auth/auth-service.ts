import type { Queryable } from '../../db/db.js';
import { DUMMY_PASSWORD_HASH, hashPassword, randomToken, sha256, verifyPassword } from '../../lib/crypto.js';
import { badRequest, conflict, notFound } from '../../lib/errors.js';

export type Role = 'admin' | 'operator' | 'viewer';

export interface AuthUser {
  id: string;
  username: string;
  displayName: string | null;
  role: Role;
}

export interface UserRecord extends AuthUser {
  disabled: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

const MIN_PASSWORD = 10;

function toUser(r: any): UserRecord {
  return {
    id: r.id,
    username: r.username,
    displayName: r.display_name,
    role: r.role,
    disabled: r.disabled,
    createdAt: new Date(r.created_at).toISOString(),
    lastLoginAt: r.last_login_at ? new Date(r.last_login_at).toISOString() : null,
  };
}

export function validatePassword(password: string): void {
  if (password.length < MIN_PASSWORD) throw badRequest(`password must be at least ${MIN_PASSWORD} characters`);
  if (password.length > 256) throw badRequest('password too long');
}

export class AuthService {
  constructor(
    private readonly db: Queryable,
    private readonly sessionTtlMs: number,
  ) {}

  /** Returns null for unknown user, wrong password or disabled account (indistinguishable to callers). */
  async login(username: string, password: string, meta: { ip?: string; userAgent?: string }): Promise<{ token: string; user: AuthUser; expiresAt: Date } | null> {
    const { rows } = await this.db.query('SELECT * FROM users WHERE lower(username) = lower($1)', [username]);
    const row = rows[0];
    // Always run scrypt so response time does not reveal whether the user exists.
    const ok = await verifyPassword(password, row?.password_hash ?? DUMMY_PASSWORD_HASH);
    if (!row || !ok || row.disabled) return null;
    const token = randomToken(32);
    const expiresAt = new Date(Date.now() + this.sessionTtlMs);
    await this.db.query('INSERT INTO sessions (token_hash, user_id, expires_at, ip, user_agent) VALUES ($1, $2, $3, $4, $5)', [
      sha256(token),
      row.id,
      expiresAt,
      meta.ip ?? null,
      meta.userAgent?.slice(0, 256) ?? null,
    ]);
    await this.db.query('UPDATE users SET last_login_at = now() WHERE id = $1', [row.id]);
    const u = toUser(row);
    return { token, user: { id: u.id, username: u.username, displayName: u.displayName, role: u.role }, expiresAt };
  }

  async userForToken(token: string): Promise<AuthUser | null> {
    return (await this.resolveSession(token))?.user ?? null;
  }

  /**
   * Resolve a session and slide its expiry: once less than half the lifetime is
   * left, it is extended by a full lifetime. A video wall that keeps working
   * (WHEP reconnects, status polling) therefore never gets signed out, while an
   * abandoned session still expires.
   */
  async resolveSession(token: string): Promise<{ user: AuthUser; renewedUntil: Date | null } | null> {
    if (!token || token.length > 128) return null;
    const hash = sha256(token);
    const { rows } = await this.db.query(
      `SELECT u.id, u.username, u.display_name, u.role, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > now() AND NOT u.disabled`,
      [hash],
    );
    const r = rows[0];
    if (!r) return null;
    const user = { id: r.id, username: r.username, displayName: r.display_name, role: r.role };
    let renewedUntil: Date | null = null;
    if (new Date(r.expires_at).getTime() - Date.now() < this.sessionTtlMs / 2) {
      renewedUntil = new Date(Date.now() + this.sessionTtlMs);
      await this.db.query('UPDATE sessions SET expires_at = $2 WHERE token_hash = $1', [hash, renewedUntil]);
    }
    return { user, renewedUntil };
  }

  /** True while the session exists, has not expired and its user is enabled. Does not slide the expiry. */
  async sessionValid(token: string): Promise<boolean> {
    if (!token || token.length > 128) return false;
    const { rows } = await this.db.query(
      'SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > now() AND NOT u.disabled',
      [sha256(token)],
    );
    return rows.length > 0;
  }

  async logout(token: string): Promise<void> {
    await this.db.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
  }

  async purgeExpiredSessions(): Promise<void> {
    await this.db.query('DELETE FROM sessions WHERE expires_at < now()');
  }

  async listUsers(): Promise<UserRecord[]> {
    const { rows } = await this.db.query('SELECT * FROM users ORDER BY username');
    return rows.map(toUser);
  }

  async createUser(input: { username: string; password: string; role: Role; displayName?: string | undefined }): Promise<UserRecord> {
    validatePassword(input.password);
    const hash = await hashPassword(input.password);
    try {
      const { rows } = await this.db.query(
        'INSERT INTO users (username, display_name, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING *',
        [input.username, input.displayName ?? null, hash, input.role],
      );
      return toUser(rows[0]);
    } catch (err) {
      if ((err as { code?: string }).code === '23505') throw conflict('username already exists');
      throw err;
    }
  }

  async updateUser(id: string, patch: { role?: Role | undefined; disabled?: boolean | undefined; displayName?: string | undefined; password?: string | undefined }): Promise<UserRecord> {
    const sets: string[] = [];
    const values: unknown[] = [];
    const add = (col: string, v: unknown) => {
      values.push(v);
      sets.push(`${col} = $${values.length}`);
    };
    if (patch.role) add('role', patch.role);
    if (patch.disabled !== undefined) add('disabled', patch.disabled);
    if (patch.displayName !== undefined) add('display_name', patch.displayName);
    if (patch.password !== undefined) {
      validatePassword(patch.password);
      add('password_hash', await hashPassword(patch.password));
    }
    if (!sets.length) throw badRequest('nothing to update');
    values.push(id);
    const { rows } = await this.db.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING *`, values);
    if (!rows[0]) throw notFound('user');
    // Any security-relevant change invalidates existing sessions.
    if (patch.password !== undefined || patch.disabled || patch.role) await this.db.query('DELETE FROM sessions WHERE user_id = $1', [id]);
    return toUser(rows[0]);
  }

  async deleteUser(id: string): Promise<void> {
    const { rowCount } = await this.db.query('DELETE FROM users WHERE id = $1', [id]);
    if (!rowCount) throw notFound('user');
  }

  async countAdmins(): Promise<number> {
    const { rows } = await this.db.query("SELECT count(*)::int AS n FROM users WHERE role = 'admin' AND NOT disabled");
    return rows[0].n;
  }

  /** Create the first admin from env when there are no users at all. */
  async ensureBootstrapAdmin(username?: string, password?: string): Promise<'created' | 'exists' | 'skipped'> {
    const { rows } = await this.db.query('SELECT count(*)::int AS n FROM users');
    if (rows[0].n > 0) return 'exists';
    if (!username || !password) return 'skipped';
    await this.createUser({ username, password, role: 'admin', displayName: 'Administrator' });
    return 'created';
  }
}

/** Camera-level authorization. admin/operator: all cameras; viewer: explicit grants. */
export class PermissionService {
  constructor(private readonly db: Queryable) {}

  async canAccessCamera(user: AuthUser, cameraId: string, kind: 'live' | 'playback'): Promise<boolean> {
    if (user.role === 'admin' || user.role === 'operator') return true;
    const { rows } = await this.db.query('SELECT can_live, can_playback FROM camera_permissions WHERE user_id = $1 AND camera_id = $2', [user.id, cameraId]);
    const r = rows[0];
    return Boolean(r && (kind === 'live' ? r.can_live : r.can_playback));
  }

  /** PTZ control: admins always; everyone else needs an explicit `can_ptz` grant (operators included). */
  async canPtz(user: AuthUser, cameraId: string): Promise<boolean> {
    if (user.role === 'admin') return true;
    const { rows } = await this.db.query('SELECT can_ptz FROM camera_permissions WHERE user_id = $1 AND camera_id = $2', [user.id, cameraId]);
    return Boolean(rows[0]?.can_ptz);
  }

  /** null = all cameras. */
  async visibleCameraIds(user: AuthUser): Promise<string[] | null> {
    if (user.role === 'admin' || user.role === 'operator') return null;
    const { rows } = await this.db.query('SELECT camera_id FROM camera_permissions WHERE user_id = $1 AND (can_live OR can_playback)', [user.id]);
    return rows.map((r) => r.camera_id);
  }

  /** Camera ids the user may watch live; null = all cameras (admins and operators). */
  async liveCameraIds(user: AuthUser): Promise<string[] | null> {
    if (user.role === 'admin' || user.role === 'operator') return null;
    const { rows } = await this.db.query('SELECT camera_id FROM camera_permissions WHERE user_id = $1 AND can_live', [user.id]);
    return rows.map((r) => r.camera_id);
  }

  /** Camera ids the user may control with PTZ; null = all cameras (admin). */
  async ptzCameraIds(user: AuthUser): Promise<Set<string> | null> {
    if (user.role === 'admin') return null;
    const { rows } = await this.db.query('SELECT camera_id FROM camera_permissions WHERE user_id = $1 AND can_ptz', [user.id]);
    return new Set(rows.map((r) => r.camera_id as string));
  }

  async listForUser(userId: string): Promise<{ cameraId: string; canLive: boolean; canPlayback: boolean; canPtz: boolean }[]> {
    const { rows } = await this.db.query('SELECT camera_id, can_live, can_playback, can_ptz FROM camera_permissions WHERE user_id = $1', [userId]);
    return rows.map((r) => ({ cameraId: r.camera_id, canLive: r.can_live, canPlayback: r.can_playback, canPtz: r.can_ptz }));
  }

  async replaceForUser(userId: string, grants: { cameraId: string; canLive: boolean; canPlayback: boolean; canPtz?: boolean }[]): Promise<void> {
    await this.db.query('DELETE FROM camera_permissions WHERE user_id = $1', [userId]);
    for (const g of grants) {
      await this.db.query('INSERT INTO camera_permissions (user_id, camera_id, can_live, can_playback, can_ptz) VALUES ($1, $2, $3, $4, $5)', [
        userId,
        g.cameraId,
        g.canLive,
        g.canPlayback,
        g.canPtz ?? false,
      ]);
    }
  }
}

export async function audit(
  db: Queryable,
  entry: { userId?: string | null | undefined; action: string; target?: string | undefined; detail?: Record<string, unknown> | undefined; ip?: string | undefined },
): Promise<void> {
  await db
    .query('INSERT INTO audit_log (user_id, action, target, detail, ip) VALUES ($1, $2, $3, $4, $5)', [
      entry.userId ?? null,
      entry.action,
      entry.target ?? null,
      entry.detail ? JSON.stringify(entry.detail) : null,
      entry.ip ?? null,
    ])
    .catch(() => undefined);
}
