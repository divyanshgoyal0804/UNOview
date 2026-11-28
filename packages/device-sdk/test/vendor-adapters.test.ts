import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AdapterRegistry,
  DahuaCompatibleAdapter,
  DahuaHttpAdapter,
  deriveTimeParam,
  formatWallClock,
  getHeader,
  HikvisionIsapiAdapter,
  mergeSpans,
  NetworkPolicy,
  probeDevice,
  RtspReplayProxy,
  RtspStreamParser,
  serialize,
  type RtspMessage,
} from '../src/index.js';
import { startOnvifEmulator, type RunningEmulator } from '../src/testing/onvif-emulator.js';

// MOCKED-PROTOCOL TESTS against emulated Dahua CGI / Hikvision ISAPI (HTTP Digest). Not hardware.

const policy = NetworkPolicy.default({ allowedCidrs: ['127.0.0.0/8'], deniedCidrs: [] });
const ctx = { policy };
const H = 3600_000;
const IST = 5.5 * H;
const now = Date.now();
const creds = { username: 'admin', password: 'Admin@123' };

let emu: RunningEmulator | null = null;
afterEach(async () => {
  await emu?.close();
  emu = null;
});

const recordings = [
  {
    token: 'r1',
    channel: 2,
    from: new Date(now - 10 * H),
    to: new Date(now - H),
    segments: [
      { start: new Date(now - 10 * H), end: new Date(now - 8 * H) },
      { start: new Date(now - 4 * H), end: new Date(now - H) },
    ],
  },
];

const near = (iso: string, ms: number) => Math.abs(Date.parse(iso) - ms) < 2000;

describe('Dahua / CP Plus HTTP API adapter (no ONVIF)', () => {
  const base = () => emu!.url.replace('/onvif/device_service', '/');

  it('identifies a DVR, reads channels, builds live URLs', async () => {
    emu = await startOnvifEmulator({ onvif: false, vendorApi: 'dahua', manufacturer: 'CP PLUS', model: 'CP-UVR-0401E1-IC', kind: 'nvr', channels: 4, tzOffsetMs: IST, recordings });
    const report = await probeDevice(new AdapterRegistry(), { deviceServiceUrl: base(), credentials: creds, options: { rtspPort: 554 } }, ctx, { adapterId: 'dahua-http' });
    expect(report.adapterId).toBe('dahua-http');
    expect(report.kind).toBe('dvr');
    expect(report.information).toMatchObject({ manufacturer: 'CP PLUS', model: 'CP-UVR-0401E1-IC' });
    expect(report.capabilities.vendorApi).toEqual({ name: 'dahua-cgi', liveStreams: true, recordingSearch: true, playback: true });
    expect(report.profiles).toHaveLength(8);
    expect(report.streams.find((s) => s.profileToken === 'ch2_sub')?.uri).toBe('rtsp://127.0.0.1:554/cam/realmonitor?channel=2&subtype=1');
    // Every vendor call was digest-authenticated.
    expect(emu.requests.filter((r) => r.path.startsWith('/cgi-bin')).every((r) => r.authenticated || r.action)).toBe(true);
  });

  it('searches recordings in device-local time and returns UTC segments (merging 30-min files)', async () => {
    emu = await startOnvifEmulator({ onvif: false, vendorApi: 'dahua', channels: 4, tzOffsetMs: IST, recordings });
    const a = new DahuaHttpAdapter({ deviceServiceUrl: base(), credentials: creds }, ctx);
    const res = await a.searchRecordings({ from: new Date(now - 12 * H), to: new Date(now), channel: 2 });
    expect(res.recordings.map((r) => r.token)).toEqual(['ch2']);
    expect(res.segments).toHaveLength(2);
    expect(near(res.segments[0]!.start, now - 10 * H)).toBe(true);
    expect(near(res.segments[0]!.end, now - 8 * H)).toBe(true);
    expect(near(res.segments[1]!.end, now - H)).toBe(true);
    const none = await a.searchRecordings({ from: new Date(now - 12 * H), to: new Date(now), channel: 1 });
    expect(none.segments).toEqual([]);
  });

  it('builds playback URLs in device-local time', async () => {
    emu = await startOnvifEmulator({ onvif: false, vendorApi: 'dahua', channels: 4, tzOffsetMs: IST });
    const a = new DahuaHttpAdapter({ deviceServiceUrl: base(), credentials: creds }, ctx);
    const start = new Date(Date.UTC(2026, 10, 27, 4, 30, 0));
    const src = await a.getPlaybackSource({ channel: 3, start, end: new Date(start.getTime() + H) });
    expect(src.kind).toBe('vendor-rtsp');
    expect(src.uri).toBe('rtsp://127.0.0.1:554/cam/playback?channel=3&subtype=0&starttime=2026_11_27_10_00_00&endtime=2026_11_27_11_00_00');
  });

  it('rejects wrong credentials (digest) as AUTH_FAILED', async () => {
    emu = await startOnvifEmulator({ onvif: false, vendorApi: 'dahua' });
    const a = new DahuaHttpAdapter({ deviceServiceUrl: base(), credentials: { username: 'admin', password: 'nope' } }, ctx);
    await expect(a.getDeviceInformation()).rejects.toMatchObject({ code: 'AUTH_FAILED' });
  });

  it('uses the manual channel count when given', async () => {
    emu = await startOnvifEmulator({ onvif: false, vendorApi: 'dahua', channels: 16 });
    const a = new DahuaHttpAdapter({ deviceServiceUrl: base(), credentials: creds, options: { channels: 4 } }, ctx);
    expect(await a.getVideoSources()).toHaveLength(4);
  });
});

describe('ONVIF Dahua-platform device without Profile G', () => {
  it('falls back to the Dahua HTTP API for recording search', async () => {
    emu = await startOnvifEmulator({ manufacturer: 'CP PLUS', model: 'CP-UNR-4K2081R1', kind: 'nvr', channels: 2, profileG: false, vendorApi: 'dahua', tzOffsetMs: IST, recordings });
    const a = new DahuaCompatibleAdapter({ deviceServiceUrl: emu.url, credentials: creds }, ctx);
    const caps = await a.getCapabilities();
    expect(caps.replay).toBe(false);
    expect(caps.vendorApi).toMatchObject({ name: 'dahua-cgi', recordingSearch: true, playback: true });
    const res = await a.searchRecordings({ from: new Date(now - 12 * H), to: new Date(now), channel: 2 });
    expect(res.recordings[0]).toMatchObject({ token: 'ch2', sourceVideoToken: 'VideoSource_2' });
    expect(res.segments).toHaveLength(2);
    expect(res.notes[0]).toMatch(/Dahua HTTP API/);
    const src = await a.getPlaybackSource({ recordingToken: 'ch2', channel: 2, start: new Date(now - 3 * H) });
    expect(src.kind).toBe('vendor-rtsp');
    expect(src.uri).toMatch(/\/cam\/playback\?channel=2&subtype=0&starttime=\d{4}_/);
  });
});

describe('Hikvision ISAPI adapter (no ONVIF)', () => {
  const base = () => emu!.url.replace('/onvif/device_service', '/');

  it('identifies the DVR, channels, live URLs, search and playback', async () => {
    emu = await startOnvifEmulator({ onvif: false, vendorApi: 'hikvision', model: 'DS-7204HQHI-K1', kind: 'nvr', channels: 4, tzOffsetMs: IST, recordings });
    const report = await probeDevice(new AdapterRegistry(), { deviceServiceUrl: base(), credentials: creds }, ctx, { adapterId: 'hikvision-isapi' });
    expect(report.kind).toBe('dvr');
    expect(report.information.manufacturer).toBe('Hikvision');
    expect(report.videoSources).toHaveLength(4);
    expect(report.streams.find((s) => s.profileToken === 'ch3_main')?.uri).toBe('rtsp://127.0.0.1:554/Streaming/Channels/301');

    const a = new HikvisionIsapiAdapter({ deviceServiceUrl: base(), credentials: creds }, ctx);
    const res = await a.searchRecordings({ from: new Date(now - 12 * H), to: new Date(now), channel: 2 });
    expect(res.segments).toHaveLength(2);
    expect(near(res.segments[1]!.start, now - 4 * H)).toBe(true);
    const start = new Date(Date.UTC(2026, 10, 27, 4, 30, 0));
    const src = await a.getPlaybackSource({ channel: 2, start, end: new Date(start.getTime() + H) });
    expect(src.uri).toBe('rtsp://127.0.0.1:554/Streaming/tracks/201?starttime=20261127T100000Z&endtime=20261127T110000Z');
  });
});

describe('helpers', () => {
  it('merges contiguous recorder files', () => {
    expect(mergeSpans([{ start: 0, end: 10 }, { start: 11, end: 20 }, { start: 100, end: 110 }], 2)).toEqual([
      { start: 0, end: 20 },
      { start: 100, end: 110 },
    ]);
  });

  it('derives vendor time parameters and offsets from playback URLs', () => {
    const start = new Date(Date.UTC(2026, 10, 27, 4, 30, 0));
    expect(deriveTimeParam('rtsp://h/cam/playback?channel=1&starttime=2026_11_27_10_00_00&endtime=x', start)).toEqual({ name: 'starttime', format: 'dahua', offsetMs: IST });
    expect(deriveTimeParam('rtsp://h/Streaming/tracks/101?starttime=20261127T100000Z', start)).toEqual({ name: 'starttime', format: 'compact', offsetMs: IST });
    expect(deriveTimeParam('rtsp://h/onvif/replay', start)).toBeUndefined();
    expect(formatWallClock(Date.UTC(2026, 0, 2, 3, 4, 5), 'dahua')).toBe('2026_01_02_03_04_05');
  });
});

// ---- continuous playback: the proxy resumes where a dropped connection stopped ----

async function fakeRecorder(): Promise<{ port: number; requests: RtspMessage[]; dropAll(): void; close(): Promise<void> }> {
  const requests: RtspMessage[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => undefined);
    const parser = new RtspStreamParser();
    sock.on('data', (c) => {
      for (const m of parser.feed(c)) {
        if (m.type !== 'message') continue;
        requests.push(m);
        const cseq = getHeader(m, 'CSeq') ?? '0';
        const method = m.startLine.split(' ')[0];
        const headers: [string, string][] = [['CSeq', cseq]];
        let body = '';
        if (method === 'DESCRIBE') {
          headers.push(['Content-Type', 'application/sdp']);
          body = 'v=0\r\ns=x\r\nt=0 0\r\nm=video 0 RTP/AVP 96\r\na=control:track1\r\n';
        }
        if (method === 'SETUP') headers.push(['Session', '1'], ['Transport', 'RTP/AVP/TCP;interleaved=0-1']);
        sock.write(serialize({ type: 'message', startLine: 'RTSP/1.0 200 OK', headers, body: Buffer.from(body) }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return {
    port: (server.address() as net.AddressInfo).port,
    requests,
    dropAll: () => sockets.forEach((s) => s.destroy()),
    close: () => new Promise<void>((r) => (sockets.forEach((s) => s.destroy()), server.close(() => r()))),
  };
}

async function playOnce(url: string): Promise<net.Socket> {
  const u = new URL(url);
  const sock = net.connect(Number(u.port), u.hostname);
  const parser = new RtspStreamParser();
  let got = 0;
  const wait = (n: number) =>
    new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('timeout')), 3000);
      const check = () => (got >= n ? (clearTimeout(t), resolve()) : setTimeout(check, 10));
      check();
    });
  sock.on('data', (c) => (got += parser.feed(c).filter((m) => m.type === 'message').length));
  const send = (method: string, uri: string, extra: [string, string][] = []) =>
    sock.write(serialize({ type: 'message', startLine: `${method} ${uri} RTSP/1.0`, headers: [['CSeq', String(got + 1)], ...extra], body: Buffer.alloc(0) }));
  send('DESCRIBE', url);
  await wait(1);
  send('SETUP', `${url}/track1`, [['Transport', 'RTP/AVP/TCP;unicast;interleaved=0-1']]);
  await wait(2);
  send('PLAY', url, [['Session', '1']]);
  await wait(3);
  return sock;
}

describe('continuous playback after a dropped connection', () => {
  it('ONVIF replay resumes with a later Range instead of restarting', async () => {
    const rec = await fakeRecorder();
    const proxy = new RtspReplayProxy({ listenHost: '127.0.0.1', listenPort: 0, advertiseHost: '127.0.0.1', policy });
    await proxy.start();
    try {
      const start = new Date(Date.UTC(2026, 10, 27, 4, 0, 0));
      const s = proxy.createSession({ upstreamUri: `rtsp://127.0.0.1:${rec.port}/onvif/replay/R1`, credentials: creds, mode: 'onvif-replay', start });
      const c1 = await playOnce(s.url);
      await new Promise((r) => setTimeout(r, 1200));
      rec.dropAll();
      c1.destroy();
      await new Promise((r) => setTimeout(r, 100));
      const c2 = await playOnce(s.url);
      const plays = rec.requests.filter((m) => m.startLine.startsWith('PLAY'));
      expect(getHeader(plays[0]!, 'Range')).toBe('clock=20261127T040000Z-');
      expect(getHeader(plays[1]!, 'Range')).toMatch(/^clock=20261127T04000[1-3]Z-$/);
      expect(proxy.getSession(s.id)?.plays).toBe(2);
      c2.destroy();
    } finally {
      await proxy.stop();
      await rec.close();
    }
  });

  it('vendor URL playback resumes by rewriting the starttime parameter', async () => {
    const rec = await fakeRecorder();
    const proxy = new RtspReplayProxy({ listenHost: '127.0.0.1', listenPort: 0, advertiseHost: '127.0.0.1', policy });
    await proxy.start();
    try {
      const start = new Date(Date.UTC(2026, 10, 27, 4, 30, 0));
      const uri = `rtsp://127.0.0.1:${rec.port}/cam/playback?channel=1&subtype=0&starttime=2026_11_27_10_00_00&endtime=2026_11_27_22_00_00`;
      const s = proxy.createSession({ upstreamUri: uri, credentials: creds, mode: 'passthrough', start, timeParam: deriveTimeParam(uri, start)! });
      const c1 = await playOnce(s.url);
      await new Promise((r) => setTimeout(r, 2100));
      rec.dropAll();
      c1.destroy();
      await new Promise((r) => setTimeout(r, 100));
      const c2 = await playOnce(s.url);
      const describes = rec.requests.filter((m) => m.startLine.startsWith('DESCRIBE'));
      expect(describes[0]!.startLine).toContain('starttime=2026_11_27_10_00_00');
      expect(describes[1]!.startLine).toMatch(/starttime=2026_11_27_10_00_0[2-4]&endtime=2026_11_27_22_00_00/);
      c2.destroy();
    } finally {
      await proxy.stop();
      await rec.close();
    }
  });
});
