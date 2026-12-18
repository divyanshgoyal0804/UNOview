import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import jpeg from 'jpeg-js';
import { afterEach, describe, expect, it } from 'vitest';
import { InferenceScheduler } from '../src/analytics/scheduler.js';
import type { Frame } from '../src/analytics/types.js';
import { ALIGNED, embeddingTensor, FACE_TEMPLATE_POINTS, OnnxFaceEngine, type DetectedFace, type FaceEngine, type OrtModule } from '../src/workforce/face.js';
import { createEdgeWorkforce } from '../src/workforce/index.js';
import { DEFAULT_EMBEDDING_MODEL, EMBEDDING_MODELS, embeddingModelProblem, EMBEDDING_MODEL, FACE_MODEL_FILES, isEmbeddingModel, loadFaceEngine } from '../src/workforce/models.js';

describe('embedding preprocessing', () => {
  const plane = ALIGNED * ALIGNED;
  const pixels = (v: number) => new Uint8Array(plane * 3).fill(v);

  it('feeds SFace raw 0..255 in RGB planar order', () => {
    const aligned = new Uint8Array(plane * 3);
    aligned[0] = 10; aligned[1] = 20; aligned[2] = 30; // first pixel R,G,B
    const t = embeddingTensor(aligned, 'raw255');
    expect([t[0], t[plane], t[2 * plane]]).toEqual([10, 20, 30]);
  });

  it('normalises AuraFace as (x - 127.5) / 127.5: 255 -> 1, 0 -> -1, mid grey -> about 0', () => {
    expect(embeddingTensor(pixels(255), 'norm127')[5]).toBeCloseTo(1, 6);
    expect(embeddingTensor(pixels(0), 'norm127')[5]).toBeCloseTo(-1, 6);
    expect(Math.abs(embeddingTensor(pixels(128), 'norm127')[plane + 7]!)).toBeLessThan(0.005);
    expect(embeddingTensor(pixels(128), 'norm127')).toHaveLength(3 * plane);
  });
});

describe('embedding model registry', () => {
  it('knows both models with their dimensions and preprocessing', () => {
    expect(EMBEDDING_MODEL).toBe('sface-2021dec');
    expect(DEFAULT_EMBEDDING_MODEL).toBe('sface-2021dec');
    expect(EMBEDDING_MODELS['sface-2021dec']).toMatchObject({ file: 'face_recognition_sface_2021dec.onnx', dims: 128, preprocess: 'raw255' });
    expect(EMBEDDING_MODELS['auraface-v1']).toMatchObject({ file: 'glintr100.onnx', dims: 512, preprocess: 'norm127', sha256: 'a7933ea5330113b01c9b60351d8f4c33003f145d8470ac5f0e52ee2effe25c60' });
    expect(isEmbeddingModel('auraface-v1')).toBe(true);
    expect(isEmbeddingModel('arcface-x')).toBe(false);
  });

  it('says which file is missing and how to fix it', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'wf-'));
    expect(embeddingModelProblem(dir, 'auraface-v1')).toMatch(/face model auraface-v1 not found .*run the setup script/);
    expect(embeddingModelProblem(dir, 'nope')).toMatch(/unknown face model nope/);
    writeFileSync(path.join(dir, 'glintr100.onnx'), 'x');
    expect(embeddingModelProblem(dir, 'auraface-v1')).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });
});

// ---------------- the engine swaps embedders ----------------

function fakeOrt() {
  const log: string[] = [];
  const inputs: { model: string; data: Float32Array }[] = [];
  const session = (name: string, dims: number) => ({
    inputNames: ['data'],
    outputNames: ['out'],
    async run(feeds: Record<string, unknown>) {
      inputs.push({ model: name, data: (feeds['data'] as { data: Float32Array }).data });
      return { out: { data: Float32Array.from({ length: dims }, (_, i) => i + 1) } };
    },
    async release() {
      log.push(`release ${name}`);
    },
  });
  const ort = { InferenceSession: { create: async () => session('detector', 0) }, Tensor: class { constructor(readonly type: string, readonly data: Float32Array, readonly dims: number[]) {} } } as unknown as OrtModule;
  const loader = async (model: string) => {
    log.push(`load ${model}`);
    const spec = EMBEDDING_MODELS[model as keyof typeof EMBEDDING_MODELS];
    return { session: session(model, spec.dims), dims: spec.dims, preprocess: spec.preprocess };
  };
  return { ort, log, inputs, loader, detector: session('detector', 0) };
}
const frame = (): Frame => ({ width: 200, height: 200, data: new Uint8Array(200 * 200 * 3).fill(255), at: 0 });
const aFace = (): DetectedFace => ({ box: { x1: 50, y1: 40, x2: 150, y2: 160 }, score: 0.95, landmarks: [[78, 82], [114, 82], [96, 102], [82, 122], [111, 122]] });

describe('OnnxFaceEngine embedder selection', () => {
  it('loads an embedder lazily, swaps it on setModel and releases the old one', async () => {
    const f = fakeOrt();
    const engine = new OnnxFaceEngine(f.ort, f.detector, f.loader);
    expect(f.log).toEqual([]);
    await engine.setModel('sface-2021dec');
    expect(engine.model).toBe('sface-2021dec');
    expect(f.log).toEqual(['load sface-2021dec']);
    await engine.setModel('sface-2021dec'); // already current
    expect(f.log).toEqual(['load sface-2021dec']);
    await engine.setModel('auraface-v1');
    expect(engine.model).toBe('auraface-v1');
    expect(f.log).toEqual(['load sface-2021dec', 'load auraface-v1', 'release sface-2021dec']);
    const v = await engine.embed(frame(), aFace());
    expect(v).toHaveLength(512);
    expect(Math.hypot(...v)).toBeCloseTo(1, 5);
    // AuraFace input is normalised: the all-white picture is +1 everywhere.
    expect(f.inputs.at(-1)).toMatchObject({ model: 'auraface-v1' });
    expect(Math.max(...f.inputs.at(-1)!.data)).toBeCloseTo(1, 5);
  });

  it('keeps the current model when the new one cannot be loaded', async () => {
    const f = fakeOrt();
    const engine = new OnnxFaceEngine(f.ort, f.detector, async (m) => {
      if (m === 'auraface-v1') throw new Error('face model auraface-v1 not found in /x (run the setup script)');
      return f.loader(m);
    });
    await engine.setModel('sface-2021dec');
    await expect(engine.setModel('auraface-v1')).rejects.toThrow(/auraface-v1 not found/);
    expect(engine.model).toBe('sface-2021dec');
    expect(f.log).not.toContain('release sface-2021dec');
  });

  it('can embed with a model other than the current one without changing the current model', async () => {
    const f = fakeOrt();
    const engine = new OnnxFaceEngine(f.ort, f.detector, f.loader);
    await engine.setModel('sface-2021dec');
    expect(await engine.embed(frame(), aFace(), 'auraface-v1')).toHaveLength(512);
    expect(engine.model).toBe('sface-2021dec');
    expect(await engine.embed(frame(), aFace())).toHaveLength(128);
    await engine.setModel('auraface-v1'); // the extra one becomes current, SFace goes
    expect(f.log.filter((l) => l === 'load auraface-v1')).toHaveLength(1);
    expect(f.log).toContain('release sface-2021dec');
  });

  it('drains concurrent uses before disposing a session', async () => {
    const f = fakeOrt();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const engine = new OnnxFaceEngine(f.ort, f.detector, async (model) => {
      const entry = await f.loader(model);
      const run = entry.session.run;
      entry.session.run = async (feeds) => {
        await gate;
        expect(f.log).not.toContain(`release ${model}`);
        return run(feeds);
      };
      return entry;
    });
    await engine.setModel('sface-2021dec');
    const first = engine.embed(frame(), aFace());
    const swap = engine.setModel('auraface-v1');
    const last = engine.embed(frame(), aFace());
    await new Promise((r) => setTimeout(r, 10));
    expect(f.log).toEqual(['load sface-2021dec']);
    release();
    await swap;
    expect(await first).toHaveLength(128);
    expect(await last).toHaveLength(512);
    await engine.close();
  });

  it.each([0, Infinity, NaN])('rejects degenerate output (%s)', async (value) => {
    const f = fakeOrt();
    const entry = await f.loader('sface-2021dec');
    entry.session.run = async () => ({ out: { data: new Float32Array(128).fill(value) } });
    await expect(new OnnxFaceEngine(f.ort, f.detector, async () => entry).embed(frame(), aFace())).rejects.toThrow(/invalid/);
  });

  it('refuses an embedding of the wrong size', async () => {
    const f = fakeOrt();
    const engine = new OnnxFaceEngine(f.ort, f.detector, async () => ({ ...(await f.loader('sface-2021dec')), dims: 512, preprocess: 'norm127' as const }));
    await expect(engine.embed(frame(), aFace(), 'auraface-v1')).rejects.toThrow(/512/);
  });
});

// ---------------- faceEmbedCrops over the RPC handler ----------------

class CropFaces implements FaceEngine {
  detects = 0;
  embeds: { landmark0: number; model: string | undefined }[] = [];
  async detect(f: Frame): Promise<DetectedFace[]> {
    this.detects++;
    // A tiny and a big face: the largest wins.
    return f.width < 100
      ? []
      : [
          { box: { x1: 0, y1: 0, x2: 10, y2: 10 }, score: 0.9, landmarks: [[1, 1], [2, 1], [1.5, 2], [1, 3], [2, 3]] },
          { box: { x1: 20, y1: 20, x2: 120, y2: 120 }, score: 0.9, landmarks: [[40, 50], [80, 50], [60, 70], [45, 90], [75, 90]] },
        ];
  }
  quality() {
    return { ok: true as const, facePx: 100, sharpness: 100, brightness: 120 };
  }
  async embed(_f: Frame, face: DetectedFace, model?: string): Promise<Float32Array> {
    this.embeds.push({ landmark0: face.landmarks[0]![0], model });
    const dims = model === 'auraface-v1' ? 512 : 128;
    const v = new Float32Array(dims);
    v[0] = 1;
    return v;
  }
}

const crop = (size: number) => jpeg.encode({ data: Buffer.alloc(size * size * 4, 150), width: size, height: size }, 80).data.toString('base64');

describe('faceEmbedCrops', () => {
  let wf: ReturnType<typeof createEdgeWorkforce> | null = null;
  afterEach(async () => {
    await wf?.close();
    wf = null;
  });
  const make = (engine: FaceEngine) => {
    wf = createEdgeWorkforce({ scheduler: new InferenceScheduler(async () => ({}) as never), openSource: () => ({ start() {}, stop() {} }) as never, loadFaces: async () => engine, send: () => false, log: () => undefined });
    return wf;
  };
  const decode = (b64: string) => new Float32Array(Buffer.from(b64, 'base64').buffer.slice(0, Buffer.from(b64, 'base64').length));

  it('uses the given landmarks, or detects a single plausible face, and returns base64 float32 per crop', async () => {
    const engine = new CropFaces();
    const r = await make(engine).handler.embedCrops(
      [
        { jpegBase64: crop(160), landmarks: [[50, 60], [90, 60], [70, 80], [55, 100], [85, 100]] },
        { jpegBase64: crop(160) },
        { jpegBase64: crop(40) }, // detector finds nothing
      ],
      'auraface-v1',
    );
    expect(r.model).toBe('auraface-v1');
    expect(r.vectors).toHaveLength(3);
    expect(decode(r.vectors[0]!)).toHaveLength(512);
    expect(decode(r.vectors[1]!)).toHaveLength(512);
    expect(r.vectors[2]).toBeNull();
    expect(engine.embeds).toEqual([{ landmark0: 50, model: 'auraface-v1' }, { landmark0: 40, model: 'auraface-v1' }]);
    expect(engine.detects).toBe(1); // wrong-sized crops never reach the detector
  });

  it('redetects impossible landmarks, skips ambiguous images and propagates engine failures', async () => {
    const engine = new CropFaces();
    const h = make(engine).handler;
    const item = { jpegBase64: crop(160), landmarks: Array(5).fill([-5, 160]) };
    const found = await engine.detect(frame());
    engine.detect = async () => [found[1]!, found[1]!];
    expect((await h.embedCrops([item], 'auraface-v1')).vectors).toEqual([null]);
    engine.detect = async () => [found[1]!];
    engine.embed = async () => { throw new Error('failed inference'); };
    await expect(h.embedCrops([item], 'auraface-v1')).rejects.toThrow('failed inference');
    await expect(h.embedCrops([{}], 'auraface-v1')).rejects.toThrow(/invalid/);
  });

  it('returns null for an unreadable crop and refuses unknown models and oversized batches', async () => {
    const h = make(new CropFaces()).handler;
    expect((await h.embedCrops([{ jpegBase64: 'not a jpeg' }], 'sface-2021dec')).vectors).toEqual([null]);
    await expect(h.embedCrops([{ jpegBase64: crop(160) }], 'arcface-x')).rejects.toThrow(/model/);
    await expect(h.embedCrops(Array.from({ length: 33 }, () => ({ jpegBase64: crop(40) })), 'sface-2021dec')).rejects.toThrow(/32/);
    await expect(h.embedCrops('nope', 'sface-2021dec')).rejects.toThrow();
  });
});

describe('faceExtract uses the configured model', () => {
  it('swaps to the model central asked for and names it in the result', async () => {
    const calls: string[] = [];
    const engine: FaceEngine = {
      model: 'sface-2021dec',
      async setModel(m: string) {
        calls.push(`set ${m}`);
        (this as { model: string }).model = m;
      },
      async detect() {
        return [{ box: { x1: 20, y1: 20, x2: 160, y2: 160 }, score: 0.9, landmarks: [[40, 50], [80, 50], [60, 70], [45, 90], [75, 90]] }];
      },
      quality: () => ({ ok: true as const, facePx: 140, sharpness: 100, brightness: 120 }),
      async embed(_f, _face, model) {
        calls.push(`embed ${model}`);
        return Float32Array.from({ length: model === 'auraface-v1' ? 512 : 128 }, (_, i) => (i === 0 ? 1 : 0));
      },
    };
    const wf = createEdgeWorkforce({ scheduler: new InferenceScheduler(async () => ({}) as never), openSource: () => ({ start() {}, stop() {} }) as never, loadFaces: async () => engine, send: () => false, log: () => undefined });
    const photo = crop(200);
    expect(await wf.handler.extractFace(photo)).toMatchObject({ ok: true, model: 'sface-2021dec' });
    await wf.handler.setConfig({ cameras: [], face: { model: 'auraface-v1', acceptThreshold: 0.45, reviewThreshold: 0.36, margin: 0.05, minVotes: 2, minFacePx: 60, minSharpness: 40, templates: [] } });
    expect(await wf.handler.extractFace(photo)).toMatchObject({ ok: true, model: 'auraface-v1' });
    expect(calls).toEqual(['set sface-2021dec', 'embed sface-2021dec', 'set auraface-v1', 'embed auraface-v1']);
    const unsupported = await wf.handler.setConfig({ cameras: [], face: { model: 'unknown-v2', acceptThreshold: 0.45, reviewThreshold: 0.36, margin: 0.05, minVotes: 2, minFacePx: 60, minSharpness: 40, templates: [] } });
    expect(unsupported.faceReason).toContain('update this agent');
    expect(await wf.handler.extractFace(photo)).toMatchObject({ ok: false });
    expect(calls).toHaveLength(4);
    await wf.close();
  });
});

// ---------------- real files (skipped when absent) ----------------

const modelDir = path.resolve('models');
const haveAura = existsSync(path.join(modelDir, EMBEDDING_MODELS['auraface-v1'].file)) && existsSync(path.join(modelDir, FACE_MODEL_FILES[0].file));

describe.skipIf(!haveAura)('real AuraFace model', () => {
  it('matches direct ONNX inference from a separately decoded and packed deterministic JPEG', async () => {
    const ort = await import('onnxruntime-node');
    const rgba = Buffer.from(Array.from({ length: 160 * 160 * 4 }, (_, i) => i % 4 === 3 ? 255 : (i * 71 + (i >> 8)) % 251));
    const jpg = jpeg.encode({ width: 160, height: 160, data: rgba }, 91).data;
    const decoded = jpeg.decode(jpg).data;
    const input = new Float32Array(3 * 112 * 112);
    for (let c = 0; c < 3; c++) for (let y = 0; y < 112; y++) for (let x = 0; x < 112; x++) {
      const pixel = decoded[4 * ((y + 24) * 160 + x + 24) + c]!;
      input[(c * 112 + y) * 112 + x] = pixel * (2 / 255) - 1;
    }
    const ref = await ort.InferenceSession.create(path.join(modelDir, 'glintr100.onnx'), { intraOpNumThreads: 2 });
    expect(ref.inputNames).toEqual(['data']);
    expect(ref.outputNames).toEqual(['1333']);
    const raw = (await ref.run({ data: new ort.Tensor('float32', input, [1, 3, 112, 112]) }))['1333']!.data as Float32Array;
    const norm = Math.hypot(...raw);
    await ref.release();
    const wf = createEdgeWorkforce({ scheduler: new InferenceScheduler(async () => ({} as never)), openSource: () => ({} as never),
      loadFaces: () => loadFaceEngine(modelDir), send: () => false, log: () => undefined });
    try {
      const landmarks = [[38.2946,51.6963],[73.5318,51.5014],[56.0252,71.7366],[41.5493,92.3655],[70.7299,92.2041]].map(([x,y]) => [x! + 24,y! + 24]);
      const result = await wf.handler.embedCrops([{ jpegBase64: jpg.toString('base64'), landmarks }], 'auraface-v1');
      const bytes = Buffer.from(result.vectors[0]!, 'base64');
      expect(bytes.length).toBe(2048);
      const error = Math.max(...raw.map((v, i) => Math.abs(v / norm - bytes.readFloatLE(i * 4))));
      expect(error).toBeLessThan(0.00001);
    } finally { await wf.close(); }
  }, 120_000);

  it('fingerprints an aligned crop: 512 numbers, unit length', async () => {
    const engine = await loadFaceEngine(modelDir);
    await engine.setModel!('auraface-v1');
    // A synthetic textured picture: the model needs no real face to produce an embedding.
    const f: Frame = { width: 200, height: 200, data: new Uint8Array(200 * 200 * 3).map((_, i) => ((i * 37) % 251)), at: 0 };
    const landmarks = FACE_TEMPLATE_POINTS.map(([x, y]) => [x + 44, y + 44] as [number, number]);
    const v = await engine.embed(f, { box: { x1: 44, y1: 44, x2: 156, y2: 156 }, score: 0.9, landmarks });
    expect(v).toHaveLength(512);
    expect(Math.hypot(...v)).toBeCloseTo(1, 4);
    await engine.close?.();
  }, 120_000);

  it('refuses an AuraFace file with the wrong checksum, keeping the engine usable', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'wf-'));
    copyFileSync(path.join(modelDir, FACE_MODEL_FILES[0].file), path.join(dir, FACE_MODEL_FILES[0].file));
    writeFileSync(path.join(dir, 'glintr100.onnx'), 'tampered');
    const engine = await loadFaceEngine(dir); // the detector is fine, so people can still be found
    await expect(engine.setModel!('auraface-v1')).rejects.toThrow(/glintr100.onnx: checksum mismatch/);
    await engine.close?.();
    rmSync(dir, { recursive: true, force: true });
  });
});
