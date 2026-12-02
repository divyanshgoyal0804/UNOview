import type { AdapterContext, EventStream, PlaybackRequest, PtzController } from '../adapter.js';
import { DahuaEvents } from './dahua-events.js';
import { DahuaPtz } from './dahua-ptz.js';
import { DeviceHttpClient } from '../../http/digest-client.js';
import { OnvifAdapter } from '../onvif/onvif-adapter.js';
import {
  DeviceError,
  type DeviceCapabilities,
  type DeviceConnectionTarget,
  type PlaybackSource,
  type RecordingSearchQuery,
  type RecordingSearchResult,
  type RecordingSummary,
} from '../../types.js';
import { DahuaApi } from './dahua-http.js';

/**
 * Adapter for Dahua-platform devices, including CP Plus (widely reported to be a
 * Dahua OEM; THIS MUST BE CONFIRMED PER MODEL ON REAL HARDWARE).
 *
 * Behaviour = generic ONVIF, plus a vendor playback fallback when the device
 * does not expose the ONVIF Replay service: the Dahua RTSP playback URL
 *
 *   rtsp://<host>:<rtspPort>/cam/playback?channel=<n>&subtype=0&starttime=YYYY_MM_DD_HH_mm_ss&endtime=...
 *
 * Times in that URL are DEVICE-LOCAL time, so the device time zone offset from
 * GetSystemDateAndTime(LocalDateTime) is applied. Status: UNVERIFIED on hardware.
 */
export class DahuaCompatibleAdapter extends OnvifAdapter {
  override readonly id: string = 'dahua-compatible';
  /** Dahua HTTP API on the same host/port as the ONVIF service (used when ONVIF Search/Replay are absent). */
  private readonly dahua: DahuaApi;
  /** Event stream + snapshots through the Dahua HTTP API (the NVR's own analytics). */
  readonly events: EventStream;

  constructor(target: DeviceConnectionTarget, ctx: AdapterContext) {
    super(target, ctx);
    const origin = new URL(target.deviceServiceUrl).origin + '/';
    const http = new DeviceHttpClient(origin, target.credentials.username, target.credentials.password, ctx.policy, target.timeoutMs ?? 8000);
    this.dahua = new DahuaApi(http);
    this.events = new DahuaEvents(http);
    // PTZ: the ONVIF PTZ service when the device advertises it, otherwise the Dahua ptz.cgi.
    const onvifPtz = this.ptz;
    const cgi = new DahuaPtz(http);
    const pick = async (): Promise<PtzController> => {
      await this.init();
      return this.has('ptz') ? onvifPtz : cgi;
    };
    this.ptz = {
      move: async (...a) => (await pick()).move(...a),
      stop: async (...a) => (await pick()).stop(...a),
      getPresets: async (...a) => (await pick()).getPresets(...a),
      gotoPreset: async (...a) => (await pick()).gotoPreset(...a),
      setPreset: async (...a) => (await pick()).setPreset(...a),
      removePreset: async (...a) => (await pick()).removePreset(...a),
      focus: async (...a) => (await pick()).focus(...a),
      iris: async (...a) => (await pick()).iris(...a),
    };
  }

  override async getCapabilities(): Promise<DeviceCapabilities> {
    const caps = await super.getCapabilities();
    if (caps.recordingSearch && caps.replay) return caps;
    // Advertise the vendor fallback so the UI offers playback; it is attempted lazily.
    return { ...caps, vendorApi: { name: 'dahua-cgi', liveStreams: false, recordingSearch: !caps.recordingSearch, playback: !caps.replay } };
  }

  override async getRecordingSummary(): Promise<RecordingSummary> {
    await this.init();
    if (this.has('search')) return super.getRecordingSummary();
    return { numberRecordings: (await this.getVideoSources()).length };
  }

  /** ONVIF search when available, otherwise the Dahua mediaFileFind API per channel. */
  override async searchRecordings(query: RecordingSearchQuery): Promise<RecordingSearchResult> {
    await this.init();
    if (this.has('search')) return super.searchRecordings(query);
    const sources = await this.getVideoSources();
    const channels = query.channel ? [query.channel] : sources.map((_, i) => i + 1);
    const result: RecordingSearchResult = { recordings: [], segments: [], notes: ['Recordings found with the Dahua HTTP API (device has no ONVIF Search service).'] };
    for (const ch of channels) {
      const spans = await this.dahua.findRecordings(ch, query.from, query.to);
      if (!spans.length) continue;
      const token = `ch${ch}`;
      result.recordings.push({
        token,
        sourceName: `CH${ch}`,
        ...(sources[ch - 1] && { sourceVideoToken: sources[ch - 1]!.token }),
        earliest: new Date(spans[0]!.start).toISOString(),
        latest: new Date(spans.at(-1)!.end).toISOString(),
        tracks: [{ token: 'video', type: 'Video' }],
      });
      for (const sp of spans) {
        const start = Math.max(sp.start, query.from.getTime());
        const end = Math.min(sp.end, query.to.getTime());
        if (end > start) result.segments.push({ recordingToken: token, start: new Date(start).toISOString(), end: new Date(end).toISOString(), precision: 'exact' });
      }
    }
    result.segments.sort((a, b) => a.start.localeCompare(b.start));
    return result;
  }

  override async getPlaybackSource(request: PlaybackRequest): Promise<PlaybackSource> {
    await this.init();
    if (this.has('replay') && request.recordingToken && !/^ch\d+$/.test(request.recordingToken)) {
      try {
        return await super.getPlaybackSource(request);
      } catch (err) {
        if (!(err instanceof DeviceError) || (err.code !== 'NOT_SUPPORTED' && err.code !== 'DEVICE_FAULT')) throw err;
        this.ctx.log?.('warn', 'ONVIF replay failed; using Dahua playback URL fallback', { error: err.message });
      }
    }
    if (!request.channel || request.channel < 1) {
      throw new DeviceError('NOT_SUPPORTED', 'vendor playback fallback requires a channel number');
    }
    const port = this.target.options?.rtspPort ?? (await this.rtspPort());
    // Prefer the vendor clock (wall clock incl. device clock error); fall back to ONVIF LocalDateTime.
    const tz = await this.dahua.localOffsetMs().catch(() => this.tzOffsetMs ?? 0);
    // Long window: the recorder streams continuously through the recorded day.
    const end = request.end ?? new Date(request.start.getTime() + 12 * 3600_000);
    const uri = buildDahuaPlaybackUri(this.deviceHost, port, request.channel, request.start, end, tz);
    return {
      kind: 'vendor-rtsp',
      uri,
      start: request.start,
      end,
      supportsScale: false,
      supportsReverse: false,
    };
  }

  /** RTSP port as advertised in the live stream URI, default 554. */
  private async rtspPort(): Promise<number> {
    try {
      const profiles = await this.getMediaProfiles();
      const first = profiles[0];
      if (first) {
        const u = new URL((await this.getStreamUri(first.token)).uri);
        if (u.port) return Number(u.port);
      }
    } catch {
      /* default */
    }
    return 554;
  }
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Format a UTC instant as Dahua device-local `YYYY_MM_DD_HH_mm_ss`. */
export function formatDahuaTime(utc: Date, tzOffsetMs: number): string {
  const d = new Date(utc.getTime() + tzOffsetMs);
  return `${d.getUTCFullYear()}_${pad(d.getUTCMonth() + 1)}_${pad(d.getUTCDate())}_${pad(d.getUTCHours())}_${pad(d.getUTCMinutes())}_${pad(d.getUTCSeconds())}`;
}

export function buildDahuaPlaybackUri(host: string, port: number, channel: number, start: Date, end: Date, tzOffsetMs: number): string {
  const h = host.includes(':') ? `[${host}]` : host;
  return `rtsp://${h}:${port}/cam/playback?channel=${channel}&subtype=0&starttime=${formatDahuaTime(start, tzOffsetMs)}&endtime=${formatDahuaTime(end, tzOffsetMs)}`;
}
