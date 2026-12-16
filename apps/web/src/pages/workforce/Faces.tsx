/** Faces learnt from the cameras: unnamed groups of the same person, for a reviewer to name, split, merge or delete. */
import { useState } from 'react';
import { Button, Empty, ErrorNote, Notice, Select, useData } from '../../components/ui';
import { Dialog, Resource, useAction } from '../../components/wfui';
import { useWf, type WfFaceGroup, type WfFaceGroupDetail } from '../../lib/wf';
import { EmployeePicker } from './pickers';

const PAGE = 50;

export function FacesPage() {
  const { api, branchId } = useWf();
  const [offset, setOffset] = useState(0);
  const groups = useData(() => api.get<{ groups: WfFaceGroup[]; total: number }>('/faces/groups', { branchId, limit: PAGE, offset }), [branchId, offset]);
  const [open, setOpen] = useState<string | null>(null);

  return (
    <>
      <Notice>
        Faces of people the cameras did not recognise, grouped by person. Open a group, check the pictures and name it: those pictures then teach the
        cameras what that employee looks like. Remove pictures of someone else with “Not the same person”. Every picture you open is recorded in the audit log.
      </Notice>
      <Resource state={groups}>
        {(d) =>
          !d.groups.length ? (
            <Empty title="No faces yet" icon="image">
              Faces appear here after people walk past an entry or exit camera with “Learn faces from cameras” switched on in Settings.
            </Empty>
          ) : (
            <>
              <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-6">
                {d.groups.map((g) => (
                  <li key={g.id}>
                    <button type="button" onClick={() => setOpen(g.id)} className="flex w-full flex-col overflow-hidden rounded-md border border-line bg-panel text-left hover:border-line-strong focus:border-accent focus:outline-none">
                      {g.coverSampleId ? (
                        <img src={api.url(`/faces/samples/${g.coverSampleId}/image`)} alt="" loading="lazy" className="aspect-square w-full object-cover" />
                      ) : (
                        <div className="aspect-square w-full bg-raised" />
                      )}
                      <span className="space-y-0.5 p-2 text-xs">
                        <span className="block font-medium text-ink">{g.size} picture{g.size === 1 ? '' : 's'}</span>
                        <span className="block truncate text-muted">{g.cameras.join(', ') || 'Unknown camera'}</span>
                        <span className="block text-faint">Last seen {new Date(g.lastSeen).toLocaleString()}</span>
                        {g.suggestion && <span className="block truncate text-accent">Looks like {g.suggestion.name}</span>}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
              {d.total > PAGE && (
                <div className="flex items-center gap-3 text-sm">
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
  const { api } = useWf();
  const group = useData(() => api.get<WfFaceGroupDetail>(`/faces/groups/${id}`), [id]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [naming, setNaming] = useState(false);
  const [mergeWith, setMergeWith] = useState('');
  const action = useAction();
  const toggle = (sid: string) => setSelected((s) => (s.has(sid) ? new Set([...s].filter((x) => x !== sid)) : new Set([...s, sid])));
  const run = (fn: () => Promise<unknown>) => void action.run(async () => (await fn(), onChanged()));

  return (
    <Dialog title="Unrecognised person" onClose={onClose} wide>
      <Resource state={group}>
        {(g) => (
          <div className="space-y-4">
            {g.suggestion && (
              <p className="text-sm">
                The camera thought this might be <strong>{g.suggestion.name}</strong>
                {g.suggestion.score !== null && <span className="text-muted"> (similarity {g.suggestion.score.toFixed(2)})</span>}, but was not sure.
              </p>
            )}
            <p className="text-xs text-muted">Clearest first. Select pictures that show someone else, then choose “Not the same person”.</p>
            <ul className="grid max-h-[50vh] grid-cols-3 gap-2 overflow-auto sm:grid-cols-5">
              {g.samples.map((s, i) => (
                <li key={s.id}>
                  <button
                    type="button"
                    aria-pressed={selected.has(s.id)}
                    aria-label={`Picture ${i + 1}, ${s.cameraName ?? 'unknown camera'}, ${new Date(s.capturedAt).toLocaleString()}`}
                    onClick={() => toggle(s.id)}
                    className={`relative block w-full overflow-hidden rounded-md border-2 ${selected.has(s.id) ? 'border-alert' : 'border-transparent'}`}
                  >
                    <img src={api.url(`/faces/samples/${s.id}/image`)} alt="" loading="lazy" className="aspect-square w-full object-cover" />
                    <span className="block truncate bg-panel px-1 py-0.5 text-[11px] text-muted">{s.cameraName ?? '—'} · {new Date(s.capturedAt).toLocaleDateString()}</span>
                  </button>
                </li>
              ))}
            </ul>
            <ErrorNote error={action.error} />
            {naming ? (
              <div className="space-y-2 rounded-md border border-line p-3">
                <EmployeePicker
                  label="This is"
                  value={null}
                  onChange={(p) => p && run(() => api.post(`/faces/groups/${id}/assign`, { employeeId: p.id }))}
                />
                <p className="text-xs text-muted">Only active employees who have given consent can be named.</p>
                <Button variant="ghost" onClick={() => setNaming(false)}>Cancel</Button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <Button busy={action.busy} onClick={() => setNaming(true)}>This is…</Button>
                {g.suggestion && (
                  <Button variant="ghost" busy={action.busy} onClick={() => run(() => api.post(`/faces/groups/${id}/assign`, { employeeId: g.suggestion!.employeeId }))}>
                    Yes, it’s {g.suggestion.name}
                  </Button>
                )}
                <Button
                  variant="ghost"
                  busy={action.busy}
                  disabled={!selected.size || selected.size === g.samples.length}
                  onClick={() => run(() => api.post(`/faces/groups/${id}/split`, { sampleIds: [...selected] }))}
                >
                  Not the same person{selected.size ? ` (${selected.size})` : ''}
                </Button>
                {others.length > 0 && (
                  <span className="flex items-center gap-2">
                    <Select aria-label="Merge with group" value={mergeWith} onChange={(e) => setMergeWith(e.target.value)} className="!w-auto">
                      <option value="">Same person as…</option>
                      {others.map((o) => (
                        <option key={o.id} value={o.id}>
                          {o.size} picture{o.size === 1 ? '' : 's'}, last seen {new Date(o.lastSeen).toLocaleDateString()}
                          {o.suggestion ? ` (looks like ${o.suggestion.name})` : ''}
                        </option>
                      ))}
                    </Select>
                    <Button variant="ghost" busy={action.busy} disabled={!mergeWith} onClick={() => run(() => api.post(`/faces/groups/${id}/merge`, { groupIds: [mergeWith] }))}>
                      Merge
                    </Button>
                  </span>
                )}
                <Button
                  variant="danger"
                  busy={action.busy}
                  onClick={() => window.confirm('Delete this group and all its pictures?') && run(() => api.del(`/faces/groups/${id}`))}
                >
                  Delete
                </Button>
              </div>
            )}
          </div>
        )}
      </Resource>
    </Dialog>
  );
}
