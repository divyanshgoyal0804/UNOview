import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseXlsx, parseCsv } from '../src/modules/workforce/tabular.js';
import { createWorld, jpeg, waitFor, type Api, type World } from './workforce-helpers.js';

let w: World;
beforeAll(async () => {
  w = await createWorld();
}, 60_000);
afterAll(async () => {
  await w?.close();
});

const day = async (employeeId: string) => (await w.admin('GET', w.url(`/employees/${employeeId}/attendance`))).body.days.find((d: any) => d.date === w.date);

describe('tenancy and roles', () => {
  let outsider: Api;
  let guard: Api;
  let manager: Api;
  let otherOrg: string;
  let otherBranch: string;
  let otherEmployee: string;
  let mine: string;

  beforeAll(async () => {
    mine = await w.employee('T1');
    otherOrg = (await w.admin('POST', '/api/wf/orgs', { name: 'Globex', timezone: 'UTC' })).body.id;
    otherBranch = (await w.admin('POST', w.url('/branches', otherOrg), { name: 'Globex HQ' })).body.id;
    otherEmployee = (await w.admin('POST', w.url('/employees', otherOrg), { employeeCode: 'G1', fullName: 'Globex person', branchId: otherBranch })).body.id;
    outsider = await w.user('globex-hr');
    await w.admin('PUT', w.url('/members', otherOrg), { username: 'globex-hr', role: 'org_admin' });
    guard = await w.user('guard1', 'security_guard');
    const second = (await w.admin('POST', w.url('/branches'), { name: 'Annex' })).body.id;
    manager = await w.user('annex-mgr', 'branch_manager', [second]);
  });

  it('requires a sign-in', async () => {
    const res = await w.s.built.app.inject({ method: 'GET', url: w.url('/employees') });
    expect(res.statusCode).toBe(401);
  });

  it('hides other organisations completely', async () => {
    for (const path of ['/employees', '/structure', '/visits', '/occupancy', '/members']) {
      expect((await outsider('GET', w.url(path))).status, path).toBe(404);
    }
    expect((await outsider('GET', '/api/wf/me')).body.orgs.map((o: any) => o.name)).toEqual(['Globex']);
  });

  it('does not resolve another organisation’s records through your own', async () => {
    expect((await w.admin('GET', w.url(`/employees/${otherEmployee}`))).status).toBe(404);
    expect((await outsider('GET', w.url(`/employees/${mine}`, otherOrg))).status).toBe(404);
    const cross = await outsider('POST', w.url('/employees', otherOrg), { employeeCode: 'X', fullName: 'X', branchId: w.branchId });
    expect(cross.status).toBe(400);
    expect((await outsider('PUT', w.url(`/cameras/${w.cameras.spare}`, otherOrg), { mode: 'monitoring' })).status).toBe(404);
    expect((await outsider('PUT', w.url(`/sites/${w.siteId}`, otherOrg), { branchId: otherBranch })).status).toBe(403);
  });

  it('refuses another organisation’s branch when writing a report', async () => {
    const res = await outsider('POST', w.url('/reports', otherOrg), { branchId: w.branchId });
    expect(res.status).toBe(404);
    expect((await w.s.built.ctx.db.query('SELECT 1 FROM wf_reports WHERE org_id = $1', [otherOrg])).rows).toHaveLength(0);
  });

  it('stops a branch-limited reviewer assigning someone from a branch they cannot see', async () => {
    const annex = (await w.admin('GET', w.url('/structure'))).body.branches.find((b: any) => b.name === 'Annex').id;
    const annexSite = (await w.admin('POST', '/api/sites', { name: 'Annex site', mode: 'edge' })).body.site.id;
    await w.admin('PUT', w.url(`/sites/${annexSite}`), { branchId: annex });
    const sec = await w.user('annex-sec', 'security_manager', [annex]);
    const ev = (await w.s.built.ctx.db.query(
      "INSERT INTO wf_events (org_id, branch_id, site_id, direction, occurred_at, source, person_type, identity) VALUES ($1,$2,$3,'in',now(),'camera','unknown','unknown') RETURNING id",
      [w.orgId, annex, annexSite],
    )).rows[0].id;
    expect((await sec('POST', w.url(`/events/${ev}/review`), { action: 'assign_employee', employeeId: mine })).status).toBe(400);
    await w.s.built.ctx.db.query('DELETE FROM wf_events WHERE id = $1', [ev]);
    await w.admin('PUT', w.url(`/sites/${annexSite}`), { branchId: null });
  });

  it('shows an employee-only sign-in nothing about the organisation’s structure', async () => {
    const me = await w.user('only-self');
    await w.employee('T2', { username: 'only-self' });
    const s = (await me('GET', w.url('/structure'))).body;
    expect([s.sites, s.departments, s.shifts, s.locations, s.branches].map((x) => x.length)).toEqual([0, 0, 0, 0, 0]);
  });

  it('limits a security guard to visitors and head counts', async () => {
    expect((await guard('GET', w.url('/employees'))).status).toBe(403);
    expect((await guard('GET', w.url('/attendance'))).status).toBe(403);
    expect((await guard('GET', w.url('/events'))).status).toBe(403);
    expect((await guard('GET', w.url('/visits'))).status).toBe(200);
    const occ = await guard('GET', w.url('/occupancy'));
    expect(occ.status).toBe(200);
    expect(occ.body.sites.every((s: any) => s.people.length === 0)).toBe(true);
    expect((await guard('PATCH', w.url(''), { settings: { faceRecognition: true } })).status).toBe(403);
  });

  it('scopes a branch manager to their branch', async () => {
    expect((await manager('GET', w.url('/employees'))).body.total).toBe(0);
    expect((await manager('GET', w.url(`/employees/${mine}`))).status).toBe(404);
    expect((await manager('GET', w.url(`/attendance?branchId=${w.branchId}`))).status).toBe(403);
    expect((await manager('POST', w.url('/employees'), { employeeCode: 'Z', fullName: 'Z', branchId: w.branchId })).status).toBe(403);
  });
});

describe('employees', () => {
  it('creates, updates, searches and refuses duplicate IDs', async () => {
    const id = await w.employee('E100', { fullName: 'Asha Rao', designation: 'Engineer' });
    expect((await w.admin('POST', w.url('/employees'), { employeeCode: 'e100', fullName: 'Dup', branchId: w.branchId })).status).toBe(409);
    expect((await w.admin('PATCH', w.url(`/employees/${id}`), { designation: 'Lead' })).status).toBe(200);
    const found = (await w.admin('GET', w.url('/employees?q=asha'))).body;
    expect(found.total).toBe(1);
    expect(found.employees[0]).toMatchObject({ designation: 'Lead', shiftName: 'General', consent: 'none', enrolled: false, attendanceMethod: 'manual' });
  });

  it('imports all rows or none', async () => {
    const csv = (rows: string) => ({ format: 'csv', contentBase64: Buffer.from(`Employee ID,Full name,Branch,Department,Shift,Manager ID\n${rows}`).toString('base64') });
    const bad = await w.admin('POST', w.url('/employees/import'), csv('I1,One,Head Office,Sales,General,\nI2,Two,Nowhere,Sales,General,'));
    expect(bad.body).toMatchObject({ created: 0, errors: [{ row: 3 }] });
    expect((await w.admin('GET', w.url('/employees?q=I1'))).body.total).toBe(0);
    const good = await w.admin('POST', w.url('/employees/import'), csv('I1,One,head office,Sales,General,\nI2,Two,Head Office,Sales,,I1'));
    expect(good.body).toEqual({ created: 2, errors: [] });
    const two = (await w.admin('GET', w.url('/employees?q=I2'))).body.employees[0];
    expect(two).toMatchObject({ departmentName: 'Sales', managerName: 'One', consent: 'none', enrolled: false });
  });

  it('understands dates as Excel stores them', async () => {
    const body = { format: 'csv', contentBase64: Buffer.from('Employee ID,Full name,Branch,Joining date\nX1,Excel,Head Office,46023').toString('base64') };
    expect((await w.admin('POST', w.url('/employees/import'), body)).body).toEqual({ created: 1, errors: [] });
    expect((await w.admin('GET', w.url('/employees?q=X1'))).body.employees[0].joinedOn).toBe('2026-01-01');
  });

  it('archives without losing the record', async () => {
    const id = await w.employee('E-old');
    expect((await w.admin('POST', w.url(`/employees/${id}/status`), { status: 'archived' })).status).toBe(200);
    expect((await w.admin('GET', w.url('/employees?q=E-old'))).body.total).toBe(0);
    expect((await w.admin('GET', w.url('/employees?q=E-old&status=archived'))).body.total).toBe(1);
  });
});

describe('consent and face enrollment', () => {
  let id: string;
  let twin: string;
  const photo = jpeg('asha');

  beforeAll(async () => {
    id = await w.employee('F1');
    twin = await w.employee('F2');
    w.edge.faces.set(photo, [1, 0, 0, 0]);
    w.edge.faces.set(jpeg('asha2'), [0.9, 0.1, 0, 0]);
    w.edge.faces.set(jpeg('other'), [0, 1, 0, 0]);
  });
  const consent = (employee: string, version = '2026-01') => w.admin('POST', w.url(`/employees/${employee}/consent`), { version, reference: 'Signed form 12' });
  const enroll = (employee: string, images: string[]) => w.admin('POST', w.url(`/employees/${employee}/enrollment`), { images });

  it('is off until the organisation opts in', async () => {
    expect((await consent(id)).status).toBe(400);
    expect(w.edge.configs.at(-1)!.face).toBeNull();
    expect((await w.admin('PATCH', w.url(''), { settings: { faceRecognition: true } })).status).toBe(200);
  });

  it('never enrolls without a recorded consent for the current notice', async () => {
    expect((await enroll(id, [photo])).body.error.message).toMatch(/consent/);
    expect((await consent(id, 'old-version')).status).toBe(409);
    expect((await consent(id)).status).toBe(200);
    expect((await consent(id)).status).toBe(409);
  });

  it('rejects poor photos and photos of different people', async () => {
    expect((await enroll(id, [jpeg('blurry')])).body.error.message).toMatch(/blurred/);
    expect((await enroll(id, [photo, jpeg('other')])).body.error.message).toMatch(/same person/);
  });

  it('stores an encrypted template, never returns it, and sends it to the edge', async () => {
    expect((await enroll(id, [photo, jpeg('asha2')])).body).toEqual({ samples: 2 });
    const row = (await w.s.built.ctx.db.query('SELECT vector_enc FROM wf_face_templates WHERE employee_id = $1', [id])).rows[0];
    expect(row.vector_enc).toMatch(/^v1\./);
    const detail = await w.admin('GET', w.url(`/employees/${id}`));
    expect(detail.body.biometric).toMatchObject({ consent: 'granted', enrolled: true, samples: 2 });
    expect(detail.raw.toString()).not.toContain(row.vector_enc);
    await waitFor(() => w.edge.configs.at(-1)?.face?.templates.length === 1);
    expect(w.edge.configs.at(-1)!.face!.templates[0]!.employeeId).toBe(id);
    expect(w.edge.configs.at(-1)!.cameras.map((c) => c.mode).sort()).toEqual(['entry', 'exit']);
  });

  it('refuses a face that matches someone already enrolled', async () => {
    await consent(twin);
    expect((await enroll(twin, [photo])).status).toBe(409);
  });

  it('withdrawal deletes the template and removes it from the edge', async () => {
    expect((await w.admin('DELETE', w.url(`/employees/${id}/consent`))).status).toBe(200);
    expect((await w.s.built.ctx.db.query('SELECT 1 FROM wf_face_templates WHERE employee_id = $1', [id])).rows).toHaveLength(0);
    await waitFor(() => w.edge.configs.at(-1)?.face?.templates.length === 0);
    const detail = (await w.admin('GET', w.url(`/employees/${id}`))).body;
    expect(detail.biometric).toMatchObject({ consent: 'withdrawn', enrolled: false });
    expect(detail.employee.attendanceMethod).toBe('manual');
    const log = await w.s.built.ctx.db.query("SELECT action FROM audit_log WHERE target = $1 AND action LIKE 'wf.%'", [id]);
    expect(log.rows.map((r) => r.action)).toEqual(expect.arrayContaining(['wf.consent_granted', 'wf.enrolled', 'wf.consent_withdrawn']));
  });

  it('lets an employee manage their own consent', async () => {
    const me = await w.user('selfie');
    const mine = await w.employee('S1', { username: 'selfie' });
    expect((await me('GET', w.url('/self'))).body.employee.id).toBe(mine);
    expect((await me('POST', w.url('/self/consent'), { version: '2026-01', agree: true })).status).toBe(200);
    expect((await me('DELETE', w.url('/self/consent'))).status).toBe(200);
    expect((await me('GET', w.url(`/employees/${id}`))).status).toBe(403);
    expect((await me('GET', w.url('/attendance'))).status).toBe(403);
    expect((await me('GET', w.url('/self/attendance'))).status).toBe(200);
  });
});

describe('edge events and attendance', () => {
  let asha: string;

  beforeAll(async () => {
    asha = await w.employee('A1', { fullName: 'Attending Asha' });
    w.edge.faces.set(jpeg('att'), [0, 0, 1, 0]);
    await w.admin('POST', w.url(`/employees/${asha}/consent`), { version: '2026-01', reference: 'Form 1' });
    await w.admin('POST', w.url(`/employees/${asha}/enrollment`), { images: [jpeg('att')] });
  });

  const matched = (over = {}) => w.event({ identity: 'matched', employeeId: asha, score: 0.72, ...over });

  it('computes late arrival and checkout from camera events, idempotently', async () => {
    const entry = matched({ at: w.at('09:40') });
    const exit = matched({ at: w.at('18:05'), cameraId: w.cameras.exit, direction: 'out' });
    await w.edge.deliver([entry, exit]);
    await w.edge.deliver([entry, exit]); // resent after a lost ack
    const n = await w.s.built.ctx.db.query('SELECT count(*)::int AS n FROM wf_events WHERE employee_id = $1', [asha]);
    expect(n.rows[0].n).toBe(2);
    expect(await day(asha)).toMatchObject({ status: 'late', late: true, lateSec: 2400, firstIn: w.at('09:40'), lastOut: w.at('18:05'), verification: 'verified' });
  });

  it('suppresses a second camera seeing the same crossing', async () => {
    await w.edge.deliver([matched({ at: w.at('09:40').replace(':00.000Z', ':30.000Z') })]);
    const r = await w.s.built.ctx.db.query('SELECT suppressed FROM wf_events WHERE employee_id = $1 ORDER BY occurred_at', [asha]);
    expect(r.rows.map((x) => x.suppressed)).toEqual([false, true, false]);
  });

  it('acknowledges but ignores events from unconfigured cameras and bad timestamps', async () => {
    const wrong = matched({ cameraId: w.cameras.spare });
    const old = matched({ at: '2020-01-01T00:00:00.000Z' });
    await w.edge.deliver([wrong, old]);
    expect((await w.s.built.ctx.db.query('SELECT 1 FROM wf_events WHERE id = ANY($1::uuid[])', [[wrong.eventId, old.eventId]])).rows).toHaveLength(0);
  });

  it('keeps uncertain matches out of attendance until a person confirms them', async () => {
    const other = await w.employee('A2');
    w.edge.faces.set(jpeg('a2'), [0, 0, 0, 1]);
    await w.admin('POST', w.url(`/employees/${other}/consent`), { version: '2026-01', reference: 'Form 2' });
    await w.admin('POST', w.url(`/employees/${other}/enrollment`), { images: [jpeg('a2')] });
    const ev = w.event({ identity: 'uncertain', employeeId: other, score: 0.4, at: w.at('09:00') });
    await w.edge.deliver([ev]);
    expect(await day(other)).toMatchObject({ status: 'pending_verification', firstIn: null });
    const queue = (await w.admin('GET', w.url('/events?filter=pending'))).body.events;
    expect(queue.map((e: any) => e.id)).toEqual([ev.eventId]);
    expect((await w.admin('POST', w.url(`/events/${ev.eventId}/review`), { action: 'confirm' })).status).toBe(200);
    expect(await day(other)).toMatchObject({ firstIn: w.at('09:00'), status: 'incomplete' });
  });

  it('drops the identity of anyone without active consent', async () => {
    const noConsent = await w.employee('A3');
    const ev = w.event({ identity: 'matched', employeeId: noConsent, at: w.at('09:10') });
    await w.edge.deliver([ev]);
    const row = (await w.s.built.ctx.db.query('SELECT employee_id, identity, person_type FROM wf_events WHERE id = $1', [ev.eventId])).rows[0];
    expect(row).toEqual({ employee_id: null, identity: 'unknown', person_type: 'unknown' });
    // An unrecognised person entered, so a face-enrolled colleague with no record cannot be declared absent.
    expect((await day(noConsent)).status).toBe('absent'); // manual method: cameras are not their evidence
  });

  it('records the non-biometric alternative and supports corrections with approval', async () => {
    const me = await w.user('manual-emp');
    const id = await w.employee('M1', { username: 'manual-emp' });
    w.clock.now = new Date(w.at('18:00'));
    expect((await w.admin('POST', w.url('/attendance/record'), { employeeId: id, direction: 'in', at: w.at('09:00') })).status).toBe(201);
    w.clock.now = new Date(w.at('23:30'));
    expect(await day(id)).toMatchObject({ status: 'incomplete', flags: expect.arrayContaining(['missing_checkout']) });

    const asked = await me('POST', w.url('/self/corrections'), { date: w.date, lastOut: w.at('18:00'), reason: 'Left at six' });
    expect(asked.status).toBe(201);
    expect((await day(id)).status).toBe('incomplete');
    expect((await me('POST', w.url(`/corrections/${asked.body.id}/decide`), { approve: true })).status).toBe(403);
    expect((await w.admin('POST', w.url(`/corrections/${asked.body.id}/decide`), { approve: true })).status).toBe(200);
    expect(await day(id)).toMatchObject({ status: 'present', verification: 'manual', workSec: 9 * 3600 });
  });

  it('applies holidays and leave', async () => {
    const id = await w.employee('L1');
    await w.admin('POST', w.url('/leaves'), { employeeId: id, from: w.date, to: w.date, type: 'casual' });
    expect((await day(id)).status).toBe('on_leave');
  });
});

describe('visitors and occupancy', () => {
  let visit: any;
  let guard: Api;
  beforeAll(async () => {
    guard = await w.user('guard2', 'security_guard');
    await w.admin('PATCH', w.url(''), { settings: { visitorApprovalRequired: true } });
  });

  it('registers, requires approval, then checks in and out by pass', async () => {
    const created = await guard('POST', w.url('/visits'), { siteId: w.siteId, fullName: 'Vik Visitor', company: 'Parcel Co', category: 'delivery', expectedMin: 30 });
    expect(created.status).toBe(201);
    visit = created.body.visit;
    expect(visit).toMatchObject({ status: 'pending_approval', passCode: expect.stringMatching(/^[2-9A-Z]{10}$/) });
    expect((await guard('POST', w.url(`/visits/${visit.id}/checkin`))).status).toBe(409);
    expect((await guard('POST', w.url(`/visits/${visit.id}/approve`))).status).toBe(403);
    expect((await w.admin('POST', w.url(`/visits/${visit.id}/approve`))).status).toBe(200);
    w.clock.now = new Date(w.at('12:00'));
    const before = (await guard('GET', w.url('/occupancy'))).body.totals;
    expect((await guard('POST', w.url('/visits/pass'), { code: visit.passCode.toLowerCase(), action: 'checkin' })).body.visit.status).toBe('checked_in');
    expect((await guard('POST', w.url('/visits/pass'), { code: visit.passCode, action: 'checkin' })).status).toBe(409);
    // A visitor who arrived since the last half-hour mark still shows at the end of today's series.
    w.clock.now = new Date(w.at('12:07'));
    const occupancy = (await guard('GET', w.url('/occupancy'))).body;
    const during = occupancy.totals;
    expect(occupancy.sites[0].series.at(-1)).toEqual({ at: w.at('12:07'), total: during.total });
    expect(during.visitors).toBe(before.visitors + 1);

    w.clock.now = new Date(w.at('13:00'));
    expect((await w.admin('GET', w.url('/visits?active=true'))).body.visits[0]).toMatchObject({ id: visit.id, overdue: true });
    expect((await guard('POST', w.url(`/visits/${visit.id}/checkout`))).body.visit.status).toBe('checked_out');
    expect((await guard('GET', w.url('/occupancy'))).body.totals.visitors).toBe(before.visitors);
    w.clock.now = new Date(w.at('23:30'));
  });

  it('lets security reconcile the unidentified count', async () => {
    w.clock.now = new Date(w.at('14:00'));
    expect((await w.admin('POST', w.url('/occupancy/corrections'), { siteId: w.siteId, unknownCount: 4, reason: 'head count' })).status).toBe(201);
    const occ = (await w.admin('GET', w.url('/occupancy'))).body;
    expect(occ.sites[0].unknown).toBe(4);
    // No edge health has been reported, so the numbers are explicitly not live.
    expect(occ.sites[0].freshness).toBe('stale');
    w.clock.now = new Date(w.at('23:30'));
  });

  it('becomes live once the edge reports fresh frames', async () => {
    const frame = w.clock.now.toISOString();
    const cam = (cameraId: string) => ({ cameraId, lastFrameAt: frame, framesAnalysed: 10, avgInferenceMs: 40, errors: 0 });
    w.edge.health({ cameras: [cam(w.cameras.entry), cam(w.cameras.exit)], models: { person: 'yolox_s', face: 'yunet', embedding: 'sface' }, queued: 0, dropped: 0 });
    await waitFor(async () => (await w.admin('GET', w.url('/occupancy'))).body.sites[0].freshness === 'live');
    const health = (await w.admin('GET', w.url('/health'))).body;
    expect(health.edges[0]).toMatchObject({ online: true, models: { face: 'yunet' }, status: { enabled: true } });
    expect(health.cameras.every((c: any) => c.online)).toBe(true);
  });
});

describe('dashboards, reports and exports', () => {
  it('builds the overview and the summary from the records', async () => {
    const o = (await w.admin('GET', w.url('/overview'))).body;
    expect(o.totalEmployees).toBeGreaterThan(5);
    expect(o.attendance.late).toBe(1);
    expect(o.visitors.arrived).toBe(1);
    const report = (await w.admin('POST', w.url('/reports'), {})).body;
    expect(report.data).toMatchObject({ late: 1, visitorsRegistered: 1, present: o.attendance.present, absent: o.attendance.absent });
    expect(report.summary).toContain(`${report.data.present} employees recorded attendance`);
    expect(report.summary).toContain('1 employee arrived after their scheduled shift.');
    const csv = await w.admin('GET', w.url(`/reports/${report.id}/download?format=csv`));
    expect(csv.headers['content-disposition']).toContain('attachment');
    expect(parseCsv(csv.raw.toString()).find((r) => r[0] === 'late')).toEqual(['late', '1']);
  });

  it('exports attendance as CSV and XLSX', async () => {
    const csv = parseCsv((await w.admin('GET', w.url('/export/attendance'))).raw.toString());
    const xlsx = parseXlsx((await w.admin('GET', w.url('/export/attendance?format=xlsx'))).raw);
    expect(csv[0]![1]).toBe('Employee ID');
    expect(xlsx.length).toBe(csv.length);
    expect(csv.find((r) => r[1] === 'A1')).toEqual(expect.arrayContaining(['Attending Asha', '09:40', '18:05', 'late']));
  });

  it('serves trends and distributions', async () => {
    const a = (await w.admin('GET', w.url('/analytics'))).body;
    expect(a.daily).toHaveLength(14);
    expect(a.daily.at(-1).late).toBe(1);
    expect(a.arrivalsByHour[9].count).toBeGreaterThan(0);
    expect(a.visitorsByDay.at(-1).count).toBe(1);
    expect(a.departments.some((d: any) => d.name === 'Sales')).toBe(true);
  });

  it('filters the attendance table', async () => {
    const late = (await w.admin('GET', w.url('/attendance?status=late'))).body;
    expect(late.rows.map((r: any) => r.employeeCode)).toEqual(['A1']);
    expect((await w.admin('GET', w.url('/attendance?q=asha'))).body.total).toBeGreaterThan(0);
  });
});

describe('jobs: notifications, summaries and retention', () => {
  it('sends each summary and alert once', async () => {
    await w.admin('PATCH', w.url(''), { settings: { summaryEmails: ['hr@example.com'], summaryTime: '20:00' } });
    const jobs = w.s.built.ctx.workforce.jobs;
    await jobs.tick();
    await jobs.tick();
    const list = (await w.admin('GET', w.url('/notifications'))).body.notifications;
    const summaries = list.filter((n: any) => n.type === 'dailySummary' && n.branchId === null);
    expect(summaries).toHaveLength(1);
    expect(new Set(list.map((n: any) => `${n.type}|${n.title}|${n.body}`)).size).toBe(list.length);
    await waitFor(() => w.mails.length > 0);
    expect(w.mails.filter((m) => m.subject.includes('Acme'))).toHaveLength(1);
    expect(w.mails[0]!.attachments![0]!.filename).toMatch(/\.csv$/);
    const history = (await w.admin('GET', w.url('/reports'))).body.reports;
    expect(history.some((r: any) => r.branchName === 'Head Office')).toBe(true);
    expect((await w.admin('POST', w.url('/notifications/read'))).status).toBe(200);
    expect((await w.admin('GET', w.url('/notifications'))).body.notifications.every((n: any) => n.read)).toBe(true);
  });

  it('records a coverage gap when cameras stop and alerts about the edge', async () => {
    const real = w.clock.now;
    w.clock.now = new Date(real.getTime() + 10 * 60_000);
    const org = await (await import('../src/modules/workforce/org.js')).loadOrg(w.s.built.ctx.db, w.orgId);
    await w.s.built.ctx.workforce.jobs.monitor(org);
    await w.s.built.ctx.workforce.jobs.monitor(org);
    expect((await w.s.built.ctx.db.query('SELECT 1 FROM wf_coverage_gaps WHERE to_at IS NULL')).rows).toHaveLength(2);
    const list = (await w.admin('GET', w.url('/notifications'))).body.notifications;
    expect(list.filter((n: any) => n.type === 'edgeOffline')).toHaveLength(1);
    w.clock.now = real;
  });

  it('applies retention: old observations deleted, old visitors anonymised', async () => {
    const real = w.clock.now;
    w.clock.now = new Date(real.getTime() + 400 * 86_400_000);
    const org = await (await import('../src/modules/workforce/org.js')).loadOrg(w.s.built.ctx.db, w.orgId);
    await w.s.built.ctx.workforce.jobs.purge(org);
    const db = w.s.built.ctx.db;
    expect((await db.query('SELECT count(*)::int AS n FROM wf_events WHERE org_id = $1', [w.orgId])).rows[0].n).toBe(0);
    expect((await db.query('SELECT full_name, company FROM wf_visits WHERE org_id = $1', [w.orgId])).rows).toEqual([{ full_name: 'Removed visitor', company: null }]);
    // Attendance history is preserved.
    expect((await db.query('SELECT count(*)::int AS n FROM wf_attendance_days WHERE org_id = $1', [w.orgId])).rows[0].n).toBeGreaterThan(0);
    w.clock.now = real;
  });
});

describe('face recognition disabled entirely', () => {
  it('keeps attendance and visitors working but refuses biometrics', async () => {
    const off = await createWorld({ WORKFORCE_FACE_RECOGNITION: 'false' });
    try {
      await off.admin('PATCH', off.url(''), { settings: { faceRecognition: true } });
      const id = await off.employee('N1');
      expect((await off.admin('POST', off.url(`/employees/${id}/consent`), { version: '2026-01', reference: 'x-1' })).status).toBe(400);
      await waitFor(() => off.edge.configs.length > 1);
      expect(off.edge.configs.at(-1)!.face).toBeNull();
      await off.edge.deliver([off.event({ identity: 'matched', employeeId: id })]);
      expect((await off.s.built.ctx.db.query('SELECT employee_id FROM wf_events')).rows).toEqual([{ employee_id: null }]);
      off.clock.now = new Date(off.at('10:00'));
      expect((await off.admin('POST', off.url('/attendance/record'), { employeeId: id, direction: 'in', at: off.at('09:00') })).status).toBe(201);
      expect((await off.admin('POST', off.url('/visits'), { siteId: off.siteId, fullName: 'V' })).status).toBe(201);
    } finally {
      await off.close();
    }
  }, 60_000);
});
