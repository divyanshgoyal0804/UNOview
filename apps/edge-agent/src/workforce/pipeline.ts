/**
 * Per attendance camera: frames -> motion gate -> shared person detector -> tracker -> (faces for unidentified
 * tracks only) -> virtual line crossing -> one structured event. The edge reports observations; it never
 * decides attendance.
 */
import { randomUUID } from 'node:crypto';
import type { WorkforceCameraConfig, WorkforceCameraHealth, WorkforceConfig, WorkforceEvent, WorkforceFaceShots, WorkforceStatus } from '@unoview/device-sdk';
import { crossedLine, sideOfLine } from '../analytics/geometry.js';
import { MotionGate } from '../analytics/motion.js';
import type { InferenceScheduler } from '../analytics/scheduler.js';
import { IouTracker, type Track } from '../analytics/tracker.js';
import type { Frame, FrameSource, LogFn } from '../analytics/types.js';
import type { DetectedFace, FaceEngine } from './face.js';
import { IdentityVoter, TemplateIndex, type Identity } from './matcher.js';
import { EMBEDDING_MODEL } from './models.js';
import { faceShotJpeg, shotLandmarks } from './snapshot.js';

/** Give up identifying a track after this many usable faces. */
const MAX_FACE_ATTEMPTS = 8;
/** Minimum distance from the line (fraction of the picture) before a side counts: stops jitter on the line. */
const LINE_DEADBAND = 0.012;
const BACKOFF_MIN_MS = 2000;
const BACKOFF_MAX_MS = 60_000;

export interface WorkforceManagerOptions {
  scheduler: InferenceScheduler;
  openSource(camera: WorkforceCameraConfig): FrameSource;
  loadFaces(): Promise<FaceEngine>;
  emit(event: WorkforceEvent): void;
  /** Face crops of an unidentified person, sent after their crossing event (only when capture is configured). */
  emitFaces?(shots: WorkforceFaceShots): void;
  log: LogFn;
  /** How long a crossing waits for the person's face before it is reported. */
  settleMs?: number;
}

interface TrackState {
  side: number;
  point: [number, number] | null;
  voter: IdentityVoter | null;
  /** A crossing (or sighting) waiting for identification. */
  pending: { direction: 'in' | 'out' | 'seen'; at: number; deadline: number; personScore: number } | null;
  seenReported: boolean;
  lastEmitted: Partial<Record<'in' | 'out' | 'seen', number>>;
  hits: number;
  /** Best face crops so far with their fingerprints (opt-in capture only), best first. */
  shots: { jpeg: Buffer; vector: Float32Array; landmarks: [number, number][]; score: number }[];
}

class CameraPipeline {
  private source: FrameSource | null = null;
  private stopped = false;
  private attempt = 0;
  private timer: NodeJS.Timeout | null = null;
  private readonly tracker = new IouTracker({ minIou: 0.2, maxAgeMs: 2000 });
  private readonly gate = new MotionGate({ forceIntervalMs: 2000 });
  private readonly states = new Map<number, TrackState>();
  private facesBusy = false;
  readonly health: Omit<WorkforceCameraHealth, 'cameraId' | 'avgInferenceMs'> & { totalMs: number } = { lastFrameAt: null, framesAnalysed: 0, totalMs: 0, errors: 0 };

  constructor(
    public cfg: WorkforceCameraConfig,
    readonly fingerprint: string,
    private readonly mgr: WorkforceManager,
  ) {}

  private get key(): string {
    return `wf:${this.cfg.cameraId}`;
  }

  start(): void {
    if (this.stopped) return;
    const source = this.mgr.opts.openSource(this.cfg);
    this.source = source;
    source.start({
      onFrame: (f) => {
        if (this.source !== source) return;
        this.attempt = 0;
        this.onFrame(f);
      },
      onExit: (reason) => {
        if (this.source !== source || this.stopped) return;
        this.source = null;
        this.fail(reason);
        const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.min(this.attempt++, 10));
        this.mgr.opts.log('warn', 'workforce frame source ended; reconnecting', { cameraId: this.cfg.cameraId, reason, delayMs: delay });
        this.timer = setTimeout(() => this.start(), delay);
      },
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.flush(Infinity);
    const s = this.source;
    this.source = null;
    s?.stop();
    this.mgr.opts.scheduler.cancel(this.key);
  }

  private fail(message: string): void {
    this.health.errors++;
    this.health.lastError = message.slice(0, 200);
  }

  private onFrame(frame: Frame): void {
    this.health.lastFrameAt = new Date(frame.at).toISOString();
    // Run on every frame while someone is being tracked: a slow walker must not be skipped as "no motion".
    const decision = this.gate.evaluate(frame);
    if (!decision.analyse && !this.tracker.active.length) return;
    this.mgr.opts.scheduler.submit(this.key, {
      frame,
      onResult: (dets, ms) => {
        if (this.stopped) return;
        this.health.framesAnalysed++;
        this.health.totalMs += ms;
        const seen = this.tracker.update(dets.filter((d) => d.objectType === 'Human' && d.score >= this.cfg.minPersonScore), frame.at);
        for (const track of seen) this.observe(track, frame);
        void this.identify(frame, seen);
        this.expire(frame.at);
      },
      onError: (err) => {
        this.fail(`person detection failed: ${err.message}`);
        this.mgr.opts.log('warn', 'workforce inference failed', { cameraId: this.cfg.cameraId, error: err.message.slice(0, 200) });
      },
    });
  }

  private state(track: Track): TrackState {
    let st = this.states.get(track.id);
    if (!st) this.states.set(track.id, (st = { side: 0, point: null, voter: null, pending: null, seenReported: false, lastEmitted: {}, hits: 0, shots: [] }));
    return st;
  }

  private observe(track: Track, frame: Frame): void {
    const st = this.state(track);
    st.hits++;
    const point: [number, number] = [track.point[0] / frame.width, track.point[1] / frame.height];
    const now = Date.now();
    const settle = this.mgr.opts.settleMs ?? 3000;

    if (this.cfg.mode === 'monitoring') {
      if (!st.seenReported && !st.pending && st.hits >= 3) st.pending = { direction: 'seen', at: frame.at, deadline: now + settle, personScore: track.score };
      return;
    }
    const line = this.cfg.line!;
    const raw = sideOfLine(line.a, line.b, point);
    const length = Math.hypot(line.b[0] - line.a[0], line.b[1] - line.a[1]) || 1;
    if (Math.abs(raw) / length < LINE_DEADBAND) return;
    if (st.side !== 0 && st.point && crossedLine(line.a, line.b, 'any', st.point, st.side, point, raw)) {
      const towards = st.side < 0 ? 'a_to_b' : 'b_to_a';
      const direction = towards === line.inDirection ? 'in' : 'out';
      const wanted = this.cfg.mode === 'bidirectional' || (this.cfg.mode === 'entry' ? direction === 'in' : direction === 'out');
      if (wanted) {
        if (st.pending) this.send(track.id, st);
        st.pending = { direction, at: frame.at, deadline: now + settle, personScore: track.score };
      }
    }
    st.side = raw;
    st.point = point;
  }

  /** Face work only for tracks that are not yet confidently identified, one frame at a time. */
  private async identify(frame: Frame, tracks: readonly Track[]): Promise<void> {
    const face = this.mgr.face;
    if (!face || this.facesBusy) return;
    const todo = tracks.filter((t) => {
      const v = this.states.get(t.id)?.voter;
      return !v || (v.attempts < this.mgr.maxAttempts && v.result().identity !== 'matched');
    });
    if (!todo.length) return this.flush(Date.now());
    this.facesBusy = true;
    try {
      const engine = await this.mgr.engine();
      if (!engine) return;
      const used: DetectedFace[] = [];
      for (const track of todo) {
        if (this.stopped) return;
        const { x1, y1, x2, y2 } = track.box;
        const w = x2 - x1;
        const region = { x1: x1 - w * 0.1, y1: y1 - (y2 - y1) * 0.05, x2: x2 + w * 0.1, y2: y1 + (y2 - y1) * 0.6 };
        const faces = await engine.detect(frame, region);
        // The face nearest the top centre of this person that no other person has claimed.
        const centre = (f: DetectedFace) => Math.hypot((f.box.x1 + f.box.x2) / 2 - (x1 + x2) / 2, f.box.y1 - y1);
        const mine = faces
          .filter((f) => (f.box.x1 + f.box.x2) / 2 >= x1 && (f.box.x1 + f.box.x2) / 2 <= x2)
          .filter((f) => !used.some((u) => Math.abs(u.box.x1 - f.box.x1) < 4 && Math.abs(u.box.y1 - f.box.y1) < 4))
          .sort((a, b) => centre(a) - centre(b))[0];
        if (!mine) continue;
        used.push(mine);
        const q = engine.quality(frame, mine, face.cfg);
        if (!q.ok) continue;
        const vector = await engine.embed(frame, mine);
        const st = this.states.get(track.id);
        if (!st) continue;
        st.voter ??= new IdentityVoter(face.index, face.cfg);
        st.voter.attempts++;
        st.voter.add(vector);
        const capture = this.mgr.capture;
        if (capture && this.cfg.mode !== 'monitoring') {
          // Bigger and sharper first; sharpness is capped so a noisy picture does not beat a large face.
          st.shots.push({ jpeg: faceShotJpeg(frame, mine.box), vector, landmarks: shotLandmarks(mine.box, mine.landmarks), score: q.facePx * Math.min(q.sharpness, 300) });
          st.shots.sort((a, b) => b.score - a.score);
          st.shots.length = Math.min(st.shots.length, capture.maxShots);
        }
      }
    } catch (err) {
      this.fail(`face processing failed: ${(err as Error).message}`);
    } finally {
      this.facesBusy = false;
      this.flush(Date.now());
    }
  }

  /** Report pending crossings that are identified or have waited long enough. */
  flush(now: number): void {
    for (const [id, st] of this.states) {
      if (!st.pending) continue;
      const identified = st.voter?.result().identity === 'matched';
      if (!this.mgr.face || identified || now >= st.pending.deadline) this.send(id, st);
    }
  }

  private expire(at: number): void {
    const alive = new Set(this.tracker.active.map((t) => t.id));
    for (const [id, st] of this.states) {
      if (alive.has(id)) continue;
      if (st.pending) this.send(id, st);
      this.states.delete(id);
    }
    this.flush(this.mgr.face ? Date.now() : at);
  }

  private send(trackId: number, st: TrackState): void {
    const p = st.pending!;
    st.pending = null;
    const who: Identity = !this.mgr.face || this.mgr.faceReason ? { identity: 'not_evaluated' } : (st.voter?.result() ?? { identity: 'no_face' });
    if (p.direction === 'seen') {
      // Monitoring cameras only report enrolled people who were positively identified.
      st.seenReported = true;
      if (who.identity !== 'matched') {
        st.seenReported = (st.voter?.attempts ?? MAX_FACE_ATTEMPTS) >= MAX_FACE_ATTEMPTS;
        return;
      }
    }
    const cooldown = (p.direction === 'seen' ? Math.max(300, this.cfg.cooldownSec) : this.cfg.cooldownSec) * 1000;
    const last = st.lastEmitted[p.direction];
    if (last !== undefined && p.at - last < cooldown) return;
    st.lastEmitted[p.direction] = p.at;
    if (who.identity === 'matched' && !this.mgr.firstInCooldown(`${this.cfg.cameraId}|${who.employeeId}|${p.direction}`, p.at, cooldown)) return;
    const eventId = randomUUID();
    this.mgr.opts.emit({
      eventId,
      cameraId: this.cfg.cameraId,
      at: new Date(p.at).toISOString(),
      direction: p.direction,
      trackId,
      identity: who.identity,
      ...(who.employeeId && { employeeId: who.employeeId }),
      ...(who.score !== undefined && { score: who.score }),
      personScore: Math.round(p.personScore * 100) / 100,
    });
    const capture = this.mgr.capture;
    const keep = !capture ? 0 : who.identity === 'matched' ? (capture.matchedShots ?? 0) : who.identity === 'unknown' || who.identity === 'uncertain' ? capture.maxShots : 0;
    const shots = st.shots.slice(0, keep);
    st.shots = [];
    if (shots.length) {
      this.mgr.opts.emitFaces?.({
        eventId,
        cameraId: this.cfg.cameraId,
        at: new Date(p.at).toISOString(),
        images: shots.map((x) => x.jpeg.toString('base64')),
        vectors: shots.map((x) => Buffer.from(x.vector.buffer, x.vector.byteOffset, x.vector.byteLength).toString('base64')),
        quality: shots.map((x) => Math.round(x.score)),
        landmarks: shots.map((x) => x.landmarks),
        identity: who.identity,
        ...(who.employeeId && { employeeId: who.employeeId }),
        ...(who.score !== undefined && { score: who.score }),
        model: EMBEDDING_MODEL,
      });
    }
  }
}

export class WorkforceManager {
  private readonly pipelines = new Map<string, CameraPipeline>();
  private readonly recent = new Map<string, number>();
  private engineLoad: Promise<FaceEngine | null> | null = null;
  private loaded: FaceEngine | null = null;
  private readonly tick: NodeJS.Timeout;
  face: { cfg: NonNullable<WorkforceConfig['face']>; index: TemplateIndex } | null = null;
  faceReason: string | null = null;
  /** Opt-in face crops of unidentified people; only ever set together with `face`. */
  capture: { maxShots: number; matchedShots?: number } | null = null;
  private closed = false;

  constructor(readonly opts: WorkforceManagerOptions) {
    // Crossings must be reported even if the scene goes quiet and no further frame is analysed.
    this.tick = setInterval(() => {
      for (const p of this.pipelines.values()) p.flush(Date.now());
    }, 100);
    this.tick.unref();
  }

  engine(): Promise<FaceEngine | null> {
    return (this.engineLoad ??= this.opts.loadFaces().then(
      (e) => (this.loaded = e),
      (err: Error) => {
        this.faceReason = err.message.slice(0, 200);
        this.opts.log('warn', `face recognition unavailable: ${this.faceReason}`);
        return null;
      },
    ));
  }

  /** Usable faces looked at per track before giving up; capture needs enough of them to pick the best shots. */
  get maxAttempts(): number {
    return this.capture ? Math.max(MAX_FACE_ATTEMPTS, this.capture.maxShots + 4) : MAX_FACE_ATTEMPTS;
  }

  firstInCooldown(key: string, at: number, cooldownMs: number): boolean {
    const last = this.recent.get(key);
    if (last !== undefined && Math.abs(at - last) < cooldownMs) return false;
    this.recent.set(key, at);
    if (this.recent.size > 5000) this.recent.delete(this.recent.keys().next().value!);
    return true;
  }

  setConfig(config: WorkforceConfig): WorkforceStatus {
    if (this.closed) return { enabled: false, reason: 'workforce stopped', cameras: 0, faceReason: null, templates: 0 };
    const face = config.face;
    this.face = null;
    this.capture = null;
    // Face work runs when there is someone to recognise, or when unidentified faces are to be captured.
    const known = face ? [...face.templates, ...(face.samples ?? [])] : [];
    if (face && (known.length || config.capture)) {
      if (face.model !== EMBEDDING_MODEL) this.faceReason = `central expects face model ${face.model}; update this agent`;
      else {
        this.faceReason = null;
        this.face = { cfg: face, index: new TemplateIndex(known) };
        this.capture = config.capture ?? null;
        this.engineLoad = this.loaded ? Promise.resolve(this.loaded) : null;
        void this.engine();
      }
    }
    const wanted = new Map(config.cameras.map((c) => [c.cameraId, c]));
    const fingerprint = (c: WorkforceCameraConfig) => JSON.stringify([c.ref, c.profileToken, c.channel, c.fps, c.frameWidth, c.mode, c.line]);
    for (const [id, p] of [...this.pipelines]) {
      const next = wanted.get(id);
      if (!next || p.fingerprint !== fingerprint(next)) {
        p.stop();
        this.pipelines.delete(id);
      }
    }
    for (const cam of config.cameras) {
      const existing = this.pipelines.get(cam.cameraId);
      if (existing) {
        existing.cfg = cam;
        continue;
      }
      const p = new CameraPipeline(cam, fingerprint(cam), this);
      this.pipelines.set(cam.cameraId, p);
      p.start();
      this.opts.log('info', 'workforce camera started', { cameraId: cam.cameraId, mode: cam.mode, fps: cam.fps });
    }
    return this.status();
  }

  status(): WorkforceStatus {
    return { enabled: true, cameras: this.pipelines.size, faceReason: this.faceReason, templates: this.face?.index.size ?? 0 };
  }

  health(): WorkforceCameraHealth[] {
    return [...this.pipelines.values()].map((p) => {
      const { totalMs, ...h } = p.health;
      return { cameraId: p.cfg.cameraId, ...h, avgInferenceMs: h.framesAnalysed ? Math.round(totalMs / h.framesAnalysed) : 0 };
    });
  }

  /** Forget all biometric data (long disconnection: consent changes can no longer reach this machine). */
  dropTemplates(): void {
    this.face = null;
    this.capture = null;
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.tick);
    for (const p of this.pipelines.values()) p.stop();
    this.pipelines.clear();
    this.face = null;
    this.capture = null;
    await (await this.engineLoad)?.close?.();
  }
}
