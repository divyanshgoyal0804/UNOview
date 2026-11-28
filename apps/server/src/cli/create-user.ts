/**
 * Create a user from the command line:
 *   DATABASE_URL=... npm run create-user -w @unoview/server -- <username> <role>
 * The password is read from UNOVIEW_NEW_PASSWORD (never from argv, which leaks to `ps`).
 */
import { createPool, migrate } from '../db/db.js';
import { AuthService, type Role } from '../modules/auth/auth-service.js';

const [username, role = 'admin'] = process.argv.slice(2);
const password = process.env.UNOVIEW_NEW_PASSWORD;
if (!username || !password || !['admin', 'operator', 'viewer'].includes(role)) {
  console.error('usage: UNOVIEW_NEW_PASSWORD=... create-user <username> [admin|operator|viewer]');
  process.exit(2);
}
const pool = createPool(process.env.DATABASE_URL ?? '');
await migrate(pool);
const user = await new AuthService(pool, 3600_000).createUser({ username, password, role: role as Role });
console.log(`created ${user.username} (${user.role})`);
await pool.end();
