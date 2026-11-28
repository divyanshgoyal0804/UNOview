import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startOnvifEmulator, type RunningEmulator } from '@unoview/device-sdk/testing';
import { ADMIN, login, startTestServer, type TestServer } from './helpers.js';

// Server API tests. Database: real PostgreSQL (throwaway DB). Devices: in-process ONVIF emulator.
// Media gateway: FakeMediaMtx (records API calls). No hardware involved.

let s: TestServer;
let adminCookie: string;
let emu: RunningEmulator;
let nvr: RunningEmulator;
const DEVICE_PASSWORD = 'Cam-Secret-9182!';
const H = 3600_000;
const now = Date.now();

const inject = (method: string, url: string, cookie?: string, payload?: unknown, headers: Record<string, string> = {}) =>
  s.built.app.inject({ method: method as 'GET', url, headers: { ...(cookie && { cookie }), ...headers }, ...(payload !== undefined && { payload: payload as object }) });

beforeAll(async () => {
  s = await startTestServer();
  adminCookie = await login(s, ADMIN.username, ADMIN.password);
  emu = await startOnvifEmulator({ manufacturer: 'Generic', model: 'CAM-1', password: DEVICE_PASSWORD, rtspBase: 'rtsp://127.0.0.1:554' });
  nvr = await startOnvifEmulator({
    manufacturer: 'CP PLUS',
    model: 'CP-UNR-4K2081R1',
    kind: 'nvr',
    channels: 2,
    profileG: true,
    password: DEVICE_PASSWORD,
    rtspBase: 'rtsp://127.0.0.1:554',
    recordings: [
      { token: 'Rec_CH1', channel: 1, from: new Date(now - 5 * H), to: new Date(now - 60_000) },
      { token: 'Rec_CH2', channel: 2, from: new Date(now - 5 * H), to: new Date(now - 60_000) },
    ],
  });
});

afterAll(async () => {
  await emu?.close();
  await nvr?.close();
  await s?.close();
});

describe('authentication', () => {
  it('rejects unauthenticated access to protected endpoints', async () => {
    for (const [m, u] of [
      ['GET', '/api/auth/me'],
      ['GET', '/api/devices'],
      ['GET', '/api/cameras'],
      ['GET', '/api/onvif/discover'],
      ['GET', '/api/system/info'],
      ['GET', '/api/users'],
    ]) {
      const res = await inject(m!, u!);
      expect(res.statusCode, `${m} ${u}`).toBe(401);
    }
  });

  it('rejects bad passwords with a generic error and sets an httpOnly SameSite=Strict cookie on success', async () => {
    const bad = await inject('POST', '/api/auth/login', undefined, { username: ADMIN.username, password: 'nope' });
    expect(bad.statusCode).toBe(401);
    const unknown = await inject('POST', '/api/auth/login', undefined, { username: 'ghost', password: 'nope' });
    expect(unknown.json()).toEqual(bad.json());
    const ok = await inject('POST', '/api/auth/login', undefined, ADMIN);
    const cookie = String(ok.headers['set-cookie']);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(ok.json().user.role).toBe('admin');
  });

  it('invalidates the session on logout', async () => {
    const c = await login(s, ADMIN.username, ADMIN.password);
    expect((await inject('GET', '/api/auth/me', c)).statusCode).toBe(200);
    await inject('POST', '/api/auth/logout', c);
    expect((await inject('GET', '/api/auth/me', c)).statusCode).toBe(401);
  });

  it('refuses cross-origin state-changing requests', async () => {
    const res = await inject('POST', '/api/users', adminCookie, { username: 'x1', password: 'longenough123', role: 'viewer' }, { origin: 'https://evil.example', host: 'localhost' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('BAD_ORIGIN');
  });

  it('enforces password length on user creation', async () => {
    const res = await inject('POST', '/api/users', adminCookie, { username: 'shorty', password: 'short', role: 'viewer' });
    expect(res.statusCode).toBe(400);
  });
});

describe('device management and credential security', () => {
  let deviceId: string;

  it('rejects device addresses outside network policy (SSRF)', async () => {
    for (const url of ['http://169.254.169.254/latest/meta-data', 'http://example.com/onvif/device_service', 'file:///etc/passwd']) {
      const res = await inject('POST', '/api/devices', adminCookie, { deviceServiceUrl: url, username: 'admin', password: 'x' });
      expect(res.statusCode, url).toBe(400);
    }
  });

  it('reports wrong device credentials as AUTH_FAILED (422) and stores nothing', async () => {
    const res = await inject('POST', '/api/devices', adminCookie, { deviceServiceUrl: emu.url, username: 'admin', password: 'wrong-pass' });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('AUTH_FAILED');
    const list = await inject('GET', '/api/devices', adminCookie);
    expect(list.json().devices).toHaveLength(0);
  });

  it('adds a camera: probes, stores profiles and one camera, never returns the password', async () => {
    const res = await inject('POST', '/api/devices', adminCookie, { deviceServiceUrl: emu.url, username: 'admin', password: DEVICE_PASSWORD, name: 'Lobby' });
    expect(res.statusCode).toBe(201);
    const { device } = res.json();
    deviceId = device.id;
    expect(device).toMatchObject({ name: 'Lobby', kind: 'camera', manufacturer: 'Generic', status: 'online', credentialUsername: 'admin', cameraCount: 1 });
    expect(res.body).not.toContain(DEVICE_PASSWORD);
    const detail = await inject('GET', `/api/devices/${deviceId}`, adminCookie);
    expect(detail.json().profiles).toHaveLength(2);
    expect(detail.body).not.toContain(DEVICE_PASSWORD);
  });

  it('encrypts credentials at rest', async () => {
    const { rows } = await s.built.ctx.db.query('SELECT username_enc, password_enc FROM device_credentials');
    expect(rows).toHaveLength(1);
    expect(rows[0].password_enc).toMatch(/^v1\.[0-9a-f]{8}\./);
    expect(JSON.stringify(rows)).not.toContain(DEVICE_PASSWORD);
    expect(s.built.ctx.cipher.decrypt(rows[0].password_enc)).toBe(DEVICE_PASSWORD);
  });

  it('accepts the explicit local site id (non-RFC4122 fixed UUID)', async () => {
    const res = await inject('POST', '/api/devices', adminCookie, { siteId: '00000000-0000-0000-0000-000000000001', deviceServiceUrl: emu.url, username: 'admin', password: DEVICE_PASSWORD });
    expect(res.statusCode).toBe(409); // validation passes; it is a duplicate
  });

  it('refuses duplicates', async () => {
    const res = await inject('POST', '/api/devices', adminCookie, { deviceServiceUrl: emu.url, username: 'admin', password: DEVICE_PASSWORD });
    expect(res.statusCode).toBe(409);
  });

  it('adds an NVR: one camera per channel, recording support detected, vendor adapter chosen', async () => {
    const res = await inject('POST', '/api/devices', adminCookie, { deviceServiceUrl: nvr.url, username: 'admin', password: DEVICE_PASSWORD });
    expect(res.statusCode).toBe(201);
    const { device } = res.json();
    expect(device).toMatchObject({ kind: 'nvr', adapterId: 'dahua-compatible', cameraCount: 2 });
    expect(device.capabilities.replay).toBe(true);
    expect(device.recordingSummary.numberRecordings).toBe(2);
  });

  it('live view: configures a MediaMTX path whose source is a credential-free proxy URL', async () => {
    const cams = (await inject('GET', '/api/cameras', adminCookie)).json().cameras;
    const lobby = cams.find((c: any) => c.deviceId === deviceId);
    const res = await inject('POST', `/api/cameras/${lobby.id}/live/sub/whep`, adminCookie, 'v=0\r\no=offer\r\n', { 'content-type': 'application/sdp' });
    expect(res.statusCode).toBe(201);
    expect(res.headers['location']).toMatch(/^\/api\/media\/whep\/[0-9a-f]{32}$/);
    expect(res.body).toContain('fake-answer');
    const [pathName, cfg] = [...s.mtx.paths.entries()].find(([n]) => n.startsWith('live_'))!;
    expect(pathName).toBe(`live_${lobby.id.replace(/-/g, '')}_sub`);
    expect(cfg.source).toMatch(/^rtsp:\/\/127\.0\.0\.1:\d+\/replay\/[0-9a-f]{32}\/o0\/ch1_sub$/);
    expect(cfg.source).not.toContain(DEVICE_PASSWORD);
    expect(cfg.sourceOnDemand).toBe(true);
    // A second viewer reuses the same path/upstream (no duplicate camera connection).
    await inject('POST', `/api/cameras/${lobby.id}/live/sub/whep`, adminCookie, 'v=0\r\n', { 'content-type': 'application/sdp' });
    expect([...s.mtx.paths.keys()].filter((n) => n.startsWith('live_'))).toHaveLength(1);
    expect(s.built.proxy.listSessions()).toHaveLength(1);
  });

  it('recording search and playback on the NVR channel', async () => {
    const cams = (await inject('GET', '/api/cameras', adminCookie)).json().cameras;
    const ch2 = cams.find((c: any) => c.deviceKind === 'nvr' && c.channel === 2);
    expect(ch2.playbackAvailable).toBe(true);
    const from = new Date(now - 6 * H).toISOString();
    const to = new Date(now).toISOString();
    const search = await inject('GET', `/api/cameras/${ch2.id}/recordings?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, adminCookie);
    expect(search.statusCode).toBe(200);
    expect(search.json().recordings.map((r: any) => r.token)).toEqual(['Rec_CH2']);
    expect(search.json().segments.length).toBeGreaterThan(0);

    const start = new Date(now - 2 * H).toISOString();
    const pb = await inject('POST', `/api/cameras/${ch2.id}/playback`, adminCookie, { start });
    expect(pb.statusCode).toBe(201);
    const playback = pb.json().playback;
    expect(playback).toMatchObject({ state: 'playing', sourceKind: 'onvif-replay', generation: 1, position: start });
    const pbPath = [...s.mtx.paths.entries()].find(([n]) => n.startsWith('pb_'))!;
    expect(pbPath[1].source).toMatch(/\/o0\/replay\/Rec_CH2$/);
    const session = s.built.proxy.listSessions().find((x) => x.mode === 'onvif-replay')!;
    expect(session.start?.toISOString()).toBe(start);

    const paused = await inject('POST', `/api/playback/${playback.id}/pause`, adminCookie);
    expect(paused.json().playback.state).toBe('paused');
    expect(s.mtx.paths.has(pbPath[0])).toBe(false);
    const seekTo = new Date(now - 3 * H).toISOString();
    const seek = await inject('POST', `/api/playback/${playback.id}/seek`, adminCookie, { position: seekTo });
    expect(seek.json().playback).toMatchObject({ state: 'playing', generation: 2, position: seekTo });
    const whep = await inject('POST', `/api/playback/${playback.id}/whep`, adminCookie, 'v=0\r\n', { 'content-type': 'application/sdp' });
    expect(whep.statusCode).toBe(201);
    expect(s.mtx.offers.at(-1)!.path).toBe(`pb_${playback.id}_2`);
    expect((await inject('DELETE', `/api/playback/${playback.id}`, adminCookie)).statusCode).toBe(200);
  });

  it('playback on a Profile-S-only camera returns a clear 501', async () => {
    const cams = (await inject('GET', '/api/cameras', adminCookie)).json().cameras;
    const lobby = cams.find((c: any) => c.deviceId === deviceId);
    expect(lobby.playbackAvailable).toBe(false);
    const res = await inject('GET', `/api/cameras/${lobby.id}/recordings?from=${new Date(now - H).toISOString()}&to=${new Date(now).toISOString()}`, adminCookie);
    expect(res.statusCode).toBe(501);
    expect(res.json().error.message).toMatch(/Profile G/);
  });
});

describe('RBAC and camera permissions', () => {
  let viewerCookie: string;
  let viewerId: string;
  let operatorCookie: string;

  beforeAll(async () => {
    const v = await inject('POST', '/api/users', adminCookie, { username: 'viewer1', password: 'viewer-password-1', role: 'viewer' });
    viewerId = v.json().user.id;
    await inject('POST', '/api/users', adminCookie, { username: 'operator1', password: 'operator-password-1', role: 'operator' });
    viewerCookie = await login(s, 'viewer1', 'viewer-password-1');
    operatorCookie = await login(s, 'operator1', 'operator-password-1');
  });

  it('viewer and operator cannot reach admin endpoints', async () => {
    for (const c of [viewerCookie, operatorCookie]) {
      expect((await inject('GET', '/api/devices', c)).statusCode).toBe(403);
      expect((await inject('GET', '/api/onvif/discover', c)).statusCode).toBe(403);
      expect((await inject('POST', '/api/devices', c, { host: '192.168.1.10', username: 'a', password: 'b' })).statusCode).toBe(403);
      expect((await inject('GET', '/api/users', c)).statusCode).toBe(403);
    }
  });

  it('operator sees all cameras without internal tokens/addresses', async () => {
    const res = await inject('GET', '/api/cameras', operatorCookie);
    expect(res.json().cameras).toHaveLength(3);
    expect(res.json().cameras[0].mainProfileToken).toBeUndefined();
    expect(res.body).not.toContain('127.0.0.1');
  });

  it('viewer sees only granted cameras and is forbidden from others', async () => {
    expect((await inject('GET', '/api/cameras', viewerCookie)).json().cameras).toEqual([]);
    const all = (await inject('GET', '/api/cameras', adminCookie)).json().cameras;
    const [granted, other] = all;
    const put = await inject('PUT', `/api/users/${viewerId}/permissions`, adminCookie, { permissions: [{ cameraId: granted.id, canLive: true, canPlayback: false }] });
    expect(put.statusCode).toBe(200);
    const visible = (await inject('GET', '/api/cameras', viewerCookie)).json().cameras;
    expect(visible.map((c: any) => c.id)).toEqual([granted.id]);
    const sdp = { 'content-type': 'application/sdp' };
    expect((await inject('POST', `/api/cameras/${other.id}/live/main/whep`, viewerCookie, 'v=0\r\n', sdp)).statusCode).toBe(403);
    expect((await inject('POST', `/api/cameras/${granted.id}/playback`, viewerCookie, { start: new Date().toISOString() })).statusCode).toBe(403);
  });

  it('WHEP sessions are bound to the user who created them', async () => {
    const all = (await inject('GET', '/api/cameras', adminCookie)).json().cameras;
    const res = await inject('POST', `/api/cameras/${all[0].id}/live/main/whep`, adminCookie, 'v=0\r\n', { 'content-type': 'application/sdp' });
    const location = String(res.headers['location']);
    expect((await inject('DELETE', location, operatorCookie)).statusCode).toBe(403);
    expect((await inject('DELETE', location, adminCookie)).statusCode).toBe(200);
  });

  it('disabling a user revokes their sessions', async () => {
    await inject('PATCH', `/api/users/${viewerId}`, adminCookie, { disabled: true });
    expect((await inject('GET', '/api/auth/me', viewerCookie)).statusCode).toBe(401);
  });
});

describe('discovery endpoint', () => {
  it('runs a real (directed) WS-Discovery round and returns structured JSON', async () => {
    const res = await inject('GET', '/api/onvif/discover?timeoutMs=400&multicast=false&target=127.0.0.1', adminCookie);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toHaveProperty('devices');
    expect(body).toHaveProperty('interfaces');
    expect(body.stats.durationMs).toBeGreaterThanOrEqual(300);
  });

  it('validates query parameters', async () => {
    expect((await inject('GET', '/api/onvif/discover?timeoutMs=999999', adminCookie)).statusCode).toBe(400);
    expect((await inject('GET', '/api/onvif/discover?target=not-an-ip', adminCookie)).statusCode).toBe(400);
  });
});
