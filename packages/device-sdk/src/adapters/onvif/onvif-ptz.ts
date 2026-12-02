import type { Onvif } from 'onvif';
import type { FocusDirection, IrisDirection, PtzController, PtzPreset, PtzTarget, PtzVelocity } from '../adapter.js';
import { DeviceError, type MediaProfile } from '../../types.js';
import { toDeviceError } from './errors.js';

const clamp = (n: number) => Math.max(-1, Math.min(1, Number.isFinite(n) ? n : 0));

/** Device-side safety net: even if our stop is lost the device halts after this long. */
const MOVE_TIMEOUT_MS = 3000;

export interface OnvifPtzHost {
  cam: Onvif;
  ensureReady(): Promise<void>;
  hasPtzService(): boolean;
  profiles(): Promise<MediaProfile[]>;
}

/** PTZ through the ONVIF PTZ service (ContinuousMove/Stop/Presets) on the camera's main profile. */
export class OnvifPtz implements PtzController {
  constructor(private readonly host: OnvifPtzHost) {}

  private async prepare(target: PtzTarget): Promise<string> {
    await this.host.ensureReady();
    if (!this.host.hasPtzService()) throw new DeviceError('NOT_SUPPORTED', 'device does not advertise the ONVIF PTZ service');
    if (target.profileToken) return target.profileToken;
    const profiles = await this.host.profiles();
    const pick = profiles.find((p) => p.role === 'main' && p.hasPtz) ?? profiles.find((p) => p.hasPtz) ?? profiles.find((p) => p.role === 'main') ?? profiles[0];
    if (!pick) throw new DeviceError('NOT_SUPPORTED', 'device has no media profile to control');
    return pick.token;
  }

  private async run<T>(what: string, target: PtzTarget, fn: (token: string) => Promise<T>): Promise<T> {
    const token = await this.prepare(target);
    try {
      return await fn(token);
    } catch (err) {
      throw toDeviceError(err, what);
    }
  }

  move(target: PtzTarget, v: PtzVelocity): Promise<void> {
    const pan = clamp(v.pan);
    const tilt = clamp(v.tilt);
    const zoom = clamp(v.zoom);
    if (pan === 0 && tilt === 0 && zoom === 0) return this.stop(target);
    return this.run('ContinuousMove', target, (profileToken) =>
      this.host.cam.ptz.continuousMove({ profileToken, velocity: { x: pan, y: tilt, zoom }, timeout: MOVE_TIMEOUT_MS }),
    );
  }

  stop(target: PtzTarget): Promise<void> {
    return this.run('Stop', target, (profileToken) => this.host.cam.ptz.stop({ profileToken, panTilt: true, zoom: true }));
  }

  async getPresets(target: PtzTarget): Promise<PtzPreset[]> {
    const list = await this.run('GetPresets', target, (profileToken) => this.host.cam.ptz.getPresets({ profileToken }));
    return list.filter((p) => p.token).map((p) => ({ token: String(p.token), name: p.name ? String(p.name) : `Preset ${p.token}` }));
  }

  gotoPreset(target: PtzTarget, presetToken: string): Promise<void> {
    return this.run('GotoPreset', target, (profileToken) => this.host.cam.ptz.gotoPreset({ profileToken, presetToken }));
  }

  async setPreset(target: PtzTarget, name: string, presetToken?: string): Promise<PtzPreset> {
    const token = await this.run('SetPreset', target, (profileToken) =>
      this.host.cam.ptz.setPreset({ profileToken, presetName: name, ...(presetToken && { presetToken }) }),
    );
    return { token: String(token), name };
  }

  removePreset(target: PtzTarget, presetToken: string): Promise<void> {
    return this.run('RemovePreset', target, (profileToken) => this.host.cam.ptz.removePreset({ profileToken, presetToken }));
  }

  async focus(_target: PtzTarget, _dir: FocusDirection): Promise<void> {
    throw new DeviceError('NOT_SUPPORTED', 'focus control is not available over ONVIF PTZ on this adapter');
  }

  async iris(_target: PtzTarget, _dir: IrisDirection): Promise<void> {
    throw new DeviceError('NOT_SUPPORTED', 'iris control is not available over ONVIF PTZ on this adapter');
  }
}
