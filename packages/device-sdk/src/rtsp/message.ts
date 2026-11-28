/**
 * Minimal RTSP/1.0 framing (RFC 2326) for a proxy that must coexist with
 * TCP-interleaved binary data ($ <channel> <len16> <payload>).
 */

export interface RtspMessage {
  type: 'message';
  /** "DESCRIBE rtsp://... RTSP/1.0" or "RTSP/1.0 200 OK" */
  startLine: string;
  headers: [string, string][];
  body: Buffer;
}

export interface RtspInterleaved {
  type: 'interleaved';
  channel: number;
  raw: Buffer; // full frame including 4-byte header
}

export type RtspItem = RtspMessage | RtspInterleaved;

const MAX_HEADER_BYTES = 64 * 1024;
const MAX_BODY_BYTES = 1024 * 1024;

export class RtspProtocolError extends Error {
  override readonly name = 'RtspProtocolError';
}

/** Incremental parser; feed() returns every complete item. */
export class RtspStreamParser {
  private buf: Buffer = Buffer.alloc(0);

  feed(chunk: Buffer): RtspItem[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: RtspItem[] = [];
    for (;;) {
      if (!this.buf.length) break;
      if (this.buf[0] === 0x24 /* $ */) {
        if (this.buf.length < 4) break;
        const len = this.buf.readUInt16BE(2);
        if (this.buf.length < 4 + len) break;
        out.push({ type: 'interleaved', channel: this.buf[1]!, raw: this.buf.subarray(0, 4 + len) });
        this.buf = this.buf.subarray(4 + len);
        continue;
      }
      const end = this.buf.indexOf('\r\n\r\n');
      if (end === -1) {
        if (this.buf.length > MAX_HEADER_BYTES) throw new RtspProtocolError('RTSP header too large');
        break;
      }
      const head = this.buf.subarray(0, end).toString('utf8');
      const lines = head.split('\r\n');
      const startLine = lines.shift() ?? '';
      if (!/^(RTSP\/1\.0 \d{3}|[A-Z_]+ \S+ RTSP\/1\.0$)/.test(startLine)) {
        throw new RtspProtocolError(`invalid RTSP start line: ${startLine.slice(0, 80)}`);
      }
      const headers: [string, string][] = [];
      for (const line of lines) {
        const idx = line.indexOf(':');
        if (idx <= 0) continue;
        headers.push([line.slice(0, idx).trim(), line.slice(idx + 1).trim()]);
      }
      const lenHeader = headers.find(([k]) => k.toLowerCase() === 'content-length')?.[1];
      const bodyLen = lenHeader ? Number(lenHeader) : 0;
      if (!Number.isInteger(bodyLen) || bodyLen < 0 || bodyLen > MAX_BODY_BYTES) throw new RtspProtocolError('bad Content-Length');
      if (this.buf.length < end + 4 + bodyLen) break;
      const body = Buffer.from(this.buf.subarray(end + 4, end + 4 + bodyLen));
      this.buf = this.buf.subarray(end + 4 + bodyLen);
      out.push({ type: 'message', startLine, headers, body });
    }
    // Detach from the large concatenated buffer when idle.
    if (this.buf.length === 0) this.buf = Buffer.alloc(0);
    return out;
  }
}

export function getHeader(msg: RtspMessage, name: string): string | undefined {
  const lower = name.toLowerCase();
  return msg.headers.find(([k]) => k.toLowerCase() === lower)?.[1];
}

export function setHeader(msg: RtspMessage, name: string, value: string): void {
  const lower = name.toLowerCase();
  const idx = msg.headers.findIndex(([k]) => k.toLowerCase() === lower);
  if (idx === -1) msg.headers.push([name, value]);
  else msg.headers[idx] = [name, value];
}

export function removeHeader(msg: RtspMessage, name: string): void {
  const lower = name.toLowerCase();
  msg.headers = msg.headers.filter(([k]) => k.toLowerCase() !== lower);
}

export function serialize(msg: RtspMessage): Buffer {
  const headers = msg.headers.filter(([k]) => k.toLowerCase() !== 'content-length');
  if (msg.body.length) headers.push(['Content-Length', String(msg.body.length)]);
  const head = [msg.startLine, ...headers.map(([k, v]) => `${k}: ${v}`)].join('\r\n') + '\r\n\r\n';
  return Buffer.concat([Buffer.from(head, 'utf8'), msg.body]);
}

export function requestParts(msg: RtspMessage): { method: string; uri: string } {
  const [method = '', uri = ''] = msg.startLine.split(' ');
  return { method, uri };
}

export function statusCode(msg: RtspMessage): number {
  return Number(msg.startLine.split(' ')[1]);
}

/** ONVIF replay clock format: 20261126T103000Z (fractions allowed but not required). */
export function formatClock(date: Date): string {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}
