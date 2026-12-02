import { afterEach, describe, expect, it } from 'vitest';
import {
  DahuaEventStreamParser,
  DahuaHttpAdapter,
  DeviceRuntime,
  NetworkPolicy,
  normalizeDahuaEvent,
  parseDahuaEventBody,
  RtspReplayProxy,
  type DeviceEvent,
  type DeviceRef,
  type WatchState,
} from '../src/index.js';
import { EMULATOR_JPEG, startOnvifEmulator, type RunningEmulator } from '../src/testing/onvif-emulator.js';

// MOCKED-PROTOCOL TESTS against the emulated Dahua eventManager/snapshot CGI. Not hardware.

const policy = NetworkPolicy.default({ allowedCidrs: ['127.0.0.0/8'], deniedCidrs: [] });
const creds = { username: 'admin', password: 'Admin@123' };

const part = (body: string) => `--myboundary\r\nContent-Type: text/plain\r\nContent-Length:${Buffer.byteLength(body)}\r\n\r\n${body}\r\n\r\n`;
const STREAM =
  part('Heartbeat') +
  part('Code=VideoMotion;action=Start;index=0') +
  part('Code=CrossLineDetection;action=Pulse;index=2;data={\n "Name":"Rule1",\n "Object":{\n  "ObjectType":"Human"\n }\n}') +
  part('Code=StorageNotExist;action=Start;index=0') +
  part('Code=VideoMotion;action=Stop;index=0') +
  part('Heartbeat');

function parseAll(chunks: Buffer[], boundary: string | null = 'myboundary') {
  const p = new DahuaEventStreamParser(boundary ?? undefined);
  return chunks.flatMap((c) => p.push(c));
}

describe('Dahua event stream parser', () => {
  const whole = Buffer.from(STREAM);
  const expected = parseAll([whole]);

  it('parses heartbeats, plain events and multi-line data JSON', () => {
    expect(expected.map((i) => i.type)).toEqual(['heartbeat', 'event', 'event', 'event', 'event', 'heartbeat']);
    const cross = expected[2]!;
    expect(cross).toMatchObject({ type: 'event', event: { code: 'CrossLineDetection', action: 'Pulse', index: 2, data: { Name: 'Rule1', Object: { ObjectType: 'Human' } } } });
  });

  it('gives identical results for every single split point and for byte-at-a-time delivery', () => {
    for (let i = 1; i < whole.length; i++) expect(parseAll([whole.subarray(0, i), whole.subarray(i)]), `split at ${i}`).toEqual(expected);
    expect(parseAll([...whole].map((b) => Buffer.from([b])))).toEqual(expected);
  });

  it('gives identical results for random chunking', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let round = 0; round < 50; round++) {
      const chunks: Buffer[] = [];
      for (let i = 0; i < whole.length; ) {
        const n = 1 + Math.floor(rnd() * 40);
        chunks.push(whole.subarray(i, i + n));
        i += n;
      }
      expect(parseAll(chunks)).toEqual(expected);
    }
  });

  it('handles LF-only framing, a missing Content-Length and an unknown boundary', () => {
    const raw = '--x\nContent-Type: text/plain\n\nCode=VideoLoss;action=Start;index=3\n\n--x\nContent-Type: text/plain\n\nHeartbeat\n\n--x\n';
    expect(parseAll([Buffer.from(raw)], null)).toEqual([
      { type: 'event', event: { code: 'VideoLoss', action: 'Start', index: 3 } },
      { type: 'heartbeat' },
    ]);
  });

  it('survives malformed bodies and non-JSON data without throwing', () => {
    expect(parseDahuaEventBody('garbage')).toBeNull();
    expect(parseDahuaEventBody('Code=VideoMotion;action=Start;index=1;data=not json')).toEqual({ type: 'event', event: { code: 'VideoMotion', action: 'Start', index: 1 } });
    expect(() => new DahuaEventStreamParser('b').push(Buffer.alloc(2 * 1024 * 1024))).toThrow(/too large/);
  });
});

describe('normalizeDahuaEvent', () => {
  const at = new Date('2026-12-02T10:00:00Z');
  const n = (code: string, action = 'Start', index: number | null = 0, data?: unknown) => normalizeDahuaEvent({ code, action, index, ...(data !== undefined && { data }) }, at)!;

  it('maps codes to kinds and 0-based index to 1-based channel', () => {
    expect(n('SmartMotionHuman', 'Start', 0)).toMatchObject({ kind: 'person', channel: 1, objectType: 'Human', action: 'start', at: at.toISOString() });
    expect(n('SmartMotionVehicle', 'Pulse', 4)).toMatchObject({ kind: 'vehicle', channel: 5, objectType: 'Vehicle', action: 'pulse' });
    const table: Record<string, string> = {
      VideoMotion: 'motion', CrossLineDetection: 'line_crossing', CrossRegionDetection: 'intrusion', WanderDetection: 'loitering',
      LeftDetection: 'object_left', TakenAwayDetection: 'object_removed', FaceDetection: 'face', VideoBlind: 'tamper', VideoLoss: 'video_loss', Whatever: 'other',
    };
    for (const [code, kind] of Object.entries(table)) expect(n(code).kind, code).toBe(kind);
  });

  it('refines with data.Object.ObjectType and keeps device-level events channel-less', () => {
    expect(n('CrossRegionDetection', 'Start', 1, { Object: { ObjectType: 'Vehicle' } })).toMatchObject({ kind: 'intrusion', objectType: 'Vehicle', channel: 2 });
    for (const code of ['StorageFailure', 'StorageNotExist', 'StorageLowSpace']) expect(n(code)).toMatchObject({ kind: 'storage', channel: null });
    expect(n('LoginFailure', 'Pulse', 0, { Address: '10.0.0.9', UserName: 'admin', Password: 'x' })).toMatchObject({ kind: 'login_failure', channel: null, data: { Address: '10.0.0.9' } });
  });

  it('drops unknown actions and oversized data', () => {
    expect(normalizeDahuaEvent({ code: 'VideoMotion', action: 'Explode', index: 0 })).toBeNull();
    expect(n('VideoMotion', 'Start', 0, { blob: 'x'.repeat(5000) }).data).toBeUndefined();
  });
});

let emu: RunningEmulator | null = null;
let rt: DeviceRuntime | null = null;
let proxy: RtspReplayProxy | null = null;
afterEach(async () => {
  await rt?.close();
  await proxy?.stop();
  await emu?.close();
  emu = rt = proxy = null;
});

const waitFor = async (pred: () => boolean, ms = 6000) => {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
};

const refFor = (url: string, password = creds.password): DeviceRef => ({
  key: 'dev-1',
  adapterId: 'dahua-http',
  target: { deviceServiceUrl: url.replace('/onvif/device_service', '/'), credentials: { username: 'admin', password } },
});

async function makeRuntime(extra: ConstructorParameters<typeof DeviceRuntime>[0] extends infer O ? Partial<O> : never) {
  proxy = new RtspReplayProxy({ listenHost: '127.0.0.1', listenPort: 0, advertiseHost: '127.0.0.1', policy });
  await proxy.start();
  rt = new DeviceRuntime({ policy, proxy, ...(extra as object) });
  return rt;
}

describe('Dahua event watch against the emulator', () => {
  it('streams events through the adapter (digest auth, normalized) and fetches a snapshot', async () => {
    emu = await startOnvifEmulator({ onvif: false, vendorApi: 'dahua', channels: 4 });
    const a = new DahuaHttpAdapter({ deviceServiceUrl: emu.url.replace('/onvif/device_service', '/'), credentials: creds }, { policy });
    const got: string[] = [];
    const ctl = new AbortController();
    const done = a.events.watch({ signal: ctl.signal, onEvent: (e) => got.push(`${e.kind}:${e.channel}:${e.action}`) });
    await waitFor(() => emu!.dahuaEventClients() === 1);
    emu.emitDahuaEvent({ code: 'VideoBlind', action: 'Start', index: 1 });
    emu.emitDahuaEvent({ code: 'SmartMotionHuman', action: 'Pulse', index: 0 });
    await waitFor(() => got.length === 2);
    expect(got).toEqual(['tamper:2:start', 'person:1:pulse']);
    ctl.abort();
    await done.catch(() => undefined);
    const snap = await a.events.snapshot(2);
    expect(snap.data.equals(EMULATOR_JPEG)).toBe(true);
    await expect(a.events.snapshot(9)).rejects.toMatchObject({ code: 'DEVICE_FAULT' });
  });

  it('runtime: delivers events with deviceKey/source, reconnects after a dropped stream, stops on unwatch', async () => {
    emu = await startOnvifEmulator({ onvif: false, vendorApi: 'dahua', channels: 2 });
    const events: DeviceEvent[] = [];
    const states: WatchState[] = [];
    const r = await makeRuntime({ onEvent: (e: DeviceEvent) => events.push(e), onWatchState: (_k: string, s: WatchState) => states.push(s), eventBackoff: { minMs: 50, maxMs: 200 } });
    await r.watchEvents(refFor(emu.url));
    await r.watchEvents(refFor(emu.url)); // idempotent
    await waitFor(() => emu!.dahuaEventClients() === 1);
    emu.emitDahuaEvent({ code: 'VideoLoss', action: 'Start', index: 1 });
    await waitFor(() => events.length === 1);
    expect(events[0]).toMatchObject({ deviceKey: 'dev-1', source: 'device', kind: 'video_loss', channel: 2, action: 'start' });

    emu.dropDahuaEventStreams();
    await waitFor(() => states.includes('reconnecting'));
    await waitFor(() => emu!.dahuaEventClients() === 1);
    emu.emitDahuaEvent({ code: 'VideoBlind', action: 'Start', index: 0 });
    await waitFor(() => events.length === 2);
    expect(events[1]!.kind).toBe('tamper');

    await r.unwatchEvents('dev-1');
    await waitFor(() => emu!.dahuaEventClients() === 0);
    expect(states.at(-1)).toBe('stopped');
  });

  it('runtime: rejected credentials are reported once and never retried', async () => {
    emu = await startOnvifEmulator({ onvif: false, vendorApi: 'dahua' });
    const states: WatchState[] = [];
    const r = await makeRuntime({ onWatchState: (_k: string, s: WatchState) => states.push(s), eventBackoff: { minMs: 20, maxMs: 40 } });
    await r.watchEvents(refFor(emu.url, 'wrong'));
    await waitFor(() => states.includes('auth_failed'));
    const attempts = () => emu!.requests.filter((q) => q.action.includes('eventManager')).length;
    const after = attempts();
    await new Promise((res) => setTimeout(res, 400));
    expect(attempts()).toBe(after);
    expect(states).toEqual(['auth_failed']);
  });

  it('runtime: a silent stream (no heartbeat) is dropped after the heartbeat timeout and re-established', async () => {
    emu = await startOnvifEmulator({ onvif: false, vendorApi: 'dahua', eventHeartbeatMs: 30 });
    const states: WatchState[] = [];
    const r = await makeRuntime({ onWatchState: (_k: string, s: WatchState) => states.push(s), eventBackoff: { minMs: 20, maxMs: 40 }, eventHeartbeatTimeoutMs: 250 });
    await r.watchEvents(refFor(emu.url));
    await waitFor(() => states.includes('connected'));
    emu.freezeDahuaEventStreams();
    await waitFor(() => states.includes('reconnecting'));
    expect(states.filter((s) => s === 'connected').length).toBeGreaterThanOrEqual(1);
  });

  it('runtime: changed credentials restart the watch', async () => {
    emu = await startOnvifEmulator({ onvif: false, vendorApi: 'dahua' });
    const r = await makeRuntime({});
    await r.watchEvents(refFor(emu.url));
    await waitFor(() => emu!.dahuaEventClients() === 1);
    await r.watchEvents(refFor(emu.url, 'Different1'));
    await waitFor(() => emu!.requests.filter((q) => q.action.includes('eventManager') && !q.authenticated).length >= 1);
    await r.unwatchEvents('dev-1');
  });
});
