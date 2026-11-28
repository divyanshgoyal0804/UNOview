import type { AdapterContext, DeviceAdapter, DeviceAdapterFactory, DeviceProbeReport } from './adapter.js';
import { OnvifAdapter } from './onvif/onvif-adapter.js';
import { DahuaCompatibleAdapter } from './vendors/dahua-compatible.js';
import { DahuaHttpAdapter } from './vendors/dahua-http.js';
import { HikvisionIsapiAdapter } from './vendors/hikvision-isapi.js';
import { DeviceError, type DeviceConnectionTarget, type DeviceInformation, type DeviceKind, type StreamUri } from '../types.js';

export const onvifAdapterFactory: DeviceAdapterFactory = {
  id: 'onvif',
  score: () => 1,
  create: (target, ctx) => new OnvifAdapter(target, ctx),
};

export const dahuaCompatibleFactory: DeviceAdapterFactory = {
  id: 'dahua-compatible',
  score: (info) => (/cp[\s_-]?plus|aditya infotech|dahua/i.test(info.manufacturer) ? 10 : 0),
  create: (target, ctx) => new DahuaCompatibleAdapter(target, ctx),
};

/** Vendor-API adapters: chosen explicitly when a device is added without ONVIF (score 0). */
export const dahuaHttpFactory: DeviceAdapterFactory = {
  id: 'dahua-http',
  score: () => 0,
  create: (target, ctx) => new DahuaHttpAdapter(target, ctx),
};

export const hikvisionIsapiFactory: DeviceAdapterFactory = {
  id: 'hikvision-isapi',
  score: () => 0,
  create: (target, ctx) => new HikvisionIsapiAdapter(target, ctx),
};

export class AdapterRegistry {
  private readonly factories = new Map<string, DeviceAdapterFactory>();

  constructor(factories: DeviceAdapterFactory[] = [onvifAdapterFactory, dahuaCompatibleFactory, dahuaHttpFactory, hikvisionIsapiFactory]) {
    for (const f of factories) this.register(f);
  }

  register(factory: DeviceAdapterFactory): void {
    this.factories.set(factory.id, factory);
  }

  get(id: string): DeviceAdapterFactory {
    const f = this.factories.get(id);
    if (!f) throw new Error(`unknown adapter ${id}`);
    return f;
  }

  select(info: DeviceInformation, scopes: string[] = []): DeviceAdapterFactory {
    let best = this.get('onvif');
    let bestScore = 0;
    for (const f of this.factories.values()) {
      const s = f.score(info, scopes);
      if (s > bestScore) (best = f), (bestScore = s);
    }
    return best;
  }

  create(adapterId: string, target: DeviceConnectionTarget, ctx: AdapterContext): DeviceAdapter {
    return this.get(adapterId).create(target, ctx);
  }
}

export function classifyDevice(info: DeviceInformation, scopes: string[], videoSourceCount: number, hasSearch: boolean): DeviceKind {
  const text = `${info.model} ${info.hardwareId}`;
  // Analog/hybrid recorders (CP Plus/Dahua XVR, HCVR; Hikvision DVR/"DS-7xxxHxI") before NVRs.
  if (/(XVR|DVR|HCVR|HDCVI|TVI|UVR)/i.test(text)) return 'dvr';
  if (scopes.some((s) => /type\/(Network_Video_Recorder|NVR|recorder)/i.test(s)) || /(NVR|UNR)/i.test(text)) return 'nvr';
  if (videoSourceCount > 1 && hasSearch) return 'nvr';
  if (/IPCamera|IPC/i.test(text)) return 'camera';
  if (scopes.some((s) => /type\/(encoder|video_encoder)$/i.test(s)) && videoSourceCount > 1) return 'encoder';
  if (videoSourceCount >= 1) return 'camera';
  return 'unknown';
}

/**
 * Full authenticated identification of a device. Hard failures (auth, network)
 * throw; optional features that fail become warnings.
 */
export async function probeDevice(
  registry: AdapterRegistry,
  target: DeviceConnectionTarget,
  ctx: AdapterContext,
  opts: { scopes?: string[]; adapterId?: string } = {},
): Promise<DeviceProbeReport> {
  const warnings: string[] = [];
  let adapter: DeviceAdapter = registry.create(opts.adapterId ?? 'onvif', target, ctx);
  try {
    let information = await adapter.getDeviceInformation();
    if (!opts.adapterId) {
      const chosen = registry.select(information, opts.scopes);
      if (chosen.id !== adapter.id) {
        await adapter.close();
        adapter = chosen.create(target, ctx);
        information = await adapter.getDeviceInformation();
      }
    }
    const capabilities = await adapter.getCapabilities();
    for (const s of capabilities.services) {
      if (!s.supported && ['media', 'media2', 'recording', 'search', 'replay', 'ptz'].includes(s.name)) {
        warnings.push(`service ${s.name} not available: ${s.reason ?? 'unsupported'}`);
      }
    }
    let videoSources: DeviceProbeReport['videoSources'] = [];
    try {
      videoSources = await adapter.getVideoSources();
    } catch (err) {
      warnings.push(`video sources: ${(err as Error).message}`);
    }
    let profiles: DeviceProbeReport['profiles'] = [];
    try {
      profiles = await adapter.getMediaProfiles();
    } catch (err) {
      if (err instanceof DeviceError && err.code === 'AUTH_FAILED') throw err;
      warnings.push(`media profiles: ${(err as Error).message}`);
    }
    const streams: StreamUri[] = [];
    for (const p of profiles) {
      try {
        const s = await adapter.getStreamUri(p.token);
        streams.push(s);
        if (s.rewritten) warnings.push(`stream URI for ${p.token} pointed at another host; rewritten to device host`);
      } catch (err) {
        warnings.push(`stream URI for ${p.token}: ${(err as Error).message}`);
      }
    }
    let recordingSummary: DeviceProbeReport['recordingSummary'];
    if (capabilities.recordingSearch) {
      try {
        recordingSummary = await adapter.getRecordingSummary();
      } catch (err) {
        warnings.push(`recording summary: ${(err as Error).message}`);
      }
    }
    const kind = classifyDevice(information, opts.scopes ?? [], capabilities.videoSourceCount, capabilities.recordingSearch);
    return {
      adapterId: adapter.id,
      kind,
      information,
      capabilities,
      videoSources,
      profiles,
      streams,
      ...(recordingSummary && { recordingSummary }),
      warnings,
    };
  } finally {
    await adapter.close();
  }
}
