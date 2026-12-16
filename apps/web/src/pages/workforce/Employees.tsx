/** Employee list, create/edit/import, profile with consent and enrollment, and employee self-service. */
import { useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router';
import { Button, Dot, Empty, ErrorNote, Field, Input, linkCls, Notice, Panel, Select, toolbarSelectCls, useData } from '../../components/ui';
import { Badge, Dialog, Resource, Table, useAction } from '../../components/wfui';
import { clock, duration, fileToBase64, todayIn, toJpegBase64, useWf, WEEKDAYS, words, type AttendanceHistory, type Biometric, type Employee, type WfFaceSample } from '../../lib/wf';
import { CorrectionForm } from './Attendance';
import { EmployeePicker } from './pickers';

const PAGE = 100;

export function EmployeesPage() {
  const { api, branchId, structure, can } = useWf();
  const [f, setF] = useState({ q: '', departmentId: '', status: '', offset: 0 });
  const set = (patch: Partial<typeof f>) => setF((v) => ({ ...v, offset: 0, ...patch }));
  const data = useData(() => api.get<{ employees: Employee[]; total: number }>('/employees', { ...f, branchId, limit: PAGE }), [f]);
  const [dialog, setDialog] = useState<'add' | 'import' | null>(null);
  const done = () => {
    setDialog(null);
    data.reload();
  };

  return (
    <>
      <div className="flex flex-wrap items-center gap-3">
        <Input aria-label="Search employees" placeholder="Name or employee ID" value={f.q} onChange={(e) => set({ q: e.target.value })} className="!w-60" />
        <select aria-label="Department" className={toolbarSelectCls} value={f.departmentId} onChange={(e) => set({ departmentId: e.target.value })}>
          <option value="">All departments</option>
          {structure.departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
        <select aria-label="Status" className={toolbarSelectCls} value={f.status} onChange={(e) => set({ status: e.target.value })}>
          <option value="">Active and inactive</option>
          <option value="active">Active</option>
          <option value="inactive">Inactive</option>
          <option value="archived">Archived</option>
        </select>
        <span className="flex-1" />
        {can('employees.manage') && (
          <>
            <Button onClick={() => setDialog('import')}>Import CSV or Excel</Button>
            <Button variant="primary" onClick={() => setDialog('add')} disabled={!structure.branches.length}>Add employee</Button>
          </>
        )}
      </div>
      {!structure.branches.length && <Notice>Create a branch under Settings before adding employees.</Notice>}
      <Resource state={data}>
        {(d) => (
          <>
            <Table
              empty="No employees match."
              head={['Employee ID', 'Name', 'Department', 'Designation', 'Branch', 'Shift', 'Attendance by', 'Status']}
              rows={d.employees.map((e) => ({
                key: e.id,
                cells: [
                  <span className="tabular">{e.employeeCode}</span>,
                  <Link className={linkCls} to={`/workforce/employees/${e.id}`}>{e.fullName}</Link>,
                  e.departmentName ?? '—',
                  e.designation ?? '—',
                  e.branchName,
                  e.shiftName ?? 'None',
                  e.enrolled ? 'Face recognition' : 'Manual',
                  <span className="inline-flex items-center gap-1.5 capitalize"><Dot tone={e.status === 'active' ? 'live' : 'idle'} />{e.status}</span>,
                ],
              }))}
            />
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
      {dialog === 'add' && <Dialog title="Add employee" wide onClose={() => setDialog(null)}><EmployeeForm onSaved={done} /></Dialog>}
      {dialog === 'import' && <Dialog title="Import employees" onClose={done}><ImportForm /></Dialog>}
    </>
  );
}

function EmployeeForm({ employee, onSaved }: { employee?: Employee; onSaved: () => void }) {
  const { api, structure, branchId } = useWf();
  const [f, setF] = useState({
    employeeCode: employee?.employeeCode ?? '',
    fullName: employee?.fullName ?? '',
    branchId: employee?.branchId ?? (branchId || structure.branches[0]?.id || ''),
    siteId: employee?.siteId ?? '',
    locationId: employee?.locationId ?? '',
    departmentId: employee?.departmentId ?? '',
    designation: employee?.designation ?? '',
    email: employee?.email ?? '',
    phone: employee?.phone ?? '',
    joinedOn: employee?.joinedOn ?? '',
    shiftId: employee?.shiftId ?? '',
    username: employee?.username ?? '',
    expectedHours: employee?.expectedMin ? String(employee.expectedMin / 60) : '',
    graceInMin: employee?.graceInMin !== null && employee?.graceInMin !== undefined ? String(employee.graceInMin) : '',
    workingDays: employee?.workingDays ?? ([] as number[]),
  });
  const [manager, setManager] = useState<{ id: string; fullName: string } | null>(employee?.managerId ? { id: employee.managerId, fullName: employee.managerName ?? '' } : null);
  const action = useAction();
  const bind = (key: keyof typeof f) => ({ value: f[key] as string, onChange: (e: { target: { value: string } }) => setF((v) => ({ ...v, [key]: e.target.value })) });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const nul = (s: string) => s || null;
    const body = {
      employeeCode: f.employeeCode,
      fullName: f.fullName,
      branchId: f.branchId,
      siteId: nul(f.siteId),
      locationId: nul(f.locationId),
      departmentId: nul(f.departmentId),
      designation: nul(f.designation),
      email: nul(f.email),
      phone: nul(f.phone),
      joinedOn: nul(f.joinedOn),
      shiftId: nul(f.shiftId),
      username: nul(f.username),
      managerId: manager?.id ?? null,
      expectedMin: f.expectedHours ? Math.round(Number(f.expectedHours) * 60) : null,
      graceInMin: f.graceInMin === '' ? null : Number(f.graceInMin),
      workingDays: f.workingDays.length ? f.workingDays : null,
    };
    void action.run(async () => {
      if (employee) await api.patch(`/employees/${employee.id}`, body);
      else await api.post('/employees', body);
      onSaved();
    });
  };
  const sites = structure.sites.filter((s) => s.branchId === f.branchId);

  return (
    <form onSubmit={submit} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Employee ID"><Input required maxLength={64} {...bind('employeeCode')} /></Field>
        <Field label="Full name"><Input required maxLength={160} {...bind('fullName')} /></Field>
        <Field label="Branch">
          <Select required value={f.branchId} onChange={(e) => setF((v) => ({ ...v, branchId: e.target.value, siteId: '', locationId: '' }))}>
            {structure.branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </Select>
        </Field>
        <Field label="Assigned site">
          <Select value={f.siteId} onChange={(e) => setF((v) => ({ ...v, siteId: e.target.value, locationId: '' }))}>
            <option value="">Any site of the branch</option>
            {sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </Select>
        </Field>
        <Field label="Building or floor">
          <Select {...bind('locationId')}>
            <option value="">Not specified</option>
            {structure.locations.filter((l) => l.siteId === f.siteId).map((l) => <option key={l.id} value={l.id}>{l.name} ({l.kind})</option>)}
          </Select>
        </Field>
        <Field label="Department">
          <Select {...bind('departmentId')}>
            <option value="">None</option>
            {structure.departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </Select>
        </Field>
        <Field label="Designation"><Input maxLength={120} {...bind('designation')} /></Field>
        <Field label="Shift">
          <Select {...bind('shiftId')}>
            <option value="">No shift (lateness not calculated)</option>
            {structure.shifts.filter((s) => !s.archived).map((s) => <option key={s.id} value={s.id}>{s.name} {s.startTime}–{s.endTime}</option>)}
          </Select>
        </Field>
        <Field label="Joining date"><Input type="date" {...bind('joinedOn')} /></Field>
        <Field label="Email"><Input type="email" {...bind('email')} /></Field>
        <Field label="Phone"><Input maxLength={32} {...bind('phone')} /></Field>
        <Field label="Sign-in username" hint="Optional: lets this person see their own attendance."><Input maxLength={64} {...bind('username')} /></Field>
        <Field label="Expected hours per day" hint="Empty: from the shift."><Input type="number" min={0.5} max={24} step={0.25} {...bind('expectedHours')} /></Field>
        <Field label="Grace period (minutes)" hint="Empty: from the shift."><Input type="number" min={0} max={240} {...bind('graceInMin')} /></Field>
      </div>
      <fieldset>
        <legend className="mb-1.5 text-sm font-medium text-muted">Working days (none ticked: from the shift)</legend>
        <div className="flex flex-wrap gap-4">
          {WEEKDAYS.map((d, i) => (
            <label key={d} className="flex min-h-11 items-center gap-1.5 text-sm sm:min-h-0">
              <input type="checkbox" checked={f.workingDays.includes(i)} onChange={(e) => setF((v) => ({ ...v, workingDays: e.target.checked ? [...v.workingDays, i].sort() : v.workingDays.filter((x) => x !== i) }))} />
              {d}
            </label>
          ))}
        </div>
      </fieldset>
      <EmployeePicker label="Reporting manager" value={manager} onChange={setManager} />
      <ErrorNote error={action.error} />
      <Button type="submit" variant="primary" busy={action.busy}>{employee ? 'Save changes' : 'Add employee'}</Button>
    </form>
  );
}

function ImportForm() {
  const { api } = useWf();
  const [file, setFile] = useState<File | null>(null);
  const [result, setResult] = useState<{ created: number; errors: { row: number; message: string }[]; dryRun: boolean } | null>(null);
  const action = useAction();
  const run = (dryRun: boolean) =>
    void action.run(async () => {
      const r = await api.post<{ created: number; errors: { row: number; message: string }[] }>('/employees/import', {
        format: file!.name.toLowerCase().endsWith('.xlsx') ? 'xlsx' : 'csv',
        contentBase64: await fileToBase64(file!),
        dryRun,
      });
      setResult({ ...r, dryRun });
    });
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted">The first row names the columns. Required: Employee ID, Full name, Branch. Optional: Department, Designation, Shift, Email, Phone, Joining date (YYYY-MM-DD), Manager ID, Username. Importing never enrolls anyone in face recognition.</p>
      <input type="file" accept=".csv,.xlsx" aria-label="Spreadsheet file" onChange={(e) => (setFile(e.target.files?.[0] ?? null), setResult(null))} className="text-sm" />
      <div className="flex gap-3">
        <Button disabled={!file} busy={action.busy} onClick={() => run(true)}>Check file</Button>
        <Button variant="primary" disabled={!file} busy={action.busy} onClick={() => run(false)}>Import</Button>
      </div>
      <ErrorNote error={action.error} />
      {result && (
        <div role="status" className="text-sm">
          {result.errors.length ? (
            <>
              <p>Nothing was imported. Fix these rows and try again:</p>
              <ul className="mt-1 list-disc pl-5 text-muted">{result.errors.map((e) => <li key={e.row + e.message}>Row {e.row}: {e.message}</li>)}</ul>
            </>
          ) : (
            <p>{result.dryRun ? `The file is valid: ${result.created} employees would be added.` : `${result.created} employees added.`}</p>
          )}
        </div>
      )}
    </div>
  );
}

export function EmployeeDetailPage() {
  const { id = '' } = useParams();
  const { api, can, org } = useWf();
  const data = useData(() => api.get<{ employee: Employee; biometric: Biometric | null; faceEnabled: boolean }>(`/employees/${id}`), [id]);
  const history = useData(() => api.get<AttendanceHistory>(`/employees/${id}/attendance`), [id]);
  const [editing, setEditing] = useState(false);
  const [photoNonce, setPhotoNonce] = useState(0);
  const action = useAction();

  return (
    <Resource state={data}>
      {({ employee: e, biometric, faceEnabled }) => (
        <>
          <div className="flex flex-wrap items-start gap-4">
            {e.hasPhoto ? (
              <img src={`${api.url(`/employees/${e.id}/photo`)}?v=${photoNonce}`} alt={`Photograph of ${e.fullName}`} className="size-24 rounded-md border border-line object-cover" />
            ) : (
              <div className="flex size-24 items-center justify-center rounded-md border border-line bg-panel text-xs text-faint">No photo</div>
            )}
            <div className="min-w-0 flex-1">
              <h2 className="text-lg font-semibold">{e.fullName}</h2>
              <p className="text-muted">{[e.employeeCode, e.designation, e.departmentName, e.branchName].filter(Boolean).join(' · ')}</p>
              <p className="text-sm text-muted">
                {e.shiftName ? `Shift: ${e.shiftName}` : 'No shift assigned'}
                {e.managerName && ` · Manager: ${e.managerName}`}
                {e.joinedOn && ` · Joined ${e.joinedOn}`}
                {' · '}<span className="capitalize">{e.status}</span>
              </p>
              {can('employees.manage') && (
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button onClick={() => setEditing(true)}>Edit</Button>
                  <label className="inline-flex h-11 cursor-pointer items-center rounded-md border border-line bg-raised px-3 text-sm font-medium sm:h-9">
                    {e.hasPhoto ? 'Change photo' : 'Add photo'}
                    <input
                      type="file"
                      accept="image/*"
                      className="sr-only"
                      onChange={(ev) => {
                        const file = ev.target.files?.[0];
                        if (file) void action.run(async () => {
                          await api.put(`/employees/${e.id}/photo`, { jpegBase64: await toJpegBase64(file, 480) });
                          setPhotoNonce((n) => n + 1);
                          data.refresh();
                        });
                      }}
                    />
                  </label>
                  {(['active', 'inactive', 'archived'] as const).filter((s) => s !== e.status).map((s) => (
                    <Button
                      key={s}
                      variant={s === 'archived' ? 'danger' : 'ghost'}
                      onClick={() => {
                        if (s === 'active' || window.confirm(`${s === 'archived' ? 'Archive' : 'Deactivate'} ${e.fullName}? Their face template is deleted; attendance history is kept.`)) {
                          void action.run(async () => (await api.post(`/employees/${e.id}/status`, { status: s }), data.refresh()));
                        }
                      }}
                    >
                      {s === 'active' ? 'Reactivate' : s === 'inactive' ? 'Deactivate' : 'Archive'}
                    </Button>
                  ))}
                </div>
              )}
              <ErrorNote error={action.error} className="mt-2" />
            </div>
          </div>

          {biometric && can('biometrics.manage') && <BiometricPanel employee={e} biometric={biometric} faceEnabled={faceEnabled} onChange={data.refresh} />}
          {faceEnabled && can('events.review') && <FaceSamplesPanel employeeId={e.id} />}

          <section>
            <h2 className="mb-2 text-base font-semibold">Attendance history</h2>
            <Resource state={history}>{(h) => <History history={h} timezone={org.timezone} />}</Resource>
          </section>

          {can('attendance.correct') && (
            <Panel title="Correct a day">
              <CorrectionForm submitLabel="Save correction" onSubmit={async (body) => (await api.post(`/employees/${e.id}/corrections`, body), history.reload())} />
            </Panel>
          )}
          {editing && (
            <Dialog title={`Edit ${e.fullName}`} wide onClose={() => setEditing(false)}>
              <EmployeeForm employee={e} onSaved={() => (setEditing(false), data.refresh())} />
            </Dialog>
          )}
        </>
      )}
    </Resource>
  );
}

/** Face pictures from the cameras that this employee is recognised by (confirmed) or that wait for a check (pending). */
function FaceSamplesPanel({ employeeId }: { employeeId: string }) {
  const { api } = useWf();
  const data = useData(() => api.get<{ samples: WfFaceSample[] }>(`/employees/${employeeId}/face-samples`), [employeeId]);
  const action = useAction();
  const set = (id: string, what: 'confirm' | 'reject') => void action.run(async () => (await api.post(`/faces/samples/${id}/${what}`), data.refresh()));
  const shown = data.data?.samples.filter((s) => s.status !== 'rejected') ?? [];
  return (
    <Panel title="Camera face pictures">
      <p className="mb-3 max-w-3xl text-sm text-muted">
        Pictures from the cameras that this person is recognised by. Confident matches are added automatically; others wait for you to confirm. Remove any picture
        that shows someone else.
      </p>
      <ErrorNote error={action.error} className="mb-2" />
      <Resource state={data}>
        {() =>
          !shown.length ? (
            <p className="text-sm text-muted">None yet. They are collected when this person walks past an attendance camera, or when you name a group in Faces.</p>
          ) : (
            <ul className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-6">
              {shown.map((s) => (
                <li key={s.id} className="overflow-hidden rounded-md border border-line bg-panel text-[11px]">
                  <img src={api.url(`/faces/samples/${s.id}/image`)} alt={`Camera picture, ${new Date(s.capturedAt).toLocaleString()}`} loading="lazy" className="aspect-square w-full object-cover" />
                  <div className="space-y-1 p-1">
                    <span className={s.status === 'pending' ? 'text-accent' : 'text-muted'}>{s.status === 'pending' ? 'Needs a check' : 'Confirmed'}</span>
                    <div className="flex flex-wrap gap-1">
                      {s.status === 'pending' && <Button variant="ghost" busy={action.busy} onClick={() => set(s.id, 'confirm')}>Confirm</Button>}
                      <Button variant="ghost" busy={action.busy} onClick={() => set(s.id, 'reject')} aria-label="Remove: not this person">Remove</Button>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )
        }
      </Resource>
    </Panel>
  );
}

function BiometricPanel({ employee, biometric: b, faceEnabled, onChange }: { employee: Employee; biometric: Biometric; faceEnabled: boolean; onChange: () => void }) {
  const { api } = useWf();
  const [reference, setReference] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [done, setDone] = useState('');
  const action = useAction();
  const run = (fn: () => Promise<unknown>, message: string) => void action.run(async () => (setDone(''), await fn(), setDone(message), onChange()));

  return (
    <Panel title="Face recognition (optional)">
      {!faceEnabled ? (
        <p className="text-muted">Facial recognition is switched off. Attendance is recorded manually.</p>
      ) : (
        <div className="space-y-4">
          <p className="flex flex-wrap items-center gap-2 text-sm">
            <Dot tone={b.enrolled || b.cameraSamples ? 'live' : 'idle'} />
            Consent: {b.consent === 'granted' ? `given (notice ${b.consentVersion})` : b.consent === 'withdrawn' ? 'withdrawn' : 'not given'}
            <span className="text-muted">
              ·{' '}
              {[b.enrolled && `Enrolled from ${b.samples} photo(s)`, b.cameraSamples > 0 && `recognised from ${b.cameraSamples} camera picture(s)`].filter(Boolean).join(', ') ||
                'Not enrolled; attendance is manual'}
            </span>
          </p>
          {b.consent !== 'granted' ? (
            <div className="space-y-2">
              <blockquote className="rounded-md border border-line bg-canvas p-3 text-sm text-muted">{b.consentText}</blockquote>
              <Field label="Reference to the signed consent form" hint="Only record consent the employee has actually given. They can also give it themselves under My attendance.">
                <Input value={reference} maxLength={200} onChange={(e) => setReference(e.target.value)} />
              </Field>
              <Button variant="primary" disabled={reference.trim().length < 3} busy={action.busy} onClick={() => run(() => api.post(`/employees/${employee.id}/consent`, { version: b.currentVersion, reference }), 'Consent recorded.')}>
                Record consent
              </Button>
            </div>
          ) : (
            <div className="space-y-2">
              <Field label="Enrollment photos (1 to 5)" hint="One person, facing the camera, well lit. Photos are used once to build the template and are not stored.">
                <input type="file" accept="image/*" multiple onChange={(e) => setFiles([...(e.target.files ?? [])].slice(0, 5))} className="text-sm" />
              </Field>
              <div className="flex flex-wrap gap-3">
                <Button variant="primary" disabled={!files.length} busy={action.busy} onClick={() => run(async () => api.post(`/employees/${employee.id}/enrollment`, { images: await Promise.all(files.map((f) => toJpegBase64(f))) }), 'Enrolled.')}>
                  {b.enrolled ? 'Replace template' : 'Enroll'}
                </Button>
                {b.enrolled && <Button busy={action.busy} onClick={() => run(() => api.del(`/employees/${employee.id}/enrollment`), 'Template deleted.')}>Delete template</Button>}
                <Button variant="danger" busy={action.busy} onClick={() => window.confirm('Record that consent is withdrawn? The template is deleted immediately.') && run(() => api.del(`/employees/${employee.id}/consent`), 'Consent withdrawn.')}>
                  Withdraw consent
                </Button>
              </div>
            </div>
          )}
          <ErrorNote error={action.error} />
          {done && <p role="status" className="text-sm text-muted">{done}</p>}
        </div>
      )}
    </Panel>
  );
}

function History({ history: h, timezone }: { history: AttendanceHistory; timezone: string }) {
  return (
    <div className="space-y-4">
      <Table
        empty="No attendance recorded in the last 31 days."
        head={['Date', 'Check-in', 'Check-out', 'On premises', 'Outside', 'Net working', 'Overtime', 'Status', 'Notes']}
        rows={h.days.map((d) => ({
          key: d.date,
          cells: [
            <span className="whitespace-nowrap tabular">{d.date}</span>,
            <span className="tabular">{clock(d.firstIn, timezone)}</span>,
            <span className="tabular">{d.inside ? 'Inside' : clock(d.lastOut, timezone)}</span>,
            <span className="tabular">{d.premisesSec ? duration(d.premisesSec) : '—'}</span>,
            <span className="tabular">{d.outsideSec === null ? 'Unknown' : d.outsideSec ? duration(d.outsideSec) : '—'}</span>,
            <span className="tabular">{d.workSec ? duration(d.workSec) : '—'}</span>,
            <span className="tabular">{d.overtimeSec ? duration(d.overtimeSec) : '—'}</span>,
            <Badge status={d.status} />,
            <span className="text-xs text-muted">{[d.lateSec ? `late ${duration(d.lateSec)}` : '', d.earlySec ? `early ${duration(d.earlySec)}` : '', ...d.flags.map(words)].filter(Boolean).join(', ')}</span>,
          ],
        }))}
      />
      {h.events.length > 0 && (
        <details>
          <summary className="min-h-11 cursor-pointer text-sm text-muted sm:min-h-0">Entry and exit records ({h.events.length})</summary>
          <ul className="mt-2 max-h-64 divide-y divide-line overflow-auto rounded-lg border border-line bg-panel text-sm">
            {h.events.map((e) => (
              <li key={e.id} className="flex flex-wrap justify-between gap-2 px-3 py-1.5">
                <span className="tabular">{new Date(e.at).toLocaleDateString()} {clock(e.at, timezone)} {e.direction}</span>
                <span className="text-muted">{e.cameraName ?? 'Recorded by staff'} · {words(e.identity)}{e.review === 'pending' ? ' · waiting for review' : ''}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {h.adjustments.length > 0 && (
        <ul className="divide-y divide-line rounded-lg border border-line bg-panel text-sm">
          {h.adjustments.map((a) => (
            <li key={a.id} className="flex flex-wrap justify-between gap-2 px-3 py-2">
              <span>Correction for {a.date}: {a.reason}</span>
              <span className="capitalize text-muted">{a.state}{a.decidedBy ? ` by ${a.decidedBy}` : ''}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function MyAttendancePage() {
  const { api, org } = useWf();
  const self = useData(() => api.get<{ employee: Employee; biometric: Biometric; faceEnabled: boolean }>('/self'), []);
  const history = useData(() => api.get<AttendanceHistory>('/self/attendance'), []);
  const [agree, setAgree] = useState(false);
  const action = useAction();
  if (!org.employeeId) return <Empty icon="phone" title="No employee record">Your sign-in is not linked to an employee.</Empty>;

  return (
    <>
      <Resource state={history}>{(h) => <History history={h} timezone={org.timezone} />}</Resource>
      <Panel title="Ask for a correction">
        <CorrectionForm submitLabel="Send request" onSubmit={async (body) => (await api.post('/self/corrections', body), history.reload())} />
      </Panel>
      <Resource state={self}>
        {({ biometric: b, faceEnabled }) => (
          <Panel title="My face recognition consent">
            <div className="space-y-3 text-sm">
              <p className="text-muted">Today is {todayIn(org.timezone)}. Cameras at the entrance may record that a person entered or left. You are only identified by face if you consent and are enrolled.</p>
              <blockquote className="rounded-md border border-line bg-canvas p-3 text-muted">{b.consentText}</blockquote>
              {b.consent === 'granted' ? (
                <>
                  <p>You gave consent. {b.enrolled ? 'You are enrolled.' : 'You are not enrolled yet.'}</p>
                  <Button variant="danger" busy={action.busy} onClick={() => window.confirm('Withdraw consent? Your template is deleted and your attendance becomes manual.') && void action.run(async () => (await api.del('/self/consent'), self.refresh()))}>
                    Withdraw my consent
                  </Button>
                </>
              ) : faceEnabled ? (
                <>
                  <label className="flex items-start gap-2"><input type="checkbox" className="mt-1" checked={agree} onChange={(e) => setAgree(e.target.checked)} /> I have read this and I agree.</label>
                  <Button variant="primary" disabled={!agree} busy={action.busy} onClick={() => void action.run(async () => (await api.post('/self/consent', { version: b.currentVersion, agree: true }), self.refresh()))}>
                    Give consent
                  </Button>
                </>
              ) : (
                <p>Facial recognition is switched off here.</p>
              )}
              <ErrorNote error={action.error} />
            </div>
          </Panel>
        )}
      </Resource>
    </>
  );
}
