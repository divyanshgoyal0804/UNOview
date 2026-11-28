import { randomUUID } from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import type { AdapterContext } from '../adapter.js';
import { DeviceHttpClient } from '../../http/digest-client.js';
import { DeviceError, type DeviceConnectionTarget, type DeviceInformation } from '../../types.js';
import { asArray, str } from '../onvif/normalize.js';
import { mergeSpans, VendorChannelAdapter } from './dahua-http.js';

const xml = new XMLParser({ removeNSPrefix: true, ignoreAttributes: true, parseTagValue: false, trimValues: true });

/** Hikvision wall-clock format used by ISAPI search and playback URLs. */
const p2 = (n: number) => String(n).padStart(2, '0');
function isoWall(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}T${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}Z`;
}
function compactWall(ms: number): string {
  return isoWall(ms).replace(/[-:]/g, '');
}
/** Parse an ISAPI time; returns device wall-clock ms (offset/"Z" ignored on purpose, see class doc). */
function parseWall(text: string): number | null {
  const m = /^(\d{4})-?(\d{2})-?(\d{2})T(\d{2}):?(\d{2}):?(\d{2})/.exec(text.trim());
  return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) : null;
}

/**
 * Hikvision NVR / DVR (or camera) through ISAPI, without ONVIF.
 * Live:     rtsp://host:554/Streaming/Channels/<ch>01 (main) | <ch>02 (sub)
 * Search:   POST /ISAPI/ContentMgmt/search (CMSearchDescription)
 * Playback: rtsp://host:554/Streaming/tracks/<ch>01?starttime=YYYYMMDDTHHMMSSZ&endtime=...
 *
 * Many Hikvision firmwares write device-LOCAL wall-clock time with a "Z" suffix
 * in search results and playback URLs. This adapter therefore treats all ISAPI
 * times as device wall-clock and converts with the offset from /ISAPI/System/time.
 * UNVERIFIED on hardware — confirm per firmware with the hardware checklist.
 */
export class HikvisionIsapiAdapter extends VendorChannelAdapter {
  readonly id = 'hikvision-isapi';
  protected apiName = 'hikvision-isapi' as const;
  private readonly http: DeviceHttpClient;
  private offset: number | null = null;

  constructor(target: DeviceConnectionTarget, ctx: AdapterContext) {
    super(target, ctx);
    this.http = new DeviceHttpClient(target.deviceServiceUrl, target.credentials.username, target.credentials.password, ctx.policy, target.timeoutMs ?? 8000);
  }

  private async getXml(path: string, method: 'GET' | 'POST' = 'GET', body?: string): Promise<Record<string, any>> {
    const res = await this.http.request(method, path, body, body ? 'application/xml' : undefined);
    if (res.status === 404 || res.status === 501) throw new DeviceError('NOT_SUPPORTED', `${path}: not supported by device`);
    if (res.status !== 200) throw new DeviceError('DEVICE_FAULT', `${path}: HTTP ${res.status}`);
    if (/<!DOCTYPE|<!ENTITY/i.test(res.body)) throw new DeviceError('BAD_RESPONSE', `${path}: DTD not allowed`);
    try {
      return xml.parse(res.body) as Record<string, any>;
    } catch {
      throw new DeviceError('BAD_RESPONSE', `${path}: malformed XML`);
    }
  }

  async getDeviceInformation(): Promise<DeviceInformation> {
    const d = (await this.getXml('/ISAPI/System/deviceInfo'))['DeviceInfo'] ?? {};
    return {
      manufacturer: 'Hikvision',
      model: str(d.model),
      firmwareVersion: [str(d.firmwareVersion), str(d.firmwareReleasedDate)].filter(Boolean).join(' '),
      serialNumber: str(d.serialNumber),
      hardwareId: str(d.deviceType) || str(d.model),
    };
  }

  protected async reportedChannels(): Promise<number> {
    const list = (await this.getXml('/ISAPI/Streaming/channels'))['StreamingChannelList']?.['StreamingChannel'];
    const ids = asArray(list).map((c: any) => Number(str(c.id))).filter((n) => Number.isInteger(n) && n >= 100);
    const channels = new Set(ids.map((id) => Math.floor(id / 100)));
    if (!channels.size) throw new DeviceError('NOT_SUPPORTED', 'device did not report streaming channels; enter the channel count manually');
    return Math.max(...channels);
  }

  private async localOffsetMs(): Promise<number> {
    if (this.offset !== null) return this.offset;
    const t = (await this.getXml('/ISAPI/System/time'))['Time'] ?? {};
    const wall = parseWall(str(t.localTime));
    if (wall === null) throw new DeviceError('BAD_RESPONSE', 'unparseable device time');
    this.offset = Math.round((wall - Date.now()) / 900_000) * 900_000;
    return this.offset;
  }

  protected liveUri(channel: number, stream: 'main' | 'sub'): string {
    return `rtsp://${this.host}:${this.rtspPort}/Streaming/Channels/${channel}0${stream === 'main' ? 1 : 2}`;
  }

  protected async recordedSpans(channel: number, from: Date, to: Date): Promise<{ start: number; end: number }[]> {
    const offset = await this.localOffsetMs();
    const searchId = randomUUID().toUpperCase();
    const spans: { start: number; end: number }[] = [];
    let position = 0;
    for (let page = 0; page < 40; page++) {
      const body =
        `<?xml version="1.0" encoding="UTF-8"?><CMSearchDescription><searchID>${searchId}</searchID>` +
        `<trackIDList><trackID>${channel}01</trackID></trackIDList>` +
        `<timeSpanList><timeSpan><startTime>${isoWall(from.getTime() + offset)}</startTime><endTime>${isoWall(to.getTime() + offset)}</endTime></timeSpan></timeSpanList>` +
        `<maxResults>100</maxResults><searchResultPostion>${position}</searchResultPostion>` +
        `<metadataList><metadataDescriptor>//recordType.meta.std-cgi.com</metadataDescriptor></metadataList></CMSearchDescription>`;
      const r = (await this.getXml('/ISAPI/ContentMgmt/search', 'POST', body))['CMSearchResult'] ?? {};
      const status = str(r.responseStatusStrg).toUpperCase();
      const items = asArray(r.matchList?.searchMatchItem);
      for (const it of items) {
        const s = parseWall(str(it.timeSpan?.startTime));
        const e = parseWall(str(it.timeSpan?.endTime));
        if (s !== null && e !== null && e > s) spans.push({ start: s - offset, end: e - offset });
      }
      if (status !== 'MORE' || !items.length) break;
      position += items.length;
    }
    return mergeSpans(spans, 2000);
  }

  protected async playbackUri(channel: number, start: Date, end: Date): Promise<string> {
    const offset = await this.localOffsetMs();
    return `rtsp://${this.host}:${this.rtspPort}/Streaming/tracks/${channel}01?starttime=${compactWall(start.getTime() + offset)}&endtime=${compactWall(end.getTime() + offset)}`;
  }
}
