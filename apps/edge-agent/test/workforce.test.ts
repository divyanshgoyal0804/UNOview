import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import jpeg from 'jpeg-js';
import type { WorkforceCameraConfig, WorkforceConfig, WorkforceEvent, WorkforceFaceShots } from '@unoview/device-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { InferenceScheduler } from '../src/analytics/scheduler.js';
import type { Detection, Detector, Frame, FrameSource } from '../src/analytics/types.js';
import { parseWorkforceConfig } from '../src/workforce/config.js';
import { alignFace, assessQuality, decodeYunet, FACE_TEMPLATE_POINTS, type DetectedFace, type FaceEngine } from '../src/workforce/face.js';
import { createEdgeWorkforce } from '../src/workforce/index.js';
import { IdentityVoter, TemplateIndex } from '../src/workforce/matcher.js';
import { loadFaceEngine, FACE_MODEL_FILES } from '../src/workforce/models.js';
import { Outbox } from '../src/workforce/outbox.js';
import { WorkforceManager } from '../src/workforce/pipeline.js';
import { synthFrame, until, W, H } from './helpers.js';

const matching = { acceptThreshold: 0.45, reviewThreshold: 0.36, margin: 0.05, minVotes: 2, minFacePx: 40, minSharpness: 20 };
const vec = (v: number[]) => {
  const f = Float32Array.from(v);
  const n = Math.hypot(...f);
  return f.map((x) => x / n);
};
const b64 = (v: Float32Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64');
const ASHA = '11111111-1111-4111-8111-111111111111';
const RAVI = '22222222-2222-4222-8222-222222222222';
const templates = [
  { employeeId: ASHA, vector: b64(vec([1, 0, 0])) },
  { employeeId: RAVI, vector: b64(vec([0, 1, 0])) },
];

describe('face detection decoding', () => {
  it('decodes a YuNet cell into a box and five landmarks, then suppresses duplicates', () => {
    const out: Record<string, Float32Array> = {};
    for (const s of [8, 16, 32]) {
      const n = (640 / s) ** 2;
      out[`cls_${s}`] = new Float32Array(n);
      out[`obj_${s}`] = new Float32Array(n);
      out[`bbox_${s}`] = new Float32Array(n * 4);
      out[`kps_${s}`] = new Float32Array(n * 10);
    }
    const put = (row: number, col: number) => {
      const i = row * 40 + col; // stride 16
      out.cls_16![i] = 0.99;
      out.obj_16![i] = 0.99;
      out.bbox_16!.set([0, 0, Math.log(4), Math.log(5)], i * 4);
      out.kps_16!.set([-1, -1, 1, -1, 0, 0, -1, 1, 1, 1], i * 10);
    };
    put(10, 20);
    put(10, 21);
    const faces = decodeYunet(out, 0.7, 0.3);
    expect(faces).toHaveLength(1);
    expect(faces[0]!.box).toMatchObject({ x1: expect.closeTo(288, 0), y1: expect.closeTo(120, 0), x2: expect.closeTo(352, 0), y2: expect.closeTo(200, 0) });
    expect(faces[0]!.landmarks[0]).toEqual([304, 144]);
  });
});

const gradientFrame = (w = 200, h = 200, pattern: (x: number, y: number) => number = (x, y) => ((x >> 2) + (y >> 2)) % 2 === 0 ? 180 : 60): Frame => {
  const data = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.fill(pattern(x, y), (y * w + x) * 3, (y * w + x) * 3 + 3);
  return { width: w, height: h, data, at: 0 };
};
const face = (over: Partial<DetectedFace> = {}): DetectedFace => ({
  box: { x1: 40, y1: 30, x2: 152, y2: 142 },
  score: 0.95,
  landmarks: FACE_TEMPLATE_POINTS.map(([x, y]) => [x + 40, y + 30] as [number, number]),
  ...over,
});

describe('alignment and quality', () => {
  it('maps the landmarks onto the canonical positions', () => {
    const frame = gradientFrame(200, 200, () => 0);
    const f = face();
    const [lx, ly] = f.landmarks[2]!;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) frame.data.fill(255, ((Math.round(ly) + dy) * 200 + Math.round(lx) + dx) * 3, ((Math.round(ly) + dy) * 200 + Math.round(lx) + dx) * 3 + 3);
    const aligned = alignFace(frame, f.landmarks);
    expect(aligned.length).toBe(112 * 112 * 3);
    const [tx, ty] = FACE_TEMPLATE_POINTS[2]!;
    expect(aligned[(Math.round(ty) * 112 + Math.round(tx)) * 3]).toBeGreaterThan(150);
  });

  const check = (frame: Frame, f: DetectedFace) => assessQuality(frame, f, alignFace(frame, f.landmarks), { minFacePx: 60, minSharpness: 40 });

  it('accepts a sharp, well lit, frontal face', () => {
    expect(check(gradientFrame(), face())).toMatchObject({ ok: true });
  });
  it('accepts a small far face the detector is only 0.75 sure about', () => {
    expect(check(gradientFrame(), face({ score: 0.75 }))).toMatchObject({ ok: true });
  });
  it.each([
    ['too small', gradientFrame(), face({ box: { x1: 40, y1: 30, x2: 80, y2: 70 } })],
    ['cut off', gradientFrame(), face({ box: { x1: 0, y1: 30, x2: 112, y2: 142 } })],
    ['blurred', gradientFrame(200, 200, () => 120), face()],
    ['dark', gradientFrame(200, 200, (x, y) => ((x >> 2) + (y >> 2)) % 2 === 0 ? 30 : 0), face()],
    ['over-exposed', gradientFrame(200, 200, (x, y) => ((x >> 2) + (y >> 2)) % 2 === 0 ? 255 : 220), face()],
    ['turned', gradientFrame(), face({ landmarks: [[78, 82], [114, 82], [112, 102], [82, 122], [111, 122]] })],
    ['unclear', gradientFrame(), face({ score: 0.65 })],
  ])('rejects a face that is %s', (reason, frame, f) => {
    expect(check(frame, f)).toMatchObject({ ok: false, reason: expect.stringContaining(reason) });
  });
});

describe('matching', () => {
  const index = new TemplateIndex(templates);
  const vote = (vectors: number[][]) => {
    const v = new IdentityVoter(index, matching);
    for (const x of vectors) v.add(vec(x));
    return v.result();
  };

  it('accepts only consistent, confident, unambiguous matches', () => {
    expect(vote([[1, 0, 0], [0.95, 0.05, 0.1]])).toMatchObject({ identity: 'matched', employeeId: ASHA });
    expect(vote([[1, 0, 0]])).toMatchObject({ identity: 'uncertain', employeeId: ASHA }); // one frame is not enough
  });
  it('reports a middling score as uncertain and never invents an identity', () => {
    expect(vote([[0.4, 0, 0.917], [0.4, 0, 0.917]])).toMatchObject({ identity: 'uncertain', employeeId: ASHA });
    const stranger = vote([[0.1, 0.1, 0.99], [0.1, 0.1, 0.99]]);
    expect(stranger.identity).toBe('unknown');
    expect(stranger.employeeId).toBeUndefined();
  });
  it('does not accept a face between two employees', () => {
    expect(vote([[0.7, 0.69, 0], [0.7, 0.69, 0]]).identity).toBe('uncertain');
    expect(vote([[1, 0, 0], [1, 0, 0], [0, 1, 0], [0, 1, 0]]).identity).toBe('uncertain');
  });
  it('says no_face when nothing usable was seen', () => {
    expect(vote([])).toEqual({ identity: 'no_face' });
  });
  it('TemplateIndex: the runner-up is a different employee, not another sample of the best one', () => {
    const idx = new TemplateIndex([
      { employeeId: ASHA, vector: b64(vec([1, 0, 0])) },
      { employeeId: ASHA, vector: b64(vec([0.99, 0.05, 0])) },
      { employeeId: RAVI, vector: b64(vec([0, 0, 1])) },
    ]);
    const hit = idx.search(vec([1, 0, 0]))!;
    expect(hit.employeeId).toBe(ASHA);
    expect(hit.score).toBeCloseTo(1, 5);
    expect(hit.second).toBeCloseTo(0, 5);
  });
  it('IdentityVoter matches with several samples per employee', () => {
    const idx = new TemplateIndex([
      { employeeId: ASHA, vector: b64(vec([1, 0, 0])) },
      { employeeId: ASHA, vector: b64(vec([0.98, 0.1, 0])) },
      { employeeId: ASHA, vector: b64(vec([0.97, 0, 0.1])) },
      { employeeId: RAVI, vector: b64(vec([0, 1, 0])) },
    ]);
    const v = new IdentityVoter(idx, matching);
    v.add(vec([1, 0.02, 0]));
    v.add(vec([1, 0, 0.02]));
    expect(v.result()).toMatchObject({ identity: 'matched', employeeId: ASHA });
  });
});

describe('outbox', () => {
  let dir: string;
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }));
  const event = (n: number) => ({ eventId: `e${n}` }) as WorkforceEvent;

  it('keeps events across restarts until acknowledged and sends them again', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'wf-'));
    const file = path.join(dir, 'outbox.jsonl');
    const a = new Outbox({ file });
    a.add(event(1));
    a.add(event(2));
    expect(a.take(10, 1000).map((e) => e.eventId)).toEqual(['e1', 'e2']);
    expect(a.take(10, 2000)).toEqual([]); // waiting for the ack
    expect(a.take(10, 60_000)).toHaveLength(2); // lost: send again
    a.ack(['e1']);
    a.flush();
    const b = new Outbox({ file });
    expect(b.size).toBe(1);
    expect(b.take(10, 0).map((e) => e.eventId)).toEqual(['e2']);
  });

  it('is bounded, counts what it drops, and survives a corrupt file', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'wf-'));
    const file = path.join(dir, 'outbox.jsonl');
    writeFileSync(file, '{"eventId":"ok"}\n{broken\n');
    const box = new Outbox({ file, max: 3 });
    expect(box.size).toBe(1);
    for (let i = 0; i < 5; i++) box.add(event(i));
    box.add(event(4)); // same id again
    expect(box.size).toBe(3);
    expect(box.dropped).toBe(3);
    box.flush();
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(3);
  });
});

// ---------------- pipeline ----------------

type Obj = { x: number; y: number; w: number; h: number };
/** Every bright blob (separated horizontally) is a person. */
class Blobs implements Detector {
  async detect(frame: Frame): Promise<Detection[]> {
    const cols: boolean[] = [];
    for (let x = 0; x < frame.width; x++) for (let y = 0; y < frame.height; y += 2) if (frame.data[(y * frame.width + x) * 3]! > 150) cols[x] = true;
    const out: Detection[] = [];
    for (let x = 0; x < frame.width; x++) {
      if (!cols[x]) continue;
      let end = x;
      while (cols[end + 1]) end++;
      let y1 = frame.height;
      let y2 = 0;
      for (let y = 0; y < frame.height; y++) {
        if (frame.data[(y * frame.width + x) * 3]! > 150) {
          y1 = Math.min(y1, y);
          y2 = Math.max(y2, y + 1);
        }
      }
      out.push({ x1: x, y1, x2: end + 1, y2, score: 0.9, classId: 0, label: 'person', objectType: 'Human' });
      x = end;
    }
    return out;
  }
}

/** The blob's red value says who it is: 255 Asha, 230 Ravi, 200 a stranger. */
class FakeFaces implements FaceEngine {
  embeds = 0;
  async detect(frame: Frame, region: { x1: number; y1: number; x2: number; y2: number }): Promise<DetectedFace[]> {
    const cx = Math.round((region.x1 + region.x2) / 2);
    return [{ box: { x1: cx - 25, y1: region.y1 + 5, x2: cx + 25, y2: region.y1 + 55 }, score: 0.95, landmarks: [[cx - 10, region.y1 + 20], [cx + 10, region.y1 + 20], [cx, region.y1 + 30], [cx - 8, region.y1 + 40], [cx + 8, region.y1 + 40]] }];
  }
  quality() {
    return { ok: true as const, facePx: 50, sharpness: 100, brightness: 120 };
  }
  async embed(frame: Frame, f: DetectedFace): Promise<Float32Array> {
    this.embeds++;
    const [x, y] = f.landmarks[2]!;
    const value = frame.data[(Math.round(y) * frame.width + Math.round(x)) * 3]!;
    return vec(value > 240 ? [1, 0, 0] : value > 215 ? [0, 1, 0] : [0.1, 0.1, 0.99]);
  }
}

class Source implements FrameSource {
  static last = new Map<string, Source>();
  push!: (f: Frame) => void;
  stopped = false;
  constructor(readonly camera: WorkforceCameraConfig) {
    Source.last.set(camera.cameraId, this);
  }
  start(h: { onFrame(f: Frame): void }): void {
    this.push = h.onFrame;
  }
  stop(): void {
    this.stopped = true;
  }
}

const cam = (over: Partial<WorkforceCameraConfig> = {}): WorkforceCameraConfig => ({
  cameraId: 'cam1',
  channel: 1,
  ref: { key: 'dev', adapterId: 'dahua-http', target: { deviceServiceUrl: 'http://127.0.0.1:1/', credentials: { username: 'u', password: 'SECRET-PW' }, timeoutMs: 1000 } },
  profileToken: 'main',
  mode: 'bidirectional',
  // Horizontal line across the middle; moving down the picture is "in".
  line: { a: [0, 0.6], b: [1, 0.6], inDirection: 'a_to_b' },
  fps: 4,
  frameWidth: 640,
  cooldownSec: 30,
  minPersonScore: 0.5,
  ...over,
});

const withFaces: WorkforceConfig['face'] = { ...matching, model: 'sface-2021dec', templates };

function rig(config: WorkforceConfig, opts: { faces?: FaceEngine | null; settleMs?: number } = {}) {
  const events: WorkforceEvent[] = [];
  const shots: WorkforceFaceShots[] = [];
  const faces = opts.faces === undefined ? new FakeFaces() : opts.faces;
  const scheduler = new InferenceScheduler(async () => new Blobs());
  const manager = new WorkforceManager({
    scheduler,
    openSource: (c) => new Source(c),
    loadFaces: async () => {
      if (!faces) throw new Error('face model not found');
      return faces;
    },
    emit: (e) => void events.push(e),
    emitFaces: (s) => void shots.push(s),
    log: () => undefined,
    settleMs: opts.settleMs ?? 100,
  });
  manager.setConfig(config);
  return { events, shots, manager, faces: faces as FakeFaces };
}

/** Walk blobs through the frame, one analysed frame per step. */
async function walk(people: { x: number; value?: number; from: number; to: number }[], cameraId = 'cam1', start = Date.now()) {
  const steps = 8;
  for (let i = 0; i <= steps; i++) {
    const frame = synthFrame(start + i * 250);
    for (const p of people) {
      const bottom = Math.round(p.from + ((p.to - p.from) * i) / steps);
      const o: Obj = { x: p.x, y: bottom - 150, w: 80, h: 150 };
      for (let y = Math.max(0, o.y); y < Math.min(H, o.y + o.h); y++) frame.data.fill(p.value ?? 255, (y * W + o.x) * 3, (y * W + o.x + o.w) * 3);
    }
    Source.last.get(cameraId)!.push(frame);
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('workforce pipeline', () => {
  let manager: WorkforceManager | null = null;
  afterEach(async () => {
    await manager?.close();
    manager = null;
  });
  const start = (config: WorkforceConfig, opts?: { faces?: FaceEngine | null; settleMs?: number }) => {
    const r = rig(config, opts);
    manager = r.manager;
    return r;
  };

  it('identifies a person crossing in, and the same person crossing out', async () => {
    const r = start({ cameras: [cam()], face: withFaces });
    await walk([{ x: 200, from: 170, to: 330 }]);
    await until(() => r.events.length === 1);
    expect(r.events[0]).toMatchObject({ cameraId: 'cam1', direction: 'in', identity: 'matched', employeeId: ASHA });
    expect(r.events[0]!.eventId).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.stringify(r.events[0])).not.toMatch(/vector|snapshot|SECRET/);
    expect(r.faces.embeds).toBeLessThanOrEqual(3); // recognition stops once confident
    await walk([{ x: 200, from: 330, to: 170 }], 'cam1', Date.now() + 60_000);
    await until(() => r.events.length === 2);
    expect(r.events[1]).toMatchObject({ direction: 'out' });
  });

  it('records nothing for someone who is only standing in view', async () => {
    const r = start({ cameras: [cam()], face: withFaces });
    await walk([{ x: 200, from: 200, to: 210 }]);
    await new Promise((res) => setTimeout(res, 250));
    expect(r.events).toEqual([]);
  });

  it('an entry-only camera ignores outward crossings', async () => {
    const r = start({ cameras: [cam({ mode: 'entry' })], face: withFaces });
    await walk([{ x: 200, from: 330, to: 170 }]);
    await new Promise((res) => setTimeout(res, 250));
    expect(r.events).toEqual([]);
  });

  it('handles several people in one frame, naming only the enrolled', async () => {
    const r = start({ cameras: [cam()], face: withFaces });
    await walk([
      { x: 60, value: 255, from: 170, to: 330 },
      { x: 260, value: 230, from: 170, to: 330 },
      { x: 460, value: 200, from: 170, to: 330 },
    ]);
    await until(() => r.events.length === 3);
    expect(r.events.map((e) => e.identity).sort()).toEqual(['matched', 'matched', 'unknown']);
    expect(new Set(r.events.map((e) => e.employeeId))).toEqual(new Set([ASHA, RAVI, undefined]));
  });

  it('captures face pictures of a stranger only, attached to their crossing, when capture is on', async () => {
    const r = start({ cameras: [cam()], face: withFaces, capture: { maxShots: 5 } });
    await walk([
      { x: 60, value: 255, from: 170, to: 330 },
      { x: 460, value: 200, from: 170, to: 330 },
    ]);
    await until(() => r.events.length === 2);
    await until(() => r.shots.length === 1);
    const stranger = r.events.find((e) => e.identity === 'unknown')!;
    expect(r.shots[0]!.eventId).toBe(stranger.eventId);
    expect(r.shots[0]!.cameraId).toBe('cam1');
    expect(r.shots[0]!.images.length).toBeGreaterThanOrEqual(1);
    expect(r.shots[0]!.images.length).toBeLessThanOrEqual(5);
    const img = jpeg.decode(Buffer.from(r.shots[0]!.images[0]!, 'base64'));
    expect([img.width, img.height]).toEqual([160, 160]);
    // The event itself still carries no picture.
    expect(JSON.stringify(r.events)).not.toMatch(/\/9j\//);
  });

  it('matched track sends matchedShots crops with fingerprints and the employee', async () => {
    const r = start({ cameras: [cam()], face: withFaces, capture: { maxShots: 6, matchedShots: 2 } });
    await walk([{ x: 200, value: 255, from: 170, to: 330 }]);
    await until(() => r.shots.length === 1);
    const s = r.shots[0]!;
    expect(s).toMatchObject({ eventId: r.events[0]!.eventId, identity: 'matched', employeeId: ASHA, model: 'sface-2021dec' });
    expect(s.images).toHaveLength(2);
    expect(s.vectors).toHaveLength(2);
    expect(s.quality).toHaveLength(2);
  });

  it('accepts an AuraFace config: swaps the embedder, embeds with that model and stamps the shots with it', async () => {
    class ModelFaces extends FakeFaces {
      model = 'sface-2021dec';
      swaps: string[] = [];
      used: (string | undefined)[] = [];
      async setModel(m: string) {
        this.swaps.push(m);
        this.model = m;
      }
      override async embed(frame: Frame, f: DetectedFace, model?: string) {
        this.used.push(model);
        return super.embed(frame, f);
      }
    }
    const faces = new ModelFaces();
    const r = start({ cameras: [cam()], face: { ...withFaces!, model: 'auraface-v1' }, capture: { maxShots: 6, matchedShots: 2 } }, { faces });
    expect(r.manager.status().faceReason).toBeNull();
    await walk([{ x: 200, value: 255, from: 170, to: 330 }]);
    await until(() => r.shots.length === 1);
    expect(r.events[0]).toMatchObject({ identity: 'uncertain', employeeId: ASHA, model: 'auraface-v1' });
    expect(faces.swaps).toEqual(['auraface-v1']);
    expect(new Set(faces.used)).toEqual(new Set(['auraface-v1']));
    expect(r.shots[0]!.model).toBe('auraface-v1');
  });

  it('keeps counting, and says why, when the requested face model file is missing', async () => {
    const faces = Object.assign(new FakeFaces(), { model: 'sface-2021dec', setModel: async () => { throw new Error('face model auraface-v1 not found (glintr100.onnx is missing); run the setup script'); } });
    const r = start({ cameras: [cam()], face: { ...withFaces!, model: 'auraface-v1' } }, { faces });
    await walk([{ x: 200, from: 170, to: 330 }]);
    await until(() => r.events.length === 1);
    expect(r.events[0]!.identity).toBe('not_evaluated');
    expect(r.manager.status().faceReason).toMatch(/face model auraface-v1 not found .*run the setup script/);
    expect(faces.embeds).toBe(0);
  });

  it('refuses a config for a model this agent does not know', () => {
    const r = start({ cameras: [cam()], face: { ...withFaces!, model: 'mystery-9' } });
    expect(r.manager.status().faceReason).toMatch(/central expects face model mystery-9/);
  });

  it('matchedShots absent or 0 sends nothing for matched people', async () => {
    const r = start({ cameras: [cam()], face: withFaces, capture: { maxShots: 6, matchedShots: 0 } });
    await walk([{ x: 200, value: 255, from: 170, to: 330 }]);
    await until(() => r.events.length === 1);
    await new Promise((res) => setTimeout(res, 150));
    expect(r.shots).toEqual([]);
  });

  it('unknown track sends a unit fingerprint with every picture', async () => {
    const r = start({ cameras: [cam()], face: withFaces, capture: { maxShots: 5 } });
    await walk([{ x: 200, value: 200, from: 170, to: 330 }]);
    await until(() => r.shots.length === 1);
    const s = r.shots[0]!;
    expect(s.identity).toBe('unknown');
    expect(s.employeeId).toBeUndefined();
    expect(s.vectors).toHaveLength(s.images.length);
    for (const v of s.vectors!) {
      const buf = Buffer.from(v, 'base64');
      const f = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
      expect(Math.hypot(...f)).toBeCloseTo(1, 4);
    }    // Five landmarks per picture, in the picture's own pixels, so central can re-align it for another model.
    expect(s.landmarks).toHaveLength(s.images.length);
    for (const pts of s.landmarks!) {
      expect(pts).toHaveLength(5);
      for (const [x, y] of pts) {
        expect(x).toBeGreaterThanOrEqual(0);
        expect(x).toBeLessThanOrEqual(160);
        expect(y).toBeGreaterThanOrEqual(0);
        expect(y).toBeLessThanOrEqual(160);
      }
    }
  });

  it('collects up to the configured number of pictures while the stranger is in view', async () => {
    // Exercise the shot cap independently of JPEG encode speed on a busy test host.
    const r = start({ cameras: [cam()], face: withFaces, capture: { maxShots: 6 } }, { settleMs: 3000 });
    await walk([{ x: 200, value: 200, from: 130, to: 330 }]);
    await r.manager.close(); // flush the pending crossing after all frames
    await until(() => r.shots.length === 1);
    expect(r.shots[0]!.images.length).toBe(6);
  });

  it('captures strangers even when nobody is enrolled yet', async () => {
    const r = start({ cameras: [cam()], face: { ...withFaces!, templates: [] }, capture: { maxShots: 5 } });
    await walk([{ x: 200, value: 200, from: 170, to: 330 }]);
    await until(() => r.shots.length === 1);
    expect(r.events[0]!.identity).toBe('unknown');
  });

  it('never captures pictures unless capture is configured', async () => {
    const r = start({ cameras: [cam()], face: withFaces });
    await walk([{ x: 200, value: 200, from: 170, to: 330 }]);
    await until(() => r.events.length === 1);
    await new Promise((res) => setTimeout(res, 150));
    expect(r.shots).toEqual([]);
    await r.manager.close();
    // And not without recognition, even if capture is asked for.
    const r2 = start({ cameras: [cam({ cameraId: 'cam2' })], face: null, capture: { maxShots: 5 } });
    await walk([{ x: 200, value: 200, from: 170, to: 330 }], 'cam2');
    await until(() => r2.events.length === 1);
    expect(r2.shots).toEqual([]);
  });

  it('crossing events carry a unit-norm 56-value appearance signature', async () => {
    const r = start({ cameras: [cam()], face: withFaces });
    await walk([{ x: 200, value: 200, from: 170, to: 330 }]);
    await until(() => r.events.length === 1);
    const buf = Buffer.from(r.events[0]!.appearance!, 'base64');
    const f = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
    expect(f).toHaveLength(56);
    expect(Math.hypot(...f)).toBeCloseTo(1, 4);
  });

  it('sends a sighting of a stranger who only stands in view (no crossing)', async () => {
    const r = start({ cameras: [cam()], face: withFaces, capture: { maxShots: 5 } });
    const t0 = Date.now();
    await walk([{ x: 200, value: 200, from: 200, to: 210 }], 'cam1', t0);
    expect(r.shots).toEqual([]); // still in view and not lingering: the pictures wait for a possible crossing
    await walk([], 'cam1', t0 + 2500); // they leave without crossing
    await until(() => r.shots.length === 1);
    expect(r.events).toEqual([]);
    const s = r.shots[0]!;
    expect(s).toMatchObject({ sighting: true, identity: 'unknown', cameraId: 'cam1' });
    expect(s.eventId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(r.events.map((e) => e.eventId)).not.toContain(s.eventId);
    expect(s.images.length).toBeGreaterThanOrEqual(1);
    expect(s.vectors).toHaveLength(s.images.length);
    await new Promise((res) => setTimeout(res, 200));
    expect(r.shots).toHaveLength(1);
  });

  it('a monitoring camera with capture reports a stranger as a sighting', async () => {
    const r = start({ cameras: [cam({ mode: 'monitoring', line: null })], face: withFaces, capture: { maxShots: 5 } });
    const t0 = Date.now();
    await walk([{ x: 200, value: 200, from: 200, to: 210 }], 'cam1', t0);
    await walk([], 'cam1', t0 + 2500);
    await until(() => r.shots.length === 1);
    expect(r.shots[0]).toMatchObject({ sighting: true, identity: 'unknown' });
    expect(r.events).toEqual([]);
  });

  it('a matched person standing in view gets one sighting of matchedShots pictures per 30 minutes', async () => {
    const r = start({ cameras: [cam()], face: withFaces, capture: { maxShots: 6, matchedShots: 2 } });
    const t0 = Date.now();
    await walk([{ x: 200, value: 255, from: 200, to: 210 }], 'cam1', t0);
    await walk([], 'cam1', t0 + 2500);
    await until(() => r.shots.length === 1);
    expect(r.shots[0]).toMatchObject({ sighting: true, identity: 'matched', employeeId: ASHA });
    expect(r.shots[0]!.images).toHaveLength(2);
    await walk([{ x: 400, value: 255, from: 200, to: 210 }], 'cam1', t0 + 10 * 60_000);
    await walk([], 'cam1', t0 + 10 * 60_000 + 2500);
    await new Promise((res) => setTimeout(res, 300));
    expect(r.shots).toHaveLength(1);
  });

  it('someone who stays in view for a while (at a desk) gets a sighting without leaving', async () => {
    const r = start({ cameras: [cam({ mode: 'monitoring', line: null })], face: withFaces, capture: { maxShots: 5 } });
    const t0 = Date.now();
    await walk([{ x: 200, value: 200, from: 200, to: 205 }], 'cam1', t0);
    expect(r.shots).toEqual([]);
    await walk([{ x: 200, value: 200, from: 205, to: 210 }], 'cam1', t0 + 21_000);
    await until(() => r.shots.length === 1);
    expect(r.shots[0]).toMatchObject({ sighting: true });
  });

  /** A person standing still in view: one frame every `stepMs`, `n` frames, colour chosen per frame. */
  async function stand(n: number, t0: number, value: (i: number) => number, stepMs = 1500, x = 200) {
    for (let i = 0; i < n; i++) {
      const frame = synthFrame(t0 + i * stepMs);
      for (let y = 100; y < 250; y++) frame.data.fill(value(i), (y * W + x) * 3, (y * W + x + 80) * 3);
      Source.last.get('cam1')!.push(frame);
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  it('an inside camera reports a matched person standing in view as seen, and a stranger as nothing', async () => {
    const r = start({ cameras: [cam({ mode: 'inner', line: null })], face: withFaces });
    await stand(6, Date.now(), () => 255);
    await until(() => r.events.length === 1);
    expect(r.events[0]).toMatchObject({ cameraId: 'cam1', direction: 'seen', identity: 'matched', employeeId: ASHA });
    await manager!.close();
    const r2 = start({ cameras: [cam({ mode: 'inner', line: null })], face: withFaces });
    await stand(12, Date.now(), () => 200);
    await new Promise((res) => setTimeout(res, 300));
    expect(r2.events).toEqual([]);
  });

  it.each(['inner', 'monitoring'] as const)('a %s camera identifies a long-lived unmatched track once 30 s after its attempts ran out', async (mode) => {
    const r = start({ cameras: [cam({ mode, line: null })], face: withFaces, capture: { maxShots: 1 } });
    const t0 = Date.now();
    await stand(15, t0, () => 200); // stranger-looking: 8 attempts used up
    expect(r.events).toEqual([]);
    const used = r.faces.embeds;
    expect(used).toBe(8);
    await stand(10, t0 + 15 * 1500, () => 255); // facing the camera now, but still inside the 30 s wait
    expect(r.faces.embeds).toBe(used);
    await stand(30, t0 + 25 * 1500, () => 255);
    await until(() => r.events.length === 1);
    expect(r.events[0]).toMatchObject({ direction: 'seen', identity: 'matched', employeeId: ASHA });
    expect(r.shots.filter((s) => s.identity === 'matched' && !s.sighting)).toEqual([]); // no repeat of pictures for the same track
  });

  it('reports how many people are in view', async () => {
    const r = start({ cameras: [cam({ mode: 'inner', line: null })], face: null });
    await stand(4, Date.now(), () => 255);
    expect(r.manager.health()[0]!.peopleInView).toBe(1);
  });

  it('setConfig uses face.samples for matching', async () => {
    const r = start({ cameras: [cam()], face: { ...withFaces!, templates: [], samples: [templates[0]!] } });
    expect(r.manager.status().templates).toBe(1);
    await walk([{ x: 200, from: 170, to: 330 }]);
    await until(() => r.events.length === 1);
    expect(r.events[0]).toMatchObject({ identity: 'matched', employeeId: ASHA });
  });

  it('counts why faces were not usable, per camera, and reports it once a minute', async () => {
    const small: FaceEngine = Object.assign(new FakeFaces(), { quality: () => ({ ok: false as const, reason: 'too small' }) });
    const r = start({ cameras: [cam()], face: withFaces }, { faces: small });
    await walk([{ x: 200, from: 170, to: 330 }]);
    await until(() => r.events.length === 1);
    expect(r.events[0]!.identity).toBe('no_face');
    const stats = r.manager.takeFaceStats();
    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({ cameraId: 'cam1', used: 0 });
    expect(stats[0]!.rejected['too small']).toBeGreaterThan(0);
    expect(r.manager.takeFaceStats()).toEqual([]); // counters reset once taken
  });

  it('a stranger whose face attempts run out before reaching the line still has the pictures on the crossing', async () => {
    // maxShots 1 -> only 8 face attempts, used up long before this slow walker reaches the line.
    const r = start({ cameras: [cam()], face: withFaces, capture: { maxShots: 1 } });
    const t0 = Date.now();
    await walk([{ x: 200, value: 200, from: 60, to: 140 }], 'cam1', t0);
    await walk([{ x: 200, value: 200, from: 150, to: 330 }], 'cam1', t0 + 2250);
    await until(() => r.events.length === 1);
    await until(() => r.shots.length >= 1);
    expect(r.shots[0]!.eventId).toBe(r.events[0]!.eventId);
    expect(r.shots[0]!.sighting).toBeUndefined();
  });

  it('counts people without any face processing when recognition is disabled', async () => {
    const r = start({ cameras: [cam()], face: null });
    await walk([{ x: 200, from: 170, to: 330 }]);
    await until(() => r.events.length === 1);
    expect(r.events[0]).toMatchObject({ identity: 'not_evaluated', direction: 'in' });
    expect(r.faces.embeds).toBe(0);
  });

  it('keeps counting when the face models are missing', async () => {
    const r = start({ cameras: [cam()], face: withFaces }, { faces: null });
    await walk([{ x: 200, from: 170, to: 330 }]);
    await until(() => r.events.length === 1);
    expect(r.events[0]!.identity).toBe('not_evaluated');
    expect(r.manager.status().faceReason).toMatch(/face model/);
  });

  it('suppresses a repeat of the same person within the cooldown', async () => {
    const r = start({ cameras: [cam()], face: withFaces });
    await walk([{ x: 200, from: 170, to: 330 }]);
    await until(() => r.events.length === 1);
    const t = Date.now() + 4000;
    await walk([{ x: 400, from: 170, to: 330 }], 'cam1', t);
    await new Promise((res) => setTimeout(res, 300));
    expect(r.events).toHaveLength(1);
  });

  it('reports health and stops cameras that leave the configuration', async () => {
    const r = start({ cameras: [cam()], face: null });
    await walk([{ x: 200, from: 200, to: 210 }]);
    const source = Source.last.get('cam1')!;
    expect(r.manager.health()[0]).toMatchObject({ cameraId: 'cam1', errors: 0 });
    expect(r.manager.health()[0]!.lastFrameAt).not.toBeNull();
    expect(r.manager.setConfig({ cameras: [], face: null })).toMatchObject({ cameras: 0 });
    expect(source.stopped).toBe(true);
  });
});

describe('workforce config and delivery', () => {
  it('rejects an entry camera without a line and never echoes secrets', () => {
    const bad = { cameras: [cam({ line: null })], face: null };
    expect(() => parseWorkforceConfig(bad)).toThrow(/invalid workforce config/);
    expect(() => parseWorkforceConfig(bad)).not.toThrow(/SECRET/);
    expect(parseWorkforceConfig({ cameras: [cam()], face: withFaces }).cameras).toHaveLength(1);
  });

  it('buffers while disconnected, delivers on reconnect and forgets once acknowledged', async () => {
    const sent: string[][] = [];
    let online = false;
    const wf = createEdgeWorkforce({
      scheduler: new InferenceScheduler(async () => new Blobs()),
      openSource: (c) => new Source(c),
      loadFaces: async () => new FakeFaces(),
      log: () => undefined,
      send: (msg) => {
        if (!online) return false;
        if (msg.type === 'workforce') sent.push(msg.events.map((e) => e.eventId));
        return true;
      },
      settleMs: 50,
      pumpMs: 20,
    });
    try {
      await wf.handler.setConfig({ cameras: [cam()], face: null });
      await walk([{ x: 200, from: 170, to: 330 }]);
      await until(() => wf.queued() === 1);
      expect(sent).toEqual([]);
      online = true;
      await until(() => sent.length === 1);
      await new Promise((r) => setTimeout(r, 100));
      expect(sent).toHaveLength(1); // not resent while the ack is pending
      wf.onAck(sent[0]!);
      expect(wf.queued()).toBe(0);
    } finally {
      await wf.close();
    }
  });
});

// ---------------- real models (skipped unless downloaded) ----------------

const modelDir = path.resolve('models');
const haveModels = FACE_MODEL_FILES.every((m) => existsSync(path.join(modelDir, m.file)));

describe.skipIf(!haveModels)('real face models', () => {
  it('loads the pinned files, finds no face in a blank picture and produces unit embeddings', async () => {
    const engine = await loadFaceEngine(modelDir);
    const blank = gradientFrame(640, 480, () => 90);
    expect(await engine.detect(blank, { x1: 0, y1: 0, x2: 640, y2: 480 })).toEqual([]);
    const v = await engine.embed(gradientFrame(), face());
    expect(v).toHaveLength(128);
    expect(Math.hypot(...v)).toBeCloseTo(1, 4);
    await engine.close?.();
  }, 30_000);

  it('refuses a model file whose checksum is wrong', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'wf-'));
    for (const m of FACE_MODEL_FILES) writeFileSync(path.join(dir, m.file), 'tampered');
    await expect(loadFaceEngine(dir)).rejects.toThrow(/checksum/);
    rmSync(dir, { recursive: true, force: true });
  });

  it('extracts nothing from a photo without a face', async () => {
    const wf = createEdgeWorkforce({ scheduler: new InferenceScheduler(async () => new Blobs()), openSource: (c) => new Source(c), loadFaces: () => loadFaceEngine(modelDir), send: () => false, log: () => undefined });
    const picture = jpeg.encode({ data: Buffer.alloc(320 * 240 * 4, 128), width: 320, height: 240 }, 80).data.toString('base64');
    expect(await wf.handler.extractFace(picture)).toEqual({ ok: false, reason: 'no face found' });
    expect(await wf.handler.extractFace('not a jpeg')).toMatchObject({ ok: false });
    await wf.close();
  }, 30_000);
});
