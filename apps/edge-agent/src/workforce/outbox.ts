/**
 * Bounded store of observations awaiting central's acknowledgement, kept on disk so a network outage or a
 * restart does not lose them. Holds ids, times and directions only: never images or face data.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { WorkforceEvent } from '@unoview/device-sdk';

export class Outbox {
  private readonly items = new Map<string, { event: WorkforceEvent; sentAt: number | null }>();
  private timer: NodeJS.Timeout | null = null;
  dropped = 0;
  private readonly max: number;
  private readonly resendMs: number;

  constructor(private readonly opts: { file?: string; max?: number; resendMs?: number; onError?: (err: Error) => void } = {}) {
    this.max = opts.max ?? 5000;
    this.resendMs = opts.resendMs ?? 15_000;
    if (!opts.file) return;
    let text = '';
    try {
      text = readFileSync(opts.file, 'utf8');
    } catch {
      return;
    }
    for (const line of text.split('\n')) {
      try {
        const event = JSON.parse(line) as WorkforceEvent;
        if (typeof event.eventId === 'string') this.items.set(event.eventId, { event, sentAt: null });
      } catch {
        /* skip a half-written line */
      }
    }
  }

  get size(): number {
    return this.items.size;
  }

  add(event: WorkforceEvent): void {
    if (this.items.has(event.eventId)) return;
    this.items.set(event.eventId, { event, sentAt: null });
    while (this.items.size > this.max) {
      this.items.delete(this.items.keys().next().value!);
      this.dropped++;
    }
    this.persistSoon();
  }

  /** Oldest events that are unsent, or unacknowledged for too long. */
  take(limit: number, now: number): WorkforceEvent[] {
    const out: WorkforceEvent[] = [];
    for (const item of this.items.values()) {
      if (out.length >= limit) break;
      if (item.sentAt !== null && now - item.sentAt < this.resendMs) continue;
      item.sentAt = now;
      out.push(item.event);
    }
    return out;
  }

  /** The connection dropped: whatever was in flight may be lost. */
  resetInFlight(): void {
    for (const item of this.items.values()) item.sentAt = null;
  }

  ack(ids: readonly string[]): void {
    let changed = false;
    for (const id of ids) changed = this.items.delete(id) || changed;
    if (changed) this.persistSoon();
  }

  private persistSoon(): void {
    if (!this.opts.file || this.timer) return;
    this.timer = setTimeout(() => this.flush(), 500);
    this.timer.unref();
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const file = this.opts.file;
    if (!file) return;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, [...this.items.values()].map((i) => JSON.stringify(i.event)).join('\n') + (this.items.size ? '\n' : ''), { mode: 0o600 });
      renameSync(tmp, file);
    } catch (err) {
      this.opts.onError?.(err as Error);
    }
  }
}
