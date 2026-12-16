import type { FocusDirection, IrisDirection, PtzController, PtzPreset, PtzTarget, PtzVelocity } from '../adapter.js';
import { DeviceHttpClient, parseKeyValueLines } from '../../http/digest-client.js';
import { DeviceError } from '../../types.js';

/** Axis magnitudes below this are treated as "not moving" on that axis. */
export const PTZ_DEADZONE = 0.15;

/** Dahua 8-way direction code from the sign of pan/tilt (diagonals are horizontal-first: "LeftUp"), else zoom; null = no movement. */
export function dahuaMoveCode(v: PtzVelocity): string | null {
  const h = v.pan > PTZ_DEADZONE ? 'Right' : v.pan < -PTZ_DEADZONE ? 'Left' : '';
  const vert = v.tilt > PTZ_DEADZONE ? 'Up' : v.tilt < -PTZ_DEADZONE ? 'Down' : '';
  if (h || vert) return h + vert;
  if (v.zoom > PTZ_DEADZONE) return 'ZoomTele';
  if (v.zoom < -PTZ_DEADZONE) return 'ZoomWide';
  return null;
}

const MOVE_CODES = ['Up', 'Down', 'Left', 'Right', 'LeftUp', 'RightUp', 'LeftDown', 'RightDown', 'ZoomTele', 'ZoomWide'];
const FOCUS_CODES = ['FocusNear', 'FocusFar'];
const IRIS_CODES = ['IrisLarge', 'IrisSmall'];

export function dahuaSpeed(v: PtzVelocity, explicit?: number): number {
  const raw = explicit ?? 1 + 7 * Math.max(Math.abs(v.pan), Math.abs(v.tilt), Math.abs(v.zoom));
  return Math.min(8, Math.max(1, Math.round(raw)));
}

/**
 * PTZ over the Dahua HTTP API (`/cgi-bin/ptz.cgi`). Channel numbers are 1-based.
 * Continuous move = `action=start` with a direction code until `action=stop` with the same code,
 * so the last started code is tracked per channel. UNVERIFIED on hardware.
 */
export class DahuaPtz implements PtzController {
  /** channel -> {code, speed} of the motion currently started on the device. */
  private readonly active = new Map<string, { code: string; speed: number }>();
  /** Serialises requests per adapter so stop/start pairs cannot interleave. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly http: DeviceHttpClient) {}

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async cgi(query: string): Promise<string> {
    const path = `/cgi-bin/ptz.cgi?${query}`;
    const res = await this.http.get(path);
    if (res.status === 404 || res.status === 501) throw new DeviceError('NOT_SUPPORTED', 'ptz.cgi: PTZ not supported by device');
    if (res.status !== 200 || /^Error/i.test(res.body.trim())) {
      throw new DeviceError('DEVICE_FAULT', `ptz.cgi: ${res.status !== 200 ? `HTTP ${res.status}` : res.body.trim().slice(0, 120)}`);
    }
    return res.body;
  }

  private ch(target: PtzTarget): number {
    if (!Number.isInteger(target.channel) || target.channel < 1) throw new DeviceError('BAD_RESPONSE', 'PTZ requires a 1-based channel');
    return target.channel;
  }

  private start(channel: number, code: string, speed: number): Promise<string> {
    return this.cgi(`action=start&channel=${channel}&code=${code}&arg1=0&arg2=${speed}&arg3=0`);
  }

  private stopCode(channel: number, code: string): Promise<string> {
    return this.cgi(`action=stop&channel=${channel}&code=${code}&arg1=0&arg2=0&arg3=0`);
  }

  move(target: PtzTarget, velocity: PtzVelocity, speed?: number): Promise<void> {
    const channel = this.ch(target);
    const code = dahuaMoveCode(velocity);
    if (!code) return this.stop(target);
    const spd = dahuaSpeed(velocity, speed);
    return this.serial(async () => {
      const key = `${channel}`;
      const cur = this.active.get(key);
      if (cur && cur.code === code && cur.speed === spd) return; // keepalive: device is already moving that way
      if (cur && cur.code !== code) {
        this.active.delete(key);
        await this.stopCode(channel, cur.code);
      }
      await this.start(channel, code, spd);
      this.active.set(key, { code, speed: spd });
    });
  }

  stop(target: PtzTarget): Promise<void> {
    const channel = this.ch(target);
    return this.serial(async () => {
      const key = `${channel}`;
      const cur = this.active.get(key);
      this.active.delete(key);
      if (cur) await this.stopCode(channel, cur.code);
      else await this.stopAll(channel, MOVE_CODES); // nothing tracked (fresh adapter): stop every motion code
    });
  }

  /** Send stop for each code, ignoring individual failures; throw only if every one failed. */
  private async stopAll(channel: number, codes: string[]): Promise<void> {
    let ok = 0;
    let last: unknown;
    for (const code of codes) {
      try {
        await this.stopCode(channel, code);
        ok++;
      } catch (err) {
        last = err;
      }
    }
    if (!ok) throw last;
  }

  async getPresets(target: PtzTarget): Promise<PtzPreset[]> {
    const channel = this.ch(target);
    const kv = parseKeyValueLines(await this.cgi(`action=getPresets&channel=${channel}`));
    const out: PtzPreset[] = [];
    for (let i = 0; i < 300; i++) {
      const index = kv.get(`presets[${i}].Index`);
      if (index === undefined) break;
      out.push({ token: index, name: kv.get(`presets[${i}].Name`) || `Preset ${index}` });
    }
    return out;
  }

  async gotoPreset(target: PtzTarget, presetToken: string): Promise<void> {
    const n = presetNumber(presetToken);
    return this.serial(async () => void (await this.cgi(`action=start&channel=${this.ch(target)}&code=GotoPreset&arg1=0&arg2=${n}&arg3=0`)));
  }

  async setPreset(target: PtzTarget, name: string, presetToken?: string): Promise<PtzPreset> {
    const channel = this.ch(target);
    let n: number;
    if (presetToken !== undefined) n = presetNumber(presetToken);
    else {
      const used = new Set((await this.getPresets(target)).map((p) => Number(p.token)));
      n = 1;
      while (used.has(n)) n++;
      if (n > 255) throw new DeviceError('DEVICE_FAULT', 'no free preset slot');
    }
    await this.serial(() => this.cgi(`action=start&channel=${channel}&code=SetPreset&arg1=0&arg2=${n}&arg3=0`));
    // Naming is a configuration item on Dahua devices; best effort (unverified), the preset itself is already saved.
    await this.http
      .get(`/cgi-bin/configManager.cgi?action=setConfig&PtzPreset[${channel - 1}][${n - 1}].Name=${encodeURIComponent(name)}`)
      .catch(() => undefined);
    return { token: String(n), name };
  }

  async removePreset(target: PtzTarget, presetToken: string): Promise<void> {
    const n = presetNumber(presetToken);
    return this.serial(async () => void (await this.cgi(`action=start&channel=${this.ch(target)}&code=ClearPreset&arg1=0&arg2=${n}&arg3=0`)));
  }

  focus(target: PtzTarget, dir: FocusDirection): Promise<void> {
    return this.lens(target, 'focus', dir === 'near' ? 'FocusNear' : dir === 'far' ? 'FocusFar' : null);
  }

  iris(target: PtzTarget, dir: IrisDirection): Promise<void> {
    return this.lens(target, 'iris', dir === 'open' ? 'IrisLarge' : dir === 'close' ? 'IrisSmall' : null);
  }

  private lens(target: PtzTarget, kind: 'focus' | 'iris', code: string | null): Promise<void> {
    const channel = this.ch(target);
    return this.serial(async () => {
      const key = `${channel}:${kind}`;
      const cur = this.active.get(key);
      if (cur && cur.code === code) return;
      if (cur) {
        this.active.delete(key);
        await this.stopCode(channel, cur.code);
      } else if (!code) {
        await this.stopAll(channel, kind === 'focus' ? FOCUS_CODES : IRIS_CODES);
      }
      if (code) {
        await this.start(channel, code, 4);
        this.active.set(key, { code, speed: 4 });
      }
    });
  }
}

function presetNumber(token: string): number {
  const n = Number(token);
  if (!Number.isInteger(n) || n < 1 || n > 255) throw new DeviceError('BAD_RESPONSE', `invalid preset token ${token}`);
  return n;
}

/**
 * Model names of PTZ / speed-dome units: Dahua `SD…`/`PTZ…`, CP Plus `UNP-…`/`…-SD`.
 * Fixed domes/bullets (e.g. CP-UNC-DA21PL3C-Y) don't match.
 */
export function isPtzModel(model: string): boolean {
  return /(^|[-_\s])(SD\d|PTZ|UNP-|SpeedDome)|(^|-)SD($|-)/i.test(model);
}

/**
 * NVR only: the model of the IP camera on each channel, from the `RemoteDevice` config
 * (`System_CONFIG_NETCAMERA_INFO_<n>` is channel n+1). Empty map on cameras/DVRs or on error.
 */
export async function dahuaRemoteModels(http: DeviceHttpClient): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  try {
    const res = await http.get('/cgi-bin/configManager.cgi?action=getConfig&name=RemoteDevice');
    if (res.status !== 200 || /^Error/i.test(res.body.trim())) return out;
    const disabled = new Set<number>();
    for (const [k, v] of parseKeyValueLines(res.body)) {
      const m = /NETCAMERA_INFO_(\d+)\.(DeviceType|Enable)$/.exec(k);
      if (!m) continue;
      const ch = Number(m[1]) + 1;
      if (m[2] === 'Enable' && /^false$/i.test(v)) disabled.add(ch);
      if (m[2] === 'DeviceType' && v.trim()) out.set(ch, v.trim());
    }
    for (const ch of disabled) out.delete(ch);
  } catch (err) {
    if (err instanceof DeviceError && err.code === 'AUTH_FAILED') throw err;
  }
  return out;
}

/**
 * Best-effort PTZ detection for one channel via `getCurrentProtocolCaps`.
 * On an NVR this describes the NVR's PTZ protocol, not the camera, and is `true` for every
 * channel — so callers prefer the remote camera model when the NVR reports one.
 */
export async function dahuaChannelHasPtz(http: DeviceHttpClient, channel: number): Promise<boolean> {
  try {
    const res = await http.get(`/cgi-bin/ptz.cgi?action=getCurrentProtocolCaps&channel=${channel}`);
    if (res.status !== 200 || /^Error/i.test(res.body.trim())) return false;
    for (const [k, v] of parseKeyValueLines(res.body)) {
      if (/Preset|Pan|Tilt|Zoom|Move/i.test(k) && /^(true|1)$/i.test(v)) return true;
    }
    return false;
  } catch (err) {
    if (err instanceof DeviceError && err.code === 'AUTH_FAILED') throw err;
    return false;
  }
}
