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
    const url = new URL(pathAndQuery, this.baseUrl);
    // Never let a path escape to another host.
    if (url.origin !== new URL(this.baseUrl).origin) throw new DeviceError('POLICY_VIOLATION', 'cross-origin device request refused');
    const uri = `${url.pathname}${url.search}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const headers: Record<string, string> = {};
      const authHeader = this.auth.header(method, uri);
      if (authHeader) headers['Authorization'] = authHeader;
      if (contentType) headers['Content-Type'] = contentType;
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers,
          ...(body !== undefined && { body }),
          redirect: 'manual',
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        const e = err as Error & { cause?: { code?: string } };
        if (e.name === 'TimeoutError' || e.name === 'AbortError') throw new DeviceError('TIMEOUT', `${method} ${url.pathname}: device did not respond in time`);
        throw new DeviceError('UNREACHABLE', `${method} ${url.pathname}: ${e.cause?.code ?? e.message}`);
      }
      if (res.status === 401 && attempt === 0) {
        const challenges = res.headers.get('www-authenticate');
        await res.arrayBuffer().catch(() => undefined);
        // Several challenges may be folded into one header line by fetch; split on scheme boundaries.
        const list = challenges ? challenges.split(/,\s*(?=(?:Digest|Basic)\s)/i) : [];
        if (this.auth.accept(list)) continue;
        throw new DeviceError('AUTH_FAILED', `${url.pathname}: device rejected credentials`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > this.maxBytes) throw new DeviceError('BAD_RESPONSE', `${url.pathname}: response too large`);
      if (res.status === 401 || res.status === 403) throw new DeviceError('AUTH_FAILED', `${url.pathname}: HTTP ${res.status}`);
      return { status: res.status, body: buf.toString('utf8'), contentType: res.headers.get('content-type') ?? '' };
    }
    throw new DeviceError('AUTH_FAILED', `${url.pathname}: device rejected credentials`);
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
