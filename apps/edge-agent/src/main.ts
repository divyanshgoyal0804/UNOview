import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_ALLOWED_CIDRS, DEFAULT_DENIED_CIDRS, DeviceRuntime, LocalMediaGateway, MediaMtxClient, NetworkPolicy, RtspReplayProxy } from '@unoview/device-sdk';
import { z } from 'zod';
import { EdgeAgent } from './agent.js';
import { createEdgeAnalytics } from './analytics/index.js';
import { followJournal, LogShipper, tailFiles } from './logship.js';
import { createEdgeWorkforce } from './workforce/index.js';
import { faceModelProblem, loadFaceEngine } from './workforce/models.js';

const csv = (d: string[]) => z.string().optional().transform((v) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : d));

const env = z
  .object({
    CENTRAL_URL: z.string().url(),
    EDGE_TOKEN: z.string().min(20),
    /** Address the edge MediaMTX uses to pull from this agent's RTSP proxy (same machine: loopback). */
    EDGE_MEDIA_HOST: z.string().min(1).default('127.0.0.1'),
    /** MediaMTX running on this machine (API and WHEP are loopback-only). Media is disabled without a password. */
    EDGE_MEDIAMTX_API_URL: z.string().url().default('http://127.0.0.1:9997'),
    EDGE_MEDIAMTX_WEBRTC_URL: z.string().url().default('http://127.0.0.1:8889'),
    EDGE_MEDIAMTX_USER: z.string().default('unoview'),
    EDGE_MEDIAMTX_PASS: z.string().optional(),
    RTSP_PROXY_LISTEN_HOST: z.string().default('0.0.0.0'),
    RTSP_PROXY_PORT: z.coerce.number().int().default(8555),
    /** Restrict proxy clients to the central media gateway's address(es). Strongly recommended. */
    RTSP_PROXY_ALLOWED_CLIENTS: csv([]),
    DEVICE_ALLOWED_CIDRS: csv(DEFAULT_ALLOWED_CIDRS),
    DEVICE_DENIED_CIDRS: csv(DEFAULT_DENIED_CIDRS),
    CENTRAL_CA_FILE: z.string().optional(),
    /** On-edge analytics: FFmpeg binary (default: `ffmpeg` on PATH) and YOLOX model (default: models/yolox_s.onnx). */
    FFMPEG_PATH: z.string().optional(),
    ANALYTICS_MODEL_PATH: z.string().optional(),
    ANALYTICS_SCORE_THRESHOLD: z.coerce.number().min(0.05).max(0.99).default(0.4),
    ANALYTICS_THREADS: z.coerce.number().int().min(1).max(32).optional(),
    /** Workforce: set to `false` to forbid face processing on this machine (people are still counted). */
    WORKFORCE_FACE_RECOGNITION: z.string().optional(),
    WORKFORCE_FACE_MODEL_DIR: z.string().default('models'),
    WORKFORCE_FACE_THREADS: z.coerce.number().int().min(1).max(32).optional(),
    /** Where attendance events wait while central is unreachable. */
    /** Ship this machine's logs to the central web interface. `false` keeps them local. */
    EDGE_LOG_SHIPPING: z.string().optional(),
    /** systemd units whose journal is shipped too (Linux), e.g. `mediamtx,unoview-edge`. */
    EDGE_LOG_JOURNAL_UNITS: csv([]),
    /** Extra plain log files to follow (new lines only), e.g. a MediaMTX log file on non-systemd hosts. */
    EDGE_LOG_FILES: csv([]),
    WORKFORCE_OUTBOX_FILE: z.string().default(path.join('.edge', 'workforce-outbox.jsonl')),
  })
  .parse(process.env);

// Logs go to stdout and, unless disabled, to central's web interface (set once the agent exists; early lines queue).
let agent: EdgeAgent | undefined;
const shipping = !['0', 'false', 'no', 'off'].includes((env.EDGE_LOG_SHIPPING ?? '').toLowerCase());
const shipper = new LogShipper({ send: (lines) => agent?.send({ type: 'log', lines }) ?? false });
const log = (level: string, msg: string, data?: Record<string, unknown>) => {
  console.log(JSON.stringify({ t: new Date().toISOString(), level, msg, ...data }));
  if (shipping) shipper.pushAgent(level, msg, data);
};
if (shipping) {
  shipper.start();
  followJournal(env.EDGE_LOG_JOURNAL_UNITS, shipper, log);
  if (env.EDGE_LOG_FILES.length) tailFiles(env.EDGE_LOG_FILES, shipper);
}
process.on('uncaughtException', (err) => {
  log('error', 'uncaught exception', { error: err.stack ?? String(err) });
  shipper.flush();
  setTimeout(() => process.exit(1), 500).unref();
});
process.on('unhandledRejection', (reason) => log('error', 'unhandled rejection', { error: reason instanceof Error ? (reason.stack ?? reason.message) : String(reason) }));

if (!env.RTSP_PROXY_ALLOWED_CLIENTS.length) log('warn', 'RTSP_PROXY_ALLOWED_CLIENTS is empty: any host that can reach the proxy port can use session URLs');

const policy = new NetworkPolicy({ allowedCidrs: env.DEVICE_ALLOWED_CIDRS, deniedCidrs: env.DEVICE_DENIED_CIDRS, allowHostnames: false, deniedPorts: [] });
const proxy = new RtspReplayProxy({
  listenHost: env.RTSP_PROXY_LISTEN_HOST,
  listenPort: env.RTSP_PROXY_PORT,
  advertiseHost: env.EDGE_MEDIA_HOST,
  policy,
  // Analytics reads its own proxy sessions over loopback, so loopback is always an allowed client.
  ...(env.RTSP_PROXY_ALLOWED_CLIENTS.length && { allowedClients: [...new Set([...env.RTSP_PROXY_ALLOWED_CLIENTS, '127.0.0.1', '::1'])] }),
});
proxy.on('sessionError', (sessionId: string, err: Error) => log('warn', 'rtsp proxy session error', { sessionId, error: err.message }));
await proxy.start();
// Device events go to central through the agent (created below; events before connect are dropped).
const runtime = new DeviceRuntime({
  policy,
  proxy,
  log: (level, msg, data) => log(level, msg, data),
  onEvent: (event) => void agent?.sendEvent(event),
  onWatchState: (key, state, message) => agent?.sendWatchState(key, state, message),
});
const media = env.EDGE_MEDIAMTX_PASS
  ? new LocalMediaGateway(
      new MediaMtxClient({ apiUrl: env.EDGE_MEDIAMTX_API_URL, webrtcUrl: env.EDGE_MEDIAMTX_WEBRTC_URL, user: env.EDGE_MEDIAMTX_USER, pass: env.EDGE_MEDIAMTX_PASS }),
    )
  : undefined;
if (!media) log('warn', 'EDGE_MEDIAMTX_PASS is not set: live/playback video for this site is disabled');
const analytics = createEdgeAnalytics({
  runtime,
  sendEvent: (e) => agent?.sendEvent(e) ?? false,
  log,
  proxyListenHost: env.RTSP_PROXY_LISTEN_HOST,
  scoreThreshold: env.ANALYTICS_SCORE_THRESHOLD,
  ...(env.ANALYTICS_THREADS && { threads: env.ANALYTICS_THREADS }),
});
const faceDir = path.resolve(env.WORKFORCE_FACE_MODEL_DIR);
const faceEnabled = !['0', 'false', 'no', 'off'].includes((env.WORKFORCE_FACE_RECOGNITION ?? '').toLowerCase());
const faceProblem = faceEnabled ? faceModelProblem(faceDir) : null;
if (faceProblem) log('warn', `face recognition unavailable: ${faceProblem}`);
const workforce = createEdgeWorkforce({
  scheduler: analytics.scheduler,
  openSource: (cam) => analytics.openSource(cam, cam.fps, cam.frameWidth),
  loadFaces: () => loadFaceEngine(faceDir, env.WORKFORCE_FACE_THREADS),
  faceEnabled,
  send: (message) => agent?.send(message) ?? false,
  outboxFile: path.resolve(env.WORKFORCE_OUTBOX_FILE),
  log,
});
agent = new EdgeAgent({
  centralUrl: env.CENTRAL_URL,
  token: env.EDGE_TOKEN,
  mediaHost: env.EDGE_MEDIA_HOST,
  gateway: runtime,
  analytics: analytics.handler,
  workforce: workforce.handler,
  onWorkforceAck: workforce.onAck,
  ...(media && { media }),
  ...(env.CENTRAL_CA_FILE && { ca: readFileSync(env.CENTRAL_CA_FILE, 'utf8') }),
  onDisconnect: () => {
    runtime.stopAllWatches();
    analytics.stop(); // central pushes the config again after reconnecting
    workforce.onDisconnect(); // attendance cameras keep running; events queue until central is back
  },
  log,
});
agent.start();
log('info', 'edge agent started', { proxyPort: proxy.listeningPort, central: new URL(env.CENTRAL_URL).host });

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    agent?.stop();
    shipper.stop();
    await workforce.close();
    await analytics.close();
    await runtime.close();
    await proxy.stop();
    process.exit(0);
  });
}
