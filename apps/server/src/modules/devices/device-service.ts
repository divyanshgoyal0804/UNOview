import { DeviceError, type DeviceConnectionOptions, type DeviceProbeReport, type DeviceRef, type MediaProfile } from '@unoview/device-sdk';

export type DeviceProtocol = 'onvif' | 'dahua' | 'hikvision';
/** Vendor-API protocols use a fixed adapter; ONVIF devices get the best-scoring adapter. */
const PROTOCOL_ADAPTER: Record<DeviceProtocol, string | undefined> = { onvif: undefined, dahua: 'dahua-http', hikvision: 'hikvision-isapi' };
import type { GatewayResolver } from '../../context.js';
import type { Db } from '../../db/db.js';
import type { CredentialCipher } from '../../lib/crypto.js';
import { badRequest, conflict, deviceErrorToHttp, notFound } from '../../lib/errors.js';

export interface DeviceDto {
  id: string;
  siteId: string;
  name: string;
  endpointReference: string | null;
  deviceServiceUrl: string;
  host: string;
  adapterId: string;
  kind: string;
  manufacturer: string | null;
  model: string | null;
  firmwareVersion: string | null;
  serialNumber: string | null;
  hardwareId: string | null;
  capabilities: unknown;
  recordingSummary: unknown;
  status: string;
  statusMessage: string | null;
  lastProbeAt: string | null;
  createdAt: string;
  cameraCount: number;
  /** Username only; passwords are never returned. */
  credentialUsername: string | null;
  protocol: DeviceProtocol;
  connectionOptions: DeviceConnectionOptions;
  lastSeenAt: string | null;
  latencyMs: number | null;
}

export interface CameraDto {
  id: string;
  deviceId: string;
  siteId: string;
  name: string;
  channel: number;
  videoSourceToken: string;
  mainProfileToken: string | null;
  subProfileToken: string | null;
  recordingToken: string | null;
  playbackDeviceId: string | null;
  playbackChannel: number | null;
  enabled: boolean;
  /** PTZ available: auto-detected unless `ptzOverride` forces it on/off. */
  ptz: boolean;
  /** Admin override of auto-detection: null = auto. */
  ptzOverride: boolean | null;
  /** Whether the requesting user may control PTZ (filled in by the routes). */
  canPtz?: boolean;
  deviceStatus: string;
  deviceKind: string;
  deviceName: string;
  manufacturer: string | null;
  model: string | null;
  /** Whether the device (or its playback device) advertises ONVIF replay / a vendor fallback. */
  playbackAvailable: boolean;
  streams: { role: 'main' | 'sub'; encoding: string | null; width: number | null; height: number | null; frameRate: number | null }[];
}

export interface AddDeviceInput {
  siteId: string;
  deviceServiceUrl: string;
  protocol?: DeviceProtocol | undefined;
  options?: DeviceConnectionOptions | undefined;
  username: string;
  password: string;
  name?: string | undefined;
  endpointReference?: string | undefined;
  scopes?: string[] | undefined;
}

/** Works for DeviceError and for HttpError converted from it (both carry the device code). */
export function statusFromError(err: unknown): { status: string; message: string } {
  const code = (err as { code?: string }).code;
  const message = (err as Error).message ?? String(err);
  if (code === 'AUTH_FAILED') return { status: 'auth_failed', message };
  if (code === 'UNREACHABLE' || code === 'TIMEOUT') return { status: 'offline', message };
  return { status: 'error', message };
}

const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);

export class DeviceService {
  /** Notified after a device was added/refreshed/re-credentialed/removed (event watches follow). */
  onDeviceChanged?: (e: { deviceId: string; siteId: string; kind: 'changed' | 'removed' }) => void;

  private notify(deviceId: string, siteId: string, kind: 'changed' | 'removed'): void {
    try {
      this.onDeviceChanged?.({ deviceId, siteId, kind });
    } catch {
      /* listeners must never fail a device operation */
    }
  }

  constructor(
    private readonly db: Db,
    private readonly cipher: CredentialCipher,
    private readonly gateways: GatewayResolver,
    private readonly timeoutMs: number,
  ) {}

  private rowToDevice(r: any): DeviceDto {
    return {
      id: r.id,
      siteId: r.site_id,
      name: r.name,
      endpointReference: r.endpoint_reference,
      deviceServiceUrl: r.device_service_url,
      host: r.host,
      adapterId: r.adapter_id,
      kind: r.kind,
      manufacturer: r.manufacturer,
      model: r.model,
      firmwareVersion: r.firmware_version,
      serialNumber: r.serial_number,
      hardwareId: r.hardware_id,
      capabilities: r.capabilities,
      recordingSummary: r.recording_summary,
      status: r.status,
      statusMessage: r.status_message,
      lastProbeAt: iso(r.last_probe_at),
      createdAt: new Date(r.created_at).toISOString(),
      cameraCount: Number(r.camera_count ?? 0),
      credentialUsername: r.username_enc ? this.cipher.decrypt(r.username_enc) : null,
      protocol: r.protocol ?? 'onvif',
      connectionOptions: r.connection_options ?? {},
      lastSeenAt: iso(r.last_seen_at),
      latencyMs: r.latency_ms ?? null,
    };
  }

  async list(): Promise<DeviceDto[]> {
    const { rows } = await this.db.query(
      `SELECT d.*, c.username_enc, (SELECT count(*) FROM cameras WHERE device_id = d.id) AS camera_count
       FROM devices d LEFT JOIN device_credentials c ON c.device_id = d.id ORDER BY d.name`,
    );
    return rows.map((r) => this.rowToDevice(r));
  }

  async get(id: string): Promise<DeviceDto> {
    const { rows } = await this.db.query(
      `SELECT d.*, c.username_enc, (SELECT count(*) FROM cameras WHERE device_id = d.id) AS camera_count
       FROM devices d LEFT JOIN device_credentials c ON c.device_id = d.id WHERE d.id = $1`,
      [id],
    );
    if (!rows[0]) throw notFound('device');
    return this.rowToDevice(rows[0]);
  }

  async profiles(deviceId: string): Promise<(MediaProfile & { streamUri: string | null })[]> {
    const { rows } = await this.db.query('SELECT * FROM media_profiles WHERE device_id = $1 ORDER BY token', [deviceId]);
    return rows.map((r) => ({
      token: r.token,
      name: r.name,
      mediaService: r.media_service,
      ...(r.video_source_token && { videoSourceToken: r.video_source_token }),
      video: { encoding: r.encoding ?? '', ...(r.width && { width: r.width }), ...(r.height && { height: r.height }), ...(r.frame_rate && { frameRate: r.frame_rate }), ...(r.bitrate_kbps && { bitrateKbps: r.bitrate_kbps }) },
      hasPtz: r.has_ptz,
      ...(r.role && { role: r.role }),
      streamUri: r.stream_uri,
    }));
  }

  /** Decrypted connection reference. Server-internal only. */
  async ref(deviceId: string): Promise<{ ref: DeviceRef; siteId: string }> {
    const { rows } = await this.db.query(
      'SELECT d.id, d.site_id, d.adapter_id, d.device_service_url, d.connection_options, c.username_enc, c.password_enc FROM devices d JOIN device_credentials c ON c.device_id = d.id WHERE d.id = $1',
      [deviceId],
    );
    const r = rows[0];
    if (!r) throw notFound('device');
    return {
      siteId: r.site_id,
      ref: {
        key: r.id,
        adapterId: r.adapter_id,
        target: {
          deviceServiceUrl: r.device_service_url,
          credentials: { username: this.cipher.decrypt(r.username_enc), password: this.cipher.decrypt(r.password_enc) },
          timeoutMs: this.timeoutMs,
          ...(r.connection_options && Object.keys(r.connection_options).length && { options: r.connection_options }),
        },
      },
    };
  }

  /** All devices with decrypted refs, for the health monitor. */
  async allRefs(): Promise<{ id: string; siteId: string; status: string; ref: DeviceRef }[]> {
    const { rows } = await this.db.query('SELECT id, status FROM devices ORDER BY id');
    const out = [];
    for (const r of rows) {
      try {
        const { ref, siteId } = await this.ref(r.id);
        out.push({ id: r.id, siteId, status: r.status, ref });
      } catch {
        /* deleted meanwhile */
      }
    }
    return out;
  }

  private async probe(
    siteId: string,
    deviceServiceUrl: string,
    username: string,
    password: string,
    scopes: string[] = [],
    protocol: DeviceProtocol = 'onvif',
    options: DeviceConnectionOptions = {},
  ): Promise<DeviceProbeReport> {
    const gateway = await this.gateways.forSite(siteId);
    const adapterId = PROTOCOL_ADAPTER[protocol];
    try {
      return await gateway.probe(
        { deviceServiceUrl, credentials: { username, password }, timeoutMs: this.timeoutMs, ...(Object.keys(options).length && { options }) },
        { scopes, ...(adapterId && { adapterId }) },
      );
    } catch (err) {
      if (err instanceof DeviceError) throw deviceErrorToHttp(err);
      throw err;
    }
  }

  async add(input: AddDeviceInput): Promise<DeviceDto> {
    const site = await this.db.query('SELECT id FROM sites WHERE id = $1', [input.siteId]);
    if (!site.rows[0]) throw badRequest('unknown site');
    const url = new URL(input.deviceServiceUrl);
    const dup = await this.db.query('SELECT id FROM devices WHERE site_id = $1 AND (device_service_url = $2 OR (endpoint_reference IS NOT NULL AND endpoint_reference = $3))', [
      input.siteId,
      url.toString(),
      input.endpointReference ?? null,
    ]);
    if (dup.rows[0]) throw conflict('device already added');

    const protocol = input.protocol ?? 'onvif';
    const options = input.options ?? {};
    const report = await this.probe(input.siteId, url.toString(), input.username, input.password, input.scopes, protocol, options);
    const client = await this.db.connect();
    let id: string;
    try {
      await client.query('BEGIN');
      const name = input.name?.trim() || [report.information.manufacturer, report.information.model].filter(Boolean).join(' ') || url.hostname;
      const { rows } = await client.query(
        `INSERT INTO devices (site_id, name, endpoint_reference, device_service_url, host, adapter_id, kind, manufacturer, model,
           firmware_version, serial_number, hardware_id, scopes, capabilities, recording_summary, status, status_message, last_probe_at,
           protocol, connection_options, last_seen_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'online',$16, now(), $17, $18, now()) RETURNING id`,
        [
          input.siteId,
          name,
          input.endpointReference ?? null,
          url.toString(),
          url.hostname.replace(/^\[|\]$/g, ''),
          report.adapterId,
          report.kind,
          report.information.manufacturer || null,
          report.information.model || null,
          report.information.firmwareVersion || null,
          report.information.serialNumber || null,
          report.information.hardwareId || null,
          JSON.stringify(input.scopes ?? []),
          JSON.stringify(report.capabilities),
          report.recordingSummary ? JSON.stringify(report.recordingSummary) : null,
          report.warnings.length ? report.warnings.join('; ').slice(0, 2000) : null,
          protocol,
          JSON.stringify(options),
        ],
      );
      id = rows[0].id;
      await client.query('INSERT INTO device_credentials (device_id, username_enc, password_enc) VALUES ($1, $2, $3)', [
        id,
        this.cipher.encrypt(input.username),
        this.cipher.encrypt(input.password),
      ]);
      await this.writeProfilesAndCameras(client, id, name, report);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    this.notify(id, input.siteId, 'changed');
    return this.get(id);
  }

  private async writeProfilesAndCameras(client: { query: Db['query'] }, deviceId: string, deviceName: string, report: DeviceProbeReport): Promise<void> {
    await client.query('DELETE FROM media_profiles WHERE device_id = $1', [deviceId]);
    for (const p of report.profiles) {
      const stream = report.streams.find((s) => s.profileToken === p.token);
      await client.query(
        `INSERT INTO media_profiles (device_id, token, name, media_service, video_source_token, encoding, width, height, frame_rate, bitrate_kbps, role, has_ptz, stream_uri)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          deviceId,
          p.token,
          p.name,
          p.mediaService,
          p.videoSourceToken ?? null,
          p.video?.encoding ?? null,
          p.video?.width ?? null,
          p.video?.height ?? null,
          p.video?.frameRate ?? null,
          p.video?.bitrateKbps ?? null,
          p.role ?? null,
          p.hasPtz,
          stream?.uri ?? null,
        ],
      );
    }
    // Cameras: one per video source; fall back to profile source tokens when GetVideoSources is unavailable.
    const sourceTokens = report.videoSources.length
      ? report.videoSources.map((v) => v.token)
      : [...new Set(report.profiles.map((p) => p.videoSourceToken ?? '__default__'))];
    const multi = sourceTokens.length > 1;
    for (const [i, token] of sourceTokens.entries()) {
      const forSource = report.profiles.filter((p) => (p.videoSourceToken ?? '__default__') === token && p.video);
      const main = forSource.find((p) => p.role === 'main') ?? forSource[0];
      const sub = forSource.find((p) => p.role === 'sub' && p !== main) ?? null;
      await client.query(
        `INSERT INTO cameras (device_id, channel, video_source_token, name, main_profile_token, sub_profile_token)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (device_id, video_source_token) DO UPDATE SET channel = EXCLUDED.channel,
           main_profile_token = EXCLUDED.main_profile_token, sub_profile_token = EXCLUDED.sub_profile_token`,
        [deviceId, i + 1, token, multi ? `${deviceName} — CH${i + 1}` : deviceName, main?.token ?? null, sub?.token ?? null],
      );
    }
  }

  /** Re-identify a device with stored credentials. Records failure status instead of throwing on device errors. */
  async refresh(id: string): Promise<DeviceDto> {
    const { ref, siteId } = await this.ref(id);
    const current = await this.get(id);
    const name = current.name;
    let report: DeviceProbeReport;
    try {
      report = await this.probe(siteId, ref.target.deviceServiceUrl, ref.target.credentials.username, ref.target.credentials.password, [], current.protocol, current.connectionOptions);
    } catch (err) {
      const { status, message } = statusFromError(err);
      await this.db.query('UPDATE devices SET status = $2, status_message = $3, last_probe_at = now(), updated_at = now() WHERE id = $1', [id, status, message.slice(0, 2000)]);
      await (await this.gateways.forSite(siteId)).invalidate(id).catch(() => undefined);
      throw err;
    }
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE devices SET adapter_id=$2, kind=$3, manufacturer=$4, model=$5, firmware_version=$6, serial_number=$7, hardware_id=$8,
           capabilities=$9, recording_summary=$10, status='online', status_message=$11, last_probe_at=now(), last_seen_at=now(), updated_at=now() WHERE id=$1`,
        [
          id,
          report.adapterId,
          report.kind,
          report.information.manufacturer || null,
          report.information.model || null,
          report.information.firmwareVersion || null,
          report.information.serialNumber || null,
          report.information.hardwareId || null,
          JSON.stringify(report.capabilities),
          report.recordingSummary ? JSON.stringify(report.recordingSummary) : null,
          report.warnings.length ? report.warnings.join('; ').slice(0, 2000) : null,
        ],
      );
      await this.writeProfilesAndCameras(client, id, name, report);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    await (await this.gateways.forSite(siteId)).invalidate(id).catch(() => undefined);
    this.notify(id, siteId, 'changed');
    return this.get(id);
  }

  async updateCredentials(id: string, username: string, password: string): Promise<DeviceDto> {
    const device = await this.get(id);
    // Verify before storing so a typo does not lock the device out.
    await this.probe(device.siteId, device.deviceServiceUrl, username, password, [], device.protocol, device.connectionOptions);
    await this.db.query('UPDATE device_credentials SET username_enc = $2, password_enc = $3, updated_at = now() WHERE device_id = $1', [
      id,
      this.cipher.encrypt(username),
      this.cipher.encrypt(password),
    ]);
    await (await this.gateways.forSite(device.siteId)).invalidate(id).catch(() => undefined);
    return this.refresh(id);
  }

  /** Record a health-check result. Returns true when the status changed. */
  async recordHealth(id: string, result: { ok: true; latencyMs: number } | { ok: false; status: string; message: string }): Promise<boolean> {
    if (result.ok) {
      const { rows } = await this.db.query(
        `WITH prev AS (SELECT status FROM devices WHERE id = $1)
         UPDATE devices SET last_seen_at = now(), latency_ms = $2,
           status_message = CASE WHEN devices.status <> 'online' THEN NULL ELSE devices.status_message END,
           status = 'online'
         FROM prev WHERE devices.id = $1 RETURNING prev.status AS previous`,
        [id, result.latencyMs],
      );
      return Boolean(rows[0]) && rows[0].previous !== 'online';
    }
    const { rowCount } = await this.db.query(
      "UPDATE devices SET status = $2, status_message = $3 WHERE id = $1 AND (status <> $2 OR coalesce(status_message, '') <> $3)",
      [id, result.status, result.message.slice(0, 2000)],
    );
    return Boolean(rowCount);
  }

  /** Change vendor connection settings (RTSP port, channel count) and re-identify the device. */
  async updateOptions(id: string, patch: DeviceConnectionOptions): Promise<DeviceDto> {
    const current = await this.get(id);
    const merged: DeviceConnectionOptions = { ...current.connectionOptions, ...patch };
    for (const k of Object.keys(merged) as (keyof DeviceConnectionOptions)[]) if (merged[k] === undefined || merged[k] === null) delete merged[k];
    await this.db.query('UPDATE devices SET connection_options = $2, updated_at = now() WHERE id = $1', [id, JSON.stringify(merged)]);
    // Stored stream URIs embed the RTSP port: drop them so they are rebuilt.
    await this.db.query('UPDATE media_profiles SET stream_uri = NULL WHERE device_id = $1', [id]);
    await (await this.gateways.forSite(current.siteId)).invalidate(id).catch(() => undefined);
    return this.refresh(id);
  }

  async rename(id: string, name: string): Promise<DeviceDto> {
    const { rowCount } = await this.db.query('UPDATE devices SET name = $2, updated_at = now() WHERE id = $1', [id, name]);
    if (!rowCount) throw notFound('device');
    return this.get(id);
  }

  async remove(id: string): Promise<void> {
    const device = await this.get(id);
    await this.db.query('DELETE FROM devices WHERE id = $1', [id]);
    await (await this.gateways.forSite(device.siteId)).invalidate(id).catch(() => undefined);
    this.notify(id, device.siteId, 'removed');
  }

  // ---------------- cameras ----------------

  private cameraQuery(where: string): string {
    return `SELECT cam.*, d.site_id, d.status AS device_status, d.kind AS device_kind, d.name AS device_name, d.manufacturer, d.model,
              d.capabilities, d.adapter_id, pd.capabilities AS playback_capabilities, pd.adapter_id AS playback_adapter_id,
              (SELECT json_agg(json_build_object('token', p.token, 'role', p.role, 'encoding', p.encoding, 'width', p.width, 'height', p.height, 'frameRate', p.frame_rate, 'hasPtz', p.has_ptz))
                 FROM media_profiles p WHERE p.device_id = cam.device_id AND p.token IN (cam.main_profile_token, cam.sub_profile_token)) AS profiles
            FROM cameras cam JOIN devices d ON d.id = cam.device_id
            LEFT JOIN devices pd ON pd.id = cam.playback_device_id
            ${where}`;
  }

  private rowToCamera(r: any): CameraDto {
    const profiles: any[] = r.profiles ?? [];
    const pick = (token: string | null) => profiles.find((p) => p.token === token);
    const streams: CameraDto['streams'] = [];
    for (const [role, token] of [
      ['main', r.main_profile_token],
      ['sub', r.sub_profile_token],
    ] as const) {
      const p = pick(token);
      if (token) streams.push({ role, encoding: p?.encoding ?? null, width: p?.width ?? null, height: p?.height ?? null, frameRate: p?.frameRate ?? null });
    }
    const caps = r.playback_device_id ? r.playback_capabilities : r.capabilities;
    const adapter = r.playback_device_id ? r.playback_adapter_id : r.adapter_id;
    return {
      id: r.id,
      deviceId: r.device_id,
      siteId: r.site_id,
      name: r.name,
      channel: r.channel,
      videoSourceToken: r.video_source_token,
      mainProfileToken: r.main_profile_token,
      subProfileToken: r.sub_profile_token,
      recordingToken: r.recording_token,
      playbackDeviceId: r.playback_device_id,
      playbackChannel: r.playback_channel,
      enabled: r.enabled,
      ptz: r.ptz_override ?? profiles.some((p) => p.hasPtz),
      ptzOverride: r.ptz_override ?? null,
      deviceStatus: r.device_status,
      deviceKind: r.device_kind,
      deviceName: r.device_name,
      manufacturer: r.manufacturer,
      model: r.model,
      playbackAvailable: Boolean(caps?.replay) || Boolean(caps?.vendorApi?.playback) || ['dahua-compatible', 'dahua-http', 'hikvision-isapi'].includes(adapter),
      streams,
    };
  }

  async listCameras(visible: string[] | null): Promise<CameraDto[]> {
    if (visible && !visible.length) return [];
    const { rows } = visible
      ? await this.db.query(this.cameraQuery('WHERE cam.id = ANY($1::uuid[]) ORDER BY d.name, cam.channel'), [visible])
      : await this.db.query(this.cameraQuery('ORDER BY d.name, cam.channel'));
    return rows.map((r) => this.rowToCamera(r));
  }

  async getCamera(id: string): Promise<CameraDto> {
    const { rows } = await this.db.query(this.cameraQuery('WHERE cam.id = $1'), [id]);
    if (!rows[0]) throw notFound('camera');
    return this.rowToCamera(rows[0]);
  }

  async updateCamera(
    id: string,
    patch: { name?: string | undefined; enabled?: boolean | undefined; playbackDeviceId?: string | null | undefined; playbackChannel?: number | null | undefined; recordingToken?: string | null | undefined; ptzOverride?: boolean | null | undefined },
  ): Promise<CameraDto> {
    const sets: string[] = [];
    const values: unknown[] = [];
    const add = (col: string, v: unknown) => {
      values.push(v);
      sets.push(`${col} = $${values.length}`);
    };
    if (patch.name !== undefined) add('name', patch.name);
    if (patch.enabled !== undefined) add('enabled', patch.enabled);
    if (patch.playbackDeviceId !== undefined) {
      if (patch.playbackDeviceId) await this.get(patch.playbackDeviceId);
      add('playback_device_id', patch.playbackDeviceId);
    }
    if (patch.playbackChannel !== undefined) add('playback_channel', patch.playbackChannel);
    if (patch.recordingToken !== undefined) add('recording_token', patch.recordingToken);
    if (patch.ptzOverride !== undefined) add('ptz_override', patch.ptzOverride);
    if (!sets.length) throw badRequest('nothing to update');
    values.push(id);
    const { rowCount } = await this.db.query(`UPDATE cameras SET ${sets.join(', ')} WHERE id = $${values.length}`, values);
    if (!rowCount) throw notFound('camera');
    return this.getCamera(id);
  }
}
