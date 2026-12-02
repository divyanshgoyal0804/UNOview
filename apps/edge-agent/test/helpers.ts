import type { AnalyticsCameraConfig, AnalyticsConfig, AnalyticsRuleConfig, DeviceEvent } from '@unoview/device-sdk';
import type { Detection, Detector, Frame, FrameSource, LogFn } from '../src/analytics/types.js';

export const W = 640;
export const H = 360;

/** A synthetic frame: dark background with a bright rectangle (the "object") so motion gating sees movement. */
export function synthFrame(at: number, obj?: { x: number; y: number; w: number; h: number }): Frame {
  const data = new Uint8Array(W * H * 3).fill(30);
  if (obj) for (let y = obj.y; y < obj.y + obj.h; y++) for (let x = obj.x; x < obj.x + obj.w; x++) data.fill(220, (y * W + x) * 3, (y * W + x) * 3 + 3);
  return { width: W, height: H, data, at };
}

/** Detector that "sees" the bright rectangle (what a real model would do with a person) as a person/car. */
export class BrightBoxDetector implements Detector {
  calls = 0;
  delayMs = 0;
  constructor(private readonly kind: 'person' | 'car' = 'person') {}
  async detect(frame: Frame): Promise<Detection[]> {
    this.calls++;
    if (this.delayMs) await new Promise((r) => setTimeout(r, this.delayMs));
    let x1 = Infinity, y1 = Infinity, x2 = -1, y2 = -1;
    for (let y = 0; y < frame.height; y++) {
      for (let x = 0; x < frame.width; x++) {
        if (frame.data[(y * frame.width + x) * 3]! > 150) {
          if (x < x1) x1 = x;
          if (x > x2) x2 = x;
          if (y < y1) y1 = y;
          if (y > y2) y2 = y;
        }
      }
    }
    if (x2 < 0) return [];
    return [{ x1, y1, x2: x2 + 1, y2: y2 + 1, score: 0.9, classId: this.kind === 'person' ? 0 : 2, label: this.kind, objectType: this.kind === 'person' ? 'Human' : 'Vehicle' }];
  }
}

export class FakeSource implements FrameSource {
  static all: FakeSource[] = [];
  onFrame!: (f: Frame) => void;
  onExit!: (r: string) => void;
  started = false;
  stopped = false;
  constructor(readonly camera: AnalyticsCameraConfig) {
    FakeSource.all.push(this);
  }
  start(h: { onFrame(f: Frame): void; onExit(r: string): void }): void {
    this.started = true;
    this.onFrame = h.onFrame;
    this.onExit = h.onExit;
  }
  stop(): void {
    this.stopped = true;
  }
  static live(cameraId: string): FakeSource | undefined {
    return [...FakeSource.all].reverse().find((s) => s.camera.cameraId === cameraId && s.started && !s.stopped);
  }
}

export const rule = (over: Partial<AnalyticsRuleConfig> = {}): AnalyticsRuleConfig => ({
  ruleId: '00000000-0000-4000-8000-000000000001', kinds: ['intrusion'], objectTypes: [], geometry: null, minDwellSec: 0, schedule: { windows: [] }, ...over,
});

export const camera = (id: string, rules: AnalyticsRuleConfig[], over: Partial<AnalyticsCameraConfig> = {}): AnalyticsCameraConfig => ({
  cameraId: id,
  channel: 1,
  ref: { key: '00000000-0000-4000-8000-0000000000aa', adapterId: 'dahua-http', target: { deviceServiceUrl: 'http://127.0.0.1:1/', credentials: { username: 'admin', password: 'SECRET-PW' }, timeoutMs: 1000 } },
  profileToken: 'sub',
  rules,
  ...over,
});

export const config = (cameras: AnalyticsCameraConfig[], over: Partial<AnalyticsConfig> = {}): AnalyticsConfig => ({ cameras, fps: 2, motionThreshold: 0.01, timezone: 'UTC', ...over });

export function collector() {
  const events: DeviceEvent[] = [];
  const logs: { level: string; msg: string; data?: Record<string, unknown> | undefined }[] = [];
  const log: LogFn = (level, msg, data) => void logs.push({ level, msg, data });
  return { events, logs, log, send: (e: DeviceEvent) => (events.push(e), true) };
}

export async function until(pred: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
}
