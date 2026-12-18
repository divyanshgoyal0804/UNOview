import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadOrg } from '../src/modules/workforce/org.js';
import { createWorld, fp, picture, waitFor, type World } from './workforce-helpers.js';

// Opt-in face pictures of unidentified people: from the edge protocol to the review screen and out again.

let w: World;


async function sighting(images: string[], cameraId = w.cameras.entry) {
  const ev = w.event({ at: new Date(w.clock.now.getTime() - 60_000).toISOString(), cameraId });
  await w.edge.deliver([ev]);
  w.edge.raw({ type: 'workforceFaces', eventId: ev.eventId, cameraId, at: ev.at, images });
  return ev.eventId;
}
const stored = async (eventId: string) =>
  (await w.s.built.ctx.db.query('SELECT count(*)::int AS n FROM wf_face_samples WHERE event_id = $1', [eventId])).rows[0].n as number;
const listed = async () => (await w.admin('GET', `${w.url('/events')}?filter=unidentified&date=${w.date}`)).body;

beforeAll(async () => {
  w = await createWorld();
});
afterAll(async () => {
  await w.close();
});

describe('pictures of unidentified people', () => {
  it('are off by default: the edge is not asked for them and anything sent is dropped', async () => {
    expect(w.edge.configs.at(-1)!.capture ?? null).toBeNull();
    const id = await sighting([picture(100)]);
    await new Promise((r) => setTimeout(r, 200));
    expect(await stored(id)).toBe(0);
  });

  it('cannot be switched on without facial recognition', async () => {
    await w.admin('PATCH', w.url(''), { settings: { captureUnknownFaces: true } });
    await waitFor(() => w.edge.configs.length > 1);
    expect(w.edge.configs.at(-1)!.face).toBeNull();
    expect(w.edge.configs.at(-1)!.capture ?? null).toBeNull();
    const id = await sighting([picture(100)]);
    await new Promise((r) => setTimeout(r, 200));
    expect(await stored(id)).toBe(0);
  });

  it('with recognition and capture on, the edge is told how many to keep and pictures are stored encrypted', async () => {
    const before = w.edge.configs.length;
    expect((await w.admin('PATCH', w.url(''), { settings: { faceRecognition: true, captureUnknownFaces: true, unknownFaceShots: 5 } })).status).toBe(200);
    await waitFor(() => w.edge.configs.length > before && w.edge.configs.at(-1)!.capture?.maxShots === 5);

    const images = [picture(40), picture(90), picture(140), picture(190), picture(230), picture(250)];
    const id = await sighting(images);
    await waitFor(async () => (await stored(id)) === 5); // trimmed to the setting
    const raw = (await w.s.built.ctx.db.query('SELECT image_enc FROM wf_face_samples WHERE event_id = $1 AND seq = 0', [id])).rows[0].image_enc as string;
    expect(raw).not.toContain(images[0]!.slice(4, 40));

    const ev = (await listed()).events.find((e: { id: string }) => e.id === id);
    expect(ev.faces).toBe(5);

    const res = await w.admin('GET', w.url(`/events/${id}/faces/0`));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(res.headers['cache-control']).toContain('no-store');
    expect(res.raw.toString('base64')).toBe(images[0]);
    const audited = await w.s.built.ctx.db.query("SELECT detail FROM audit_log WHERE action = 'wf.face_snapshot_view' AND target = $1", [id]);
    expect(audited.rows).toHaveLength(1);
    expect((await w.admin('GET', w.url(`/events/${id}/faces/7`))).status).toBe(404);
  });

  it('only people who review sightings can see them, and never across organisations', async () => {
    const id = await sighting([picture(120)]);
    await waitFor(async () => (await stored(id)) === 1);
    const guard = await w.user('guard1', 'security_guard');
    expect((await guard('GET', w.url(`/events/${id}/faces/0`))).status).toBe(403);
    const security = await w.user('secmgr1', 'security_manager');
    expect((await security('GET', w.url(`/events/${id}/faces/0`))).status).toBe(200);

    const other = (await w.admin('POST', '/api/wf/orgs', { name: 'Other', timezone: 'UTC' })).body.id;
    expect((await w.admin('GET', w.url(`/events/${id}/faces/0`, other))).status).toBe(404);
  });

  it('drops anything that is not a small JPEG, or that names a camera of another site', async () => {
    const bad = await sighting(['iVBORw0KGgoAAAANSUhEUg==']); // PNG
    const foreignCamera = '99999999-9999-4999-8999-999999999999';
    w.edge.raw({ type: 'workforceFaces', eventId: '88888888-8888-4888-8888-888888888888', cameraId: foreignCamera, at: new Date(w.clock.now.getTime() - 1000).toISOString(), images: [picture(10)] });
    await new Promise((r) => setTimeout(r, 200));
    expect(await stored(bad)).toBe(0);
    expect(await stored('88888888-8888-4888-8888-888888888888')).toBe(0);
  });

  it('can be deleted by a reviewer, and are deleted automatically after the retention period', async () => {
    const id = await sighting([picture(60), picture(70)]);
    await waitFor(async () => (await stored(id)) === 2);
    const del = await w.admin('DELETE', w.url(`/events/${id}/faces`));
    expect(del.body).toMatchObject({ ok: true, deleted: 2 });
    expect(await stored(id)).toBe(0);
    // The sighting itself stays.
    expect((await listed()).events.some((e: { id: string }) => e.id === id)).toBe(true);

    const old = await sighting([picture(80)]);
    await waitFor(async () => (await stored(old)) === 1);
    await w.s.built.ctx.db.query("UPDATE wf_face_samples SET captured_at = now() - interval '8 days' WHERE event_id = $1", [old]);
    await w.s.built.ctx.workforce.jobs.purge(await loadOrg(w.s.built.ctx.db, w.orgId));
    expect(await stored(old)).toBe(0);
  });

  it('stop arriving once capture is switched off again', async () => {
    const before = w.edge.configs.length;
    await w.admin('PATCH', w.url(''), { settings: { captureUnknownFaces: false } });
    await waitFor(() => w.edge.configs.length > before);
    expect(w.edge.configs.at(-1)!.capture ?? null).toBeNull();
    expect(w.edge.configs.at(-1)!.face).not.toBeNull(); // recognition itself stays on
    const id = await sighting([picture(100)]);
    await new Promise((r) => setTimeout(r, 200));
    expect(await stored(id)).toBe(0);
  });
});

describe('grouping faces from the cameras', () => {
  const db = () => w.s.built.ctx.db;
  async function send(over: Record<string, unknown>, n = 3) {
    const ev = w.event({ at: new Date(w.clock.now.getTime() - 60_000).toISOString() });
    await w.edge.deliver([ev]);
    const images = Array.from({ length: n }, (_, i) => picture(30 + i * 20));
    w.edge.raw({ type: 'workforceFaces', eventId: ev.eventId, cameraId: ev.cameraId, at: ev.at, images, identity: 'unknown', model: 'sface-2021dec', ...over });
    return ev.eventId;
  }
  const rows = async (eventId: string) => (await db().query('SELECT * FROM wf_face_samples WHERE event_id = $1 ORDER BY seq', [eventId])).rows;

  beforeAll(async () => {
    const before = w.edge.configs.length;
    await w.admin('PATCH', w.url(''), { settings: { faceRecognition: true, captureUnknownFaces: true, unknownFaceShots: 5 } });
    await waitFor(() => w.edge.configs.length > before && Boolean(w.edge.configs.at(-1)!.capture));
  });

  it('the edge is asked for pictures of identified people too', () => {
    expect(w.edge.configs.at(-1)!.capture).toEqual({ maxShots: 5, matchedShots: 2 });
  });

  it('two unknown sightings of the same face join one group; a different face starts another', async () => {
    const a = await send({ vectors: [fp(1), fp(1, 1), fp(1, 2)] });
    await waitFor(async () => (await rows(a)).length === 3);
    const b = await send({ vectors: [fp(1, 3), fp(1, 4)] }, 2);
    await waitFor(async () => (await rows(b)).length === 2);
    const c = await send({ vectors: [fp(99), fp(99, 1)] }, 2);
    await waitFor(async () => (await rows(c)).length === 2);
    const ra = await rows(a);
    const rb = await rows(b);
    const rc = await rows(c);
    expect(new Set([...ra, ...rb].map((r) => r.cluster_id)).size).toBe(1);
    expect(ra[0].cluster_id).not.toBeNull();
    expect(rc[0].cluster_id).not.toBe(ra[0].cluster_id);
    const sizes = (await db().query('SELECT size FROM wf_face_clusters WHERE id = ANY($1) ORDER BY size DESC', [[ra[0].cluster_id, rc[0].cluster_id]])).rows.map((r) => r.size);
    expect(sizes).toEqual([5, 2]);
    expect(ra.every((r) => r.status === 'pending' && r.employee_id === null && r.vector_enc)).toBe(true);
  });

  it('a matched set above the auto-confirm score is stored confirmed for that employee; below it, pending', async () => {
    const emp = await w.employee('FG1');
    // The edge only identifies enrolled people: consent given and on face attendance.
    await w.admin('POST', w.url(`/employees/${emp}/consent`), { version: '2026-01', reference: 'Form FG1' });
    await w.s.built.ctx.db.query("UPDATE wf_employees SET attendance_method = 'face' WHERE id = $1", [emp]);
    const hi = await send({ identity: 'matched', employeeId: emp, score: 0.8, vectors: [fp(5), fp(5, 1), fp(5, 2)] });
    await waitFor(async () => (await rows(hi)).length === 2); // trimmed to MATCHED_SHOTS
    expect((await rows(hi)).every((r) => r.employee_id === emp && r.status === 'confirmed' && r.cluster_id === null)).toBe(true);
    const lo = await send({ identity: 'matched', employeeId: emp, score: 0.5, vectors: [fp(5, 3), fp(5, 4)] }, 2);
    await waitFor(async () => (await rows(lo)).length === 2);
    expect((await rows(lo)).every((r) => r.status === 'pending' && r.employee_id === emp)).toBe(true);
  });

  it('an uncertain set is grouped with a suggestion', async () => {
    const emp = await w.employee('FG2');
    const id = await send({ identity: 'uncertain', employeeId: emp, score: 0.4, vectors: [fp(7), fp(7, 1)] }, 2);
    await waitFor(async () => (await rows(id)).length === 2);
    const cluster = (await db().query('SELECT * FROM wf_face_clusters WHERE id = $1', [(await rows(id))[0].cluster_id])).rows[0];
    expect(cluster).toMatchObject({ suggested_employee_id: emp });
    expect(cluster.suggested_score).toBeCloseTo(0.4, 5);
  });

  it('a sighting set (no crossing behind it) is stored and grouped like any other', async () => {
    const eventId = randomUUID();
    w.edge.raw({ type: 'workforceFaces', eventId, cameraId: w.cameras.entry, at: new Date(w.clock.now.getTime() - 60_000).toISOString(), images: [picture(5), picture(6)], vectors: [fp(21), fp(21, 1)], identity: 'unknown', model: 'sface-2021dec', sighting: true });
    await waitFor(async () => (await rows(eventId)).length === 2);
    expect((await db().query('SELECT 1 FROM wf_events WHERE id = $1', [eventId])).rows).toHaveLength(0);
    expect((await rows(eventId)).every((r) => r.cluster_id !== null && r.status === 'pending')).toBe(true);
  });

  it('a re-sent set is not duplicated', async () => {
    const ev = w.event({ at: new Date(w.clock.now.getTime() - 60_000).toISOString() });
    await w.edge.deliver([ev]);
    const msg = { type: 'workforceFaces', eventId: ev.eventId, cameraId: ev.cameraId, at: ev.at, images: [picture(1), picture(2)], vectors: [fp(11), fp(11, 1)], identity: 'unknown', model: 'sface-2021dec' };
    w.edge.raw(msg);
    await waitFor(async () => (await rows(ev.eventId)).length === 2);
    w.edge.raw(msg);
    await new Promise((r) => setTimeout(r, 200));
    expect(await rows(ev.eventId)).toHaveLength(2);
    const cluster = (await rows(ev.eventId))[0].cluster_id;
    expect((await db().query('SELECT size FROM wf_face_clusters WHERE id = $1', [cluster])).rows[0].size).toBe(2);
  });

  it('an old-edge set without fingerprints is stored, ungrouped', async () => {
    const id = await send({ vectors: undefined, identity: undefined, model: undefined }, 2);
    await waitFor(async () => (await rows(id)).length === 2);
    expect((await rows(id)).every((r) => r.cluster_id === null && r.vector_enc === null)).toBe(true);
  });

  it('a set with a malformed fingerprint (wrong size, NaN, not unit length) is dropped whole', async () => {
    const raw = (vals: number[]) => Buffer.from(Float32Array.from(vals).buffer).toString('base64');
    const short = raw(Array.from({ length: 64 }, () => 0.125));
    const nan = raw([NaN, ...Array.from({ length: 127 }, () => 0.088)]);
    const big = raw(Array.from({ length: 128 }, () => 1));
    for (const bad of [short, nan, big]) {
      const ev = w.event({ at: new Date(w.clock.now.getTime() - 60_000).toISOString() });
      await w.edge.deliver([ev]);
      w.edge.raw({ type: 'workforceFaces', eventId: ev.eventId, cameraId: ev.cameraId, at: ev.at, images: [picture(1), picture(2)], vectors: [fp(31), bad], identity: 'unknown', model: 'sface-2021dec' });
      await new Promise((r) => setTimeout(r, 150));
      expect(await rows(ev.eventId)).toHaveLength(0);
    }
  });

  it("an uncertain guess naming another organisation's employee, or nobody that exists, is ignored but the pictures are kept", async () => {
    const other = (await w.admin('POST', '/api/wf/orgs', { name: 'Elsewhere', timezone: 'UTC' })).body.id;
    const branch = (await w.admin('POST', w.url('/branches', other), { name: 'B' })).body.id;
    const foreign = (await w.admin('POST', w.url('/employees', other), { employeeCode: 'X1', fullName: 'Foreign Person', branchId: branch, joinedOn: '2026-01-01' })).body.id;
    for (const employeeId of [foreign, '77777777-7777-4777-8777-777777777777']) {
      const id = await send({ identity: 'uncertain', employeeId, score: 0.4, vectors: [fp(employeeId === foreign ? 41 : 42), fp(employeeId === foreign ? 41 : 42, 1)] }, 2);
      await waitFor(async () => (await rows(id)).length === 2);
      const cluster = (await db().query('SELECT suggested_employee_id FROM wf_face_clusters WHERE id = $1', [(await rows(id))[0].cluster_id])).rows[0];
      expect(cluster.suggested_employee_id).toBeNull();
    }
  });

  it('keeps the five face landmarks of each picture, so pictures can be re-aligned for another face model', async () => {
    const pts = [[50, 60], [110, 60], [80, 90], [58, 120], [102, 120]];
    const id = await send({ vectors: [fp(51), fp(51, 1)], landmarks: [pts, pts] }, 2);
    await waitFor(async () => (await rows(id)).length === 2);
    expect((await rows(id)).map((r) => r.landmarks)).toEqual([pts, pts]);
  });

  it('a picture with unusable landmarks is still stored (without landmarks), never dropping the set', async () => {
    const good = [[50, 60], [110, 60], [80, 90], [58, 120], [102, 120]];
    const far = [[-1500, 20], [110, 60], [80, 90], [58, 120], [102, 120]];
    const id = await send({ vectors: [fp(61), fp(61, 1)], landmarks: [good, far] }, 2);
    await waitFor(async () => (await rows(id)).length === 2);
    expect((await rows(id)).map((r) => r.landmarks)).toEqual([good, null]);
  });
});
