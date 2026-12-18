/** Faces learnt from the cameras: unnamed groups of the same person, for a reviewer to name, split, merge or delete. */
import { useState } from 'react';
import { Button, Empty, ErrorNote, Field, Input, Notice, Segmented, Select, Skeleton, Tag, Toolbar, ToolbarSpacer, useData } from '../../components/ui';
import { Icon } from '../../components/icons';
import { Dialog, Resource, useAction } from '../../components/wfui';
import { seenRange, useWf, type WfFaceGroup, type WfFaceGroupDetail, type WfFaceLabelKind } from '../../lib/wf';
import { EmployeePicker } from './pickers';

const PAGE = 50;
type Filter = 'unlabelled' | 'labelled' | 'all';
const KINDS: { value: WfFaceLabelKind; label: string }[] = [{ value: 'visitor', label: 'Visitor' }, { value: 'contractor', label: 'Contractor' }, { value: 'other', label: 'Other' }];
const kindName = (k: WfFaceLabelKind | null) => KINDS.find((x) => x.value === k)?.label ?? '';

export function FacesPage() {
  const { api, branchId, org } = useWf();
  const [offset, setOffset] = useState(0);
  const [filter, setFilter] = useState<Filter>('unlabelled');
  const groups = useData(() => api.get<{ groups: WfFaceGroup[]; total: number }>('/faces/groups', { branchId, limit: PAGE, offset, labelled: filter }), [branchId, offset, filter]);
  const [open, setOpen] = useState<string | null>(null);

  return (
    <>
      <Toolbar>
        <Segmented
          label="Which groups"
          value={filter}
          onChange={(v) => (setOffset(0), setFilter(v))}
          options={[{ value: 'unlabelled', label: 'To review' }, { value: 'labelled', label: 'Labelled' }, { value: 'all', label: 'All' }]}
        />
        <ToolbarSpacer />
        {groups.data && <span className="px-2 text-sm text-muted tabular">{groups.data.total} {groups.data.total === 1 ? 'person' : 'people'}</span>}
      </Toolbar>
      <Notice>
        Faces of people the cameras did not recognise, grouped by person. Open a group, check the pictures and name it: those pictures then teach the
        cameras what that employee looks like. Remove pictures of someone else with “Not the same person”. Every picture you open is recorded in the audit log.
      </Notice>
      {groups.loading && !groups.data && (
        <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6" aria-label="Loading faces">
          {Array.from({ length: 8 }, (_, i) => <li key={i}><Skeleton className="aspect-[4/5] rounded-xl" /></li>)}
        </ul>
      )}
      <Resource state={groups}>
        {(d) =>
          !d.groups.length ? (
            <Empty title={filter === 'labelled' ? 'No labelled people' : filter === 'all' ? 'No faces yet' : 'Nothing to review'} icon="image">
              {filter === 'labelled'
                ? 'Open a group and choose “Label as…” to keep a courier, cleaner or regular visitor without adding them as an employee.'
                : 'Faces appear here after people walk past an entry or exit camera with “Learn faces from cameras” switched on in Settings.'}
            </Empty>
          ) : (
            <>
              <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
                {d.groups.map((g) => (
                  <li key={g.id}>
                    <button type="button" onClick={() => setOpen(g.id)} className="surface lift group flex w-full flex-col overflow-hidden rounded-xl text-left focus-visible:outline-offset-2">
                      <span className="relative block aspect-square w-full bg-black">
                        {g.coverSampleId ? (
                          <img src={api.url(`/faces/samples/${g.coverSampleId}/image`)} alt="" loading="lazy" className="size-full object-cover" />
                        ) : (
                          <span className="flex size-full items-center justify-center text-faint"><Icon name="user" className="size-10" /></span>
                        )}
                        <span className="osd-chip absolute left-2 top-2 rounded-full px-2 py-0.5 text-xs font-medium tabular">{g.size} picture{g.size === 1 ? '' : 's'}</span>
                      </span>
                      <span className="block space-y-1.5 p-3 text-xs">
                        {g.label ? (
                          <span className="block"><Tag tone="accent" className="max-w-full"><span className="truncate">{g.label}</span><span className="text-muted">· {kindName(g.labelKind)}</span></Tag></span>
                        ) : g.suggestion ? (
                          <span className="block"><Tag tone="warn" className="max-w-full"><span className="truncate">Looks like {g.suggestion.name}</span></Tag></span>
                        ) : (
                          <span className="block"><Tag>Unrecognised</Tag></span>
                        )}
                        <span className="block truncate text-muted">{g.cameras.join(', ') || 'Unknown camera'}</span>
                        <span className="block text-faint tabular">{seenRange(g.firstSeen, g.lastSeen, org.timezone)}</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              {d.total > PAGE && (
                <div className="flex items-center justify-center gap-3 text-sm">
                  <Button variant="ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Previous</Button>
                  <span className="text-muted tabular">
                    {offset + 1}–{Math.min(offset + PAGE, d.total)} of {d.total}
                  </span>
                  <Button variant="ghost" disabled={offset + PAGE >= d.total} onClick={() => setOffset(offset + PAGE)}>Next</Button>
                </div>
              )}
              {open && <GroupDialog id={open} others={d.groups.filter((g) => g.id !== open)} onClose={() => setOpen(null)} onChanged={() => (setOpen(null), groups.reload())} />}
            </>
          )
        }
      </Resource>
    </>
  );
}

function GroupDialog({ id, others, onClose, onChanged }: { id: string; others: WfFaceGroup[]; onClose: () => void; onChanged: () => void }) {
  const { api, org } = useWf();
  const group = useData(() => api.get<WfFaceGroupDetail>(`/faces/groups/${id}`), [id]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [naming, setNaming] = useState(false);
  const [labelling, setLabelling] = useState(false);
  const [labelText, setLabelText] = useState('');
  const [labelKind, setLabelKind] = useState<WfFaceLabelKind>('visitor');
  const [mergeWith, setMergeWith] = useState('');
  const action = useAction();
  const toggle = (sid: string) => setSelected((s) => (s.has(sid) ? new Set([...s].filter((x) => x !== sid)) : new Set([...s, sid])));
  const run = (fn: () => Promise<unknown>) => void action.run(async () => (await fn(), onChanged()));

  return (
    <Dialog title={group.data?.label ?? 'Unrecognised person'} onClose={onClose} wide>
      <Resource state={group}>
        {(g) => (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Tag className="tabular">{g.samples.length} picture{g.samples.length === 1 ? '' : 's'}</Tag>
              <span className="text-muted tabular">{seenRange(new Date(Math.min(...g.samples.map((x) => Date.parse(x.capturedAt)))).toISOString(), new Date(Math.max(...g.samples.map((x) => Date.parse(x.capturedAt)))).toISOString(), org.timezone)}</span>
              {g.label && (
                <>
                  <Tag tone="accent">{g.label} · {kindName(g.labelKind)}</Tag>
                  <Button variant="ghost" busy={action.busy} onClick={() => run(() => api.del(`/faces/groups/${id}/label`))}>Remove label</Button>
                </>
              )}
            </div>
            {g.suggestion && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-warn/30 bg-warn/[0.08] px-4 py-3 text-sm">
                <p>
                  The camera thought this might be <strong>{g.suggestion.name}</strong>
                  {g.suggestion.score !== null && <span className="text-muted"> (similarity {g.suggestion.score.toFixed(2)})</span>}, but was not sure.
                </p>
                <Button variant="primary" busy={action.busy} onClick={() => run(() => api.post(`/faces/groups/${id}/assign`, { employeeId: g.suggestion!.employeeId }))}>
                  Yes, it’s {g.suggestion.name}
                </Button>
              </div>
            )}
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <p className="text-xs text-muted">Clearest first. Select pictures that show someone else, then choose “Not the same person”.</p>
              {selected.size > 0 && (
                <span className="flex items-center gap-2 text-sm tabular">
                  <Tag tone="accent">{selected.size} selected</Tag>
                  <Button variant="ghost" onClick={() => setSelected(new Set())}>Clear</Button>
                </span>
              )}
            </div>
            <ul className="scroll-thin grid max-h-[46vh] grid-cols-3 gap-2 overflow-auto p-1 sm:grid-cols-4 lg:grid-cols-6">
              {g.samples.map((s, i) => {
                const on = selected.has(s.id);
                return (
                  <li key={s.id}>
                    <button
                      type="button"
                      aria-pressed={on}
                      aria-label={`Picture ${i + 1}, ${s.cameraName ?? 'unknown camera'}, ${new Date(s.capturedAt).toLocaleString()}`}
                      onClick={() => toggle(s.id)}
                      className={`relative block w-full overflow-hidden rounded-xl bg-black transition-[box-shadow,transform] focus-visible:outline-offset-2 ${on ? 'shadow-[0_0_0_2px_var(--color-accent),0_0_20px_-4px_var(--color-glow)]' : 'shadow-[inset_0_0_0_1px_rgb(255_255_255/0.1)] hover:shadow-[0_0_0_1px_var(--color-line-strong)]'}`}
                    >
                      <img src={api.url(`/faces/samples/${s.id}/image`)} alt="" loading="lazy" className={`aspect-square w-full object-cover transition-opacity ${on ? 'opacity-70' : ''}`} />
                      {on && <span className="absolute right-1.5 top-1.5 flex size-6 items-center justify-center rounded-full bg-accent text-accent-ink"><Icon name="check" className="size-4" /></span>}
                      <span className="osd-chip absolute inset-x-1.5 bottom-1.5 truncate rounded-full px-2 py-0.5 text-center text-[11px]">{s.cameraName ?? '—'} · {new Date(s.capturedAt).toLocaleDateString()}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
            <ErrorNote error={action.error} />
            {naming ? (
              <div className="surface space-y-3 rounded-xl p-4">
                <EmployeePicker
                  label="This is"
                  value={null}
                  onChange={(p) => p && run(() => api.post(`/faces/groups/${id}/assign`, { employeeId: p.id }))}
                />
                <p className="text-xs text-muted">Only active employees who have given consent can be named.</p>
                <Button variant="ghost" onClick={() => setNaming(false)}>Cancel</Button>
              </div>
            ) : labelling ? (
              <form
                className="surface space-y-3 rounded-xl p-4"
                onSubmit={(e) => (e.preventDefault(), run(() => api.post(`/faces/groups/${id}/label`, { label: labelText.trim(), kind: labelKind })))}
              >
                <div className="grid gap-3 sm:grid-cols-[1fr_12rem]">
                  <Field label="Name" hint="For someone who is not an employee, e.g. “Courier (DHL)”.">
                    <Input value={labelText} maxLength={80} onChange={(e) => setLabelText(e.target.value)} autoFocus />
                  </Field>
                  <Field label="Kind">
                    <Select value={labelKind} onChange={(e) => setLabelKind(e.target.value as WfFaceLabelKind)}>
                      {KINDS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
                    </Select>
                  </Field>
                </div>
                <p className="text-xs text-muted">Labelled people are kept past the usual picture retention (their newest 100 pictures).</p>
                <div className="flex justify-end gap-2">
                  <Button variant="ghost" onClick={() => setLabelling(false)}>Cancel</Button>
                  <Button type="submit" variant="primary" busy={action.busy} disabled={!labelText.trim()}>Save label</Button>
                </div>
              </form>
            ) : (
              <div className="space-y-4 border-t border-line pt-4">
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="primary" busy={action.busy} onClick={() => setNaming(true)}>This is…</Button>
                  <Button busy={action.busy} onClick={() => (setLabelText(g.label ?? ''), setLabelKind(g.labelKind ?? 'visitor'), setLabelling(true))}>Label as…</Button>
                  <Button
                    busy={action.busy}
                    disabled={!selected.size || selected.size === g.samples.length}
                    onClick={() => run(() => api.post(`/faces/groups/${id}/split`, { sampleIds: [...selected] }))}
                  >
                    Not the same person{selected.size ? ` (${selected.size})` : ''}
                  </Button>
                  <span className="flex-1" />
                  <Button
                    variant="danger"
                    busy={action.busy}
                    onClick={() => window.confirm('Delete this group and all its pictures?') && run(() => api.del(`/faces/groups/${id}`))}
                  >
                    Delete group
                  </Button>
                </div>
                {others.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Select aria-label="Merge with group" value={mergeWith} onChange={(e) => setMergeWith(e.target.value)} className="!w-full sm:!w-auto sm:max-w-md">
                      <option value="">Same person as…</option>
                      {others.map((o) => (
                        <option key={o.id} value={o.id}>
                          {o.size} picture{o.size === 1 ? '' : 's'}, {seenRange(o.firstSeen, o.lastSeen, org.timezone).toLowerCase()}
                          {o.label ? ` [${o.label}]` : ''}
                          {o.suggestion ? ` (looks like ${o.suggestion.name})` : ''}
                        </option>
                      ))}
                    </Select>
                    <Button variant="ghost" busy={action.busy} disabled={!mergeWith} onClick={() => run(() => api.post(`/faces/groups/${id}/merge`, { groupIds: [mergeWith] }))}>
                      Merge groups
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </Resource>
    </Dialog>
  );
}
