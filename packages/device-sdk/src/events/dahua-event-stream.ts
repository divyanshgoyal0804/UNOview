import { DeviceError } from '../types.js';
import type { AdapterEvent, EventAction, EventKind } from './types.js';

/** One `Code=...;action=...;index=...[;data=...]` record from `eventManager.cgi?action=attach`. */
export interface RawDahuaEvent {
  code: string;
  action: string;
  index: number | null;
  data?: unknown;
}

export type DahuaStreamItem = { type: 'heartbeat' } | { type: 'event'; event: RawDahuaEvent };

const MAX_BUFFER = 1024 * 1024;
const MAX_PART = 256 * 1024;

/**
 * Incremental parser for the long-lived `multipart/x-mixed-replace` body.
 * Feed arbitrary byte chunks to `push`; whole parts come out as soon as they are complete.
 * Parts are delimited by the boundary line; `Content-Length` is honoured when present.
 */
export class DahuaEventStreamParser {
  private buf: Buffer = Buffer.alloc(0);
  private readonly delimiter: Buffer | null;

  /** @param boundary from the response Content-Type; when unknown any `--` line starts a part. */
  constructor(boundary?: string) {
    this.delimiter = boundary ? Buffer.from(`--${boundary}`) : null;
  }

  push(chunk: Buffer): DahuaStreamItem[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    if (this.buf.length > MAX_BUFFER) throw new DeviceError('BAD_RESPONSE', 'event stream part too large');
    const out: DahuaStreamItem[] = [];
    for (;;) {
      const item = this.next();
      if (item === 'need-more') break;
      if (item) out.push(item);
    }
    return out;
  }

  /** Index of the next boundary line start in `buf` at or after `from` (-1 if none). */
  private findDelimiter(from: number): { start: number; end: number } | null {
    const needle = this.delimiter ?? Buffer.from('--');
    let i = from;
    for (;;) {
      i = this.buf.indexOf(needle, i);
      if (i < 0) return null;
      const atLineStart = i === 0 || this.buf[i - 1] === 0x0a;
      if (atLineStart) {
        // The boundary line ends at CRLF/LF; we need the complete line to be buffered.
        const nl = this.buf.indexOf(0x0a, i);
        if (nl < 0) return null;
        return { start: i, end: nl + 1 };
      }
      i += 1;
    }
  }

  private next(): DahuaStreamItem | null | 'need-more' {
    const d = this.findDelimiter(0);
    if (!d) {
      // Keep only a possible partial delimiter tail; drop preamble.
      if (this.buf.length > 4096) this.buf = this.buf.subarray(this.buf.length - 256);
      return 'need-more';
    }
    const line = this.buf.subarray(d.start, d.end).toString('latin1').trim();
    if (line.endsWith('--') && line.length > 2 && this.delimiter && line === `${this.delimiter.toString('latin1')}--`) {
      this.buf = this.buf.subarray(d.end);
      return null;
    }
    // Headers: up to blank line.
    const rest = this.buf.subarray(d.end);
    const hdrEnd = findBlankLine(rest);
    if (!hdrEnd) return 'need-more';
    const headers = rest.subarray(0, hdrEnd.index).toString('latin1');
    const bodyStart = d.end + hdrEnd.index + hdrEnd.length;
    const lenMatch = /^content-length:\s*(\d+)/im.exec(headers);
    let body: Buffer;
    let consumed: number;
    if (lenMatch) {
      const len = Number(lenMatch[1]);
      if (len > MAX_PART) throw new DeviceError('BAD_RESPONSE', 'event stream part too large');
      if (this.buf.length < bodyStart + len) return 'need-more';
      body = this.buf.subarray(bodyStart, bodyStart + len);
      consumed = bodyStart + len;
    } else {
      // No length: the part runs to the next boundary line.
      const nextD = this.findDelimiterFrom(bodyStart);
      if (!nextD) return 'need-more';
      body = this.buf.subarray(bodyStart, nextD.start);
      consumed = nextD.start;
    }
    const text = body.toString('utf8');
    this.buf = this.buf.subarray(consumed);
    return parseDahuaEventBody(text);
  }

  private findDelimiterFrom(from: number): { start: number; end: number } | null {
    return this.findDelimiter(from);
  }
}

function findBlankLine(b: Buffer): { index: number; length: number } | null {
  const crlf = b.indexOf('\r\n\r\n');
  const lf = b.indexOf('\n\n');
  if (crlf >= 0 && (lf < 0 || crlf < lf)) return { index: crlf, length: 4 };
  if (lf >= 0) return { index: lf, length: 2 };
  return null;
}

/** Parse one part body. Returns null for empty/unknown bodies. */
export function parseDahuaEventBody(text: string): DahuaStreamItem | null {
  const t = text.trim();
  if (!t) return null;
  if (/^heartbeat$/i.test(t)) return { type: 'heartbeat' };
  const dataAt = t.indexOf(';data=');
  const head = dataAt >= 0 ? t.slice(0, dataAt) : t;
  const fields = new Map<string, string>();
  for (const part of head.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) fields.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
  }
  const code = fields.get('code');
  const action = fields.get('action');
  if (!code || !action) return null;
  const index = fields.has('index') && /^-?\d+$/.test(fields.get('index')!) ? Number(fields.get('index')) : null;
  let data: unknown;
  if (dataAt >= 0) {
    try {
      data = JSON.parse(t.slice(dataAt + 6));
    } catch {
      data = undefined; // some firmwares send non-JSON data; the event itself is still valid
    }
  }
  return { type: 'event', event: { code, action, index, ...(data !== undefined && { data }) } };
}

const KIND_BY_CODE: Record<string, EventKind> = {
  SmartMotionHuman: 'person',
  SmartMotionVehicle: 'vehicle',
  VideoMotion: 'motion',
  CrossLineDetection: 'line_crossing',
  CrossRegionDetection: 'intrusion',
  WanderDetection: 'loitering',
  LeftDetection: 'object_left',
  TakenAwayDetection: 'object_removed',
  FaceDetection: 'face',
  VideoBlind: 'tamper',
  VideoLoss: 'video_loss',
  StorageFailure: 'storage',
  StorageNotExist: 'storage',
  StorageLowSpace: 'storage',
  LoginFailure: 'login_failure',
};
const DEVICE_LEVEL: ReadonlySet<EventKind> = new Set(['storage', 'login_failure']);
const MAX_DATA_BYTES = 2048;

/** Vendor record → normalized event (without deviceKey/source). Null for unusable actions. */
export function normalizeDahuaEvent(raw: RawDahuaEvent, now: Date = new Date()): AdapterEvent | null {
  const action = raw.action.toLowerCase();
  if (action !== 'start' && action !== 'stop' && action !== 'pulse') return null;
  const kind: EventKind = KIND_BY_CODE[raw.code] ?? 'other';
  const data = raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data) ? (raw.data as Record<string, unknown>) : undefined;
  const rawType = (data?.['Object'] as { ObjectType?: unknown } | undefined)?.ObjectType;
  let objectType = typeof rawType === 'string' && rawType ? rawType : undefined;
  if (!objectType && kind === 'person') objectType = 'Human';
  if (!objectType && kind === 'vehicle') objectType = 'Vehicle';
  const channel = DEVICE_LEVEL.has(kind) || raw.index === null || raw.index < 0 ? null : raw.index + 1;
  let kept: Record<string, unknown> | undefined;
  if (data) {
    // Login failures carry the remote address; never keep anything else (user names, tokens).
    const candidate = kind === 'login_failure' ? pickDefined({ Address: data['Address'] }) : data;
    if (Buffer.byteLength(JSON.stringify(candidate)) <= MAX_DATA_BYTES) kept = candidate;
  }
  return {
    channel,
    code: raw.code,
    kind,
    action: action as EventAction,
    at: now.toISOString(),
    ...(objectType && { objectType }),
    ...(kept && Object.keys(kept).length && { data: kept }),
  };
}

function pickDefined(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}
