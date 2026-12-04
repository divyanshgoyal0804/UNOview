import { randomBytes } from 'node:crypto';
import pg from 'pg';
import type { LightMyRequestResponse } from 'fastify';
import { buildApp, type BuiltApp, type BuildOptions } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createPool } from '../src/db/db.js';
import { MediaMtxClient, type PathConfig } from '@unoview/device-sdk';

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgres:///postgres';

export const ADMIN = { username: 'admin', password: 'admin-password-123' };

/** Records MediaMTX API calls instead of talking to a real gateway. */
export class FakeMediaMtx extends MediaMtxClient {
  paths = new Map<string, PathConfig>();
  offers: { path: string; sdp: string }[] = [];
  deleted: string[] = [];
  constructor() {
    super({ apiUrl: 'http://fake', webrtcUrl: 'http://fake', hlsUrl: 'http://fake', user: 'u', pass: 'p' });
  }
  override async upsertPath(name: string, config: PathConfig) {
    this.paths.set(name, config);
  }
  override async deletePath(name: string) {
    this.deleted.push(name);
    this.paths.delete(name);
  }
  override async hasPath(name: string) {
    return this.paths.has(name);
  }
  override async listConfiguredPaths() {
    return [...this.paths.keys()];
  }
  override async pathState(name: string) {
    return this.paths.has(name) ? { name, ready: false, readyTime: null, sourceType: null, tracks: [], readers: 0, bytesReceived: 0 } : null;
  }
  override async whepOffer(path: string, sdp: string) {
    this.offers.push({ path, sdp });
    return { answer: 'v=0\r\no=fake-answer\r\n', location: `/${path}/whep/11111111-2222-3333-4444-555555555555`, etag: null, link: null };
  }
  override async whepSession() {
    return 204;
  }
  override async health() {
    return { ok: true };
  }
}

export interface TestServer {
  built: BuiltApp;
  mtx: FakeMediaMtx;
  dbUrl: string;
  close(): Promise<void>;
}

export async function startTestServer(env: Record<string, string> = {}, opts: BuildOptions = {}): Promise<TestServer> {
  const dbName = `unoview_test_${randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();
  const base = new URL(ADMIN_URL.replace('postgres:///', 'postgres://localhost/'));
  base.pathname = `/${dbName}`;
  const dbUrl = ADMIN_URL.startsWith('postgres:///') ? `postgres:///${dbName}` : base.toString();

  const config = loadConfig({
    NODE_ENV: 'test',
    DATABASE_URL: dbUrl,
    CREDENTIAL_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    MEDIAMTX_API_PASS: 'x',
    BOOTSTRAP_ADMIN_USERNAME: ADMIN.username,
    BOOTSTRAP_ADMIN_PASSWORD: ADMIN.password,
    RTSP_PROXY_PORT: '0',
    DEVICE_ALLOWED_CIDRS: '127.0.0.0/8,10.0.0.0/8,192.168.0.0/16',
    DEVICE_DENIED_CIDRS: '169.254.169.254/32,0.0.0.0/8',
    LOG_LEVEL: 'fatal',
    ...env,
  });
  const mtx = new FakeMediaMtx();
  const db = createPool(dbUrl);
  const built = await buildApp(config, { mediamtx: mtx, logger: false, db, disableHealthMonitor: true, disableEventWatch: true, disableWorkforceJobs: true, ...opts });
  return {
    built,
    mtx,
    dbUrl,
    async close() {
      await built.close();
      await db.end();
      const a = new pg.Client({ connectionString: ADMIN_URL });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await a.end();
    },
  };
}

export function cookieOf(res: LightMyRequestResponse): string {
  const raw = res.headers['set-cookie'];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return (first ?? '').split(';')[0]!;
}

export async function login(s: TestServer, username: string, password: string): Promise<string> {
  const res = await s.built.app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
  if (res.statusCode !== 200) throw new Error(`login failed ${res.statusCode} ${res.body}`);
  return cookieOf(res);
}
