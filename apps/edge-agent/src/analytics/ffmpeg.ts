import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import type { Frame, FrameSource } from './types.js';

export const FRAME_WIDTH = 640;

export function ffmpegPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.FFMPEG_PATH?.trim() || 'ffmpeg';
}

/** Runs `ffmpeg -version`; null when it works, otherwise a short reason. */
export function checkFfmpeg(path: string): string | null {
  const r = spawnSync(path, ['-version'], { timeout: 10_000, encoding: 'utf8' });
  if (r.error) return `FFmpeg not found or not runnable (${path}): ${(r.error as Error).message}`;
  if (r.status !== 0) return `FFmpeg exited with status ${r.status} (${path})`;
  return null;
}

export const clampFps = (fps: number): number => Math.min(5, Math.max(1, Number.isFinite(fps) ? fps : 2));

export const VAAPI_DEVICE = '/dev/dri/renderD128';
export type Hwaccel = 'vaapi' | null;

const deviceUsable = (): boolean => {
  try {
    accessSync(VAAPI_DEVICE, constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

/** EDGE_HWACCEL = auto (default) | vaapi | off. `auto` uses VAAPI only on Linux with a readable+writable render node. */
export function chooseDecoder(opts: { platform?: string; env?: NodeJS.ProcessEnv; deviceUsable?: () => boolean } = {}): Hwaccel {
  const mode = (opts.env ?? process.env).EDGE_HWACCEL?.trim().toLowerCase() || 'auto';
  if (mode === 'off') return null;
  if (mode === 'vaapi') return 'vaapi';
  return (opts.platform ?? process.platform) === 'linux' && (opts.deviceUsable ?? deviceUsable)() ? 'vaapi' : null;
}

// Decided once per process; a runtime failure disables hardware decoding for every later source.
let decoder: Hwaccel | undefined;
let hwFailed = false;
let hwWarned = false;
/** The decoder new FFmpeg processes use (null = CPU). */
export function currentDecoder(): Hwaccel {
  if (hwFailed) return null;
  return (decoder ??= chooseDecoder());
}
export const decoderLabel = (): string => (currentDecoder() === 'vaapi' ? 'Intel GPU (VAAPI)' : 'CPU');
export function resetHwaccelForTests(): void {
  decoder = undefined;
  hwFailed = false;
  hwWarned = false;
}

const HW_FAILURE = /(?:vaapi|hwaccel).*(?:error|fail|cannot|unsupported)|Failed to (initialise|initialize|create)|No VA display|Device creation failed|No device available for decoder/i;

/** Arguments for one camera: RTSP over TCP, `fps` frames/s, then scaled to 640 px (or `width`) wide keeping aspect, raw rgb24 on stdout. */
export function ffmpegArgs(input: string, fps: number, width?: number, hwaccel?: 'vaapi' | null): string[] {
  const rtsp = /^rtsp:\/\//i.test(input);
  return [
    '-hide_banner',
    '-nostdin',
    '-loglevel',
    'info',
    ...(rtsp ? ['-rtsp_transport', 'tcp'] : []),
    // VAAPI decodes on the Intel GPU; frames are downloaded to system memory so the CPU filter chain below is unchanged.
    ...(hwaccel === 'vaapi' ? ['-hwaccel', 'vaapi', '-hwaccel_device', VAAPI_DEVICE] : []),
    '-i',
    input,
    '-an',
    '-sn',
    '-dn',
    '-vf',
    // Drop to the target rate first, then scale only the frames we keep (scaling every frame of a 25 fps stream
    // and discarding most of them costs ~2.6x the CPU). A wider frame is never upscaled from a small stream.
    `fps=${clampFps(fps)},` + (width ? `scale='min(${width},iw)':-2` : `scale=${FRAME_WIDTH}:-2`),
    '-r',
    String(clampFps(fps)),
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgb24',
    'pipe:1',
  ];
}

/** Output size announced by FFmpeg on stderr (`Output #0 ... Video: rawvideo ..., rgb24(...), 640x360 [SAR ...`). */
export function parseOutputSize(stderr: string): { width: number; height: number } | null {
  const i = stderr.indexOf('Output #0');
  if (i < 0) return null;
  const m = /Video: rawvideo[^\n]*?,\s*(\d{2,5})x(\d{2,5})[\s,[]/.exec(stderr.slice(i));
  return m ? { width: Number(m[1]), height: Number(m[2]) } : null;
}

/** Strip user:pass@ from anything URL-like before it can reach a log. */
export const scrub = (text: string): string => text.replace(/(\w+:\/\/)[^/@\s]+@/g, '$1***@');

export interface FfmpegSourceOptions {
  ffmpeg: string;
  fps: number;
  /** Maximum frame width (default 640, always scaled to it). */
  width?: number;
  /**
   * Where to read from. Production: an RTSP URL of the local proxy session (no camera credentials), plus a
   * `close` that tears the session down. Tests: a file path.
   */
  resolveInput(): Promise<{ input: string; close?(): Promise<void> | void }>;
  /** No data for this long = the process is killed and the source reports an exit. Default 20 s. */
  stallMs?: number;
  /** Override the process-wide decoder choice (tests). Default: `currentDecoder()`. */
  hwaccel?: Hwaccel;
  log?(level: string, msg: string, data?: Record<string, unknown>): void;
}

/** One FFmpeg child per camera producing rgb24 frames on stdout. */
export class FfmpegFrameSource implements FrameSource {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private closeInput: (() => Promise<void> | void) | undefined;
  private stopped = false;
  private watchdog: NodeJS.Timeout | null = null;

  constructor(private readonly opts: FfmpegSourceOptions) {}

  start(handlers: { onFrame(frame: Frame): void; onExit(reason: string): void }): void {
    void this.run(handlers).catch((err) => this.finish(handlers, `failed to start: ${scrub((err as Error).message)}`));
  }

  private finished = false;
  private finish(handlers: { onExit(reason: string): void }, reason: string): void {
    if (this.finished) return;
    this.finished = true;
    if (this.watchdog) clearTimeout(this.watchdog);
    void Promise.resolve(this.closeInput?.()).catch(() => undefined);
    if (!this.stopped) handlers.onExit(reason);
  }

  private async run(handlers: { onFrame(frame: Frame): void; onExit(reason: string): void }): Promise<void> {
    const { input, close } = await this.opts.resolveInput();
    this.closeInput = close;
    if (this.stopped) {
      void Promise.resolve(close?.()).catch(() => undefined);
      return;
    }
    const wanted = this.opts.hwaccel === undefined ? currentDecoder() : this.opts.hwaccel;
    this.launch(handlers, input, hwFailed ? null : wanted);
  }

  private launch(handlers: { onFrame(frame: Frame): void; onExit(reason: string): void }, input: string, hw: Hwaccel): void {
    if (this.stopped) return this.finish(handlers, 'stopped');
    if (this.watchdog) clearTimeout(this.watchdog);
    const proc = spawn(this.opts.ffmpeg, ffmpegArgs(input, this.opts.fps, this.opts.width, hw), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.proc = proc;
    const stall = this.opts.stallMs ?? 20_000;
    const kick = () => {
      if (this.watchdog) clearTimeout(this.watchdog);
      this.watchdog = setTimeout(() => proc.kill('SIGKILL'), stall);
      this.watchdog.unref();
    };
    kick();

    let stderr = '';
    let size: { width: number; height: number } | null = null;
    let frameBytes = 0;
    let gotFrame = false;
    let fellBack = false;
    const fallBack = (reason: string): void => {
      if (fellBack || this.stopped) return;
      fellBack = true;
      hwFailed = true;
      if (!hwWarned) {
        hwWarned = true;
        this.opts.log?.('warn', 'hardware video decoding unavailable, using CPU', { reason: scrub(reason).slice(0, 200) });
      }
      this.launch(handlers, input, null);
    };
    let acc: Buffer | null = null;
    let filled = 0;
    const early: Buffer[] = [];

    const feed = (chunk: Buffer) => {
      let off = 0;
      while (off < chunk.length) {
        if (!acc) acc = Buffer.allocUnsafe(frameBytes);
        const n = Math.min(frameBytes - filled, chunk.length - off);
        chunk.copy(acc, filled, off, off + n);
        filled += n;
        off += n;
        if (filled === frameBytes) {
          const data = acc;
          acc = null;
          filled = 0;
          gotFrame = true;
          handlers.onFrame({ width: size!.width, height: size!.height, data, at: Date.now() });
        }
      }
    };

    proc.stdout.on('data', (chunk: Buffer) => {
      if (fellBack || this.stopped) return;
      kick();
      if (!size) {
        early.push(chunk); // stderr (carrying the output size) may trail stdout by a tick
        return;
      }
      feed(chunk);
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('latin1')).slice(-8192);
      if (hw && !gotFrame && !fellBack && HW_FAILURE.test(stderr)) {
        const line = stderr.split(/\r?\n/).filter((l) => HW_FAILURE.test(l)).pop() ?? 'hwaccel failure';
        proc.removeAllListeners('close');
        proc.kill('SIGKILL');
        return fallBack(line.trim());
      }
      if (!size) {
        const s = parseOutputSize(stderr);
        if (s) {
          size = s;
          frameBytes = s.width * s.height * 3;
          for (const c of early.splice(0)) feed(c);
        }
      }
    });
    proc.stdin.on('error', () => undefined);
    proc.on('error', (err) => this.finish(handlers, `FFmpeg could not be started: ${scrub(err.message)}`));
    proc.on('close', (code, signal) => {
      if (hw && !gotFrame && !this.stopped) {
        const line = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? '';
        return fallBack(line || `FFmpeg exited (code ${code ?? 'none'}) before the first frame`);
      }
      const tail = scrub(stderr.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? '').slice(0, 200);
      this.finish(handlers, `FFmpeg exited (code ${code ?? 'none'}${signal ? `, ${signal}` : ''})${tail ? `: ${tail}` : ''}`);
    });
  }

  stop(): void {
    this.stopped = true;
    if (this.watchdog) clearTimeout(this.watchdog);
    this.proc?.kill('SIGKILL');
    if (!this.finished) {
      this.finished = true;
      void Promise.resolve(this.closeInput?.()).catch(() => undefined);
    }
  }
}
