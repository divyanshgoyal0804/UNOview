/** Organisation setup: branches, sites, locations, attendance cameras, people with access, rules, privacy and health. */
import { useState, type FormEvent } from 'react';
import { GeometryEditor } from '../../components/GeometryEditor';
import { Button, Dot, ErrorNote, Field, formatTime, Input, Notice, Panel, Section, Segmented, Select, Switch, Tag, useData, usePoll } from '../../components/ui';
import { Dialog, Resource, Table, useAction } from '../../components/wfui';
import type { Geometry } from '../../lib/api';
import { useWf, words, type CameraConfig, type FaceModel, type FaceModelStatus, type Health, type Structure, type WfSettings } from '../../lib/wf';

type View = 'structure' | 'cameras' | 'access' | 'rules' | 'privacy' | 'health';

export function WorkforceSettingsPage() {
  const [view, setView] = useState<View>('structure');
  return (
    <>
      <div className="scroll-thin overflow-x-auto">
        <Segmented<View>
          label="Settings section"
          value={view}
          onChange={setView}
          options={[
            { value: 'structure', label: 'Branches and sites' },
            { value: 'cameras', label: 'Cameras' },
            { value: 'access', label: 'Access' },
            { value: 'rules', label: 'Rules and alerts' },
            { value: 'privacy', label: 'Privacy' },
            { value: 'health', label: 'Edge health' },
          ]}
        />
      </div>
      {view === 'structure' && <StructureSettings />}
      {view === 'cameras' && <Cameras />}
      {view === 'access' && <Members />}
      {view === 'rules' && (
        <div className="space-y-10">
          <Rules />
          <BranchRules />
        </div>
      )}
      {view === 'privacy' && <Privacy />}
      {view === 'health' && <HealthPanel />}
    </>
  );
}

function StructureSettings() {
  const { api, structure, reloadStructure, me } = useWf();
  const action = useAction();
  const [branch, setBranch] = useState({ name: '', timezone: structure.organisation.timezone });
  const [loc, setLoc] = useState({ siteId: structure.sites[0]?.id ?? '', parentId: '', kind: 'building', name: '', capacity: '', restricted: false });
  const run = (fn: () => Promise<unknown>) => void action.run(async () => (await fn(), reloadStructure()));
  const allSites: { id: string; name: string; mode: string; branchId: string | null }[] = [...structure.sites, ...structure.unassignedSites.map((s) => ({ ...s, branchId: null }))];

  return (
    <div className="space-y-10">
      <ErrorNote error={action.error} />
      <Section layout="split" title="Branches" description="Locations of your organisation, each with its own time zone.">
<Panel>
        <ul className="mb-3 divide-y divide-line text-sm">
          {structure.branches.map((b) => <li key={b.id} className="flex justify-between gap-3 py-1.5"><span>{b.name}</span><span className="text-muted">{b.timezone}</span></li>)}
          {!structure.branches.length && <li className="py-1.5 text-muted">Add your first branch.</li>}
        </ul>
        <form className="flex flex-wrap items-end gap-3" onSubmit={(e: FormEvent) => (e.preventDefault(), run(async () => (await api.post('/branches', branch), setBranch({ ...branch, name: '' }))))}>
          <Field label="Branch name"><Input required value={branch.name} onChange={(e) => setBranch({ ...branch, name: e.target.value })} /></Field>
          <Field label="Time zone"><Input required value={branch.timezone} onChange={(e) => setBranch({ ...branch, timezone: e.target.value })} /></Field>
          <Button type="submit">Add branch</Button>
        </form>
      </Panel>
</Section>

      <Section layout="split" title="Sites" description="Camera sites attached to a branch.">
<Panel>
        {!me.platformAdmin && <p className="mb-3 text-sm text-muted">The platform administrator assigns sites to your organisation.</p>}
        {me.platformAdmin && !structure.branches.length && <Notice className="mb-3">A site is attached to a branch of your organisation. Add a branch in the panel above first, then choose it here.</Notice>}
        <ul className="divide-y divide-line text-sm">
          {allSites.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
              <span>{s.name} <span className="text-muted">{s.mode === 'edge' ? 'edge site' : 'central site: camera attendance needs an edge site'}</span></span>
              {me.platformAdmin ? (
                <Select aria-label={`Branch for ${s.name}`} className="!w-56" disabled={!structure.branches.length} value={s.branchId ?? ''} onChange={(e) => run(() => api.put(`/sites/${s.id}`, { branchId: e.target.value || null }))}>
                  <option value="">Not part of this organisation</option>
                  {structure.branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </Select>
              ) : (
                <span className="text-muted">{structure.branches.find((b) => b.id === s.branchId)?.name}</span>
              )}
            </li>
          ))}
          {!allSites.length && <li className="py-1.5 text-muted">No sites available. Create them under the main Settings page.</li>}
        </ul>
      </Panel>
</Section>

      <Section layout="split" title="Buildings, floors and zones" description="Optional places inside a site, used to count who is where.">
<Panel>
        <Table
          empty="Optional: add locations to see occupancy by building, floor and zone."
          head={['Name', 'Kind', 'Site', 'Inside', 'Capacity', 'Restricted', '']}
          rows={structure.locations.map((l) => ({
            key: l.id,
            cells: [
              l.name,
              <span className="capitalize">{l.kind}</span>,
              structure.sites.find((s) => s.id === l.siteId)?.name ?? '',
              structure.locations.find((p) => p.id === l.parentId)?.name ?? '—',
              l.capacity ?? '—',
              l.restricted ? 'Yes' : 'No',
              <Button variant="ghost" onClick={() => window.confirm(`Delete ${l.name} and everything inside it?`) && run(() => api.del(`/locations/${l.id}`))}>Delete</Button>,
            ],
          }))}
        />
        <form
          className="mt-3 flex flex-wrap items-end gap-3"
          onSubmit={(e: FormEvent) => (e.preventDefault(), run(async () => (await api.post('/locations', { ...loc, parentId: loc.parentId || null, capacity: loc.capacity ? Number(loc.capacity) : null }), setLoc({ ...loc, name: '', capacity: '' }))))}
        >
          <Field label="Site"><Select required value={loc.siteId} onChange={(e) => setLoc({ ...loc, siteId: e.target.value, parentId: '' })}>{structure.sites.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>
          <Field label="Inside">
            <Select value={loc.parentId} onChange={(e) => setLoc({ ...loc, parentId: e.target.value })}>
              <option value="">The site itself</option>
              {structure.locations.filter((l) => l.siteId === loc.siteId).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </Select>
          </Field>
          <Field label="Kind"><Select value={loc.kind} onChange={(e) => setLoc({ ...loc, kind: e.target.value })}><option value="building">Building</option><option value="floor">Floor</option><option value="zone">Zone</option></Select></Field>
          <Field label="Name"><Input required value={loc.name} onChange={(e) => setLoc({ ...loc, name: e.target.value })} /></Field>
          <Field label="Capacity"><Input type="number" min={1} value={loc.capacity} onChange={(e) => setLoc({ ...loc, capacity: e.target.value })} className="!w-28" /></Field>
          <label className="flex h-11 items-center gap-2 text-sm sm:h-9"><input type="checkbox" checked={loc.restricted} onChange={(e) => setLoc({ ...loc, restricted: e.target.checked })} /> Restricted</label>
          <Button type="submit" disabled={!loc.siteId}>Add location</Button>
        </form>
      </Panel>
</Section>
    </div>
  );
}

const DEFAULT_CAMERA: CameraConfig = { enabled: true, mode: 'bidirectional', line: null, boundary: 'premises', locationId: null, fromLocationId: null, fps: 4, frameWidth: 1280, cooldownSec: 30, minPersonScore: 0.5 };

function Cameras() {
  const { structure, reloadStructure } = useWf();
  const [editing, setEditing] = useState<Structure['cameras'][number] | null>(null);
  return (
    <>
      <Notice>Put up a notice at every entrance covered by these cameras, saying what is recorded, why, and whom to contact.</Notice>
      <Table
        empty="No cameras on this organisation’s sites yet."
        head={['Camera', 'Recorder', 'Site', 'Used for attendance', '']}
        rows={structure.cameras.map((c) => ({
          key: c.id,
          cells: [
            c.name,
            c.deviceName,
            structure.sites.find((s) => s.id === c.siteId)?.name ?? '',
            <span className="inline-flex items-center gap-2 capitalize">
              <Dot tone={c.config?.enabled ? 'live' : 'idle'} />
              {c.config ? `${c.config.mode}${c.config.boundary === 'internal' ? ', internal door' : ''}${c.config.enabled ? '' : ' (off)'}` : 'Not used'}
            </span>,
            <Button onClick={() => setEditing(c)}>Configure</Button>,
          ],
        }))}
      />
      {editing && (
        <Dialog title={`Attendance camera: ${editing.name}`} wide onClose={() => setEditing(null)}>
          <CameraForm camera={editing} onDone={() => (setEditing(null), reloadStructure())} />
        </Dialog>
      )}
    </>
  );
}

function CameraForm({ camera, onDone }: { camera: Structure['cameras'][number]; onDone: () => void }) {
  const { api, structure } = useWf();
  const [c, setC] = useState<CameraConfig>(camera.config ?? DEFAULT_CAMERA);
  const action = useAction();
  const locations = structure.locations.filter((l) => l.siteId === camera.siteId);
  const onLine = (g: Geometry | null) => setC((v) => ({ ...v, line: g?.line ? { a: g.line.a, b: g.line.b, inDirection: g.line.direction === 'b_to_a' ? 'b_to_a' : 'a_to_b' } : null }));
  const needsLine = c.mode !== 'monitoring' && c.mode !== 'inner';
  const place = (key: 'locationId' | 'fromLocationId', label: string, none: string) => (
    <Field label={label}>
      <Select value={c[key] ?? ''} onChange={(e) => setC({ ...c, [key]: e.target.value || null })}>
        <option value="">{none}</option>
        {locations.map((l) => <option key={l.id} value={l.id}>{l.name} ({l.kind})</option>)}
      </Select>
    </Field>
  );
  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="This camera is">
          <Select value={c.mode} onChange={(e) => setC({ ...c, mode: e.target.value as CameraConfig['mode'] })}>
            <option value="entry">An entry camera</option>
            <option value="exit">An exit camera</option>
            <option value="bidirectional">Bidirectional (entry and exit)</option>
            <option value="monitoring">General monitoring (no entry or exit)</option>
            <option value="inner">Inside camera (recognises people anywhere in view, counts for attendance)</option>
          </Select>
          {c.mode === 'inner' && <p className="mt-1 text-xs text-muted">Use for rooms where people sit or work. Faces need to be reasonably large: set Analysis width to 1920 for these cameras.</p>}
        </Field>
        <Field label="The line marks" hint="Only premises entrances count for attendance.">
          <Select value={c.boundary} onChange={(e) => setC({ ...c, boundary: e.target.value as CameraConfig['boundary'] })}>
            <option value="premises">The entrance to the premises</option>
            <option value="internal">A door between zones inside</option>
          </Select>
        </Field>
        {place('locationId', 'Inner side leads to', 'Inside (no particular zone)')}
        {c.boundary === 'internal' && place('fromLocationId', 'Outer side is', 'Not specified')}
      </div>
      {needsLine && (
        <>
          <p className="text-sm text-muted">Draw a line across the doorway where people’s feet pass. The arrow must point the way people walk when they come <strong className="text-ink">in</strong>.</p>
          <GeometryEditor lineOnly cameraId={camera.id} value={c.line ? { line: { a: c.line.a, b: c.line.b, direction: c.line.inDirection } } : null} onChange={onLine} />
        </>
      )}
      <details>
        <summary className="min-h-11 cursor-pointer text-sm text-muted sm:min-h-0">Performance and accuracy</summary>
        <div className="mt-2 grid gap-3 sm:grid-cols-2">
          <Field label="Frames per second analysed" hint="Higher follows fast walkers better and uses more CPU."><Input type="number" min={1} max={5} step={0.5} value={c.fps} onChange={(e) => setC({ ...c, fps: Number(e.target.value) })} /></Field>
          <Field label="Analysis width (pixels)" hint="Faces need detail."><Input type="number" min={640} max={1920} step={64} value={c.frameWidth} onChange={(e) => setC({ ...c, frameWidth: Number(e.target.value) })} /></Field>
          <Field label="Repeat cooldown (seconds)"><Input type="number" min={0} max={3600} value={c.cooldownSec} onChange={(e) => setC({ ...c, cooldownSec: Number(e.target.value) })} /></Field>
          <Field label="Minimum person confidence"><Input type="number" min={0.2} max={0.95} step={0.05} value={c.minPersonScore} onChange={(e) => setC({ ...c, minPersonScore: Number(e.target.value) })} /></Field>
        </div>
      </details>
      <label className="flex items-center gap-2 text-sm"><Switch label="Camera enabled for attendance" checked={c.enabled} onChange={(enabled) => setC({ ...c, enabled })} /> Enabled for attendance</label>
      <ErrorNote error={action.error} />
      <div className="flex gap-3">
        <Button variant="primary" busy={action.busy} disabled={needsLine && !c.line} onClick={() => void action.run(async () => (await api.put(`/cameras/${camera.id}`, c), onDone()))}>Save camera</Button>
        {camera.config && <Button variant="danger" onClick={() => void action.run(async () => (await api.del(`/cameras/${camera.id}`), onDone()))}>Stop using for attendance</Button>}
      </div>
    </div>
  );
}

const ROLES = [
  ['org_admin', 'Organisation admin'], ['hr_admin', 'HR admin'], ['branch_manager', 'Branch manager'],
  ['security_manager', 'Security manager'], ['security_guard', 'Security guard'], ['employee', 'Employee (own records only)'],
] as const;

function Members() {
  const { api, structure } = useWf();
  const members = useData(() => api.get<{ members: { userId: string; username: string; displayName: string | null; role: string; branchIds: string[] | null }[] }>('/members'), []);
  const [f, setF] = useState({ username: '', role: 'hr_admin', branches: [] as string[] });
  const action = useAction();
  const save = (e: FormEvent) => {
    e.preventDefault();
    void action.run(async () => {
      await api.put('/members', { username: f.username, role: f.role, branchIds: f.branches.length ? f.branches : null });
      setF({ username: '', role: 'hr_admin', branches: [] });
      members.reload();
    });
  };
  return (
    <div className="space-y-10">
      <p className="max-w-2xl text-sm text-muted">Sign-ins are created under the main Settings page. Give workforce-only people the “viewer” role there, so they get no camera access.</p>
      <Resource state={members}>
        {(d) => (
          <Table
            empty="No one has been given access yet."
            head={['Username', 'Role', 'Branches', '']}
            rows={d.members.map((m) => ({
              key: m.userId,
              cells: [
                m.username,
                ROLES.find((r) => r[0] === m.role)?.[1] ?? words(m.role),
                m.branchIds ? m.branchIds.map((id) => structure.branches.find((b) => b.id === id)?.name).join(', ') : 'All',
                <Button variant="ghost" onClick={() => window.confirm(`Remove ${m.username}'s workforce access?`) && void action.run(async () => (await api.del(`/members/${m.userId}`), members.reload()))}>Remove</Button>,
              ],
            }))}
          />
        )}
      </Resource>
      <Section layout="split" title="Give or change access" description="Choose who can use workforce features and where.">
<Panel>
        <form onSubmit={save} className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Username"><Input required value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} /></Field>
            <Field label="Role"><Select value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}>{ROLES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
          </div>
          <fieldset>
            <legend className="mb-1 text-sm text-muted">Branches (none ticked: all)</legend>
            <div className="flex flex-wrap gap-4">
              {structure.branches.map((b) => (
                <label key={b.id} className="flex min-h-11 items-center gap-1.5 text-sm sm:min-h-0">
                  <input type="checkbox" checked={f.branches.includes(b.id)} onChange={(e) => setF({ ...f, branches: e.target.checked ? [...f.branches, b.id] : f.branches.filter((x) => x !== b.id) })} /> {b.name}
                </label>
              ))}
            </div>
          </fieldset>
          <ErrorNote error={action.error} />
          <Button type="submit" variant="primary" busy={action.busy}>Save access</Button>
        </form>
      </Panel>
</Section>
    </div>
  );
}

function useOrgSettings() {
  const { api, structure, reloadStructure } = useWf();
  const [s, setS] = useState<WfSettings>(structure.organisation.settings!);
  const action = useAction();
  const [saved, setSaved] = useState(false);
  const save = (patch: Partial<WfSettings>) => void action.run(async () => (setSaved(false), await api.patch('', { settings: patch }), setSaved(true), reloadStructure()));
  const set = (patch: Partial<WfSettings>) => (setSaved(false), setS((v) => ({ ...v, ...patch })));
  return { s, set, save, action, saved };
}

function Rules() {
  const { s, set, save, action, saved } = useOrgSettings();
  const { me } = useWf();
  const [emails, setEmails] = useState(s.summaryEmails.join(', '));
  const num = (key: 'duplicateWindowSec' | 'maxPresenceHours', label: string, hint?: string) => (
    <Field label={label} {...(hint && { hint })}><Input type="number" min={0} value={s[key]} onChange={(e) => set({ [key]: Number(e.target.value) })} /></Field>
  );
  return (
    <form
      className="space-y-10"
      onSubmit={(e) => {
        e.preventDefault();
        save({
          duplicateWindowSec: s.duplicateWindowSec,
          maxPresenceHours: s.maxPresenceHours,
          requireCleanEvidence: s.requireCleanEvidence,
          occupancyResetTime: s.occupancyResetTime,
          occupancyLimit: s.occupancyLimit,
          businessHours: s.businessHours,
          visitorApprovalRequired: s.visitorApprovalRequired,
          summaryTime: s.summaryTime,
          summaryEmails: emails.split(/[,\s]+/).filter(Boolean),
          alerts: s.alerts,
        });
      }}
    >
      <Section layout="split" title="Attendance and occupancy" description="How entries and exits turn into attendance and head counts.">
<Panel>
        <div className="grid gap-3 sm:grid-cols-3">
          {num('duplicateWindowSec', 'Ignore repeats within (seconds)')}
          {num('maxPresenceHours', 'Longest believable stay (hours)')}
          <Field label="Reset unidentified count at"><Input type="time" value={s.occupancyResetTime} onChange={(e) => set({ occupancyResetTime: e.target.value })} /></Field>
          <Field label="Occupancy limit per branch" hint="Empty: no limit."><Input type="number" min={1} value={s.occupancyLimit ?? ''} onChange={(e) => set({ occupancyLimit: e.target.value ? Number(e.target.value) : null })} /></Field>
          <Field label="Business hours start"><Input type="time" value={s.businessHours.start} onChange={(e) => set({ businessHours: { ...s.businessHours, start: e.target.value } })} /></Field>
          <Field label="Business hours end"><Input type="time" value={s.businessHours.end} onChange={(e) => set({ businessHours: { ...s.businessHours, end: e.target.value } })} /></Field>
        </div>
        <div className="mt-4 space-y-1 border-t border-line pt-3">
          <div className="flex items-center justify-between gap-4 text-sm"><span>Do not declare camera-tracked employees absent when cameras had gaps or unidentified people entered; mark them “pending verification”.</span><Switch label="Require complete evidence for absence" checked={s.requireCleanEvidence} onChange={(requireCleanEvidence) => set({ requireCleanEvidence })} /></div>
          <div className="flex items-center justify-between gap-4 text-sm"><span>Visitors need security approval before check-in</span><Switch label="Visitors need approval" checked={s.visitorApprovalRequired} onChange={(visitorApprovalRequired) => set({ visitorApprovalRequired })} /></div>
        </div>
      </Panel>
</Section>
      <Section layout="split" title="Daily summary" description="A written summary of the day, in the app and by e-mail.">
<Panel>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Generate at (local time)" hint="Empty: only on request."><Input type="time" value={s.summaryTime ?? ''} onChange={(e) => set({ summaryTime: e.target.value || null })} /></Field>
          <Field label="E-mail to" hint={me.emailEnabled ? 'Separate addresses with commas.' : 'E-mail is not configured on the server (SMTP_URL); summaries appear in the app.'}><Input value={emails} onChange={(e) => setEmails(e.target.value)} /></Field>
        </div>
      </Panel>
</Section>
      <Section layout="split" title="Alerts" description="Which situations notify managers.">
<Panel>
        <div className="grid gap-2 sm:grid-cols-3">
          {Object.entries(s.alerts).map(([key, on]) => (
            <label key={key} className="flex min-h-11 items-center gap-2 text-sm sm:min-h-0">
              <input type="checkbox" checked={on} onChange={(e) => set({ alerts: { ...s.alerts, [key]: e.target.checked } })} />
              <span className="first-letter:uppercase">{key.replace(/([A-Z])/g, ' $1').toLowerCase()}</span>
            </label>
          ))}
        </div>
        <p className="mt-2 text-xs text-faint">Phone notifications follow each person’s Notifications settings.</p>
      </Panel>
</Section>
      <ErrorNote error={action.error} />
      <div className="flex items-center gap-3 lg:pl-[18rem]">
        <Button type="submit" variant="primary" busy={action.busy}>Save rules</Button>
        {saved && <Tag tone="live"><span role="status">Saved</span></Tag>}
      </div>
    </form>
  );
}

/** The rules a branch may set differently. An empty field follows the organisation. */
function BranchRules() {
  const { structure } = useWf();
  const [id, setId] = useState(structure.branches[0]?.id ?? '');
  const branch = structure.branches.find((b) => b.id === id);
  if (!branch) return null;
  return (
    <Section layout="split" title="Different rules for one branch" description="Override organisation rules for a single branch.">
<Panel>
      <div className="space-y-3">
        <Field label="Branch"><Select value={id} onChange={(e) => setId(e.target.value)} className="!w-60">{structure.branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</Select></Field>
        <BranchForm key={branch.id} id={branch.id} overrides={branch.overrides ?? {}} />
      </div>
    </Panel>
</Section>
  );
}

function BranchForm({ id, overrides }: { id: string; overrides: Partial<WfSettings> }) {
  const { api, reloadStructure } = useWf();
  const [o, setO] = useState<Partial<WfSettings>>(overrides);
  const action = useAction();
  const [saved, setSaved] = useState(false);
  const set = <K extends keyof WfSettings>(key: K, value: WfSettings[K] | undefined) => {
    setSaved(false);
    setO((current) => {
      const next = { ...current };
      if (value === undefined) delete next[key];
      else next[key] = value;
      return next;
    });
  };
  const tri = (key: 'visitorApprovalRequired' | 'requireCleanEvidence', label: string) => (
    <Field label={label}>
      <Select value={o[key] === undefined ? '' : String(o[key])} onChange={(e) => set(key, e.target.value === '' ? undefined : e.target.value === 'true')}>
        <option value="">As the organisation</option>
        <option value="true">Yes</option>
        <option value="false">No</option>
      </Select>
    </Field>
  );
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        void action.run(async () => (await api.patch(`/branches/${id}`, { settings: o }), setSaved(true), reloadStructure()));
      }}
    >
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Daily summary time"><Input type="time" value={o.summaryTime ?? ''} onChange={(e) => set('summaryTime', e.target.value || undefined)} /></Field>
        <Field label="Occupancy limit"><Input type="number" min={1} value={o.occupancyLimit ?? ''} onChange={(e) => set('occupancyLimit', e.target.value ? Number(e.target.value) : undefined)} /></Field>
        <Field label="Longest believable stay (hours)"><Input type="number" min={1} max={48} value={o.maxPresenceHours ?? ''} onChange={(e) => set('maxPresenceHours', e.target.value ? Number(e.target.value) : undefined)} /></Field>
        <Field label="Reset unidentified count at"><Input type="time" value={o.occupancyResetTime ?? ''} onChange={(e) => set('occupancyResetTime', e.target.value || undefined)} /></Field>
        {tri('visitorApprovalRequired', 'Visitors need approval')}
        {tri('requireCleanEvidence', 'Absence needs complete evidence')}
      </div>
      <ErrorNote error={action.error} />
      <div className="flex items-center gap-3">
        <Button type="submit" busy={action.busy}>Save branch rules</Button>
        {saved && <Tag tone="live"><span role="status">Saved</span></Tag>}
      </div>
    </form>
  );
}

const FACE_MODEL_OPTIONS: { value: FaceModel; title: string; detail: string }[] = [
  { value: 'sface-2021dec', title: 'SFace', detail: 'Default model. Uses the saved SFace thresholds and compatible templates.' },
  { value: 'auraface-v1', title: 'AuraFace v1 · Review only', detail: 'Requires verified weights on each edge. Confirm proposed identities in Review sightings. Automatic attendance and automatic learning are off for this model.' },
];

/** Which face model to use, and while a switch is being applied, how far the stored fingerprints are recomputed. */
export function ModelProgress({ data }: { data: FaceModelStatus }) {
  const job = data.reembed;
  return (
    <div role="status" className="space-y-2 text-sm">
      <p>Saved model <strong>{data.model}</strong></p>
      {data.edges.length === 0 && <p>No edge sites assigned.</p>}
      {data.edges.map((edge, index) => (
        <p key={index} className="flex flex-wrap items-center gap-2">
          <Dot tone={edge.online && edge.loadedModel === data.model && !edge.reason ? 'live' : 'warn'} />
          {edge.name} · {edge.online ? edge.loadedModel ? `Loaded ${edge.loadedModel}` : 'Model unverified' : 'Offline'}
          {edge.online && edge.reason && <span className="text-muted">{edge.reason}</span>}
        </p>
      ))}
      {job && <>
        <p className="flex items-center gap-2">
          <Dot tone={job.status === 'waiting' || job.skipped ? 'warn' : job.status === 'done' ? 'live' : 'accent'} />
          {job.status === 'done' ? 'Finished' : job.status === 'waiting' ? 'Waiting to retry' : job.status === 'pending' ? 'Queued' : 'Processing'}
          {' · '}{job.done} of {job.total} pictures processed · {job.skipped} skipped
        </p>
        {job.status !== 'done' && <progress className="h-1.5 w-full max-w-md" aria-label="Pictures processed" max={Math.max(job.total, 1)} value={job.done} />}
        {job.error && <p>{job.error}</p>}
        {job.skipped > 0 && <p>Skipped pictures cannot be used for matching. Check affected employees and enrol again if needed.</p>}
      </>}
    </div>
  );
}

function FaceModelChoice({ value, onChange, disabled }: { value: FaceModel; onChange: (m: FaceModel) => void; disabled?: boolean }) {
  const { api } = useWf();
  const status = useData(() => api.get<FaceModelStatus>('/faces/model-status'), [api, value]);
  const job = status.data?.reembed ?? null;
  const running = Boolean(job && job.status !== 'done');
  usePoll(status.refresh, running ? 4000 : 30_000);
  const changed = status.data ? value !== status.data.model : false;
  return (
    <fieldset className="mt-4 space-y-2" disabled={disabled}>
      <legend className="mb-1 text-sm font-medium text-ink">Face recognition model</legend>
      {FACE_MODEL_OPTIONS.map((o) => (
        <label key={o.value} className={`flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm transition-colors ${value === o.value ? 'border-accent/60 bg-white/[0.06]' : 'border-line hover:border-line-strong'}`}>
          <input type="radio" name="faceModel" className="mt-1 accent-accent" checked={value === o.value} onChange={() => onChange(o.value)} />
          <span>
            <span className="block text-ink">{o.title}</span>
            <span className="block text-xs text-faint">{o.detail}</span>
          </span>
        </label>
      ))}
      <p className="max-w-3xl text-xs text-muted">
        Switching recomputes the stored camera fingerprints in the background, using the pictures already kept; this can take a while with many pictures and needs an edge agent online. Employees with only an incompatible photo template need new photos. Existing templates are kept for rollback.
      </p>
      {changed && <Notice>Save to switch across the organisation. Check the loaded model on each site after saving.</Notice>}
      {status.data && <ModelProgress data={status.data} />}
      <ErrorNote error={status.error} />
    </fieldset>
  );
}

function Privacy() {
  const { s, set, save, action, saved } = useOrgSettings();
  const { me, structure } = useWf();
  const original = structure.organisation.settings!;
  const textChanged = s.consentText !== original.consentText;
  const days = (key: keyof WfSettings['retention'], label: string) => (
    <Field label={label}><Input type="number" min={1} max={3650} value={s.retention[key]} onChange={(e) => set({ retention: { ...s.retention, [key]: Number(e.target.value) } })} /></Field>
  );
  return (
    <form
      className="space-y-10"
      onSubmit={(e) => {
        e.preventDefault();
        if (s.faceModel !== original.faceModel && !window.confirm('Switch the face model? Stored camera fingerprints are recomputed in the background, and some employees may need new photos.')) return;
        save({
          faceRecognition: s.faceRecognition,
          ...(s.faceModel !== original.faceModel && { faceModel: s.faceModel }),
          auraReviewThreshold: s.auraReviewThreshold,
          auraMargin: s.auraMargin,
          auraMinVotes: s.auraMinVotes,
          matchMargin: s.matchMargin,
          captureUnknownFaces: s.captureUnknownFaces,
          unknownFaceShots: s.unknownFaceShots,
          appearanceLinking: s.appearanceLinking,
          appearanceThreshold: s.appearanceThreshold,
          ...(textChanged && { consentText: s.consentText }),
          consentVersion: s.consentVersion,
          retention: s.retention,
          acceptThreshold: s.acceptThreshold,
          reviewThreshold: s.reviewThreshold,
          minVotes: s.minVotes,
          minFacePx: s.minFacePx,
          minSharpness: s.minSharpness,
        });
      }}
    >
      <Notice>
        Face templates are biometric personal data. Before switching recognition on, confirm your obligations under the Digital Personal Data Protection Act and its rules with a qualified adviser. These controls help; they do not make a deployment compliant. There is no liveness or anti-spoofing check.
      </Notice>
      <Section layout="split" title="Facial recognition" description="Identify employees who have consented.">
<Panel>
        <label className="flex items-center gap-2 text-sm">
          <Switch label="Facial recognition" checked={s.faceRecognition} disabled={!me.faceRecognitionAvailable} onChange={(faceRecognition) => set({ faceRecognition })} />
          {me.faceRecognitionAvailable ? (s.faceRecognition ? 'On, for employees who consent and are enrolled' : 'Off: people are counted, nobody is identified') : 'Disabled on this server'}
        </label>
        <FaceModelChoice value={s.faceModel} onChange={(faceModel) => set({ faceModel })} disabled={!me.faceRecognitionAvailable} />
        <div className="mt-3 space-y-3">
          <Field label="Consent notice shown to employees"><textarea className="min-h-28 w-full rounded-md border border-line bg-black/30 p-3 text-sm focus:border-accent focus:outline-none focus:ring-4 focus:ring-accent/15" value={s.consentText} minLength={20} maxLength={5000} onChange={(e) => set({ consentText: e.target.value })} /></Field>
          <Field label="Notice version" hint={textChanged ? 'The text changed: give it a new version.' : 'Recorded with each consent.'}><Input required value={s.consentVersion} onChange={(e) => set({ consentVersion: e.target.value })} className="!w-48" /></Field>
        </div>
        <details className="mt-3">
          <summary className="min-h-11 cursor-pointer text-sm text-muted sm:min-h-0">Matching thresholds</summary>
          <p className="my-2 text-xs text-faint">Scores are cosine similarity, not probabilities. Test on your own cameras before relying on them.</p>
          <div className="grid gap-3 sm:grid-cols-3">
            {s.faceModel === 'auraface-v1' ? <>
              <Field label="Review at"><Input type="number" step={0.001} min={0.2} max={0.9} value={s.auraReviewThreshold} onChange={(e) => set({ auraReviewThreshold: Number(e.target.value) })} /></Field>
              <Field label="Minimum lead"><Input type="number" step={0.001} min={0} max={0.3} value={s.auraMargin} onChange={(e) => set({ auraMargin: Number(e.target.value) })} /></Field>
              <Field label="Agreeing frames"><Input type="number" min={1} max={10} value={s.auraMinVotes} onChange={(e) => set({ auraMinVotes: Number(e.target.value) })} /></Field>
            </> : <>
            <Field label="Minimum lead"><Input type="number" step={0.001} min={0} max={0.3} value={s.matchMargin} onChange={(e) => set({ matchMargin: Number(e.target.value) })} /></Field>
            <Field label="Accept at"><Input type="number" step={0.01} min={0.3} max={0.9} value={s.acceptThreshold} onChange={(e) => set({ acceptThreshold: Number(e.target.value) })} /></Field>
            <Field label="Review at"><Input type="number" step={0.001} min={0.2} max={0.9} value={s.reviewThreshold} onChange={(e) => set({ reviewThreshold: Number(e.target.value) })} /></Field>
            <Field label="Agreeing frames"><Input type="number" min={1} max={10} value={s.minVotes} onChange={(e) => set({ minVotes: Number(e.target.value) })} /></Field>
            </>}
            <Field label="Min face (px)" hint="Applies across cameras for both models."><Input type="number" min={32} max={400} value={s.minFacePx} onChange={(e) => set({ minFacePx: Number(e.target.value) })} /></Field>
            <Field label="Min sharpness"><Input type="number" min={0} max={2000} value={s.minSharpness} onChange={(e) => set({ minSharpness: Number(e.target.value) })} /></Field>
          </div>
        </details>
      </Panel>
</Section>
      <Section layout="split" title="Learn faces from cameras" description="Let cameras collect pictures to improve recognition.">
<Panel>
        <p className="mb-3 max-w-3xl text-sm text-muted">
          The edge keeps the clearest face pictures, with their face fingerprints, of everyone who crosses an attendance camera: up to the number below for people it does not recognise, and 2 per crossing for employees it does. Unrecognised faces are grouped by person in the Faces tab, where a reviewer names each group; named and confirmed pictures become what that employee is recognised by, so recognition improves as more are confirmed. Pictures are encrypted and every view is logged. Groups nobody names are deleted after the period below. People who are not enrolled will be photographed: put up a notice at the entrance saying so.
        </p>
        <label className="flex items-center gap-2 text-sm">
          <Switch label="Learn faces from cameras" checked={s.faceRecognition && s.captureUnknownFaces} disabled={!s.faceRecognition} onChange={(captureUnknownFaces) => set({ captureUnknownFaces })} />
          {!s.faceRecognition ? 'Needs facial recognition to be on' : s.captureUnknownFaces ? 'On' : 'Off'}
        </label>
        <div className="mt-3 grid gap-3 sm:grid-cols-5">
          <Field label="Pictures per unrecognised person" hint="5 to 10; fewer if the face was not clearly visible."><Input type="number" min={5} max={10} value={s.unknownFaceShots} onChange={(e) => set({ unknownFaceShots: Number(e.target.value) })} /></Field>
          <Field label="Keep unnamed groups for (days)" hint="1 to 90."><Input type="number" min={1} max={90} value={s.retention.facesDays} onChange={(e) => set({ retention: { ...s.retention, facesDays: Number(e.target.value) } })} /></Field>
        </div>
      </Panel>
</Section>
      <Section layout="split" title="Recognise by clothing within a day" description="Link faceless entries to people already seen that day.">
<Panel>
        <p className="mb-3 max-w-3xl text-sm text-muted">
          When the entrance camera cannot see a face, the edge still notes the colours of the person's clothing. If someone recognised by face on another camera the same day is wearing nearly identical colours, the faceless entry or exit is linked to them. Only same-day clothing colours are compared, not faces, and similar or uniform clothing can cause wrong or missed links. Linked entries count towards attendance but show as pending verification in Review until someone confirms them.
        </p>
        <label className="flex items-center gap-2 text-sm">
          <Switch label="Recognise by clothing" checked={s.faceRecognition && s.appearanceLinking} disabled={!s.faceRecognition} onChange={(appearanceLinking) => set({ appearanceLinking })} />
          {!s.faceRecognition ? 'Needs facial recognition to be on' : s.appearanceLinking ? 'On' : 'Off'}
        </label>
        <div className="mt-3 grid gap-3 sm:grid-cols-5">
          <Field label="Clothing similarity needed" hint="0.7 to 0.99; higher links fewer entries."><Input type="number" step={0.01} min={0.7} max={0.99} value={s.appearanceThreshold} onChange={(e) => set({ appearanceThreshold: Number(e.target.value) })} /></Field>
        </div>
      </Panel>
</Section>
      <Section layout="split" title="Retention (days)" description="How long each kind of data is kept.">
<Panel>
        <div className="grid gap-3 sm:grid-cols-5">
          {days('unidentifiedDays', 'Unidentified sightings')}
          {days('eventsDays', 'Entry and exit records')}
          {days('visitorDays', 'Visitor personal details')}
          {days('reportsDays', 'Summaries')}
          {days('notificationsDays', 'Notifications')}
        </div>
        <p className="mt-2 text-xs text-faint">Daily attendance records are kept. Face templates are deleted as soon as consent is withdrawn or an employee leaves.</p>
      </Panel>
</Section>
      <ErrorNote error={action.error} />
      <div className="flex items-center gap-3 lg:pl-[18rem]">
        <Button type="submit" variant="primary" busy={action.busy}>Save privacy settings</Button>
        {saved && <Tag tone="live"><span role="status">Saved</span></Tag>}
      </div>
    </form>
  );
}

function HealthPanel() {
  const { api } = useWf();
  const health = useData(() => api.get<Health>('/health'), []);
  return (
    <Resource state={health}>
      {(h) => (
        <div className="space-y-6">
          <Table
            empty="No sites assigned."
            head={['Site', 'Edge agent', 'Last report', 'Face recognition', 'Templates', 'Queued', 'Dropped']}
            rows={h.edges.map((e) => ({
              key: e.siteId,
              cells: [
                e.siteName,
                e.mode !== 'edge' ? 'Central site' : <span className="inline-flex items-center gap-2"><Dot tone={e.online ? 'live' : 'off'} />{e.online ? 'Connected' : 'Offline'}</span>,
                formatTime(e.reportedAt),
                e.status?.reason ?? e.status?.faceReason ?? (e.status ? (e.status.templates ? 'Ready' : 'Not in use') : '—'),
                e.status?.templates ?? 0,
                e.queued,
                e.dropped,
              ],
            }))}
          />
          <Table
            empty="No attendance cameras configured."
            head={['Camera', 'Frames', 'Last frame', 'Inference', 'Errors']}
            rows={h.cameras.map((c) => ({
              key: c.cameraId,
              cells: [
                c.name,
                <span className="inline-flex items-center gap-2"><Dot tone={c.online ? 'live' : 'off'} />{c.online ? 'Arriving' : 'Not arriving'}</span>,
                formatTime(c.lastFrameAt),
                c.avgInferenceMs ? `${c.avgInferenceMs} ms` : '—',
                c.errors ? `${c.errors}: ${c.lastError ?? ''}` : '0',
              ],
            }))}
          />
        </div>
      )}
    </Resource>
  );
}
