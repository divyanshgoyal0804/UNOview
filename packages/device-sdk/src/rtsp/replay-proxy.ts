import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import type { NetworkPolicy } from '../security/network-policy.js';
import { RtspAuthenticator } from './auth.js';
import {
  formatClock,
  getHeader,
  removeHeader,
  requestParts,
  RtspStreamParser,
  serialize,
  setHeader,
  statusCode,
  type RtspMessage,
} from './message.js';

/**
 * RTSP replay proxy.
 *
 * Sits between an RTSP client that cannot speak ONVIF replay extensions
 * (MediaMTX / FFmpeg) and an NVR or camera:
 *
 *   MediaMTX --rtsp--> [proxy: rewrite URLs, inject Require/Range/Scale, do upstream auth] --rtsp--> NVR
 *
 * - The client only ever sees `rtsp://<proxy>/replay/<sessionId>/...`; device
 *   addresses and credentials stay inside the proxy.
 * - ONVIF Streaming Spec replay: `Require: onvif-replay`, `Range: clock=<start>-[end]`,
 *   optional `Scale`, TCP interleaved transport only.
 * - After PLAY, interleaved RTP/RTCP frames are forwarded without copying/parsing.
 */

export interface ReplaySessionSpec {
  /** Upstream RTSP URI without credentials. Validated against network policy. */
  upstreamUri: string;
  credentials: { username: string; password: string };
  /** `onvif-replay` injects ONVIF headers; `passthrough` only proxies (vendor URLs, live). */
  mode: 'onvif-replay' | 'passthrough';
  start?: Date;
  end?: Date;
  /** Playback speed (ONVIF Scale). 1 = real time. Negative = reverse (if device supports). */
  scale?: number;
  /** Idle expiry; `null` = never (live streams). Default: proxy sessionTtlMs. */
  ttlMs?: number | null;
  /**
   * Vendor playback URLs carry the start time in a query parameter. When set, a
   * reconnect rewrites it so playback resumes where it stopped instead of restarting.
   * `offsetMs` converts UTC to the device wall clock the URL expects.
   */
  timeParam?: { name: string; format: 'dahua' | 'compact'; offsetMs: number };
}

export interface ReplaySessionInfo {
  id: string;
  /** URL to give to MediaMTX / FFmpeg. */
  url: string;
  mode: ReplaySessionSpec['mode'];
  start?: Date;
  end?: Date;
  scale: number;
  createdAt: Date;
  /** Wall-clock time the upstream answered the latest PLAY 200. */
  playStartedAt?: Date;
  /** Media time requested by the latest PLAY (UTC). Position = this + (now - playStartedAt) * scale. */
  playPosition?: Date;
  /** Number of upstream PLAYs (1 = first play; more = resumed after a drop). */
  plays: number;
  activeConnections: number;
  lastError?: string;
}

export interface ReplayProxyOptions {
  /** Interface to listen on. Keep internal (127.0.0.1 or a private docker network). */
  listenHost: string;
  listenPort: number;
  /** Host the media gateway uses to reach the proxy (e.g. `server` in docker compose). */
  advertiseHost: string;
  policy: NetworkPolicy;
  /** Unused sessions expire after this. Default 10 min. */
  sessionTtlMs?: number;
  /** Only accept proxy clients from these IPs/CIDRs. Default: any. */
  allowedClients?: string[];
  connectTimeoutMs?: number;
}

interface Session {
  info: ReplaySessionInfo;
  spec: ReplaySessionSpec;
  upstream: URL;
  sockets: Set<net.Socket>;
  timer: NodeJS.Timeout | null;
  ttl: number | null;
  /** When the last upstream-playing connection closed. */
  lastStop?: number;
}

export class RtspReplayProxy extends EventEmitter<{
  play: [ReplaySessionInfo];
  sessionError: [string, Error];
  closed: [string];
}> {
  private server: net.Server | null = null;
  private readonly sessions = new Map<string, Session>();
  private readonly allowedClients: net.BlockList | null;
  private port = 0;

  constructor(private readonly opts: ReplayProxyOptions) {
    super();
    if (opts.allowedClients?.length) {
      this.allowedClients = new net.BlockList();
      for (const entry of opts.allowedClients) {
        const [addr, prefix] = entry.split('/');
        if (prefix) this.allowedClients.addSubnet(addr!, Number(prefix), net.isIPv6(addr!) ? 'ipv6' : 'ipv4');
        else this.allowedClients.addAddress(addr!, net.isIPv6(addr!) ? 'ipv6' : 'ipv4');
      }
    } else {
      this.allowedClients = null;
    }
  }

  get listeningPort(): number {
    return this.port;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const server = net.createServer((socket) => this.handleClient(socket));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.opts.listenPort, this.opts.listenHost, () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.port = (server.address() as net.AddressInfo).port;
    this.server = server;
  }

  async stop(): Promise<void> {
    for (const id of [...this.sessions.keys()]) this.closeSession(id);
    const server = this.server;
    this.server = null;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  createSession(spec: ReplaySessionSpec): ReplaySessionInfo {
    const decision = this.opts.policy.checkUrl(spec.upstreamUri, 'media');
    if (!decision.ok) throw new Error(`upstream rejected by network policy: ${decision.reason}`);
    const upstream = decision.url;
    if (upstream.protocol !== 'rtsp:') throw new Error('only rtsp:// upstreams are supported by the replay proxy');
    if (upstream.username || upstream.password) throw new Error('credentials must be passed separately, not in the URI');
    if (spec.scale !== undefined && (!Number.isFinite(spec.scale) || spec.scale === 0 || Math.abs(spec.scale) > 16)) {
      throw new Error('scale must be a non-zero number between -16 and 16');
    }
    const id = randomBytes(16).toString('hex');
    const pathAndQuery = `${upstream.pathname}${upstream.search}`;
    const url = `rtsp://${this.opts.advertiseHost}:${this.port}/replay/${id}/o0${pathAndQuery}`;
    const info: ReplaySessionInfo = {
      id,
      url,
      mode: spec.mode,
      ...(spec.start && { start: spec.start }),
      ...(spec.end && { end: spec.end }),
      scale: spec.scale ?? 1,
      createdAt: new Date(),
      activeConnections: 0,
      plays: 0,
    };
    const ttl = spec.ttlMs === null ? null : (spec.ttlMs ?? this.opts.sessionTtlMs ?? 10 * 60_000);
    const session: Session = {
      info,
      spec,
      upstream,
      sockets: new Set(),
      timer: ttl === null ? null : setTimeout(() => this.expire(id), ttl),
      ttl,
    };
    session.timer?.unref();
    this.sessions.set(id, session);
    return { ...info };
  }

  listSessions(): ReplaySessionInfo[] {
    return [...this.sessions.values()].map((s) => ({ ...s.info }));
  }

  getSession(id: string): ReplaySessionInfo | undefined {
    const s = this.sessions.get(id);
    return s ? { ...s.info } : undefined;
  }

  closeSession(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    if (s.timer) clearTimeout(s.timer);
    for (const sock of s.sockets) sock.destroy();
    this.sessions.delete(id);
    this.emit('closed', id);
  }

  private expire(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    if (s.info.activeConnections > 0) {
      // Still streaming: re-arm.
      s.timer = setTimeout(() => this.expire(id), s.ttl ?? 10 * 60_000);
      s.timer.unref();
      return;
    }
    this.closeSession(id);
  }

  private handleClient(client: net.Socket): void {
    const remote = (client.remoteAddress ?? '').replace(/^::ffff:/, '');
    if (this.allowedClients && !this.allowedClients.check(remote, net.isIPv6(remote) ? 'ipv6' : 'ipv4')) {
      client.destroy();
      return;
    }
    client.setNoDelay(true);
    new ProxyConnection(this, client, (id) => this.sessions.get(id), this.opts.connectTimeoutMs ?? 5000).run();
  }

  /** @internal */
  _attach(session: Session, socket: net.Socket): void {
    session.sockets.add(socket);
    session.info.activeConnections += 1;
    socket.once('close', () => {
      session.sockets.delete(socket);
      session.info.activeConnections = Math.max(0, session.info.activeConnections - 1);
      session.lastStop = Date.now();
    });
  }

  /** @internal */
  _played(session: Session, position: Date | undefined): void {
    session.info.playStartedAt = new Date();
    if (position) session.info.playPosition = position;
    session.info.plays += 1;
    this.emit('play', { ...session.info });
  }

  /**
   * @internal Media position to resume from on the next connection: where the
   * previous upstream PLAY had got to when it stopped.
   */
  _resumePosition(session: Session): Date | undefined {
    const { playStartedAt, playPosition } = session.info;
    if (!playStartedAt || !playPosition) return session.spec.start;
    // Only count time the stream was actually flowing (not idle time after the viewer left).
    const until = session.lastStop && session.lastStop > playStartedAt.getTime() ? session.lastStop : Date.now();
    const pos = new Date(playPosition.getTime() + (until - playStartedAt.getTime()) * (session.spec.scale ?? 1));
    if (session.spec.end && pos >= session.spec.end) return session.spec.start;
    return pos;
  }

  /** @internal */
  _error(session: Session | null, err: Error): void {
    if (session) session.info.lastError = err.message;
    // Per-session failures are normal (camera drops, client hangs up). Never use the 'error'
    // event name: an EventEmitter with no 'error' listener throws and would kill the process.
    this.emit('sessionError', session?.info.id ?? 'unknown', err);
  }

  /** @internal */
  get _advertiseOrigin(): string {
    return `rtsp://${this.opts.advertiseHost}:${this.port}`;
  }
}

const PATH_RE = /^rtsp:\/\/[^/]+\/replay\/([0-9a-f]{32})\/o(\d+)(\/.*|\?.*)?$/i;
const INJECT_REQUIRE = new Set(['DESCRIBE', 'SETUP', 'PLAY', 'PAUSE']);

class ProxyConnection {
  private session: Session | null = null;
  private upstream: net.Socket | null = null;
  private readonly clientParser = new RtspStreamParser();
  private readonly upstreamParser = new RtspStreamParser();
  private auth: RtspAuthenticator | null = null;
  /** Upstream authorities seen, index = o<n> in proxy URLs. o0 is the configured upstream. */
  private origins: string[] = [];
  private pending = new Map<string, { msg: RtspMessage; retried: boolean }>();
  private queue: Buffer[] = [];
  private closed = false;
  /** Media position this connection plays from (resume-aware). */
  private position: Date | undefined;
  /** Vendor URL time-parameter rewrite for this connection: [original, replacement]. */
  private timeRewrite: [string, string] | null = null;

  constructor(
    private readonly proxy: RtspReplayProxy,
    private readonly client: net.Socket,
    private readonly lookup: (id: string) => Session | undefined,
    private readonly connectTimeoutMs: number,
  ) {}

  run(): void {
    this.client.on('data', (chunk: Buffer) => this.onClientData(chunk));
    this.client.on('close', () => this.close());
    this.client.on('error', () => this.close());
    this.client.setTimeout(60_000, () => {
      if (!this.session) this.close();
    });
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.client.destroy();
    this.upstream?.destroy();
  }

  private replyToClient(cseq: string | undefined, status: string): void {
    const msg: RtspMessage = { type: 'message', startLine: `RTSP/1.0 ${status}`, headers: [['CSeq', cseq ?? '0']], body: Buffer.alloc(0) };
    this.client.write(serialize(msg));
  }

  private onClientData(chunk: Buffer): void {
    let items;
    try {
      items = this.clientParser.feed(chunk);
    } catch {
      this.close();
      return;
    }
    for (const item of items) {
      if (item.type === 'interleaved') {
        // RTCP receiver reports from the client.
        this.upstream?.write(item.raw);
        continue;
      }
      this.onClientRequest(item);
      if (this.closed) return;
    }
  }

  private onClientRequest(msg: RtspMessage): void {
    const { method, uri } = requestParts(msg);
    const cseq = getHeader(msg, 'CSeq');
    if (!method || !uri || msg.startLine.startsWith('RTSP/')) {
      this.close();
      return;
    }
    let upstreamUri: string;
    if (uri === '*') {
      upstreamUri = '*';
      if (!this.session) {
        this.replyToClient(cseq, '454 Session Not Found');
        return;
      }
    } else {
      const m = PATH_RE.exec(uri);
      const session = m ? this.lookup(m[1]!.toLowerCase()) : undefined;
      if (!m || !session) {
        this.replyToClient(cseq, '404 Not Found');
        this.close();
        return;
      }
      if (this.session && this.session !== session) {
        this.replyToClient(cseq, '400 Bad Request');
        this.close();
        return;
      }
      if (!this.session) this.bindSession(session);
      const authority = this.origins[Number(m[2])];
      if (authority === undefined) {
        this.replyToClient(cseq, '404 Not Found');
        return;
      }
      upstreamUri = `rtsp://${authority}${m[3] ?? ''}`;
      if (this.timeRewrite) upstreamUri = upstreamUri.split(this.timeRewrite[0]).join(this.timeRewrite[1]);
    }

    const s = this.session!;
    const out: RtspMessage = { ...msg, headers: [...msg.headers], startLine: `${method} ${upstreamUri} RTSP/1.0` };
    removeHeader(out, 'Authorization');
    removeHeader(out, 'Proxy-Authorization');
    setHeader(out, 'User-Agent', 'UNOview-ReplayProxy/0.1');

    if (method === 'SETUP') {
      const transport = getHeader(out, 'Transport') ?? '';
      if (!/RTP\/AVP\/TCP|interleaved=/i.test(transport)) {
        // Only TCP interleaved: UDP would make the device send media to the proxy host.
        this.replyToClient(cseq, '461 Unsupported Transport');
        return;
      }
    }

    if (s.spec.mode === 'onvif-replay') {
      if (INJECT_REQUIRE.has(method)) setHeader(out, 'Require', 'onvif-replay');
      if (method === 'PLAY') {
        const start = this.currentPosition(s);
        if (start) {
          const end = s.spec.end ? formatClock(s.spec.end) : '';
          setHeader(out, 'Range', `clock=${formatClock(start)}-${end}`);
        }
        if ((s.spec.scale ?? 1) !== 1) setHeader(out, 'Scale', String(s.spec.scale));
        // Real-time pacing (default "yes") is what a viewer wants; export would use "no".
        setHeader(out, 'Rate-Control', 'yes');
      }
    }

    if (cseq) this.pending.set(cseq, { msg: out, retried: false });
    this.sendUpstream(this.withAuth(out));
  }

  /** Range start for PLAY: the session start, or where a dropped connection stopped. */
  private currentPosition(_s: Session): Date | undefined {
    return this.position;
  }

  private withAuth(msg: RtspMessage): Buffer {
    if (!this.auth?.hasChallenge) return serialize(msg);
    const copy: RtspMessage = { ...msg, headers: [...msg.headers] };
    const { method, uri } = requestParts(copy);
    const header = this.auth.header(method, uri);
    if (header) setHeader(copy, 'Authorization', header);
    return serialize(copy);
  }

  private bindSession(session: Session): void {
    this.session = session;
    this.position = this.proxy._resumePosition(session);
    const tp = session.spec.timeParam;
    if (tp && this.position && session.spec.start && this.position.getTime() !== session.spec.start.getTime()) {
      const fmt = (d: Date) => formatWallClock(d.getTime() + tp.offsetMs, tp.format);
      this.timeRewrite = [`${tp.name}=${fmt(session.spec.start)}`, `${tp.name}=${fmt(this.position)}`];
    }
    this.origins = [session.upstream.host];
    this.auth = new RtspAuthenticator(session.spec.credentials.username, session.spec.credentials.password);
    this.proxy._attach(session, this.client);
    const port = Number(session.upstream.port || 554);
    const host = session.upstream.hostname.replace(/^\[|\]$/g, '');
    const upstream = net.connect({ host, port });
    this.upstream = upstream;
    upstream.setNoDelay(true);
    const timer = setTimeout(() => {
      this.proxy._error(session, new Error('upstream connect timeout'));
      this.close();
    }, this.connectTimeoutMs);
    upstream.once('connect', () => {
      clearTimeout(timer);
      for (const b of this.queue) upstream.write(b);
      this.queue = [];
    });
    upstream.on('data', (chunk: Buffer) => this.onUpstreamData(chunk));
    upstream.on('error', (err) => {
      clearTimeout(timer);
      this.proxy._error(session, err);
      this.close();
    });
    upstream.on('close', () => this.close());
    // Backpressure: upstream media must not outrun a slow client.
    this.client.on('drain', () => upstream.resume());
  }

  private sendUpstream(buf: Buffer): void {
    const up = this.upstream;
    if (!up) return;
    if (up.connecting) this.queue.push(buf);
    else up.write(buf);
  }

  private onUpstreamData(chunk: Buffer): void {
    let items;
    try {
      items = this.upstreamParser.feed(chunk);
    } catch (err) {
      this.proxy._error(this.session, err as Error);
      this.close();
      return;
    }
    for (const item of items) {
      if (item.type === 'interleaved') {
        if (!this.client.write(item.raw)) this.upstream?.pause();
        continue;
      }
      if (!item.startLine.startsWith('RTSP/')) {
        // Server-to-client requests (e.g. ANNOUNCE, GET_PARAMETER): answer OK, never forward.
        const cseq = getHeader(item, 'CSeq');
        this.sendUpstream(serialize({ type: 'message', startLine: 'RTSP/1.0 200 OK', headers: [['CSeq', cseq ?? '0']], body: Buffer.alloc(0) }));
        continue;
      }
      this.onUpstreamResponse(item);
    }
  }

  private onUpstreamResponse(res: RtspMessage): void {
    const cseq = getHeader(res, 'CSeq');
    const pending = cseq ? this.pending.get(cseq) : undefined;
    const code = statusCode(res);
    if (code === 401 && pending && !pending.retried) {
      const challenges = res.headers.filter(([k]) => k.toLowerCase() === 'www-authenticate').map(([, v]) => v);
      if (this.auth?.accept(challenges)) {
        pending.retried = true;
        this.sendUpstream(this.withAuth(pending.msg));
        return;
      }
    }
    if (cseq) this.pending.delete(cseq);
    if (code === 401) this.proxy._error(this.session, new Error('upstream rejected credentials (401)'));
    if (pending && requestParts(pending.msg).method === 'PLAY' && code === 200 && this.session) {
      this.proxy._played(this.session, this.position);
    }

    // Rewrite every upstream rtsp:// URL to the proxy namespace.
    for (const name of ['Content-Base', 'Content-Location', 'RTP-Info', 'Location']) {
      const v = getHeader(res, name);
      if (v) setHeader(res, name, this.rewriteUrls(v));
    }
    removeHeader(res, 'WWW-Authenticate');
    removeHeader(res, 'Server');
    if (res.body.length && /sdp/i.test(getHeader(res, 'Content-Type') ?? 'application/sdp')) {
      res.body = Buffer.from(this.rewriteUrls(res.body.toString('utf8')), 'utf8');
    }
    this.client.write(serialize(res));
  }

  private rewriteUrls(text: string): string {
    const s = this.session;
    if (!s) return text;
    const prefix = `${this.proxy._advertiseOrigin}/replay/${s.info.id}`;
    return text.replace(/rtsp:\/\/([^/\s;,"'?]+)/gi, (_m, authority: string) => {
      const clean = authority.replace(/^[^@]*@/, ''); // never pass userinfo through
      let idx = this.origins.indexOf(clean);
      if (idx === -1) {
        this.origins.push(clean);
        idx = this.origins.length - 1;
      }
      return `${prefix}/o${idx}`;
    });
  }
}

/** Format a wall-clock instant for vendor playback URLs. */
export function formatWallClock(wallMs: number, format: 'dahua' | 'compact'): string {
  const d = new Date(wallMs);
  const p = (n: number) => String(n).padStart(2, '0');
  const [Y, M, D, h, m, s] = [d.getUTCFullYear(), p(d.getUTCMonth() + 1), p(d.getUTCDate()), p(d.getUTCHours()), p(d.getUTCMinutes()), p(d.getUTCSeconds())];
  return format === 'dahua' ? `${Y}_${M}_${D}_${h}_${m}_${s}` : `${Y}${M}${D}T${h}${m}${s}Z`;
}

/**
 * Detect the start-time query parameter of a vendor playback URL
 * (Dahua `starttime=YYYY_MM_DD_HH_mm_ss`, Hikvision `starttime=YYYYMMDDTHHMMSSZ`)
 * and the wall-clock offset it encodes relative to `start` (UTC).
 */
export function deriveTimeParam(uri: string, start: Date): ReplaySessionSpec['timeParam'] | undefined {
  const dahua = /[?&](starttime)=(\d{4})_(\d{2})_(\d{2})_(\d{2})_(\d{2})_(\d{2})/i.exec(uri);
  const compact = /[?&](starttime)=(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?/i.exec(uri);
  const m = dahua ?? compact;
  if (!m) return undefined;
  const wall = Date.UTC(+m[2]!, +m[3]! - 1, +m[4]!, +m[5]!, +m[6]!, +m[7]!);
  return { name: m[1]!, format: dahua ? 'dahua' : 'compact', offsetMs: wall - Math.floor(start.getTime() / 1000) * 1000 };
}
