import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { decode, MODEL_DIMENSIONS, validFingerprint } from '../src/modules/workforce/face-groups.js';
import { createWorld, fp, picture, unitVector, waitFor, type World } from './workforce-helpers.js';

// Choosing the face model per organisation: the config the edge gets, re-computing stored camera fingerprints
// in the background, and what happens to photo-enrolled templates.

let w: World;
const db = () => w.s.built.ctx.db;
const cipher = () => w.s.built.ctx.cipher;
const wf = () => w.s.built.ctx.workforce;
const status = async () => (await w.admin('GET', w.url('/faces/model-status'))).body as { model: string; reembed: { status: string; done: number; total: number; error: string | null } | null };
const setModel = (faceModel: string) => w.admin('PATCH', w.url(''), { settings: { faceModel } });
const vectorsOf = (cfg: { face: { templates: { vector: string }[]; samples?: { vector: string }[] } | null }) => [...(cfg.face?.templates ?? []), ...(cfg.face?.samples ?? [])].map((t) => decode(t.vector));

let emp: string;
let photoEmp: string;
const sampleIds: string[] = [];

let shade = 3;
async function send(over: Record<string, unknown>, n = 3) {
  const ev = w.event({ at: new Date(w.clock.now.getTime() - 60_000).toISOString() });
  await w.edge.deliver([ev]);
  const images = Array.from({ length: n }, (_, i) => picture((shade += 9)));
  w.edge.raw({ type: 'workforceFaces', eventId: ev.eventId, cameraId: ev.cameraId, at: ev.at, images, identity: 'unknown', model: 'sface-2021dec', ...over });
  await waitFor(async () => ((await db().query('SELECT count(*)::int AS n FROM wf_face_samples WHERE event_id = $1', [ev.eventId])).rows[0].n as number) === Math.min(n, (over['identity'] === 'matched' ? 2 : 5)));
  return ev.eventId;
}

beforeAll(async () => {
  w = await createWorld();
  const before = w.edge.configs.length;
  await w.admin('PATCH', w.url(''), { settings: { faceRecognition: true, captureUnknownFaces: true, unknownFaceShots: 5 } });
  await waitFor(() => w.edge.configs.length > before && Boolean(w.edge.configs.at(-1)!.capture));

  // Two groups of unknown faces, one of them with landmarks on its first picture.
  await send({ vectors: [fp(1), fp(1, 1), fp(1, 2)] });
  await send({ vectors: [fp(1, 3), fp(1, 4)] }, 2);
  await send({ vectors: [fp(99), fp(99, 1)], landmarks: [[[50, 60], [90, 60], [70, 80], [55, 100], [85, 100]], [[50, 60], [90, 60], [70, 80], [55, 100], [85, 100]]] }, 2);

  // An employee recognised from camera pictures, and one enrolled from a photo (SFace template).
  emp = await w.employee('FM1');
  await w.admin('POST', w.url(`/employees/${emp}/consent`), { version: '2026-01', reference: 'Form FM1' });
  await db().query("UPDATE wf_employees SET attendance_method = 'face' WHERE id = $1", [emp]);
  await send({ identity: 'matched', employeeId: emp, score: 0.8, vectors: [fp(5), fp(5, 1)] }, 2);

  photoEmp = await w.employee('FM2');
  await w.admin('POST', w.url(`/employees/${photoEmp}/consent`), { version: '2026-01', reference: 'Form FM2' });
  const consent = (await db().query('SELECT id FROM wf_consents WHERE employee_id = $1', [photoEmp])).rows[0].id;
  await db().query("INSERT INTO wf_face_templates (employee_id, consent_id, vector_enc, model, samples) VALUES ($1,$2,$3,'sface-2021dec',2)", [photoEmp, consent, cipher().encrypt(fp(300))]);
  await db().query("UPDATE wf_employees SET attendance_method = 'face' WHERE id = $1", [photoEmp]);
  sampleIds.push(...(await db().query('SELECT id FROM wf_face_samples WHERE org_id = $1', [w.orgId])).rows.map((r) => r.id as string));
  await w.s.built.ctx.workforce.config.push(w.siteId);
}, 60_000);
afterAll(async () => {
  await w?.close();
});

describe('the model on the wire', () => {
  it('defaults to SFace: the edge gets SFace templates and samples', async () => {
    const face = w.edge.configs.at(-1)!.face!;
    expect(face.model).toBe('sface-2021dec');
    expect(face.templates.map((t) => t.employeeId)).toEqual([photoEmp]);
    expect(face.samples!.length).toBeGreaterThanOrEqual(1); // near-identical pictures count once
    expect(face.samples!.every((s) => s.employeeId === emp)).toBe(true);
    expect(vectorsOf(w.edge.configs.at(-1)!).every((v) => v.length === 128)).toBe(true);
    expect(await status()).toMatchObject({ model: 'sface-2021dec', reembed: null });
  });

  it('knows the sizes: 128 for SFace, 512 for AuraFace', () => {
    expect(MODEL_DIMENSIONS).toMatchObject({ 'sface-2021dec': 128, 'auraface-v1': 512 });
    const aura = decode(unitVector('x', 512));
    const sface = decode(unitVector('x', 128));
    expect(validFingerprint(aura, 'auraface-v1')).toBe(true);
    expect(validFingerprint(sface, 'auraface-v1')).toBe(false);
    expect(validFingerprint(aura, 'sface-2021dec')).toBe(false);
    expect(validFingerprint(sface, 'sface-2021dec')).toBe(true);
    expect(validFingerprint(aura, 'unknown-model')).toBe(false);
  });

  it('only an unknown model name is refused, and only organisations choose', async () => {
    expect((await setModel('mystery')).status).toBe(400);
    const branch = await w.admin('PATCH', w.url(`/branches/${w.branchId}`), { settings: { faceModel: 'auraface-v1' } });
    expect(branch.status).toBe(400);
    expect((await w.admin('GET', w.url('/faces/model-status'))).status).toBe(200);
    const guard = await w.user('guard-fm', 'security_guard');
    expect((await guard('GET', w.url('/faces/model-status'))).status).toBe(403);
  });
});

describe('switching to AuraFace', () => {
  let pushed = 0;
  beforeAll(async () => {
    await new Promise((r) => setTimeout(r, 700)); // let earlier debounced pushes land
    pushed = w.edge.configs.length;
    // The edge finds no face in one stored crop.
    const lost = (await db().query("SELECT image_enc FROM wf_face_samples WHERE org_id = $1 AND employee_id IS NULL ORDER BY captured_at, seq LIMIT 1", [w.orgId])).rows[0].image_enc as string;
    w.edge.noFace.add(cipher().decrypt(lost));
    expect((await setModel('auraface-v1')).status).toBe(200);
    await waitFor(async () => (await status()).reembed?.status === 'done');
    await waitFor(() => w.edge.configs.length > pushed && w.edge.configs.at(-1)!.face?.model === 'auraface-v1' && (w.edge.configs.at(-1)!.face!.samples?.length ?? 0) > 0);
  });

  it('sends face.model auraface-v1 and never an SFace template or sample', async () => {
    const after = w.edge.configs.slice(pushed).filter((c) => c.face);
    expect(after.length).toBeGreaterThan(0);
    for (const cfg of after) {
      expect(cfg.face!.model).toBe('auraface-v1');
      expect(cfg.face!.templates).toEqual([]); // the photo template is SFace and cannot be recomputed
      expect(vectorsOf(cfg).every((v) => v.length === 512)).toBe(true);
    }
    const last = w.edge.configs.at(-1)!.face!;
    expect(last.samples!.length).toBeGreaterThanOrEqual(1);
    expect(last.samples!.every((s) => s.employeeId === emp)).toBe(true); // the employee's camera samples, recomputed
  });

  it('re-embedded every stored picture in place: new model, 512 numbers, nothing left on the old one', async () => {
    const rows = (await db().query('SELECT id, model, vector_enc, landmarks FROM wf_face_samples WHERE org_id = $1', [w.orgId])).rows;
    expect(rows.length).toBe(sampleIds.length);
    expect(rows.every((r) => r.model === 'auraface-v1')).toBe(true);
    const withVector = rows.filter((r) => r.vector_enc);
    expect(withVector.length).toBe(rows.length - 1);
    for (const r of withVector) {
      const v = decode(cipher().decrypt(r.vector_enc));
      expect(validFingerprint(v, 'auraface-v1')).toBe(true);
    }
    // The picture the model found no face in is never matched against anything.
    expect(rows.filter((r) => !r.vector_enc)).toHaveLength(1);
  });

  it('sent the stored landmarks with the crops and kept every batch within 32', () => {
    const calls = w.edge.embedCalls.filter((c) => c.model === 'auraface-v1');
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.items.length <= 32)).toBe(true);
    const items = calls.flatMap((c) => c.items);
    expect(items.some((i) => i.landmarks?.length === 5)).toBe(true);
    expect(items.some((i) => !i.landmarks)).toBe(true);
    expect(items.every((i) => /^\/9j\//.test(i.jpegBase64))).toBe(true); // decrypted JPEGs, not ciphertext
  });

  it('recomputed every group: model, size and a 512-number centroid', async () => {
    const clusters = (await db().query('SELECT id, model, size, centroid_enc FROM wf_face_clusters WHERE org_id = $1', [w.orgId])).rows;
    expect(clusters.length).toBeGreaterThanOrEqual(1);
    for (const k of clusters) {
      expect(k.model).toBe('auraface-v1');
      expect(decode(cipher().decrypt(k.centroid_enc))).toHaveLength(512);
      const n = (await db().query('SELECT count(*)::int AS n FROM wf_face_samples WHERE cluster_id = $1 AND vector_enc IS NOT NULL', [k.id])).rows[0].n;
      expect(k.size).toBe(n);
    }
  });

  it('reports progress, finished', async () => {
    const s = await status();
    expect(s.model).toBe('auraface-v1');
    expect(s.reembed).toMatchObject({ status: 'done', done: sampleIds.length, total: sampleIds.length, skipped: 1, error: null });
  });

  it('flags the photo-enrolled employee for re-enrolment; the camera-recognised one is fine', async () => {
    const b = (await w.admin('GET', w.url(`/employees/${photoEmp}`))).body.biometric;
    expect(b).toMatchObject({ enrolled: true, templateModel: 'sface-2021dec', currentModel: 'auraface-v1', needsReenrolment: true });
    const other = (await w.admin('GET', w.url(`/employees/${emp}`))).body.biometric;
    expect(other.needsReenrolment).toBe(false);
  });

  it('enrolment needs an edge on the same model, and replaces the old template', async () => {
    const photo = `${picture(77)}`;
    const consentOk = (await w.admin('GET', w.url(`/employees/${photoEmp}`))).body.biometric.consent === 'granted';
    expect(consentOk).toBe(true);
    w.edge.faces.set(photo, Array.from(decode(unitVector('enrol', 512))));
    // An agent still on SFace is refused.
    w.edge.extractModel = 'sface-2021dec';
    const refused = await w.admin('POST', w.url(`/employees/${photoEmp}/enrollment`), { images: [photo] });
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toMatch(/different face model/);
    w.edge.extractModel = 'auraface-v1';
    expect((await w.admin('POST', w.url(`/employees/${photoEmp}/enrollment`), { images: [photo] })).status).toBe(200);
    const b = (await w.admin('GET', w.url(`/employees/${photoEmp}`))).body.biometric;
    expect(b).toMatchObject({ templateModel: 'auraface-v1', needsReenrolment: false });
    await waitFor(() => w.edge.configs.at(-1)!.face!.templates.length === 1);
    expect(vectorsOf(w.edge.configs.at(-1)!).every((v) => v.length === 512)).toBe(true);
  });

  it('drops a picture set still in flight from an agent on the old model', async () => {
    const eventId = randomUUID();
    w.edge.raw({ type: 'workforceFaces', eventId, cameraId: w.cameras.entry, at: new Date(w.clock.now.getTime() - 60_000).toISOString(), images: [picture(9), picture(10)], vectors: [fp(40), fp(40, 1)], identity: 'unknown', model: 'sface-2021dec' });
    await new Promise((r) => setTimeout(r, 250));
    expect((await db().query('SELECT 1 FROM wf_face_samples WHERE event_id = $1', [eventId])).rows).toHaveLength(0);
  });
});

describe('switching back while the edge is offline', () => {
  it('waits, then completes on the jobs tick after the edge reconnects', async () => {
    // Enough pictures for several batches.
    for (let i = 0; i < 70; i++) {
      await db().query(
        `INSERT INTO wf_face_samples (org_id, branch_id, site_id, camera_id, event_id, seq, captured_at, image_enc, vector_enc, model, quality, employee_id, status)
         VALUES ($1,$2,$3,$4,$5,0,now(),$6,$7,'auraface-v1',50,NULL,'pending')`,
        [w.orgId, w.branchId, w.siteId, w.cameras.entry, randomUUID(), cipher().encrypt(picture(100 + i)), cipher().encrypt(unitVector(`b${i}`, 512))],
      );
    }
    const total = (await db().query('SELECT count(*)::int AS n FROM wf_face_samples WHERE org_id = $1', [w.orgId])).rows[0].n as number;

    w.edge.disconnect();
    await waitFor(() => !w.s.built.ctx.edge.isOnline(w.siteId));
    const callsBefore = w.edge.embedCalls.length;
    expect((await setModel('sface-2021dec')).status).toBe(200);
    await wf().jobs.tick();
    await waitFor(async () => (await status()).reembed?.status === 'waiting');
    let s = await status();
    expect(s.model).toBe('sface-2021dec');
    expect(s.reembed).toMatchObject({ status: 'waiting', done: 0, total });
    expect(w.edge.embedCalls.length).toBe(callsBefore);
    expect((await db().query("SELECT count(*)::int AS n FROM wf_face_samples WHERE org_id = $1 AND model = 'auraface-v1'", [w.orgId])).rows[0].n).toBe(total);

    await w.edge.reconnect();
    await waitFor(() => w.s.built.ctx.edge.isOnline(w.siteId));
    await wf().jobs.tick();
    await waitFor(async () => (await status()).reembed?.status === 'done');
    s = await status();
    expect(s.reembed).toMatchObject({ done: total, total, error: null });
    const photo = (await w.admin('GET', w.url(`/employees/${photoEmp}`))).body.biometric;
    expect(photo).toMatchObject({ templateModel: 'sface-2021dec', needsReenrolment: false });
    expect((await db().query('SELECT count(*)::int n FROM wf_face_templates WHERE employee_id = $1', [photoEmp])).rows[0].n).toBe(2);
    const calls = w.edge.embedCalls.slice(callsBefore).filter((c) => c.model === 'sface-2021dec');
    expect(calls.length).toBeGreaterThanOrEqual(3);
    expect(calls.every((c) => c.items.length <= 32)).toBe(true);
    const rows = (await db().query('SELECT model, vector_enc FROM wf_face_samples WHERE org_id = $1', [w.orgId])).rows;
    expect(rows.every((r) => r.model === 'sface-2021dec')).toBe(true);
    expect(rows.filter((r) => r.vector_enc).every((r) => decode(cipher().decrypt(r.vector_enc)).length === 128)).toBe(true);
    await waitFor(() => w.edge.configs.at(-1)!.face?.model === 'sface-2021dec');
  });

  it('keeps retrying with the reason when the agent cannot do it', async () => {
    // A new SFace-only sample really needs the RPC. Previously migrated samples can use the encrypted alternate.
    await send({ vectors: [fp(441)] }, 1);
    w.edge.embedSupported = false;
    expect((await setModel('auraface-v1')).status).toBe(200);
    await waitFor(async () => (await status()).reembed?.status === 'waiting' && Boolean((await status()).reembed?.error));
    expect((await status()).reembed!.error).toMatch(/faceEmbedCrops|NOT_SUPPORTED|unknown RPC/);
    w.edge.embedSupported = true;
    await wf().jobs.tick();
    await waitFor(async () => (await status()).reembed?.status === 'done');
    expect((await status()).reembed!.error).toBeNull();
  });
});

describe('model safety across retries', () => {
  it('keeps even high AuraFace scores in review and strips old SFace identity', async () => {
    const events = ['auraface-v1', 'sface-2021dec'].map((model) =>
      w.event({ identity: 'matched', employeeId: emp, model, score: 0.997 }));
    await w.edge.deliver(events);
    const stored = await db().query('SELECT face_model, identity, employee_id, review FROM wf_events WHERE id = ANY($1::uuid[]) ORDER BY face_model', [events.map((ev) => ev.eventId)]);
    expect(stored.rows).toEqual([
      { face_model: 'auraface-v1', identity: 'uncertain', employee_id: emp, review: 'pending' },
      { face_model: 'sface-2021dec', identity: 'not_evaluated', employee_id: null, review: 'none' },
    ]);
    const count = await wf().faceLearning.ingest(w.siteId, { ...events[0], images: [picture(15)], vectors: [unitVector('z', 512)] });
    expect(count).toBe(1);
    const shot = (await db().query('SELECT status, employee_id FROM wf_face_samples WHERE event_id = $1', [events[0]!.eventId])).rows[0];
    expect(shot).toEqual({ status: 'pending', employee_id: null });
    expect(await wf().faceLearning.mergeGroups(w.orgId)).toBe(0);
  });
});

describe('in-flight migration safety', () => {
  async function setup() {
    const x = await createWorld();
    await x.admin('PATCH', x.url(''), { settings: { faceRecognition: true, captureUnknownFaces: true } });
    const employee = await x.employee('LEASE');
    await x.admin('POST', x.url(`/employees/${employee}/consent`), { version: '2026-01', reference: 'synthetic' });
    const ctx = x.s.built.ctx;
    await ctx.db.query("UPDATE wf_employees SET attendance_method = 'face' WHERE id = $1", [employee]);
    const insert = async () => {
      const shot = { ...x.event(), identity: 'matched', employeeId: employee, score: 0.9, model: 'sface-2021dec', images: [picture(29)], vectors: [fp(70)] };
      expect(await ctx.workforce.faceLearning.ingest(x.siteId, shot)).toBe(1);
    };
    await insert();
    const select = (faceModel: string) => x.admin('PATCH', x.url(''), { settings: { faceModel } });
    const job = () => ctx.workforce.faceReembed.status(x.orgId);
    return { x, employee, ctx, insert, select, job };
  }

  it.each(['withdrawal', 'reversal'])('discards stale work after %s and prevents duplicate claims', async (action) => {
    const { x, ctx, employee, select, job } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const rpc = vi.spyOn(ctx.edge, 'faceEmbedCrops').mockImplementationOnce(async () => {
      await gate;
      return { model: 'auraface-v1', vectors: [unitVector('returned', 512)] };
    });
    try {
      await select('auraface-v1');
      await waitFor(() => rpc.mock.calls.length === 1);
      await ctx.workforce.faceReembed.run(x.orgId);
      expect(rpc.mock.calls.length).toBe(1);
      if (action === 'withdrawal') await x.admin('DELETE', x.url(`/employees/${employee}/consent`));
      else await select('sface-2021dec');
      release();
      await waitFor(async () => (await job())?.status === 'done');
      await new Promise((r) => setTimeout(r, 180));
      const rows = (await ctx.db.query('SELECT model FROM wf_face_samples WHERE org_id = $1', [x.orgId])).rows;
      expect(rows).toEqual(action === 'withdrawal' ? [] : [{ model: 'sface-2021dec' }]);
      expect((await job())?.done).toBe(0);
    } finally { release(); rpc.mockRestore(); await x.close(); }
  });

  it('rejects malformed replies without discarding old vectors, then recovers a crashed lease', async () => {
    const { x, ctx, select, job } = await setup();
    const rpc = vi.spyOn(ctx.edge, 'faceEmbedCrops').mockResolvedValueOnce({ model: 'auraface-v1', vectors: [fp(2)] });
    try {
      await select('auraface-v1');
      await waitFor(async () => (await job())?.status === 'waiting');
      expect((await job())?.done).toBe(0);
      const stored = (await ctx.db.query('SELECT model, vector_enc FROM wf_face_samples WHERE org_id = $1', [x.orgId])).rows[0];
      expect(stored.model).toBe('sface-2021dec');
      expect(ctx.cipher.decrypt(stored.vector_enc) === fp(70)).toBe(true);
      await ctx.db.query("UPDATE wf_face_reembed SET lease = gen_random_uuid(), status = 'running', updated_at = now() - interval '6 minutes' WHERE org_id = $1", [x.orgId]);
      await ctx.workforce.faceReembed.run(x.orgId);
      expect(await job()).toMatchObject({ done: 1, skipped: 0, status: 'done' });
    } finally { rpc.mockRestore(); await x.close(); }
  });

  it('restores a partially migrated gallery byte for byte while the second batch is in flight', async () => {
    const { x, ctx, select, job } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const call = ctx.edge.faceEmbedCrops.bind(ctx.edge);
    let calls = 0;
    const rpc = vi.spyOn(ctx.edge, 'faceEmbedCrops').mockImplementation(async (site, items, model) => {
      if (++calls === 2) await gate;
      return call(site, items, model);
    });
    try {
      await ctx.db.query(`INSERT INTO wf_face_samples (org_id, branch_id, site_id, camera_id, event_id, seq, captured_at, image_enc, vector_enc, model, employee_id, status)
        SELECT org_id, branch_id, site_id, camera_id, gen_random_uuid(), seq, captured_at, image_enc, vector_enc, model, employee_id, status
        FROM wf_face_samples CROSS JOIN generate_series(1,33) WHERE org_id = $1`, [x.orgId]);
      await select('auraface-v1');
      await waitFor(() => calls === 2);
      expect((await job())?.done).toBe(32);
      await select('sface-2021dec');
      await waitFor(async () => (await job())?.status === 'done');
      release();
      await new Promise((r) => setTimeout(r, 200));
      const rows = (await ctx.db.query('SELECT model, vector_enc FROM wf_face_samples WHERE org_id = $1', [x.orgId])).rows;
      expect(rows).toHaveLength(34);
      expect(rows.every((r) => r.model === 'sface-2021dec' && ctx.cipher.decrypt(r.vector_enc) === fp(70))).toBe(true);
    } finally { release(); rpc.mockRestore(); await x.close(); }
  });

  it('keeps labels and membership on groups with no usable replacement', async () => {
    const { x, ctx, select, job } = await setup();
    try {
      const image = picture(186);
      x.edge.noFace.add(image);
      await ctx.workforce.faceLearning.ingest(x.siteId, { ...x.event(), images: [image], vectors: [fp(123)], model: 'sface-2021dec' });
      await ctx.db.query("UPDATE wf_face_clusters SET label = 'synthetic', label_kind = 'other' WHERE org_id = $1", [x.orgId]);
      await select('auraface-v1');
      await waitFor(async () => (await job())?.status === 'done');
      const r = await ctx.db.query(`SELECT k.size, k.centroid_enc IS NULL AS empty, k.label FROM wf_face_clusters k
        JOIN wf_face_samples s ON s.cluster_id = k.id WHERE k.org_id = $1`, [x.orgId]);
      expect(r.rows).toEqual([{ size: 0, empty: true, label: 'synthetic' }]);
      expect((await job())?.skipped).toBe(1);
    } finally { await x.close(); }
  });

  it('never sends stored crops through another site when the original is reassigned', async () => {
    const { x, ctx, select, job } = await setup();
    try {
      const otherOrg = (await x.admin('POST', '/api/wf/orgs', { name: 'Elsewhere', timezone: 'UTC' })).body.id;
      const otherBranch = (await x.admin('POST', x.url('/branches', otherOrg), { name: 'Separate' })).body.id;
      await ctx.db.query('UPDATE sites SET wf_branch_id = $1 WHERE id = $2', [otherBranch, x.siteId]);
      await select('auraface-v1');
      await waitFor(async () => (await job())?.status === 'waiting');
      expect(x.edge.embedCalls.length).toBe(0);
      expect((await ctx.workforce.config.build(x.siteId)).face).toBeNull();
    } finally { await x.close(); }
  });
});
