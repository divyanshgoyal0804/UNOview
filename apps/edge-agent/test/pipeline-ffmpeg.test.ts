import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkFfmpeg, chooseDecoder, ffmpegArgs, ffmpegPath, FfmpegFrameSource, parseOutputSize, resetHwaccelForTests, scrub } from '../src/analytics/ffmpeg.js';
import { AnalyticsManager } from '../src/analytics/manager.js';
import { YoloxDetector } from '../src/analytics/yolox.js';
import type { Frame } from '../src/analytics/types.js';
import { BrightBoxDetector, camera, collector, config, rule, synthFrame, until } from './helpers.js';

const ffmpeg = ffmpegPath();
const haveFfmpeg = checkFfmpeg(ffmpeg) === null;
const modelPath = process.env.ANALYTICS_MODEL_PATH ?? fileURLToPath(new URL('../../../models/yolox_s.onnx', import.meta.url));
const haveModel = existsSync(modelPath);

describe('ffmpeg helpers (no FFmpeg needed)', () => {
  it('builds the documented command: tcp, 640 wide, fps clamped 1..5, rgb24 rawvideo on stdout', () => {
    const a = ffmpegArgs('rtsp://127.0.0.1:8555/replay/abc/o0/x', 2);
    expect(a.join(' ')).toContain('-rtsp_transport tcp -i rtsp://127.0.0.1:8555/replay/abc/o0/x');
    // Frames are dropped to the target rate BEFORE scaling: scaling all 25 fps of a camera's stream and then
    // discarding most of them cost ~2.6x the CPU (8 cameras starved a 4-core edge box).
    expect(a.join(' ')).toContain('-vf fps=2,scale=640:-2 -r 2 -f rawvideo -pix_fmt rgb24 pipe:1');
    expect(ffmpegArgs('x.mkv', 4, 1280).join(' ')).toContain("-vf fps=4,scale='min(1280,iw)':-2 -r 4");
    expect(ffmpegArgs('x.mkv', 99).join(' ')).toContain('-r 5 ');
    expect(ffmpegArgs('x.mkv', 0).join(' ')).toContain('-r 1 ');
    expect(ffmpegArgs('x.mkv', 2)).not.toContain('-rtsp_transport');
  });
  it('parses the output size from stderr and scrubs credentials from URLs', () => {
    const err = 'Input #0...\n  Stream #0:0: Video: h264, yuv420p, 1920x1080\nOutput #0, rawvideo, to \'pipe:1\':\n  Stream #0:0: Video: rawvideo (RGB[24] / 0x18424752), rgb24(pc, gbr/unknown/unknown, progressive), 640x360 [SAR 1:1 DAR 16:9], q=2-31, 11059 kb/s, 2 fps';
    expect(parseOutputSize(err)).toEqual({ width: 640, height: 360 });
    expect(parseOutputSize('Stream #0:0: Video: h264, 1920x1080')).toBeNull();
    expect(scrub('Connection to rtsp://admin:Pa55@10.0.0.5/x failed')).toBe('Connection to rtsp://***@10.0.0.5/x failed');
  });
  it('vaapi args: hwaccel flags sit before -i, absent otherwise', () => {
    const a = ffmpegArgs('rtsp://127.0.0.1:8555/x', 2, undefined, 'vaapi');
    const j = a.join(' ');
    expect(j).toContain('-hwaccel vaapi -hwaccel_device /dev/dri/renderD128 -i rtsp://127.0.0.1:8555/x');
    expect(a.indexOf('-hwaccel')).toBeLessThan(a.indexOf('-i'));
    expect(j).not.toContain('hwaccel_output_format');
    expect(j).toContain('-vf fps=2,scale=640:-2');
    for (const h of [null, undefined] as const) expect(ffmpegArgs('x.mkv', 2, undefined, h)).not.toContain('-hwaccel');
    expect(ffmpegArgs('x.mkv', 2)).toEqual(ffmpegArgs('x.mkv', 2, undefined, null));
  });
  it('decoder choice matrix', () => {
    const ok = () => true;
    const no = () => false;
    expect(chooseDecoder({ platform: 'linux', env: {}, deviceUsable: ok })).toBe('vaapi');
    expect(chooseDecoder({ platform: 'linux', env: { EDGE_HWACCEL: 'auto' }, deviceUsable: ok })).toBe('vaapi');
    expect(chooseDecoder({ platform: 'linux', env: {}, deviceUsable: no })).toBeNull();
    expect(chooseDecoder({ platform: 'darwin', env: {}, deviceUsable: ok })).toBeNull();
    expect(chooseDecoder({ platform: 'linux', env: { EDGE_HWACCEL: 'off' }, deviceUsable: ok })).toBeNull();
    expect(chooseDecoder({ platform: 'darwin', env: { EDGE_HWACCEL: 'vaapi' }, deviceUsable: no })).toBe('vaapi');
  });
  it('reports a missing FFmpeg clearly', () => {
    expect(checkFfmpeg('/definitely/not/ffmpeg')).toMatch(/not found or not runnable/);
  });
});

describe.skipIf(!haveFfmpeg)('real FFmpeg pipeline (synthetic moving-box clip)', () => {
  let dir: string;
  let clip: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'unoview-an-'));
    clip = path.join(dir, 'clip.mkv');
    // 7 s of a white 160x300 box sliding left to right (100 px/s) over a black 1280x720 picture.
    const r = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=1280x720:r=10:d=7', '-f', 'lavfi', '-i', 'color=c=white:s=160x300:r=10', '-filter_complex', "[0][1]overlay=x='t*100':y=300:shortest=1", '-c:v', 'mpeg4', '-q:v', '3', clip]);
    if (r.status !== 0) throw new Error(`could not generate the clip: ${r.stderr}`);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('FfmpegFrameSource yields 640x360 rgb frames at ~2 fps and reports the end', async () => {
    const frames: Frame[] = [];
    let exit = '';
    const src = new FfmpegFrameSource({ ffmpeg, fps: 2, resolveInput: async () => ({ input: clip }) });
    src.start({ onFrame: (f) => frames.push(f), onExit: (r) => (exit = r) });
    await until(() => exit !== '', 20_000);
    expect(exit).toMatch(/FFmpeg exited \(code 0\)/);
    expect(frames.length).toBeGreaterThanOrEqual(13);
    expect(frames.length).toBeLessThanOrEqual(16);
    expect(frames[0]).toMatchObject({ width: 640, height: 360 });
    expect(frames[0]!.data.length).toBe(640 * 360 * 3);
    // the white box is there: some pixels are bright, and it moved between the first and the last frame
    const brightX = (f: Frame) => {
      let sx = 0, n = 0;
      for (let i = 0; i < f.width * f.height; i++) if (f.data[i * 3]! > 200) (sx += i % f.width), n++;
      return n ? sx / n : -1;
    };
    expect(brightX(frames[2]!)).toBeGreaterThan(0);
    expect(brightX(frames.at(-2)!)).toBeGreaterThan(brightX(frames[2]!) + 150);
  });

  it('forced vaapi that cannot work falls back to CPU once, still delivers frames, warns once', async () => {
    resetHwaccelForTests();
    const logs: { level: string; msg: string; data?: Record<string, unknown> }[] = [];
    const log = (level: string, msg: string, data?: Record<string, unknown>) => void logs.push({ level, msg, ...(data && { data }) });
    const run = async () => {
      const frames: Frame[] = [];
      let exit = '';
      new FfmpegFrameSource({ ffmpeg, fps: 2, hwaccel: 'vaapi', log, resolveInput: async () => ({ input: clip }) }).start({ onFrame: (f) => frames.push(f), onExit: (r) => (exit = r) });
      await until(() => exit !== '', 20_000);
      return { frames, exit };
    };
    const a = await run();
    expect(a.exit).toMatch(/FFmpeg exited \(code 0\)/);
    expect(a.frames.length).toBeGreaterThanOrEqual(13);
    expect(a.frames[0]).toMatchObject({ width: 640, height: 360 });
    const b = await run(); // later sources go straight to CPU
    expect(b.frames.length).toBeGreaterThanOrEqual(13);
    const warns = logs.filter((l) => l.msg === 'hardware video decoding unavailable, using CPU');
    expect(warns).toHaveLength(1);
    expect(warns[0]!.level).toBe('warn');
    expect(typeof warns[0]!.data?.reason).toBe('string');
    resetHwaccelForTests();
  });

  it('an unreadable input ends the source with a reason (the manager restarts it)', async () => {
    let exit = '';
    new FfmpegFrameSource({ ffmpeg, fps: 2, resolveInput: async () => ({ input: path.join(dir, 'missing.mkv') }) }).start({ onFrame: () => undefined, onExit: (r) => (exit = r) });
    await until(() => exit !== '', 10_000);
    expect(exit).toMatch(/FFmpeg exited \(code [1-9]/);
  });

  it('stop() kills FFmpeg and closes the input', async () => {
    let closed = false;
    const src = new FfmpegFrameSource({ ffmpeg, fps: 2, resolveInput: async () => ({ input: clip, close: () => void (closed = true) }) });
    let exited = false;
    src.start({ onFrame: () => undefined, onExit: () => (exited = true) });
    await new Promise((r) => setTimeout(r, 100));
    src.stop();
    await until(() => closed);
    expect(exited).toBe(false); // a requested stop is not reported as a failure
  });

  it('manager end to end: FFmpeg frames -> motion gate -> detector -> tracker -> line crossing event with JPEG', async () => {
    const c = collector();
    const mgr = new AnalyticsManager({
      openSource: (_cam, fps) => new FfmpegFrameSource({ ffmpeg, fps, resolveInput: async () => ({ input: clip }) }),
      loadDetector: async () => new BrightBoxDetector('person'),
      sendEvent: c.send,
      log: c.log,
      backoff: { minMs: 60_000, maxMs: 60_000 },
    });
    const ruleId = '33333333-3333-4333-8333-333333333333';
    // vertical line at x = 0.4, A on top: the box moves left -> right, i.e. toward screen-right = b_to_a for this line
    const geometry = { line: { a: [0.4, 0.1], b: [0.4, 0.95], direction: 'b_to_a' } as const };
    mgr.setConfig(config([camera('cam-1', [rule({ ruleId, kinds: ['line_crossing'], geometry: { line: { ...geometry.line, a: [...geometry.line.a], b: [...geometry.line.b] } } })])]));
    await until(() => c.events.length > 0, 20_000);
    await until(() => c.logs.some((l) => l.msg.includes('frame source ended')), 20_000);
    mgr.logMetrics();
    await mgr.close();
    expect(c.events).toHaveLength(1);
    expect(c.events[0]).toMatchObject({ kind: 'line_crossing', objectType: 'Human', source: 'analytics', ruleId });
    expect(Buffer.from(c.events[0]!.snapshotBase64!, 'base64').subarray(0, 2).toString('hex')).toBe('ffd8');
    const m = c.logs.find((l) => l.msg === 'analytics metrics')!.data!;
    expect(m.framesRead).toBeGreaterThanOrEqual(13);
    expect(m.framesAnalysed).toBeGreaterThanOrEqual(1);
  });
});

describe.skipIf(!haveModel)('YOLOX model (real ONNX, skipped when models/yolox_s.onnx is absent)', () => {
  it('loads, runs on a blank frame without detections and reports the inference time', async () => {
    const det = await YoloxDetector.create({ modelPath });
    const frame = synthFrame(0);
    await det.detect(frame); // warm-up
    const t0 = performance.now();
    const out = await det.detect(frame);
    const ms = performance.now() - t0;
    console.log(`YOLOX-s inference on this machine: ${ms.toFixed(0)} ms (640x360 frame, CPU)`);
    expect(out).toEqual([]);
    await det.close();
  }, 60_000);
});
