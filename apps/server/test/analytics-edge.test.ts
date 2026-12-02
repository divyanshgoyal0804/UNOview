import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeviceRuntime, NetworkPolicy, RtspReplayProxy, type AnalyticsConfig } from '@unoview/device-sdk';
import { startOnvifEmulator, type RunningEmulator } from '@unoview/device-sdk/testing';
import { EdgeAgent } from '../../edge-agent/src/agent.js';
import { AnalyticsManager } from '../../edge-agent/src/analytics/manager.js';
import { parseAnalyticsConfig } from '../../edge-agent/src/analytics/config.js';
import { BrightBoxDetector, FakeSource, synthFrame } from '../../edge-agent/test/helpers.js';
import { ADMIN, login, startTestServer, type TestServer } from './helpers.js';

// Central rules -> setAnalyticsConfig over the edge WebSocket -> edge analytics (fake frames + fake detector) -> analytics event
// -> central rule engine -> alert. The emulator NVR stands in for the recorder; no real device is contacted.

let s: TestServer;
let cookie: string;
let nvr: RunningEmulator;
let proxy: RtspReplayProxy;
let runtime: DeviceRuntime;
let agent: EdgeAgent;
let manager: AnalyticsManager;
let base: string;
let siteId: string;
let deviceId: string;
let token: string;
const received: AnalyticsConfig[] = [];
let handlerMode: 'ok' | 'off' = 'ok';
const detector = new BrightBoxDetector('person');

const inject = (method: string, url: string, payload?: unknown) =>
  s.built.app.inject({ method: method as 'GET', url, headers: { cookie }, ...(payload !== undefined && { payload: payload as object }) });

async function waitFor(pred: () => boolean | Promise<boolean>, ms = 6000) {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 25));
  }
}
const last = () => received.at(-1);
const alerts = async () => (await inject('GET', '/api/alerts')).json().alerts as any[];

beforeAll(async () => {
  s = await startTestServer();
  await s.built.app.listen({ host: '127.0.0.1', port: 0 });
  base = `ws://127.0.0.1:${(s.built.app.server.address() as { port: number }).port}/api/edge/connect`;
  cookie = await login(s, ADMIN.username, ADMIN.password);
  const policy = NetworkPolicy.default({ allowedCidrs: ['127.0.0.0/8'], deniedCidrs: [] });
  proxy = new RtspReplayProxy({ listenHost: '127.0.0.1', listenPort: 0, advertiseHost: '127.0.0.1', policy });
  await proxy.start();
  runtime = new DeviceRuntime({ policy, proxy });
  nvr = await startOnvifEmulator({ onvif: false, vendorApi: 'dahua', kind: 'nvr', channels: 3 });
  siteId = (await inject('POST', '/api/sites', { name: 'Remote site', mode: 'edge' })).json().site.id;
  token = (await inject('POST', `/api/sites/${siteId}/edge-agent`, { name: 'a' })).json().token;

  // Wired like apps/edge-agent/src/main.ts, with a fake frame source and detector instead of FFmpeg and YOLOX.
  manager = new AnalyticsManager({
    openSource: (cam) => new FakeSource(cam),
    loadDetector: async () => detector,
    sendEvent: (e) => agent.sendEvent(e),
    log: () => undefined,
  });
  agent = new EdgeAgent({
    centralUrl: base,
    token,
    mediaHost: '127.0.0.1',
    gateway: runtime,
    analytics: async (raw) => {
      const cfg = parseAnalyticsConfig(raw);
      received.push(cfg);
      return handlerMode === 'ok' ? manager.setConfig(cfg) : { enabled: false, reason: 'FFmpeg not found', cameras: 0 };
    },
    onDisconnect: () => manager.stopAll(),
  });
  agent.start();
}, 30_000);

afterAll(async () => {
  agent?.stop();
  await manager?.close();
  await runtime?.close();
  await proxy?.stop();
  await nvr?.close();
  await s?.close();
});

describe('analytics config push', () => {
  it('sends the (empty) config when the agent connects', async () => {
    await waitFor(() => received.length > 0);
    expect(received[0]).toMatchObject({ cameras: [], fps: 2, motionThreshold: 0.01, timezone: 'Asia/Kolkata' });
  });

  it('adding a device does not start analytics until an analytics rule exists', async () => {
    const add = await inject('POST', '/api/devices', { siteId, deviceServiceUrl: nvr.url.replace('/onvif/device_service', '/'), protocol: 'dahua', username: 'admin', password: 'Admin@123' });
    expect(add.statusCode).toBe(201);
    deviceId = add.json().device.id;
    await new Promise((r) => setTimeout(r, 700));
    expect(last()!.cameras).toEqual([]);
  });

  let ruleId: string;
  let cams: { id: string; channel: number }[];
  it('a new enabled analytics rule reaches the edge with credentials, sub profile and geometry', async () => {
    cams = (await inject('GET', '/api/cameras')).json().cameras;
    expect(cams.length).toBeGreaterThanOrEqual(3);
    const geometry = { zone: [[0.5, 0], [1, 0], [1, 1], [0.5, 1]], line: { a: [0.4, 0.1], b: [0.4, 0.9], direction: 'b_to_a' } };
    const res = await inject('POST', `/api/sites/${siteId}/rules`, { name: 'Right half', source: 'analytics', eventKinds: ['intrusion', 'line_crossing'], objectTypes: ['Human'], geometry, minDwellSec: 0, cooldownSec: 0, cameraIds: [cams.find((c) => c.channel === 2)!.id], severity: 'critical' });
    expect(res.statusCode).toBe(201);
    ruleId = res.json().rule.id;
    await waitFor(() => last()!.cameras.length === 1);
    const cfg = last()!;
    expect(cfg.cameras[0]).toMatchObject({ cameraId: cams.find((c) => c.channel === 2)!.id, channel: 2 });
    expect(cfg.cameras[0]!.ref).toMatchObject({ key: deviceId, adapterId: expect.stringMatching(/dahua/), target: { credentials: { username: 'admin', password: 'Admin@123' } } });
    expect(cfg.cameras[0]!.profileToken).toBeTruthy();
    expect(cfg.cameras[0]!.rules).toEqual([{ ruleId, kinds: ['intrusion', 'line_crossing'], objectTypes: ['Human'], geometry, minDwellSec: 0, schedule: { windows: [] } }]);
    expect(manager.cameraIds()).toEqual([cams.find((c) => c.channel === 2)!.id]);
    await waitFor(() => s.built.ctx.analytics.statusOf(siteId)?.cameras === 1); // the edge's answer arrives after the push
    expect(s.built.ctx.analytics.statusOf(siteId)).toEqual({ enabled: true, cameras: 1 });
  });

  it('a rule for all cameras covers every enabled camera; device rules are not pushed', async () => {
    await inject('POST', `/api/sites/${siteId}/rules`, { name: 'Everywhere', source: 'analytics', eventKinds: ['person'], cameraIds: null });
    await waitFor(() => last()!.cameras.length === cams.length);
    const forCh2 = last()!.cameras.find((c) => c.channel === 2)!;
    expect(forCh2.rules).toHaveLength(2);
    const forCh1 = last()!.cameras.find((c) => c.channel === 1)!;
    expect(forCh1.rules.map((r) => r.kinds)).toEqual([['person']]);
    expect(last()!.cameras.every((c) => c.rules.every((r) => r.kinds.every((k) => k !== 'tamper')))).toBe(true);
  });

  it('end to end: a detected person entering the zone raises one analytics alert with the annotated frame', async () => {
    // keep only the ch2 rule
    const all = (await inject('GET', `/api/sites/${siteId}/rules`)).json().rules as any[];
    await inject('DELETE', `/api/sites/${siteId}/rules/${all.find((r) => r.name === 'Everywhere').id}`);
    await waitFor(() => last()!.cameras.length === 1);
    const camId = cams.find((c) => c.channel === 2)!.id;
    const src = FakeSource.live(camId)!;
    src.onFrame(synthFrame(Date.now() - 4000));
    for (let i = 0; i < 6; i++) {
      src.onFrame(synthFrame(Date.now() - 3500 + i * 500, { x: 220 + i * 25, y: 150, w: 70, h: 150 }));
      await new Promise((r) => setTimeout(r, 30));
    }
    await waitFor(async () => (await alerts()).length >= 2);
    await new Promise((r) => setTimeout(r, 150));
    const list = await alerts();
    // the person walks left to right: crosses the b_to_a line at x = 0.4 once, and enters the right-half zone once
    expect(list.map((x) => x.kind).sort()).toEqual(['intrusion', 'line_crossing']);
    const a = list.find((x) => x.kind === 'intrusion');
    expect(a).toMatchObject({ source: 'analytics', kind: 'intrusion', severity: 'critical', cameraId: camId, deviceId, hasSnapshot: true });
    expect(a.title).toContain('Right half');
    const snap = await inject('GET', `/api/alerts/${a.id}/snapshot`);
    expect(snap.statusCode).toBe(200);
    expect(snap.rawPayload.subarray(0, 2).toString('hex')).toBe('ffd8');
  });

  it('central learns when the edge cannot run analytics (no FFmpeg/model) and stays healthy', async () => {
    handlerMode = 'off';
    await inject('PATCH', `/api/sites/${siteId}/rules/${(await inject('GET', `/api/sites/${siteId}/rules`)).json().rules.find((r: any) => r.name === 'Right half').id}`, { name: 'Right half v2' });
    await waitFor(() => s.built.ctx.analytics.statusOf(siteId)?.enabled === false);
    expect(s.built.ctx.analytics.statusOf(siteId)).toMatchObject({ reason: 'FFmpeg not found' });
    handlerMode = 'ok';
  });

  it('disabling the rule stops the camera on the edge; reconnecting re-sends the config', async () => {
    await inject('PATCH', `/api/sites/${siteId}/rules/${(await inject('GET', `/api/sites/${siteId}/rules`)).json().rules.find((r: any) => r.name.startsWith('Right half')).id}`, { enabled: false });
    await waitFor(() => last()!.cameras.length === 0);
    expect(manager.cameraIds()).toEqual([]);
    await inject('PATCH', `/api/sites/${siteId}/rules/${(await inject('GET', `/api/sites/${siteId}/rules`)).json().rules.find((r: any) => r.name.startsWith('Right half')).id}`, { enabled: true });
    await waitFor(() => manager.cameraIds().length === 1);
    const before = received.length;
    agent.stop();
    await waitFor(() => !s.built.ctx.edge.isOnline(siteId));
    expect(manager.cameraIds()).toEqual([]); // disconnect stops analytics
    agent.start();
    await waitFor(() => received.length > before && manager.cameraIds().length === 1);
  });
});
