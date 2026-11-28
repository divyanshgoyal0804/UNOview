import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startOnvifEmulator, type RunningEmulator } from '@unoview/device-sdk/testing';
import { sha256 } from '../src/lib/crypto.js';
import { ADMIN, login, startTestServer, type TestServer } from './helpers.js';

// DVR/NVR coverage and continuous-operation behaviour. Devices are EMULATED.

let s: TestServer;
let cookie: string;
let dvr: RunningEmulator;
const H = 3600_000;
const now = Date.now();
const inject = (method: string, url: string, payload?: unknown, c = cookie) =>
  s.built.app.inject({ method: method as 'GET', url, headers: { cookie: c }, ...(payload !== undefined && { payload: payload as object }) });

beforeAll(async () => {
  s = await startTestServer();
  cookie = await login(s, ADMIN.username, ADMIN.password);
  dvr = await startOnvifEmulator({
    onvif: false,
    vendorApi: 'dahua',
    manufacturer: 'CP PLUS',
    model: 'CP-UVR-0801E1-CS',
    channels: 8,
    tzOffsetMs: 5.5 * H,
    recordings: [{ token: 'x', channel: 3, from: new Date(now - 6 * H), to: new Date(now - H) }],
  });
});

afterAll(async () => {
  await dvr?.close();
  await s?.close();
});

describe('DVR without ONVIF (Dahua/CP Plus HTTP API)', () => {
  let deviceId: string;

  it('adds the DVR by protocol and creates one camera per channel', async () => {
    const port = Number(new URL(dvr.url).port);
    const res = await inject('POST', '/api/devices', { protocol: 'dahua', host: '127.0.0.1', port, rtspPort: 554, username: 'admin', password: 'Admin@123' });
    expect(res.statusCode).toBe(201);
    const d = res.json().device;
    deviceId = d.id;
    expect(d).toMatchObject({ kind: 'dvr', adapterId: 'dahua-http', protocol: 'dahua', cameraCount: 8, connectionOptions: { rtspPort: 554 } });
    expect(d.deviceServiceUrl).toBe(`http://127.0.0.1:${port}/`);
  });

  it('live view uses the vendor RTSP URL through the proxy', async () => {
    const cams = (await inject('GET', '/api/cameras')).json().cameras;
    const ch1 = cams.find((c: any) => c.channel === 1);
    expect(ch1.playbackAvailable).toBe(true);
    const r = await s.built.app.inject({ method: 'POST', url: `/api/cameras/${ch1.id}/live/sub/whep`, headers: { cookie, 'content-type': 'application/sdp' }, payload: 'v=0\r\n' });
    expect(r.statusCode).toBe(201);
    const src = s.mtx.paths.get(`live_${ch1.id.replace(/-/g, '')}_sub`)!.source;
    expect(src).toMatch(/\/o0\/cam\/realmonitor\?channel=1&subtype=1$/);
  });

  it('searches and plays recordings on channel 3, with resume support', async () => {
    const cams = (await inject('GET', '/api/cameras')).json().cameras;
    const ch3 = cams.find((c: any) => c.channel === 3);
    const res = await inject('GET', `/api/cameras/${ch3.id}/recordings?from=${new Date(now - 8 * H).toISOString()}&to=${new Date(now).toISOString()}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().recordings.map((r: any) => r.token)).toEqual(['ch3']);
    expect(res.json().segments).toHaveLength(1);
    const pb = await inject('POST', `/api/cameras/${ch3.id}/playback`, { start: new Date(now - 3 * H).toISOString() });
    expect(pb.statusCode).toBe(201);
    expect(pb.json().playback.sourceKind).toBe('vendor-rtsp');
    const session = s.built.proxy.listSessions().find((x) => x.mode === 'passthrough' && x.url.includes('/cam/playback'))!;
    expect(session.url).toMatch(/channel=3&subtype=0&starttime=\d{4}_\d{2}_\d{2}_/);
  });

  it('refresh keeps the vendor adapter', async () => {
    const r = await inject('POST', `/api/devices/${deviceId}/refresh`);
    expect(r.statusCode).toBe(200);
    expect(r.json().device.adapterId).toBe('dahua-http');
  });
});

describe('continuous operation', () => {
  it('health monitor marks devices offline and back online', async () => {
    const extra = await startOnvifEmulator({ manufacturer: 'Generic' });
    const add = await inject('POST', '/api/devices', { deviceServiceUrl: extra.url, username: 'admin', password: 'Admin@123' });
    const id = add.json().device.id;
    const port = extra.port;
    await extra.close();
    await s.built.ctx.health!.runOnce();
    let d = (await inject('GET', `/api/devices/${id}`)).json().device;
    expect(d.status).toBe('offline');
    const back = await startOnvifEmulator({ manufacturer: 'Generic' }, { port });
    await s.built.ctx.health!.runOnce();
    d = (await inject('GET', `/api/devices/${id}`)).json().device;
    expect(d.status).toBe('online');
    expect(d.latencyMs).toBeGreaterThanOrEqual(0);
    expect(d.lastSeenAt).toBeTruthy();
    await back.close();
  });

  it('does not retry devices whose credentials were rejected (avoids NVR account lockout)', async () => {
    const dev = (await inject('GET', '/api/devices')).json().devices[0];
    await s.built.ctx.db.query("UPDATE devices SET status = 'auth_failed' WHERE id = $1", [dev.id]);
    const before = dvr.requests.length;
    await s.built.ctx.health!.runOnce();
    const touched = dvr.requests.slice(before).length;
    expect(touched).toBe(0);
    await s.built.ctx.db.query("UPDATE devices SET status = 'online' WHERE id = $1", [dev.id]);
  });

  it('slides the session expiry for long-running monitoring', async () => {
    const c = await login(s, ADMIN.username, ADMIN.password);
    const token = c.split('=')[1]!;
    // Pretend the session is about to expire.
    await s.built.ctx.db.query("UPDATE sessions SET expires_at = now() + interval '10 minutes' WHERE token_hash = $1", [sha256(token)]);
    const res = await inject('GET', '/api/auth/me', undefined, c);
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['set-cookie'])).toMatch(/uv_session=/);
    const { rows } = await s.built.ctx.db.query('SELECT expires_at FROM sessions WHERE token_hash = $1', [sha256(token)]);
    expect(new Date(rows[0].expires_at).getTime() - Date.now()).toBeGreaterThan(11 * H);
  });

  it('re-creates live paths that the media gateway lost (MediaMTX restart)', async () => {
    const cams = (await inject('GET', '/api/cameras')).json().cameras;
    const cam = cams.find((c: any) => c.channel === 1 && c.deviceKind === 'dvr');
    const path = `live_${cam.id.replace(/-/g, '')}_sub`;
    const open = () => s.built.app.inject({ method: 'POST', url: `/api/cameras/${cam.id}/live/sub/whep`, headers: { cookie, 'content-type': 'application/sdp' }, payload: 'v=0\r\n' });
    expect((await open()).statusCode).toBe(201);
    const before = s.mtx.paths.get(path)!.source;
    s.mtx.paths.clear(); // gateway restarted
    expect((await open()).statusCode).toBe(201);
    expect(s.mtx.paths.get(path)?.source).toBe(before);
  });
});
