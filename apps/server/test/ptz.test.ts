import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeviceRuntime, NetworkPolicy, RtspReplayProxy } from '@unoview/device-sdk';
import { startOnvifEmulator, type RunningEmulator } from '@unoview/device-sdk/testing';
import { EdgeAgent } from '../../edge-agent/src/agent.js';
import { ADMIN, login, startTestServer, type TestServer } from './helpers.js';

// PTZ API tests: local site (Dahua CGI emulator, no ONVIF) and remote site (edge agent -> ONVIF emulator).
// No real devices.

let s: TestServer;
let admin: string;
let dahua: RunningEmulator;
let onvif: RunningEmulator;
let cams: { id: string; channel: number }[];
let viewerCookie: string;
let viewerId: string;
let agent: EdgeAgent | null = null;
let edgeRuntime: DeviceRuntime;
let edgeProxy: RtspReplayProxy;

const inject = (method: string, url: string, cookie: string, payload?: unknown) =>
  s.built.app.inject({ method: method as 'GET', url, headers: { cookie }, ...(payload !== undefined && { payload: payload as object }) });

const calls = (e: RunningEmulator) => e.ptzCalls.filter((c) => c.op !== 'getPresets').map((c) => `${c.op}:${c.params['code']}:${c.params['channel']}`);

async function waitFor(pred: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 25));
  }
}

beforeAll(async () => {
  s = await startTestServer();
  admin = await login(s, ADMIN.username, ADMIN.password);
  dahua = await startOnvifEmulator({ onvif: false, vendorApi: 'dahua', kind: 'nvr', channels: 2, ptz: true, ptzPresets: [{ token: '1', name: 'Gate' }], manufacturer: 'CP PLUS', model: 'CP-NVR' });
  const base = dahua.url.replace('/onvif/device_service', '/');
  const add = await inject('POST', '/api/devices', admin, { deviceServiceUrl: base, protocol: 'dahua', username: 'admin', password: 'Admin@123' });
  expect(add.statusCode).toBe(201);
  cams = (await inject('GET', '/api/cameras', admin)).json().cameras;
  const v = await inject('POST', '/api/users', admin, { username: 'ptzviewer', password: 'viewer-password-1', role: 'viewer' });
  viewerId = v.json().user.id;
  viewerCookie = await login(s, 'ptzviewer', 'viewer-password-1');
  await inject('PUT', `/api/users/${viewerId}/permissions`, admin, { permissions: cams.map((c) => ({ cameraId: c.id, canLive: true, canPlayback: false })) });
});

afterAll(async () => {
  agent?.stop();
  await edgeRuntime?.close();
  await edgeProxy?.stop();
  await dahua?.close();
  await onvif?.close();
  await s?.close();
});

describe('PTZ routes (local site, Dahua CGI)', () => {
  it('detects PTZ and reports canPtz per user', async () => {
    const list = (await inject('GET', '/api/cameras', admin)).json().cameras;
    expect(list.map((c: any) => [c.ptz, c.ptzOverride, c.canPtz])).toEqual([
      [true, null, true],
      [true, null, true],
    ]);
    const asViewer = (await inject('GET', '/api/cameras', viewerCookie)).json().cameras;
    expect(asViewer[0].canPtz).toBe(false);
    expect(asViewer[0].ptzOverride).toBeUndefined();
  });

  it('viewer without can_ptz gets 403 on every PTZ route; no device traffic', async () => {
    const id = cams[0]!.id;
    const before = dahua.ptzCalls.length;
    for (const [m, u, p] of [
      ['POST', `/api/cameras/${id}/ptz/move`, { pan: 1 }],
      ['POST', `/api/cameras/${id}/ptz/stop`, {}],
      ['GET', `/api/cameras/${id}/ptz/presets`, undefined],
      ['POST', `/api/cameras/${id}/ptz/presets/1/goto`, {}],
      ['PUT', `/api/cameras/${id}/ptz/presets`, { name: 'x' }],
      ['DELETE', `/api/cameras/${id}/ptz/presets/1`, undefined],
      ['POST', `/api/cameras/${id}/ptz/focus`, { dir: 'near' }],
      ['POST', `/api/cameras/${id}/ptz/iris`, { dir: 'open' }],
    ] as const) {
      expect((await inject(m, u, viewerCookie, p)).statusCode, `${m} ${u}`).toBe(403);
    }
    expect(dahua.ptzCalls.length).toBe(before);
    expect((await s.built.app.inject({ method: 'POST', url: `/api/cameras/${id}/ptz/move`, payload: { pan: 1 } })).statusCode).toBe(401);
  });

  it('grants can_ptz via the permissions API; move/stop reach the device with channel, code and speed', async () => {
    await inject('PUT', `/api/users/${viewerId}/permissions`, admin, { permissions: [{ cameraId: cams[1]!.id, canLive: true, canPlayback: false, canPtz: true }] });
    expect((await inject('GET', `/api/users/${viewerId}/permissions`, admin)).json().permissions[0]).toMatchObject({ canPtz: true });
    // Granted on camera 2 only.
    expect((await inject('POST', `/api/cameras/${cams[0]!.id}/ptz/move`, viewerCookie, { pan: 1 })).statusCode).toBe(403);
    dahua.ptzCalls.length = 0;
    const move = await inject('POST', `/api/cameras/${cams[1]!.id}/ptz/move`, viewerCookie, { pan: -1, tilt: 1 });
    expect(move.statusCode).toBe(200);
    expect(calls(dahua)).toEqual([`start:LeftUp:${cams[1]!.channel}`]);
    expect(dahua.ptzCalls[0]!.params['arg2']).toBe('8');
    expect((await inject('POST', `/api/cameras/${cams[1]!.id}/ptz/stop`, viewerCookie)).statusCode).toBe(200);
    expect(calls(dahua)).toEqual([`start:LeftUp:${cams[1]!.channel}`, `stop:LeftUp:${cams[1]!.channel}`]);
    expect((await inject('GET', '/api/cameras', viewerCookie)).json().cameras[0].canPtz).toBe(true);
  });

  it('validates input', async () => {
    const id = cams[1]!.id;
    expect((await inject('POST', `/api/cameras/${id}/ptz/move`, viewerCookie, { pan: 5 })).statusCode).toBe(400);
    expect((await inject('POST', `/api/cameras/${id}/ptz/focus`, viewerCookie, { dir: 'sideways' })).statusCode).toBe(400);
    expect((await inject('PUT', `/api/cameras/${id}/ptz/presets`, viewerCookie, { name: '' })).statusCode).toBe(400);
    expect((await inject('DELETE', `/api/cameras/${id}/ptz/presets/..%2Fx`, viewerCookie)).statusCode).toBe(400);
  });

  it('presets: list, goto, save and delete (the last two are audit-logged)', async () => {
    const id = cams[1]!.id;
    expect((await inject('GET', `/api/cameras/${id}/ptz/presets`, viewerCookie)).json().presets).toEqual([{ token: '1', name: 'Gate' }]);
    expect((await inject('POST', `/api/cameras/${id}/ptz/presets/1/goto`, viewerCookie)).statusCode).toBe(200);
    const saved = await inject('PUT', `/api/cameras/${id}/ptz/presets`, viewerCookie, { name: 'Door' });
    expect(saved.json().preset).toEqual({ token: '2', name: 'Door' });
    expect((await inject('DELETE', `/api/cameras/${id}/ptz/presets/2`, viewerCookie)).statusCode).toBe(200);
    const { rows } = await s.built.ctx.db.query("SELECT action FROM audit_log WHERE action LIKE 'ptz.%' ORDER BY id");
    expect(rows.map((r) => r.action)).toEqual(['ptz.preset.save', 'ptz.preset.delete']);
    expect(dahua.ptzCalls.filter((c) => c.params['code'] === 'GotoPreset')).toHaveLength(1);
  });

  it('admin ptz_override: false disables PTZ, true/null restore; non-admin cannot patch', async () => {
    const id = cams[1]!.id;
    expect((await inject('PATCH', `/api/cameras/${id}`, viewerCookie, { ptzOverride: false })).statusCode).toBe(403);
    const off = await inject('PATCH', `/api/cameras/${id}`, admin, { ptzOverride: false });
    expect(off.json().camera).toMatchObject({ ptz: false, ptzOverride: false });
    const blocked = await inject('POST', `/api/cameras/${id}/ptz/move`, admin, { pan: 1 });
    expect(blocked.statusCode).toBe(409);
    const on = await inject('PATCH', `/api/cameras/${id}`, admin, { ptzOverride: true });
    expect(on.json().camera).toMatchObject({ ptz: true, ptzOverride: true });
    expect((await inject('PATCH', `/api/cameras/${id}`, admin, { ptzOverride: null })).json().camera).toMatchObject({ ptz: true, ptzOverride: null });
  });

  it('dead-man: a move that is never refreshed is stopped by the runtime', async () => {
    const id = cams[0]!.id;
    dahua.ptzCalls.length = 0;
    expect((await inject('POST', `/api/cameras/${id}/ptz/move`, admin, { tilt: -1 })).statusCode).toBe(200);
    expect(calls(dahua)).toEqual([`start:Down:${cams[0]!.channel}`]);
    await waitFor(() => dahua.ptzCalls.length === 2);
    expect(calls(dahua)).toEqual([`start:Down:${cams[0]!.channel}`, `stop:Down:${cams[0]!.channel}`]);
  });

  it('unsupported cameras: override cannot conjure PTZ out of a device without it (device error surfaces)', async () => {
    const plain = await startOnvifEmulator({ onvif: false, vendorApi: 'dahua', kind: 'nvr', channels: 1, ptz: false, model: 'NO-PTZ' });
    try {
      const add = await inject('POST', '/api/devices', admin, { deviceServiceUrl: plain.url.replace('/onvif/device_service', '/'), protocol: 'dahua', username: 'admin', password: 'Admin@123' });
      expect(add.statusCode).toBe(201);
      const cam = (await inject('GET', '/api/cameras', admin)).json().cameras.find((c: any) => c.deviceName === add.json().device.name);
      expect(cam.ptz).toBe(false);
      expect((await inject('POST', `/api/cameras/${cam.id}/ptz/move`, admin, { pan: 1 })).statusCode).toBe(409);
      await inject('PATCH', `/api/cameras/${cam.id}`, admin, { ptzOverride: true });
      const res = await inject('POST', `/api/cameras/${cam.id}/ptz/move`, admin, { pan: 1 });
      expect(res.statusCode).toBeGreaterThanOrEqual(500);
    } finally {
      await plain.close();
    }
  });
});

describe('PTZ over the edge RPC (remote site, ONVIF)', () => {
  it('moves, stops and manages presets through the edge agent; dead-man runs on the edge', async () => {
    await s.built.app.listen({ host: '127.0.0.1', port: 0 });
    const port = (s.built.app.server.address() as { port: number }).port;
    onvif = await startOnvifEmulator({ ptz: true, ptzPresets: [{ token: 'P1', name: 'Home' }], manufacturer: 'EdgePtz', model: 'E-PTZ' });
    const policy = NetworkPolicy.default({ allowedCidrs: ['127.0.0.0/8'], deniedCidrs: [] });
    edgeProxy = new RtspReplayProxy({ listenHost: '127.0.0.1', listenPort: 0, advertiseHost: '100.64.0.7', policy });
    await edgeProxy.start();
    edgeRuntime = new DeviceRuntime({ policy, proxy: edgeProxy });
    const site = (await inject('POST', '/api/sites', admin, { name: 'Remote yard', mode: 'edge' })).json().site;
    const { token } = (await inject('POST', `/api/sites/${site.id}/edge-agent`, admin, { name: 'yard' })).json();
    agent = new EdgeAgent({ centralUrl: `ws://127.0.0.1:${port}/api/edge/connect`, token, mediaHost: '100.64.0.7', gateway: edgeRuntime });
    agent.start();
    await waitFor(() => s.built.ctx.edge.isOnline(site.id));
    const add = await inject('POST', '/api/devices', admin, { siteId: site.id, deviceServiceUrl: onvif.url, username: 'admin', password: 'Admin@123' });
    expect(add.statusCode).toBe(201);
    const cam = (await inject('GET', '/api/cameras', admin)).json().cameras.find((c: any) => c.siteId === site.id);
    expect(cam.ptz).toBe(true);

    expect((await inject('POST', `/api/cameras/${cam.id}/ptz/move`, admin, { pan: 0.5, tilt: -0.25 })).statusCode).toBe(200);
    expect(onvif.ptzCalls[0]).toMatchObject({ via: 'onvif', op: 'ContinuousMove', params: { x: '0.5', y: '-0.25' } });
    // No more keepalives: the EDGE runtime issues the stop.
    await waitFor(() => onvif.ptzCalls.some((c) => c.op === 'Stop'));
    expect((await inject('POST', `/api/cameras/${cam.id}/ptz/move`, admin, { pan: 1 })).statusCode).toBe(200);
    expect((await inject('POST', `/api/cameras/${cam.id}/ptz/stop`, admin)).statusCode).toBe(200);

    expect((await inject('GET', `/api/cameras/${cam.id}/ptz/presets`, admin)).json().presets).toEqual([{ token: 'P1', name: 'Home' }]);
    const saved = (await inject('PUT', `/api/cameras/${cam.id}/ptz/presets`, admin, { name: 'Dock' })).json().preset;
    expect(saved.name).toBe('Dock');
    expect((await inject('POST', `/api/cameras/${cam.id}/ptz/presets/${saved.token}/goto`, admin)).statusCode).toBe(200);
    expect((await inject('DELETE', `/api/cameras/${cam.id}/ptz/presets/${saved.token}`, admin)).statusCode).toBe(200);
    // Device errors cross the RPC boundary with their codes (focus is not available over ONVIF).
    const focus = await inject('POST', `/api/cameras/${cam.id}/ptz/focus`, admin, { dir: 'near' });
    expect(focus.statusCode).toBe(501);
    expect(focus.json().error.code).toBe('NOT_SUPPORTED');
  });
});
