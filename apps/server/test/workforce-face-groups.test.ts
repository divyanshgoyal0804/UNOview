import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadOrg } from '../src/modules/workforce/org.js';
import { createWorld, fp, picture, waitFor, type World } from './workforce-helpers.js';

// Admin review of faces learnt from the cameras: groups of unidentified people, naming, splitting, merging.

let w: World;
const db = () => w.s.built.ctx.db;

/** One crossing whose face crops arrive with fingerprints. Returns the event id once its samples are stored. */
async function crossing(vectors: string[], over: Record<string, unknown> = {}, cameraId = w.cameras.entry) {
  const ev = w.event({ at: new Date(w.clock.now.getTime() - 60_000).toISOString(), cameraId });
  await w.edge.deliver([ev]);
  w.edge.raw({ type: 'workforceFaces', eventId: ev.eventId, cameraId, at: ev.at, images: vectors.map((_, i) => picture(40 + i * 30)), vectors, identity: 'unknown', model: 'sface-2021dec', ...over });
  await waitFor(async () => (await db().query('SELECT 1 FROM wf_face_samples WHERE event_id = $1', [ev.eventId])).rows.length === vectors.length);
  return ev.eventId;
}
const groupOf = async (eventId: string) => (await db().query('SELECT cluster_id FROM wf_face_samples WHERE event_id = $1 LIMIT 1', [eventId])).rows[0].cluster_id as string;
const g = (path = '') => w.url(`/faces/groups${path}`);

beforeAll(async () => {
  w = await createWorld();
  const before = w.edge.configs.length;
  await w.admin('PATCH', w.url(''), { settings: { faceRecognition: true, captureUnknownFaces: true, unknownFaceShots: 6 } });
  await waitFor(() => w.edge.configs.length > before && Boolean(w.edge.configs.at(-1)!.capture));
});
afterAll(async () => {
  await w.close();
});

describe('face groups', () => {
  it('lists groups biggest first with a cover picture and the cameras', async () => {
    const small = await crossing([fp(201)]);
    const big = await crossing([fp(202), fp(202, 1), fp(202, 2)]);
    await crossing([fp(202, 3)], {}, w.cameras.exit);
    const res = await w.admin('GET', g());
    expect(res.status).toBe(200);
    const [first, second] = res.body.groups;
    expect(first).toMatchObject({ id: await groupOf(big), size: 4, suggestion: null });
    expect(first.cameras.sort()).toEqual(['Main door in', 'Main door out']);
    expect(first.coverSampleId).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).toMatchObject({ id: await groupOf(small), size: 1 });
    expect(res.body.total).toBe(2);

    const detail = await w.admin('GET', g(`/${first.id}`));
    expect(detail.body.samples).toHaveLength(4);
    expect(detail.body.samples[0]).toMatchObject({ cameraName: expect.any(String), capturedAt: expect.any(String) });
  });

  it('shows a picture to a reviewer and audits it', async () => {
    const list = (await w.admin('GET', g())).body.groups;
    const res = await w.admin('GET', w.url(`/faces/samples/${list[0].coverSampleId}/image`));
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('image/jpeg');
    expect(res.headers['cache-control']).toContain('no-store');
    const audited = await db().query("SELECT 1 FROM audit_log WHERE action = 'wf.face_sample_view' AND target = $1", [list[0].coverSampleId]);
    expect(audited.rows).toHaveLength(1);
  });

  it('naming a group needs consent; with consent the samples move to the employee and the edge is updated', async () => {
    const emp = await w.employee('NG1');
    const ev = await crossing([fp(210), fp(210, 1)]);
    const group = await groupOf(ev);
    const refused = await w.admin('POST', g(`/${group}/assign`), { employeeId: emp });
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toMatch(/consent/);

    await w.admin('POST', w.url(`/employees/${emp}/consent`), { version: '2026-01', reference: 'Google Form #12' });
    const before = w.edge.configs.length;
    const ok = await w.admin('POST', g(`/${group}/assign`), { employeeId: emp });
    expect(ok.status).toBe(200);
    const rows = (await db().query('SELECT employee_id, status, cluster_id FROM wf_face_samples WHERE event_id = $1', [ev])).rows;
    expect(rows.every((r) => r.employee_id === emp && r.status === 'confirmed' && r.cluster_id === null)).toBe(true);
    expect((await db().query('SELECT 1 FROM wf_face_clusters WHERE id = $1', [group])).rows).toHaveLength(0);
    expect((await db().query('SELECT attendance_method FROM wf_employees WHERE id = $1', [emp])).rows[0].attendance_method).toBe('face');
    await waitFor(() => w.edge.configs.length > before);
    expect((await w.admin('GET', w.url(`/employees/${emp}`))).body.biometric).toMatchObject({ enrolled: false, cameraSamples: 2 });
    const audited = await db().query("SELECT 1 FROM audit_log WHERE action = 'wf.face_group_named' AND target = $1", [group]);
    expect(audited.rows).toHaveLength(1);
  });

  it('split records different-people marks, and merging the two back is refused', async () => {
    const ev = await crossing([fp(220), fp(220, 1), fp(220, 2)]);
    const group = await groupOf(ev);
    const samples = (await w.admin('GET', g(`/${group}`))).body.samples.map((s: { id: string }) => s.id);
    expect((await w.admin('POST', g(`/${group}/split`), { sampleIds: samples })).status).toBe(400); // not all of them
    const split = await w.admin('POST', g(`/${group}/split`), { sampleIds: [samples[0]] });
    expect(split.status).toBe(200);
    const other = split.body.groupId as string;
    expect(other).not.toBe(group);
    expect((await w.admin('GET', g(`/${group}`))).body.samples).toHaveLength(2);
    expect((await w.admin('GET', g(`/${other}`))).body.samples).toHaveLength(1);
    expect((await db().query('SELECT count(*)::int AS n FROM wf_face_negatives')).rows[0].n).toBe(2);

    const merge = await w.admin('POST', g(`/${group}/merge`), { groupIds: [other] });
    expect(merge.status).toBe(409);
  });

  it('merges two groups into one', async () => {
    const a = await groupOf(await crossing([fp(230), fp(230, 1)]));
    const b = await groupOf(await crossing([fp(231)]));
    expect(a).not.toBe(b);
    const res = await w.admin('POST', g(`/${a}/merge`), { groupIds: [b] });
    expect(res.status).toBe(200);
    expect((await w.admin('GET', g(`/${a}`))).body.samples).toHaveLength(3);
    expect((await w.admin('GET', g(`/${b}`))).status).toBe(404);
  });

  it('deletes a group with its pictures', async () => {
    const ev = await crossing([fp(240)]);
    const group = await groupOf(ev);
    expect((await w.admin('DELETE', g(`/${group}`))).status).toBe(200);
    expect((await db().query('SELECT 1 FROM wf_face_samples WHERE event_id = $1', [ev])).rows).toHaveLength(0);
  });

  it("an employee's samples can be confirmed and rejected", async () => {
    const emp = await w.employee('NG2');
    await w.admin('POST', w.url(`/employees/${emp}/consent`), { version: '2026-01', reference: 'Google Form #13' });
    await db().query("UPDATE wf_employees SET attendance_method = 'face' WHERE id = $1", [emp]);
    const ev = await crossing([fp(250), fp(250, 1)], { identity: 'matched', employeeId: emp, score: 0.5 });
    const list = await w.admin('GET', w.url(`/employees/${emp}/face-samples`));
    expect(list.body.samples).toHaveLength(2);
    expect(list.body.samples.every((s: { status: string }) => s.status === 'pending')).toBe(true);
    const [s1, s2] = list.body.samples.map((s: { id: string }) => s.id);
    expect((await w.admin('POST', w.url(`/faces/samples/${s1}/confirm`))).status).toBe(200);
    expect((await w.admin('POST', w.url(`/faces/samples/${s2}/reject`))).status).toBe(200);
    const rows = (await db().query('SELECT id, status FROM wf_face_samples WHERE event_id = $1', [ev])).rows;
    expect(Object.fromEntries(rows.map((r) => [r.id, r.status]))).toEqual({ [s1]: 'confirmed', [s2]: 'rejected' });
  });

  it('needs events.review, and never crosses organisations', async () => {
    const group = (await w.admin('GET', g())).body.groups[0].id;
    const guard = await w.user('fg-guard', 'security_guard');
    expect((await guard('GET', g())).status).toBe(403);
    const other = (await w.admin('POST', '/api/wf/orgs', { name: 'Other org', timezone: 'UTC' })).body.id;
    expect((await w.admin('GET', w.url(`/faces/groups/${group}`, other))).status).toBe(404);
    expect((await w.admin('DELETE', w.url(`/faces/groups/${group}`, other))).status).toBe(404);
  });
});

describe('learnt samples on the edge, consent and retention', () => {
  const lastSamples = (emp: string) => (w.edge.configs.at(-1)!.face?.samples ?? []).filter((x) => x.employeeId === emp);

  it('the edge receives at most 40 diverse confirmed samples per employee', async () => {
    const emp = await w.employee('SE1');
    await w.admin('POST', w.url(`/employees/${emp}/consent`), { version: '2026-01', reference: 'Google Form #21' });
    // The edge only identifies people on face attendance (enrolled before, or named from a group).
    await db().query("UPDATE wf_employees SET attendance_method = 'face' WHERE id = $1", [emp]);
    // 30 copies of one face and 30 different ones, all confirmed (score above the auto-confirm level).
    for (let i = 0; i < 15; i++) await crossing([fp(300), fp(300)], { identity: 'matched', employeeId: emp, score: 0.9 });
    const firstDistinct = await crossing([fp(400), fp(401)], { identity: 'matched', employeeId: emp, score: 0.9 });
    for (let i = 1; i < 15; i++) await crossing([fp(400 + i * 2), fp(401 + i * 2)], { identity: 'matched', employeeId: emp, score: 0.9 });
    await w.s.built.ctx.workforce.config.scheduleOrg(w.orgId);
    await waitFor(() => lastSamples(emp).length === 31); // one copy of the duplicate face + 30 distinct
    expect(lastSamples(emp).some((x) => x.vector === fp(400))).toBe(true);
    // A rejected sample is not sent.
    const one = (await db().query('SELECT id FROM wf_face_samples WHERE event_id = $1 AND seq = 0', [firstDistinct])).rows[0].id;
    await w.admin('POST', w.url(`/faces/samples/${one}/reject`));
    await waitFor(() => lastSamples(emp).length === 30);
    expect(lastSamples(emp).some((x) => x.vector === fp(400))).toBe(false);
    for (let i = 0; i < 10; i++) await crossing([fp(500 + i * 2), fp(501 + i * 2)], { identity: 'matched', employeeId: emp, score: 0.9 });
    await w.s.built.ctx.workforce.config.scheduleOrg(w.orgId);
    await waitFor(() => lastSamples(emp).length === 40);
  });

  it('withdrawing consent deletes the samples and the next config has none', async () => {
    const emp = (await db().query("SELECT id FROM wf_employees WHERE employee_code = 'SE1'")).rows[0].id;
    expect((await w.admin('DELETE', w.url(`/employees/${emp}/consent`))).status).toBeLessThan(300);
    expect((await db().query('SELECT count(*)::int AS n FROM wf_face_samples WHERE employee_id = $1', [emp])).rows[0].n).toBe(0);
    await waitFor(() => lastSamples(emp).length === 0);
  });

  it('a matched set that arrives after consent was withdrawn is dropped', async () => {
    const emp = (await db().query("SELECT id FROM wf_employees WHERE employee_code = 'SE1'")).rows[0].id;
    const ev = w.event({ at: new Date(w.clock.now.getTime() - 60_000).toISOString() });
    await w.edge.deliver([ev]);
    w.edge.raw({ type: 'workforceFaces', eventId: ev.eventId, cameraId: ev.cameraId, at: ev.at, images: [picture(1), picture(2)], vectors: [fp(950), fp(950, 1)], identity: 'matched', employeeId: emp, score: 0.9, model: 'sface-2021dec' });
    await new Promise((r) => setTimeout(r, 200));
    expect((await db().query('SELECT count(*)::int AS n FROM wf_face_samples WHERE event_id = $1', [ev.eventId])).rows[0].n).toBe(0);
  });

  it('retention deletes unnamed groups after facesDays but keeps named samples', async () => {
    const emp = await w.employee('SE2');
    await w.admin('POST', w.url(`/employees/${emp}/consent`), { version: '2026-01', reference: 'Google Form #22' });
    await db().query("UPDATE wf_employees SET attendance_method = 'face' WHERE id = $1", [emp]);
    const named = await crossing([fp(600)], { identity: 'matched', employeeId: emp, score: 0.9 });
    const stranger = await crossing([fp(601)]);
    const group = await groupOf(stranger);
    await db().query("UPDATE wf_face_samples SET captured_at = now() - interval '8 days' WHERE event_id = ANY($1)", [[named, stranger]]);
    await w.s.built.ctx.workforce.jobs.purge(await loadOrg(db(), w.orgId));
    expect((await db().query('SELECT 1 FROM wf_face_samples WHERE event_id = $1', [stranger])).rows).toHaveLength(0);
    expect((await db().query('SELECT 1 FROM wf_face_clusters WHERE id = $1', [group])).rows).toHaveLength(0);
    expect((await db().query('SELECT 1 FROM wf_face_samples WHERE event_id = $1', [named])).rows).toHaveLength(1);
  });

  it('the nightly merge joins two close groups unless they were marked as different people', async () => {
    const faces = w.s.built.ctx.workforce.faceLearning;
    // Two groups of one person that grouping kept apart (created directly so they start separate).
    const a = await groupOf(await crossing([fp(700)]));
    const b = await groupOf(await crossing([fp(800)]));
    const enc = (await db().query('SELECT centroid_enc FROM wf_face_clusters WHERE id = $1', [a])).rows[0].centroid_enc;
    await db().query('UPDATE wf_face_clusters SET centroid_enc = $2 WHERE id = $1', [b, enc]);
    expect(await faces.mergeGroups(w.orgId)).toBe(1);
    expect((await db().query('SELECT id FROM wf_face_clusters WHERE id = ANY($1)', [[a, b]])).rows).toHaveLength(1);

    const c = await groupOf(await crossing([fp(900), fp(900, 1)]));
    const sample = (await w.admin('GET', w.url(`/faces/groups/${c}`))).body.samples[0].id;
    const d = (await w.admin('POST', w.url(`/faces/groups/${c}/split`), { sampleIds: [sample] })).body.groupId;
    const cEnc = (await db().query('SELECT centroid_enc FROM wf_face_clusters WHERE id = $1', [c])).rows[0].centroid_enc;
    await db().query('UPDATE wf_face_clusters SET centroid_enc = $2 WHERE id = $1', [d, cEnc]);
    await faces.mergeGroups(w.orgId);
    expect((await db().query('SELECT id FROM wf_face_clusters WHERE id = ANY($1)', [[c, d]])).rows).toHaveLength(2);
  });

  it('a "not the same person" mark outlives the pictures it was made on', async () => {
    const faces = w.s.built.ctx.workforce.faceLearning;
    const c = await groupOf(await crossing([fp(960), fp(960, 1), fp(960, 2)]));
    const sample = (await w.admin('GET', w.url(`/faces/groups/${c}`))).body.samples[0].id;
    const d = (await w.admin('POST', w.url(`/faces/groups/${c}/split`), { sampleIds: [sample] })).body.groupId;
    // Retention removed the pictures the mark was made on (their sample-level marks went with them).
    await db().query('DELETE FROM wf_face_negatives');
    const cEnc = (await db().query('SELECT centroid_enc FROM wf_face_clusters WHERE id = $1', [c])).rows[0].centroid_enc;
    await db().query('UPDATE wf_face_clusters SET centroid_enc = $2 WHERE id = $1', [d, cEnc]);
    await faces.mergeGroups(w.orgId);
    expect((await db().query('SELECT id FROM wf_face_clusters WHERE id = ANY($1)', [[c, d]])).rows).toHaveLength(2);
    expect((await w.admin('POST', w.url(`/faces/groups/${c}/merge`), { groupIds: [d] })).status).toBe(409);
  });

  it('pending employee samples expire with retention; confirmed ones are pruned to a varied set', async () => {
    const faces = w.s.built.ctx.workforce.faceLearning;
    const emp = await w.employee('SE3');
    await w.admin('POST', w.url(`/employees/${emp}/consent`), { version: '2026-01', reference: 'Google Form #23' });
    await db().query("UPDATE wf_employees SET attendance_method = 'face' WHERE id = $1", [emp]);
    const pending = await crossing([fp(970)], { identity: 'matched', employeeId: emp, score: 0.5 });
    await db().query("UPDATE wf_face_samples SET captured_at = now() - interval '8 days' WHERE event_id = $1", [pending]);
    await w.s.built.ctx.workforce.jobs.purge(await loadOrg(db(), w.orgId));
    expect((await db().query('SELECT 1 FROM wf_face_samples WHERE event_id = $1', [pending])).rows).toHaveLength(0);

    for (const seed of [971, 971, 972, 973, 974]) await crossing([fp(seed)], { identity: 'matched', employeeId: emp, score: 0.9 });
    expect(await faces.pruneEmployeeSamples(w.orgId, 3)).toBe(2);
    const left = (await db().query("SELECT count(*)::int AS n FROM wf_face_samples WHERE employee_id = $1 AND status = 'confirmed'", [emp])).rows[0].n;
    expect(left).toBe(3);
  });

  it('an auto-confirmed picture nearly identical to one already known does not rebuild the edge config', async () => {
    const emp = (await db().query("SELECT id FROM wf_employees WHERE employee_code = 'SE3'")).rows[0].id;
    await crossing([fp(980)], { identity: 'matched', employeeId: emp, score: 0.9 });
    await new Promise((r) => setTimeout(r, 500));
    const before = w.edge.configs.length;
    await crossing([fp(980)], { identity: 'matched', employeeId: emp, score: 0.9 });
    await new Promise((r) => setTimeout(r, 500));
    expect(w.edge.configs.length).toBe(before);
    await crossing([fp(981)], { identity: 'matched', employeeId: emp, score: 0.9 });
    await waitFor(() => w.edge.configs.length > before);
  });
});
