import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeviceRuntime, LocalMediaGateway, MediaMtxClient, NetworkPolicy, RtspReplayProxy } from '@unoview/device-sdk';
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
let cameraId: string;
let edgeMtx: FakeEdgeMediaMtx;
let edgeMtxUrl: string;

/** Stands in for the MediaMTX running ON the edge machine (API + WHEP over HTTP). */
class FakeEdgeMediaMtx {
  paths = new Map<string, any>();
  offers: { path: string; body: string; auth: string | undefined }[] = [];
  sessionCalls: { method: string; url: string; body: string; ifMatch: string | undefined }[] = [];
  /** Respond to WHEP offers with this status instead of 201. */
  offerStatus = 201;
  private server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      const url = req.url ?? '';
      const send = (status: number, text = '', headers: Record<string, string> = {}) => {
        res.writeHead(status, headers);
        res.end(text);
      };
      const name = decodeURIComponent(url.split('/').pop() ?? '');
      if (req.method === 'PATCH' && url.startsWith('/v3/config/paths/patch/')) return send(404, JSON.stringify({ error: 'path configuration not found' }));
      if (req.method === 'POST' && url.startsWith('/v3/config/paths/add/')) {
        this.paths.set(name, JSON.parse(body));
        return send(200);
      }
      if (req.method === 'DELETE' && url.startsWith('/v3/config/paths/delete/')) {
        this.paths.delete(name);
        return send(200);
      }
      if (req.method === 'GET' && url.startsWith('/v3/config/paths/get/')) return this.paths.has(name) ? send(200, '{}') : send(404, '{"error":"nf"}');
      if (req.method === 'GET' && url.startsWith('/v3/config/paths/list')) return send(200, JSON.stringify({ items: [...this.paths.keys()].map((n) => ({ name: n })) }));
      if (req.method === 'GET' && url.startsWith('/v3/paths/get/')) return send(200, JSON.stringify({ name, ready: true, tracks: ['H264'], readers: [{}], bytesReceived: 10 }));
      if (req.method === 'POST' && url.endsWith('/whep')) {
        this.offers.push({ path: decodeURIComponent(url.split('/')[1]!), body, auth: req.headers.authorization });
        if (this.offerStatus !== 201) return send(this.offerStatus, 'no stream');
        return send(201, 'v=0\r\no=edge-answer\r\n', { 'Content-Type': 'application/sdp', Location: `${url.replace(/\/whep$/, '')}/whep/edge-session-1`, ETag: '"e1"', Link: '<stun:stun.example.org>; rel="ice-server"' });
      }
      if (url.includes('/whep/')) {
        this.sessionCalls.push({ method: req.method!, url, body, ifMatch: req.headers['if-match'] as string | undefined });
        return send(204);
      }
      return send(404);
    });
  });
  async start(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    return `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
  }
  close() {
    this.server.close();
  }
}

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
  edgeMtx = new FakeEdgeMediaMtx();
  edgeMtxUrl = await edgeMtx.start();
  const site = await inject('POST', '/api/sites', { name: 'Remote warehouse', mode: 'edge' });
  siteId = site.json().site.id;
});

afterAll(async () => {
  agent?.stop();
  await edgeRuntime?.close();
  await edgeProxy?.stop();
  edgeMtx?.close();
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

    const media = new LocalMediaGateway(new MediaMtxClient({ apiUrl: edgeMtxUrl, webrtcUrl: edgeMtxUrl, user: 'edge-user', pass: 'edge-pass' }));
    agent = new EdgeAgent({ centralUrl: base, token, mediaHost: '100.64.0.7', gateway: edgeRuntime, media });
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

    // Live: the media session is created on the EDGE proxy and the path lives on the EDGE MediaMTX.
    const cams = (await inject('GET', '/api/cameras')).json().cameras;
    const cam = cams.find((c: any) => c.siteId === siteId);
    cameraId = cam.id;
    const live = await s.built.app.inject({ method: 'POST', url: `/api/cameras/${cam.id}/live/main/whep`, headers: { cookie, 'content-type': 'application/sdp' }, payload: 'v=0\r\no=browser\r\n' });
    expect(live.statusCode).toBe(201);
    const pathName = `live_${cam.id.replace(/-/g, '')}_main`;
    expect(edgeMtx.paths.get(pathName)!.source).toMatch(/^rtsp:\/\/100\.64\.0\.7:\d+\/replay\/[0-9a-f]{32}\/o0\/ch1_main$/);
    expect(edgeProxy.listSessions()).toHaveLength(1);
    expect(s.built.proxy.listSessions()).toHaveLength(0);

    // WHEP offer reached the edge gateway (with the edge's own credentials) and NOT the central MediaMTX.
    expect(edgeMtx.offers).toHaveLength(1);
    expect(edgeMtx.offers[0]).toMatchObject({ path: pathName, body: 'v=0\r\no=browser\r\n' });
    expect(edgeMtx.offers[0]!.auth).toBe(`Basic ${Buffer.from('edge-user:edge-pass').toString('base64')}`);
    expect(s.mtx.paths.size).toBe(0);
    expect(s.mtx.offers).toHaveLength(0);
    expect(live.body).toContain('edge-answer');
    expect(live.headers.link).toContain('ice-server');
    // The browser only sees an opaque id, never the edge session key.
    const loc = String(live.headers.location);
    expect(loc).toMatch(/^\/api\/media\/whep\/[0-9a-f]{32}$/);
    expect(live.headers.location).not.toContain('edge-session');

    // Trickle-ICE PATCH and DELETE are routed to the same edge gateway.
    const patch = await s.built.app.inject({ method: 'PATCH', url: loc, headers: { cookie, 'content-type': 'application/trickle-ice-sdpfrag', 'if-match': '"e1"' }, payload: 'a=candidate:1\r\n' });
    expect(patch.statusCode).toBe(204);
    expect(edgeMtx.sessionCalls[0]).toMatchObject({ method: 'PATCH', url: `/${pathName}/whep/edge-session-1`, body: 'a=candidate:1\r\n', ifMatch: '"e1"' });
    expect((await s.built.app.inject({ method: 'DELETE', url: loc, headers: { cookie } })).statusCode).toBe(200);
    expect(edgeMtx.sessionCalls[1]).toMatchObject({ method: 'DELETE' });

    // Live status reads path state from the edge.
    const st = await inject('GET', `/api/cameras/${cam.id}/live/main/status`);
    expect(st.json().status).toMatchObject({ ready: true, state: 'live' });

    const sites = (await inject('GET', '/api/sites')).json().sites;
    expect(sites.find((x: any) => x.id === siteId).agent.online).toBe(true);
  });

  it('maps edge MediaMTX failures to the usual stream errors', async () => {
    edgeMtx.offerStatus = 404;
    const res = await s.built.app.inject({ method: 'POST', url: `/api/cameras/${cameraId}/live/main/whep`, headers: { cookie, 'content-type': 'application/sdp' }, payload: 'v=0\r\n' });
    edgeMtx.offerStatus = 201;
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('STREAM_UNAVAILABLE');
  });

  it('refuses HLS for remote-site cameras with 409 REMOTE_WEBRTC_ONLY', async () => {
    const res = await inject('GET', `/api/cameras/${cameraId}/live/main/hls/index.m3u8`);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('REMOTE_WEBRTC_ONLY');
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
