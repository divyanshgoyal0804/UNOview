import jpegJs from 'jpeg-js';
import { randomUUID } from 'node:crypto';
import { decodeMessage, EDGE_PROTOCOL_VERSION, encodeMessage, type EdgeMessage, type WorkforceConfig, type WorkforceEvent } from '@unoview/device-sdk';
import WebSocket from 'ws';
import type { Mail } from '../src/modules/workforce/mailer.js';
import { ADMIN, login, startTestServer, type TestServer } from './helpers.js';

/** Speaks the real edge protocol; vision is faked. */
export class FakeEdge {
  configs: WorkforceConfig[] = [];
  acked: string[] = [];
  /** jpeg base64 -> embedding the "model" returns; unknown photos are rejected. */
  faces = new Map<string, number[]>();
  /** The model name faceExtract answers with. */
  extractModel = 'sface-2021dec';
  /** faceEmbedCrops requests received. */
  embedCalls: { model: string; items: { jpegBase64: string; landmarks?: [number, number][] }[] }[] = [];
  /** Crops (by jpeg) the fake model finds no face in. */
  noFace = new Set<string>();
  /** When false, faceEmbedCrops is answered with an error (an agent that predates the RPC). */
  embedSupported = true;
  private ws!: WebSocket;
  private target: { url: string; token: string } | null = null;

  async connect(url: string, token: string): Promise<void> {
    this.target = { url, token };
    this.ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
    this.ws.on('message', (data) => this.onMessage(decodeMessage(String(data))));
    await new Promise<void>((resolve, reject) => {
      this.ws.once('open', () => resolve());
      this.ws.once('error', reject);
    });
    this.ws.send(encodeMessage({ type: 'hello', protocol: EDGE_PROTOCOL_VERSION, agentVersion: 't', hostname: 't', mediaHost: '127.0.0.1' }));
  }

  private onMessage(msg: EdgeMessage): void {
    if (msg.type === 'workforceAck') {
      this.acked.push(...msg.ids);
      return;
    }
    if (msg.type !== 'req') return;
    const reply = (result: unknown) => this.ws.send(encodeMessage({ type: 'res', id: msg.id, ok: true, result }));
    if (msg.method === 'setWorkforceConfig') {
      const cfg = msg.params[0] as WorkforceConfig;
      this.configs.push(cfg);
      reply({ enabled: true, cameras: cfg.cameras.length, faceReason: null, loadedModel: cfg.face?.model ?? null,
        cropRpc: this.embedSupported, templates: (cfg.face?.templates.length ?? 0) + (cfg.face?.samples?.length ?? 0) });
    } else if (msg.method === 'faceExtract') {
      const v = this.faces.get(msg.params[0] as string);
      if (!v) return reply({ ok: false, reason: 'the photo is blurred' });
      const buf = Buffer.alloc((this.extractModel === 'auraface-v1' ? 512 : 128) * 4);
      const norm = Math.hypot(...v);
      v.slice(0, buf.length / 4).forEach((x, i) => buf.writeFloatLE(x / norm, i * 4));
      reply({ ok: true, vector: buf.toString('base64'), model: this.extractModel });
    } else if (msg.method === 'faceEmbedCrops') {
      const items = msg.params[0] as { jpegBase64: string; landmarks?: [number, number][] }[];
      const model = msg.params[1] as string;
      this.embedCalls.push({ model, items });
      if (!this.embedSupported) return this.ws.send(encodeMessage({ type: 'res', id: msg.id, ok: false, error: { code: 'NOT_SUPPORTED', message: 'unknown RPC method faceEmbedCrops' } } as never));
      const dims = model === 'auraface-v1' ? 512 : 128;
      reply({ vectors: items.map((i) => (this.noFace.has(i.jpegBase64) ? null : unitVector(i.jpegBase64, dims))), model });
    } else reply(null);
  }

  /** Drop the connection (the site goes offline for central). */
  disconnect(): void {
    this.ws?.close();
  }

  async reconnect(): Promise<void> {
    await this.connect(this.target!.url, this.target!.token);
  }

  send(events: unknown[]): void {
    this.ws.send(encodeMessage({ type: 'workforce', events: events as WorkforceEvent[] }));
  }

  async deliver(events: Partial<WorkforceEvent>[]): Promise<void> {
    const before = this.acked.length;
    this.send(events);
    await waitFor(() => this.acked.length >= before + events.length);
  }

  /** Any message, as the edge would send it. */
  raw(message: unknown): void {
    this.ws.send(encodeMessage(message as EdgeMessage));
  }

  health(health: unknown): void {
    this.ws.send(encodeMessage({ type: 'workforceHealth', health: health as never }));
  }

  close(): void {
    this.ws?.close();
  }
}

export async function waitFor(pred: () => boolean | Promise<boolean>, ms = 6000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Something that passes the server's "is a base64 JPEG" check; the fake edge looks it up by value. */
export const jpeg = (seed: string) => `/9j/${Buffer.from(seed.repeat(60)).toString('base64').replace(/=/g, '')}`;

export interface World {
  s: TestServer;
  /** Local date used as "today" (the organisation runs in UTC). */
  date: string;
  clock: { now: Date };
  mails: Mail[];
  at(hm: string, date?: string): string;
  admin: Api;
  edge: FakeEdge;
  orgId: string;
  branchId: string;
  siteId: string;
  cameras: { entry: string; exit: string; spare: string };
  shiftId: string;
  url(path: string, orgId?: string): string;
  user(username: string, role?: string | null, branchIds?: string[] | null): Promise<Api>;
  employee(code: string, over?: Record<string, unknown>): Promise<string>;
  event(over?: Partial<WorkforceEvent>): WorkforceEvent;
  close(): Promise<void>;
}

export type Api = (method: string, url: string, payload?: unknown) => Promise<{ status: number; body: any; raw: Buffer; headers: Record<string, unknown> }>;

export async function createWorld(env: Record<string, string> = {}): Promise<World> {
  const date = new Date().toISOString().slice(0, 10);
  // Late in the day so that the whole working day is in the past; the database clock stays on the same date.
  const clock = { now: new Date(`${date}T23:30:00Z`) };
  const mails: Mail[] = [];
  const s = await startTestServer(env, { now: () => clock.now, mailer: { send: async (m) => void mails.push(m) } });
  await s.built.app.listen({ host: '127.0.0.1', port: 0 });
  const api = (cookie: string): Api => async (method, url, payload) => {
    const res = await s.built.app.inject({ method: method as 'GET', url, headers: { cookie }, ...(payload !== undefined && { payload: payload as object }) });
    let body: any = null;
    try {
      body = res.json();
    } catch {
      /* not JSON */
    }
    return { status: res.statusCode, body, raw: res.rawPayload, headers: res.headers };
  };
  const admin = api(await login(s, ADMIN.username, ADMIN.password));
  const ok = async (method: string, url: string, payload?: unknown) => {
    const r = await admin(method, url, payload);
    if (r.status >= 300) throw new Error(`${method} ${url} -> ${r.status} ${r.raw}`);
    return r.body;
  };

  const orgId = (await ok('POST', '/api/wf/orgs', { name: 'Acme', timezone: 'UTC' })).id;
  const url = (path: string, org = orgId) => `/api/wf/orgs/${org}${path}`;
  const branchId = (await ok('POST', url('/branches'), { name: 'Head Office' })).id;
  const siteId = (await ok('POST', '/api/sites', { name: 'HQ site', mode: 'edge' })).site.id;
  await ok('PUT', url(`/sites/${siteId}`), { branchId });

  // A recorder with three channels, inserted directly: probing needs a real device.
  const db = s.built.ctx.db;
  const deviceId = (await db.query("INSERT INTO devices (site_id, name, device_service_url, host, adapter_id, protocol, kind) VALUES ($1,'NVR','http://192.168.0.200/','192.168.0.200','dahua-http','dahua','nvr') RETURNING id", [siteId])).rows[0].id;
  await db.query('INSERT INTO device_credentials (device_id, username_enc, password_enc) VALUES ($1,$2,$3)', [deviceId, s.built.ctx.cipher.encrypt('u'), s.built.ctx.cipher.encrypt('CAMERA-SECRET')]);
  const camera = async (channel: number, name: string) =>
    (await db.query("INSERT INTO cameras (device_id, channel, video_source_token, name, main_profile_token) VALUES ($1,$2::int,$3,$4,'main') RETURNING id", [deviceId, channel, String(channel), name])).rows[0].id as string;
  const cameras = { entry: await camera(1, 'Main door in'), exit: await camera(2, 'Main door out'), spare: await camera(3, 'Spare') };
  const line = { a: [0, 0.6], b: [1, 0.6], inDirection: 'a_to_b' };
  await ok('PUT', url(`/cameras/${cameras.entry}`), { mode: 'entry', line });
  await ok('PUT', url(`/cameras/${cameras.exit}`), { mode: 'exit', line });

  const shiftId = (await ok('POST', url('/shifts'), { name: 'General', startTime: '09:00', endTime: '18:00', graceInMin: 10, breakMin: 0, expectedMin: 480, halfDayMin: 240, workingDays: [0, 1, 2, 3, 4, 5, 6] })).id;
  const token = (await ok('POST', `/api/sites/${siteId}/edge-agent`, { name: 'a' })).token;
  const edge = new FakeEdge();
  await edge.connect(`ws://127.0.0.1:${(s.built.app.server.address() as { port: number }).port}/api/edge/connect`, token);
  await waitFor(() => edge.configs.length > 0);

  let track = 0;
  return {
    s,
    date,
    clock,
    mails,
    at: (hm, d = date) => `${d}T${hm}:00.000Z`,
    admin,
    edge,
    orgId,
    branchId,
    siteId,
    cameras,
    shiftId,
    url,
    async user(username, role = null, branchIds = null) {
      await ok('POST', '/api/users', { username, password: 'password-12345', role: 'viewer' });
      if (role) await ok('PUT', url('/members'), { username, role, branchIds });
      return api(await login(s, username, 'password-12345'));
    },
    async employee(code, over = {}) {
      return (await ok('POST', url('/employees'), { employeeCode: code, fullName: `Person ${code}`, branchId, shiftId, joinedOn: '2026-01-01', ...over })).id;
    },
    event(over = {}) {
      return { eventId: randomUUID(), cameraId: cameras.entry, at: `${date}T09:00:00.000Z`, direction: 'in', trackId: ++track, identity: 'unknown', personScore: 0.9, ...over };
    },
    async close() {
      edge.close();
      await s.close();
    },
  };
}

/** A deterministic unit vector (base64 float32) for a seed string: what the fake model returns. */
export function unitVector(seed: string, dims: number): string {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  const v = new Float32Array(dims);
  for (let i = 0; i < dims; i++) {
    h = Math.imul(h ^ (h >>> 15), 2246822507) + i;
    v[i] = ((h >>> 0) / 4294967296) - 0.5;
  }
  const n = Math.hypot(...v);
  return Buffer.from(v.map((x) => x / n).buffer).toString('base64');
}

/** A real (tiny) JPEG, as the edge sends: base64 starting with /9j/. */
export const picture = (shade: number) => {
  const data = Buffer.alloc(16 * 16 * 4, shade);
  return Buffer.from(jpegJs.encode({ data, width: 16, height: 16 }, 80).data).toString('base64');
};

const rand = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296 - 0.5;
  };
};
/** A deterministic 128-d unit fingerprint; `noise` nudges it slightly (same person, another frame). */
export const fp = (seed: number, noise = 0) => {
  const base = rand(seed * 7919 + 1);
  const jitter = rand(seed * 104729 + noise * 31 + 7);
  const v = new Float32Array(128);
  for (let i = 0; i < 128; i++) v[i] = base() + (noise ? jitter() * 0.1 : 0);
  const n = Math.hypot(...v);
  const out = v.map((x) => x / n);
  return Buffer.from(out.buffer).toString('base64');
};

