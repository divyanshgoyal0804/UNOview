import { createPool, migrate } from './db.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const pool = createPool(url);
const applied = await migrate(pool);
console.log(applied.length ? `applied: ${applied.join(', ')}` : 'database is up to date');
await pool.end();
