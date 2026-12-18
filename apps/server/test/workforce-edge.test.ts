import { DeviceRuntime, NetworkPolicy, RtspReplayProxy, type WorkforceCameraConfig } from '@unoview/device-sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EdgeAgent } from '../../edge-agent/src/agent.js';
import { InferenceScheduler } from '../../edge-agent/src/analytics/scheduler.js';
import type { Frame, FrameSource } from '../../edge-agent/src/analytics/types.js';
import type { FaceEngine } from '../../edge-agent/src/workforce/face.js';
import { createEdgeWorkforce } from '../../edge-agent/src/workforce/index.js';
import { BrightBoxDetector, synthFrame } from '../../edge-agent/test/helpers.js';
import { createWorld, jpeg, waitFor, type World } from './workforce-helpers.js';

// Real EdgeAgent + workforce pipeline over the real socket into central. Only the camera, the person detector and
// the face models are stand-ins.

class Camera implements FrameSource {
  static live = new Map<string, Camera>();
  push!: (f: Frame) => void;
  constructor(readonly config: WorkforceCameraConfig) {
    Camera.live.set(config.cameraId, this);
  }
  start(h: { onFrame(f: Frame): void }): void {
    this.push = h.onFrame;
  }
  stop(): void {}
}

/** SFace-sized (128) unit fingerprints: the enrolled employee is axis 0, a stranger axis 3. */
const axis = (i: number) => Float32Array.from({ length: 128 }, (_, j) => (j === i ? 1 : 0));
const embedding = axis(0);
/** When set, whoever walks in is nobody enrolled. */
let stranger = false;
const faces: FaceEngine = {
  detect: async (_f, r) => [{ box: { x1: r.x1 + 10, y1: r.y1 + 5, x2: r.x1 + 60, y2: r.y1 + 55 }, score: 0.95, landmarks: [[0, 0], [0, 0], [0, 0], [0, 0], [0, 0]] }],
  quality: () => ({ ok: true, facePx: 80, sharpness: 100, brightness: 120 }),
  embed: async () => (stranger ? axis(3) : embedding),
};

let w: World;
let agent: EdgeAgent;
let workforce: ReturnType<typeof createEdgeWorkforce>;
let runtime: DeviceRuntime;
let proxy: RtspReplayProxy;
let employeeId: string;

beforeAll(async () => {
  w = await createWorld();
  await w.admin('PATCH', w.url(''), { settings: { faceRecognition: true } });
  employeeId = await w.employee('W1', { fullName: 'Walking Wen' });
  w.edge.faces.set(jpeg('wen'), [...axis(0)]);
  await w.admin('POST', w.url(`/employees/${employeeId}/consent`), { version: '2026-01', reference: 'Form 9' });
  await w.admin('POST', w.url(`/employees/${employeeId}/enrollment`), { images: [jpeg('wen')] });

  // Replace the scripted edge with the real agent.
  const token = (await w.admin('POST', `/api/sites/${w.siteId}/edge-agent`, { name: 'real' })).body.token;
  const policy = NetworkPolicy.default({ allowedCidrs: ['127.0.0.0/8'], deniedCidrs: [] });
  proxy = new RtspReplayProxy({ listenHost: '127.0.0.1', listenPort: 0, advertiseHost: '127.0.0.1', policy });
  await proxy.start();
  runtime = new DeviceRuntime({ policy, proxy });
  workforce = createEdgeWorkforce({
    scheduler: new InferenceScheduler(async () => new BrightBoxDetector('person')),
    openSource: (c) => new Camera(c),
    loadFaces: async () => faces,
    send: (m) => agent.send(m),
    log: () => undefined,
    settleMs: 100,
    pumpMs: 50,
  });
  agent = new EdgeAgent({
    centralUrl: `ws://127.0.0.1:${(w.s.built.app.server.address() as { port: number }).port}/api/edge/connect`,
    token,
    mediaHost: '127.0.0.1',
    gateway: runtime,
    workforce: workforce.handler,
    onWorkforceAck: workforce.onAck,
    onDisconnect: workforce.onDisconnect,
  });
  agent.start();
  await waitFor(() => Camera.live.size === 2);
}, 60_000);

afterAll(async () => {
  agent?.stop();
  await workforce?.close();
  await runtime?.close();
  await proxy?.stop();
  await w?.close();
});

async function walk(cameraId: string, startAt: number) {
  for (let i = 0; i <= 8; i++) {
    // Feet move from above the line (60 %) to below it.
    Camera.live.get(cameraId)!.push(synthFrame(startAt + i * 250, { x: 250, y: 30 + i * 20, w: 80, h: 150 }));
    await new Promise((r) => setTimeout(r, 20));
  }
}

const stored = async () => (await w.s.built.ctx.db.query('SELECT direction, identity, employee_id FROM wf_events ORDER BY occurred_at')).rows;

describe('edge to central', () => {
  it('an enrolled employee walking through the entry camera appears in attendance', async () => {
    await walk(w.cameras.entry, Date.parse(w.at('09:00')));
    await waitFor(async () => (await stored()).length === 1);
    expect(await stored()).toEqual([{ direction: 'in', identity: 'matched', employee_id: employeeId }]);
    await waitFor(() => workforce.queued() === 0);
    const row = (await w.admin('GET', w.url('/attendance?q=Wen'))).body.rows[0];
    expect(row).toMatchObject({ fullName: 'Walking Wen', verification: expect.any(String) });
    expect(row.firstIn.slice(0, 15)).toBe(w.at('09:00').slice(0, 15));
  });

  it('holds events while central is unreachable and delivers each exactly once', async () => {
    agent.stop();
    await waitFor(() => !w.s.built.ctx.edge.isOnline(w.siteId));
    // The cameras are still running although central is gone.
    await walk(w.cameras.exit, Date.parse(w.at('18:00')));
    // The exit camera looks the other way: moving down is "in" there too, so an exit-only camera ignores it...
    await new Promise((r) => setTimeout(r, 300));
    expect(workforce.queued()).toBe(0);
    for (let i = 0; i <= 8; i++) {
      Camera.live.get(w.cameras.exit)!.push(synthFrame(Date.parse(w.at('18:05')) + i * 250, { x: 250, y: 190 - i * 20, w: 80, h: 150 }));
      await new Promise((r) => setTimeout(r, 20));
    }
    // ...and records the movement in the other direction.
    await waitFor(() => workforce.queued() === 1);
    expect(await stored()).toHaveLength(1);
    agent.start();
    await waitFor(async () => (await stored()).length === 2, 10_000);
    await waitFor(() => workforce.queued() === 0);
    expect((await stored()).map((e) => e.direction)).toEqual(['in', 'out']);
    const history = (await w.admin('GET', w.url(`/employees/${employeeId}/attendance`))).body.days.find((d: any) => d.date === w.date);
    expect(history).toMatchObject({ status: 'present', verification: 'verified' });
    expect(history.workSec).toBeGreaterThan(8.9 * 3600);
  });

  it('with capture on, a stranger walking in arrives with face pictures and fingerprints, put into a group', async () => {
    // The synthetic stranger looks exactly like the employee who walked in earlier (same colours), so clothing
    // linking would rightly attribute this entry to them; switch it off to test the stranger path itself.
    await w.admin('PATCH', w.url(''), { settings: { captureUnknownFaces: true, unknownFaceShots: 5, appearanceLinking: false } });
    await new Promise((r) => setTimeout(r, 800)); // config reaches the real agent
    stranger = true;
    await walk(w.cameras.entry, Date.parse(w.at('10:00')));
    await waitFor(async () => (await stored()).some((e) => e.identity === 'unknown'));
    const unknownId = (await w.s.built.ctx.db.query("SELECT id FROM wf_events WHERE identity = 'unknown'")).rows[0].id;
    await waitFor(async () => (await w.s.built.ctx.db.query('SELECT 1 FROM wf_face_samples WHERE event_id = $1', [unknownId])).rows.length > 0);
    const res = await w.admin('GET', w.url(`/events/${unknownId}/faces/0`));
    expect(res.status).toBe(200);
    expect(res.raw.subarray(0, 2).toString('hex')).toBe('ffd8');
    // Pictures belong only to the unidentified sighting (the employee walked before capture was on), and are grouped.
    const samples = (await w.s.built.ctx.db.query('SELECT event_id, cluster_id, vector_enc FROM wf_face_samples')).rows;
    expect([...new Set(samples.map((r) => r.event_id))]).toEqual([unknownId]);
    expect(samples.every((r) => r.cluster_id && r.vector_enc)).toBe(true);
    stranger = false;
  });
});
