/**
 * Thin client for the MediaMTX v3 control API and its WHEP / HLS endpoints.
 * All traffic stays on the internal network; the browser never talks to these URLs.
 */

export interface PathConfig {
  source: string;
  sourceOnDemand?: boolean;
  sourceOnDemandStartTimeout?: string;
  sourceOnDemandCloseAfter?: string;
  rtspTransport?: 'tcp' | 'udp' | 'automatic';
}

export interface PathState {
  name: string;
  ready: boolean;
  readyTime: string | null;
  sourceType: string | null;
  tracks: string[];
  readers: number;
  bytesReceived: number;
}

export class MediaMtxError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface MediaMtxOptions {
  apiUrl: string;
  webrtcUrl: string;
  /** Absent on edge machines: HLS is only served by the central gateway. */
  hlsUrl?: string;
  user: string;
  pass: string;
  timeoutMs?: number;
}

export class MediaMtxClient {
  private readonly auth: string;

  constructor(private readonly opts: MediaMtxOptions) {
    this.auth = `Basic ${Buffer.from(`${opts.user}:${opts.pass}`).toString('base64')}`;
  }

  private async api(method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await fetch(`${this.opts.apiUrl}${path}`, {
      method,
      headers: { Authorization: this.auth, ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.opts.timeoutMs ?? 5000),
    });
    const text = await res.text();
    if (!res.ok) {
      let message = text;
      try {
        message = (JSON.parse(text) as { error?: string }).error ?? text;
      } catch {
        /* plain text */
      }
      throw new MediaMtxError(res.status, `MediaMTX ${method} ${path}: ${res.status} ${message}`.trim());
    }
    return text ? JSON.parse(text) : null;
  }

  async health(): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.api('GET', '/v3/config/global/get');
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  /** Create or replace a path configuration. */
  async upsertPath(name: string, config: PathConfig): Promise<void> {
    try {
      await this.api('PATCH', `/v3/config/paths/patch/${encodeURIComponent(name)}`, config);
    } catch (err) {
      if (err instanceof MediaMtxError && (err.status === 404 || err.status === 400)) {
        await this.api('POST', `/v3/config/paths/add/${encodeURIComponent(name)}`, config);
        return;
      }
      throw err;
    }
  }

  async deletePath(name: string): Promise<void> {
    try {
      await this.api('DELETE', `/v3/config/paths/delete/${encodeURIComponent(name)}`);
    } catch (err) {
      if (err instanceof MediaMtxError && (err.status === 404 || err.status === 400)) return;
      throw err;
    }
  }

  /** Whether a path configuration exists (false after a MediaMTX restart). */
  async hasPath(name: string): Promise<boolean> {
    try {
      await this.api('GET', `/v3/config/paths/get/${encodeURIComponent(name)}`);
      return true;
    } catch (err) {
      if (err instanceof MediaMtxError && (err.status === 404 || err.status === 400)) return false;
      throw err;
    }
  }

  async listConfiguredPaths(): Promise<string[]> {
    const res = (await this.api('GET', '/v3/config/paths/list?itemsPerPage=10000')) as { items?: { name: string }[] };
    return (res.items ?? []).map((i) => i.name);
  }

  async pathState(name: string): Promise<PathState | null> {
    try {
      const r = (await this.api('GET', `/v3/paths/get/${encodeURIComponent(name)}`)) as any;
      return {
        name: r.name,
        ready: Boolean(r.ready),
        readyTime: r.readyTime ?? null,
        sourceType: r.source?.type ?? null,
        tracks: Array.isArray(r.tracks) ? r.tracks.map(String) : [],
        readers: Array.isArray(r.readers) ? r.readers.length : 0,
        bytesReceived: Number(r.bytesReceived ?? 0),
      };
    } catch (err) {
      if (err instanceof MediaMtxError && (err.status === 404 || err.status === 400)) return null;
      throw err;
    }
  }

  /** WHEP offer → answer. Returns the MediaMTX session location (relative path) for PATCH/DELETE. */
  async whepOffer(path: string, sdpOffer: string): Promise<{ answer: string; location: string | null; etag: string | null; link: string | null }> {
    let res: Response;
    try {
      res = await fetch(`${this.opts.webrtcUrl}/${encodeURIComponent(path)}/whep`, {
        method: 'POST',
        headers: { Authorization: this.auth, 'Content-Type': 'application/sdp' },
        body: sdpOffer,
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      // The on-demand source did not come up in time (camera unreachable, wrong port...).
      throw new MediaMtxError(504, `media gateway did not answer: ${(err as Error).name}`);
    }
    const text = await res.text();
    if (res.status !== 201) throw new MediaMtxError(res.status, `WHEP offer rejected: ${res.status} ${text.slice(0, 300)}`);
    return { answer: text, location: res.headers.get('location'), etag: res.headers.get('etag'), link: res.headers.get('link') };
  }

  /** Forward a trickle-ICE PATCH or a DELETE to a WHEP session location. */
  async whepSession(location: string, method: 'PATCH' | 'DELETE', body?: string, contentType?: string, ifMatch?: string): Promise<number> {
    if (!location.startsWith('/')) throw new Error('invalid WHEP location');
    const res = await fetch(`${this.opts.webrtcUrl}${location}`, {
      method,
      headers: {
        Authorization: this.auth,
        ...(contentType && { 'Content-Type': contentType }),
        ...(ifMatch && { 'If-Match': ifMatch }),
      },
      ...(body !== undefined && { body }),
      signal: AbortSignal.timeout(10_000),
    });
    await res.arrayBuffer();
    return res.status;
  }

  /** Fetch an HLS resource (playlist or segment) for proxying. */
  hlsFetch(path: string, file: string, query: string): Promise<Response> {
    if (!this.opts.hlsUrl) throw new MediaMtxError(501, 'HLS is not configured for this media gateway');
    return fetch(`${this.opts.hlsUrl}/${encodeURIComponent(path)}/${file}${query}`, {
      headers: { Authorization: this.auth },
      signal: AbortSignal.timeout(20_000),
    });
  }
}
