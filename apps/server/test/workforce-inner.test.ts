import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { computeDay, type AttendanceInputEvent } from '../src/modules/workforce/attendance-engine.js';
import { createWorld, jpeg, waitFor, type World } from './workforce-helpers.js';

let w: World;
let n = 0;
beforeAll(async () => {
  w = await createWorld();
  await w.admin('PATCH', w.url(''), { settings: { faceRecognition: true } });
}, 60_000);
afterAll(async () => {
  await w?.close();
});

const day = async (employeeId: string) => (await w.admin('GET', w.url(`/employees/${employeeId}/attendance`))).body.days.find((d: any) => d.date === w.date);
const setMode = (mode: string, line: unknown = null) => w.admin('PUT', w.url(`/cameras/${w.cameras.spare}`), { mode, line });
const recompute = (id: string) => w.s.built.ctx.workforce.attendance.recompute(w.orgId, [w.date], [id]);

/** An employee with consent and a face on file, so matched events keep their identity. */
async function enrolled(name: string): Promise<string> {
  const i = ++n;
  const id = await w.employee(`IN${i}`, { fullName: name });
  const v = new Array(24).fill(0);
  v[i] = 1;
  w.edge.faces.set(jpeg(name), v);
  await w.admin('POST', w.url(`/employees/${id}/consent`), { version: '2026-01', reference: `Form ${i}` });
  await w.admin('POST', w.url(`/employees/${id}/enrollment`), { images: [jpeg(name)] });
  return id;
}
const seen = (employeeId: string, hm: string, over = {}) => w.event({ cameraId: w.cameras.spare, direction: 'seen', identity: 'matched', employeeId, score: 0.7, at: w.at(hm), ...over });

describe('inside cameras: configuration', () => {
  it('accepts mode inner without a line, but still demands one for door cameras', async () => {
    expect((await setMode('inner')).status).toBe(200);
    expect((await setMode('entry')).status).toBe(400);
    expect((await setMode('inner')).status).toBe(200);
    await waitFor(() => w.edge.configs.at(-1)!.cameras.some((c) => c.mode === 'inner'));
  });
});

describe('inside cameras: attendance', () => {
  beforeAll(async () => void (await setMode('inner')));

  it('an employee seen only by inside cameras is present for the span they were seen', async () => {
    const id = await enrolled('Inner Ila');
    await w.edge.deliver([seen(id, '09:40'), seen(id, '12:00'), seen(id, '17:55')]);
    const stored = (await w.s.built.ctx.db.query("SELECT direction, identity FROM wf_events WHERE employee_id = $1", [id])).rows;
    expect(stored).toEqual([{ direction: 'seen', identity: 'matched' }, { direction: 'seen', identity: 'matched' }, { direction: 'seen', identity: 'matched' }]);
    expect(await day(id)).toMatchObject({ status: 'late', firstIn: w.at('09:40'), lastOut: w.at('17:55'), workSec: 8 * 3600 + 15 * 60, verification: 'verified' });
  });

  it('inside sightings after a door entry extend the day when there is no exit', async () => {
    const id = await enrolled('Door Dev');
    await w.edge.deliver([w.event({ identity: 'matched', employeeId: id, score: 0.7, at: w.at('09:05') }), seen(id, '12:00'), seen(id, '18:10')]);
    expect(await day(id)).toMatchObject({ status: 'present', firstIn: w.at('09:05'), lastOut: w.at('18:10'), workSec: 9 * 3600 + 5 * 60 });
  });

  it('a bare door entry still leaves the day incomplete', async () => {
    const id = await enrolled('Bare Bo');
    await w.edge.deliver([w.event({ identity: 'matched', employeeId: id, score: 0.7, at: w.at('09:30') })]);
    expect(await day(id)).toMatchObject({ status: 'incomplete', lastOut: null });
  });

  it('a stranger seen inside never affects attendance', async () => {
    const id = await enrolled('Absent Abe');
    const before = await day(id);
    const stranger = seen(id, '10:00', { identity: 'unknown' });
    delete (stranger as { employeeId?: string }).employeeId;
    await w.edge.deliver([stranger]);
    expect((await w.s.built.ctx.db.query('SELECT direction, employee_id FROM wf_events WHERE id = $1', [stranger.eventId])).rows).toEqual([{ direction: 'seen', employee_id: null }]);
    await recompute(id);
    const after = await day(id);
    expect(after?.firstIn ?? null).toBeNull();
    expect(after?.status).toBe(before?.status);
  });

  it('an uncertain sighting is not presence evidence', async () => {
    const id = await enrolled('Unsure Uma');
    await w.edge.deliver([seen(id, '10:00', { identity: 'uncertain', score: 0.4 })]);
    expect((await day(id))?.firstIn ?? null).toBeNull();
  });

  it('monitoring-mode sightings do not count, and a camera switched back stops counting', async () => {
    await setMode('monitoring');
    const monitored = await enrolled('Monitored Mia');
    await w.edge.deliver([seen(monitored, '10:00'), seen(monitored, '11:00')]);
    expect((await day(monitored))?.firstIn ?? null).toBeNull();

    await setMode('inner');
    const flipped = await enrolled('Flipped Fay');
    await w.edge.deliver([seen(flipped, '10:00'), seen(flipped, '11:00')]);
    expect(await day(flipped)).toMatchObject({ firstIn: w.at('10:00'), lastOut: w.at('11:00') });

    await setMode('monitoring');
    await recompute(flipped);
    expect((await day(flipped))?.firstIn ?? null).toBeNull();
    await setMode('inner');
  });
});

describe('inside cameras: occupancy', () => {
  it('reports people in view of inside cameras as an estimate and keeps door figures unchanged', async () => {
    await setMode('inner');
    const before = (await w.admin('GET', w.url('/occupancy'))).body;
    expect(before.sites[0].inView).toEqual({ people: 0, cameras: 0, estimate: true });
    w.edge.health({ cameras: [{ cameraId: w.cameras.spare, lastFrameAt: w.clock.now.toISOString(), framesAnalysed: 10, avgInferenceMs: 20, errors: 0, peopleInView: 7 }], models: { person: 'p', face: 'f', embedding: 'e' }, queued: 0, dropped: 0 });
    await waitFor(async () => (await w.admin('GET', w.url('/occupancy'))).body.sites[0].inView?.people === 7);
    const after = (await w.admin('GET', w.url('/occupancy'))).body;
    expect(after.sites[0].inView).toEqual({ people: 7, cameras: 1, estimate: true });
    expect(after.totals.inView).toEqual({ people: 7, estimate: true });
    expect(after.totals.total).toBe(before.totals.total);
    // An inside camera is not a door camera: it does not make the site "live".
    expect(after.sites[0].freshness).toBe(before.sites[0].freshness);
  });
});

describe('attendance engine: sightings', () => {
  const base = { date: '2026-12-01', timezone: 'UTC', shift: null, holiday: false, leave: false, adjustment: null, now: new Date('2026-12-02T12:00:00Z'), method: 'face' as const, enrolled: true, evidence: { coverageGap: false, unidentifiedEntries: false }, requireCleanEvidence: false, maxPresenceHours: 16 };
  const ev = (id: string, hm: string, direction: AttendanceInputEvent['direction']): AttendanceInputEvent => ({ id, at: new Date(`2026-12-01T${hm}:00Z`), direction, verified: true });

  it('a sighting after an exit starts a new session', () => {
    const r = computeDay({ ...base, events: [ev('1', '09:00', 'in'), ev('2', '12:00', 'out'), ev('3', '13:00', 'seen'), ev('4', '15:00', 'seen')] });
    expect(r.sessions.map((s) => [s.in.toISOString().slice(11, 16), s.out?.toISOString().slice(11, 16)])).toEqual([['09:00', '12:00'], ['13:00', '15:00']]);
    expect(r.lastOut?.toISOString().slice(11, 16)).toBe('15:00');
    expect(r.flags).not.toContain('multiple_entry');
  });
  it('a sighting before the door entry does not make the entry a duplicate', () => {
    const r = computeDay({ ...base, events: [ev('1', '09:00', 'seen'), ev('2', '09:30', 'in'), ev('3', '17:00', 'out')] });
    expect(r.flags).not.toContain('multiple_entry');
    expect(r.firstIn?.toISOString().slice(11, 16)).toBe('09:00');
  });
});
