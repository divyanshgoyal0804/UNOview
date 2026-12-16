/**
 * ONVIF device EMULATOR — for automated tests and local pipeline development only.
 *
 * It speaks real SOAP over HTTP and enforces real WS-Security UsernameToken
 * PasswordDigest semantics (nonce + created + password, clock window, nonce replay)
 * so the client stack is exercised end-to-end. It is NOT a hardware substitute:
 * passing tests against it does not demonstrate compatibility with any vendor device.
 *
 * Responses are modelled on ONVIF Core / Media / Media2 / Search / Replay WSDL
 * shapes. Vendor quirks must be added as separate scenarios when real captures
 * become available.
 */
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { XMLParser } from 'fast-xml-parser';

export interface EmulatedRecording {
  token: string;
  channel: number; // 1-based
  from: Date;
  to: Date;
  /** Contiguous data-present spans (for FindEvents). Defaults to [from, to]. */
  segments?: { start: Date; end: Date }[];
}

export interface EmulatorConfig {
  username: string;
  password: string;
  manufacturer: string;
  model: string;
  firmwareVersion: string;
  serialNumber: string;
  hardwareId: string;
  /** 'nvr' exposes N channels and Profile G services. */
  kind: 'camera' | 'nvr';
  channels: number;
  media2: boolean;
  ptz: boolean;
  /** Presets the emulated PTZ unit starts with. */
  ptzPresets: { token: string; name: string }[];
  /** Dahua NVR: model of the IP camera behind each channel (index = channel - 1), served as `RemoteDevice` config. Omitted = no RemoteDevice config. */
  remoteModels?: string[];
  /** Expose recording/search/replay services. */
  profileG: boolean;
  /** Device clock minus real clock. */
  clockOffsetMs: number;
  /** Accept WS-Security Created timestamps within this window of the device clock. */
  maxClockSkewMs: number;
  /** Base for returned stream URIs, e.g. rtsp://192.168.1.50:554 */
  rtspBase: string;
  /** Advertise stream URIs on a different host than the device (NAT quirk). */
  rtspHostOverride?: string;
  recordings: EmulatedRecording[];
  /** Respond to GetServices with a SOAP fault (forces GetCapabilities fallback). */
  failGetServices: boolean;
  /** Serve ONVIF SOAP at /onvif/*. false = vendor-API-only device (e.g. a DVR without ONVIF). */
  onvif: boolean;
  /** Also emulate a vendor HTTP API (HTTP Digest protected): Dahua CGI or Hikvision ISAPI. */
  vendorApi: 'none' | 'dahua' | 'hikvision';
  /** Device time zone offset for vendor APIs (device wall clock = UTC + clockOffset + tz). */
  tzOffsetMs: number;
  /** Dahua `eventManager.cgi?action=attach` heartbeat interval. */
  eventHeartbeatMs: number;
}

export interface RunningEmulator {
  url: string; // device service URL
  port: number;
  config: EmulatorConfig;
  requests: { action: string; authenticated: boolean; path: string }[];
  /** PTZ commands received (ONVIF SOAP requests and Dahua ptz.cgi queries), in order. */
  ptzCalls: { via: 'onvif' | 'dahua'; op: string; params: Record<string, string> }[];
  /** Dahua event stream: push one event record to every attached `eventManager.cgi` client. */
  emitDahuaEvent(e: { code: string; action: 'Start' | 'Stop' | 'Pulse'; index: number; data?: unknown }): void;
  /** Number of currently attached Dahua event clients. */
  dahuaEventClients(): number;
  /** Close all attached Dahua event streams (simulates a dropped connection). */
  dropDahuaEventStreams(): void;
  /** Stop answering heartbeats/events on attached streams (simulates a hung device). */
  freezeDahuaEventStreams(): void;
  close(): Promise<void>;
}

/** Smallest valid-looking JPEG (SOI ... EOI) served by the emulated snapshot.cgi. */
export const EMULATOR_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);

const NS = `xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tt="http://www.onvif.org/ver10/schema" xmlns:tds="http://www.onvif.org/ver10/device/wsdl" xmlns:trt="http://www.onvif.org/ver10/media/wsdl" xmlns:tr2="http://www.onvif.org/ver20/media/wsdl" xmlns:tse="http://www.onvif.org/ver10/search/wsdl" xmlns:trp="http://www.onvif.org/ver10/replay/wsdl" xmlns:trc="http://www.onvif.org/ver10/recording/wsdl" xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl" xmlns:ter="http://www.onvif.org/ver10/error" xmlns:wsnt="http://docs.oasis-open.org/wsn/b-2" xmlns:tns1="http://www.onvif.org/ver10/topics"`;

const envelope = (body: string) => `<?xml version="1.0" encoding="UTF-8"?><s:Envelope ${NS}><s:Body>${body}</s:Body></s:Envelope>`;

const fault = (code: 'Sender' | 'Receiver', subcode: string, reason: string) =>
  envelope(
    `<s:Fault><s:Code><s:Value>s:${code}</s:Value><s:Subcode><s:Value>${subcode}</s:Value></s:Subcode></s:Code><s:Reason><s:Text xml:lang="en">${reason}</s:Text></s:Reason></s:Fault>`,
  );

const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, 'Z');

const parser = new XMLParser({ removeNSPrefix: true, ignoreAttributes: false, attributeNamePrefix: '@_', parseTagValue: false });

export const DEFAULT_EMULATOR_CONFIG: EmulatorConfig = {
  username: 'admin',
  password: 'Admin@123',
  manufacturer: 'UNOview Emulator',
  model: 'EMU-CAM-1',
  firmwareVersion: '0.0.0-emulator',
  serialNumber: 'EMU0000001',
  hardwareId: 'EMU-HW',
  kind: 'camera',
  channels: 1,
  media2: true,
  ptz: false,
  ptzPresets: [],
  profileG: false,
  clockOffsetMs: 0,
  maxClockSkewMs: 5 * 60_000,
  rtspBase: 'rtsp://127.0.0.1:8554',
  recordings: [],
  failGetServices: false,
  onvif: true,
  vendorApi: 'none',
  tzOffsetMs: 0,
  eventHeartbeatMs: 5000,
};

export async function startOnvifEmulator(
  overrides: Partial<EmulatorConfig> = {},
  listen: { host?: string; port?: number } = {},
): Promise<RunningEmulator> {
  const config: EmulatorConfig = { ...DEFAULT_EMULATOR_CONFIG, ...overrides };
  const requests: RunningEmulator['requests'] = [];
  const ptzCalls: RunningEmulator['ptzCalls'] = [];
  const presets = new Map<string, string>(config.ptzPresets.map((p) => [p.token, p.name]));
  let presetSeq = 100;
  const seenNonces = new Set<string>();
  const searches = new Map<string, { kind: 'recordings' | 'events'; payload: Record<string, unknown> }>();
  let searchSeq = 0;
  let base = '';

  const deviceNow = () => new Date(Date.now() + config.clockOffsetMs);

  function authenticate(header: Record<string, unknown> | undefined): 'ok' | 'missing' | 'bad' | 'skew' {
    const security = header?.['Security'] as Record<string, unknown> | undefined;
    const token = security?.['UsernameToken'] as Record<string, unknown> | undefined;
    if (!token) return 'missing';
    const username = String(token['Username'] ?? '');
    const pw = token['Password'] as Record<string, unknown> | string | undefined;
    const pwText = typeof pw === 'object' ? String(pw?.['#text'] ?? '') : String(pw ?? '');
    const pwType = typeof pw === 'object' ? String(pw?.['@_Type'] ?? '') : '';
    const nonceNode = token['Nonce'] as Record<string, unknown> | string | undefined;
    const nonce = typeof nonceNode === 'object' ? String(nonceNode?.['#text'] ?? '') : String(nonceNode ?? '');
    const created = String(token['Created'] ?? '');
    if (username !== config.username) return 'bad';
    if (!pwType.endsWith('#PasswordDigest')) {
      // Plain-text tokens are accepted by some devices; the emulator mimics strict ones.
      return 'bad';
    }
    const expected = createHash('sha1')
      .update(Buffer.concat([Buffer.from(nonce, 'base64'), Buffer.from(created, 'utf8'), Buffer.from(config.password, 'utf8')]))
      .digest('base64');
    if (expected !== pwText) return 'bad';
    const createdMs = Date.parse(created);
    if (!Number.isFinite(createdMs) || Math.abs(createdMs - deviceNow().getTime()) > config.maxClockSkewMs) return 'skew';
    if (seenNonces.has(nonce)) return 'bad';
    seenNonces.add(nonce);
    if (seenNonces.size > 10_000) seenNonces.clear();
    return 'ok';
  }

  const svc = (p: string) => `${base}/onvif/${p}`;

  function streamHost(): string {
    if (!config.rtspHostOverride) return config.rtspBase;
    const u = new URL(config.rtspBase);
    u.hostname = config.rtspHostOverride;
    return u.toString().replace(/\/$/, '');
  }

  function profileTokens(): { token: string; channel: number; stream: 'main' | 'sub' }[] {
    const list: { token: string; channel: number; stream: 'main' | 'sub' }[] = [];
    for (let ch = 1; ch <= config.channels; ch++) {
      list.push({ token: `MainStream_${ch}`, channel: ch, stream: 'main' });
      list.push({ token: `SubStream_${ch}`, channel: ch, stream: 'sub' });
    }
    return list;
  }

  function encoder(stream: 'main' | 'sub', ch: number, media2: boolean): string {
    const [w, h, br, enc] = stream === 'main' ? [1920, 1080, 4096, media2 ? 'H265' : 'H264'] : [640, 360, 512, 'H264'];
    const res = `<tt:Resolution><tt:Width>${w}</tt:Width><tt:Height>${h}</tt:Height></tt:Resolution>`;
    if (media2) {
      return `<tr2:VideoEncoder token="VEC_${stream}_${ch}" GovLength="50" Profile="Main"><tt:Name>VEC_${stream}_${ch}</tt:Name><tt:UseCount>1</tt:UseCount><tt:Encoding>${enc}</tt:Encoding>${res}<tt:RateControl ConstantBitRate="false"><tt:FrameRateLimit>25</tt:FrameRateLimit><tt:BitrateLimit>${br}</tt:BitrateLimit></tt:RateControl><tt:Quality>4</tt:Quality></tr2:VideoEncoder>`;
    }
    return `<tt:VideoEncoderConfiguration token="VEC_${stream}_${ch}"><tt:Name>VEC_${stream}_${ch}</tt:Name><tt:UseCount>1</tt:UseCount><tt:Encoding>H264</tt:Encoding>${res}<tt:Quality>4</tt:Quality><tt:RateControl><tt:FrameRateLimit>25</tt:FrameRateLimit><tt:EncodingInterval>1</tt:EncodingInterval><tt:BitrateLimit>${br}</tt:BitrateLimit></tt:RateControl><tt:H264><tt:GovLength>50</tt:GovLength><tt:H264Profile>Main</tt:H264Profile></tt:H264><tt:Multicast><tt:Address><tt:Type>IPv4</tt:Type><tt:IPv4Address>0.0.0.0</tt:IPv4Address></tt:Address><tt:Port>0</tt:Port><tt:TTL>0</tt:TTL><tt:AutoStart>false</tt:AutoStart></tt:Multicast><tt:SessionTimeout>PT60S</tt:SessionTimeout></tt:VideoEncoderConfiguration>`;
  }

  const vsc = (ch: number, tag: string) =>
    `<${tag} token="VSC_${ch}"><tt:Name>VSC_${ch}</tt:Name><tt:UseCount>2</tt:UseCount><tt:SourceToken>VideoSource_${ch}</tt:SourceToken><tt:Bounds x="0" y="0" width="1920" height="1080"/></${tag}>`;

  const ptzConf = (tag: string) =>
    config.ptz
      ? `<${tag} token="PTZ_1"><tt:Name>PTZ</tt:Name><tt:UseCount>1</tt:UseCount><tt:NodeToken>PTZNode_1</tt:NodeToken></${tag}>`
      : '';

  function handle(action: string, path: string, body: Record<string, unknown>): string {
    const req = (body[action] ?? {}) as Record<string, unknown>;
    switch (action) {
      case 'GetSystemDateAndTime': {
        const d = deviceNow();
        return envelope(
          `<tds:GetSystemDateAndTimeResponse><tds:SystemDateAndTime><tt:DateTimeType>NTP</tt:DateTimeType><tt:DaylightSavings>false</tt:DaylightSavings><tt:TimeZone><tt:TZ>IST-5:30</tt:TZ></tt:TimeZone><tt:UTCDateTime><tt:Time><tt:Hour>${d.getUTCHours()}</tt:Hour><tt:Minute>${d.getUTCMinutes()}</tt:Minute><tt:Second>${d.getUTCSeconds()}</tt:Second></tt:Time><tt:Date><tt:Year>${d.getUTCFullYear()}</tt:Year><tt:Month>${d.getUTCMonth() + 1}</tt:Month><tt:Day>${d.getUTCDate()}</tt:Day></tt:Date></tt:UTCDateTime></tds:SystemDateAndTime></tds:GetSystemDateAndTimeResponse>`,
        );
      }
      case 'GetDeviceInformation':
        return envelope(
          `<tds:GetDeviceInformationResponse><tds:Manufacturer>${config.manufacturer}</tds:Manufacturer><tds:Model>${config.model}</tds:Model><tds:FirmwareVersion>${config.firmwareVersion}</tds:FirmwareVersion><tds:SerialNumber>${config.serialNumber}</tds:SerialNumber><tds:HardwareId>${config.hardwareId}</tds:HardwareId></tds:GetDeviceInformationResponse>`,
        );
      case 'GetServices': {
        if (config.failGetServices) return fault('Receiver', 'ter:ActionNotSupported', 'GetServices not supported');
        const service = (ns: string, p: string, major: number, minor: number) =>
          `<tds:Service><tds:Namespace>${ns}</tds:Namespace><tds:XAddr>${svc(p)}</tds:XAddr><tds:Version><tt:Major>${major}</tt:Major><tt:Minor>${minor}</tt:Minor></tds:Version></tds:Service>`;
        const list = [
          service('http://www.onvif.org/ver10/device/wsdl', 'device_service', 2, 60),
          service('http://www.onvif.org/ver10/media/wsdl', 'media_service', 2, 60),
          config.media2 ? service('http://www.onvif.org/ver20/media/wsdl', 'media2_service', 2, 60) : '',
          service('http://www.onvif.org/ver10/events/wsdl', 'event_service', 2, 60),
          config.ptz ? service('http://www.onvif.org/ver20/ptz/wsdl', 'ptz_service', 2, 60) : '',
          config.profileG ? service('http://www.onvif.org/ver10/recording/wsdl', 'recording_service', 2, 50) : '',
          config.profileG ? service('http://www.onvif.org/ver10/search/wsdl', 'search_service', 2, 42) : '',
          config.profileG ? service('http://www.onvif.org/ver10/replay/wsdl', 'replay_service', 2, 21) : '',
        ];
        return envelope(`<tds:GetServicesResponse>${list.join('')}</tds:GetServicesResponse>`);
      }
      case 'GetCapabilities': {
        const ext = config.profileG
          ? `<tt:Extension><tt:Recording><tt:XAddr>${svc('recording_service')}</tt:XAddr><tt:ReceiverSource>false</tt:ReceiverSource><tt:MediaProfileSource>true</tt:MediaProfileSource><tt:DynamicRecordings>false</tt:DynamicRecordings><tt:DynamicTracks>false</tt:DynamicTracks><tt:MaxStringLength>64</tt:MaxStringLength></tt:Recording><tt:Search><tt:XAddr>${svc('search_service')}</tt:XAddr><tt:MetadataSearch>false</tt:MetadataSearch></tt:Search><tt:Replay><tt:XAddr>${svc('replay_service')}</tt:XAddr></tt:Replay></tt:Extension>`
          : '';
        return envelope(
          `<tds:GetCapabilitiesResponse><tds:Capabilities><tt:Device><tt:XAddr>${svc('device_service')}</tt:XAddr></tt:Device><tt:Events><tt:XAddr>${svc('event_service')}</tt:XAddr><tt:WSSubscriptionPolicySupport>true</tt:WSSubscriptionPolicySupport><tt:WSPullPointSupport>true</tt:WSPullPointSupport><tt:WSPausableSubscriptionManagerInterfaceSupport>false</tt:WSPausableSubscriptionManagerInterfaceSupport></tt:Events><tt:Media><tt:XAddr>${svc('media_service')}</tt:XAddr><tt:StreamingCapabilities><tt:RTPMulticast>false</tt:RTPMulticast><tt:RTP_TCP>true</tt:RTP_TCP><tt:RTP_RTSP_TCP>true</tt:RTP_RTSP_TCP></tt:StreamingCapabilities></tt:Media>${config.ptz ? `<tt:PTZ><tt:XAddr>${svc('ptz_service')}</tt:XAddr></tt:PTZ>` : ''}${ext}</tds:Capabilities></tds:GetCapabilitiesResponse>`,
        );
      }
      case 'GetVideoSources': {
        const items = Array.from({ length: config.channels }, (_, i) =>
          path.includes('media2')
            ? ''
            : `<trt:VideoSources token="VideoSource_${i + 1}"><tt:Framerate>25</tt:Framerate><tt:Resolution><tt:Width>1920</tt:Width><tt:Height>1080</tt:Height></tt:Resolution></trt:VideoSources>`,
        ).join('');
        return envelope(`<trt:GetVideoSourcesResponse>${items}</trt:GetVideoSourcesResponse>`);
      }
      case 'GetProfiles': {
        if (path.includes('media2')) {
          if (!config.media2) return fault('Receiver', 'ter:ActionNotSupported', 'Media2 not supported');
          const items = profileTokens()
            .map(
              (p) =>
                `<tr2:Profiles token="${p.token}" fixed="true"><tr2:Name>${p.stream === 'main' ? 'MainStream' : 'SubStream'}_${p.channel}</tr2:Name><tr2:Configurations>${vsc(p.channel, 'tr2:VideoSource')}${encoder(p.stream, p.channel, true)}${ptzConf('tr2:PTZ')}</tr2:Configurations></tr2:Profiles>`,
            )
            .join('');
          return envelope(`<tr2:GetProfilesResponse>${items}</tr2:GetProfilesResponse>`);
        }
        const items = profileTokens()
          .map(
            (p) =>
              `<trt:Profiles token="${p.token}" fixed="true"><tt:Name>${p.stream === 'main' ? 'MainStream' : 'SubStream'}_${p.channel}</tt:Name>${vsc(p.channel, 'tt:VideoSourceConfiguration')}${encoder(p.stream, p.channel, false)}${ptzConf('tt:PTZConfiguration')}</trt:Profiles>`,
          )
          .join('');
        return envelope(`<trt:GetProfilesResponse>${items}</trt:GetProfilesResponse>`);
      }
      case 'GetStreamUri': {
        const token = String(req['ProfileToken'] ?? '');
        const p = profileTokens().find((x) => x.token === token);
        if (!p) return fault('Sender', 'ter:InvalidArgVal', 'No such profile');
        const uri = `${streamHost()}/ch${p.channel}_${p.stream}`;
        if (path.includes('media2')) return envelope(`<tr2:GetStreamUriResponse><tr2:Uri>${uri}</tr2:Uri></tr2:GetStreamUriResponse>`);
        return envelope(
          `<trt:GetStreamUriResponse><trt:MediaUri><tt:Uri>${uri}</tt:Uri><tt:InvalidAfterConnect>false</tt:InvalidAfterConnect><tt:InvalidAfterReboot>false</tt:InvalidAfterReboot><tt:Timeout>PT60S</tt:Timeout></trt:MediaUri></trt:GetStreamUriResponse>`,
        );
      }
      case 'ContinuousMove': {
        if (!config.ptz) return fault('Receiver', 'ter:ActionNotSupported', 'no PTZ');
        const vel = (req['Velocity'] ?? {}) as Record<string, Record<string, string>>;
        ptzCalls.push({
          via: 'onvif',
          op: 'ContinuousMove',
          params: {
            profile: String(req['ProfileToken'] ?? ''),
            x: String(vel['PanTilt']?.['@_x'] ?? ''),
            y: String(vel['PanTilt']?.['@_y'] ?? ''),
            zoom: String(vel['Zoom']?.['@_x'] ?? ''),
            timeout: String(req['Timeout'] ?? ''),
          },
        });
        return envelope('<tptz:ContinuousMoveResponse/>');
      }
      case 'Stop':
        if (!config.ptz) return fault('Receiver', 'ter:ActionNotSupported', 'no PTZ');
        ptzCalls.push({ via: 'onvif', op: 'Stop', params: { profile: String(req['ProfileToken'] ?? '') } });
        return envelope('<tptz:StopResponse/>');
      case 'GetPresets':
        if (!config.ptz) return fault('Receiver', 'ter:ActionNotSupported', 'no PTZ');
        return envelope(
          `<tptz:GetPresetsResponse>${[...presets].map(([t, n]) => `<tptz:Preset token="${t}"><tt:Name>${n}</tt:Name></tptz:Preset>`).join('')}</tptz:GetPresetsResponse>`,
        );
      case 'GotoPreset':
        if (!config.ptz) return fault('Receiver', 'ter:ActionNotSupported', 'no PTZ');
        if (!presets.has(String(req['PresetToken'] ?? ''))) return fault('Sender', 'ter:NoToken', 'No such preset');
        ptzCalls.push({ via: 'onvif', op: 'GotoPreset', params: { profile: String(req['ProfileToken'] ?? ''), preset: String(req['PresetToken']) } });
        return envelope('<tptz:GotoPresetResponse/>');
      case 'SetPreset': {
        if (!config.ptz) return fault('Receiver', 'ter:ActionNotSupported', 'no PTZ');
        const token = req['PresetToken'] ? String(req['PresetToken']) : `P${++presetSeq}`;
        presets.set(token, String(req['PresetName'] ?? ''));
        ptzCalls.push({ via: 'onvif', op: 'SetPreset', params: { profile: String(req['ProfileToken'] ?? ''), preset: token, name: String(req['PresetName'] ?? '') } });
        return envelope(`<tptz:SetPresetResponse><tptz:PresetToken>${token}</tptz:PresetToken></tptz:SetPresetResponse>`);
      }
      case 'RemovePreset':
        if (!config.ptz) return fault('Receiver', 'ter:ActionNotSupported', 'no PTZ');
        presets.delete(String(req['PresetToken'] ?? ''));
        ptzCalls.push({ via: 'onvif', op: 'RemovePreset', params: { profile: String(req['ProfileToken'] ?? ''), preset: String(req['PresetToken'] ?? '') } });
        return envelope('<tptz:RemovePresetResponse/>');
      case 'GetSnapshotUri':
        return fault('Receiver', 'ter:ActionNotSupported', 'Snapshot not supported by emulator');
      case 'GetServiceCapabilities': {
        if (path.includes('replay'))
          return envelope(`<trp:GetServiceCapabilitiesResponse><trp:Capabilities ReversePlayback="false" SessionTimeoutRange="10 60" RTP_RTSP_TCP="true"/></trp:GetServiceCapabilitiesResponse>`);
        if (path.includes('search'))
          return envelope(`<tse:GetServiceCapabilitiesResponse><tse:Capabilities MetadataSearch="false" GeneralStartEvents="false"/></tse:GetServiceCapabilitiesResponse>`);
        return fault('Receiver', 'ter:ActionNotSupported', 'not implemented');
      }
      case 'GetRecordingSummary': {
        if (!config.recordings.length) {
          return envelope(`<tse:GetRecordingSummaryResponse><tse:Summary><tt:DataFrom>1970-01-01T00:00:00Z</tt:DataFrom><tt:DataUntil>1970-01-01T00:00:00Z</tt:DataUntil><tt:NumberRecordings>0</tt:NumberRecordings></tse:Summary></tse:GetRecordingSummaryResponse>`);
        }
        const from = new Date(Math.min(...config.recordings.map((r) => r.from.getTime())));
        const to = new Date(Math.max(...config.recordings.map((r) => r.to.getTime())));
        return envelope(
          `<tse:GetRecordingSummaryResponse><tse:Summary><tt:DataFrom>${iso(from)}</tt:DataFrom><tt:DataUntil>${iso(to)}</tt:DataUntil><tt:NumberRecordings>${config.recordings.length}</tt:NumberRecordings></tse:Summary></tse:GetRecordingSummaryResponse>`,
        );
      }
      case 'FindRecordings':
      case 'FindEvents': {
        const token = `search_${++searchSeq}`;
        searches.set(token, { kind: action === 'FindRecordings' ? 'recordings' : 'events', payload: req });
        return envelope(`<tse:${action}Response><tse:SearchToken>${token}</tse:SearchToken></tse:${action}Response>`);
      }
      case 'GetRecordingSearchResults': {
        const token = String(req['SearchToken'] ?? '');
        if (!searches.has(token)) return fault('Sender', 'ter:InvalidArgVal', 'Invalid search token');
        const items = config.recordings
          .map(
            (r) =>
              `<tt:RecordingInformation><tt:RecordingToken>${r.token}</tt:RecordingToken><tt:Source><tt:SourceId>${svc('device_service')}#VideoSource_${r.channel}</tt:SourceId><tt:Name>CH${r.channel}</tt:Name><tt:Location>Emulated site</tt:Location><tt:Description>Channel ${r.channel}</tt:Description><tt:Address>${svc('device_service')}</tt:Address></tt:Source><tt:EarliestRecording>${iso(r.from)}</tt:EarliestRecording><tt:LatestRecording>${iso(r.to)}</tt:LatestRecording><tt:Content>Continuous</tt:Content><tt:Track><tt:TrackToken>VIDEO001</tt:TrackToken><tt:TrackType>Video</tt:TrackType><tt:Description>Video track</tt:Description><tt:DataFrom>${iso(r.from)}</tt:DataFrom><tt:DataTo>${iso(r.to)}</tt:DataTo></tt:Track><tt:RecordingStatus>Recording</tt:RecordingStatus></tt:RecordingInformation>`,
          )
          .join('');
        return envelope(`<tse:GetRecordingSearchResultsResponse><tse:ResultList><tt:SearchState>Completed</tt:SearchState>${items}</tse:ResultList></tse:GetRecordingSearchResultsResponse>`);
      }
      case 'GetEventSearchResults': {
        const token = String(req['SearchToken'] ?? '');
        const search = searches.get(token);
        if (!search) return fault('Sender', 'ter:InvalidArgVal', 'Invalid search token');
        const start = Date.parse(String(search.payload['StartPoint'] ?? ''));
        const end = Date.parse(String(search.payload['EndPoint'] ?? ''));
        const results: string[] = [];
        const ev = (recToken: string, time: Date, present: boolean) =>
          `<tt:Result><tt:RecordingToken>${recToken}</tt:RecordingToken><tt:TrackToken>VIDEO001</tt:TrackToken><tt:Time>${iso(time)}</tt:Time><tt:Event><wsnt:Topic Dialect="http://www.onvif.org/ver10/tev/topicExpression/ConcreteSet">tns1:RecordingHistory/Track/DataPresence</wsnt:Topic><wsnt:Message><tt:Message UtcTime="${iso(time)}"><tt:Source><tt:SimpleItem Name="RecordingToken" Value="${recToken}"/><tt:SimpleItem Name="Track" Value="VIDEO001"/></tt:Source><tt:Data><tt:SimpleItem Name="IsDataPresent" Value="${present}"/></tt:Data></tt:Message></wsnt:Message></tt:Event><tt:StartStateEvent>false</tt:StartStateEvent></tt:Result>`;
        for (const r of config.recordings) {
          for (const seg of r.segments ?? [{ start: r.from, end: r.to }]) {
            if (seg.start.getTime() >= start && seg.start.getTime() <= end) results.push(ev(r.token, seg.start, true));
            if (seg.end.getTime() >= start && seg.end.getTime() <= end) results.push(ev(r.token, seg.end, false));
          }
        }
        return envelope(`<tse:GetEventSearchResultsResponse><tse:ResultList><tt:SearchState>Completed</tt:SearchState>${results.join('')}</tse:ResultList></tse:GetEventSearchResultsResponse>`);
      }
      case 'EndSearch':
        searches.delete(String(req['SearchToken'] ?? ''));
        return envelope(`<tse:EndSearchResponse><tse:Endpoint>${iso(deviceNow())}</tse:Endpoint></tse:EndSearchResponse>`);
      case 'GetReplayUri': {
        const token = String(req['RecordingToken'] ?? '');
        const rec = config.recordings.find((r) => r.token === token);
        if (!rec) return fault('Sender', 'ter:InvalidArgVal', 'No such recording');
        return envelope(`<trp:GetReplayUriResponse><trp:Uri>${streamHost()}/replay/${token}</trp:Uri></trp:GetReplayUriResponse>`);
      }
      case 'GetRecordings':
        return envelope(
          `<trc:GetRecordingsResponse>${config.recordings
            .map((r) => `<trc:RecordingItem><tt:RecordingToken>${r.token}</tt:RecordingToken></trc:RecordingItem>`)
            .join('')}</trc:GetRecordingsResponse>`,
        );
      default:
        return fault('Receiver', 'ter:ActionNotSupported', `${action} not supported by emulator`);
    }
  }

  const UNAUTHENTICATED = new Set(['GetSystemDateAndTime']);
  const vendor = createVendorApi(config, () => deviceNow().getTime() + config.tzOffsetMs, requests, ptzCalls, presets);

  const server = http.createServer((req, res) => {
    if (!(req.url ?? '').startsWith('/onvif/')) {
      vendor(req, res);
      return;
    }
    if (!config.onvif) {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 1_000_000) req.destroy();
      else chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let xml: string;
      let action = 'unknown';
      let authenticated = false;
      try {
        const doc = parser.parse(raw) as Record<string, any>;
        const env = doc['Envelope'] ?? {};
        const body = (env['Body'] ?? {}) as Record<string, unknown>;
        action = Object.keys(body).find((k) => !k.startsWith('@_')) ?? 'unknown';
        if (UNAUTHENTICATED.has(action)) {
          xml = handle(action, req.url ?? '', body);
        } else {
          const auth = authenticate(env['Header']);
          authenticated = auth === 'ok';
          if (auth === 'ok') xml = handle(action, req.url ?? '', body);
          else xml = fault('Sender', 'ter:NotAuthorized', auth === 'skew' ? 'Sender not authorized (time)' : 'Sender not authorized');
        }
      } catch {
        xml = fault('Sender', 'ter:WellFormed', 'Malformed request');
      }
      requests.push({ action, authenticated, path: req.url ?? '' });
      const isFault = xml.includes('<s:Fault>');
      const status = isFault ? (xml.includes('NotAuthorized') ? 400 : 500) : 200;
      res.writeHead(status, { 'Content-Type': 'application/soap+xml; charset=utf-8' });
      res.end(xml);
    });
  });

  await new Promise<void>((resolve) => server.listen(listen.port ?? 0, listen.host ?? '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  base = `http://${listen.host ?? '127.0.0.1'}:${addr.port}`;

  return {
    url: `${base}/onvif/device_service`,
    port: addr.port,
    config,
    requests,
    ptzCalls,
    emitDahuaEvent: (e) => vendor.emit(e),
    dahuaEventClients: () => vendor.eventClients.size,
    dropDahuaEventStreams: () => vendor.dropStreams(),
    freezeDahuaEventStreams: () => vendor.freeze(),
    close: () =>
      new Promise<void>((resolve) => {
        vendor.dropStreams();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// ---------------------------------------------------------------------------
// Vendor HTTP API emulation (Dahua CGI / Hikvision ISAPI) with HTTP Digest auth.
// Modelled on publicly documented API shapes; NOT captured from devices.
// ---------------------------------------------------------------------------

function wall(ms: number, sep: ' ' | 'T'): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}${sep}${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

function parseWall(text: string): number {
  const m = /(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(text);
  return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) : NaN;
}

function createVendorApi(
  config: EmulatorConfig,
  deviceWallNow: () => number,
  requests: RunningEmulator['requests'],
  ptzCalls: RunningEmulator['ptzCalls'],
  presets: Map<string, string>,
) {
  const realm = config.vendorApi === 'hikvision' ? 'DS-EMULATOR' : 'Login to EMULATOR';
  const nonce = createHash('md5').update(String(Math.random())).digest('hex');
  const md5 = (x: string) => createHash('md5').update(x).digest('hex');
  const finders = new Map<string, { channel: number; from: number; to: number; served: boolean }>();
  let finderSeq = 1000;
  const offset = () => deviceWallNow() - Date.now();
  const eventClients = new Set<{ res: http.ServerResponse; timer: NodeJS.Timeout }>();
  let frozen = false;
  const part = (body: string) => `--myboundary\r\nContent-Type: text/plain\r\nContent-Length:${Buffer.byteLength(body)}\r\n\r\n${body}\r\n\r\n`;

  const spansFor = (channel: number) =>
    config.recordings.filter((r) => r.channel === channel).flatMap((r) => r.segments ?? [{ start: r.from, end: r.to }]);

  const authorized = (req: http.IncomingMessage): boolean => {
    const h = req.headers.authorization ?? '';
    const p: Record<string, string> = {};
    for (const m of h.matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]+))/g)) p[m[1]!.toLowerCase()] = m[2] ?? m[3] ?? '';
    if (!h.startsWith('Digest ') || p['username'] !== config.username || p['nonce'] !== nonce) return false;
    const ha1 = md5(`${config.username}:${realm}:${config.password}`);
    const ha2 = md5(`${req.method}:${p['uri']}`);
    const expected = p['qop'] ? md5(`${ha1}:${nonce}:${p['nc']}:${p['cnonce']}:${p['qop']}:${ha2}`) : md5(`${ha1}:${nonce}:${ha2}`);
    return expected === p['response'];
  };

  const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://emulator');
      const ok = authorized(req);
      requests.push({ action: `${req.method} ${url.pathname}${url.searchParams.get('action') ? `?${url.searchParams.get('action')}` : ''}`, authenticated: ok, path: url.pathname });
      if (config.vendorApi === 'none') return void res.writeHead(404).end();
      if (!ok) {
        res.writeHead(401, { 'WWW-Authenticate': `Digest realm="${realm}", qop="auth", nonce="${nonce}", opaque="5ccc069c403ebaf9f0171e9517f40e41"` });
        return void res.end('Unauthorized');
      }
      const text = (body: string, status = 200) => (res.writeHead(status, { 'Content-Type': 'text/plain' }), res.end(body));
      const xmlRes = (body: string, status = 200) => (res.writeHead(status, { 'Content-Type': 'application/xml' }), res.end(`<?xml version="1.0" encoding="UTF-8"?>${body}`));

      if (config.vendorApi === 'dahua') {
        const action = url.searchParams.get('action');
        switch (`${url.pathname}?${action}`) {
          case '/cgi-bin/magicBox.cgi?getDeviceType':
            return text(`type=${config.model}\r\n`);
          case '/cgi-bin/magicBox.cgi?getSerialNo':
            return text(`sn=${config.serialNumber}\r\n`);
          case '/cgi-bin/magicBox.cgi?getSoftwareVersion':
            return text(`version=${config.firmwareVersion},build:2026-01-01\r\n`);
          case '/cgi-bin/magicBox.cgi?getVendor':
            return text(`vendor=${config.manufacturer}\r\n`);
          case '/cgi-bin/magicBox.cgi?getMachineName':
            return text(`name=${config.model}\r\n`);
          case '/cgi-bin/devVideoInput.cgi?getCollect':
            return text(`result=${config.channels}\r\n`);
          case '/cgi-bin/global.cgi?getCurrentTime':
            return text(`result=${wall(deviceWallNow(), ' ')}\r\n`);
          case '/cgi-bin/mediaFileFind.cgi?factory.create': {
            const id = String(++finderSeq);
            finders.set(id, { channel: 0, from: 0, to: 0, served: false });
            return text(`result=${id}\r\n`);
          }
          case '/cgi-bin/mediaFileFind.cgi?findFile': {
            const f = finders.get(url.searchParams.get('object') ?? '');
            if (!f) return text('Error\r\nBad Request!\r\n', 400);
            f.channel = Number(url.searchParams.get('condition.Channel'));
            f.from = parseWall(url.searchParams.get('condition.StartTime') ?? '');
            f.to = parseWall(url.searchParams.get('condition.EndTime') ?? '');
            const any = spansFor(f.channel).some((s) => s.end.getTime() + offset() > f.from && s.start.getTime() + offset() < f.to);
            return any ? text('OK\r\n') : text('Error\r\nNo matched file\r\n', 400);
          }
          case '/cgi-bin/mediaFileFind.cgi?findNextFile': {
            const f = finders.get(url.searchParams.get('object') ?? '');
            if (!f) return text('Error\r\n', 400);
            if (f.served) return text('found=0\r\n');
            f.served = true;
            // Split each span into 30-minute "files", as recorders do.
            const items: string[] = [];
            for (const s of spansFor(f.channel)) {
              for (let t = s.start.getTime(); t < s.end.getTime(); t += 30 * 60_000) {
                const a = t + offset();
                const b = Math.min(t + 30 * 60_000, s.end.getTime()) + offset();
                if (b <= f.from || a >= f.to) continue;
                const i = items.length / 4;
                items.push(`items[${i}].Channel=${f.channel - 1}`, `items[${i}].StartTime=${wall(a, ' ')}`, `items[${i}].EndTime=${wall(b, ' ')}`, `items[${i}].Type=dav`);
              }
            }
            return text([`found=${items.length / 4}`, ...items].join('\r\n') + '\r\n');
          }
          case '/cgi-bin/ptz.cgi?getCurrentProtocolCaps':
            if (!config.ptz) return text('Error\r\nBad Request!\r\n', 400);
            return text('caps.SupportPreset=true\r\ncaps.SupportPan=true\r\ncaps.SupportTilt=true\r\ncaps.SupportZoom=true\r\n');
          case '/cgi-bin/ptz.cgi?start':
          case '/cgi-bin/ptz.cgi?stop': {
            if (!config.ptz) return text('Error\r\nBad Request!\r\n', 400);
            const q = Object.fromEntries(url.searchParams);
            ptzCalls.push({ via: 'dahua', op: action ?? '', params: q });
            const n = String(q['arg2'] ?? '');
            if (q['code'] === 'SetPreset') presets.set(n, presets.get(n) ?? '');
            if (q['code'] === 'ClearPreset') presets.delete(n);
            if (q['code'] === 'GotoPreset' && !presets.has(n)) return text('Error\r\nBad Request!\r\n', 400);
            return text('OK\r\n');
          }
          case '/cgi-bin/ptz.cgi?getPresets': {
            if (!config.ptz) return text('Error\r\nBad Request!\r\n', 400);
            ptzCalls.push({ via: 'dahua', op: 'getPresets', params: Object.fromEntries(url.searchParams) });
            return text([...presets].map(([t, n], i) => `presets[${i}].Index=${t}\r\npresets[${i}].Name=${n}\r\n`).join(''));
          }
          case '/cgi-bin/configManager.cgi?getConfig': {
            if (url.searchParams.get('name') !== 'RemoteDevice' || !config.remoteModels) return text('Error\r\nBad Request!\r\n', 400);
            return text(
              config.remoteModels
                .map((m, i) => `table.RemoteDevice.uuid:System_CONFIG_NETCAMERA_INFO_${i}.DeviceType=${m}\r\ntable.RemoteDevice.uuid:System_CONFIG_NETCAMERA_INFO_${i}.Enable=true\r\n`)
                .join(''),
            );
          }
          case '/cgi-bin/configManager.cgi?setConfig': {
            for (const [k, v] of url.searchParams) {
              const m = /^PtzPreset\[\d+\]\[(\d+)\]\.Name$/.exec(k);
              if (m) presets.set(String(Number(m[1]) + 1), v);
            }
            return text('OK\r\n');
          }
          case '/cgi-bin/eventManager.cgi?attach': {
            res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace; boundary=myboundary', 'Cache-Control': 'no-cache', Connection: 'close' });
            res.write(part('Heartbeat'));
            const client = {
              res,
              timer: setInterval(() => {
                if (!frozen) res.write(part('Heartbeat'));
              }, config.eventHeartbeatMs),
            };
            eventClients.add(client);
            res.on('close', () => {
              clearInterval(client.timer);
              eventClients.delete(client);
            });
            return;
          }
          case '/cgi-bin/snapshot.cgi?null': {
            const ch = Number(url.searchParams.get('channel'));
            if (!Number.isInteger(ch) || ch < 1 || ch > config.channels) return text('Error\r\nBad Request!\r\n', 400);
            res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': EMULATOR_JPEG.length });
            return void res.end(EMULATOR_JPEG);
          }
          case '/cgi-bin/mediaFileFind.cgi?close':
          case '/cgi-bin/mediaFileFind.cgi?destroy':
            return text('OK\r\n');
          default:
            return text('Error\r\nBad Request!\r\n', 400);
        }
      }

      // Hikvision ISAPI
      if (url.pathname === '/ISAPI/System/deviceInfo') {
        return xmlRes(`<DeviceInfo version="2.0" xmlns="http://www.hikvision.com/ver20/XMLSchema"><deviceName>${config.model}</deviceName><model>${config.model}</model><serialNumber>${config.serialNumber}</serialNumber><firmwareVersion>${config.firmwareVersion}</firmwareVersion><firmwareReleasedDate>build 260101</firmwareReleasedDate><deviceType>${config.kind === 'camera' ? 'IPCamera' : 'DVR'}</deviceType></DeviceInfo>`);
      }
      if (url.pathname === '/ISAPI/Streaming/channels') {
        const ch = Array.from({ length: config.channels }, (_, i) => [`${i + 1}01`, `${i + 1}02`]).flat();
        return xmlRes(`<StreamingChannelList version="2.0" xmlns="http://www.hikvision.com/ver20/XMLSchema">${ch.map((id) => `<StreamingChannel><id>${id}</id><channelName>Camera ${id.slice(0, -2)}</channelName><enabled>true</enabled></StreamingChannel>`).join('')}</StreamingChannelList>`);
      }
      if (url.pathname === '/ISAPI/System/time') {
        const tz = config.tzOffsetMs;
        const sign = tz >= 0 ? '+' : '-';
        const hh = String(Math.floor(Math.abs(tz) / 3600_000)).padStart(2, '0');
        const mm = String(Math.floor((Math.abs(tz) % 3600_000) / 60_000)).padStart(2, '0');
        return xmlRes(`<Time version="2.0" xmlns="http://www.hikvision.com/ver20/XMLSchema"><timeMode>NTP</timeMode><localTime>${wall(deviceWallNow(), 'T')}${sign}${hh}:${mm}</localTime><timeZone>CST${sign === '+' ? '-' : '+'}${hh}:${mm}:00</timeZone></Time>`);
      }
      if (url.pathname === '/ISAPI/ContentMgmt/search' && req.method === 'POST') {
        const body = Buffer.concat(chunks).toString('utf8');
        const track = Number(/<trackID>(\d+)<\/trackID>/.exec(body)?.[1] ?? 0);
        const channel = Math.floor(track / 100);
        const from = parseWall(/<startTime>([^<]+)<\/startTime>/.exec(body)?.[1] ?? '');
        const to = parseWall(/<endTime>([^<]+)<\/endTime>/.exec(body)?.[1] ?? '');
        const items = spansFor(channel)
          .map((s) => ({ a: s.start.getTime() + offset(), b: s.end.getTime() + offset() }))
          .filter((s) => s.b > from && s.a < to)
          .map((s) => `<searchMatchItem><sourceID>{0000}</sourceID><trackID>${track}</trackID><timeSpan><startTime>${wall(s.a, 'T')}Z</startTime><endTime>${wall(s.b, 'T')}Z</endTime></timeSpan><mediaSegmentDescriptor><contentType>video</contentType><playbackURI>rtsp://emulator/Streaming/tracks/${track}/?starttime=x</playbackURI></mediaSegmentDescriptor></searchMatchItem>`);
        return xmlRes(`<CMSearchResult version="2.0" xmlns="http://www.hikvision.com/ver20/XMLSchema"><searchID>x</searchID><responseStatus>true</responseStatus><responseStatusStrg>${items.length ? 'OK' : 'NO MATCHES'}</responseStatusStrg><numOfMatches>${items.length}</numOfMatches><matchList>${items.join('')}</matchList></CMSearchResult>`);
      }
      return xmlRes('<ResponseStatus><statusCode>4</statusCode><statusString>Invalid Operation</statusString></ResponseStatus>', 404);
    });
  };
  return Object.assign(handler, {
    eventClients,
    emit(e: { code: string; action: 'Start' | 'Stop' | 'Pulse'; index: number; data?: unknown }) {
      const body = `Code=${e.code};action=${e.action};index=${e.index}${e.data !== undefined ? `;data=${JSON.stringify(e.data, null, 1)}` : ''}`;
      for (const c of eventClients) c.res.write(part(body));
    },
    dropStreams() {
      for (const c of [...eventClients]) {
        clearInterval(c.timer);
        c.res.destroy();
      }
      eventClients.clear();
    },
    freeze() {
      frozen = true;
    },
  });
}
