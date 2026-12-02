import { RtspAuthenticator } from '../rtsp/auth.js';
import type { NetworkPolicy } from '../security/network-policy.js';
import { DeviceError } from '../types.js';

export interface HttpResult {
  status: number;
  body: string;
  contentType: string;
}

/**
 * Minimal HTTP client for vendor device APIs (Dahua CGI, Hikvision ISAPI):
 * Digest (MD5/SHA-256, qop=auth) or Basic auth, per-request timeout, response
 * size cap, and network-policy enforcement on every URL.
 */
export class DeviceHttpClient {
  private readonly auth: RtspAuthenticator;

  constructor(
    private readonly baseUrl: string,
    username: string,
    password: string,
    private readonly policy: NetworkPolicy,
    private readonly timeoutMs = 8000,
    private readonly maxBytes = 4 * 1024 * 1024,
  ) {
    const decision = policy.checkUrl(baseUrl, 'soap');
    if (!decision.ok) throw new DeviceError('POLICY_VIOLATION', `device URL rejected: ${decision.reason}`);
    this.auth = new RtspAuthenticator(username, password);
  }

  async request(method: 'GET' | 'POST' | 'PUT', pathAndQuery: string, body?: string, contentType?: string): Promise<HttpResult> {
    const r = await this.requestBuffer(method, pathAndQuery, { ...(body !== undefined && { body }), ...(contentType && { contentType }) });
    return { status: r.status, body: r.body.toString('utf8'), contentType: r.contentType };
  }

  /** Binary-safe request (snapshots). `timeoutMs` / `maxBytes` override the client defaults for this call. */
  async requestBuffer(
    method: 'GET' | 'POST' | 'PUT',
    pathAndQuery: string,
    opts: { body?: string; contentType?: string; timeoutMs?: number; maxBytes?: number } = {},
  ): Promise<{ status: number; body: Buffer; contentType: string }> {
    const url = this.resolve(pathAndQuery);
    const uri = `${url.pathname}${url.search}`;
    const maxBytes = opts.maxBytes ?? this.maxBytes;
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    for (let attempt = 0; attempt < 2; attempt++) {
      const headers: Record<string, string> = {};
      const authHeader = this.auth.header(method, uri);
      if (authHeader) headers['Authorization'] = authHeader;
      if (opts.contentType) headers['Content-Type'] = opts.contentType;
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers,
          ...(opts.body !== undefined && { body: opts.body }),
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw this.transportError(err, method, url);
      }
      if (res.status === 401 && attempt === 0) {
        const challenges = res.headers.get('www-authenticate');
        await res.arrayBuffer().catch(() => undefined);
        // Several challenges may be folded into one header line by fetch; split on scheme boundaries.
        const list = challenges ? challenges.split(/,\s*(?=(?:Digest|Basic)\s)/i) : [];
        if (this.auth.accept(list)) continue;
        throw new DeviceError('AUTH_FAILED', `${url.pathname}: device rejected credentials`);
      }
      const declared = Number(res.headers.get('content-length') ?? 0);
      if (declared > maxBytes) {
        await res.body?.cancel().catch(() => undefined);
        throw new DeviceError('BAD_RESPONSE', `${url.pathname}: response too large`);
      }
      let buf: Buffer;
      try {
        buf = Buffer.from(await res.arrayBuffer());
      } catch (err) {
        throw this.transportError(err, method, url);
      }
      if (buf.length > maxBytes) throw new DeviceError('BAD_RESPONSE', `${url.pathname}: response too large`);
      if (res.status === 401 || res.status === 403) throw new DeviceError('AUTH_FAILED', `${url.pathname}: HTTP ${res.status}`);
      return { status: res.status, body: buf, contentType: res.headers.get('content-type') ?? '' };
    }
    throw new DeviceError('AUTH_FAILED', `${url.pathname}: device rejected credentials`);
  }

  /**
   * Long-lived GET (e.g. Dahua `eventManager.cgi?action=attach`): same auth and policy as `request`,
   * but the body is handed out chunk by chunk. `headersTimeoutMs` bounds the wait for the response
   * head; `idleTimeoutMs` aborts the stream when nothing (not even a heartbeat) arrives for that long.
   * Ends when the device closes the stream, `signal` aborts, or an error is thrown by the iterator.
   */
  async stream(
    pathAndQuery: string,
    opts: { signal?: AbortSignal; idleTimeoutMs: number; headersTimeoutMs?: number },
  ): Promise<{ status: number; contentType: string; chunks: AsyncGenerator<Buffer, void, void> }> {
    const url = this.resolve(pathAndQuery);
    const uri = `${url.pathname}${url.search}`;
    const ctl = new AbortController();
    const onAbort = () => ctl.abort(opts.signal?.reason);
    if (opts.signal?.aborted) onAbort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => opts.signal?.removeEventListener('abort', onAbort);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const headers: Record<string, string> = {};
        const authHeader = this.auth.header('GET', uri);
        if (authHeader) headers['Authorization'] = authHeader;
        const headTimer = setTimeout(() => ctl.abort(new DOMException('head timeout', 'TimeoutError')), opts.headersTimeoutMs ?? this.timeoutMs);
        let res: Response;
        try {
          res = await fetch(url, { method: 'GET', headers, redirect: 'manual', signal: ctl.signal });
        } catch (err) {
          throw this.transportError(err, 'GET', url);
        } finally {
          clearTimeout(headTimer);
        }
        if (res.status === 401 && attempt === 0) {
          const challenges = res.headers.get('www-authenticate');
          await res.arrayBuffer().catch(() => undefined);
          const list = challenges ? challenges.split(/,\s*(?=(?:Digest|Basic)\s)/i) : [];
          if (this.auth.accept(list)) continue;
          throw new DeviceError('AUTH_FAILED', `${url.pathname}: device rejected credentials`);
        }
        if (res.status === 401 || res.status === 403) {
          await res.body?.cancel().catch(() => undefined);
          throw new DeviceError('AUTH_FAILED', `${url.pathname}: HTTP ${res.status}`);
        }
        if (!res.body) throw new DeviceError('BAD_RESPONSE', `${url.pathname}: empty response`);
        const reader = res.body.getReader();
        const idleMs = opts.idleTimeoutMs;
        const self = this;
        async function* chunks(): AsyncGenerator<Buffer, void, void> {
          let idle: NodeJS.Timeout | undefined;
          const arm = () => {
            clearTimeout(idle);
            idle = setTimeout(() => ctl.abort(new DOMException('idle timeout', 'TimeoutError')), idleMs);
          };
          try {
            arm();
            for (;;) {
              let r: { done: boolean; value?: Uint8Array };
              try {
                r = await reader.read();
              } catch (err) {
                throw self.transportError(err, 'GET', url);
              }
              if (r.done) return;
              arm();
              yield Buffer.from(r.value ?? new Uint8Array());
            }
          } finally {
            clearTimeout(idle);
            cleanup();
            ctl.abort();
            reader.cancel().catch(() => undefined);
          }
        }
        return { status: res.status, contentType: res.headers.get('content-type') ?? '', chunks: chunks() };
      }
      throw new DeviceError('AUTH_FAILED', `${url.pathname}: device rejected credentials`);
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  private resolve(pathAndQuery: string): URL {
    const url = new URL(pathAndQuery, this.baseUrl);
    // Never let a path escape to another host.
    if (url.origin !== new URL(this.baseUrl).origin) throw new DeviceError('POLICY_VIOLATION', 'cross-origin device request refused');
    return url;
  }

  private transportError(err: unknown, method: string, url: URL): DeviceError {
    if (err instanceof DeviceError) return err;
    const e = err as Error & { cause?: { code?: string } };
    if (e.name === 'TimeoutError' || e.name === 'AbortError') return new DeviceError('TIMEOUT', `${method} ${url.pathname}: device did not respond in time`);
    return new DeviceError('UNREACHABLE', `${method} ${url.pathname}: ${e.cause?.code ?? e.message}`);
  }

  async get(pathAndQuery: string): Promise<HttpResult> {
    return this.request('GET', pathAndQuery);
  }
}

/** Parse Dahua `key=value` line responses (e.g. `items[0].StartTime=2026-11-27 10:00:00`). */
export function parseKeyValueLines(body: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of body.split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx > 0) out.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
  }
  return out;
}
