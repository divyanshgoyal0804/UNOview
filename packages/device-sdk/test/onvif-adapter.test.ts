import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AdapterRegistry,
  buildDahuaPlaybackUri,
  DahuaCompatibleAdapter,
  DeviceError,
  NetworkPolicy,
  normalizeDeviceMediaUri,
  OnvifAdapter,
  probeDevice,
  redactUrl,
  withRtspCredentials,
} from '../src/index.js';
import { startOnvifEmulator, type RunningEmulator } from '../src/testing/onvif-emulator.js';

// MOCKED-PROTOCOL TESTS: these run against the in-process ONVIF emulator, not hardware.

const policy = NetworkPolicy.default({ allowedCidrs: ['127.0.0.0/8', '10.0.0.0/8', '192.168.0.0/16'], deniedCidrs: ['169.254.169.254/32'] });
const ctx = { policy };
const creds = { username: 'admin', password: 'Admin@123' };

let emu: RunningEmulator | null = null;
const adapters: OnvifAdapter[] = [];
afterEach(async () => {
  await Promise.all(adapters.splice(0).map((a) => a.close()));
  await emu?.close();
  emu = null;
});

function adapter(url: string, password = creds.password, Cls: typeof OnvifAdapter = OnvifAdapter, timeoutMs = 3000) {
  const a = new Cls({ deviceServiceUrl: url, credentials: { username: 'admin', password }, timeoutMs }, ctx);
  adapters.push(a);
  return a;
}

const now = Date.now();
const H = 3_600_000;
const nvrRecordings = [
  {
    token: 'Rec_CH1',
    channel: 1,
    from: new Date(now - 6 * H),
    to: new Date(now - 60_000),
    segments: [
      { start: new Date(now - 6 * H), end: new Date(now - 5 * H) },
      { start: new Date(now - 3 * H), end: new Date(now - 60_000) },
    ],
  },
  { token: 'Rec_CH2', channel: 2, from: new Date(now - 30 * H), to: new Date(now - 26 * H) },
];

describe('ONVIF authentication', () => {
  it('authenticates with WS-Security PasswordDigest and reads device information', async () => {
    emu = await startOnvifEmulator({ manufacturer: 'CP PLUS', model: 'CP-UNC-TA21PL3' });
    const info = await adapter(emu.url).getDeviceInformation();
    expect(info).toMatchObject({ manufacturer: 'CP PLUS', model: 'CP-UNC-TA21PL3', serialNumber: 'EMU0000001' });
    const authed = emu.requests.filter((r) => r.action !== 'GetSystemDateAndTime');
    expect(authed.length).toBeGreaterThan(0);
    expect(authed.every((r) => r.authenticated)).toBe(true);
    // Clock query happens first and unauthenticated, as required to compute the offset.
    expect(emu.requests[0]).toMatchObject({ action: 'GetSystemDateAndTime', authenticated: false });
  });

  it('maps rejected credentials to AUTH_FAILED without leaking the password', async () => {
    emu = await startOnvifEmulator();
    const err = await adapter(emu.url, 'Wr0ng-Secret!').getDeviceInformation().catch((e) => e);
    expect(err).toBeInstanceOf(DeviceError);
    expect(err.code).toBe('AUTH_FAILED');
    expect(JSON.stringify({ m: err.message, d: err.detail })).not.toContain('Wr0ng-Secret!');
  });

  it('compensates for a large device clock offset (+2h) so digest auth still succeeds', async () => {
    emu = await startOnvifEmulator({ clockOffsetMs: 2 * H, maxClockSkewMs: 60_000 });
    const a = adapter(emu.url);
    await expect(a.getDeviceInformation()).resolves.toBeTruthy();
    const caps = await a.getCapabilities();
    expect(Math.abs(caps.clockOffsetMs! - 2 * H)).toBeLessThan(5_000);
  });

  it('reports UNREACHABLE for a closed port', async () => {
    const err = await adapter('http://127.0.0.1:1/onvif/device_service').getDeviceInformation().catch((e) => e);
    expect(err.code).toBe('UNREACHABLE');
  });

  it('reports TIMEOUT for a device that never answers', async () => {
    const server = http.createServer(() => undefined);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    try {
      const err = await adapter(`http://127.0.0.1:${port}/onvif/device_service`, creds.password, OnvifAdapter, 600)
        .getDeviceInformation()
        .catch((e) => e);
      expect(err.code).toBe('TIMEOUT');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('refuses device URLs outside network policy before any traffic', () => {
    expect(() => new OnvifAdapter({ deviceServiceUrl: 'http://169.254.169.254/onvif/device_service', credentials: creds }, ctx)).toThrow(
      /POLICY|rejected/i,
    );
  });
});

describe('Capability parsing', () => {
  it('detects Media1+Media2, PTZ and Profile G services on an NVR', async () => {
    emu = await startOnvifEmulator({ kind: 'nvr', channels: 4, profileG: true, ptz: true, recordings: nvrRecordings });
    const caps = await adapter(emu.url).getCapabilities();
    expect(caps).toMatchObject({ media1: true, media2: true, ptz: true, recordingControl: true, recordingSearch: true, replay: true, videoSourceCount: 4 });
    expect(caps.inferredProfiles).toEqual(['S', 'T', 'G']);
    expect(caps.replayCapabilities).toEqual({ reversePlayback: false, rtpRtspTcp: true, sessionTimeoutRange: '10 60' });
    expect(caps.services.find((s) => s.name === 'search')).toMatchObject({ supported: true, path: '/onvif/search_service', version: '2.42' });
  });

  it('lists unsupported services explicitly on a Profile S-only camera', async () => {
    emu = await startOnvifEmulator({ media2: false, profileG: false });
    const caps = await adapter(emu.url).getCapabilities();
    expect(caps).toMatchObject({ media1: true, media2: false, replay: false, recordingSearch: false });
    const replay = caps.services.find((s) => s.name === 'replay')!;
    expect(replay.supported).toBe(false);
    expect(replay.reason).toMatch(/not advertised/);
    expect(caps.inferredProfiles).toEqual(['S']);
  });

  it('falls back to GetCapabilities when GetServices faults, including Profile G XAddrs', async () => {
    emu = await startOnvifEmulator({ failGetServices: true, profileG: true, recordings: nvrRecordings });
    const a = adapter(emu.url);
    const caps = await a.getCapabilities();
    expect(caps.media1).toBe(true);
    expect(caps.media2).toBe(false); // Media2 is only discoverable via GetServices
    expect(caps.replay).toBe(true);
    expect(emu.requests.some((r) => r.action === 'GetCapabilities')).toBe(true);
    // Profile G calls must still route to the right service path.
    const summary = await a.getRecordingSummary();
    expect(summary.numberRecordings).toBe(2);
  });
});

describe('Media profiles and stream URIs', () => {
  it('prefers Media2 profiles and assigns main/sub roles per video source', async () => {
    emu = await startOnvifEmulator({ kind: 'nvr', channels: 2 });
    const profiles = await adapter(emu.url).getMediaProfiles();
    expect(profiles).toHaveLength(4);
    const main1 = profiles.find((p) => p.token === 'MainStream_1')!;
    expect(main1).toMatchObject({ mediaService: 'media2', videoSourceToken: 'VideoSource_1', role: 'main' });
    expect(main1.video).toMatchObject({ encoding: 'H265', width: 1920, height: 1080, frameRate: 25, bitrateKbps: 4096, govLength: 50 });
    expect(profiles.find((p) => p.token === 'SubStream_2')).toMatchObject({ role: 'sub', video: { encoding: 'H264', width: 640 } });
  });

  it('uses Media1 when Media2 is absent', async () => {
    emu = await startOnvifEmulator({ media2: false, ptz: true });
    const profiles = await adapter(emu.url).getMediaProfiles();
    expect(profiles.every((p) => p.mediaService === 'media1')).toBe(true);
    expect(profiles[0]).toMatchObject({ hasPtz: true, video: { encoding: 'H264', profile: 'Main' } });
  });

  it('returns credential-free RTSP URIs from Media2 and Media1', async () => {
    emu = await startOnvifEmulator({ rtspBase: 'rtsp://127.0.0.1:554' });
    const a = adapter(emu.url);
    const s = await a.getStreamUri('MainStream_1');
    expect(s).toEqual({ profileToken: 'MainStream_1', uri: 'rtsp://127.0.0.1:554/ch1_main', transport: 'RtspUnicast' });
    await emu.close();
    emu = await startOnvifEmulator({ media2: false, rtspBase: 'rtsp://127.0.0.1:554' });
    const s1 = await adapter(emu.url).getStreamUri('SubStream_1');
    expect(s1).toMatchObject({ uri: 'rtsp://127.0.0.1:554/ch1_sub', transport: 'RTSP' });
  });

  it('rewrites a stream URI that points at a different host to the device host', async () => {
    emu = await startOnvifEmulator({ rtspBase: 'rtsp://127.0.0.1:554', rtspHostOverride: '10.66.66.66' });
    const s = await adapter(emu.url).getStreamUri('MainStream_1');
    expect(s.uri).toBe('rtsp://127.0.0.1:554/ch1_main');
    expect(s.rewritten).toBe(true);
  });

  it('rejects unknown profile tokens', async () => {
    emu = await startOnvifEmulator();
    await expect(adapter(emu.url).getStreamUri('nope')).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });
});

describe('Stream URI handling helpers', () => {
  it('strips embedded credentials and forces the device host', () => {
    const r = normalizeDeviceMediaUri('rtsp://admin:pw@192.168.1.200:554/cam/realmonitor?channel=1&subtype=0', '192.168.1.108', policy);
    expect(r.uri).toBe('rtsp://192.168.1.108:554/cam/realmonitor?channel=1&subtype=0');
    expect(r.rewritten).toBe(true);
  });
  it('rejects non-RTSP schemes and malformed URIs', () => {
    expect(() => normalizeDeviceMediaUri('http://192.168.1.108/stream', '192.168.1.108', policy)).toThrow(/scheme/);
    expect(() => normalizeDeviceMediaUri('::::', '192.168.1.108', policy)).toThrow(/malformed/);
  });
  it('injects URL-encoded credentials and redacts them for logs', () => {
    const u = withRtspCredentials('rtsp://192.168.1.108:554/live', 'admin', 'p@ss:w/rd');
    expect(u).toBe('rtsp://admin:p%40ss%3Aw%2Frd@192.168.1.108:554/live');
    expect(redactUrl(u)).toBe('rtsp://***@192.168.1.108:554/live');
  });
});

describe('Recording search (Profile G)', () => {
  it('finds recordings overlapping the range and builds exact segments from DataPresence events', async () => {
    emu = await startOnvifEmulator({ kind: 'nvr', channels: 2, profileG: true, recordings: nvrRecordings });
    const res = await adapter(emu.url).searchRecordings({ from: new Date(now - 8 * H), to: new Date(now) });
    expect(res.recordings.map((r) => r.token)).toEqual(['Rec_CH1']); // CH2 is outside the window
    expect(res.recordings[0]).toMatchObject({ sourceName: 'CH1', sourceVideoToken: 'VideoSource_1', status: 'Recording' });
    expect(res.recordings[0]!.tracks[0]).toMatchObject({ token: 'VIDEO001', type: 'Video' });
    expect(res.segments).toHaveLength(2);
    expect(res.segments.every((s) => s.precision === 'exact')).toBe(true);
    expect(Date.parse(res.segments[0]!.start)).toBeCloseTo(now - 6 * H, -4);
    expect(Date.parse(res.segments[0]!.end)).toBeCloseTo(now - 5 * H, -4);
    // Search sessions are released.
    expect(emu.requests.filter((r) => r.action === 'EndSearch').length).toBe(2);
  });

  it('clips segments to the query window', async () => {
    emu = await startOnvifEmulator({ kind: 'nvr', channels: 2, profileG: true, recordings: nvrRecordings });
    const from = new Date(now - 5.5 * H);
    const res = await adapter(emu.url).searchRecordings({ from, to: new Date(now - 4 * H) });
    expect(res.segments).toHaveLength(1);
    expect(res.segments[0]!.start).toBe(from.toISOString());
    expect(Date.parse(res.segments[0]!.end)).toBeCloseTo(now - 5 * H, -4);
  });

  it('returns NOT_SUPPORTED on devices without a search service', async () => {
    emu = await startOnvifEmulator();
    await expect(adapter(emu.url).searchRecordings({ from: new Date(now - H), to: new Date(now) })).rejects.toMatchObject({ code: 'NOT_SUPPORTED' });
  });

  it('rejects inverted ranges', async () => {
    emu = await startOnvifEmulator({ profileG: true, recordings: nvrRecordings });
    await expect(adapter(emu.url).searchRecordings({ from: new Date(now), to: new Date(now - H) })).rejects.toBeInstanceOf(DeviceError);
  });
});

describe('Playback URI handling', () => {
  it('retrieves an ONVIF replay URI normalized to the device host', async () => {
    emu = await startOnvifEmulator({ kind: 'nvr', channels: 2, profileG: true, recordings: nvrRecordings, rtspHostOverride: '10.1.1.1' });
    const start = new Date(now - 2 * H);
    const src = await adapter(emu.url).getPlaybackSource({ recordingToken: 'Rec_CH1', start });
    expect(src).toMatchObject({ kind: 'onvif-replay', uri: 'rtsp://127.0.0.1:8554/replay/Rec_CH1', recordingToken: 'Rec_CH1', supportsReverse: false });
    expect(src.start).toBe(start);
  });

  it('reports NOT_SUPPORTED for replay on a camera without Profile G', async () => {
    emu = await startOnvifEmulator();
    await expect(adapter(emu.url).getPlaybackSource({ recordingToken: 'x', start: new Date() })).rejects.toMatchObject({ code: 'NOT_SUPPORTED' });
  });

  it('Dahua-compatible adapter falls back to the vendor playback URL when ONVIF replay is missing', async () => {
    emu = await startOnvifEmulator({ manufacturer: 'CP PLUS', rtspBase: 'rtsp://127.0.0.1:554' });
    const a = adapter(emu.url, creds.password, DahuaCompatibleAdapter);
    const start = new Date(Date.UTC(2026, 10, 26, 4, 30, 0));
    const src = await a.getPlaybackSource({ channel: 3, start, end: new Date(start.getTime() + H) });
    expect(src.kind).toBe('vendor-rtsp');
    expect(src.uri).toBe('rtsp://127.0.0.1:554/cam/playback?channel=3&subtype=0&starttime=2026_11_26_04_30_00&endtime=2026_11_26_05_30_00');
  });

  it('formats Dahua playback times in device-local time', () => {
    const start = new Date(Date.UTC(2026, 10, 26, 4, 30, 0));
    const ist = 5.5 * H;
    expect(buildDahuaPlaybackUri('192.168.1.50', 554, 1, start, new Date(start.getTime() + H), ist)).toBe(
      'rtsp://192.168.1.50:554/cam/playback?channel=1&subtype=0&starttime=2026_11_26_10_00_00&endtime=2026_11_26_11_00_00',
    );
  });
});

describe('probeDevice()', () => {
  it('identifies a CP Plus NVR, selects the vendor adapter and collects streams + recording summary', async () => {
    emu = await startOnvifEmulator({ manufacturer: 'CP PLUS', model: 'CP-UNR-4K2081R1', kind: 'nvr', channels: 2, profileG: true, recordings: nvrRecordings });
    const report = await probeDevice(new AdapterRegistry(), { deviceServiceUrl: emu.url, credentials: creds }, ctx, {
      scopes: ['onvif://www.onvif.org/type/Network_Video_Recorder'],
    });
    expect(report.adapterId).toBe('dahua-compatible');
    expect(report.kind).toBe('nvr');
    expect(report.profiles).toHaveLength(4);
    expect(report.streams).toHaveLength(4);
    expect(report.recordingSummary?.numberRecordings).toBe(2);
    expect(report.warnings).toEqual(['service ptz not available: not advertised by GetServices/GetCapabilities']);
  });

  it('identifies a generic camera with the ONVIF adapter and warns about missing services', async () => {
    emu = await startOnvifEmulator({ manufacturer: 'Generic', media2: false });
    const report = await probeDevice(new AdapterRegistry(), { deviceServiceUrl: emu.url, credentials: creds }, ctx);
    expect(report.adapterId).toBe('onvif');
    expect(report.kind).toBe('camera');
    expect(report.warnings.some((w) => w.includes('replay'))).toBe(true);
  });

  it('propagates authentication failure', async () => {
    emu = await startOnvifEmulator();
    await expect(
      probeDevice(new AdapterRegistry(), { deviceServiceUrl: emu.url, credentials: { username: 'admin', password: 'bad' } }, ctx),
    ).rejects.toMatchObject({ code: 'AUTH_FAILED' });
  });
});
