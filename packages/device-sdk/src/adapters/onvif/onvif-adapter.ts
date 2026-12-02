import { Onvif } from 'onvif';
import type { AdapterContext, DeviceAdapter, PlaybackRequest, PtzController } from '../adapter.js';
import { OnvifPtz } from './onvif-ptz.js';
import {
  DeviceError,
  type DeviceCapabilities,
  type DeviceConnectionTarget,
  type DeviceInformation,
  type MediaProfile,
  type PlaybackSource,
  type RecordingInfo,
  type RecordingSearchQuery,
  type RecordingSearchResult,
  type RecordingSegment,
  type RecordingSummary,
  type ServiceName,
  type ServiceSupport,
  type StreamUri,
  type VideoSource,
} from '../../types.js';
import { normalizeDeviceMediaUri } from '../../security/network-policy.js';
import { toDeviceError } from './errors.js';
import { asArray, assignRoles, num, str, toIso } from './normalize.js';

/** Map ONVIF namespace → normalized service name. */
const NAMESPACE_SERVICES: Record<string, ServiceName> = {
  'http://www.onvif.org/ver10/device/wsdl': 'device',
  'http://www.onvif.org/ver10/media/wsdl': 'media',
  'http://www.onvif.org/ver20/media/wsdl': 'media2',
  'http://www.onvif.org/ver20/ptz/wsdl': 'ptz',
  'http://www.onvif.org/ver20/imaging/wsdl': 'imaging',
  'http://www.onvif.org/ver10/events/wsdl': 'events',
  'http://www.onvif.org/ver20/analytics/wsdl': 'analytics',
  'http://www.onvif.org/ver10/deviceIO/wsdl': 'deviceIO',
  'http://www.onvif.org/ver10/recording/wsdl': 'recording',
  'http://www.onvif.org/ver10/search/wsdl': 'search',
  'http://www.onvif.org/ver10/replay/wsdl': 'replay',
  'http://www.onvif.org/ver10/receiver/wsdl': 'receiver',
};

const ALL_SERVICES: ServiceName[] = [
  'device',
  'media',
  'media2',
  'ptz',
  'imaging',
  'events',
  'analytics',
  'deviceIO',
  'recording',
  'search',
  'replay',
  'receiver',
];

/** Clock skew beyond which WS-Security is likely to fail even with compensation disabled. */
const CLOCK_SKEW_WARN_MS = 5 * 60_000;
const MAX_SEARCH_PAGES = 20;

/**
 * Generic ONVIF adapter (Profile S / T / G). Built on the `onvif` library, which
 * handles SOAP, WS-Security PasswordDigest with device clock compensation, and
 * HTTP Digest fallback. All SOAP traffic goes to the configured host:port only;
 * the library takes only the path from device-advertised XAddrs.
 */
export class OnvifAdapter implements DeviceAdapter {
  readonly id: string = 'onvif';
  protected readonly cam: Onvif;
  ptz: PtzController;
  protected readonly deviceHost: string;
  private initialized: Promise<void> | null = null;
  protected clockOffsetMs: number | null = null;
  /** Device local time minus UTC, when the device reports LocalDateTime. */
  protected tzOffsetMs: number | null = null;
  private serviceSupport = new Map<ServiceName, ServiceSupport>();
  private capabilitiesRaw: Record<string, any> | null = null;
  private videoSourcesCache: VideoSource[] | null = null;
  private profilesCache: MediaProfile[] | null = null;

  constructor(
    protected readonly target: DeviceConnectionTarget,
    protected readonly ctx: AdapterContext,
  ) {
    const decision = ctx.policy.checkUrl(target.deviceServiceUrl, 'soap');
    if (!decision.ok) throw new DeviceError('POLICY_VIOLATION', `device URL rejected: ${decision.reason}`);
    this.deviceHost = decision.host;
    this.cam = new Onvif({
      url: decision.url.toString(),
      username: target.credentials.username,
      password: target.credentials.password,
      timeout: target.timeoutMs ?? 8000,
      maxResponseBytes: 4 * 1024 * 1024,
      preserveAddress: true,
      autoConnect: false,
    });
    // The library emits 'error'/'warn' events; never let them crash the process.
    this.ptz = new OnvifPtz({
      cam: this.cam,
      ensureReady: () => this.init(),
      hasPtzService: () => this.has('ptz'),
      profiles: () => this.getMediaProfiles(),
    });
    this.cam.on('error', () => undefined);
    this.cam.on('warn', (w: unknown) => this.ctx.log?.('debug', 'onvif warning', { warning: String(w) }));
  }

  /** Time sync + service discovery. Runs once; retried on next call if it failed. */
  protected init(): Promise<void> {
    if (!this.initialized) {
      this.initialized = this.doInit().catch((err) => {
        this.initialized = null;
        throw toDeviceError(err, 'initialize device session');
      });
    }
    return this.initialized;
  }

  private async doInit(): Promise<void> {
    // 1. GetSystemDateAndTime (unauthenticated by spec). Gives the clock offset the
    //    library uses for WS-Security `Created`, so skewed device clocks still authenticate.
    try {
      const dt = await this.cam.getSystemDateAndTime();
      this.clockOffsetMs = dt.dateTime.getTime() - Date.now();
      const local = (dt as any).localDateTime;
      if (local?.date && local?.time) {
        const localAsUtc = Date.UTC(local.date.year, local.date.month - 1, local.date.day, local.time.hour, local.time.minute, local.time.second);
        // Round to 15 minutes: time zones are quarter-hour aligned.
        this.tzOffsetMs = Math.round((localAsUtc - dt.dateTime.getTime()) / 900_000) * 900_000;
      }
      if (Math.abs(this.clockOffsetMs) > CLOCK_SKEW_WARN_MS) {
        this.ctx.log?.('warn', 'device clock skew detected; compensating', { clockOffsetMs: this.clockOffsetMs });
      }
    } catch (err) {
      // Some firmwares require auth even for GetSystemDateAndTime. Continue with local clock.
      this.ctx.log?.('warn', 'GetSystemDateAndTime failed; using local clock for WS-Security', {
        error: (err as Error).message,
      });
    }

    // 2. GetServices (ONVIF >= 2.0), else GetCapabilities. Both populate cam.uri.
    let servicesOk = false;
    try {
      const services = await this.cam.device.getServices({ includeCapability: false });
      for (const s of services) {
        const name = s.namespace ? NAMESPACE_SERVICES[String(s.namespace)] : undefined;
        if (!name) continue;
        const version = s.version ? `${s.version.major}.${String(s.version.minor).padStart(2, '0')}` : undefined;
        this.serviceSupport.set(name, { name, supported: true, path: pathOf(String(s.XAddr)), ...(version && { version }) });
      }
      servicesOk = true;
    } catch (err) {
      const de = toDeviceError(err, 'GetServices');
      if (de.code === 'AUTH_FAILED' || de.code === 'TIMEOUT' || de.code === 'UNREACHABLE') throw de;
    }
    try {
      this.capabilitiesRaw = (await this.cam.device.getCapabilities()) as Record<string, any>;
      const caps = this.capabilitiesRaw;
      const fromCaps: [ServiceName, any][] = [
        ['device', caps['device']],
        ['media', caps['media']],
        ['ptz', caps['PTZ']],
        ['imaging', caps['imaging']],
        ['events', caps['events']],
        ['analytics', caps['analytics']],
        ['recording', caps['extension']?.['recording']],
        ['search', caps['extension']?.['search']],
        ['replay', caps['extension']?.['replay']],
        ['deviceIO', caps['extension']?.['deviceIO']],
        ['receiver', caps['extension']?.['receiver']],
      ];
      for (const [name, c] of fromCaps) {
        if (c?.XAddr && !this.serviceSupport.has(name)) {
          this.serviceSupport.set(name, { name, supported: true, path: pathOf(String(c.XAddr)) });
          // GetCapabilities populates only the classic services in cam.uri; add Profile G ones.
          const key = name as keyof Onvif["uri"];
          if (!this.cam.uri[key]) (this.cam.uri as any)[key] = this.cam.parseUrl(String(c.XAddr));
        }
      }
    } catch (err) {
      const de = toDeviceError(err, 'GetCapabilities');
      if (!servicesOk) throw de;
    }
    if (!this.serviceSupport.has('device')) {
      this.serviceSupport.set('device', { name: 'device', supported: true, path: new URL(this.target.deviceServiceUrl).pathname });
    }
  }

  protected has(service: ServiceName): boolean {
    return this.serviceSupport.get(service)?.supported === true;
  }

  protected require(service: ServiceName, feature: string): void {
    if (!this.has(service)) {
      throw new DeviceError('NOT_SUPPORTED', `${feature} requires the ONVIF ${service} service, which this device does not advertise`);
    }
  }

  async getDeviceInformation(): Promise<DeviceInformation> {
    await this.init();
    try {
      const info = await this.cam.device.getDeviceInformation();
      return {
        manufacturer: str(info.manufacturer),
        model: str(info.model),
        firmwareVersion: str(info.firmwareVersion),
        serialNumber: str(info.serialNumber),
        hardwareId: str(info.hardwareId),
      };
    } catch (err) {
      throw toDeviceError(err, 'GetDeviceInformation');
    }
  }

  async getCapabilities(): Promise<DeviceCapabilities> {
    await this.init();
    const services: ServiceSupport[] = ALL_SERVICES.map(
      (name) => this.serviceSupport.get(name) ?? { name, supported: false, reason: 'not advertised by GetServices/GetCapabilities' },
    );
    let replayCapabilities: DeviceCapabilities['replayCapabilities'];
    if (this.has('replay')) {
      try {
        const rc = (await this.cam.replay.getServiceCapabilities()) as Record<string, unknown>;
        replayCapabilities = {
          reversePlayback: rc['reversePlayback'] === true,
          rtpRtspTcp: rc['RTP_RTSP_TCP'] === true,
          ...(rc['sessionTimeoutRange'] !== undefined && { sessionTimeoutRange: String(rc['sessionTimeoutRange']) }),
        };
      } catch (err) {
        this.ctx.log?.('debug', 'replay GetServiceCapabilities failed', { error: (err as Error).message });
      }
    }
    let videoSourceCount = 0;
    try {
      videoSourceCount = (await this.getVideoSources()).length;
    } catch {
      /* reported elsewhere */
    }
    const inferredProfiles: string[] = [];
    if (this.has('media')) inferredProfiles.push('S');
    if (this.has('media2')) inferredProfiles.push('T');
    if (this.has('recording') && this.has('search') && this.has('replay')) inferredProfiles.push('G');
    return {
      services,
      media1: this.has('media'),
      media2: this.has('media2'),
      ptz: this.has('ptz'),
      recordingControl: this.has('recording'),
      recordingSearch: this.has('search'),
      replay: this.has('replay'),
      ...(replayCapabilities && { replayCapabilities }),
      videoSourceCount,
      clockOffsetMs: this.clockOffsetMs,
      inferredProfiles,
    };
  }

  async getVideoSources(): Promise<VideoSource[]> {
    await this.init();
    if (this.videoSourcesCache) return this.videoSourcesCache;
    if (!this.has('media') && !this.has('media2')) throw new DeviceError('NOT_SUPPORTED', 'device exposes no media service');
    try {
      const sources = this.has('media') ? await this.cam.media.getVideoSources() : await (this.cam.media2 as any).getVideoSources?.();
      this.videoSourcesCache = asArray(sources).map((s: any) => ({
        token: str(s.token),
        ...(num(s.resolution?.width) !== undefined && { width: num(s.resolution?.width)! }),
        ...(num(s.resolution?.height) !== undefined && { height: num(s.resolution?.height)! }),
        ...(num(s.framerate) !== undefined && { frameRate: num(s.framerate)! }),
      }));
      return this.videoSourcesCache;
    } catch (err) {
      throw toDeviceError(err, 'GetVideoSources');
    }
  }

  /**
   * Prefer Media2 (H.265 aware, Profile T); fall back to Media1. Devices whose
   * Media2 implementation is broken are common, so a Media2 failure is not fatal.
   */
  async getMediaProfiles(): Promise<MediaProfile[]> {
    await this.init();
    if (this.profilesCache) return this.profilesCache;
    let profiles: MediaProfile[] | null = null;
    let lastError: unknown = null;
    if (this.has('media2')) {
      try {
        const raw = await this.cam.media2.getProfiles({ type: ['All'] } as any);
        profiles = asArray(raw).map((p: any) => this.normalizeMedia2Profile(p));
      } catch (err) {
        lastError = err;
        this.ctx.log?.('warn', 'Media2 GetProfiles failed; falling back to Media1', { error: (err as Error).message });
      }
    }
    if ((!profiles || profiles.length === 0) && this.has('media')) {
      try {
        const raw = await this.cam.media.getProfiles();
        profiles = asArray(raw).map((p: any) => this.normalizeMedia1Profile(p));
      } catch (err) {
        lastError = err;
      }
    }
    if (!profiles) {
      if (lastError) throw toDeviceError(lastError, 'GetProfiles');
      throw new DeviceError('NOT_SUPPORTED', 'device exposes no media service');
    }
    this.profilesCache = assignRoles(profiles);
    return this.profilesCache;
  }

  protected normalizeMedia1Profile(p: any): MediaProfile {
    const vec = p.videoEncoderConfiguration;
    const aec = p.audioEncoderConfiguration;
    return {
      token: str(p.token),
      name: str(p.name) || str(p.token),
      mediaService: 'media1',
      ...(p.videoSourceConfiguration?.sourceToken && { videoSourceToken: str(p.videoSourceConfiguration.sourceToken) }),
      ...(vec && {
        video: clean({
          encoding: str(vec.encoding),
          width: num(vec.resolution?.width),
          height: num(vec.resolution?.height),
          frameRate: num(vec.rateControl?.frameRateLimit),
          bitrateKbps: num(vec.rateControl?.bitrateLimit),
          govLength: num(vec.H264?.govLength ?? vec.MPEG4?.govLength),
          profile: vec.H264?.H264Profile ? str(vec.H264.H264Profile) : undefined,
        }) as MediaProfile['video'],
      }),
      ...(aec && { audio: clean({ encoding: str(aec.encoding), sampleRate: num(aec.sampleRate), bitrate: num(aec.bitrate) }) as MediaProfile['audio'] }),
      hasPtz: Boolean(p.PTZConfiguration),
    };
  }

  protected normalizeMedia2Profile(p: any): MediaProfile {
    const c = p.configurations ?? {};
    const vec = c.videoEncoder;
    const aec = c.audioEncoder;
    return {
      token: str(p.token),
      name: str(p.name) || str(p.token),
      mediaService: 'media2',
      ...(c.videoSource?.sourceToken && { videoSourceToken: str(c.videoSource.sourceToken) }),
      ...(vec && {
        video: clean({
          encoding: str(vec.encoding),
          width: num(vec.resolution?.width),
          height: num(vec.resolution?.height),
          frameRate: num(vec.rateControl?.frameRateLimit),
          bitrateKbps: num(vec.rateControl?.bitrateLimit),
          govLength: num(vec.govLength),
          profile: vec.profile ? str(vec.profile) : undefined,
        }) as MediaProfile['video'],
      }),
      ...(aec && { audio: clean({ encoding: str(aec.encoding), sampleRate: num(aec.sampleRate), bitrate: num(aec.bitrate) }) as MediaProfile['audio'] }),
      hasPtz: Boolean(c.PTZ),
    };
  }

  async getStreamUri(profileToken: string): Promise<StreamUri> {
    const profiles = await this.getMediaProfiles();
    const profile = profiles.find((p) => p.token === profileToken);
    if (!profile) throw new DeviceError('BAD_RESPONSE', `unknown profile token ${profileToken}`);
    let raw: string;
    let transport: StreamUri['transport'];
    try {
      if (profile.mediaService === 'media2') {
        raw = String(await this.cam.media2.getStreamUri({ profileToken, protocol: 'RtspUnicast' } as any));
        transport = 'RtspUnicast';
      } else {
        const res = await this.cam.media.getStreamUri({ profileToken, protocol: 'RTSP', stream: 'RTP-Unicast' } as any);
        raw = String((res as any).uri ?? res);
        transport = 'RTSP';
      }
    } catch (err) {
      throw toDeviceError(err, 'GetStreamUri');
    }
    try {
      const { uri, rewritten } = normalizeDeviceMediaUri(raw, this.deviceHost, this.ctx.policy);
      return { profileToken, uri, transport, ...(rewritten && { rewritten }) };
    } catch (err) {
      throw new DeviceError('POLICY_VIOLATION', (err as Error).message);
    }
  }

  async getRecordingSummary(): Promise<RecordingSummary> {
    await this.init();
    this.require('search', 'Recording summary');
    try {
      const s = (await this.cam.search.getRecordingSummary()) as any;
      const from = toIso(s.dataFrom);
      const until = toIso(s.dataUntil);
      return {
        numberRecordings: num(s.numberRecordings) ?? 0,
        // Devices with no data report the epoch.
        ...(from && !from.startsWith('1970') && { dataFrom: from }),
        ...(until && !until.startsWith('1970') && { dataUntil: until }),
      };
    } catch (err) {
      throw toDeviceError(err, 'GetRecordingSummary');
    }
  }

  async searchRecordings(query: RecordingSearchQuery): Promise<RecordingSearchResult> {
    await this.init();
    this.require('search', 'Recording search');
    if (!(query.from instanceof Date) || !(query.to instanceof Date) || query.to <= query.from) {
      throw new DeviceError('BAD_RESPONSE', 'invalid search range');
    }
    const notes: string[] = [];
    const scope = query.recordingTokens?.length ? { includedRecordings: query.recordingTokens } : {};

    // FindRecordings has no time filter: it returns recording containers; time
    // filtering is done on EarliestRecording/LatestRecording and via FindEvents.
    const recordings: RecordingInfo[] = [];
    let searchToken: string | undefined;
    try {
      searchToken = String(
        await this.cam.search.findRecordings({ scope, maxMatches: query.maxResults ?? 256, keepAliveTime: 'PT20S' } as any),
      );
      for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
        const res = (await this.cam.search.getRecordingSearchResults({
          searchToken,
          minResults: 1,
          maxResults: 100,
          waitTime: 'PT5S',
        } as any)) as any;
        for (const r of asArray(res?.recordingInformation)) recordings.push(this.normalizeRecording(r));
        if (String(res?.searchState ?? 'Completed') === 'Completed') break;
        if (page === MAX_SEARCH_PAGES - 1) notes.push('recording search truncated after maximum pages');
      }
    } catch (err) {
      throw toDeviceError(err, 'FindRecordings');
    } finally {
      if (searchToken) await this.endSearch(searchToken);
    }

    const fromMs = query.from.getTime();
    const toMs = query.to.getTime();
    const overlapping = recordings.filter((r) => {
      const e = r.earliest ? Date.parse(r.earliest) : -Infinity;
      const l = r.latest ? Date.parse(r.latest) : Infinity;
      return e <= toMs && l >= fromMs;
    });

    let segments: RecordingSegment[] = [];
    if (overlapping.length) {
      try {
        segments = await this.findDataPresenceSegments(query, overlapping);
      } catch (err) {
        const de = toDeviceError(err, 'FindEvents');
        if (de.code === 'AUTH_FAILED' || de.code === 'UNREACHABLE') throw de;
        notes.push(`FindEvents unavailable (${de.code}); segments are approximated from recording time span`);
      }
      // Fall back per recording when the device returned no events for it.
      for (const r of overlapping) {
        if (segments.some((s) => s.recordingToken === r.token)) continue;
        const start = Math.max(fromMs, r.earliest ? Date.parse(r.earliest) : fromMs);
        const end = Math.min(toMs, r.latest ? Date.parse(r.latest) : toMs);
        if (end > start) {
          segments.push({ recordingToken: r.token, start: new Date(start).toISOString(), end: new Date(end).toISOString(), precision: 'coarse' });
        }
      }
    }
    segments.sort((a, b) => a.start.localeCompare(b.start));
    return { recordings: overlapping, segments, notes };
  }

  private async endSearch(searchToken: string): Promise<void> {
    try {
      await this.cam.search.endSearch({ searchToken } as any);
    } catch {
      /* Completed searches are often already released by the device */
    }
  }

  /** Build data-present spans from tns1:RecordingHistory/Track/DataPresence events. */
  private async findDataPresenceSegments(query: RecordingSearchQuery, recordings: RecordingInfo[]): Promise<RecordingSegment[]> {
    const tokens = recordings.map((r) => r.token);
    const searchToken = String(
      await this.cam.search.findEvents({
        startPoint: query.from,
        endPoint: query.to,
        scope: { includedRecordings: tokens },
        searchFilter: {},
        includeStartState: true,
        maxMatches: 2000,
        keepAliveTime: 'PT20S',
      } as any),
    );
    const events: { token: string; time: number; present: boolean }[] = [];
    try {
      for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
        const res = (await this.cam.search.getEventSearchResults({ searchToken, minResults: 1, maxResults: 500, waitTime: 'PT5S' } as any)) as any;
        for (const r of asArray(res?.result)) {
          const topic = String(r?.event?.topic?._ ?? r?.event?.topic ?? '');
          if (!/DataPresence/i.test(topic)) continue;
          const items = asArray(r?.event?.message?.message?.data?.simpleItem);
          const present = items.find((i: any) => i?.name === 'IsDataPresent');
          const time = Date.parse(toIso(r.time) ?? '');
          if (!present || !Number.isFinite(time)) continue;
          events.push({ token: str(r.recordingToken), time, present: present.value === true || present.value === 'true' });
        }
        if (String(res?.searchState ?? 'Completed') === 'Completed') break;
      }
    } finally {
      await this.endSearch(searchToken);
    }

    const fromMs = query.from.getTime();
    const toMs = query.to.getTime();
    const segments: RecordingSegment[] = [];
    for (const token of tokens) {
      const list = events.filter((e) => e.token === token).sort((a, b) => a.time - b.time);
      if (!list.length) continue;
      let openAt: number | null = null;
      // If the first transition is "data stops", data was present at the range start.
      if (list[0] && !list[0].present) openAt = fromMs;
      for (const e of list) {
        if (e.present && openAt === null) openAt = Math.max(fromMs, e.time);
        else if (!e.present && openAt !== null) {
          if (e.time > openAt) segments.push(seg(token, openAt, Math.min(toMs, e.time)));
          openAt = null;
        }
      }
      if (openAt !== null) {
        const rec = recordings.find((r) => r.token === token);
        const latest = rec?.latest ? Date.parse(rec.latest) : toMs;
        const end = Math.min(toMs, latest);
        if (end > openAt) segments.push(seg(token, openAt, end));
      }
    }
    return segments;
  }

  protected normalizeRecording(r: any): RecordingInfo {
    const sourceId = str(r?.source?.sourceId);
    const videoToken = /#(.+)$/.exec(sourceId)?.[1];
    return {
      token: str(r.recordingToken),
      ...(sourceId && { sourceId }),
      ...(r?.source?.name && { sourceName: str(r.source.name) }),
      ...(r?.source?.description && { sourceDescription: str(r.source.description) }),
      ...(videoToken && { sourceVideoToken: videoToken }),
      ...(toIso(r.earliestRecording) && { earliest: toIso(r.earliestRecording)! }),
      ...(toIso(r.latestRecording) && { latest: toIso(r.latestRecording)! }),
      ...(r.recordingStatus && { status: str(r.recordingStatus) }),
      ...(r.content && { content: str(r.content) }),
      tracks: asArray(r.track).map((t: any) => ({
        token: str(t.trackToken),
        type: str(t.trackType),
        ...(t.description && { description: str(t.description) }),
        ...(toIso(t.dataFrom) && { dataFrom: toIso(t.dataFrom)! }),
        ...(toIso(t.dataTo) && { dataTo: toIso(t.dataTo)! }),
      })),
    };
  }

  async getPlaybackSource(request: PlaybackRequest): Promise<PlaybackSource> {
    await this.init();
    this.require('replay', 'Recorded playback');
    if (!request.recordingToken) throw new DeviceError('BAD_RESPONSE', 'ONVIF replay requires a recording token');
    let raw: string;
    try {
      raw = String(
        await this.cam.replay.getReplayUri({ recordingToken: request.recordingToken, protocol: 'RTSP', stream: 'RTP-Unicast' } as any),
      );
    } catch (err) {
      throw toDeviceError(err, 'GetReplayUri');
    }
    let uri: string;
    try {
      uri = normalizeDeviceMediaUri(raw, this.deviceHost, this.ctx.policy).uri;
    } catch (err) {
      throw new DeviceError('POLICY_VIOLATION', (err as Error).message);
    }
    let reverse = false;
    try {
      reverse = (await this.getCapabilities()).replayCapabilities?.reversePlayback ?? false;
    } catch {
      /* optional */
    }
    return {
      kind: 'onvif-replay',
      uri,
      recordingToken: request.recordingToken,
      start: request.start,
      ...(request.end && { end: request.end }),
      supportsScale: true,
      supportsReverse: reverse,
    };
  }

  async close(): Promise<void> {
    try {
      await this.cam.close();
    } catch {
      /* ignore */
    }
  }
}

function pathOf(xaddr: string): string {
  try {
    return new URL(xaddr).pathname;
  } catch {
    return xaddr;
  }
}

function seg(token: string, start: number, end: number): RecordingSegment {
  return { recordingToken: token, start: new Date(start).toISOString(), end: new Date(end).toISOString(), precision: 'exact' };
}

function clean<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== '')) as Partial<T>;
}
