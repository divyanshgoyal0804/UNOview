/** Reception and security: register, approve, check visitors in and out, print passes. */
import qrcode from 'qrcode-generator';
import { useState, type FormEvent } from 'react';
import { Button, ErrorNote, Field, Input, Segmented, Select, Tag, Toolbar, ToolbarSpacer, useData, usePoll } from '../../components/ui';
import { Dialog, Resource, Stat, Stats, useAction } from '../../components/wfui';
import { todayIn, useWf, type Visit } from '../../lib/wf';
import { EmployeePicker } from './pickers';
import { VisitorTable } from './VisitorTable';

const CATEGORIES = [
  ['guest', 'Guest'], ['vendor', 'Vendor'], ['contractor', 'Contractor'], ['delivery', 'Delivery personnel'],
  ['interview', 'Interview candidate'], ['maintenance', 'Maintenance personnel'], ['other', 'Other'],
] as const;

type View = 'inside' | 'today' | 'pending' | 'history';

export function VisitorsPage() {
  const { api, branchId, org, can } = useWf();
  const [view, setView] = useState<View>('today');
  const [date, setDate] = useState(() => todayIn(org.timezone));
  const [q, setQ] = useState('');
  const all = useData(() => api.get<{ visits: Visit[] }>('/visits', { branchId, q }), [q]);
  const history = useData(() => (view === 'history' ? api.get<{ visits: Visit[] }>('/visits', { branchId, date, q }) : Promise.resolve({ visits: [] })), [view, date, q]);
  usePoll(() => all.refresh(), 20_000);
  const [pass, setPass] = useState<Visit | null>(null);
  const [registering, setRegistering] = useState(false);
  const [code, setCode] = useState('');
  const [scanned, setScanned] = useState<Visit | null>(null);
  const action = useAction();
  const reload = () => (all.refresh(), history.refresh());
  const act = (v: Visit, name: 'approve' | 'reject' | 'checkin' | 'checkout' | 'cancel') =>
    void action.run(async () => {
      await api.post(`/visits/${v.id}/${name}`);
      setScanned(null);
      reload();
    });

  const visits = all.data?.visits ?? [];
  const today = todayIn(org.timezone);
  const isToday = (v: Visit) => todayIn(org.timezone, new Date(v.checkedInAt ?? v.expectedAt ?? v.createdAt)) === today;
  const shown = view === 'inside' ? visits.filter((v) => v.status === 'checked_in') : view === 'pending' ? visits.filter((v) => v.status === 'pending_approval') : view === 'today' ? visits.filter(isToday) : (history.data?.visits ?? []);

  const actions = (v: Visit) => (
    <div className="flex flex-wrap gap-2">
      {v.status === 'pending_approval' && can('visitors.approve') && (
        <>
          <Button variant="primary" onClick={() => act(v, 'approve')}>Approve</Button>
          <Button variant="danger" onClick={() => act(v, 'reject')}>Reject</Button>
        </>
      )}
      {can('visitors.manage') && v.status === 'approved' && <Button variant="primary" onClick={() => act(v, 'checkin')}>Check in</Button>}
      {can('visitors.manage') && v.status === 'checked_in' && <Button onClick={() => act(v, 'checkout')}>Check out</Button>}
      {can('visitors.manage') && (v.status === 'approved' || v.status === 'checked_in') && <Button variant="ghost" onClick={() => setPass(v)}>Pass</Button>}
      {can('visitors.manage') && (v.status === 'approved' || v.status === 'pending_approval') && <Button variant="ghost" onClick={() => act(v, 'cancel')}>Cancel</Button>}
    </div>
  );

  return (
    <>
      <Stats>
        <Stat label="Visitors inside" value={visits.filter((v) => v.status === 'checked_in').length} />
        <Stat label="Visitors today" value={visits.filter(isToday).length} />
        <Stat label="Pending approvals" value={visits.filter((v) => v.status === 'pending_approval').length} />
        <Stat label="Overdue visits" value={visits.filter((v) => v.overdue).length} />
      </Stats>

      {can('visitors.manage') && (
        <Toolbar className="items-end">
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void action.run(async () => {
                setScanned((await api.post<{ visit: Visit }>('/visits/pass', { code, action: 'lookup' })).visit);
                setCode('');
              });
            }}
          >
            <Field label="Scan or type a pass code"><Input value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" maxLength={32} /></Field>
            <Button type="submit" disabled={code.trim().length < 4}>Find pass</Button>
          </form>
          <ToolbarSpacer />
          <Button variant="primary" onClick={() => setRegistering(true)}>Register visitor</Button>
        </Toolbar>
      )}
      <ErrorNote error={action.error} />
      {scanned && <VisitorTable visits={[scanned]} timezone={org.timezone} actions={actions} />}

      <Toolbar>
        <Segmented label="Visitor list" value={view} onChange={setView} options={[{ value: 'today', label: 'Today' }, { value: 'inside', label: 'Inside' }, { value: 'pending', label: 'Pending' }, { value: 'history', label: 'History' }]} />
        {view === 'history' && <Input aria-label="Date" type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} className="!w-auto" />}
        <Input aria-label="Search visitors" placeholder="Search name, company or pass" value={q} onChange={(e) => setQ(e.target.value)} className="!w-full sm:!w-64" />
      </Toolbar>
      <Resource state={all}>{() => <VisitorTable visits={shown} timezone={org.timezone} actions={actions} />}</Resource>

      {registering && (
        <Dialog title="Register visitor" wide onClose={() => setRegistering(false)}>
          <RegisterForm
            onDone={(v) => {
              setRegistering(false);
              reload();
              setPass(v);
            }}
          />
        </Dialog>
      )}
      {pass && <Dialog title="Visitor pass" onClose={() => setPass(null)}><Pass visit={pass} /></Dialog>}
    </>
  );
}

function RegisterForm({ onDone }: { onDone: (v: Visit) => void }) {
  const { api, structure } = useWf();
  const [f, setF] = useState({ siteId: structure.sites[0]?.id ?? '', locationId: '', fullName: '', phone: '', company: '', purpose: '', category: 'guest', expectedMin: '120' });
  const [host, setHost] = useState<{ id: string; fullName: string } | null>(null);
  const action = useAction();
  const bind = (key: keyof typeof f) => ({ value: f[key], onChange: (e: { target: { value: string } }) => setF((v) => ({ ...v, [key]: e.target.value })) });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void action.run(async () => {
      const r = await api.post<{ visit: Visit }>('/visits', { ...f, locationId: f.locationId || null, phone: f.phone || null, company: f.company || null, purpose: f.purpose || null, expectedMin: Number(f.expectedMin), hostEmployeeId: host?.id ?? null });
      onDone(r.visit);
    });
  };
  if (!structure.sites.length) return <p className="py-4 text-muted">No site is assigned to a branch yet.</p>;
  return (
    <form onSubmit={submit} className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Visitor name"><Input required maxLength={160} {...bind('fullName')} /></Field>
        <Field label="Category"><Select {...bind('category')}>{CATEGORIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
        <Field label="Company"><Input maxLength={160} {...bind('company')} /></Field>
        <Field label="Phone" hint="Collect only if you have told the visitor why."><Input maxLength={32} {...bind('phone')} /></Field>
        <Field label="Purpose of visit"><Input maxLength={300} {...bind('purpose')} /></Field>
        <Field label="Expected duration (minutes)"><Input type="number" min={5} max={10080} {...bind('expectedMin')} /></Field>
        <Field label="Site"><Select value={f.siteId} onChange={(e) => setF((v) => ({ ...v, siteId: e.target.value, locationId: '' }))}>{structure.sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>
        <Field label="Location">
          <Select {...bind('locationId')}>
            <option value="">Not specified</option>
            {structure.locations.filter((l) => l.siteId === f.siteId).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </Select>
        </Field>
      </div>
      <EmployeePicker label="Host" value={host} onChange={setHost} />
      <ErrorNote error={action.error} />
      <Button type="submit" variant="primary" busy={action.busy}>Register</Button>
    </form>
  );
}

export function qrSvg(text: string): string {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 6, margin: 12, scalable: true });
}

function Pass({ visit }: { visit: Visit }) {
  return (
    <div className="text-center">
      {/* The pass carries only the random code: no personal data is inside the QR. */}
      <div className="mx-auto max-w-56 rounded-md bg-white" role="img" aria-label={`QR code for pass ${visit.passCode}`} dangerouslySetInnerHTML={{ __html: qrSvg(visit.passCode) }} />
      <p className="mt-4 text-3xl font-semibold tracking-widest tabular">{visit.passCode}</p>
      <p className="mt-1">{visit.fullName}</p>
      <p className="text-sm capitalize text-muted">{[visit.category, visit.hostName && `host: ${visit.hostName}`, visit.siteName].filter(Boolean).join(' · ')}</p>
      {visit.status === 'pending_approval' && <p className="mt-3"><Tag tone="warn">Waiting for approval: do not hand over yet</Tag></p>}
      <Button className="mt-4" onClick={() => window.print()}>Print</Button>
    </div>
  );
}
