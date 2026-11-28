import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeviceRuntime, NetworkPolicy, RtspReplayProxy } from '@unoview/device-sdk';
import { startOnvifEmulator, type RunningEmulator } from '@unoview/device-sdk/testing';
import { EdgeAgent } from '../../edge-agent/src/agent.js';
import { ADMIN, login, startTestServer, type TestServer } from './helpers.js';

// Remote/hybrid deployment test: real WebSocket between an edge agent and the server,
// device = in-process ONVIF emulator "behind" the edge agent.

let s: TestServer;
let cookie: string;
let base: string;
let emu: RunningEmulator;
let edgeProxy: RtspReplayProxy;
let edgeRuntime: DeviceRuntime;
let agent: EdgeAgent | null = null;
let siteId: string;

const inject = (method: string, url: string, payload?: unknown) =>
  s.built.app.inject({ method: method as 'GET', url, headers: { cookie }, ...(payload !== undefined && { payload: payload as object }) });

async function waitFor(pred: () => boolean | Promise<boolean>, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 50));
  }
}

beforeAll(async () => {
  s = await startTestServer();
  await s.built.app.listen({ host: '127.0.0.1', port: 0 });
  const addr = s.built.app.server.address() as { port: number };
  base = `ws://127.0.0.1:${addr.port}/api/edge/connect`;
  cookie = await login(s, ADMIN.username, ADMIN.password);
  emu = await startOnvifEmulator({ manufacturer: 'EdgeCam', model: 'E-1', rtspBase: 'rtsp://127.0.0.1:554' });
  const policy = NetworkPolicy.default({ allowedCidrs: ['127.0.0.0/8'], deniedCidrs: [] });
  edgeProxy = new RtspReplayProxy({ listenHost: '127.0.0.1', listenPort: 0, advertiseHost: '100.64.0.7', policy });
  await edgeProxy.start();
  edgeRuntime = new DeviceRuntime({ policy, proxy: edgeProxy });
  const site = await inject('POST', '/api/sites', { name: 'Remote warehouse', mode: 'edge' });
  siteId = site.json().site.id;
});

afterAll(async () => {
  agent?.stop();
  await edgeRuntime?.close();
  await edgeProxy?.stop();
  await emu?.close();
  await s?.close();
});

describe('edge agent', () => {
  it('reports the edge site offline before an agent connects', async () => {
    const res = await inject('GET', `/api/onvif/discover?siteId=${siteId}&timeoutMs=300`);
    expect(res.statusCode).toBe(503);
  });

  it('refuses agents with invalid tokens', async () => {
    const statuses: number[] = [];
    const bad = new EdgeAgent({
      centralUrl: base,
      token: '00000000-0000-0000-0000-000000000000.invalidinvalidinvalidinvalid',
      mediaHost: 'x',
      gateway: edgeRuntime,
      log: (_l, msg, data) => msg === 'central refused connection' && statuses.push(Number(data?.status)),
    });
    bad.start();
    await waitFor(() => statuses.length > 0);
    bad.stop();
    expect(statuses[0]).toBe(401);
  });

  it('connects outbound with a provisioned token and serves device RPCs for its site', async () => {
    const prov = await inject('POST', `/api/sites/${siteId}/edge-agent`, { name: 'wh-agent' });
    expect(prov.statusCode).toBe(201);
    const { token } = prov.json();
    const { rows } = await s.built.ctx.db.query('SELECT token_hash FROM edge_agents');
    expect(JSON.stringify(rows)).not.toContain(token.split('.')[1]);

    agent = new EdgeAgent({ centralUrl: base, token, mediaHost: '100.64.0.7', gateway: edgeRuntime });
    agent.start();
    await waitFor(() => s.built.ctx.edge.isOnline(siteId));

    // Discovery executes on the edge (directed probe; nothing answers on loopback 3702).
    const disc = await inject('GET', `/api/onvif/discover?siteId=${siteId}&timeoutMs=300&multicast=false&target=127.0.0.1`);
    expect(disc.statusCode).toBe(200);
    expect(disc.json().siteId).toBe(siteId);

    // Device probe travels central -> edge -> device.
    const add = await inject('POST', '/api/devices', { siteId, deviceServiceUrl: emu.url, username: 'admin', password: 'Admin@123' });
    expect(add.statusCode).toBe(201);
    expect(add.json().device).toMatchObject({ manufacturer: 'EdgeCam', siteId });

    // Live: the media session is created on the EDGE proxy; MediaMTX gets the edge's VPN address.
    const cams = (await inject('GET', '/api/cameras')).json().cameras;
    const cam = cams.find((c: any) => c.siteId === siteId);
    const live = await s.built.app.inject({ method: 'POST', url: `/api/cameras/${cam.id}/live/main/whep`, headers: { cookie, 'content-type': 'application/sdp' }, payload: 'v=0\r\n' });
    expect(live.statusCode).toBe(201);
    const cfg = s.mtx.paths.get(`live_${cam.id.replace(/-/g, '')}_main`)!;
    expect(cfg.source).toMatch(/^rtsp:\/\/100\.64\.0\.7:\d+\/replay\/[0-9a-f]{32}\/o0\/ch1_main$/);
    expect(edgeProxy.listSessions()).toHaveLength(1);
    expect(s.built.proxy.listSessions()).toHaveLength(0);

    const sites = (await inject('GET', '/api/sites')).json().sites;
    expect(sites.find((x: any) => x.id === siteId).agent.online).toBe(true);
  });

  it('device errors cross the RPC boundary with their codes', async () => {
    const res = await inject('POST', '/api/devices', { siteId, deviceServiceUrl: emu.url.replace('/onvif/device_service', '/onvif/device_service_alt'), username: 'admin', password: 'bad' });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('AUTH_FAILED');
  });

  it('revoking the agent disconnects it', async () => {
    await inject('DELETE', `/api/sites/${siteId}/edge-agent`);
    await waitFor(() => !s.built.ctx.edge.isOnline(siteId));
  });
});
