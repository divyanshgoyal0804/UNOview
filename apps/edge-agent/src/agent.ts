import os from 'node:os';
import {
  decodeMessage,
  dispatchRpc,
  EDGE_PROTOCOL_VERSION,
  encodeMessage,
  rpcError,
  type DeviceEvent,
  type AnalyticsRpcHandler,
  type DeviceGateway,
  type MediaGateway,
  type WatchState,
  type EdgeMessage,
  type WorkforceRpcHandler,
} from '@unoview/device-sdk';
import WebSocket from 'ws';

export interface EdgeAgentOptions {
  /** wss://central.example.com/api/edge/connect */
  centralUrl: string;
  /** `<agentId>.<secret>` issued by the central admin UI/API. */
  token: string;
  /** Address the central media gateway uses to reach this agent's RTSP proxy (e.g. Tailscale IP). */
  mediaHost: string;
  gateway: DeviceGateway;
  /** MediaMTX running on this machine; serves WebRTC for this site. Media RPCs are refused when absent. */
  media?: MediaGateway;
  /** Handles the `setAnalyticsConfig` RPC (on-edge analytics). Refused with NOT_SUPPORTED when absent. */
  analytics?: AnalyticsRpcHandler;
  /** Handles `setWorkforceConfig` / `faceExtract`. Refused with NOT_SUPPORTED when absent. */
  workforce?: WorkforceRpcHandler;
  /** Central stored these attendance events. */
  onWorkforceAck?: (ids: string[]) => void;
  version?: string;
  /** Pin the central server's TLS certificate authority (PEM). */
  ca?: string;
  /** Called whenever the connection to central is lost (e.g. stop event watches; central re-requests them on reconnect). */
  onDisconnect?: () => void;
  log?: (level: 'info' | 'warn' | 'error', msg: string, data?: Record<string, unknown>) => void;
}

/**
 * Outbound-only connection to the central platform. The agent never listens on
 * the WAN; it dials out, authenticates with its token, and executes device RPCs
 * locally. Reconnects with capped exponential backoff + jitter.
 */
export class EdgeAgent {
  private ws: WebSocket | null = null;
  private stopped = false;
  private attempt = 0;
  private timer: NodeJS.Timeout | null = null;
  connected = false;

  constructor(private readonly opts: EdgeAgentOptions) {
    const u = new URL(opts.centralUrl);
    if (u.protocol !== 'wss:' && u.protocol !== 'ws:') throw new Error('centralUrl must be ws:// or wss://');
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.ws?.close(1000, 'agent stopping');
  }

  /**
   * Forward an event (device or on-edge analytics) to central. Fire-and-forget: events raised while
   * disconnected, or while the socket is backed up, are dropped (alerts are real-time, not a queue).
   */
  sendEvent(event: DeviceEvent): boolean {
    const ws = this.ws;
    if (!this.connected || !ws || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 2 * 1024 * 1024) return false;
    ws.send(encodeMessage({ type: 'event', event }));
    return true;
  }

  /** Send a workforce message; false when not connected (the caller keeps it and retries). */
  send(message: EdgeMessage): boolean {
    const ws = this.ws;
    if (!this.connected || !ws || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 2 * 1024 * 1024) return false;
    ws.send(encodeMessage(message));
    return true;
  }

  sendWatchState(key: string, state: WatchState, message?: string): void {
    const ws = this.ws;
    if (!this.connected || !ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(encodeMessage({ type: 'watch', key, state, ...(message && { message: message.slice(0, 300) }) }));
  }

  private log(level: 'info' | 'warn' | 'error', msg: string, data?: Record<string, unknown>) {
    this.opts.log?.(level, msg, data);
  }

  private connect(): void {
    const ws = new WebSocket(this.opts.centralUrl, {
      headers: { Authorization: `Bearer ${this.opts.token}` },
      handshakeTimeout: 10_000,
      maxPayload: 8 * 1024 * 1024,
      ...(this.opts.ca && { ca: this.opts.ca }),
    });
    this.ws = ws;
    ws.on('open', () => {
      this.attempt = 0;
      this.connected = true;
      this.log('info', 'connected to central');
      ws.send(
        encodeMessage({
          type: 'hello',
          protocol: EDGE_PROTOCOL_VERSION,
          agentVersion: this.opts.version ?? '0.1.0',
          hostname: os.hostname(),
          mediaHost: this.opts.mediaHost,
        }),
      );
    });
    ws.on('message', (data) => void this.onMessage(ws, String(data)));
    ws.on('unexpected-response', (_req, res) => {
      this.log('error', 'central refused connection', { status: res.statusCode });
    });
    ws.on('error', (err) => this.log('warn', 'connection error', { error: err.message }));
    ws.on('close', (code) => {
      this.connected = false;
      try {
        this.opts.onDisconnect?.();
      } catch {
        /* never let a hook break reconnection */
      }
      if (this.stopped) return;
      const delay = Math.min(60_000, 1000 * 2 ** Math.min(this.attempt++, 6)) * (0.5 + Math.random() / 2);
      this.log('warn', 'disconnected; reconnecting', { code, delayMs: Math.round(delay) });
      this.timer = setTimeout(() => this.connect(), delay);
    });
  }

  private async onMessage(ws: WebSocket, text: string): Promise<void> {
    let msg;
    try {
      msg = decodeMessage(text);
    } catch {
      return;
    }
    if (msg.type === 'workforceAck') {
      if (Array.isArray(msg.ids)) this.opts.onWorkforceAck?.(msg.ids.filter((i) => typeof i === 'string'));
      return;
    }
    if (msg.type !== 'req') return;
    try {
      const result = await dispatchRpc(this.opts.gateway, msg.method, msg.params, this.opts.media, this.opts.analytics, this.opts.workforce);
      ws.send(encodeMessage({ type: 'res', id: msg.id, ok: true, result: result ?? null }));
    } catch (err) {
      ws.send(encodeMessage({ type: 'res', id: msg.id, ok: false, error: rpcError(err) }));
    }
  }
}
