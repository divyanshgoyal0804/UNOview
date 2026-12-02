import { readFileSync } from 'node:fs';
import { DEFAULT_ALLOWED_CIDRS, DEFAULT_DENIED_CIDRS, DeviceRuntime, LocalMediaGateway, MediaMtxClient, NetworkPolicy, RtspReplayProxy } from '@unoview/device-sdk';
import { z } from 'zod';
import { EdgeAgent } from './agent.js';
import { createEdgeAnalytics } from './analytics/index.js';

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
  })
  .parse(process.env);

const log = (level: string, msg: string, data?: Record<string, unknown>) =>
  console.log(JSON.stringify({ t: new Date().toISOString(), level, msg, ...data }));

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
let agent: EdgeAgent | undefined;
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
agent = new EdgeAgent({
  centralUrl: env.CENTRAL_URL,
  token: env.EDGE_TOKEN,
  mediaHost: env.EDGE_MEDIA_HOST,
  gateway: runtime,
  analytics: analytics.handler,
  ...(media && { media }),
  ...(env.CENTRAL_CA_FILE && { ca: readFileSync(env.CENTRAL_CA_FILE, 'utf8') }),
  onDisconnect: () => {
    runtime.stopAllWatches();
    analytics.stop(); // central pushes the config again after reconnecting
  },
  log,
});
agent.start();
log('info', 'edge agent started', { proxyPort: proxy.listeningPort, central: new URL(env.CENTRAL_URL).host });

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    agent?.stop();
    await analytics.close();
    await runtime.close();
    await proxy.stop();
    process.exit(0);
  });
}
