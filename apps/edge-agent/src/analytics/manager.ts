import type { AnalyticsCameraConfig, AnalyticsConfig, AnalyticsRuleConfig, AnalyticsStatus, DeviceEvent } from '@unoview/device-sdk';
import { RuleEvaluator, type Trigger } from './evaluator.js';
import { clampFps } from './ffmpeg.js';
import { annotatedJpeg } from './jpeg.js';
import { MotionGate } from './motion.js';
import { InferenceScheduler } from './scheduler.js';
import { IouTracker } from './tracker.js';
import type { Detector, Frame, FrameSource, LogFn } from './types.js';

const BACKOFF_MIN_MS = 2000;
const BACKOFF_MAX_MS = 60_000;

export interface AnalyticsManagerOptions {
  /** Create the frame source for a camera (FFmpeg reading a local RTSP proxy session in production). */
  openSource(camera: AnalyticsCameraConfig, fps: number): FrameSource;
  /** Loads the detector once, on first use. */
  loadDetector(): Promise<Detector>;
  sendEvent(event: DeviceEvent): boolean;
  log: LogFn;
  /** Non-null = analytics is off on this machine (FFmpeg or model missing); the config is accepted and ignored. */
  disabledReason?: string | null;
  metricsIntervalMs?: number;
  /** Share one inference queue with other users of the detector (workforce). */
  scheduler?: InferenceScheduler;
  forceIntervalMs?: number;
  /** Backoff after a source exit (tests shorten it). */
  backoff?: { minMs: number; maxMs: number };
}

interface Metrics {
  framesRead: number;
  framesAnalysed: number;
  inferenceMs: number;
  events: number;
  eventsDropped: number;
}
const emptyMetrics = (): Metrics => ({ framesRead: 0, framesAnalysed: 0, inferenceMs: 0, events: 0, eventsDropped: 0 });

/** Fingerprint of everything that requires restarting the stream (not the rules). */
const sourceFingerprint = (c: AnalyticsCameraConfig, fps: number) => JSON.stringify([c.ref, c.profileToken, c.channel, fps]);

class CameraPipeline {
  private source: FrameSource | null = null;
  private stopped = false;
  private attempt = 0;
  private timer: NodeJS.Timeout | null = null;
  private gotFrame = false;
  readonly gate: MotionGate;
  private readonly tracker = new IouTracker();
  private readonly evaluator: RuleEvaluator;
  metrics = emptyMetrics();
  readonly fingerprint: string;

  constructor(
    private cfg: AnalyticsCameraConfig,
    private readonly fps: number,
    motionThreshold: number,
    timezone: string,
    private readonly mgr: AnalyticsManager,
  ) {
    this.fingerprint = sourceFingerprint(cfg, fps);
    this.gate = new MotionGate({ threshold: motionThreshold, forceIntervalMs: mgr.opts.forceIntervalMs ?? 5000 });
    this.evaluator = new RuleEvaluator(cfg.rules, timezone);
  }

  get cameraId(): string {
    return this.cfg.cameraId;
  }

  updateRules(cfg: AnalyticsCameraConfig, timezone: string): void {
    this.cfg = cfg;
    this.evaluator.setRules(cfg.rules, timezone);
  }

  start(): void {
    if (this.stopped) return;
    this.gotFrame = false;
    const source = this.mgr.opts.openSource(this.cfg, this.fps);
    this.source = source;
    source.start({
      onFrame: (f) => {
        if (this.source !== source) return;
        this.gotFrame = true;
        this.attempt = 0;
        this.onFrame(f);
      },
      onExit: (reason) => {
        if (this.source !== source || this.stopped) return;
        this.source = null;
        const b = this.mgr.opts.backoff ?? { minMs: BACKOFF_MIN_MS, maxMs: BACKOFF_MAX_MS };
        const delay = Math.min(b.maxMs, b.minMs * 2 ** Math.min(this.attempt++, 10));
        this.mgr.opts.log('warn', 'analytics frame source ended; restarting', { cameraId: this.cfg.cameraId, reason, delayMs: delay });
        this.timer = setTimeout(() => this.start(), delay);
      },
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    const s = this.source;
    this.source = null;
    s?.stop();
    this.mgr.scheduler.cancel(this.cfg.cameraId);
  }

  private onFrame(frame: Frame): void {
    this.metrics.framesRead++;
    const decision = this.gate.evaluate(frame);
    if (!decision.analyse) return;
    this.mgr.scheduler.submit(this.cfg.cameraId, {
      frame,
      onResult: (dets, ms) => {
        if (this.stopped) return;
        this.metrics.framesAnalysed++;
        this.metrics.inferenceMs += ms;
        const seen = this.tracker.update(dets, frame.at);
        const alive = new Set(this.tracker.active.map((t) => t.id));
        const triggers = this.evaluator.update(seen, frame.width, frame.height, frame.at, alive);
        if (triggers.length) this.emit(frame, triggers);
      },
      onError: (err) => this.mgr.opts.log('warn', 'analytics inference failed', { cameraId: this.cfg.cameraId, error: err.message.slice(0, 200) }),
    });
  }

  private emit(frame: Frame, triggers: Trigger[]): void {
    for (const t of triggers) {
      let snapshot: string | undefined;
      try {
        snapshot = annotatedJpeg(frame, [t.track.box]).toString('base64');
      } catch (err) {
        this.mgr.opts.log('warn', 'analytics snapshot failed', { cameraId: this.cfg.cameraId, error: (err as Error).message });
      }
      const box = t.track.box;
      const event: DeviceEvent = {
        deviceKey: this.cfg.ref.key,
        channel: this.cfg.channel,
        code: `analytics.${t.kind}`,
        kind: t.kind,
        action: 'start',
        at: new Date(frame.at).toISOString(),
        source: 'analytics',
        objectType: t.track.objectType,
        ruleId: t.rule.ruleId,
        data: {
          trackId: t.track.id,
          label: t.track.label,
          score: Math.round(t.track.score * 100) / 100,
          box: [box.x1 / frame.width, box.y1 / frame.height, box.x2 / frame.width, box.y2 / frame.height].map((n) => Math.round(n * 1000) / 1000),
        },
        ...(snapshot && { snapshotBase64: snapshot }),
      };
      if (this.mgr.opts.sendEvent(event)) this.metrics.events++;
      else this.metrics.eventsDropped++;
    }
  }
}

/**
 * On-edge analytics: one pipeline (frame source -> motion gate -> shared detector -> tracker -> rule evaluator ->
 * event) per camera in the pushed config. Cameras that leave the config are stopped; changed rules update in place.
 */
export class AnalyticsManager {
  private readonly pipelines = new Map<string, CameraPipeline>();
  readonly scheduler: InferenceScheduler;
  private detector: Promise<Detector> | null = null;
  private metricsTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(readonly opts: AnalyticsManagerOptions) {
    this.scheduler = opts.scheduler ?? new InferenceScheduler(() => (this.detector ??= opts.loadDetector().catch((err) => {
      this.detector = null; // retry on the next frame
      throw err;
    })));
  }

  /** Apply a validated config. Returns what central logs. */
  setConfig(config: AnalyticsConfig): AnalyticsStatus {
    if (this.closed) return { enabled: false, reason: 'analytics stopped', cameras: 0 };
    if (this.opts.disabledReason) {
      this.opts.log('warn', 'analytics disabled on this edge', { reason: this.opts.disabledReason, cameras: config.cameras.length });
      return { enabled: false, reason: this.opts.disabledReason, cameras: 0 };
    }
    const fps = clampFps(config.fps);
    const wanted = new Map(config.cameras.map((c) => [c.cameraId, c]));
    for (const [id, p] of [...this.pipelines]) {
      const next = wanted.get(id);
      if (!next || p.fingerprint !== sourceFingerprint(next, fps)) {
        p.stop();
        this.pipelines.delete(id);
        this.opts.log('info', 'analytics stopped for camera', { cameraId: id });
      }
    }
    for (const cam of config.cameras) {
      const existing = this.pipelines.get(cam.cameraId);
      if (existing) {
        existing.updateRules(cam, config.timezone);
        continue;
      }
      const p = new CameraPipeline(cam, fps, config.motionThreshold, config.timezone, this);
      this.pipelines.set(cam.cameraId, p);
      p.start();
      this.opts.log('info', 'analytics started for camera', { cameraId: cam.cameraId, channel: cam.channel, rules: cam.rules.length, fps });
    }
    this.ensureMetrics();
    if (!this.pipelines.size) this.clearMetrics();
    return { enabled: true, cameras: this.pipelines.size };
  }

  /** Stop every camera (central connection lost, shutdown). Central pushes the config again on reconnect. */
  stopAll(): void {
    for (const p of this.pipelines.values()) p.stop();
    this.pipelines.clear();
    this.clearMetrics();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stopAll();
    if (!this.opts.scheduler) this.scheduler.close();
    const d = await this.detector?.catch(() => null);
    await d?.close?.();
  }

  cameraIds(): string[] {
    return [...this.pipelines.keys()];
  }

  /** Log and reset per-camera counters (also called by the 60 s timer). */
  logMetrics(): void {
    for (const p of this.pipelines.values()) {
      const m = p.metrics;
      p.metrics = emptyMetrics();
      this.opts.log('info', 'analytics metrics', {
        cameraId: p.cameraId,
        framesRead: m.framesRead,
        framesAnalysed: m.framesAnalysed,
        avgInferenceMs: m.framesAnalysed ? Math.round(m.inferenceMs / m.framesAnalysed) : 0,
        events: m.events,
        ...(m.eventsDropped && { eventsDropped: m.eventsDropped }),
      });
    }
  }

  private ensureMetrics(): void {
    if (this.metricsTimer || !this.pipelines.size) return;
    this.metricsTimer = setInterval(() => this.logMetrics(), this.opts.metricsIntervalMs ?? 60_000);
    this.metricsTimer.unref();
  }

  private clearMetrics(): void {
    if (this.metricsTimer) clearInterval(this.metricsTimer);
    this.metricsTimer = null;
  }
}

export type { AnalyticsRuleConfig };
