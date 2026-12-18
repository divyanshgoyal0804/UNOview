/** Departments (with today's attendance) and shifts, holidays and leave. */
import { useState, type FormEvent } from 'react';
import { Button, ErrorNote, Field, Input, Panel, Section, Select, Tag, Toolbar, useData } from '../../components/ui';
import { Resource, Table, useAction } from '../../components/wfui';
import { todayIn, useWf, WEEKDAYS, type Analytics, type Shift } from '../../lib/wf';
import { EmployeePicker } from './pickers';

export function DepartmentsPage() {
  const { api, structure, reloadStructure, can, org, branchId } = useWf();
  const today = todayIn(org.timezone);
  const stats = useData(() => (can('reports.read') ? api.get<Analytics>('/analytics', { from: today, to: today, branchId }) : Promise.resolve(null)), []);
  const [name, setName] = useState('');
  const action = useAction();
  const add = (e: FormEvent) => {
    e.preventDefault();
    void action.run(async () => (await api.post('/departments', { name }), setName(''), reloadStructure()));
  };
  return (
    <>
      {(can('config.manage') || can('employees.manage')) && (
        <Toolbar className="items-end">
          <form onSubmit={add} className="flex flex-wrap items-end gap-3">
            <Field label="New department"><Input required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} /></Field>
            <Button type="submit" variant="primary" busy={action.busy}>Add department</Button>
          </form>
        </Toolbar>
      )}
      <ErrorNote error={action.error} />
      <Table
        empty="No departments yet. They are also created by employee import."
        head={['Department', 'Scheduled today', 'Present', 'Late', 'No record', 'Attendance', ...(can('config.manage') ? [''] : [])]}
        rows={structure.departments.map((d) => {
          const s = stats.data?.departments.find((x) => x.name === d.name);
          return {
            key: d.id,
            cells: [
              d.name,
              <span className="tabular">{s?.scheduled ?? 0}</span>,
              <span className="tabular">{s?.present ?? 0}</span>,
              <span className="tabular">{s?.late ?? 0}</span>,
              <span className="tabular">{s?.absent ?? 0}</span>,
              s?.percentage === null || s?.percentage === undefined ? <span className="text-muted">—</span> : <Tag tone={s.percentage >= 90 ? 'live' : s.percentage >= 70 ? 'warn' : 'off'} className="tabular">{s.percentage}%</Tag>,
              ...(can('config.manage')
                ? [<Button variant="ghost" onClick={() => window.confirm(`Delete ${d.name}? Employees keep their records without a department.`) && void action.run(async () => (await api.del(`/departments/${d.id}`), reloadStructure()))}>Delete</Button>]
                : []),
            ],
          };
        })}
      />
    </>
  );
}

const BLANK = { name: '', startTime: '09:00', endTime: '18:00', graceInMin: 10, graceOutMin: 10, breakMin: 60, expectedMin: 480, halfDayMin: 240, workingDays: [1, 2, 3, 4, 5] };

export function ShiftsPage() {
  const { api, structure, reloadStructure, branchId } = useWf();
  const [form, setForm] = useState<Omit<Shift, 'id' | 'archived'>>(BLANK);
  const [editing, setEditing] = useState<string | null>(null);
  const action = useAction();
  const save = (e: FormEvent) => {
    e.preventDefault();
    void action.run(async () => {
      if (editing) await api.put(`/shifts/${editing}`, form);
      else await api.post('/shifts', form);
      setForm(BLANK);
      setEditing(null);
      reloadStructure();
    });
  };
  const num = (key: 'graceInMin' | 'graceOutMin' | 'breakMin' | 'expectedMin' | 'halfDayMin', label: string) => (
    <Field label={label}><Input type="number" min={0} max={1440} required value={form[key]} onChange={(e) => setForm({ ...form, [key]: Number(e.target.value) })} /></Field>
  );

  return (
    <div className="space-y-10">
      <Section title="Shifts" description="Working hours that lateness, early leave and overtime are calculated from.">
      <Table
        empty="No shifts yet. Without a shift, presence is recorded but lateness is not."
        head={['Shift', 'Hours', 'Grace in / out', 'Break', 'Expected', 'Days', '']}
        rows={structure.shifts.filter((s) => !s.archived).map((s) => ({
          key: s.id,
          cells: [
            s.name,
            <span className="tabular">{s.startTime}–{s.endTime}{s.endTime <= s.startTime ? ' (+1 day)' : ''}</span>,
            <span className="tabular">{s.graceInMin} / {s.graceOutMin} min</span>,
            <span className="tabular">{s.breakMin} min</span>,
            <span className="tabular">{s.expectedMin} min</span>,
            s.workingDays.map((d) => WEEKDAYS[d]).join(' '),
            <div className="flex gap-2">
              <Button variant="ghost" onClick={() => (setEditing(s.id), setForm(s))}>Edit</Button>
              <Button variant="ghost" onClick={() => window.confirm(`Retire ${s.name}?`) && void action.run(async () => (await api.del(`/shifts/${s.id}`), reloadStructure()))}>Retire</Button>
            </div>,
          ],
        }))}
      />
      </Section>
      <Panel title={editing ? 'Edit shift' : 'New shift'}>
        <form onSubmit={save} className="space-y-3">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="Name"><Input required value={form.name} maxLength={120} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
            <Field label="Starts"><Input type="time" required value={form.startTime} onChange={(e) => setForm({ ...form, startTime: e.target.value })} /></Field>
            <Field label="Ends" hint="Earlier than the start means overnight."><Input type="time" required value={form.endTime} onChange={(e) => setForm({ ...form, endTime: e.target.value })} /></Field>
            {num('expectedMin', 'Expected minutes')}
            {num('graceInMin', 'Late after (grace min)')}
            {num('graceOutMin', 'Early leave grace (min)')}
            {num('breakMin', 'Unpaid break (min)')}
            {num('halfDayMin', 'Half day below (min)')}
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-1">
            {WEEKDAYS.map((d, i) => (
              <label key={d} className="flex min-h-11 items-center gap-1.5 text-sm sm:min-h-0">
                <input type="checkbox" checked={form.workingDays.includes(i)} onChange={(e) => setForm({ ...form, workingDays: e.target.checked ? [...form.workingDays, i].sort() : form.workingDays.filter((x) => x !== i) })} />
                {d}
              </label>
            ))}
          </div>
          <ErrorNote error={action.error} />
          <div className="flex gap-3 pt-1">
            <Button type="submit" variant="primary" busy={action.busy}>{editing ? 'Save shift' : 'Create shift'}</Button>
            {editing && <Button variant="ghost" onClick={() => (setEditing(null), setForm(BLANK))}>Cancel</Button>}
          </div>
        </form>
      </Panel>
      <Holidays />
      <Leaves key={branchId} />
    </div>
  );
}

function Holidays() {
  const { api, structure, reloadStructure } = useWf();
  const [f, setF] = useState({ date: '', name: '', branchId: '' });
  const action = useAction();
  const add = (e: FormEvent) => {
    e.preventDefault();
    void action.run(async () => (await api.post('/holidays', { ...f, branchId: f.branchId || null }), setF({ date: '', name: '', branchId: '' }), reloadStructure()));
  };
  return (
    <Panel title="Holidays">
      <form onSubmit={add} className="mb-3 flex flex-wrap items-end gap-3">
        <Field label="Date"><Input type="date" required value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></Field>
        <Field label="Name"><Input required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Applies to">
          <Select value={f.branchId} onChange={(e) => setF({ ...f, branchId: e.target.value })}>
            <option value="">All branches</option>
            {structure.branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </Select>
        </Field>
        <Button type="submit" busy={action.busy}>Add holiday</Button>
      </form>
      <ErrorNote error={action.error} />
      <ul className="divide-y divide-line text-sm">
        {structure.holidays.map((h) => (
          <li key={h.id} className="flex items-center justify-between gap-3 py-1.5">
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1"><span className="tabular">{h.date}</span><span className="font-medium">{h.name}</span><Tag>{structure.branches.find((b) => b.id === h.branchId)?.name ?? 'All branches'}</Tag></span>
            <Button variant="ghost" onClick={() => void action.run(async () => (await api.del(`/holidays/${h.id}`), reloadStructure()))}>Remove</Button>
          </li>
        ))}
        {!structure.holidays.length && <li className="py-3 text-muted">No holidays defined. Add one above and it counts as a day off for the branches it applies to.</li>}
      </ul>
    </Panel>
  );
}

interface Leave {
  id: string;
  fullName: string;
  from: string;
  to: string;
  type: string;
  status: string;
}

function Leaves() {
  const { api, can } = useWf();
  const leaves = useData(() => (can('attendance.read') ? api.get<{ leaves: Leave[] }>('/leaves') : Promise.resolve({ leaves: [] })), []);
  const [employee, setEmployee] = useState<{ id: string; fullName: string } | null>(null);
  const [f, setF] = useState({ from: '', to: '', type: 'Casual' });
  const action = useAction();
  const add = (e: FormEvent) => {
    e.preventDefault();
    void action.run(async () => (await api.post('/leaves', { employeeId: employee!.id, ...f }), setEmployee(null), leaves.reload()));
  };
  if (!can('attendance.correct')) return null;
  return (
    <Panel title="Approved leave">
      <form onSubmit={add} className="mb-3 space-y-3">
        <EmployeePicker value={employee} onChange={setEmployee} />
        <div className="flex flex-wrap items-end gap-3">
          <Field label="From"><Input type="date" required value={f.from} onChange={(e) => setF({ ...f, from: e.target.value, to: f.to || e.target.value })} /></Field>
          <Field label="To"><Input type="date" required value={f.to} min={f.from} onChange={(e) => setF({ ...f, to: e.target.value })} /></Field>
          <Field label="Type"><Input required maxLength={40} value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })} /></Field>
          <Button type="submit" disabled={!employee} busy={action.busy}>Add leave</Button>
        </div>
      </form>
      <ErrorNote error={action.error} />
      <Resource state={leaves}>
        {(d) => (
          <ul className="divide-y divide-line text-sm">
            {d.leaves.map((l) => (
              <li key={l.id} className="flex items-center justify-between gap-3 py-1.5">
                <span className="flex flex-wrap items-center gap-x-3 gap-y-1"><span className="font-medium">{l.fullName}</span><span className="tabular">{l.from} to {l.to}</span><Tag>{l.type}</Tag>{l.status === 'cancelled' && <Tag tone="off">Cancelled</Tag>}</span>
                {l.status === 'approved' && <Button variant="ghost" onClick={() => void action.run(async () => (await api.del(`/leaves/${l.id}`), leaves.reload()))}>Cancel</Button>}
              </li>
            ))}
            {!d.leaves.length && <li className="py-3 text-muted">No leave recorded.</li>}
          </ul>
        )}
      </Resource>
    </Panel>
  );
}
