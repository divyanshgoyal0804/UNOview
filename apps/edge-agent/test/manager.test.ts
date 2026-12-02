import jpeg from 'jpeg-js';
import { afterEach, describe, expect, it } from 'vitest';
import { AnalyticsManager } from '../src/analytics/manager.js';
import { parseAnalyticsConfig } from '../src/analytics/config.js';
import { annotatedJpeg } from '../src/analytics/jpeg.js';
import { BrightBoxDetector, camera, collector, config, FakeSource, rule, synthFrame, until } from './helpers.js';

let mgr: AnalyticsManager | null = null;
afterEach(async () => {
  await mgr?.close();
  mgr = null;
  FakeSource.all = [];
});

function setup(over: Partial<ConstructorParameters<typeof AnalyticsManager>[0]> = {}, detector = new BrightBoxDetector()) {
  const c = collector();
  mgr = new AnalyticsManager({
    openSource: (cam) => new FakeSource(cam),
    loadDetector: async () => detector,
    sendEvent: c.send,
    log: c.log,
    metricsIntervalMs: 60_000,
    ...over,
  });
  return { mgr, c, detector };
}

/** Feed a person walking across the picture. */
async function walk(cameraId: string, from = 250, steps = 8) {
  const src = FakeSource.live(cameraId)!;
  src.onFrame(synthFrame(1000)); // empty scene first
  for (let i = 0; i < steps; i++) {
    src.onFrame(synthFrame(1500 + i * 500, { x: from + i * 20, y: 150, w: 60, h: 150 }));
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('analytics manager (fake source + fake detector)', () => {
  it('detects, tracks and raises an analytics event with an annotated JPEG', async () => {
    const { mgr, c } = setup();
    const ruleId = '11111111-1111-4111-8111-111111111111';
    const status = mgr.setConfig(config([camera('cam-1', [rule({ ruleId, kinds: ['intrusion'], geometry: { zone: [[0.5, 0], [1, 0], [1, 1], [0.5, 1]] } })], { channel: 2 })]));
    expect(status).toEqual({ enabled: true, cameras: 1 });
    await walk('cam-1');
    await until(() => c.events.length > 0);
    expect(c.events).toHaveLength(1); // once, although the person stays in the zone for several frames
    const e = c.events[0]!;
    expect(e).toMatchObject({ deviceKey: '00000000-0000-4000-8000-0000000000aa', channel: 2, kind: 'intrusion', action: 'start', source: 'analytics', objectType: 'Human', ruleId });
    expect(new Date(e.at).getTime()).toBeGreaterThan(0);
    const img = Buffer.from(e.snapshotBase64!, 'base64');
    expect(img.length).toBeLessThanOrEqual(512 * 1024);
    const decoded = jpeg.decode(img, { useTArray: true });
    expect(decoded.width).toBe(640);
    expect(decoded.height).toBe(360);
    // the triggering box is drawn in red around the object
    const box = e.data!.box as number[];
    const px = (x: number, y: number) => [decoded.data[(y * 640 + x) * 4]!, decoded.data[(y * 640 + x) * 4 + 1]!, decoded.data[(y * 640 + x) * 4 + 2]!];
    const topEdge = px(Math.round(((box[0]! + box[2]!) / 2) * 640), Math.round(box[1]! * 360) + 1);
    expect(topEdge[0]).toBeGreaterThan(200);
    expect(topEdge[1]).toBeLessThan(120);
    expect(JSON.stringify(e)).not.toContain('SECRET-PW');
  });

  it('does not run the detector on a static scene (motion gate), apart from the periodic run', async () => {
    const { mgr, detector } = setup();
    mgr.setConfig(config([camera('cam-1', [rule()])]));
    const src = FakeSource.live('cam-1')!;
    for (let t = 0; t < 4500; t += 500) src.onFrame(synthFrame(t));
    await until(() => detector.calls >= 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(detector.calls).toBe(1); // only the first frame
    src.onFrame(synthFrame(5000)); // 5 s since the last run
    await until(() => detector.calls === 2);
  });

  it('drops stale frames instead of building a backlog (one inference at a time)', async () => {
    const detector = new BrightBoxDetector();
    detector.delayMs = 60;
    const { mgr } = setup({}, detector);
    mgr.setConfig(config([camera('cam-1', [rule()])]));
    const src = FakeSource.live('cam-1')!;
    for (let i = 0; i < 20; i++) src.onFrame(synthFrame(i * 500, { x: 10 + i * 20, y: 100, w: 60, h: 120 })); // 20 frames with motion at once
    await new Promise((r) => setTimeout(r, 400));
    expect(detector.calls).toBeLessThanOrEqual(3);
    expect(mgr.scheduler.dropped).toBeGreaterThanOrEqual(15);
  });

  it('stops a camera that leaves the config, keeps others, and updates rules in place', async () => {
    const { mgr, c } = setup();
    mgr.setConfig(config([camera('a', [rule()]), camera('b', [rule({ ruleId: '22222222-2222-4222-8222-222222222222' })])]));
    const a1 = FakeSource.live('a')!;
    const b1 = FakeSource.live('b')!;
    mgr.setConfig(config([camera('b', [rule({ ruleId: '22222222-2222-4222-8222-222222222222', kinds: ['person'] })])]));
    expect(a1.stopped).toBe(true);
    expect(b1.stopped).toBe(false); // same stream: not restarted
    expect(mgr.cameraIds()).toEqual(['b']);
    await walk('b');
    await until(() => c.events.length > 0);
    expect(c.events[0]).toMatchObject({ kind: 'person', ruleId: '22222222-2222-4222-8222-222222222222' });
    // a changed stream (new profile) restarts the pipeline
    mgr.setConfig(config([camera('b', [rule()], { profileToken: 'main' })]));
    expect(b1.stopped).toBe(true);
    expect(FakeSource.live('b')).not.toBe(b1);
    mgr.setConfig(config([]));
    expect(mgr.cameraIds()).toEqual([]);
  });

  it('restarts a source that ended, with backoff', async () => {
    const { mgr, c } = setup({ backoff: { minMs: 10, maxMs: 40 } });
    mgr.setConfig(config([camera('cam-1', [rule()])]));
    const first = FakeSource.live('cam-1')!;
    first.onExit('FFmpeg exited (code 1)');
    await until(() => FakeSource.live('cam-1') !== undefined && FakeSource.live('cam-1') !== first);
    expect(c.logs.some((l) => l.msg.includes('restarting') && l.data?.reason === 'FFmpeg exited (code 1)')).toBe(true);
    const second = FakeSource.live('cam-1')!;
    mgr.stopAll();
    expect(second.stopped).toBe(true);
  });

  it('logs per-camera metrics (frames read/analysed, average inference ms, events) without credentials', async () => {
    const { mgr, c } = setup();
    mgr.setConfig(config([camera('cam-1', [rule()])]));
    await walk('cam-1');
    await until(() => c.events.length > 0);
    mgr.logMetrics();
    const m = c.logs.find((l) => l.msg === 'analytics metrics')!;
    expect(m.data).toMatchObject({ cameraId: 'cam-1', framesRead: 9, events: 1 });
    expect(m.data!.framesAnalysed).toBeGreaterThanOrEqual(1);
    expect(typeof m.data!.avgInferenceMs).toBe('number');
    expect(JSON.stringify(c.logs)).not.toContain('SECRET-PW');
    mgr.logMetrics();
    expect(c.logs.filter((l) => l.msg === 'analytics metrics').at(-1)!.data).toMatchObject({ framesRead: 0, events: 0 }); // counters reset
  });

  it('is disabled with a clear log line when FFmpeg or the model is missing', () => {
    const { mgr, c } = setup({ disabledReason: 'YOLOX model not found at models/yolox_s.onnx' });
    const status = mgr.setConfig(config([camera('cam-1', [rule()])]));
    expect(status).toMatchObject({ enabled: false, reason: expect.stringContaining('model not found') });
    expect(FakeSource.all).toHaveLength(0);
    expect(c.logs.find((l) => l.msg.includes('disabled'))?.level).toBe('warn');
  });

  it('survives a detector that fails to load and retries on the next frame', async () => {
    let attempts = 0;
    const det = new BrightBoxDetector();
    const { mgr, c } = setup({ loadDetector: async () => { if (++attempts === 1) throw new Error('model broke'); return det; } });
    mgr.setConfig(config([camera('cam-1', [rule()])]));
    const src = FakeSource.live('cam-1')!;
    src.onFrame(synthFrame(0, { x: 10, y: 10, w: 50, h: 100 }));
    await until(() => c.logs.some((l) => l.msg === 'analytics inference failed'));
    src.onFrame(synthFrame(500, { x: 60, y: 10, w: 50, h: 100 }));
    await until(() => det.calls > 0);
  });
});

describe('config validation', () => {
  it('accepts a good config and rejects bad ones without echoing values', () => {
    const good = config([camera('c', [rule({ geometry: { zone: [[0, 0], [1, 0], [1, 1]], line: { a: [0, 0.5], b: [1, 0.5], direction: 'a_to_b' } } })])]);
    expect(parseAnalyticsConfig(JSON.parse(JSON.stringify(good))).cameras).toHaveLength(1);
    const bad = JSON.parse(JSON.stringify(good));
    bad.cameras[0].ref.target.credentials.password = 42;
    expect(() => parseAnalyticsConfig(bad)).toThrow(/cameras\.0\.ref\.target\.credentials\.password/);
    expect(() => parseAnalyticsConfig({ ...good, timezone: 'Not/AZone' })).toThrow();
    expect(() => parseAnalyticsConfig({ ...good, cameras: [{ ...good.cameras[0], rules: [rule({ geometry: { zone: [[0, 0], [2, 0], [1, 1]] } })] }] })).toThrow();
    expect(() => parseAnalyticsConfig(null)).toThrow();
  });
});

describe('annotated JPEG', () => {
  it('is capped at 512 KB and 1280 px wide even for large noisy frames', () => {
    const w = 3840;
    const h = 2160;
    const data = new Uint8Array(w * h * 3);
    let s = 12345;
    for (let i = 0; i < data.length; i++) data[i] = (s = (s * 1103515245 + 12345) & 0x7fffffff) >> 16;
    const out = annotatedJpeg({ width: w, height: h, data, at: 0 }, [{ x1: 100, y1: 100, x2: 400, y2: 600 }]);
    expect(out.length).toBeLessThanOrEqual(512 * 1024);
    const d = jpeg.decode(out, { useTArray: true });
    expect(d.width).toBe(1280);
    expect(d.height).toBe(720);
  });
});
