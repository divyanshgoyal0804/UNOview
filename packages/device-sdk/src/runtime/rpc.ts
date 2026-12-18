import { DeviceError, type DeviceErrorCode } from '../types.js';
import { dispatchMediaRpc, mediaErrorCode, MEDIA_RPC_METHODS, type MediaGateway, type MediaRpcMethod } from '../media/media-gateway.js';
import { MediaMtxError } from '../media/mediamtx-client.js';
import type { DeviceEvent, WatchState } from '../events/types.js';
import type { DeviceGateway } from './device-runtime.js';
import type { WorkforceEvent, WorkforceFaceShots, WorkforceHealth, WorkforceRpcHandler } from '../workforce/types.js';

/**
 * Edge <-> central wire protocol (JSON over WebSocket, edge dials out).
 * Version the protocol so central can refuse incompatible agents.
 */
export const EDGE_PROTOCOL_VERSION = 2;

export const RPC_METHODS = [
  'discover',
  'probe',
  'getStreamUri',
  'getRecordingSummary',
  'searchRecordings',
  'getPlaybackSource',
  'createMediaSession',
  'getMediaSession',
  'closeMediaSession',
  'invalidate',
  'ping',
  'ptzMove',
  'ptzStop',
  'ptzGetPresets',
  'ptzGotoPreset',
  'ptzSetPreset',
  'ptzRemovePreset',
  'ptzFocus',
  'ptzIris',
  'watchEvents',
  'unwatchEvents',
  'getSnapshot',
] as const satisfies readonly (keyof DeviceGateway)[];

export type DeviceRpcMethod = (typeof RPC_METHODS)[number];

/** Central -> edge only; handled by the edge agent's analytics module, not by a device gateway. */
export const ANALYTICS_RPC_METHODS = ['setAnalyticsConfig'] as const;
export type AnalyticsRpcMethod = (typeof ANALYTICS_RPC_METHODS)[number];
/** Edge-side handler for `setAnalyticsConfig` (validates the untrusted config itself). */
export type AnalyticsRpcHandler = (config: unknown) => Promise<unknown>;

/** Central -> edge only; handled by the edge agent's workforce module. */
export const WORKFORCE_RPC_METHODS = ['setWorkforceConfig', 'faceExtract', 'faceEmbedCrops'] as const;
export type WorkforceRpcMethod = (typeof WORKFORCE_RPC_METHODS)[number];

export type RpcMethod = DeviceRpcMethod | MediaRpcMethod | AnalyticsRpcMethod | WorkforceRpcMethod;

/** One line of edge-machine log output, shipped to central so operators do not need shell access to the box. */
export interface EdgeLogLine {
  /** ISO time the line was produced on the edge. */
  t: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  /** `agent`, `journal:<unit>` or `file:<name>`. */
  source: string;
  msg: string;
}

export type EdgeMessage =
  | { type: 'hello'; protocol: number; agentVersion: string; hostname: string; mediaHost: string }
  /** edge → central: an event from a watched device (or on-edge analytics). Fire-and-forget; central validates and deduplicates. */
  | { type: 'event'; event: DeviceEvent }
  /** edge → central: lifecycle of an event watch (e.g. `auth_failed`, so central stops asking). */
  | { type: 'watch'; key: string; state: WatchState; message?: string }
  /** edge → central: buffered attendance observations. Re-sent until acknowledged; idempotent by `eventId`. */
  | { type: 'workforce'; events: WorkforceEvent[] }
  /** central → edge: these event ids are stored (or permanently refused) and may leave the outbox. */
  | { type: 'workforceAck'; ids: string[] }
  | { type: 'workforceHealth'; health: WorkforceHealth }
  /** edge → central: face crops of an unidentified person (opt-in capture). Best effort, not acknowledged. */
  | ({ type: 'workforceFaces' } & WorkforceFaceShots)
  /** edge → central: log lines (best effort; secrets are redacted on the edge before sending). */
  | { type: 'log'; lines: EdgeLogLine[] }
  | { type: 'req'; id: string; method: RpcMethod; params: unknown[] }
  | { type: 'res'; id: string; ok: true; result: unknown }
  | { type: 'res'; id: string; ok: false; error: { code: string; message: string } };

/** JSON with Date round-tripping ({"$date": iso}). */
export function encodeMessage(msg: EdgeMessage): string {
  return JSON.stringify(msg, function (this: Record<string, unknown>, key, value) {
    const raw = this[key];
    return raw instanceof Date ? { $date: raw.toISOString() } : value;
  });
}

export function decodeMessage(text: string): EdgeMessage {
  const msg = JSON.parse(text, (_k, v) =>
    v && typeof v === 'object' && !Array.isArray(v) && typeof v.$date === 'string' && Object.keys(v).length === 1 ? new Date(v.$date) : v,
  ) as EdgeMessage;
  if (!msg || typeof msg !== 'object' || typeof (msg as { type?: unknown }).type !== 'string') throw new Error('invalid edge message');
  return msg;
}

/** Execute an RPC request against a local gateway (edge side). */
export async function dispatchRpc(gateway: DeviceGateway, method: string, params: unknown, media?: MediaGateway, analytics?: AnalyticsRpcHandler, workforce?: WorkforceRpcHandler): Promise<unknown> {
  if ((WORKFORCE_RPC_METHODS as readonly string[]).includes(method)) {
    if (!workforce) throw new DeviceError('NOT_SUPPORTED', 'this edge agent has no workforce module');
    if (!Array.isArray(params)) throw new DeviceError('BAD_RESPONSE', 'RPC params must be an array');
    if (method === 'setWorkforceConfig') return workforce.setConfig(params[0]);
    if (method === 'faceEmbedCrops') return workforce.embedCrops(params[0], params[1]);
    return workforce.extractFace(params[0]);
  }
  if (method === 'setAnalyticsConfig') {
    if (!analytics) throw new DeviceError('NOT_SUPPORTED', 'this edge agent has no analytics module');
    if (!Array.isArray(params)) throw new DeviceError('BAD_RESPONSE', 'RPC params must be an array');
    return analytics(params[0]);
  }
  if ((MEDIA_RPC_METHODS as readonly string[]).includes(method)) {
    if (!media) throw new DeviceError('NOT_SUPPORTED', 'this edge agent has no media gateway configured');
    if (!Array.isArray(params)) throw new DeviceError('BAD_RESPONSE', 'RPC params must be an array');
    return dispatchMediaRpc(media, method as MediaRpcMethod, params);
  }
  if (!(RPC_METHODS as readonly string[]).includes(method)) throw new DeviceError('NOT_SUPPORTED', `unknown RPC method ${method}`);
  if (!Array.isArray(params)) throw new DeviceError('BAD_RESPONSE', 'RPC params must be an array');
  const fn = (gateway as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method]!;
  return fn.apply(gateway, params);
}

export function rpcError(err: unknown): { code: string; message: string } {
  if (err instanceof MediaMtxError) return { code: mediaErrorCode(err), message: err.message };
  if (err instanceof DeviceError) return { code: err.code, message: err.message };
  return { code: 'DEVICE_FAULT', message: (err as Error)?.message ?? String(err) };
}

export function rpcErrorToDeviceError(e: { code: string; message: string }): DeviceError {
  return new DeviceError(e.code as DeviceErrorCode, e.message);
}
