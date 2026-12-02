import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EMULATOR_JPEG, startOnvifEmulator, type RunningEmulator } from '@unoview/device-sdk/testing';
import type { DeviceEvent } from '@unoview/device-sdk';
import type { AlertEvent } from '../src/modules/alerts/alert-service.js';
import { ADMIN, login, startTestServer, type TestServer } from './helpers.js';

// Events -> rules -> alerts, end to end: Dahua emulator (event stream + snapshot) -> real DeviceRuntime
// -> EventService -> PostgreSQL -> REST/SSE. No hardware.

let s: TestServer;
let admin: string;
let nvr: RunningEmulator;
let cams: { id: string; channel: number; name: string }[];
let siteId: string;
let deviceId: string;
let viewerCookie: string;
let operatorCookie: string;
const captured: AlertEvent[] = [];
const PW = 'Admin@123';

const inject = (method: string, url: string, cookie?: string, payload?: unknown) =>
  s.built.app.inject({ method: method as 'GET', url, headers: { ...(cookie && { cookie }) }, ...(payload !== undefined && { payload: payload as object }) });

async function waitFor(pred: () => boolean | Promise<boolean>, ms = 6000) {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const alertsOf = async (cookie: string, qs = '') => (await inject('GET', `/api/alerts${qs}`, cookie)).json();
const emit = (code: string, index: number, action: 'Start' | 'Stop' | 'Pulse' = 'Start', data?: unknown) =>
  nvr.emitDahuaEvent({ code, action, index, ...(data !== undefined && { data }) });

beforeAll(async () => {
  s = await startTestServer({ ALERT_STREAM_HEARTBEAT_MS: '100' }, { disableEventWatch: false });
  s.built.ctx.alerts.on('alert', (e) => captured.push(e));
  admin = await login(s, ADMIN.username, ADMIN.password);
  nvr = await startOnvifEmulator({ onvif: false, vendorApi: 'dahua', kind: 'nvr', channels: 3, manufacturer: 'CP PLUS', model: 'CP-NVR', eventHeartbeatMs: 100 });
  const base = nvr.url.replace('/onvif/device_service', '/');
  const add = await inject('POST', '/api/devices', admin, { deviceServiceUrl: base, protocol: 'dahua', username: 'admin', password: PW });
  expect(add.statusCode).toBe(201);
  deviceId = add.json().device.id;
  siteId = add.json().device.siteId;
  cams = (await inject('GET', '/api/cameras', admin)).json().cameras.sort((a: any, b: any) => a.channel - b.channel);
  await inject('POST', '/api/users', admin, { username: 'alertviewer', password: 'viewer-password-1', role: 'viewer' });
  await inject('POST', '/api/users', admin, { username: 'alertop', password: 'operator-password-1', role: 'operator' });
  viewerCookie = await login(s, 'alertviewer', 'viewer-password-1');
  operatorCookie = await login(s, 'alertop', 'operator-password-1');
  const users = (await inject('GET', '/api/users', admin)).json().users;
  const viewerId = users.find((u: any) => u.username === 'alertviewer').id;
  // The viewer may watch channel 1 only.
  await inject('PUT', `/api/users/${viewerId}/permissions`, admin, { permissions: [{ cameraId: cams[0]!.id, canLive: true, canPlayback: false }] });
  await waitFor(() => nvr.dahuaEventClients() === 1); // watch started automatically when the device was added
});

afterAll(async () => {
  await nvr?.close();
  await s?.close();
});

describe('default rules', () => {
  it('seeds the four default rules for existing and new sites; person-after-hours is disabled', async () => {
    const rules = (await inject('GET', `/api/sites/${siteId}/rules`, admin)).json().rules;
    expect(rules.map((r: any) => [r.name, r.enabled, r.severity])).toEqual([
      ['Camera tampered', true, 'critical'],
      ['Person after hours', false, 'warning'],
      ['Recorder storage problem', true, 'critical'],
      ['Video lost', true, 'critical'],
    ]);
    const after = rules.find((r: any) => r.name === 'Person after hours');
    expect(after).toMatchObject({ eventKinds: ['person', 'intrusion', 'line_crossing'], objectTypes: ['Human'], schedule: { windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: '22:00', end: '06:00' }] } });

    const site = await inject('POST', '/api/sites', admin, { name: 'Second', mode: 'local' });
    const fresh = (await inject('GET', `/api/sites/${site.json().site.id}/rules`, admin)).json().rules;
    expect(fresh).toHaveLength(4);
  });
});

describe('events become alerts', () => {
  let tamperId: string;

  it('turns a device tamper event into a critical alert with the camera, a snapshot and a notifier event', async () => {
    emit('VideoBlind', 1); // index 1 = channel 2
    await waitFor(async () => (await alertsOf(admin)).alerts.length === 1);
    const { alerts } = await alertsOf(admin);
    const a = alerts[0];
    tamperId = a.id;
    expect(a).toMatchObject({ kind: 'tamper', severity: 'critical', status: 'new', count: 1, cameraId: cams[1]!.id, deviceId, hasSnapshot: true, source: 'device', ruleName: 'Camera tampered', deviceLevel: false });
    expect(a.title).toContain(cams[1]!.name);
    const snap = await inject('GET', `/api/alerts/${a.id}/snapshot`, admin);
    expect(snap.statusCode).toBe(200);
    expect(snap.headers['content-type']).toBe('image/jpeg');
    expect(String(snap.headers['cache-control'])).toContain('private');
    expect(Buffer.from(snap.rawPayload).equals(EMULATOR_JPEG)).toBe(true);
    const created = captured.filter((e) => e.type === 'created');
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ reason: 'new', notify: true, alert: { id: a.id } });
  });

  it('dedupes repeats within the cooldown: count and last_at bump, no second alert, no push', async () => {
    const before = (await inject('GET', `/api/alerts/${tamperId}`, admin)).json().alert;
    emit('VideoBlind', 1, 'Pulse');
    emit('VideoBlind', 1, 'Start');
    await waitFor(async () => (await inject('GET', `/api/alerts/${tamperId}`, admin)).json().alert.count === 3);
    const after = (await inject('GET', `/api/alerts/${tamperId}`, admin)).json().alert;
    expect(Date.parse(after.lastAt)).toBeGreaterThanOrEqual(Date.parse(before.lastAt));
    expect(after.startedAt).toBe(before.startedAt);
    expect((await alertsOf(admin)).alerts).toHaveLength(1);
    const repeats = captured.filter((e) => e.reason === 'repeat');
    expect(repeats).toHaveLength(2);
    expect(repeats.every((e) => e.type === 'updated' && !e.notify)).toBe(true);
  });

  it('keeps a resolved alert resolved when it repeats inside the cooldown; a new alert follows once the cooldown passed', async () => {
    expect((await inject('POST', `/api/alerts/${tamperId}/resolve`, admin)).json().alert.status).toBe('resolved');
    emit('VideoBlind', 1);
    await waitFor(async () => (await inject('GET', `/api/alerts/${tamperId}`, admin)).json().alert.count === 4);
    expect((await inject('GET', `/api/alerts/${tamperId}`, admin)).json().alert.status).toBe('resolved');
    // Age the alert beyond the 300 s cooldown.
    // Only last_at fresh (continuous activity) must not keep the window open: the cooldown runs from started_at.
    await s.built.ctx.db.query("UPDATE alerts SET started_at = now() - interval '10 minutes', last_at = now() WHERE id = $1", [tamperId]);
    emit('VideoBlind', 1);
    await waitFor(async () => (await alertsOf(admin)).alerts.length === 2);
    const [newest, older] = (await alertsOf(admin)).alerts;
    expect(newest.id).not.toBe(tamperId);
    expect(newest).toMatchObject({ status: 'new', count: 1 });
    expect(older.id).toBe(tamperId);
  });

  it('ignores stop events and kinds without a matching enabled rule', async () => {
    const n = (await alertsOf(admin)).alerts.length;
    emit('VideoLoss', 0, 'Stop');
    emit('VideoMotion', 0, 'Start');
    emit('SmartMotionHuman', 0, 'Start'); // person-after-hours is disabled
    await new Promise((r) => setTimeout(r, 300));
    expect((await alertsOf(admin)).alerts).toHaveLength(n);
  });

  it('drops events for channels that are not in the system', async () => {
    const n = (await alertsOf(admin)).alerts.length;
    emit('VideoLoss', 30, 'Start');
    await new Promise((r) => setTimeout(r, 300));
    expect((await alertsOf(admin)).alerts).toHaveLength(n);
  });

  it('creates an alert without a snapshot when the recorder does not answer in time (never blocks longer than the timeout)', async () => {
    const rt = s.built.runtime;
    const orig = rt.getSnapshot.bind(rt);
    s.built.ctx.events.snapshotTimeoutMs = 300;
    rt.getSnapshot = () => new Promise(() => undefined);
    const t0 = Date.now();
    try {
      emit('VideoLoss', 2, 'Start'); // channel 3
      await waitFor(async () => (await alertsOf(admin)).alerts.some((a: any) => a.kind === 'video_loss'));
    } finally {
      rt.getSnapshot = orig;
      s.built.ctx.events.snapshotTimeoutMs = 4000;
    }
    expect(Date.now() - t0).toBeLessThan(2500);
    const a = (await alertsOf(admin)).alerts.find((x: any) => x.kind === 'video_loss');
    expect(a).toMatchObject({ hasSnapshot: false, cameraId: cams[2]!.id });
    expect((await inject('GET', `/api/alerts/${a.id}/snapshot`, admin)).statusCode).toBe(404);
  });

  it('records storage events as device-level alerts without a camera', async () => {
    emit('StorageNotExist', 0, 'Start');
    await waitFor(async () => (await alertsOf(admin)).alerts.some((a: any) => a.kind === 'storage'));
    const a = (await alertsOf(admin)).alerts.find((x: any) => x.kind === 'storage');
    expect(a).toMatchObject({ cameraId: null, deviceLevel: true, deviceId, severity: 'critical' });
  });
});

describe('RBAC on alerts', () => {
  it('admin sees everything; operator sees camera alerts only; viewer only alerts of cameras they may watch live', async () => {
    const adminList = (await alertsOf(admin)).alerts;
    expect(adminList.length).toBe(4);
    const op = (await alertsOf(operatorCookie)).alerts;
    expect(op.every((a: any) => !a.deviceLevel && a.cameraId)).toBe(true);
    expect(op.length).toBe(3);
    expect((await alertsOf(viewerCookie)).alerts).toEqual([]);

    // Give the viewer ch1: raise one there.
    emit('VideoBlind', 0, 'Start');
    await waitFor(async () => (await alertsOf(viewerCookie)).alerts.length === 1);
    const v = (await alertsOf(viewerCookie)).alerts;
    expect(v[0].cameraId).toBe(cams[0]!.id);
  });

  it('hides alerts of other cameras and device-level alerts (404, not 403) including snapshot and actions', async () => {
    const hiddenCam = (await alertsOf(admin)).alerts.find((a: any) => a.cameraId === cams[1]!.id);
    const device = (await alertsOf(admin)).alerts.find((a: any) => a.deviceLevel);
    for (const a of [hiddenCam, device]) {
      expect((await inject('GET', `/api/alerts/${a.id}`, viewerCookie)).statusCode).toBe(404);
      expect((await inject('GET', `/api/alerts/${a.id}/snapshot`, viewerCookie)).statusCode).toBe(404);
      expect((await inject('POST', `/api/alerts/${a.id}/ack`, viewerCookie)).statusCode).toBe(404);
    }
    expect((await inject('GET', `/api/alerts/${device.id}`, operatorCookie)).statusCode).toBe(404);
    expect((await inject('GET', `/api/alerts/${hiddenCam.id}`, operatorCookie)).statusCode).toBe(200);
  });

  it('requires authentication and admin for rules', async () => {
    expect((await inject('GET', '/api/alerts')).statusCode).toBe(401);
    expect((await inject('GET', '/api/alerts/summary')).statusCode).toBe(401);
    expect((await inject('GET', '/api/alerts/stream')).statusCode).toBe(401);
    for (const c of [viewerCookie, operatorCookie]) {
      expect((await inject('GET', `/api/sites/${siteId}/rules`, c)).statusCode).toBe(403);
      expect((await inject('POST', `/api/sites/${siteId}/rules`, c, { name: 'x', eventKinds: ['motion'] })).statusCode).toBe(403);
    }
  });

  it('summary counts are permission-filtered', async () => {
    const a = (await inject('GET', '/api/alerts/summary', admin)).json();
    expect(a.total).toBe(5);
    expect(a.bySeverity).toEqual({ info: 0, warning: 0, critical: 5 });
    expect(a.byStatus.new + a.byStatus.acknowledged + a.byStatus.resolved).toBe(5);
    expect(a.unresolved).toBe(a.byStatus.new + a.byStatus.acknowledged);
    expect((await inject('GET', '/api/alerts/summary', viewerCookie)).json().total).toBe(1);
  });
});

describe('listing, filters, pagination, acknowledge/resolve', () => {
  it('filters by camera, severity, status and time', async () => {
    expect((await alertsOf(admin, `?cameraId=${cams[0]!.id}`)).alerts).toHaveLength(1);
    expect((await alertsOf(admin, '?severity=info')).alerts).toHaveLength(0);
    expect((await alertsOf(admin, '?severity=critical&status=resolved')).alerts).toHaveLength(1);
    // 5 alerts exist; the cooldown test aged one alert's started_at by 10 minutes, so 4 fall inside the last minute.
    expect((await alertsOf(admin, `?siteId=${siteId}`)).alerts.length).toBe(5);
    expect((await alertsOf(admin, `?siteId=${siteId}&from=${new Date(Date.now() - 60_000).toISOString()}`)).alerts.length).toBe(4);
    expect((await alertsOf(admin, `?to=${new Date(Date.now() - 3600_000).toISOString()}`)).alerts).toHaveLength(0);
    expect((await inject('GET', '/api/alerts?severity=bogus', admin)).statusCode).toBe(400);
  });

  it('paginates by started_at descending with a stable cursor', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const r: any = await alertsOf(admin, `?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      expect(r.alerts.length).toBeLessThanOrEqual(2);
      seen.push(...r.alerts.map((a: any) => a.id));
      cursor = r.nextCursor;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(new Set(seen).size).toBe(5);
    const all = (await alertsOf(admin)).alerts;
    expect(seen).toEqual(all.map((a: any) => a.id));
    const times = all.map((a: any) => Date.parse(a.startedAt));
    expect([...times].sort((x, y) => y - x)).toEqual(times);
    expect((await inject('GET', '/api/alerts?cursor=garbage', admin)).statusCode).toBe(409);
  });

  it('acknowledges then resolves, recording who and auditing it; ack is idempotent', async () => {
    const target = (await alertsOf(admin, '?status=new')).alerts.find((a: any) => a.cameraId === cams[1]!.id);
    const ack = (await inject('POST', `/api/alerts/${target.id}/ack`, admin)).json().alert;
    expect(ack).toMatchObject({ status: 'acknowledged', acknowledgedBy: 'admin' });
    expect(ack.acknowledgedAt).toBeTruthy();
    const again = (await inject('POST', `/api/alerts/${target.id}/ack`, admin)).json().alert;
    expect(again.acknowledgedAt).toBe(ack.acknowledgedAt);
    const res = (await inject('POST', `/api/alerts/${target.id}/resolve`, admin)).json().alert;
    expect(res).toMatchObject({ status: 'resolved', resolvedBy: 'admin' });
    const { rows } = await s.built.ctx.db.query("SELECT action FROM audit_log WHERE target = $1 AND action LIKE 'alert.%' ORDER BY id", [target.id]);
    expect(rows.map((r) => r.action)).toEqual(['alert.ack', 'alert.ack', 'alert.resolve']);
    // The viewer may act on alerts they can see.
    const mine = (await alertsOf(viewerCookie)).alerts[0];
    expect((await inject('POST', `/api/alerts/${mine.id}/ack`, viewerCookie)).json().alert.status).toBe('acknowledged');
  });
});

describe('rules API', () => {
  let ruleId: string;

  it('validates and persists a rule including analytics geometry', async () => {
    const bad = [
      { name: '', eventKinds: ['motion'] },
      { name: 'x', eventKinds: [] },
      { name: 'x', eventKinds: ['nonsense'] },
      { name: 'x', eventKinds: ['motion'], schedule: { timezone: 'Mars/Base', windows: [] } },
      { name: 'x', eventKinds: ['motion'], schedule: { windows: [{ days: [7], start: '22:00', end: '06:00' }] } },
      { name: 'x', eventKinds: ['motion'], schedule: { windows: [{ days: [1], start: '25:00', end: '06:00' }] } },
      { name: 'x', eventKinds: ['motion'], severity: 'catastrophic' },
      { name: 'x', eventKinds: ['motion'], cameraIds: ['00000000-0000-0000-0000-0000000000ff'] },
      { name: 'x', source: 'analytics', eventKinds: ['intrusion'], geometry: { zone: [[0, 0], [2, 0], [0, 1]] } },
    ];
    for (const b of bad) expect((await inject('POST', `/api/sites/${siteId}/rules`, admin, b)).statusCode, JSON.stringify(b)).toBe(400);

    const res = await inject('POST', `/api/sites/${siteId}/rules`, admin, {
      name: 'Yard intrusion',
      source: 'analytics',
      eventKinds: ['intrusion'],
      objectTypes: ['Human'],
      cameraIds: [cams[0]!.id],
      geometry: { zone: [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9]], line: { a: [0, 0.5], b: [1, 0.5], direction: 'a_to_b' } },
      minDwellSec: 5,
      schedule: { timezone: 'Asia/Kolkata', windows: [{ days: [1, 2], start: '20:00', end: '05:00' }] },
      severity: 'warning',
      cooldownSec: 60,
    });
    expect(res.statusCode).toBe(201);
    ruleId = res.json().rule.id;
    expect(res.json().rule).toMatchObject({ source: 'analytics', minDwellSec: 5, cooldownSec: 60, notify: true, enabled: true, geometry: { line: { direction: 'a_to_b' } } });
  });

  it('patches, reads and deletes; deleting keeps the alert history', async () => {
    const patched = await inject('PATCH', `/api/sites/${siteId}/rules/${ruleId}`, admin, { enabled: false, cooldownSec: 30 });
    expect(patched.json().rule).toMatchObject({ enabled: false, cooldownSec: 30, name: 'Yard intrusion' });
    expect((await inject('PATCH', `/api/sites/${siteId}/rules/${ruleId}`, admin, {})).statusCode).toBe(400);
    expect((await inject('GET', `/api/sites/${siteId}/rules/${ruleId}`, admin)).json().rule.enabled).toBe(false);
    expect((await inject('DELETE', `/api/sites/${siteId}/rules/${ruleId}`, admin)).statusCode).toBe(200);
    expect((await inject('GET', `/api/sites/${siteId}/rules/${ruleId}`, admin)).statusCode).toBe(404);
  });

  it('a new device rule takes effect immediately (cache invalidated), honours cooldown 0 and the camera filter', async () => {
    const r = (await inject('POST', `/api/sites/${siteId}/rules`, admin, { name: 'Any motion ch1', eventKinds: ['motion'], cameraIds: [cams[0]!.id], severity: 'info', cooldownSec: 0 })).json().rule;
    const n = (await alertsOf(admin)).alerts.length;
    emit('VideoMotion', 0);
    emit('VideoMotion', 0);
    emit('VideoMotion', 1); // other camera: filtered out
    await waitFor(async () => (await alertsOf(admin)).alerts.length === n + 2);
    await new Promise((res) => setTimeout(res, 200));
    const list = (await alertsOf(admin)).alerts;
    expect(list.length).toBe(n + 2);
    expect(list.filter((a: any) => a.ruleId === r.id).every((a: any) => a.count === 1 && a.severity === 'info')).toBe(true);
  });
});

describe('SSE stream', () => {
  const open = async (cookie: string) => {
    const addr = s.built.app.server.address() as { port: number };
    const events: { name: string; data: any }[] = [];
    let raw = '';
    let comments = 0;
    let ended = false;
    const req = http.get({ host: '127.0.0.1', port: addr.port, path: '/api/alerts/stream', headers: { cookie } });
    const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
      req.on('response', resolve);
      req.on('error', reject);
    });
    res.on('data', (c: Buffer) => {
      raw += c.toString();
      let i;
      while ((i = raw.indexOf('\n\n')) >= 0) {
        const block = raw.slice(0, i);
        raw = raw.slice(i + 2);
        if (block.startsWith(':') && block.includes('hb')) comments++;
        const name = /^event: (.+)$/m.exec(block)?.[1];
        const data = /^data: (.+)$/m.exec(block)?.[1];
        if (name && data) events.push({ name, data: JSON.parse(data) });
      }
    });
    res.on('close', () => (ended = true));
    return { res, req, events, comments: () => comments, ended: () => ended };
  };

  beforeAll(async () => {
    await s.built.app.listen({ host: '127.0.0.1', port: 0 });
  });

  it('streams alert.created / alert.updated, heartbeats, and filters by permission', async () => {
    const adminStream = await open(admin);
    const viewerStream = await open(viewerCookie);
    expect(adminStream.res.statusCode).toBe(200);
    expect(String(adminStream.res.headers['content-type'])).toContain('text/event-stream');
    await waitFor(() => adminStream.comments() >= 1 && viewerStream.comments() >= 1);

    emit('VideoLoss', 1, 'Start'); // channel 2: admin only (viewer holds channel 1)
    await waitFor(() => adminStream.events.some((e) => e.name === 'alert.created' && e.data.alert.kind === 'video_loss'));
    emit('VideoLoss', 0, 'Start'); // channel 1: both
    await waitFor(() => viewerStream.events.some((e) => e.name === 'alert.created'));
    emit('VideoLoss', 0, 'Pulse');
    await waitFor(() => viewerStream.events.some((e) => e.name === 'alert.updated' && e.data.reason === 'repeat'));
    emit('StorageNotExist', 0, 'Start'); // device-level: admin only
    await new Promise((r) => setTimeout(r, 300));

    expect(viewerStream.events.every((e) => e.data.alert.cameraId === cams[0]!.id)).toBe(true);
    expect(viewerStream.events.some((e) => e.data.alert.deviceLevel)).toBe(false);
    expect(adminStream.events.some((e) => e.data.alert.cameraId === cams[1]!.id)).toBe(true);
    adminStream.req.destroy();
    viewerStream.req.destroy();
  });

  it('closes on logout and when the session expires', async () => {
    const c1 = await login(s, 'alertop', 'operator-password-1');
    const st1 = await open(c1);
    await inject('POST', '/api/auth/logout', c1);
    await waitFor(() => st1.ended());

    const c2 = await login(s, 'alertop', 'operator-password-1');
    const st2 = await open(c2);
    await s.built.ctx.db.query("UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = (SELECT id FROM users WHERE username = 'alertop') AND expires_at > now() AND token_hash <> ''");
    await waitFor(() => st2.ended());
    expect((await inject('GET', '/api/auth/me', c2)).statusCode).toBe(401);
  });
});

describe('ingest safety and retention', () => {
  it('ignores an edge-reported event for a device of another site', async () => {
    const other = (await inject('POST', '/api/sites', admin, { name: 'Elsewhere', mode: 'edge' })).json().site.id;
    const n = (await alertsOf(admin)).alerts.length;
    const ev: DeviceEvent = { deviceKey: deviceId, channel: 1, code: 'VideoBlind', kind: 'tamper', action: 'start', at: new Date().toISOString(), source: 'device' };
    await s.built.ctx.events.process(ev, { siteId: other });
    expect((await alertsOf(admin)).alerts).toHaveLength(n);
  });

  it('analytics events carrying a rule id raise alerts through that rule, with their own frame', async () => {
    const rule = (await inject('POST', `/api/sites/${siteId}/rules`, admin, { name: 'Line ch3', source: 'analytics', eventKinds: ['line_crossing'], objectTypes: ['Human'], cameraIds: [cams[2]!.id], severity: 'warning' })).json().rule;
    const ev: DeviceEvent = {
      deviceKey: deviceId,
      channel: 3,
      code: 'line_crossing',
      kind: 'line_crossing',
      action: 'pulse',
      at: new Date().toISOString(),
      source: 'analytics',
      objectType: 'Human',
      ruleId: rule.id,
      snapshotBase64: EMULATOR_JPEG.toString('base64'),
    };
    await s.built.ctx.events.process(ev);
    const a = (await alertsOf(admin)).alerts.find((x: any) => x.ruleId === rule.id);
    expect(a).toMatchObject({ source: 'analytics', kind: 'line_crossing', severity: 'warning', hasSnapshot: true, cameraId: cams[2]!.id });
    // Non-JPEG frames are not stored.
    await s.built.ctx.events.process({ ...ev, ruleId: rule.id, objectType: 'Human', snapshotBase64: Buffer.from('not a jpeg').toString('base64') });
    expect((await alertsOf(admin)).alerts.filter((x: any) => x.ruleId === rule.id)).toHaveLength(1);
  });

  it('retention deletes alerts older than the configured days, snapshots included', async () => {
    const db = s.built.ctx.db;
    const fresh = (await alertsOf(admin)).alerts.length;
    const ins = await db.query(
      "INSERT INTO alerts (site_id, kind, severity, title, snapshot, started_at, last_at, device_level) VALUES ($1,'tamper','critical','old',$2, now() - interval '40 days', now() - interval '40 days', true) RETURNING id",
      [siteId, EMULATOR_JPEG],
    );
    expect((await s.built.ctx.alerts.purgeOlderThan(s.built.ctx.config.ALERT_RETENTION_DAYS)) >= 1).toBe(true);
    expect((await db.query('SELECT 1 FROM alerts WHERE id = $1', [ins.rows[0].id])).rowCount).toBe(0);
    expect((await alertsOf(admin)).alerts).toHaveLength(fresh);
  });
});

describe('event watch lifecycle', () => {
  it('stops retrying after rejected credentials, then resumes when an admin supplies new ones; removal stops the watch', async () => {
    const attaches = () => nvr.requests.filter((r) => r.action.includes('eventManager')).length;
    nvr.config.password = 'Rotated-1!';
    nvr.dropDahuaEventStreams();
    await waitFor(async () => (await inject('GET', '/api/alerts/watchers', admin)).json().watchers.some((w: any) => w.state === 'auth_failed'), 9000);
    const settled = attaches();
    await new Promise((r) => setTimeout(r, 3500)); // longer than the first backoff step: a retry would show up
    expect(attaches()).toBe(settled);
    expect(nvr.dahuaEventClients()).toBe(0);

    const upd = await inject('PUT', `/api/devices/${deviceId}/credentials`, admin, { username: 'admin', password: 'Rotated-1!' });
    expect(upd.statusCode).toBe(200);
    await waitFor(() => nvr.dahuaEventClients() === 1);

    expect((await inject('DELETE', `/api/devices/${deviceId}`, admin)).statusCode).toBe(200);
    await waitFor(() => nvr.dahuaEventClients() === 0);
  });
});
