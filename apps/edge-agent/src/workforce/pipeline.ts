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
import { SignatureAccumulator, appearanceSignature, encodeSignature } from './appearance.js';
import type { DetectedFace, FaceEngine } from './face.js';
import { IdentityVoter, TemplateIndex, type Identity } from './matcher.js';
import { isEmbeddingModel } from './models.js';
import { faceShotJpeg, shotLandmarks } from './snapshot.js';

/** Give up identifying a track after this many usable faces. */
const MAX_FACE_ATTEMPTS = 8;
/** Minimum distance from the line (fraction of the picture) before a side counts: stops jitter on the line. */
const LINE_DEADBAND = 0.012;
/** Clothing signatures averaged per track. */
const APPEARANCE_FRAMES = 8;
/** A matched person is reported as a sighting at most this often per camera. */
const SIGHTING_COOLDOWN_MS = 30 * 60_000;
/** Frames to wait after a match before sending a sighting, giving a crossing the chance to take the pictures. */
const SIGHTING_HOLD_HITS = 3;
/**
 * While a person is still in view, a sighting is only sent after they have stayed this long without crossing a line
 * (someone at a desk). Anyone walking towards a line keeps their pictures for the crossing; people who leave without
 * crossing are reported when their track ends.
 */
const SIGHTING_LINGER_MS = 20_000;
/** On monitoring and inside cameras a track whose face attempts ran out gets a fresh set after this long. */
const REIDENTIFY_AFTER_MS = 30_000;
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
  shots: { model: string; jpeg: Buffer; vector: Float32Array; landmarks: [number, number][]; score: number; at: number }[];
  appearance: SignatureAccumulator;
  /** Shots were sent (with a crossing or as a sighting); nothing more to send for this track. */
  sightingDone: boolean;
  /** `hits` when the person was first positively identified. */
  matchedAtHit: number | null;
  /** Frame times of the first and latest analysed frame with this person. */
  firstAt: number | null;
  lastAt: number | null;
  /** Frame time when the face attempts were used up without a match (monitoring / inside cameras). */
  exhaustedAt: number | null;
  misses: number;
  retryAfter: number;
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
  private cursor = 0;
  private lag: number[] = [];
  private latency: number[] = [];
  private analysed = 0;
  private queuePeak = 0;

  performanceStats() {
    const quantiles = (values: number[]) => {
      values.sort((a, b) => a - b);
      return { n: values.length, p50: values[Math.ceil(values.length / 2) - 1], p95: values[Math.ceil(values.length * 0.95) - 1] };
    };
    const stats = { frameLagMs: quantiles(this.lag), embeddingMs: quantiles(this.latency),
      frames: this.health.framesAnalysed - this.analysed, pendingFramesPeak: this.queuePeak };
    this.lag = [];
    this.latency = [];
    this.analysed = this.health.framesAnalysed;
    this.queuePeak = 0;
    return stats;
  }

  clearFaces(): void {
    for (const state of this.states.values()) {
      state.voter = null;
      state.shots = [];
      state.matchedAtHit = null;
      state.exhaustedAt = null;
      state.misses = state.retryAfter = 0;
      state.seenReported = false;
    }
  }
  readonly health: Omit<WorkforceCameraHealth, 'cameraId' | 'avgInferenceMs'> & { totalMs: number } = { lastFrameAt: null, framesAnalysed: 0, totalMs: 0, errors: 0 };
  /** Since last taken: face searches with no face found, faces refused (by reason), faces used. For diagnosis. */
  faceStats = { noFace: 0, used: 0, rejected: {} as Record<string, number> };

  constructor(
    public cfg: WorkforceCameraConfig,
    readonly fingerprint: string,
    private readonly mgr: WorkforceManager,
  ) {}

  /** Monitoring and inside cameras have no line: they only report people they identify. */
  private get presenceOnly(): boolean {
    return this.cfg.mode === 'monitoring' || this.cfg.mode === 'inner';
  }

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

  get peopleInView(): number {
    return this.tracker.active.length;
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
    const received = performance.now();
    this.health.lastFrameAt = new Date(frame.at).toISOString();
    // Run on every frame while someone is being tracked: a slow walker must not be skipped as "no motion".
    const decision = this.gate.evaluate(frame);
    if (!decision.analyse && !this.tracker.active.length) return;
    this.mgr.opts.scheduler.submit(this.key, {
      frame,
      onResult: (dets, ms) => {
        if (this.stopped) return;
        this.health.framesAnalysed++;
        this.queuePeak = Math.max(this.queuePeak, this.mgr.opts.scheduler.queueDepth);
        if (this.lag.length < 600) this.lag.push(Math.round(performance.now() - received));
        this.health.totalMs += ms;
        const seen = this.tracker.update(dets.filter((d) => d.objectType === 'Human' && d.score >= this.cfg.minPersonScore), frame.at);
        for (const track of seen) this.observe(track, frame);
        if (performance.now() - received < 1500) void this.identify(frame, seen);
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
    if (!st) this.states.set(track.id, (st = { side: 0, point: null, voter: null, pending: null, seenReported: false, lastEmitted: {}, hits: 0, shots: [], appearance: new SignatureAccumulator(), sightingDone: false, matchedAtHit: null, firstAt: null, lastAt: null, exhaustedAt: null, misses: 0, retryAfter: 0 }));
    return st;
  }

  private observe(track: Track, frame: Frame): void {
    const st = this.state(track);
    st.hits++;
    st.firstAt ??= frame.at;
    st.lastAt = frame.at;
    this.maybeSighting(st);
    if (st.appearance.count < APPEARANCE_FRAMES) st.appearance.add(appearanceSignature(frame, track.box));
    const point: [number, number] = [track.point[0] / frame.width, track.point[1] / frame.height];
    const now = Date.now();
    const settle = this.mgr.opts.settleMs ?? 3000;

    if (this.presenceOnly) {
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
    if (!face || this.facesBusy || this.mgr.faceReason) return;
    if (!face.index.size && !this.mgr.capture) return;
    const todo = tracks.filter((t) => {
      const st = this.states.get(t.id);
      if (st && frame.at < st.retryAfter && !st.pending) return false;
      const v = st?.voter;
      if (!st || !v) return true;
      if (v.result().identity === 'matched') return false;
      if (v.attempts < this.mgr.maxAttempts) return true;
      if (!this.presenceOnly) return false;
      // Someone who stays in view (at a desk) may face the camera later: start over after a wait.
      st.exhaustedAt ??= frame.at;
      if (frame.at - st.exhaustedAt < REIDENTIFY_AFTER_MS) return false;
      st.voter = null;
      st.exhaustedAt = null;
      st.seenReported = false;
      st.matchedAtHit = null;
      return true;
    });
    if (!todo.length) return this.flush(Date.now());
    this.facesBusy = true;
    try {
      const engine = await this.mgr.engine();
      if (!engine || this.mgr.face !== face) return;
      const used: DetectedFace[] = [];
      // Rotate crowded scenes and abandon stale frames instead of starving later tracks.
      const start = this.cursor % todo.length;
      const began = performance.now();
      for (const track of [...todo.slice(start), ...todo.slice(0, start)]) {
        if (this.stopped || this.mgr.face !== face || performance.now() - began > 750) return;
        this.cursor++;
        const { x1, y1, x2, y2 } = track.box;
        const w = x2 - x1;
        const region = { x1: x1 - w * 0.1, y1: y1 - (y2 - y1) * 0.05, x2: x2 + w * 0.1, y2: y1 + (y2 - y1) * 0.6 };
        const faces = await engine.detect(frame, region);
        if (this.stopped || this.mgr.face !== face) return;
        // The face nearest the top centre of this person that no other person has claimed.
        const centre = (f: DetectedFace) => Math.hypot((f.box.x1 + f.box.x2) / 2 - (x1 + x2) / 2, f.box.y1 - y1);
        const mine = faces
          .filter((f) => (f.box.x1 + f.box.x2) / 2 >= x1 && (f.box.x1 + f.box.x2) / 2 <= x2)
          .filter((f) => !used.some((u) => Math.abs(u.box.x1 - f.box.x1) < 4 && Math.abs(u.box.y1 - f.box.y1) < 4))
          .sort((a, b) => centre(a) - centre(b))[0];
        const state = this.states.get(track.id);
        if (!state) continue;
        const miss = () => {
          if (++state.misses >= MAX_FACE_ATTEMPTS) state.retryAfter = frame.at + (this.presenceOnly ? 2000 : 500);
        };
        if (!mine) {
          miss();
          this.faceStats.noFace++;
          continue;
        }
        used.push(mine);
        const q = engine.quality(frame, mine, face.cfg);
        if (!q.ok) {
          miss();
          this.faceStats.rejected[q.reason] = (this.faceStats.rejected[q.reason] ?? 0) + 1;
          continue;
        }
        state.misses = state.retryAfter = 0;
        this.faceStats.used++;
        const model = face.cfg.model;
        const started = performance.now();
        const vector = await engine.embed(frame, mine, model);
        if (this.latency.length < 600) this.latency.push(Math.round(performance.now() - started));
        if (this.stopped || this.mgr.face !== face) return;
        const st = this.states.get(track.id);
        if (!st) continue;
        st.voter ??= new IdentityVoter(face.index, face.cfg);
        st.voter.attempts++;
        st.voter.add(vector);
        const capture = this.mgr.capture;
        if (capture && !st.sightingDone) {
          // Bigger and sharper first; sharpness is capped so a noisy picture does not beat a large face.
          st.shots.push({ model, jpeg: faceShotJpeg(frame, mine.box), vector, landmarks: shotLandmarks(mine.box, mine.landmarks), score: q.facePx * Math.min(q.sharpness, 300), at: frame.at });
          st.shots.sort((a, b) => b.score - a.score);
          st.shots.length = Math.min(st.shots.length, capture.maxShots);
        }
        if (st.matchedAtHit === null && st.voter.result().identity === 'matched') st.matchedAtHit = st.hits;
        this.maybeSighting(st);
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
      this.sighting(st);
      this.states.delete(id);
    }
    this.flush(this.mgr.face ? Date.now() : at);
  }

  private send(trackId: number, st: TrackState): void {
    const p = st.pending!;
    st.pending = null;
    const who: Identity = this.identity(st);
    if (p.direction === 'seen') {
      // Monitoring cameras only report enrolled people who were positively identified.
      st.seenReported = true;
      if (who.identity !== 'matched' && !(this.cfg.mode === 'inner' && who.identity === 'uncertain' && this.mgr.face?.cfg.model === 'auraface-v1')) {
        st.seenReported = (st.voter?.attempts ?? MAX_FACE_ATTEMPTS) >= MAX_FACE_ATTEMPTS;
        return;
      }
    }
    const picturesSent = st.sightingDone;
    st.sightingDone = true;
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
      ...(st.voter && this.mgr.face && { model: this.mgr.face.cfg.model }),
      identity: who.identity,
      ...(who.employeeId && { employeeId: who.employeeId }),
      ...(who.score !== undefined && { score: who.score }),
      personScore: Math.round(p.personScore * 100) / 100,
      ...this.appearanceOf(st),
    });
    if (!picturesSent) this.emitShots(st, eventId, p.at, who, false);
  }

  private identity(st: TrackState): Identity {
    if (!this.mgr.face || this.mgr.faceReason) return { identity: 'not_evaluated' };
    const result = st.voter?.result() ?? { identity: 'no_face' };
    if (this.mgr.face.cfg.model === 'auraface-v1' && result.identity === 'matched') result.identity = 'uncertain';
    return result;
  }

  private appearanceOf(st: TrackState): { appearance?: string } {
    const sig = st.appearance.result();
    return sig ? { appearance: encodeSignature(sig) } : {};
  }

  /** Send the collected pictures (with a crossing, or as a sighting) and clear them. */
  private emitShots(st: TrackState, eventId: string, at: number, who: Identity, sighting: boolean): void {
    const capture = this.mgr.capture;
    const keep = !capture ? 0 : who.identity === 'matched' ? (capture.matchedShots ?? 0) : who.identity === 'unknown' || who.identity === 'uncertain' ? capture.maxShots : 0;
    // Fingerprints of one model only (the best shot's), in case the configured model changed while they were collected.
    const model = st.shots[0]?.model;
    const shots = st.shots.filter((x) => x.model === model).slice(0, keep);
    st.shots = [];
    if (!shots.length || !model) return;
    this.mgr.opts.emitFaces?.({
      eventId,
      cameraId: this.cfg.cameraId,
      at: new Date(at).toISOString(),
      images: shots.map((x) => x.jpeg.toString('base64')),
      vectors: shots.map((x) => Buffer.from(x.vector.buffer, x.vector.byteOffset, x.vector.byteLength).toString('base64')),
      quality: shots.map((x) => Math.round(x.score)),
      landmarks: shots.map((x) => x.landmarks),
      identity: who.identity,
      ...(who.employeeId && { employeeId: who.employeeId }),
      ...(who.score !== undefined && { score: who.score }),
      model,
      ...(sighting && { sighting: true }),
    });
  }

  /**
   * Identity settled: matched (after a few more frames, so a person about to cross a line has their pictures
   * attached to the crossing instead) or the face attempts are used up.
   */
  private maybeSighting(st: TrackState): void {
    if (st.sightingDone || !st.shots.length) return;
    if (st.firstAt === null || st.lastAt === null || st.lastAt - st.firstAt < SIGHTING_LINGER_MS) return;
    const matched = st.matchedAtHit !== null && st.hits >= st.matchedAtHit + SIGHTING_HOLD_HITS;
    if (matched || (st.voter && st.voter.attempts >= this.mgr.maxAttempts)) this.sighting(st);
  }

  /** Pictures of someone whose identity is settled but who never crossed a line: sent once as a sighting. */
  private sighting(st: TrackState): void {
    if (st.sightingDone || !st.shots.length || !this.mgr.capture) return;
    const who = this.identity(st);
    // A pending crossing carries the pictures itself (a monitoring sighting of a stranger never does).
    if (st.pending && (st.pending.direction !== 'seen' || who.identity === 'matched')) return;
    st.sightingDone = true;
    if (who.identity === 'matched') {
      const at = st.shots[0]!.at;
      if (!this.mgr.firstInCooldown(`sighting|${this.cfg.cameraId}|${who.employeeId}`, at, SIGHTING_COOLDOWN_MS)) {
        st.shots = [];
        return;
      }
    }
    this.emitShots(st, randomUUID(), st.shots[0]!.at, who, true);
  }
}

export class WorkforceManager {
  private readonly pipelines = new Map<string, CameraPipeline>();
  private readonly recent = new Map<string, number>();
  private engineLoad: Promise<FaceEngine | null> | null = null;
  private loaded: FaceEngine | null = null;
  private readonly tick: NodeJS.Timeout;
  private readonly statsTimer: NodeJS.Timeout;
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
    // Once a minute, say why faces were or were not usable, so a camera that never recognises anyone can be diagnosed
    // from the web interface (Edge logs).
    this.statsTimer = setInterval(() => {
      for (const p of this.pipelines.values()) this.opts.log('info', 'workforce timing (last minute)', {
        cameraId: p.cfg.cameraId, model: this.status().loadedModel, ...p.performanceStats(), droppedFramesTotal: this.opts.scheduler.dropped,
      });
      for (const s of this.takeFaceStats()) this.opts.log('info', 'workforce face check (last minute)', s);
    }, 60_000);
    this.statsTimer.unref();
  }

  /** The engine with the configured embedding model in place; null (with `faceReason` set) when that cannot be had. */
  get hasEngine(): boolean { return this.loaded !== null; }

  engine(): Promise<FaceEngine | null> {
    return (this.face && this.engineLoad) ?? Promise.resolve(null);
  }

  private async prepare(face: NonNullable<WorkforceManager['face']>): Promise<FaceEngine | null> {
    try {
      const engine = this.loaded ?? await this.opts.loadFaces();
      this.loaded = engine;
      if (this.face !== face) return null;
      await engine.setModel?.(face.cfg.model);
      if (engine.model && engine.model !== face.cfg.model) throw new Error('wrong face model loaded. Update the agent');
      return this.face === face ? engine : null;
    } catch (err) {
      if (this.face === face) {
        this.faceReason = (err as Error).message.slice(0, 200);
        this.opts.log('warn', `face recognition unavailable: ${this.faceReason}`);
      }
      return null;
    }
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
    if (this.face?.cfg.model !== face?.model) this.recent.clear();
    if (this.face) for (const p of this.pipelines.values()) p.clearFaces();
    this.faceReason = null;
    this.face = null;
    this.capture = null;
    // Acknowledge verified weights even when the gallery is still empty.
    const known = face ? [...face.templates, ...(face.samples ?? [])] : [];
    if (face) {
      if (!isEmbeddingModel(face.model)) this.faceReason = `central expects face model ${face.model}; update this agent`;
      else {
        this.faceReason = null;
        this.face = { cfg: face, index: new TemplateIndex(known) };
        this.capture = config.capture ?? null;
        this.engineLoad = this.prepare(this.face);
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
    return { enabled: true, cropRpc: true, loadedModel: this.loaded && this.face && !this.faceReason ? this.loaded.model ?? this.face.cfg.model : null, cameras: this.pipelines.size, faceReason: this.faceReason, templates: this.face?.index.size ?? 0 };
  }

  /** Face-quality counters per camera since the last call (cameras with nothing to report are left out); resets them. */
  takeFaceStats(): { cameraId: string; noFace: number; used: number; rejected: Record<string, number> }[] {
    const out = [];
    for (const p of this.pipelines.values()) {
      const s = p.faceStats;
      if (s.noFace || s.used || Object.keys(s.rejected).length) out.push({ cameraId: p.cfg.cameraId, ...s });
      p.faceStats = { noFace: 0, used: 0, rejected: {} };
    }
    return out;
  }

  health(): WorkforceCameraHealth[] {
    return [...this.pipelines.values()].map((p) => {
      const { totalMs, ...h } = p.health;
      return { cameraId: p.cfg.cameraId, ...h, peopleInView: p.peopleInView, avgInferenceMs: h.framesAnalysed ? Math.round(totalMs / h.framesAnalysed) : 0 };
    });
  }

  /** Forget all biometric data (long disconnection: consent changes can no longer reach this machine). */
  dropTemplates(): void {
    for (const p of this.pipelines.values()) p.clearFaces();
    this.face = null;
    this.capture = null;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.tick);
    clearInterval(this.statsTimer);
    for (const p of this.pipelines.values()) p.stop();
    this.pipelines.clear();
    this.face = null;
    this.capture = null;
    await this.engineLoad;
    await this.loaded?.close?.();
  }
}
