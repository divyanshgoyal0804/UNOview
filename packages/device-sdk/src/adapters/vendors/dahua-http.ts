import type { AdapterContext, DeviceAdapter, EventStream, PlaybackRequest, PtzController } from '../adapter.js';
import { DahuaEvents } from './dahua-events.js';
import { DahuaPtz, dahuaChannelHasPtz, dahuaRemoteModels, isPtzModel } from './dahua-ptz.js';
import { DeviceHttpClient, parseKeyValueLines } from '../../http/digest-client.js';
import { normalizeDeviceMediaUri } from '../../security/network-policy.js';
import {
  DeviceError,
  type DeviceCapabilities,
  type DeviceConnectionTarget,
  type DeviceInformation,
  type MediaProfile,
  type PlaybackSource,
  type RecordingSearchQuery,
  type RecordingSearchResult,
  type RecordingSegment,
  type RecordingSummary,
  type ServiceName,
  type StreamUri,
  type VideoSource,
} from '../../types.js';
import { buildDahuaPlaybackUri } from './dahua-compatible.js';

/**
 * Dahua-platform HTTP API (CGI) client — used by CP Plus, Dahua and other OEM
 * NVRs/XVRs/DVRs. Based on the publicly documented Dahua HTTP API
 * (magicBox, devVideoInput, global, mediaFileFind). UNVERIFIED on hardware.
 *
 * All device times are device-local wall-clock; `localOffsetMs` maps them to UTC
 * (it also absorbs device clock error, which is what we want for search/playback).
 */
export class DahuaApi {
  private offset: number | null = null;

  constructor(private readonly http: DeviceHttpClient) {}

  private async kv(path: string): Promise<Map<string, string>> {
    const res = await this.http.get(path);
    if (res.status === 404 || res.status === 501) throw new DeviceError('NOT_SUPPORTED', `${path.split('?')[0]}: not supported by device`);
    if (res.status !== 200) throw new DeviceError('DEVICE_FAULT', `${path.split('?')[0]}: HTTP ${res.status}`);
    if (/^Error/i.test(res.body.trim())) throw new DeviceError('DEVICE_FAULT', `${path.split('?')[0]}: ${res.body.trim().slice(0, 120)}`);
    return parseKeyValueLines(res.body);
  }

  async deviceInfo(): Promise<DeviceInformation & { machineName?: string; deviceType?: string }> {
    const type = (await this.kv('/cgi-bin/magicBox.cgi?action=getDeviceType')).get('type') ?? '';
    const opt = async (path: string, key: string) => {
      try {
        return (await this.kv(path)).get(key) ?? '';
      } catch (err) {
        if (err instanceof DeviceError && err.code === 'AUTH_FAILED') throw err;
        return '';
      }
    };
    const [serial, version, vendor, machineName] = await Promise.all([
      opt('/cgi-bin/magicBox.cgi?action=getSerialNo', 'sn'),
      opt('/cgi-bin/magicBox.cgi?action=getSoftwareVersion', 'version'),
      opt('/cgi-bin/magicBox.cgi?action=getVendor', 'vendor'),
      opt('/cgi-bin/magicBox.cgi?action=getMachineName', 'name'),
    ]);
    return {
      manufacturer: vendor || 'Dahua platform',
      model: type,
      firmwareVersion: version,
      serialNumber: serial,
      hardwareId: type,
      ...(machineName && { machineName }),
      deviceType: type,
    };
  }

  async channelCount(): Promise<number> {
    try {
      const n = Number((await this.kv('/cgi-bin/devVideoInput.cgi?action=getCollect')).get('result'));
      if (Number.isInteger(n) && n > 0 && n <= 256) return n;
    } catch (err) {
      if (err instanceof DeviceError && err.code === 'AUTH_FAILED') throw err;
    }
    try {
      const n = Number((await this.kv('/cgi-bin/magicBox.cgi?action=getProductDefinition&name=MaxRemoteInputChannels')).get('table.MaxRemoteInputChannels'));
      if (Number.isInteger(n) && n > 0 && n <= 256) return n;
    } catch {
      /* fall through */
    }
    throw new DeviceError('NOT_SUPPORTED', 'device did not report its channel count; enter it manually');
  }

  /** Device-local wall clock minus real UTC, rounded to 15 minutes (time zone + clock error). */
  async localOffsetMs(): Promise<number> {
    if (this.offset !== null) return this.offset;
    const result = (await this.kv('/cgi-bin/global.cgi?action=getCurrentTime')).get('result') ?? '';
    const local = parseDahuaTime(result);
    if (local === null) throw new DeviceError('BAD_RESPONSE', 'unparseable device time');
    this.offset = Math.round((local - Date.now()) / 900_000) * 900_000;
    return this.offset;
  }

  /** Recorded files for one channel (1-based) between two UTC instants, merged into contiguous segments. */
  async findRecordings(channel: number, from: Date, to: Date, maxFiles = 2000): Promise<{ start: number; end: number }[]> {
    const offset = await this.localOffsetMs();
    const created = (await this.kv('/cgi-bin/mediaFileFind.cgi?action=factory.create')).get('result');
    if (!created) throw new DeviceError('BAD_RESPONSE', 'mediaFileFind: no finder object');
    const object = encodeURIComponent(created);
    const files: { start: number; end: number }[] = [];
    try {
      const q = [
        'action=findFile',
        `object=${object}`,
        `condition.Channel=${channel}`,
        `condition.StartTime=${encodeURIComponent(formatDahuaCgiTime(from.getTime() + offset))}`,
        `condition.EndTime=${encodeURIComponent(formatDahuaCgiTime(to.getTime() + offset))}`,
        'condition.Types[0]=dav',
      ].join('&');
      const started = await this.http.get(`/cgi-bin/mediaFileFind.cgi?${q}`);
      // "OK" when files exist; some firmwares answer an error body when nothing matches.
      if (started.status !== 200 || !/OK/i.test(started.body)) return [];
      while (files.length < maxFiles) {
        const page = await this.kv(`/cgi-bin/mediaFileFind.cgi?action=findNextFile&object=${object}&count=100`);
        const found = Number(page.get('found') ?? 0);
        for (let i = 0; i < found; i++) {
          const s = parseDahuaTime(page.get(`items[${i}].StartTime`) ?? '');
          const e = parseDahuaTime(page.get(`items[${i}].EndTime`) ?? '');
          if (s !== null && e !== null && e > s) files.push({ start: s - offset, end: e - offset });
        }
        if (found < 100) break;
      }
    } finally {
      await this.http.get(`/cgi-bin/mediaFileFind.cgi?action=close&object=${object}`).catch(() => undefined);
      await this.http.get(`/cgi-bin/mediaFileFind.cgi?action=destroy&object=${object}`).catch(() => undefined);
    }
    return mergeSpans(files, 2000);
  }
}

/** Merge spans whose gap is <= toleranceMs. */
export function mergeSpans(spans: { start: number; end: number }[], toleranceMs: number): { start: number; end: number }[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const out: { start: number; end: number }[] = [];
  for (const s of sorted) {
    const last = out.at(-1);
    if (last && s.start <= last.end + toleranceMs) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}

/** "2026-11-27 10:00:00" (device-local) → epoch ms treating the wall clock as UTC. */
export function parseDahuaTime(text: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(text.trim());
  if (!m) return null;
  return Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
}

export function formatDahuaCgiTime(wallClockMs: number): string {
  const d = new Date(wallClockMs);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

const VENDOR_REASON = 'not used: device integrated through its vendor HTTP API';
const ALL: ServiceName[] = ['device', 'media', 'media2', 'ptz', 'imaging', 'events', 'analytics', 'deviceIO', 'recording', 'search', 'replay', 'receiver'];

/** Shared shape for adapters that integrate NVR/DVR channels through vendor APIs instead of ONVIF. */
export abstract class VendorChannelAdapter implements DeviceAdapter {
  abstract readonly id: string;
  protected readonly host: string;
  protected readonly rtspPort: number;
  private channelsCache: number | null = null;

  constructor(
    protected readonly target: DeviceConnectionTarget,
    protected readonly ctx: AdapterContext,
  ) {
    const decision = ctx.policy.checkUrl(target.deviceServiceUrl, 'soap');
    if (!decision.ok) throw new DeviceError('POLICY_VIOLATION', `device URL rejected: ${decision.reason}`);
    this.host = decision.host;
    this.rtspPort = target.options?.rtspPort ?? 554;
  }

  protected abstract apiName: 'dahua-cgi' | 'hikvision-isapi';
  protected abstract reportedChannels(): Promise<number>;
  protected abstract liveUri(channel: number, stream: 'main' | 'sub'): string;
  protected abstract recordedSpans(channel: number, from: Date, to: Date): Promise<{ start: number; end: number }[]>;
  protected abstract playbackUri(channel: number, start: Date, end: Date): Promise<string>;
  abstract getDeviceInformation(): Promise<DeviceInformation>;

  protected async channels(): Promise<number> {
    if (this.channelsCache !== null) return this.channelsCache;
    let n: number;
    try {
      n = await this.reportedChannels();
    } catch (err) {
      if (err instanceof DeviceError && err.code === 'AUTH_FAILED') throw err;
      if (!this.target.options?.channels) throw err;
      n = this.target.options.channels;
    }
    // A manual override wins (e.g. only the first N inputs are wired).
    this.channelsCache = this.target.options?.channels ?? n;
    return this.channelsCache;
  }

  async getCapabilities(): Promise<DeviceCapabilities> {
    const n = await this.channels();
    return {
      services: ALL.map((name) => ({ name, supported: false, reason: VENDOR_REASON })),
      media1: false,
      media2: false,
      ptz: false,
      recordingControl: false,
      recordingSearch: true,
      replay: true,
      videoSourceCount: n,
      clockOffsetMs: null,
      inferredProfiles: [],
      vendorApi: { name: this.apiName, liveStreams: true, recordingSearch: true, playback: true },
    };
  }

  async getVideoSources(): Promise<VideoSource[]> {
    const n = await this.channels();
    return Array.from({ length: n }, (_, i) => ({ token: `ch${i + 1}` }));
  }

  async getMediaProfiles(): Promise<MediaProfile[]> {
    const sources = await this.getVideoSources();
    return sources.flatMap((s) => [
      { token: `${s.token}_main`, name: `${s.token.toUpperCase()} main`, mediaService: 'vendor' as const, videoSourceToken: s.token, hasPtz: false, role: 'main' as const, video: { encoding: '' } },
      { token: `${s.token}_sub`, name: `${s.token.toUpperCase()} sub`, mediaService: 'vendor' as const, videoSourceToken: s.token, hasPtz: false, role: 'sub' as const, video: { encoding: '' } },
    ]);
  }

  protected parseToken(token: string): { channel: number; stream: 'main' | 'sub' } {
    const m = /^ch(\d+)_(main|sub)$/.exec(token);
    if (!m) throw new DeviceError('BAD_RESPONSE', `unknown profile token ${token}`);
    return { channel: Number(m[1]), stream: m[2] as 'main' | 'sub' };
  }

  async getStreamUri(profileToken: string): Promise<StreamUri> {
    const { channel, stream } = this.parseToken(profileToken);
    if (channel > (await this.channels())) throw new DeviceError('BAD_RESPONSE', `channel ${channel} does not exist`);
    try {
      return { profileToken, uri: normalizeDeviceMediaUri(this.liveUri(channel, stream), this.host, this.ctx.policy).uri, transport: 'RTSP' };
    } catch (err) {
      throw new DeviceError('POLICY_VIOLATION', (err as Error).message);
    }
  }

  async getRecordingSummary(): Promise<RecordingSummary> {
    return { numberRecordings: await this.channels() };
  }

  async searchRecordings(query: RecordingSearchQuery): Promise<RecordingSearchResult> {
    if (!(query.to > query.from)) throw new DeviceError('BAD_RESPONSE', 'invalid search range');
    const n = await this.channels();
    const list = query.channel ? [query.channel] : Array.from({ length: n }, (_, i) => i + 1);
    const recordings: RecordingSearchResult['recordings'] = [];
    const segments: RecordingSegment[] = [];
    for (const ch of list) {
      const spans = await this.recordedSpans(ch, query.from, query.to);
      const token = `ch${ch}`;
      if (!spans.length) continue;
      const clipped = spans
        .map((s) => ({ start: Math.max(s.start, query.from.getTime()), end: Math.min(s.end, query.to.getTime()) }))
        .filter((s) => s.end > s.start);
      recordings.push({
        token,
        sourceName: `CH${ch}`,
        sourceVideoToken: token,
        earliest: new Date(spans[0]!.start).toISOString(),
        latest: new Date(spans.at(-1)!.end).toISOString(),
        tracks: [{ token: 'video', type: 'Video' }],
      });
      for (const s of clipped) segments.push({ recordingToken: token, start: new Date(s.start).toISOString(), end: new Date(s.end).toISOString(), precision: 'exact' });
    }
    segments.sort((a, b) => a.start.localeCompare(b.start));
    return { recordings, segments, notes: [] };
  }

  async getPlaybackSource(request: PlaybackRequest): Promise<PlaybackSource> {
    const fromToken = request.recordingToken ? /^ch(\d+)$/.exec(request.recordingToken)?.[1] : undefined;
    const channel = request.channel ?? (fromToken ? Number(fromToken) : undefined);
    if (!channel) throw new DeviceError('BAD_RESPONSE', 'playback requires a channel');
    // Recorders stop at the end time; ask for a long window so playback continues through the day.
    const end = request.end ?? new Date(request.start.getTime() + 12 * 3600_000);
    const raw = await this.playbackUri(channel, request.start, end);
    let uri: string;
    try {
      uri = normalizeDeviceMediaUri(raw, this.host, this.ctx.policy).uri;
    } catch (err) {
      throw new DeviceError('POLICY_VIOLATION', (err as Error).message);
    }
    return { kind: 'vendor-rtsp', uri, start: request.start, end, supportsScale: false, supportsReverse: false, recordingToken: `ch${channel}` };
  }

  async close(): Promise<void> {
    /* stateless HTTP */
  }
}

/** CP Plus / Dahua NVR, XVR, DVR (or camera) integrated WITHOUT ONVIF. */
export class DahuaHttpAdapter extends VendorChannelAdapter {
  readonly id = 'dahua-http';
  protected apiName = 'dahua-cgi' as const;
  private readonly api: DahuaApi;
  private readonly http: DeviceHttpClient;
  readonly ptz: PtzController;
  readonly events: EventStream;
  private ptzProfiles: Promise<MediaProfile[]> | null = null;

  constructor(target: DeviceConnectionTarget, ctx: AdapterContext) {
    super(target, ctx);
    this.http = new DeviceHttpClient(target.deviceServiceUrl, target.credentials.username, target.credentials.password, ctx.policy, target.timeoutMs ?? 8000);
    this.api = new DahuaApi(this.http);
    this.ptz = new DahuaPtz(this.http);
    this.events = new DahuaEvents(this.http);
  }

  /**
   * Profiles with best-effort PTZ detection per channel. On an NVR the camera model behind the
   * channel decides (the NVR's own `getCurrentProtocolCaps` says PTZ for every channel — seen on a
   * CP Plus CP-UNR-108F1 with eight fixed domes); otherwise `getCurrentProtocolCaps`.
   */
  override async getMediaProfiles(): Promise<MediaProfile[]> {
    this.ptzProfiles ??= (async () => {
      const profiles = await super.getMediaProfiles();
      const channels = [...new Set(profiles.map((p) => this.parseToken(p.token).channel))];
      const models = await dahuaRemoteModels(this.http);
      const withPtz = new Set<number>();
      for (let i = 0; i < channels.length; i += 4) {
        await Promise.all(
          channels.slice(i, i + 4).map(async (ch) => {
            const model = models.get(ch);
            if (model !== undefined ? isPtzModel(model) : await dahuaChannelHasPtz(this.http, ch)) withPtz.add(ch);
          }),
        );
      }
      return profiles.map((p) => ({ ...p, hasPtz: withPtz.has(this.parseToken(p.token).channel) }));
    })().catch((err) => {
      this.ptzProfiles = null;
      throw err;
    });
    return this.ptzProfiles;
  }

  getDeviceInformation(): Promise<DeviceInformation> {
    return this.api.deviceInfo();
  }
  protected reportedChannels(): Promise<number> {
    return this.api.channelCount();
  }
  protected liveUri(channel: number, stream: 'main' | 'sub'): string {
    return `rtsp://${this.host}:${this.rtspPort}/cam/realmonitor?channel=${channel}&subtype=${stream === 'main' ? 0 : 1}`;
  }
  protected recordedSpans(channel: number, from: Date, to: Date) {
    return this.api.findRecordings(channel, from, to);
  }
  protected async playbackUri(channel: number, start: Date, end: Date): Promise<string> {
    return buildDahuaPlaybackUri(this.host, this.rtspPort, channel, start, end, await this.api.localOffsetMs());
  }
}
