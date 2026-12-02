import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { iceServersFor, turnCredentials } from '../src/modules/media/ice.js';
import { ADMIN, login, startTestServer, type TestServer } from './helpers.js';

describe('TURN REST credentials', () => {
  it('uses coturn use-auth-secret format', () => {
    const now = 1_700_000_000_000;
    const c = turnCredentials('s3cret', 'user-1', now);
    expect(c.username).toBe(`${1_700_000_000 + 3600}:user-1`);
    expect(c.credential).toBe(createHmac('sha1', 's3cret').update(c.username).digest('base64'));
  });

  it('adds TURN only when urls and secret are configured', () => {
    const base = { WEBRTC_STUN_URLS: ['stun:a'], TURN_URLS: [] as string[], TURN_SHARED_SECRET: undefined };
    expect(iceServersFor(base, 'u')).toEqual([{ urls: ['stun:a'] }]);
    expect(iceServersFor({ ...base, TURN_URLS: ['turn:t:3478'] }, 'u')).toHaveLength(1);
    const withTurn = iceServersFor({ ...base, TURN_URLS: ['turn:t:3478'], TURN_SHARED_SECRET: 'x' }, 'u', 0);
    expect(withTurn[1]).toMatchObject({ urls: ['turn:t:3478'], username: '3600:u' });
  });
});

describe('GET /api/media/ice-servers', () => {
  let s: TestServer;
  let cookie: string;
  beforeAll(async () => {
    s = await startTestServer({ TURN_URLS: 'turn:turn.example.org:3478?transport=udp,turns:turn.example.org:5349', TURN_SHARED_SECRET: 'shared' });
    cookie = await login(s, ADMIN.username, ADMIN.password);
  });
  afterAll(() => s.close());

  it('requires authentication', async () => {
    expect((await s.built.app.inject({ method: 'GET', url: '/api/media/ice-servers' })).statusCode).toBe(401);
  });

  it('returns STUN plus time-limited TURN credentials', async () => {
    const res = await s.built.app.inject({ method: 'GET', url: '/api/media/ice-servers', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const { iceServers } = res.json();
    expect(iceServers[0]).toEqual({ urls: ['stun:stun.l.google.com:19302'] });
    expect(iceServers[1].urls).toHaveLength(2);
    expect(iceServers[1].username).toMatch(/^\d+:[0-9a-f-]{36}$/);
    expect(iceServers[1].credential).toBe(createHmac('sha1', 'shared').update(iceServers[1].username).digest('base64'));
    expect(JSON.stringify(iceServers)).not.toContain('shared');
  });
});
