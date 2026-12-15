import { mkdtempSync, appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EdgeLogLine } from '@unoview/device-sdk';
import { describe, expect, it } from 'vitest';
import { guessLevel, LogShipper, redact, tailFiles } from '../src/logship.js';

describe('redact', () => {
  it('removes credentials from URLs, headers and key=value pairs', () => {
    expect(redact('pull rtsp://admin:Sup3rSecret@192.168.1.10:554/ch1')).toBe('pull rtsp://***:***@192.168.1.10:554/ch1');
    expect(redact('Authorization: Bearer abcdef1234567890')).not.toContain('abcdef1234567890');
    expect(redact('login password=hunter2 ok')).toBe('login password=*** ok');
    expect(redact('{"token":"abc123xyz"}')).not.toContain('abc123xyz');
    const edgeToken = '11111111-2222-3333-4444-555555555555.AbCdEfGhIjKlMnOpQrStUvWx';
    expect(redact(`using ${edgeToken}`)).toBe('using ***');
    expect(redact('RTP packets are too big (1456 > 1440)')).toBe('RTP packets are too big (1456 > 1440)');
  });
});

describe('guessLevel', () => {
  it('reads MediaMTX style prefixes', () => {
    expect(guessLevel('2026/12/02 19:12:03 INF [path x] stream is available')).toBe('info');
    expect(guessLevel('2026/12/02 19:12:03 ERR [path x] boom')).toBe('error');
    expect(guessLevel('WRN something', 'info')).toBe('info');
    expect(guessLevel('level=warn x')).toBe('warn');
    expect(guessLevel('plain line', 'debug')).toBe('debug');
  });
});

describe('LogShipper', () => {
  const make = (accept = true) => {
    const sent: EdgeLogLine[][] = [];
    let ok = accept;
    const clock = { now: 1_000_000 };
    const shipper = new LogShipper({ send: (l) => (ok ? (sent.push(l), true) : false), now: () => clock.now });
    return { shipper, sent, clock, setOk: (v: boolean) => (ok = v) };
  };

  it('ships lines in batches and redacts them', () => {
    const { shipper, sent } = make();
    shipper.pushAgent('info', 'camera opened', { url: 'rtsp://u:p@10.0.0.5/x' });
    shipper.push('journal:mediamtx', 'warn', 'WRN something');
    shipper.flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]![0]).toMatchObject({ source: 'agent', level: 'info' });
    expect(sent[0]![0]!.msg).toContain('camera opened');
    expect(sent[0]![0]!.msg).not.toContain(':p@');
    expect(sent[0]![1]).toMatchObject({ source: 'journal:mediamtx', level: 'warn' });
  });

  it('keeps lines while central is unreachable and sends them afterwards', () => {
    const { shipper, sent, setOk } = make(false);
    shipper.push('agent', 'info', 'a');
    shipper.flush();
    expect(sent).toHaveLength(0);
    expect(shipper.pending).toBe(1);
    setOk(true);
    shipper.flush();
    expect(sent.flat().map((l) => l.msg)).toEqual(['a']);
    expect(shipper.pending).toBe(0);
  });

  it('is bounded: oldest lines are dropped and the loss is reported', () => {
    const { shipper, sent, clock, setOk } = make(false);
    for (let i = 0; i < 4000; i++) {
      if (i % 300 === 0) clock.now += 1000; // stay under the per-second flood limit
      shipper.push('agent', 'info', `line ${i}`);
    }
    expect(shipper.pending).toBeLessThanOrEqual(3000);
    setOk(true);
    shipper.flush();
    const all = sent.flat();
    expect(all[0]!.msg).toMatch(/dropped/);
    expect(all.at(-1)!.msg).toBe('line 3999');
  });

  it('limits a flood to a per-second budget and says so', () => {
    const { shipper, sent } = make();
    for (let i = 0; i < 1000; i++) shipper.push('journal:mediamtx', 'info', `spam ${i}`);
    shipper.flush();
    const all = sent.flat();
    expect(all.length).toBeLessThan(450);
    expect(all.some((l) => /dropped/.test(l.msg))).toBe(true);
  });

  it('truncates very long lines', () => {
    const { shipper, sent } = make();
    shipper.push('agent', 'info', 'x'.repeat(10_000));
    shipper.flush();
    expect(sent[0]![0]!.msg.length).toBeLessThan(2100);
  });
});

describe('tailFiles', () => {
  it('ships only new lines, including after the file is truncated', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'logs-'));
    const file = path.join(dir, 'mediamtx.log');
    writeFileSync(file, 'old line\n');
    const got: string[] = [];
    const shipper = new LogShipper({ send: (l) => (got.push(...l.map((x) => `${x.source}|${x.level}|${x.msg}`)), true) });
    const stop = tailFiles([file], shipper, 20);
    appendFileSync(file, '2026/12/02 INF hello\nERR bad thing\npartial');
    await new Promise((r) => setTimeout(r, 120));
    shipper.flush();
    expect(got).toEqual(['file:mediamtx.log|info|2026/12/02 INF hello', 'file:mediamtx.log|error|ERR bad thing']);
    writeFileSync(file, 'rotated\n');
    await new Promise((r) => setTimeout(r, 120));
    shipper.flush();
    stop();
    expect(got.at(-1)).toBe('file:mediamtx.log|info|rotated');
  });
});
