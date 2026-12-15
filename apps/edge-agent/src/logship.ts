import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import type { EdgeLogLine } from '@unoview/device-sdk';

const MAX_MSG = 2000;
/** Lines kept while central is unreachable or the link is slow; the oldest are dropped first. */
const MAX_BUFFER = 3000;
const MAX_BATCH = 200;
/** Sustained intake above this is a log flood (e.g. a camera retry loop); the excess is dropped and counted. */
const MAX_PER_SECOND = 400;

/** Remove credentials before a line leaves the machine: `scheme://user:pass@`, bearer tokens, `password=`-style pairs. */
export function redact(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1***:***@')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***')
    .replace(/\b(password|passwd|pass|token|secret|authorization|api[_-]?key)(["']?\s*[:=]\s*["']?)[^\s"',;&}]+/gi, '$1$2***')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9_-]{20,}\b/g, '***');
}

const LEVELS = new Set(['debug', 'info', 'warn', 'error']);

/** Best-effort level for free-text lines (MediaMTX, journald). */
export function guessLevel(text: string, fallback: EdgeLogLine['level'] = 'info'): EdgeLogLine['level'] {
  const m = /\b(ERR|ERROR|WARN|WARNING|INF|INFO|DEBUG|DBG|FATAL|CRIT)\b/i.exec(text.slice(0, 80));
  if (!m) return fallback;
  const w = m[1]!.toLowerCase();
  if (w.startsWith('err') || w === 'fatal' || w === 'crit') return 'error';
  if (w.startsWith('warn')) return 'warn';
  if (w.startsWith('deb') || w === 'dbg') return 'debug';
  return 'info';
}

export interface LogShipperOptions {
  /** Returns false when the line batch could not be sent (offline / backed up); the batch stays queued. */
  send: (lines: EdgeLogLine[]) => boolean;
  flushMs?: number;
  now?: () => number;
}

/**
 * Buffers log lines and ships them to central in small batches. Never blocks the caller and never grows without
 * bound: when central is unreachable the oldest lines are dropped, and a summary line says how many.
 */
export class LogShipper {
  private queue: EdgeLogLine[] = [];
  private dropped = 0;
  private windowStart = 0;
  private windowCount = 0;
  private timer: NodeJS.Timeout | null = null;
  private readonly now: () => number;

  constructor(private readonly opts: LogShipperOptions) {
    this.now = opts.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.flush(), this.opts.flushMs ?? 1000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.flush();
  }

  push(source: string, level: EdgeLogLine['level'], msg: string, t = new Date(this.now()).toISOString()): void {
    const nowMs = this.now();
    if (nowMs - this.windowStart >= 1000) {
      this.windowStart = nowMs;
      this.windowCount = 0;
    }
    if (++this.windowCount > MAX_PER_SECOND) {
      this.dropped++;
      return;
    }
    const text = redact(msg.length > MAX_MSG ? `${msg.slice(0, MAX_MSG)}…` : msg).replace(/\r?\n$/, '');
    if (!text) return;
    this.queue.push({ t, level, source, msg: text });
    if (this.queue.length > MAX_BUFFER) {
      const over = this.queue.length - MAX_BUFFER;
      this.queue.splice(0, over);
      this.dropped += over;
    }
  }

  /** The structured line the agent logs itself (`{ t, level, msg, ...data }` → one readable line). */
  pushAgent(level: string, msg: string, data?: Record<string, unknown>): void {
    const extra = data && Object.keys(data).length ? ` ${JSON.stringify(data)}` : '';
    this.push('agent', LEVELS.has(level) ? (level as EdgeLogLine['level']) : 'info', `${msg}${extra}`);
  }

  flush(): void {
    if (this.dropped > 0 && this.queue.length) {
      this.queue.unshift({ t: new Date(this.now()).toISOString(), level: 'warn', source: 'agent', msg: `${this.dropped} log line(s) were dropped (offline or too many lines per second)` });
      this.dropped = 0;
    }
    while (this.queue.length) {
      const batch = this.queue.slice(0, MAX_BATCH);
      if (!this.opts.send(batch)) return; // keep them; try again next tick
      this.queue.splice(0, batch.length);
    }
  }

  get pending(): number {
    return this.queue.length;
  }
}

/** Follows `journalctl -f` for systemd units (MediaMTX, the agent's own unit, ...). Restarts if journalctl exits. */
export function followJournal(units: string[], shipper: LogShipper, log: (level: string, msg: string, data?: Record<string, unknown>) => void): () => void {
  if (!units.length) return () => undefined;
  let child: ChildProcess | null = null;
  let stopped = false;
  let retry: NodeJS.Timeout | null = null;
  const run = () => {
    const args = ['-f', '-n', '0', '-o', 'json', ...units.flatMap((u) => ['-u', u])];
    child = spawn('journalctl', args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let buf = '';
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const j = JSON.parse(line) as { MESSAGE?: unknown; _SYSTEMD_UNIT?: string; SYSLOG_IDENTIFIER?: string; PRIORITY?: string; __REALTIME_TIMESTAMP?: string };
          if (typeof j.MESSAGE !== 'string') continue;
          const prio = Number(j.PRIORITY ?? 6);
          const level = prio <= 3 ? 'error' : prio === 4 ? 'warn' : prio >= 7 ? 'debug' : guessLevel(j.MESSAGE);
          const t = j.__REALTIME_TIMESTAMP ? new Date(Number(j.__REALTIME_TIMESTAMP) / 1000).toISOString() : undefined;
          shipper.push(`journal:${(j._SYSTEMD_UNIT ?? j.SYSLOG_IDENTIFIER ?? 'unit').replace(/\.service$/, '')}`, level, j.MESSAGE, t);
        } catch {
          /* not a JSON journal entry */
        }
      }
    });
    child.on('error', (err) => log('warn', 'journalctl is not available; system logs are not shipped', { error: err.message }));
    child.on('close', () => {
      child = null;
      if (!stopped) retry = setTimeout(run, 10_000);
    });
  };
  run();
  return () => {
    stopped = true;
    if (retry) clearTimeout(retry);
    child?.kill();
  };
}

/** Polls plain log files from their end (new lines only), handling rotation/truncation. For non-systemd setups. */
export function tailFiles(files: string[], shipper: LogShipper, intervalMs = 1000): () => void {
  const state = new Map<string, { pos: number; rest: string }>();
  for (const f of files) {
    try {
      state.set(f, { pos: statSync(f).size, rest: '' });
    } catch {
      state.set(f, { pos: 0, rest: '' });
    }
  }
  const poll = () => {
    for (const [file, st] of state) {
      let size: number;
      try {
        size = statSync(file).size;
      } catch {
        continue;
      }
      if (size < st.pos) {
        // Rotated or truncated: start over and forget the unfinished line of the old file.
        st.pos = 0;
        st.rest = '';
      }
      if (size === st.pos) continue;
      const fd = openSync(file, 'r');
      try {
        const len = Math.min(size - st.pos, 256 * 1024);
        const b = Buffer.alloc(len);
        readSync(fd, b, 0, len, st.pos);
        st.pos += len;
        const parts = (st.rest + b.toString('utf8')).split('\n');
        st.rest = parts.pop() ?? '';
        for (const line of parts) if (line.trim()) shipper.push(`file:${path.basename(file)}`, guessLevel(line), line);
      } finally {
        closeSync(fd);
      }
    }
  };
  const timer = setInterval(poll, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
