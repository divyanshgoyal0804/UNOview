/** Edge side of Workforce Intelligence: RPC handler, outbox delivery and health reports. */
import type { EdgeMessage, FaceExtractResult, WorkforceCameraConfig, WorkforceFaceShots, WorkforceRpcHandler } from '@unoview/device-sdk';
import jpeg from 'jpeg-js';
import type { InferenceScheduler } from '../analytics/scheduler.js';
import type { FrameSource, LogFn } from '../analytics/types.js';
import { parseWorkforceConfig } from './config.js';
import type { FaceEngine } from './face.js';
import { EMBEDDING_MODEL } from './models.js';
import { Outbox } from './outbox.js';
import { WorkforceManager } from './pipeline.js';

/** Without contact with central for this long, templates are discarded (consent may have been withdrawn). */
export const TEMPLATE_OFFLINE_TTL_MS = 24 * 3600_000;
const BATCH = 50;
const HEALTH_MS = 30_000;
/** Face crops wait in memory only (never on disk), briefly and in small numbers, for the link to central. */
const MAX_QUEUED_SHOTS = 30;
const SHOTS_TTL_MS = 30 * 60_000;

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
      health: { cameras, models: opts.modelNames ?? { person: 'yolox_s', face: 'yunet_2023mar', embedding: EMBEDDING_MODEL }, queued: outbox.size, dropped: outbox.dropped },
    });
    if (ok) lastContact = Date.now();
    else if (Date.now() - lastContact > TEMPLATE_OFFLINE_TTL_MS) manager.dropTemplates();
  };

  const pumpTimer = setInterval(pump, opts.pumpMs ?? 2000);
  pumpTimer.unref();
  const healthTimer = setInterval(report, HEALTH_MS);
  healthTimer.unref();
  // Frames need a few seconds to arrive before the first report is meaningful.
  let firstReport: NodeJS.Timeout | null = null;

  async function extractFace(input: unknown): Promise<FaceExtractResult> {
    if (typeof input !== 'string' || !input || input.length > 1_000_000) return { ok: false, reason: 'invalid photo' };
    let image: { width: number; height: number; data: Uint8Array };
    try {
      image = jpeg.decode(Buffer.from(input, 'base64'), { useTArray: true, formatAsRGBA: false, maxResolutionInMP: 8, maxMemoryUsageInMB: 256 });
    } catch {
      return { ok: false, reason: 'the photo is not a readable JPEG' };
    }
    let engine: FaceEngine;
    try {
      engine = await loadFaces();
    } catch (err) {
      return { ok: false, reason: (err as Error).message.slice(0, 200) };
    }
    const frame = { width: image.width, height: image.height, data: image.data, at: Date.now() };
    const faces = await engine.detect(frame, { x1: 0, y1: 0, x2: frame.width, y2: frame.height });
    if (!faces.length) return { ok: false, reason: 'no face found' };
    if (faces.length > 1) return { ok: false, reason: 'more than one face in the photo' };
    // Enrollment photos are held to a higher standard than camera frames.
    const q = engine.quality(frame, faces[0]!, { minFacePx: 100, minSharpness: 60 });
    if (!q.ok) return { ok: false, reason: `the face is ${q.reason}` };
    const v = await engine.embed(frame, faces[0]!);
    const buf = Buffer.alloc(v.length * 4);
    v.forEach((x, i) => buf.writeFloatLE(x, i * 4));
    return { ok: true, vector: buf.toString('base64'), model: EMBEDDING_MODEL, quality: { facePx: q.facePx, sharpness: q.sharpness, brightness: q.brightness } };
  }

  const handler: WorkforceRpcHandler = {
    async setConfig(raw) {
      lastContact = Date.now();
      const config = parseWorkforceConfig(raw);
      const status = manager.setConfig(opts.faceEnabled === false ? { ...config, face: null } : config);
      if (firstReport) clearTimeout(firstReport);
      firstReport = setTimeout(report, 10_000);
      firstReport.unref();
      return opts.faceEnabled === false ? { ...status, faceReason: 'face recognition is disabled on this edge' } : status;
    },
    extractFace,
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
      await manager.close();
      shots = [];
      outbox.flush();
    },
  };
}
