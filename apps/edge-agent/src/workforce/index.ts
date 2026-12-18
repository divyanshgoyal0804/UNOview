/** Edge side of Workforce Intelligence: RPC handler, outbox delivery and health reports. */
import { FACE_EMBED_CROPS_MAX, type EdgeMessage, type FaceEmbedCropsResult, type FaceExtractResult, type WorkforceCameraConfig, type WorkforceFaceShots, type WorkforceRpcHandler } from '@unoview/device-sdk';
import { setTimeout as delay } from 'node:timers/promises';
import jpeg from 'jpeg-js';
import type { InferenceScheduler } from '../analytics/scheduler.js';
import type { FrameSource, LogFn } from '../analytics/types.js';
import { parseWorkforceConfig } from './config.js';
import type { DetectedFace, FaceEngine } from './face.js';
import { DEFAULT_EMBEDDING_MODEL, EMBEDDING_MODELS, isEmbeddingModel } from './models.js';
import { Outbox } from './outbox.js';
import { WorkforceManager } from './pipeline.js';

/** Without contact with central for this long, templates are discarded (consent may have been withdrawn). */
export const TEMPLATE_OFFLINE_TTL_MS = 24 * 3600_000;
const BATCH = 50;
const HEALTH_MS = 30_000;
/** Face crops wait in memory only (never on disk), briefly and in small numbers, for the link to central. */
const MAX_QUEUED_SHOTS = 30;
const SHOTS_TTL_MS = 30 * 60_000;

// Test geometry in eye-relative coordinates so moderate head roll is acceptable.
function plausible(points: unknown): boolean {
  if (!Array.isArray(points) || points.length !== 5 || !points.every((p) =>
    Array.isArray(p) && p.length === 2 && p.every((n) => Number.isFinite(n) && n >= 0 && n < 160))) return false;
  const [l, r, nose, a, b] = points;
  const dx = r[0] - l[0], dy = r[1] - l[1];
  if (dx < 8 || Math.abs(dy) > dx) return false;
  const d = dx * dx + dy * dy;
  const x = (p: number[]) => ((p[0]! - l[0]) * dx + (p[1]! - l[1]) * dy) / d;
  const y = (p: number[]) => ((p[1]! - l[1]) * dx - (p[0]! - l[0]) * dy) / d;
  return x(nose) > -0.2 && x(nose) < 1.2 && y(nose) > 0.05 && x(b) - x(a) > 0.2 &&
    x(a) > -0.6 && x(b) < 1.6 && [a, b].every((p) => y(p) > y(nose) && y(p) < 2.5);
}

export interface EdgeWorkforceOptions {
  scheduler: InferenceScheduler;
  openSource(camera: WorkforceCameraConfig): FrameSource;
  loadFaces(): Promise<FaceEngine>;
  /** Send to central; false when not connected. */
  send(message: EdgeMessage): boolean;
  log: LogFn;
  /** Where unacknowledged events survive restarts. */
  outboxFile?: string;
  /** Off on machines that must never run face processing. */
  faceEnabled?: boolean;
  modelNames?: { person: string; face: string; embedding: string };
  settleMs?: number;
  pumpMs?: number;
}

export function createEdgeWorkforce(opts: EdgeWorkforceOptions) {
  const outbox = new Outbox({ ...(opts.outboxFile && { file: opts.outboxFile }), onError: (err) => opts.log('warn', 'cannot save the attendance outbox', { error: err.message }) });
  let engineLoad: Promise<FaceEngine> | null = null;
  let shots: { item: WorkforceFaceShots; queuedAt: number }[] = [];
  const loadFaces = () => {
    if (opts.faceEnabled === false) return Promise.reject(new Error('face recognition is disabled on this edge'));
    return (engineLoad ??= opts.loadFaces().catch((err) => {
      engineLoad = null;
      throw err;
    }));
  };
  const manager = new WorkforceManager({
    scheduler: opts.scheduler,
    openSource: opts.openSource,
    loadFaces,
    emit: (event) => {
      outbox.add(event);
      pump();
    },
    emitFaces: (item) => {
      shots.push({ item, queuedAt: Date.now() });
      if (shots.length > MAX_QUEUED_SHOTS) shots.splice(0, shots.length - MAX_QUEUED_SHOTS);
      pump();
    },
    log: opts.log,
    ...(opts.settleMs !== undefined && { settleMs: opts.settleMs }),
  });

  /** The embedding model central last asked for (also while no one is enrolled yet, when no face work runs). */
  let wantedModel: string = DEFAULT_EMBEDDING_MODEL;
  let revision = 0;
  let enabled = true;
  let processingCrops = false;
  let extracting = false;
  let lastContact = Date.now();
  function pump(): void {
    const batch = outbox.take(BATCH, Date.now());
    if (batch.length) {
      if (!opts.send({ type: 'workforce', events: batch })) {
        outbox.resetInFlight();
        return;
      }
      lastContact = Date.now();
    }
    // After the events, so central normally has the event before its pictures.
    const now = Date.now();
    shots = shots.filter((s) => now - s.queuedAt < SHOTS_TTL_MS);
    while (shots.length && opts.send({ type: 'workforceFaces', ...shots[0]!.item })) shots.shift();
  }

  const report = () => {
    const cameras = manager.health();
    if (!cameras.length) return;
    const ok = opts.send({
      type: 'workforceHealth',
      health: { cameras, models: opts.modelNames ?? { person: 'yolox_s', face: 'yunet_2023mar', embedding: manager.status().loadedModel ?? 'unavailable' }, queued: outbox.size, dropped: outbox.dropped },
    });
    if (ok) lastContact = Date.now();
    else if (Date.now() - lastContact > TEMPLATE_OFFLINE_TTL_MS) {
      enabled = false;
      shots = [];
      revision++;
      manager.dropTemplates();
    }
  };

  const pumpTimer = setInterval(pump, opts.pumpMs ?? 2000);
  pumpTimer.unref();
  const healthTimer = setInterval(report, HEALTH_MS);
  healthTimer.unref();
  // Frames need a few seconds to arrive before the first report is meaningful.
  let firstReport: NodeJS.Timeout | null = null;

  /** The engine, with `model` as its current embedder; the reason when that cannot be had. */
  async function engineFor(model: string): Promise<{ engine: FaceEngine } | { reason: string }> {
    if (!isEmbeddingModel(model)) return { reason: `central expects face model ${model}; update this agent` };
    let engine: FaceEngine;
    try {
      engine = await loadFaces();
      await engine.setModel?.(model);
    } catch (err) {
      return { reason: (err as Error).message.slice(0, 200) };
    }
    return { engine };
  }

  const MAX_CROP_JPEG = 200_000;
  async function embedCrops(rawItems: unknown, rawModel: unknown): Promise<FaceEmbedCropsResult> {
    if (typeof rawModel !== 'string' || !isEmbeddingModel(rawModel)) throw new Error('unknown face model');
    if (!Array.isArray(rawItems)) throw new Error('items must be an array');
    if (rawItems.length > FACE_EMBED_CROPS_MAX) throw new Error(`at most ${FACE_EMBED_CROPS_MAX} crops per call`);
    if (!enabled || processingCrops || (revision && wantedModel !== rawModel)) throw new Error('face backfill busy, disabled or stale');
    if (rawItems.some((item) => typeof item?.jpegBase64 !== 'string' || item.jpegBase64.length > MAX_CROP_JPEG)) throw new Error('invalid face crop request');
    const model = rawModel;
    const version = revision;
    processingCrops = true;
    try {
      const engine = await loadFaces();
      const vectors: (string | null)[] = [];
      for (const item of rawItems) {
        const until = Date.now() + 3000;
        do {
          await delay(25);
          if (revision !== version || Date.now() >= until) throw new Error('face backfill paused');
        } while (engine.busy || opts.scheduler.queueDepth > 1 || extracting);
        vectors.push(await embedCrop(engine, model, item));
      }
      if (revision !== version) throw new Error('face configuration changed');
      return { vectors, model };
    } finally {
      processingCrops = false;
    }
  }

  async function embedCrop(engine: FaceEngine, model: string, item: { jpegBase64?: unknown; landmarks?: unknown }): Promise<string | null> {
    if (typeof item.jpegBase64 !== 'string' || !item.jpegBase64.startsWith('/9j/') || Buffer.from(item.jpegBase64, 'base64').toString('base64') !== item.jpegBase64) return null;
    let image: { width: number; height: number; data: Uint8Array };
    try {
      image = jpeg.decode(Buffer.from(item.jpegBase64, 'base64'), { useTArray: true, formatAsRGBA: false, maxResolutionInMP: 0.03, maxMemoryUsageInMB: 8 });
    } catch {
      return null;
    }
    const frame = { width: image.width, height: image.height, data: image.data, at: Date.now() };
    if (image.width !== 160 || image.height !== 160) return null;
    const given = item.landmarks;
    const usable = plausible(given);
    let face: DetectedFace | undefined;
    if (usable) {
      const pts = given as [number, number][];
      const xs = pts.map((p) => p[0]);
      const ys = pts.map((p) => p[1]);
      face = { box: { x1: Math.min(...xs), y1: Math.min(...ys), x2: Math.max(...xs), y2: Math.max(...ys) }, score: 1, landmarks: pts };
    } else {
      const found = await engine.detect(frame, { x1: 0, y1: 0, x2: frame.width, y2: frame.height });
      const candidates = found.filter((f) => plausible(f.landmarks));
      if (candidates.length !== 1) return null;
      face = candidates[0];
    }
    if (!face) return null;
    const v = await engine.embed(frame, face, model);
    const buf = Buffer.alloc(v.length * 4);
    v.forEach((x, i) => buf.writeFloatLE(x, i * 4));
    return buf.toString('base64');
  }

  async function extractFace(input: unknown): Promise<FaceExtractResult> {
    if (typeof input !== 'string' || !input || input.length > 1_000_000) return { ok: false, reason: 'invalid photo' };
    let image: { width: number; height: number; data: Uint8Array };
    try {
      image = jpeg.decode(Buffer.from(input, 'base64'), { useTArray: true, formatAsRGBA: false, maxResolutionInMP: 8, maxMemoryUsageInMB: 256 });
    } catch {
      return { ok: false, reason: 'the photo is not a readable JPEG' };
    }
    const version = revision;
    const model = wantedModel;
    const ready = revision ? { engine: await manager.engine() } : await engineFor(model);
    if ('reason' in ready) return { ok: false, reason: ready.reason };
    const engine = ready.engine;
    if (!engine || version !== revision) return { ok: false, reason: manager.faceReason ?? 'face model not ready' };
    const frame = { width: image.width, height: image.height, data: image.data, at: Date.now() };
    const faces = await engine.detect(frame, { x1: 0, y1: 0, x2: frame.width, y2: frame.height });
    if (!faces.length) return { ok: false, reason: 'no face found' };
    if (faces.length > 1) return { ok: false, reason: 'more than one face in the photo' };
    // Enrollment photos are held to a higher standard than camera frames.
    const q = engine.quality(frame, faces[0]!, { minFacePx: 100, minSharpness: 60 });
    if (!q.ok) return { ok: false, reason: `the face is ${q.reason}` };
    const v = await engine.embed(frame, faces[0]!, model);
    if (version !== revision) return { ok: false, reason: 'configuration changed, retry enrollment' };
    const buf = Buffer.alloc(v.length * 4);
    v.forEach((x, i) => buf.writeFloatLE(x, i * 4));
    return { ok: true, vector: buf.toString('base64'), model, quality: { facePx: q.facePx, sharpness: q.sharpness, brightness: q.brightness } };
  }

  const handler: WorkforceRpcHandler = {
    async setConfig(raw) {
      lastContact = Date.now();
      const config = parseWorkforceConfig(raw);
      const model = config.face?.model;
      if (config.face && model && isEmbeddingModel(model)) {
        const valid = ({ vector }: { vector: string }) => {
          const buf = Buffer.from(vector, 'base64');
          if (buf.length !== EMBEDDING_MODELS[model].dims * 4 || buf.toString('base64') !== vector) return false;
          let norm = 0;
          for (let i = 0; i < buf.length; i += 4) norm += buf.readFloatLE(i) ** 2;
          return Math.abs(Math.sqrt(norm) - 1) <= 0.01;
        };
        config.face.templates = config.face.templates.filter(valid);
        if (config.face.samples) config.face.samples = config.face.samples.filter(valid);
      }
      if (!config.face || config.face.model !== wantedModel || !enabled) revision++;
      enabled = !!config.face && opts.faceEnabled !== false;
      if (!enabled || !config.capture || wantedModel !== config.face?.model) shots = [];
      wantedModel = config.face?.model ?? wantedModel;
      manager.setConfig(opts.faceEnabled === false ? { ...config, face: null } : config);
      if (enabled) await manager.engine();
      const status = manager.status();
      if (firstReport) clearTimeout(firstReport);
      firstReport = setTimeout(report, 10_000);
      firstReport.unref();
      return opts.faceEnabled === false ? { ...status, faceReason: 'face recognition is disabled on this edge' } : status;
    },
    async extractFace(input) {
      if (!enabled || extracting) return { ok: false, reason: 'face recognition disabled or busy' };
      extracting = true;
      try { return await extractFace(input); } finally { extracting = false; }
    },
    embedCrops,
  };

  return {
    handler,
    onAck: (ids: string[]) => outbox.ack(ids),
    /** The link dropped. Cameras keep running and events queue up. */
    onDisconnect: () => outbox.resetInFlight(),
    queued: () => outbox.size,
    async close(): Promise<void> {
      clearInterval(pumpTimer);
      clearInterval(healthTimer);
      if (firstReport) clearTimeout(firstReport);
      revision++;
      enabled = false;
      await manager.close();
      if (engineLoad && !manager.hasEngine) await (await engineLoad)?.close?.();
      shots = [];
      outbox.flush();
    },
  };
}
