/** Attendance table with filters and export, manual check-in/out, sighting review and correction requests. */
import { useState, type FormEvent } from 'react';
import { Button, Empty, FaceThumb, ErrorNote, Field, Input, linkCls, Notice, Panel, Segmented, Select, Tag, Toolbar, ToolbarSpacer, toolbarSelectCls, useData, usePoll } from '../../components/ui';
import { Dialog, Resource, Table, useAction } from '../../components/wfui';
import { clock, STATUS_LABEL, todayIn, useWf, words, zonedIso, type AttendanceRow, type Correction, type EntryEvent, type Visit } from '../../lib/wf';
import { AttendanceTable } from './AttendanceTable';
import { EmployeePicker } from './pickers';

const PAGE = 100;
type View = 'records' | 'record' | 'review' | 'corrections';

export function AttendancePage() {
  const { can } = useWf();
  const views: { value: View; label: string }[] = [
    ...(can('attendance.read') ? [{ value: 'records' as const, label: 'Records' }] : []),
    ...(can('attendance.record') ? [{ value: 'record' as const, label: 'Manual check-in' }] : []),
    ...(can('events.review') ? [{ value: 'review' as const, label: 'Review sightings' }] : []),
    ...(can('attendance.correct') ? [{ value: 'corrections' as const, label: 'Correction requests' }] : []),
  ];
  const [view, setView] = useState<View>(views[0]?.value ?? 'records');
  return (
    <>
      {views.length > 1 && <div className="scroll-thin overflow-x-auto"><Segmented label="Attendance view" value={view} onChange={setView} options={views} /></div>}
      {!views.length && <Empty icon="rules" title="No attendance access">Your role cannot view or record attendance.</Empty>}
      {view === 'records' && <Records />}
      {view === 'record' && <ManualRecord />}
      {view === 'review' && <Review />}
      {view === 'corrections' && <Corrections />}
    </>
  );
}

function Records() {
  const { api, branchId, org, structure, can } = useWf();
  const today = todayIn(org.timezone);
  const [f, setF] = useState({ from: today, to: today, departmentId: '', status: '', q: '', offset: 0 });
  const set = (patch: Partial<typeof f>) => setF((v) => ({ ...v, offset: 0, ...patch }));
  const query = { from: f.from, to: f.to, branchId, departmentId: f.departmentId, status: f.status, q: f.q };
  const data = useData(() => api.get<{ rows: AttendanceRow[]; total: number }>('/attendance', { ...query, limit: PAGE, offset: f.offset }), [f]);
  usePoll(() => data.refresh(), 30_000);

  return (
    <>
      <Toolbar>
        <label className="flex items-center gap-2 text-sm text-muted">From<Input type="date" value={f.from} max={f.to} onChange={(e) => e.target.value && set({ from: e.target.value })} className="!w-auto" /></label>
        <label className="flex items-center gap-2 text-sm text-muted">To<Input type="date" value={f.to} min={f.from} max={today} onChange={(e) => e.target.value && set({ to: e.target.value })} className="!w-auto" /></label>
        <select aria-label="Department" className={toolbarSelectCls} value={f.departmentId} onChange={(e) => set({ departmentId: e.target.value })}>
          <option value="">All departments</option>
          {structure.departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
        <select aria-label="Status" className={toolbarSelectCls} value={f.status} onChange={(e) => set({ status: e.target.value })}>
          <option value="">All statuses</option>
          {['present', 'late', 'half_day', 'absent', 'incomplete', 'pending_verification', 'on_leave', 'holiday', 'weekly_off', 'expected'].map((s) => <option key={s} value={s}>{STATUS_LABEL[s]!.label}</option>)}
        </select>
        <Input aria-label="Search employees" placeholder="Search name or employee ID" value={f.q} onChange={(e) => set({ q: e.target.value })} className="!w-full sm:!w-56" />
        <ToolbarSpacer />
        {can('reports.read') && (
          <>
            <a className={`${linkCls} px-2`} href={api.url('/export/attendance', { ...query, format: 'csv' })} download>Export CSV</a>
            <a className={`${linkCls} px-2`} href={api.url('/export/attendance', { ...query, format: 'xlsx' })} download>Export Excel</a>
          </>
        )}
      </Toolbar>
      <Resource state={data}>
        {(d) => (
          <>
            <AttendanceTable rows={d.rows} timezone={org.timezone} showDate={f.from !== f.to} />
            {d.total > PAGE && (
              <div className="flex items-center justify-end gap-3 text-sm text-muted">
                <span className="tabular">{f.offset + 1}–{Math.min(f.offset + PAGE, d.total)} of {d.total}</span>
                <Button disabled={!f.offset} onClick={() => setF((v) => ({ ...v, offset: Math.max(0, v.offset - PAGE) }))}>Previous</Button>
                <Button disabled={f.offset + PAGE >= d.total} onClick={() => setF((v) => ({ ...v, offset: v.offset + PAGE }))}>Next</Button>
              </div>
            )}
          </>
        )}
      </Resource>
      <p className="max-w-2xl text-xs text-faint">Times show presence on the premises, from entry and exit records. They are not proof of work performed.</p>
    </>
  );
}

function ManualRecord() {
  const { api, org } = useWf();
  const [employee, setEmployee] = useState<{ id: string; fullName: string } | null>(null);
  const [time, setTime] = useState('');
  const [done, setDone] = useState('');
  const action = useAction();
  const record = (direction: 'in' | 'out') =>
    void action.run(async () => {
      setDone('');
      const at = time ? zonedIso(todayIn(org.timezone), time, org.timezone) : undefined;
      await api.post('/attendance/record', { employeeId: employee!.id, direction, ...(at && { at }) });
      setDone(`Recorded ${direction === 'in' ? 'check-in' : 'check-out'} for ${employee!.fullName}.`);
      setEmployee(null);
      setTime('');
    });
  return (
    <Panel title="Manual check-in or check-out" className="max-w-xl">
    <div className="space-y-4">
      <p className="text-sm text-muted">For employees who do not use camera recognition, or when a camera missed someone.</p>
      <EmployeePicker value={employee} onChange={setEmployee} />
      <Field label="Time today" hint="Leave empty to record the current time.">
        <Input type="time" value={time} onChange={(e) => setTime(e.target.value)} />
      </Field>
      <div className="flex gap-3">
        <Button variant="primary" disabled={!employee} busy={action.busy} onClick={() => record('in')}>Check in</Button>
        <Button disabled={!employee} busy={action.busy} onClick={() => record('out')}>Check out</Button>
      </div>
      <ErrorNote error={action.error} />
      {done && <p role="status"><Tag tone="live">{done}</Tag></p>}
    </div>
    </Panel>
  );
}

function Review() {
  const { api, branchId, org, can } = useWf();
  const [filter, setFilter] = useState<'pending' | 'unidentified' | 'all'>('pending');
  const [date, setDate] = useState(() => todayIn(org.timezone));
  const events = useData(() => api.get<{ events: EntryEvent[] }>('/events', { filter, date, branchId, limit: 200 }), [filter, date]);
  const visits = useData(() => (can('visitors.read') ? api.get<{ visits: Visit[] }>('/visits', { branchId }) : Promise.resolve({ visits: [] })), []);
  const [assigning, setAssigning] = useState<string | null>(null);
  const [faces, setFaces] = useState<EntryEvent | null>(null);
  const action = useAction();
  const review = (id: string, body: Record<string, string>) =>
    void action.run(async () => {
      await api.post(`/events/${id}/review`, body);
      setAssigning(null);
      events.reload();
    });
  const openVisits = visits.data?.visits.filter((v) => v.status === 'approved' || v.status === 'checked_in') ?? [];

  return (
    <>
      <Toolbar>
        <Segmented label="Which sightings" value={filter} onChange={setFilter} options={[{ value: 'pending', label: 'Uncertain matches' }, { value: 'unidentified', label: 'Unidentified' }, { value: 'all', label: 'All' }]} />
        {filter !== 'pending' && <Input aria-label="Date" type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} className="!w-auto" />}
      </Toolbar>
      <Notice>A camera never names an unregistered person. Link a sighting to a visit or an employee only when you can verify who it was.</Notice>
      <ErrorNote error={action.error} />
      <Resource state={events}>
        {(d) => (
          <Table
            empty={filter === 'pending' ? 'No uncertain matches are waiting.' : 'No sightings on this date.'}
            head={['Time', 'Camera', 'Direction', 'Face', 'Person', 'Match', 'Action']}
            rows={d.events.map((e) => ({
              key: e.id,
              cells: [
                <span className="whitespace-nowrap tabular">{new Date(e.at).toLocaleDateString()} {clock(e.at, org.timezone)}</span>,
                e.cameraName ?? (e.source === 'camera' ? 'Removed camera' : 'Recorded by staff'),
                e.direction === 'seen' ? 'Seen' : e.direction === 'in' ? 'In' : 'Out',
                e.faces > 0 ? (
                  <button type="button" onClick={() => setFaces(e)} className="flex items-center gap-2 rounded-md text-left text-xs text-accent hover:underline" aria-label={`Show ${e.faces} pictures of this person`}>
                    <FaceThumb src={api.url(`/events/${e.id}/faces/0`)} size="md" />
                    {e.faces > 1 && <Tag tone="accent">+{e.faces - 1}</Tag>}
                  </button>
                ) : (
                  <span className="text-faint">—</span>
                ),
                e.employeeName ? <span className="flex items-center gap-2">{e.employeeName}{e.review === 'pending' && <Tag tone="warn">Suggested</Tag>}</span> : e.visitorName ? e.visitorName : <Tag tone="warn">Unidentified</Tag>,
                <span className="capitalize text-muted">{words(e.identity)}{e.score !== null ? ` ${e.score.toFixed(2)}` : ''}{e.suppressed ? ' · duplicate' : ''}</span>,
                assigning === e.id ? (
                  <div className="flex min-w-64 flex-col gap-2">
                    <EmployeePicker value={null} onChange={(p) => p && review(e.id, { action: 'assign_employee', employeeId: p.id })} />
                    {openVisits.length > 0 && (
                      <Select aria-label="Visit" defaultValue="" onChange={(ev) => ev.target.value && review(e.id, { action: 'assign_visit', visitId: ev.target.value })}>
                        <option value="">or choose a visitor…</option>
                        {openVisits.map((v) => <option key={v.id} value={v.id}>{v.fullName} ({v.category})</option>)}
                      </Select>
                    )}
                    <Button variant="ghost" onClick={() => setAssigning(null)}>Cancel</Button>
                  </div>
                ) : (
                  <div className="flex gap-2">
                    {e.review === 'pending' && <Button onClick={() => review(e.id, { action: 'confirm' })}>Confirm</Button>}
                    {e.source === 'camera' && <Button variant="ghost" onClick={() => setAssigning(e.id)}>Identify</Button>}
                    {e.review !== 'rejected' && (e.review === 'pending' || e.employeeId) && e.source === 'camera' && <Button variant="danger" onClick={() => review(e.id, { action: 'reject' })}>Not them</Button>}
                  </div>
                ),
              ],
            }))}
          />
        )}
      </Resource>
      {faces && (
        <Dialog title={`Unidentified person · ${faces.cameraName ?? ''} · ${clock(faces.at, org.timezone)}`} onClose={() => setFaces(null)} wide>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {Array.from({ length: faces.faces }, (_, i) => (
              <img key={i} src={api.url(`/events/${faces.id}/faces/${i}`)} alt={`Picture ${i + 1} of ${faces.faces}`} className="aspect-square w-full rounded-xl object-cover shadow-[inset_0_0_0_1px_rgb(255_255_255/0.1)]" />
            ))}
          </div>
          <p className="mt-3 text-xs text-muted">Clearest first. Viewing is recorded in the audit log. Use Identify to link this sighting to a visitor or employee once you know who it was.</p>
          <div className="mt-4 flex justify-end gap-2">
            <Button
              variant="danger"
              busy={action.busy}
              onClick={() =>
                window.confirm('Delete these pictures now? The sighting itself is kept.') &&
                void action.run(async () => {
                  await api.del(`/events/${faces.id}/faces`);
                  setFaces(null);
                  events.reload();
                })
              }
            >
              Delete pictures
            </Button>
          </div>
        </Dialog>
      )}
    </>
  );
}

function Corrections() {
  const { api, org } = useWf();
  const data = useData(() => api.get<{ corrections: Correction[] }>('/corrections'), []);
  const action = useAction();
  const decide = (id: string, approve: boolean) =>
    void action.run(async () => {
      await api.post(`/corrections/${id}/decide`, { approve });
      data.reload();
    });
  return (
    <>
      <ErrorNote error={action.error} />
      <Resource state={data}>
        {(d) => (
          <Table
            empty="No correction requests are waiting."
            head={['Employee', 'Date', 'Requested change', 'Reason', 'Decision']}
            rows={d.corrections.map((c) => ({
              key: c.id,
              cells: [
                `${c.fullName} (${c.employeeCode})`,
                <span className="tabular">{c.date}</span>,
                [c.firstIn && `in ${clock(c.firstIn, org.timezone)}`, c.lastOut && `out ${clock(c.lastOut, org.timezone)}`, c.status && words(c.status)].filter(Boolean).join(', '),
                c.reason,
                <div className="flex gap-2">
                  <Button onClick={() => decide(c.id, true)} busy={action.busy}>Approve</Button>
                  <Button variant="danger" onClick={() => decide(c.id, false)} busy={action.busy}>Reject</Button>
                </div>,
              ],
            }))}
          />
        )}
      </Resource>
    </>
  );
}

/** Correction form shared by HR and self-service. */
export function CorrectionForm({ onSubmit, submitLabel }: { onSubmit: (body: Record<string, unknown>) => Promise<unknown>; submitLabel: string }) {
  const { org } = useWf();
  const [f, setF] = useState({ date: todayIn(org.timezone), inTime: '', outTime: '', nextDay: false, status: '', reason: '' });
  const action = useAction();
  const [sent, setSent] = useState(false);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const outDate = f.nextDay ? new Date(Date.parse(`${f.date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10) : f.date;
    void action.run(async () => {
      await onSubmit({
        date: f.date,
        reason: f.reason,
        firstIn: f.inTime ? zonedIso(f.date, f.inTime, org.timezone) : null,
        lastOut: f.outTime ? zonedIso(outDate, f.outTime, org.timezone) : null,
        status: f.status || null,
      });
      setSent(true);
      setF((v) => ({ ...v, inTime: '', outTime: '', status: '', reason: '' }));
    });
  };
  return (
    <form onSubmit={submit} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-4">
        <Field label="Date"><Input type="date" required value={f.date} max={todayIn(org.timezone)} onChange={(e) => setF({ ...f, date: e.target.value })} /></Field>
        <Field label="Check-in"><Input type="time" value={f.inTime} onChange={(e) => setF({ ...f, inTime: e.target.value })} /></Field>
        <Field label="Check-out"><Input type="time" value={f.outTime} onChange={(e) => setF({ ...f, outTime: e.target.value })} /></Field>
        <Field label="Status">
          <Select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}>
            <option value="">Calculate from times</option>
            <option value="present">Present</option>
            <option value="half_day">Half day</option>
            <option value="on_leave">On leave</option>
            <option value="absent">Absent</option>
          </Select>
        </Field>
      </div>
      <label className="flex items-center gap-2 text-sm text-muted">
        <input type="checkbox" checked={f.nextDay} onChange={(e) => setF({ ...f, nextDay: e.target.checked })} /> Check-out was the next day (overnight shift)
      </label>
      <Field label="Reason"><Input required minLength={3} maxLength={500} value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} /></Field>
      <ErrorNote error={action.error} />
      <div className="flex items-center gap-3">
        <Button type="submit" variant="primary" busy={action.busy}>{submitLabel}</Button>
        {sent && <Tag tone="live" className="[&]:inline-flex"><span role="status">Saved</span></Tag>}
      </div>
    </form>
  );
}
