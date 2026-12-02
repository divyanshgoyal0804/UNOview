import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeviceRuntime, NetworkPolicy, RtspReplayProxy, type DeviceEvent } from '@unoview/device-sdk';
import { startOnvifEmulator, type RunningEmulator } from '@unoview/device-sdk/testing';
import { EdgeAgent } from '../../edge-agent/src/agent.js';
import { ADMIN, login, startTestServer, type TestServer } from './helpers.js';

// Events from a device behind an edge agent: emulator -> edge DeviceRuntime -> edge agent -> WebSocket -> central -> alert.

let s: TestServer;
let cookie: string;
let nvr: RunningEmulator;
let proxy: RtspReplayProxy;
let runtime: DeviceRuntime;
let agent: EdgeAgent | null = null;
let token: string;
let base: string;
let siteId: string;
let deviceId: string;

const inject = (method: string, url: string, payload?: unknown) =>
  s.built.app.inject({ method: method as 'GET', url, headers: { cookie }, ...(payload !== undefined && { payload: payload as object }) });

async function waitFor(pred: () => boolean | Promise<boolean>, ms = 6000) {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const startAgent = () => {
  const a: EdgeAgent = new EdgeAgent({
    centralUrl: base,
    token,
    mediaHost: '127.0.0.1',
    gateway: runtime,
    onDisconnect: () => runtime.stopAllWatches(),
  });
  a.start();
  return a;
};
const alerts = async () => (await inject('GET', '/api/alerts')).json().alerts as any[];

beforeAll(async () => {
  s = await startTestServer({}, { disableEventWatch: false });
  await s.built.app.listen({ host: '127.0.0.1', port: 0 });
  base = `ws://127.0.0.1:${(s.built.app.server.address() as { port: number }).port}/api/edge/connect`;
  cookie = await login(s, ADMIN.username, ADMIN.password);
  const policy = NetworkPolicy.default({ allowedCidrs: ['127.0.0.0/8'], deniedCidrs: [] });
  proxy = new RtspReplayProxy({ listenHost: '127.0.0.1', listenPort: 0, advertiseHost: '127.0.0.1', policy });
  await proxy.start();
  // Wiring exactly as apps/edge-agent/src/main.ts does it.
  runtime = new DeviceRuntime({
    policy,
    proxy,
    onEvent: (e) => void agent?.sendEvent(e),
    onWatchState: (k, st, m) => agent?.sendWatchState(k, st, m),
  });
  nvr = await startOnvifEmulator({ onvif: false, vendorApi: 'dahua', kind: 'nvr', channels: 2, eventHeartbeatMs: 100 });
  siteId = (await inject('POST', '/api/sites', { name: 'Remote site', mode: 'edge' })).json().site.id;
  token = (await inject('POST', `/api/sites/${siteId}/edge-agent`, { name: 'a' })).json().token;
});

afterAll(async () => {
  agent?.stop();
  await runtime?.close();
  await proxy?.stop();
  await nvr?.close();
  await s?.close();
});

describe('edge event delivery', () => {
  it('starts the watch on the edge when a device is added, and delivers events, snapshot included', async () => {
    agent = startAgent();
    await waitFor(() => s.built.ctx.edge.isOnline(siteId));
    const add = await inject('POST', '/api/devices', { siteId, deviceServiceUrl: nvr.url.replace('/onvif/device_service', '/'), protocol: 'dahua', username: 'admin', password: 'Admin@123' });
    expect(add.statusCode).toBe(201);
    deviceId = add.json().device.id;
    await waitFor(() => nvr.dahuaEventClients() === 1); // RPC watchEvents reached the edge runtime; nothing opened locally on central

    nvr.emitDahuaEvent({ code: 'VideoBlind', action: 'Start', index: 1 });
    await waitFor(async () => (await alerts()).length === 1);
    const a = (await alerts())[0];
    expect(a).toMatchObject({ kind: 'tamper', severity: 'critical', deviceId, hasSnapshot: true });
    const snap = await inject('GET', `/api/alerts/${a.id}/snapshot`);
    expect(snap.statusCode).toBe(200);
    expect(snap.rawPayload.length).toBeGreaterThan(4);
    const cams = (await inject('GET', '/api/cameras')).json().cameras;
    expect(a.cameraId).toBe(cams.find((c: any) => c.channel === 2).id);
  });

  it('reports watch state changes from the edge to central', async () => {
    const w = (await inject('GET', '/api/alerts/watchers')).json().watchers;
    expect(w).toEqual(expect.arrayContaining([expect.objectContaining({ deviceId, state: 'connected' })]));
  });

  it('ignores malformed events and events for devices that are not in the agent site', async () => {
    const n = (await alerts()).length;
    const good: DeviceEvent = { deviceKey: '11111111-1111-1111-1111-111111111111', channel: 1, code: 'VideoBlind', kind: 'tamper', action: 'start', at: new Date().toISOString(), source: 'device' };
    expect(agent!.sendEvent(good)).toBe(true);
    expect(agent!.sendEvent({ ...good, deviceKey: 'not-a-uuid', kind: 'bogus' as never })).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(await alerts()).toHaveLength(n);
  });

  it('stops the edge watch when the agent loses central and re-establishes it when it reconnects', async () => {
    agent!.stop();
    await waitFor(() => !s.built.ctx.edge.isOnline(siteId));
    await waitFor(() => nvr.dahuaEventClients() === 0);
    agent = startAgent();
    await waitFor(() => nvr.dahuaEventClients() === 1); // central asked again on hello
    await s.built.ctx.db.query("UPDATE alerts SET started_at = now() - interval '1 hour', last_at = now() - interval '1 hour'");
    nvr.emitDahuaEvent({ code: 'VideoBlind', action: 'Start', index: 1 });
    await waitFor(async () => (await alerts()).length === 2);
  });

  it('propagates a rejected-credentials state from the edge and does not retry', async () => {
    const attaches = () => nvr.requests.filter((r) => r.action.includes('eventManager')).length;
    nvr.config.password = 'Rotated-2!';
    nvr.dropDahuaEventStreams();
    await waitFor(async () => (await inject('GET', '/api/alerts/watchers')).json().watchers.some((w: any) => w.deviceId === deviceId && w.state === 'auth_failed'), 9000);
    const settled = attaches();
    // An edge reconnect must not make central re-request a watch for a device whose credentials were rejected.
    agent!.stop();
    await waitFor(() => !s.built.ctx.edge.isOnline(siteId));
    agent = startAgent();
    await waitFor(() => s.built.ctx.edge.isOnline(siteId));
    await new Promise((r) => setTimeout(r, 3500));
    expect(attaches()).toBe(settled);
  });
});
