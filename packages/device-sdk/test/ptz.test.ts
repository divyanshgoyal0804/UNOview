import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AdapterRegistry,
  DahuaCompatibleAdapter,
  DahuaHttpAdapter,
  DeviceRuntime,
  NetworkPolicy,
  OnvifAdapter,
  PTZ_DEADMAN_MS,
  dahuaMoveCode,
  dahuaSpeed,
  isPtzModel,
  probeDevice,
  type DeviceAdapter,
  type DeviceRef,
  type PtzController,
} from '../src/index.js';
import { startOnvifEmulator, type RunningEmulator } from '../src/testing/onvif-emulator.js';

// MOCKED-PROTOCOL TESTS against emulated devices. Not hardware.

const policy = NetworkPolicy.default({ allowedCidrs: ['127.0.0.0/8'], deniedCidrs: [] });
const ctx = { policy };
const creds = { username: 'admin', password: 'Admin@123' };
const base = (e: RunningEmulator) => e.url.replace('/onvif/device_service', '/');

let emu: RunningEmulator | null = null;
afterEach(async () => {
  vi.useRealTimers();
  await emu?.close();
  emu = null;
});

describe('Dahua PTZ code mapping', () => {
  it('maps pan/tilt signs to the 8-way codes with a deadzone, zoom-only to Tele/Wide', () => {
    const m = (pan: number, tilt: number, zoom = 0) => dahuaMoveCode({ pan, tilt, zoom });
    expect(m(1, 0)).toBe('Right');
    expect(m(-1, 0)).toBe('Left');
    expect(m(0, 1)).toBe('Up');
    expect(m(0, -1)).toBe('Down');
    expect(m(-0.5, 0.5)).toBe('LeftUp');
    expect(m(0.5, 0.5)).toBe('RightUp');
    expect(m(-0.5, -0.5)).toBe('LeftDown');
    expect(m(0.5, -0.5)).toBe('RightDown');
    expect(m(0.1, 0.1)).toBeNull();
    expect(m(0.1, 0, 0.5)).toBe('ZoomTele');
    expect(m(0, 0, -0.5)).toBe('ZoomWide');
    expect(m(0.5, 0, 1)).toBe('Right');
  });
  it('derives speed 1..8 from magnitude, or uses the explicit one clamped', () => {
    expect(dahuaSpeed({ pan: 1, tilt: 0, zoom: 0 })).toBe(8);
    expect(dahuaSpeed({ pan: 0.2, tilt: 0, zoom: 0 })).toBe(2);
    expect(dahuaSpeed({ pan: 0.5, tilt: -1, zoom: 0 })).toBe(8);
    expect(dahuaSpeed({ pan: 1, tilt: 0, zoom: 0 }, 3)).toBe(3);
    expect(dahuaSpeed({ pan: 1, tilt: 0, zoom: 0 }, 99)).toBe(8);
  });
});

describe('Dahua ptz.cgi (dahua-http)', () => {
  const make = async (presets: { token: string; name: string }[] = []) => {
    emu = await startOnvifEmulator({ onvif: false, vendorApi: 'dahua', kind: 'nvr', channels: 4, ptz: true, ptzPresets: presets });
    return new DahuaHttpAdapter({ deviceServiceUrl: base(emu), credentials: creds }, ctx);
  };

  it('start/stop with channel, code and speed; direction change stops the previous code first; keepalive is not resent', async () => {
    const a = await make();
    await a.ptz.move({ channel: 3 }, { pan: -1, tilt: 0, zoom: 0 });
    await a.ptz.move({ channel: 3 }, { pan: -1, tilt: 0, zoom: 0 }); // keepalive
    await a.ptz.move({ channel: 3 }, { pan: 0.5, tilt: 0.5, zoom: 0 });
    await a.ptz.stop({ channel: 3 });
    expect(emu!.ptzCalls.map((c) => `${c.op}:${c.params['code']}:${c.params['channel']}:${c.params['arg2']}`)).toEqual([
      'start:Left:3:8',
      'stop:Left:3:0',
      'start:RightUp:3:5',
      'stop:RightUp:3:0',
    ]);
    expect(emu!.requests.every((r) => r.authenticated || r.action.startsWith('GET') )).toBe(true);
  });

  it('zoom-only uses ZoomTele/ZoomWide; zero velocity stops', async () => {
    const a = await make();
    await a.ptz.move({ channel: 1 }, { pan: 0, tilt: 0, zoom: 1 });
    await a.ptz.move({ channel: 1 }, { pan: 0, tilt: 0, zoom: 0 });
    expect(emu!.ptzCalls.map((c) => `${c.op}:${c.params['code']}`)).toEqual(['start:ZoomTele', 'stop:ZoomTele']);
  });

  it('parses presets from key=value lines; token is the Index', async () => {
    const a = await make([
      { token: '1', name: 'Gate' },
      { token: '7', name: '' },
    ]);
    expect(await a.ptz.getPresets({ channel: 2 })).toEqual([
      { token: '1', name: 'Gate' },
      { token: '7', name: 'Preset 7' },
    ]);
    expect(emu!.ptzCalls[0]!.params['channel']).toBe('2');
  });

  it('goto / set (first free slot, then named) / clear preset', async () => {
    const a = await make([{ token: '1', name: 'Gate' }]);
    await a.ptz.gotoPreset({ channel: 2 }, '1');
    const saved = await a.ptz.setPreset({ channel: 2 }, 'Door');
    expect(saved).toEqual({ token: '2', name: 'Door' });
    expect(await a.ptz.getPresets({ channel: 2 })).toContainEqual({ token: '2', name: 'Door' });
    await a.ptz.removePreset({ channel: 2 }, '1');
    const codes = emu!.ptzCalls.filter((c) => c.op === 'start').map((c) => `${c.params['code']}:${c.params['arg2']}`);
    expect(codes).toEqual(['GotoPreset:1', 'SetPreset:2', 'ClearPreset:1']);
    await expect(a.ptz.gotoPreset({ channel: 2 }, 'abc')).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
  });

  it('focus and iris use their codes and stop the last one', async () => {
    const a = await make();
    await a.ptz.focus({ channel: 1 }, 'near');
    await a.ptz.focus({ channel: 1 }, 'stop');
    await a.ptz.iris({ channel: 1 }, 'open');
    await a.ptz.iris({ channel: 1 }, 'stop');
    expect(emu!.ptzCalls.map((c) => `${c.op}:${c.params['code']}`)).toEqual(['start:FocusNear', 'stop:FocusNear', 'start:IrisLarge', 'stop:IrisLarge']);
  });

  it('stop on a fresh adapter (nothing tracked) sends every motion stop code; focus/iris stop likewise', async () => {
    const a = await make();
    await a.ptz.stop({ channel: 2 });
    expect(emu!.ptzCalls.map((c) => `${c.op}:${c.params['code']}:${c.params['channel']}`)).toEqual(
      ['Up', 'Down', 'Left', 'Right', 'LeftUp', 'RightUp', 'LeftDown', 'RightDown', 'ZoomTele', 'ZoomWide'].map((c) => `stop:${c}:2`),
    );
    emu!.ptzCalls.length = 0;
    await a.ptz.focus({ channel: 2 }, 'stop');
    await a.ptz.iris({ channel: 2 }, 'stop');
    expect(emu!.ptzCalls.map((c) => c.params['code'])).toEqual(['FocusNear', 'FocusFar', 'IrisLarge', 'IrisSmall']);
  });

  it('detects PTZ per channel best-effort during probe', async () => {
    emu = await startOnvifEmulator({ onvif: false, vendorApi: 'dahua', kind: 'nvr', channels: 2, ptz: true });
    const report = await probeDevice(new AdapterRegistry(), { deviceServiceUrl: base(emu), credentials: creds }, ctx, { adapterId: 'dahua-http' });
    expect(report.profiles.every((p) => p.hasPtz)).toBe(true);
    await emu.close();
    emu = await startOnvifEmulator({ onvif: false, vendorApi: 'dahua', kind: 'nvr', channels: 2, ptz: false });
    const none = await probeDevice(new AdapterRegistry(), { deviceServiceUrl: base(emu), credentials: creds }, ctx, { adapterId: 'dahua-http' });
    expect(none.profiles.some((p) => p.hasPtz)).toBe(false);
  });

  it('on an NVR, the camera model behind each channel decides, not the NVR caps (which say PTZ everywhere)', async () => {
    emu = await startOnvifEmulator({
      onvif: false,
      vendorApi: 'dahua',
      kind: 'nvr',
      channels: 4,
      ptz: true,
      remoteModels: ['CP-UNC-DA21PL3C-Y', 'CP-UNP-4025L10-DS', 'DH-SD49225XA-HNR', ''],
    });
    const report = await probeDevice(new AdapterRegistry(), { deviceServiceUrl: base(emu), credentials: creds }, ctx, { adapterId: 'dahua-http' });
    const ptzChannels = [...new Set(report.profiles.filter((p) => p.hasPtz).map((p) => p.videoSourceToken))].sort();
    // ch1 fixed dome: no; ch2/ch3 PTZ models: yes; ch4 no model reported: falls back to caps (true here).
    expect(ptzChannels).toEqual(['ch2', 'ch3', 'ch4']);
  });

  it('isPtzModel', () => {
    for (const m of ['CP-UNP-2025L10-DS', 'DH-SD49225XA-HNR', 'SD1A404XB-GNR', 'DH-PTZ1C203UE-GN-W', 'IPC-XYZ-SD']) expect(isPtzModel(m), m).toBe(true);
    for (const m of ['CP-UNC-DA21PL3C-Y', 'CP-UNC-TA21L3', 'DH-IPC-HDW1230SP', 'CP-UNR-108F1', 'HDSD-123']) expect(isPtzModel(m), m).toBe(false);
  });
});

describe('ONVIF PTZ against the emulator', () => {
  it('ContinuousMove / Stop on the main profile, presets round trip', async () => {
    emu = await startOnvifEmulator({ ptz: true, ptzPresets: [{ token: 'P1', name: 'Home' }] });
    const a = new OnvifAdapter({ deviceServiceUrl: emu.url, credentials: creds }, ctx);
    const main = (await a.getMediaProfiles()).find((p) => p.role === 'main')!;
    expect(main.hasPtz).toBe(true);
    await a.ptz.move({ channel: 1 }, { pan: 0.5, tilt: -0.25, zoom: 0 });
    await a.ptz.stop({ channel: 1 });
    const calls = emu.ptzCalls;
    expect(calls[0]).toMatchObject({ op: 'ContinuousMove', params: { profile: main.token, x: '0.5', y: '-0.25' } });
    expect(calls[1]).toMatchObject({ op: 'Stop', params: { profile: main.token } });
    expect(await a.ptz.getPresets({ channel: 1 })).toEqual([{ token: 'P1', name: 'Home' }]);
    const p = await a.ptz.setPreset({ channel: 1 }, 'Door');
    expect(p.name).toBe('Door');
    await a.ptz.gotoPreset({ channel: 1 }, p.token);
    await a.ptz.removePreset({ channel: 1 }, p.token);
    expect(emu.ptzCalls.map((c) => c.op)).toEqual(['ContinuousMove', 'Stop', 'SetPreset', 'GotoPreset', 'RemovePreset']);
    await a.close();
  });

  it('reports NOT_SUPPORTED when the device has no PTZ service', async () => {
    emu = await startOnvifEmulator({ ptz: false });
    const a = new OnvifAdapter({ deviceServiceUrl: emu.url, credentials: creds }, ctx);
    await expect(a.ptz.move({ channel: 1 }, { pan: 1, tilt: 0, zoom: 0 })).rejects.toMatchObject({ code: 'NOT_SUPPORTED' });
    await a.close();
  });

  it('dahua-compatible uses ONVIF PTZ when advertised, otherwise ptz.cgi', async () => {
    emu = await startOnvifEmulator({ ptz: true, vendorApi: 'dahua' });
    const a = new DahuaCompatibleAdapter({ deviceServiceUrl: emu.url, credentials: creds }, ctx);
    await a.ptz.move({ channel: 1 }, { pan: 1, tilt: 0, zoom: 0 });
    expect(emu.ptzCalls[0]).toMatchObject({ via: 'onvif', op: 'ContinuousMove' });
    await a.close();
    await emu.close();
    // ONVIF present but PTZ service not advertised; Dahua CGI still answers.
    emu = await startOnvifEmulator({ ptz: false, vendorApi: 'dahua' });
    const b = new DahuaCompatibleAdapter({ deviceServiceUrl: emu.url, credentials: creds }, ctx);
    await expect(b.ptz.move({ channel: 1 }, { pan: 1, tilt: 0, zoom: 0 })).rejects.toBeDefined(); // emulator rejects ptz.cgi when ptz=false
    await b.close();
  });
});

describe('DeviceRuntime dead-man stop', () => {
  const makeRuntime = () => {
    const calls: string[] = [];
    const ptz: PtzController = {
      move: async (t, v) => void calls.push(`move:${t.channel}:${v.pan}`),
      stop: async (t) => void calls.push(`stop:${t.channel}`),
      getPresets: async () => [],
      gotoPreset: async () => undefined,
      setPreset: async (_t, name) => ({ token: '1', name }),
      removePreset: async () => undefined,
      focus: async (t, d) => void calls.push(`focus:${t.channel}:${d}`),
      iris: async () => undefined,
    };
    const adapter = { id: 'fake', ptz, close: async () => undefined } as unknown as DeviceAdapter;
    const registry = { create: () => adapter } as unknown as AdapterRegistry;
    const runtime = new DeviceRuntime({ policy, proxy: {} as never, registry });
    const ref: DeviceRef = { key: 'dev1', adapterId: 'fake', target: { deviceServiceUrl: 'http://127.0.0.1/', credentials: creds } };
    return { runtime, ref, calls };
  };
  const v = { pan: 1, tilt: 0, zoom: 0 };

  it('auto-stops 1500 ms after the last move; each move re-arms the timer', async () => {
    vi.useFakeTimers();
    const { runtime, ref, calls } = makeRuntime();
    await runtime.ptzMove(ref, { channel: 1 }, v);
    await vi.advanceTimersByTimeAsync(PTZ_DEADMAN_MS - 100);
    expect(calls).toEqual(['move:1:1']);
    await runtime.ptzMove(ref, { channel: 1 }, v); // keepalive
    await vi.advanceTimersByTimeAsync(PTZ_DEADMAN_MS - 100);
    expect(calls).toEqual(['move:1:1', 'move:1:1']);
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toEqual(['move:1:1', 'move:1:1', 'stop:1']);
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls.filter((c) => c.startsWith('stop'))).toHaveLength(1);
    await runtime.close();
  });

  it('explicit stop clears the timer; channels are independent; close clears all', async () => {
    vi.useFakeTimers();
    const { runtime, ref, calls } = makeRuntime();
    await runtime.ptzMove(ref, { channel: 1 }, v);
    await runtime.ptzMove(ref, { channel: 2 }, v);
    await runtime.ptzStop(ref, { channel: 1 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(calls).toEqual(['move:1:1', 'move:2:1', 'stop:1', 'stop:2']);
    await runtime.ptzMove(ref, { channel: 3 }, v);
    await runtime.close();
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls.some((c) => c === 'stop:3')).toBe(false);
  });

  it('focus gets a dead-man too; adapters without ptz are NOT_SUPPORTED', async () => {
    vi.useFakeTimers();
    const { runtime, ref, calls } = makeRuntime();
    await runtime.ptzFocus(ref, { channel: 1 }, 'near');
    await vi.advanceTimersByTimeAsync(1600);
    expect(calls).toEqual(['focus:1:near', 'focus:1:stop']);
    await runtime.close();
    const bare = new DeviceRuntime({ policy, proxy: {} as never, registry: { create: () => ({ id: 'x', close: async () => undefined }) } as never });
    await expect(bare.ptzMove(ref, { channel: 1 }, v)).rejects.toMatchObject({ code: 'NOT_SUPPORTED' });
  });
});
