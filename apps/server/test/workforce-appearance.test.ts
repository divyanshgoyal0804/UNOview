import { APPEARANCE_DIM } from '@unoview/device-sdk';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createWorld, type World } from './workforce-helpers.js';

// Faceless crossings are attributed to an employee seen by face elsewhere the same day wearing the same clothes.

let w: World;
const db = () => w.s.built.ctx.db;

/** Unit vector in 56 dims: `cos` similarity to axis `axis`, the rest on `other`. */
function sig(axis: number, cos = 1, other = 40): string {
  const v = new Float32Array(APPEARANCE_DIM);
  v[axis] = cos;
  if (cos < 1) v[other] = Math.sqrt(1 - cos * cos);
  return Buffer.from(v.buffer).toString('base64');
}

async function enrolled(code: string): Promise<string> {
  const id = await w.employee(code);
  await w.admin('POST', w.url(`/employees/${id}/consent`), { version: '2026-01', reference: `Form ${code}` });
  await db().query("UPDATE wf_employees SET attendance_method = 'face' WHERE id = $1", [id]);
  return id;
}
const row = async (eventId: string) => (await db().query('SELECT * FROM wf_events WHERE id = $1', [eventId])).rows[0];
const faceless = (hm: string, appearance: string | undefined, over = {}) => w.event({ at: w.at(hm), direction: 'in', identity: 'no_face', ...(appearance && { appearance }), ...over });
const matched = (emp: string, hm: string, appearance: string, over = {}) =>
  w.event({ at: w.at(hm), direction: 'seen', cameraId: w.cameras.spare, identity: 'matched', employeeId: emp, score: 0.8, appearance, ...over });

async function setLinking(on: boolean) {
  const r = await w.admin('PATCH', w.url(''), { settings: { faceRecognition: true, appearanceLinking: on } });
  expect(r.status).toBe(200);
}

beforeAll(async () => {
  w = await createWorld();
  await w.admin('PUT', w.url(`/cameras/${w.cameras.spare}`), { mode: 'monitoring' });
});
afterAll(async () => {
  await w.close();
});
beforeEach(async () => {
  await db().query('DELETE FROM wf_events');
  await setLinking(true);
});

describe('attributing faceless crossings by clothing', () => {
  it('links an earlier faceless entry to an employee recognised later, flagged pending until confirmed', async () => {
    const e = await enrolled('AP1');
    const entry = faceless('09:00', sig(3));
    await w.edge.deliver([entry]);
    expect((await row(entry.eventId)).employee_id).toBeNull();
    await w.edge.deliver([matched(e, '10:00', sig(3, 0.97))]);
    const linked = await row(entry.eventId);
    expect(linked).toMatchObject({ employee_id: e, identity: 'appearance', review: 'pending', person_type: 'employee' });
    expect(linked.score).toBeGreaterThan(0.95);
    const day = (await w.admin('GET', `${w.url('/attendance')}?date=${w.date}`)).body;
    const mine = JSON.stringify(day);
    expect(mine).toContain(e);
    const att = (await db().query('SELECT status FROM wf_attendance_days WHERE employee_id = $1 AND work_date = $2', [e, w.date])).rows[0];
    expect(att.status).toBe('pending_verification');
    expect((await w.admin('POST', w.url(`/events/${entry.eventId}/review`), { action: 'confirm' })).status).toBe(200);
    const after = (await db().query('SELECT status FROM wf_attendance_days WHERE employee_id = $1 AND work_date = $2', [e, w.date])).rows[0];
    expect(after.status).not.toBe('pending_verification');
  });

  it('links when the recognised sighting came first', async () => {
    const e = await enrolled('AP2');
    await w.edge.deliver([matched(e, '08:30', sig(4))]);
    const entry = faceless('09:00', sig(4, 0.96));
    await w.edge.deliver([entry]);
    expect(await row(entry.eventId)).toMatchObject({ employee_id: e, identity: 'appearance', review: 'pending' });
  });

  it('links a faceless exit too', async () => {
    const e = await enrolled('AP3');
    await w.edge.deliver([matched(e, '15:00', sig(5))]);
    const out = faceless('17:00', sig(5, 0.96), { direction: 'out', cameraId: w.cameras.exit });
    await w.edge.deliver([out]);
    expect(await row(out.eventId)).toMatchObject({ employee_id: e, identity: 'appearance' });
  });

  it('does not link different clothing', async () => {
    const e = await enrolled('AP4');
    const entry = faceless('09:00', sig(3));
    await w.edge.deliver([entry, matched(e, '10:00', sig(3, 0.5))]);
    expect((await row(entry.eventId)).employee_id).toBeNull();
  });

  it('does not link when two employees wear the same clothes', async () => {
    const a = await enrolled('AP5');
    const b = await enrolled('AP6');
    const entry = faceless('09:00', sig(3));
    await w.edge.deliver([entry, matched(a, '10:00', sig(3, 0.98)), matched(b, '10:05', sig(3, 0.97, 41))]);
    expect((await row(entry.eventId)).employee_id).toBeNull();
  });

  it('does not link when appearance linking is off', async () => {
    await setLinking(false);
    const e = await enrolled('AP7');
    const entry = faceless('09:00', sig(3));
    await w.edge.deliver([entry, matched(e, '10:00', sig(3, 0.98))]);
    expect((await row(entry.eventId)).employee_id).toBeNull();
  });

  it('does not link events more than six hours apart', async () => {
    const e = await enrolled('AP8');
    const entry = faceless('01:00', sig(3));
    await w.edge.deliver([entry, matched(e, '08:00', sig(3, 0.99))]);
    expect((await row(entry.eventId)).employee_id).toBeNull();
  });

  it('stores an event whose appearance is malformed, without the signature', async () => {
    const short = Buffer.from(new Float32Array(10).fill(0.3).buffer).toString('base64');
    const bad = faceless('09:00', short);
    const good = faceless('09:05', sig(2));
    await w.edge.deliver([bad, good]);
    const r = await row(bad.eventId);
    expect(r).toBeTruthy();
    expect(r.appearance).toBeNull();
    expect((await row(good.eventId)).appearance).toBe(sig(2));
  });
});
