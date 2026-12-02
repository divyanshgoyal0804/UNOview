import type { EventStream, SnapshotImage } from '../adapter.js';
import { DeviceHttpClient } from '../../http/digest-client.js';
import { DahuaEventStreamParser, normalizeDahuaEvent } from '../../events/dahua-event-stream.js';
import { DeviceError } from '../../types.js';

export const SNAPSHOT_TIMEOUT_MS = 4000;
export const SNAPSHOT_MAX_BYTES = 512 * 1024;
export const EVENT_HEARTBEAT_SEC = 5;
/** No bytes (heartbeats included) for this long = dead connection. */
export const EVENT_HEARTBEAT_TIMEOUT_MS = 30_000;

/** Dahua `eventManager.cgi` attach + `snapshot.cgi`, shared by the HTTP and ONVIF-compatible adapters. UNVERIFIED on hardware. */
export class DahuaEvents implements EventStream {
  constructor(private readonly http: DeviceHttpClient) {}

  async watch(opts: Parameters<EventStream['watch']>[0]): Promise<void> {
    const { signal, onEvent, onOpen } = opts;
    const idleTimeoutMs = opts.heartbeatTimeoutMs ?? EVENT_HEARTBEAT_TIMEOUT_MS;
    const res = await this.http.stream(`/cgi-bin/eventManager.cgi?action=attach&codes=%5BAll%5D&heartbeat=${EVENT_HEARTBEAT_SEC}`, {
      ...(signal && { signal }),
      idleTimeoutMs,
    });
    if (res.status === 404 || res.status === 501) {
      await res.chunks.return();
      throw new DeviceError('NOT_SUPPORTED', 'device does not provide the event stream');
    }
    if (res.status !== 200) {
      await res.chunks.return();
      throw new DeviceError('DEVICE_FAULT', `event stream: HTTP ${res.status}`);
    }
    const boundary = /boundary=("?)([^";\s]+)\1/i.exec(res.contentType)?.[2];
    const parser = new DahuaEventStreamParser(boundary);
    onOpen?.();
    for await (const chunk of res.chunks) {
      for (const item of parser.push(chunk)) {
        if (item.type !== 'event') continue;
        const ev = normalizeDahuaEvent(item.event);
        if (ev) onEvent(ev);
      }
    }
  }

  async snapshot(channel: number): Promise<SnapshotImage> {
    if (!Number.isInteger(channel) || channel < 1 || channel > 256) throw new DeviceError('BAD_RESPONSE', 'invalid channel');
    const res = await this.http.requestBuffer('GET', `/cgi-bin/snapshot.cgi?channel=${channel}`, { timeoutMs: SNAPSHOT_TIMEOUT_MS, maxBytes: SNAPSHOT_MAX_BYTES });
    if (res.status === 404 || res.status === 501) throw new DeviceError('NOT_SUPPORTED', 'device does not provide snapshots');
    if (res.status !== 200) throw new DeviceError('DEVICE_FAULT', `snapshot: HTTP ${res.status}`);
    if (res.body.length < 4 || res.body[0] !== 0xff || res.body[1] !== 0xd8) throw new DeviceError('BAD_RESPONSE', 'snapshot is not a JPEG');
    return { contentType: 'image/jpeg', data: res.body };
  }
}
