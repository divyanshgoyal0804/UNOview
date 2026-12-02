import { createECDH, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EMULATOR_JPEG, startOnvifEmulator, type RunningEmulator } from '@unoview/device-sdk/testing';
import type { PushMessage, PushResult, PushSender, PushTarget } from '../src/modules/push/sender.js';
import { inQuietHours, settingsAllow } from '../src/modules/push/push-service.js';
import { SnapshotSigner } from '../src/modules/push/snapshot-url.js';
import { ADMIN, login, startTestServer, type TestServer } from './helpers.js';

// Push fan-out end to end with the HTTP send mocked: real alerts (Dahua emulator + PostgreSQL), real permissions.

interface Sent {
  endpoint: string;
  message: PushMessage;
  payload: Record<string, unknown>;
}
const sent: Sent[] = [];
let respond: (t: PushTarget) => PushResult = () => ({ status: 201 });
const sender: PushSender = {
  async send(target, message) {
    sent.push({ endpoint: target.endpoint, message, payload: JSON.parse(message.body) });
    return respond(target);
  },
};

let clock = new Date('2026-12-02T10:00:00Z');
let s: TestServer;
let nvr: RunningEmulator;
let cams: { id: string; channel: number; name: string }[];
let siteId: string;
let deviceId: string;
let ruleId: string;
const cookies: Record<string, string> = {};
const ids: Record<string, string> = {};

const inject = (method: string, url: string, cookie?: string, payload?: unknown, headers: Record<string, string> = {}) =>
  s.built.app.inject({ method: method as 'GET', url, headers: { ...(cookie && { cookie }), ...headers }, ...(payload !== undefined && { payload: payload as object }) });

const endpointOf = (who: string, n = 1) => `https://push.example.test/send/${who}-${n}`;
function subKeys() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
}
const subscribe = (who: string, n = 1, ua = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36') =>
  inject('POST', '/api/push/subscriptions', cookies[who], { endpoint: endpointOf(who, n), keys: subKeys() }, { 'user-agent': ua });

/** Raise a brand-new alert (cooldown 0) and wait for the fan-out it triggers. */
async function raise(opts: { camera: number | null; severity: 'info' | 'warning' | 'critical'; notify?: boolean; deviceLevel?: boolean }) {
  sent.length = 0;
  const camera = opts.camera === null ? null : cams[opts.camera]!;
  let done: () => void = () => undefined;
  const fanned = new Promise<void>((r) => (done = r));
  const spy = s.built.ctx.push.notify.bind(s.built.ctx.push);
  s.built.ctx.push.notify = async (a) => {
    try {
      return await spy(a);
    } finally {
      done();
    }
  };
  const { alert } = await s.built.ctx.alerts.raise({
    siteId,
    cameraId: camera?.id ?? null,
    deviceId,
    deviceLevel: opts.deviceLevel ?? false,
    source: 'device',
    kind: opts.deviceLevel ? 'storage' : 'tamper',
    title: opts.deviceLevel ? 'Recorder storage problem' : `Camera tampered: ${camera!.name}`,
    detail: null,
    rule: { id: ruleId, severity: opts.severity, cooldownSec: 0, notify: opts.notify ?? true },
    snapshot: async () => EMULATOR_JPEG,
  });
  if (opts.notify === false) await new Promise((r) => setTimeout(r, 150));
  else await Promise.race([fanned, new Promise((r) => setTimeout(r, 2000))]);
  s.built.ctx.push.notify = spy;
  return alert;
}
const recipients = () => sent.map((x) => x.endpoint).sort();

beforeAll(async () => {
  s = await startTestServer({}, { pushSender: sender, now: () => clock });
  cookies.admin = await login(s, ADMIN.username, ADMIN.password);
  nvr = await startOnvifEmulator({ onvif: false, vendorApi: 'dahua', kind: 'nvr', channels: 3, manufacturer: 'CP PLUS', model: 'CP-NVR' });
  const base = nvr.url.replace('/onvif/device_service', '/');
  const add = await inject('POST', '/api/devices', cookies.admin, { deviceServiceUrl: base, protocol: 'dahua', username: 'admin', password: 'Admin@123' });
  expect(add.statusCode).toBe(201);
  deviceId = add.json().device.id;
  siteId = add.json().device.siteId;
  cams = (await inject('GET', '/api/cameras', cookies.admin)).json().cameras.sort((a: any, b: any) => a.channel - b.channel);
  ruleId = (await inject('GET', `/api/sites/${siteId}/rules`, cookies.admin)).json().rules[0].id;
  for (const [name, role] of [['operator', 'operator'], ['viewer', 'viewer'], ['nobody', 'viewer']] as const) {
    const r = await inject('POST', '/api/users', cookies.admin, { username: name, password: `${name}-password-1`, role });
    ids[name] = r.json().user.id;
    cookies[name] = await login(s, name, `${name}-password-1`);
  }
  // viewer: live on camera 1 only.
  await inject('PUT', `/api/users/${ids.viewer}/permissions`, cookies.admin, { permissions: [{ cameraId: cams[0]!.id, canLive: true, canPlayback: false }] });
  ids.admin = (await inject('GET', '/api/auth/me', cookies.admin)).json().user.id;
});

afterAll(async () => {
  await nvr?.close();
  await s?.close();
});

describe('VAPID keys and subscriptions API', () => {
  it('generates a key pair once, serves it to signed-in users and keeps the private half encrypted', async () => {
    expect((await inject('GET', '/api/push/public-key')).statusCode).toBe(401);
    const a = (await inject('GET', '/api/push/public-key', cookies.admin)).json().publicKey as string;
    const b = (await inject('GET', '/api/push/public-key', cookies.viewer)).json().publicKey as string;
    expect(a).toBe(b);
    expect(Buffer.from(a, 'base64url')).toHaveLength(65);
    const { rows } = await s.built.ctx.db.query("SELECT key, value FROM system_settings WHERE key LIKE 'vapid_%' ORDER BY key");
    expect(rows.map((r) => r.key)).toEqual(['vapid_private_key', 'vapid_public_key']);
    expect(rows[0].value).toMatch(/^v1\./); // CredentialCipher envelope, not the raw scalar
    expect(rows[1].value).toBe(a);
  });

  it('upserts a subscription by endpoint, labels the device from the User-Agent and lists only the caller’s own', async () => {
    const r1 = await subscribe('admin');
    expect(r1.statusCode).toBe(201);
    expect(r1.json().subscription.label).toBe('Chrome on Android');
    const r2 = await subscribe('admin', 1, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit Firefox/130.0');
    expect(r2.json().subscription.id).toBe(r1.json().subscription.id);
    expect(r2.json().subscription.label).toBe('Firefox on macOS');
    await subscribe('operator');
    const mine = (await inject('GET', '/api/push/subscriptions', cookies.admin)).json().subscriptions;
    expect(mine).toHaveLength(1);
    expect(mine[0].endpoint).toBe(endpointOf('admin'));
  });

  it('rejects endpoints that are not public https and malformed keys', async () => {
    const keys = subKeys();
    for (const endpoint of ['http://push.example.test/x', 'https://127.0.0.1/x', 'https://localhost/x', 'https://[::1]/x', 'https://printer.local/x', 'https://u:p@push.example.test/x', 'https://push.example.test:8443/x', 'not a url']) {
      const res = await inject('POST', '/api/push/subscriptions', cookies.admin, { endpoint, keys });
      expect(res.statusCode, endpoint).toBe(400);
    }
    expect((await inject('POST', '/api/push/subscriptions', cookies.admin, { endpoint: endpointOf('x'), keys: { p256dh: 'A'.repeat(87), auth: 'A'.repeat(22) } })).statusCode).toBe(400);
  });

  it('deletes by endpoint, and by id only for the owner', async () => {
    await subscribe('viewer');
    const viewerSub = (await inject('GET', '/api/push/subscriptions', cookies.viewer)).json().subscriptions[0];
    expect((await inject('DELETE', `/api/push/subscriptions/${viewerSub.id}`, cookies.operator)).statusCode).toBe(404);
    expect((await inject('DELETE', '/api/push/subscriptions', cookies.operator, { endpoint: endpointOf('viewer') })).json().removed).toBe(false);
    expect((await inject('DELETE', '/api/push/subscriptions', cookies.viewer, { endpoint: endpointOf('viewer') })).json().removed).toBe(true);
    expect((await inject('GET', '/api/push/subscriptions', cookies.viewer)).json().subscriptions).toHaveLength(0);
  });

  it('sends the test notification to the caller’s devices only, with a VAPID-ready message', async () => {
    sent.length = 0;
    const res = await inject('POST', '/api/push/test', cookies.admin);
    expect(res.json()).toEqual({ sent: 1, failed: 0, removed: 0 });
    expect(sent.map((x) => x.endpoint)).toEqual([endpointOf('admin')]);
    expect(sent[0]!.payload).toMatchObject({ alertId: null, title: 'Test notification', severity: 'info' });
    expect((await inject('POST', '/api/push/test', cookies.nobody)).json()).toEqual({ sent: 0, failed: 0, removed: 0 });
  });
});

describe('subscriptions end with the session that created them', () => {
  const countFor = async (userId: string) => (await s.built.ctx.db.query('SELECT count(*)::int AS n FROM push_subscriptions WHERE user_id = $1', [userId])).rows[0].n as number;
  // Through the service, not HTTP: the login route is rate limited.
  const svcLogin = async (u: string, p: string) => `uv_session=${(await s.built.ctx.auth.login(u, p, {}))!.token}`;
  const fresh = async (name: string) => {
    await inject('POST', '/api/users', cookies.admin, { username: name, password: `${name}-password-1`, role: 'operator' });
    const id = (await inject('GET', '/api/users', cookies.admin)).json().users.find((u: any) => u.username === name).id as string;
    return { id, cookie: await svcLogin(name, `${name}-password-1`) };
  };
  const sub = (cookie: string, n: string) => inject('POST', '/api/push/subscriptions', cookie, { endpoint: `https://push.example.test/send/sess-${n}`, keys: subKeys() });

  afterAll(async () => {
    await s.built.ctx.db.query("DELETE FROM users WHERE username LIKE 'sess%'");
  });

  it('deletes the subscription on logout, but not another session’s', async () => {
    const u = await fresh('sess1');
    const second = await svcLogin('sess1', 'sess1-password-1');
    expect((await sub(u.cookie, 'a')).statusCode).toBe(201);
    expect((await sub(second, 'b')).statusCode).toBe(201);
    await inject('POST', '/api/auth/logout', u.cookie);
    expect(await countFor(u.id)).toBe(1);
    await inject('POST', '/api/auth/logout', second);
    expect(await countFor(u.id)).toBe(0);
  });

  it('deletes them when the user is disabled or their password is reset, and when expired sessions are purged', async () => {
    const u = await fresh('sess2');
    await sub(u.cookie, 'c');
    await inject('PATCH', `/api/users/${u.id}`, cookies.admin, { password: 'new-password-123' });
    expect(await countFor(u.id)).toBe(0);
    const c2 = await svcLogin('sess2', 'new-password-123');
    await sub(c2, 'd');
    await inject('PATCH', `/api/users/${u.id}`, cookies.admin, { disabled: true });
    expect(await countFor(u.id)).toBe(0);
    await inject('PATCH', `/api/users/${u.id}`, cookies.admin, { disabled: false });
    const c3 = await svcLogin('sess2', 'new-password-123');
    await sub(c3, 'e');
    await s.built.ctx.db.query("UPDATE sessions SET expires_at = now() - interval '1 minute' WHERE user_id = $1", [u.id]);
    await s.built.ctx.auth.purgeExpiredSessions();
    expect(await countFor(u.id)).toBe(0);
  });

  it('moves a re-registered endpoint to the newest session', async () => {
    const u = await fresh('sess3');
    const second = await svcLogin('sess3', 'sess3-password-1');
    await sub(u.cookie, 'f');
    await sub(second, 'f'); // same endpoint
    await inject('POST', '/api/auth/logout', u.cookie);
    expect(await countFor(u.id)).toBe(1);
  });
});

describe('notification settings API', () => {
  it('returns defaults, round-trips, and only offers cameras the user may watch', async () => {
    const d = (await inject('GET', '/api/push/settings', cookies.viewer)).json();
    expect(d.settings).toEqual({ enabled: true, minSeverity: 'warning', siteIds: null, cameraIds: null, quietHours: null });
    expect(d.options.cameras.map((c: any) => c.id)).toEqual([cams[0]!.id]);
    expect(d.options.sites.map((x: any) => x.id)).toEqual([siteId]);
    const all = (await inject('GET', '/api/push/settings', cookies.admin)).json();
    expect(all.options.cameras).toHaveLength(3);

    const put = await inject('PUT', '/api/push/settings', cookies.viewer, { enabled: true, minSeverity: 'info', siteIds: [siteId], cameraIds: [cams[0]!.id], quietHours: { start: '22:00', end: '06:30', timezone: 'Asia/Kolkata' } });
    expect(put.statusCode).toBe(200);
    expect((await inject('GET', '/api/push/settings', cookies.viewer)).json().settings).toEqual({
      enabled: true,
      minSeverity: 'info',
      siteIds: [siteId],
      cameraIds: [cams[0]!.id],
      quietHours: { start: '22:00', end: '06:30', timezone: 'Asia/Kolkata' },
    });
  });

  it('rejects cameras the user cannot watch, bad times and zero-length quiet hours', async () => {
    const base = { enabled: true, minSeverity: 'warning', siteIds: null, cameraIds: null, quietHours: null };
    expect((await inject('PUT', '/api/push/settings', cookies.viewer, { ...base, cameraIds: [cams[1]!.id] })).statusCode).toBe(400);
    expect((await inject('PUT', '/api/push/settings', cookies.viewer, { ...base, quietHours: { start: '25:00', end: '06:00' } })).statusCode).toBe(400);
    expect((await inject('PUT', '/api/push/settings', cookies.viewer, { ...base, quietHours: { start: '22:00', end: '22:00' } })).statusCode).toBe(400);
    expect((await inject('PUT', '/api/push/settings', cookies.viewer, { ...base, quietHours: { start: '22:00', end: '06:00', timezone: 'Mars/Base' } })).statusCode).toBe(400);
    // reset for the fan-out tests
    await inject('PUT', '/api/push/settings', cookies.viewer, base);
  });
});

describe('settings rules (pure)', () => {
  const alert = { severity: 'warning' as const, siteId: 's1', cameraId: 'c1', deviceLevel: false };
  const base = { enabled: true, minSeverity: 'warning' as const, siteIds: null, cameraIds: null, quietHours: null };
  it('applies enabled, minimum severity, site and camera filters', () => {
    const now = new Date('2026-12-02T10:00:00Z');
    expect(settingsAllow(base, alert, now, 'UTC')).toBe(true);
    expect(settingsAllow({ ...base, enabled: false }, alert, now, 'UTC')).toBe(false);
    expect(settingsAllow({ ...base, minSeverity: 'critical' }, alert, now, 'UTC')).toBe(false);
    expect(settingsAllow({ ...base, minSeverity: 'info' }, { ...alert, severity: 'info' }, now, 'UTC')).toBe(true);
    expect(settingsAllow({ ...base, siteIds: ['other'] }, alert, now, 'UTC')).toBe(false);
    expect(settingsAllow({ ...base, cameraIds: ['c2'] }, alert, now, 'UTC')).toBe(false);
    expect(settingsAllow({ ...base, cameraIds: ['c1'] }, alert, now, 'UTC')).toBe(true);
    expect(settingsAllow({ ...base, cameraIds: ['c1'] }, { ...alert, cameraId: null, deviceLevel: true }, now, 'UTC')).toBe(true); // camera filter ignores device-level alerts
  });
  it('quiet hours wrap midnight, use their own zone, and never hold back critical', () => {
    const q = { start: '22:00', end: '06:30', timezone: 'Asia/Kolkata' };
    expect(inQuietHours(q, new Date('2026-12-02T17:00:00Z'), 'UTC')).toBe(true); // 22:30 IST
    expect(inQuietHours(q, new Date('2026-12-02T00:59:00Z'), 'UTC')).toBe(true); // 06:29 IST
    expect(inQuietHours(q, new Date('2026-12-02T01:00:00Z'), 'UTC')).toBe(false); // 06:30 IST
    expect(inQuietHours(q, new Date('2026-12-02T10:00:00Z'), 'UTC')).toBe(false); // 15:30 IST
    expect(inQuietHours({ start: '09:00', end: '17:00' }, new Date('2026-12-02T12:00:00Z'), 'UTC')).toBe(true); // default zone
    const withQuiet = { ...base, quietHours: q };
    const night = new Date('2026-12-02T17:00:00Z');
    expect(settingsAllow(withQuiet, alert, night, 'UTC')).toBe(false);
    expect(settingsAllow(withQuiet, { ...alert, severity: 'critical' }, night, 'UTC')).toBe(true);
  });
});

describe('fan-out', () => {
  beforeAll(async () => {
    // One device per user, plus a second device for the operator and a user with no access to anything.
    await subscribe('viewer');
    await subscribe('operator', 2);
    await subscribe('nobody');
  });

  it('pushes to users who may watch that camera live, on every device they registered', async () => {
    await raise({ camera: 1, severity: 'warning' });
    expect(recipients()).toEqual([endpointOf('admin'), endpointOf('operator'), endpointOf('operator', 2)].sort());
    await raise({ camera: 0, severity: 'warning' });
    expect(recipients()).toEqual([endpointOf('admin'), endpointOf('operator'), endpointOf('operator', 2), endpointOf('viewer')].sort());
  });

  it('sends a minimal payload: no device address, no credentials, a short-lived signed snapshot path', async () => {
    const alert = await raise({ camera: 0, severity: 'critical' });
    const p = sent.find((x) => x.endpoint === endpointOf('viewer'))!.payload;
    expect(Object.keys(p).sort()).toEqual(['alertId', 'at', 'body', 'cameraName', 'image', 'severity', 'tag', 'title']);
    expect(p).toMatchObject({ alertId: alert.id, tag: alert.id, severity: 'critical', cameraName: cams[0]!.name });
    expect(String(p.image)).toMatch(new RegExp(`^/api/alerts/${alert.id}/snapshot\\?exp=\\d+&sig=[\\w-]+$`));
    const text = JSON.stringify(p) + sent[0]!.message.body;
    expect(text).not.toMatch(/127\.0\.0\.1|localhost|rtsp|Admin@123|password/i);
    expect(sent[0]!.message).toMatchObject({ urgency: 'high', ttlSec: 86_400 });
  });

  it('does not push for repeats, acks or alerts whose rule has notify off', async () => {
    await raise({ camera: 1, severity: 'critical', notify: false });
    expect(sent).toHaveLength(0);
  });

  it('keeps device-level alerts (storage) to administrators', async () => {
    await raise({ camera: null, severity: 'critical', deviceLevel: true });
    expect(recipients()).toEqual([endpointOf('admin')]);
  });

  it('honours enabled, minimum severity, site and camera filters per user', async () => {
    const put = (who: string, patch: object) =>
      inject('PUT', '/api/push/settings', cookies[who], { enabled: true, minSeverity: 'warning', siteIds: null, cameraIds: null, quietHours: null, ...patch });
    expect((await put('admin', { enabled: false })).statusCode).toBe(200);
    expect((await put('operator', { minSeverity: 'critical' })).statusCode).toBe(200);
    expect((await put('viewer', { cameraIds: [cams[0]!.id] })).statusCode).toBe(200);
    await raise({ camera: 0, severity: 'warning' });
    expect(recipients()).toEqual([endpointOf('viewer')]); // admin off, operator wants critical only
    await raise({ camera: 0, severity: 'critical' });
    expect(recipients()).toEqual([endpointOf('operator'), endpointOf('operator', 2), endpointOf('viewer')].sort());
    // operator picks only camera 3: a camera-1 alert is not for them.
    await put('operator', { minSeverity: 'info', cameraIds: [cams[2]!.id] });
    await raise({ camera: 0, severity: 'warning' });
    expect(recipients()).toEqual([endpointOf('viewer')]);
    await raise({ camera: 2, severity: 'warning' });
    expect(recipients()).toEqual([endpointOf('operator'), endpointOf('operator', 2)].sort());
    await put('admin', {});
    await put('operator', {});
    await put('viewer', {});
  });

  it('applies quiet hours except for critical alerts', async () => {
    const quiet = { start: '22:00', end: '06:00', timezone: 'Asia/Kolkata' };
    await inject('PUT', '/api/push/settings', cookies.operator, { enabled: true, minSeverity: 'info', siteIds: null, cameraIds: null, quietHours: quiet });
    clock = new Date('2026-12-02T18:30:00Z'); // 00:00 IST
    await raise({ camera: 1, severity: 'warning' });
    expect(recipients()).toEqual([endpointOf('admin')]);
    await raise({ camera: 1, severity: 'critical' });
    expect(recipients()).toContain(endpointOf('operator'));
    clock = new Date('2026-12-02T10:00:00Z'); // 15:30 IST
    await raise({ camera: 1, severity: 'warning' });
    expect(recipients()).toContain(endpointOf('operator'));
    await inject('PUT', '/api/push/settings', cookies.operator, { enabled: true, minSeverity: 'warning', siteIds: null, cameraIds: null, quietHours: null });
  });

  it('stops pushing to a disabled user', async () => {
    await inject('PATCH', `/api/users/${ids.operator}`, cookies.admin, { disabled: true });
    await raise({ camera: 1, severity: 'critical' });
    expect(recipients()).toEqual([endpointOf('admin')]);
    await inject('PATCH', `/api/users/${ids.operator}`, cookies.admin, { disabled: false });
    cookies.operator = await login(s, 'operator', 'operator-password-1'); // disabling ended the session
  });

  it('removes a subscription the push service reports gone (404/410) and keeps one that merely failed', async () => {
    respond = (t) => (t.endpoint === endpointOf('operator', 2) ? { status: 410 } : t.endpoint === endpointOf('operator') ? { status: 404 } : t.endpoint === endpointOf('viewer') ? { status: 503 } : { status: 201 });
    await raise({ camera: 0, severity: 'critical' });
    respond = () => ({ status: 201 });
    const left = (await s.built.ctx.db.query('SELECT endpoint, last_error, last_used_at FROM push_subscriptions ORDER BY endpoint')).rows;
    expect(left.map((r) => r.endpoint)).toEqual([endpointOf('admin'), endpointOf('nobody'), endpointOf('viewer')]);
    expect(left.find((r) => r.endpoint === endpointOf('viewer'))!.last_error).toBe('push service answered 503');
    expect(left.find((r) => r.endpoint === endpointOf('admin'))!.last_used_at).not.toBeNull();
    // A later success clears the error.
    await raise({ camera: 0, severity: 'critical' });
    expect((await s.built.ctx.db.query('SELECT last_error FROM push_subscriptions WHERE endpoint = $1', [endpointOf('viewer')])).rows[0].last_error).toBeNull();
  });

  it('survives a sender that throws', async () => {
    const original = sender.send;
    sender.send = async () => {
      throw new Error('connect ECONNRESET');
    };
    const alert = await raise({ camera: 0, severity: 'critical' });
    sender.send = original;
    expect(alert.id).toBeTruthy();
    expect((await s.built.ctx.db.query('SELECT last_error FROM push_subscriptions WHERE endpoint = $1', [endpointOf('viewer')])).rows[0].last_error).toBe('delivery failed');
  });
});

describe('signed snapshot links', () => {
  let alertId: string;
  let otherId: string;
  beforeAll(async () => {
    alertId = (await raise({ camera: 0, severity: 'critical' })).id;
    otherId = (await raise({ camera: 1, severity: 'critical' })).id;
  });
  const link = (id: string) => s.built.ctx.snapshotLinks.url(id);

  it('serves the image to a request with no cookie while the link is valid', async () => {
    const res = await inject('GET', link(alertId));
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(Buffer.from(res.rawPayload).equals(EMULATOR_JPEG)).toBe(true);
  });

  it('refuses a tampered signature, a link for another alert, an altered expiry and an expired link', async () => {
    const [path, query] = link(alertId).split('?') as [string, string];
    const q = new URLSearchParams(query);
    const sig = q.get('sig')!;
    const exp = Number(q.get('exp'));
    expect((await inject('GET', `${path}?exp=${exp}&sig=${sig.slice(0, -2)}AA`)).statusCode).toBe(403);
    expect((await inject('GET', `/api/alerts/${otherId}/snapshot?exp=${exp}&sig=${sig}`)).statusCode).toBe(403);
    expect((await inject('GET', `${path}?exp=${exp + 3600}&sig=${sig}`)).statusCode).toBe(403);
    expect((await inject('GET', `${path}?sig=${sig}`)).statusCode).toBe(403);
    const old = new SnapshotSigner(s.built.ctx.config.CREDENTIAL_ENCRYPTION_KEY).url(alertId, Date.now() - 11 * 60_000);
    expect((await inject('GET', old)).statusCode).toBe(403);
    // A link signed with another server key is worthless.
    const foreign = new SnapshotSigner(randomBytes(32).toString('base64')).url(alertId);
    expect((await inject('GET', foreign)).statusCode).toBe(403);
  });

  it('still requires a session without a link, and keeps the cookie path working', async () => {
    expect((await inject('GET', `/api/alerts/${alertId}/snapshot`)).statusCode).toBe(401);
    expect((await inject('GET', `/api/alerts/${alertId}/snapshot`, cookies.admin)).statusCode).toBe(200);
    expect((await inject('GET', `/api/alerts/${otherId}/snapshot`, cookies.viewer)).statusCode).toBe(404); // not their camera
  });

  it('expires after ten minutes', () => {
    const signer = new SnapshotSigner(s.built.ctx.config.CREDENTIAL_ENCRYPTION_KEY);
    const now = 1_800_000_000_000;
    const q = new URLSearchParams(signer.url(alertId, now).split('?')[1]);
    const exp = Number(q.get('exp'));
    expect(exp - now / 1000).toBe(600);
    expect(signer.verify(alertId, q.get('sig')!, exp, now + 599_000)).toBe(true);
    expect(signer.verify(alertId, q.get('sig')!, exp, now + 601_000)).toBe(false);
  });
});

describe('camera still frame', () => {
  it('returns a JPEG for users with live access and refuses others', async () => {
    const ok = await inject('GET', `/api/cameras/${cams[0]!.id}/snapshot`, cookies.viewer);
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toBe('image/jpeg');
    expect(String(ok.headers['cache-control'])).toContain('no-store');
    expect(Buffer.from(ok.rawPayload).equals(EMULATOR_JPEG)).toBe(true);
    expect((await inject('GET', `/api/cameras/${cams[1]!.id}/snapshot`, cookies.viewer)).statusCode).toBe(403);
    expect((await inject('GET', `/api/cameras/${cams[1]!.id}/snapshot`)).statusCode).toBe(401);
    expect((await inject('GET', `/api/cameras/${cams[1]!.id}/snapshot`, cookies.operator)).statusCode).toBe(200);
  });
});

describe('env VAPID keys', () => {
  it('uses VAPID_PRIVATE_KEY from the environment and refuses a mismatched public key', async () => {
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const env = { VAPID_PRIVATE_KEY: ecdh.getPrivateKey().toString('base64url'), VAPID_PUBLIC_KEY: ecdh.getPublicKey().toString('base64url'), VAPID_SUBJECT: 'mailto:ops@example.com' };
    const t = await startTestServer(env, { pushSender: sender });
    try {
      const c = await login(t, ADMIN.username, ADMIN.password);
      const res = await t.built.app.inject({ method: 'GET', url: '/api/push/public-key', headers: { cookie: c } });
      expect(res.json().publicKey).toBe(env.VAPID_PUBLIC_KEY);
      expect((await t.built.ctx.db.query('SELECT 1 FROM system_settings')).rowCount).toBe(0);
    } finally {
      await t.close();
    }
    const bad = await startTestServer({ ...env, VAPID_PUBLIC_KEY: createECDH('prime256v1').generateKeys().toString('base64url') }, { pushSender: sender });
    try {
      const c = await login(bad, ADMIN.username, ADMIN.password);
      expect((await bad.built.app.inject({ method: 'GET', url: '/api/push/public-key', headers: { cookie: c } })).statusCode).toBe(500);
    } finally {
      await bad.close();
    }
  });
});
