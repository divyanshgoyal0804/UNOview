import { existsSync } from 'node:fs';
import path from 'node:path';
import type { AnalyticsCameraConfig, AnalyticsRpcHandler, DeviceEvent, DeviceRuntime } from '@unoview/device-sdk';
import { parseAnalyticsConfig } from './config.js';
import { checkFfmpeg, decoderLabel, ffmpegPath, FfmpegFrameSource } from './ffmpeg.js';
import { AnalyticsManager } from './manager.js';
import { InferenceScheduler } from './scheduler.js';
import type { Detector, FrameSource, LogFn } from './types.js';
import { YoloxDetector } from './yolox.js';

export * from './types.js';
export { AnalyticsManager } from './manager.js';
export { parseAnalyticsConfig } from './config.js';

export interface EdgeAnalyticsOptions {
  runtime: DeviceRuntime;
  sendEvent(event: DeviceEvent): boolean;
  log: LogFn;
  /** Host:port rewriting for FFmpeg: the proxy listens on `listenHost`; loopback/wildcard listeners are reached via 127.0.0.1. */
  proxyListenHost: string;
  modelPath?: string;
  scoreThreshold?: number;
  threads?: number;
  env?: NodeJS.ProcessEnv;
}

export interface EdgeAnalytics {
  /** `setAnalyticsConfig` RPC handler. */
  handler: AnalyticsRpcHandler;
  /** Stop all cameras (central disconnected). */
  stop(): void;
  close(): Promise<void>;
  /** null = ready; otherwise why analytics is off. */
  disabledReason: string | null;
  /** The shared person-detection queue and frame source factory, also used by the workforce module. */
  scheduler: InferenceScheduler;
  openSource(camera: { ref: AnalyticsCameraConfig['ref']; profileToken: string }, fps: number, width?: number): FrameSource;
}

export const DEFAULT_MODEL_PATH = path.resolve('models', 'yolox_s.onnx');

/** Rewrite a proxy session URL so FFmpeg connects over loopback (the proxy's advertised host may be a VPN address). */
export function localProxyUrl(url: string, listenHost: string): string {
  if (!['127.0.0.1', '0.0.0.0', '::', '::1', 'localhost'].includes(listenHost)) return url;
  const u = new URL(url);
  u.hostname = '127.0.0.1';
  return u.toString();
}

export function createEdgeAnalytics(opts: EdgeAnalyticsOptions): EdgeAnalytics {
  const env = opts.env ?? process.env;
  const ffmpeg = ffmpegPath(env);
  const modelPath = opts.modelPath ?? env.ANALYTICS_MODEL_PATH ?? DEFAULT_MODEL_PATH;
  const ffmpegProblem = checkFfmpeg(ffmpeg);
  const modelProblem = existsSync(modelPath) ? null : `YOLOX model not found at ${modelPath} (run the setup script or set ANALYTICS_MODEL_PATH)`;
  const disabledReason = ffmpegProblem ?? modelProblem;
  if (disabledReason) opts.log('warn', `analytics disabled: ${disabledReason}`);
  else {
    opts.log('info', 'analytics ready', { ffmpeg, model: path.basename(modelPath) });
    opts.log('info', `video decoding: ${decoderLabel()}`);
  }

  const loadDetector = async () => {
    const t0 = Date.now();
    const d = await YoloxDetector.create({ modelPath, ...(opts.scoreThreshold !== undefined && { scoreThreshold: opts.scoreThreshold }), ...(opts.threads !== undefined && { threads: opts.threads }) });
    opts.log('info', 'analytics model loaded', { ms: Date.now() - t0 });
    return d;
  };
  let detector: Promise<Detector> | null = null;
  // One person-detection queue for the whole process, so CPU use stays bounded however many features are on.
  const scheduler = new InferenceScheduler(() => (detector ??= loadDetector().catch((err) => {
    detector = null;
    throw err;
  })));
  const openSource = (cam: { ref: AnalyticsCameraConfig['ref']; profileToken: string }, fps: number, width?: number): FrameSource =>
    new FfmpegFrameSource({
      ffmpeg,
      fps,
      log: opts.log,
      ...(width && { width }),
      // The camera URL and credentials stay inside the proxy session; FFmpeg only ever sees the loopback proxy URL.
      resolveInput: async () => {
        const uri = await opts.runtime.getStreamUri(cam.ref, cam.profileToken);
        const session = await opts.runtime.createMediaSession({ upstreamUri: uri.uri, credentials: cam.ref.target.credentials, mode: 'passthrough', ttlMs: null });
        return { input: localProxyUrl(session.url, opts.proxyListenHost), close: () => opts.runtime.closeMediaSession(session.id) };
      },
    });

  const manager = new AnalyticsManager({
    disabledReason,
    log: opts.log,
    sendEvent: opts.sendEvent,
    loadDetector,
    scheduler,
    openSource,
  });

  return {
    disabledReason,
    handler: async (raw) => manager.setConfig(parseAnalyticsConfig(raw)),
    stop: () => manager.stopAll(),
    scheduler,
    openSource,
    close: async () => {
      await manager.close();
      scheduler.close();
      await (await detector?.catch(() => null))?.close?.();
    },
  };
}
