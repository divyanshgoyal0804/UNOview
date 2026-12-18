/** Who is inside now: branch → site → building → floor → zone, with camera health and manual reconciliation. */
import { useState, type FormEvent } from 'react';
import { ColumnChart } from '../../components/charts';
import { Button, Dot, Empty, ErrorNote, Field, Input, Notice, Panel, Section, Tag, useData, usePoll } from '../../components/ui';
import { Dialog, FreshnessNote, Resource, Stat, Stats, Table, useAction } from '../../components/wfui';
import { clock, useWf, type Location, type Occupancy, type SiteOccupancy } from '../../lib/wf';

/** People in a location including everything inside it. */
export function countWithin(locations: Location[], counts: Record<string, number>, id: string): number {
  return (counts[id] ?? 0) + locations.filter((l) => l.parentId === id).reduce((n, l) => n + countWithin(locations, counts, l.id), 0);
}

function Tree({ locations, parentId, counts }: { locations: Location[]; parentId: string | null; counts: Record<string, number> }) {
  const children = locations.filter((l) => l.parentId === parentId);
  if (!children.length) return null;
  return (
    <ul className={parentId ? 'ml-3 border-l border-line pl-3' : ''}>
      {children.map((l) => {
        const n = countWithin(locations, counts, l.id);
        const over = l.capacity !== null && n > l.capacity;
        return (
          <li key={l.id} className="py-1">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span>
                {l.name} <span className="text-xs text-faint">{l.kind}</span>{l.restricted && <Tag tone="warn" className="ml-2">Restricted</Tag>}
              </span>
              <span className="inline-flex items-center gap-2 tabular">
                {over && <><Dot tone="alert" /><Tag tone="alert">Over capacity</Tag></>}
                {n}{l.capacity !== null && <span className="text-faint">/ {l.capacity}</span>}
              </span>
            </div>
            {l.capacity !== null && (
              <div className="mt-1.5 h-1.5 rounded-full bg-raised" aria-hidden>
                <div className={`h-1.5 rounded-full ${over ? 'bg-alert' : 'bg-accent'}`} style={{ width: `${Math.min(100, (n / l.capacity) * 100)}%` }} />
              </div>
            )}
            <Tree locations={locations} parentId={l.id} counts={counts} />
          </li>
        );
      })}
    </ul>
  );
}

export function OccupancyPage() {
  const { api, branchId, structure, can, org } = useWf();
  const data = useData(() => api.get<Occupancy>('/occupancy', { branchId }), []);
  usePoll(() => data.refresh(), 10_000);
  const [correcting, setCorrecting] = useState<SiteOccupancy | null>(null);
  const action = useAction();

  return (
    <Resource state={data}>
      {(o) => {
        // A failed refresh keeps the old numbers on screen, so say how old they are.
        const age = Date.now() - Date.parse(o.asOf);
        const t = o.totals;
        if (!o.sites.length) return <Empty icon="live" title="No sites yet">Assign sites to branches and set up entry and exit cameras to see who is inside.</Empty>;
        const series = new Map<string, number>();
        for (const s of o.sites) for (const p of s.series) series.set(p.at, (series.get(p.at) ?? 0) + p.total);
        return (
          <>
            {age > 60_000 && <Notice>These numbers were fetched {Math.round(age / 60_000)} minutes ago and could not be refreshed.</Notice>}
            <FreshnessNote freshness={t.freshness} lastUpdated={t.lastUpdated} />
            <Stats>
              <Stat label="Inside now" value={t.total} />
              <Stat label="Employees" value={t.employees} />
              <Stat label="Visitors" value={t.visitors} />
              <Stat label="Contractors" value={t.contractors} />
              <Stat label="Unidentified" value={t.unknown} />
              <Stat label="Peak today" value={t.peak} />
              <Stat label="Entries today" value={t.entries} />
              <Stat label="Exits today" value={t.exits} />
              {t.inView && <Stat label="In view on inside cameras (estimate)" value={t.inView.people} />}
            </Stats>
            {t.unattributedExits > 0 && (
              <Notice>{t.unattributedExits} exit(s) could not be matched to a person, so some people listed below may already have left. The head count already allows for this.</Notice>
            )}
            <ColumnChart title="Occupancy today" data={[...series].sort().map(([at, total]) => ({ label: clock(at, org.timezone), value: total }))} empty="Nobody has been recorded inside today." />
            <ErrorNote error={action.error} />
            {structure.branches
              .filter((b) => o.sites.some((s) => s.branchId === b.id))
              .map((b) => (
                <Section
                  key={b.id}
                  title={`${structure.organisation.name}, ${b.name}`}
                  actions={<Tag tone="accent" className="tabular">{o.sites.filter((s) => s.branchId === b.id).reduce((n, s) => n + s.total, 0)} inside</Tag>}
                >
                  <div className="grid gap-4 xl:grid-cols-2">
                    {o.sites.filter((s) => s.branchId === b.id).map((site) => (
                      <Panel key={site.siteId} title={`${site.siteName}: ${site.total} inside`} actions={can('occupancy.correct') ? <Button variant="ghost" onClick={() => setCorrecting(site)}>Correct count</Button> : undefined}>
                        <FreshnessNote freshness={site.freshness} lastUpdated={site.lastUpdated} className="mb-3" />
                        <Tree locations={structure.locations.filter((l) => l.siteId === site.siteId)} parentId={null} counts={site.byLocation} />
                        {structure.locations.some((l) => l.siteId === site.siteId) && site.total > Object.values(site.byLocation).reduce((n, v) => n + v, 0) && (
                          <p className="flex justify-between py-1 text-sm text-muted">
                            <span>Zone not known</span>
                            <span className="tabular">{site.total - Object.values(site.byLocation).reduce((n, v) => n + v, 0)}</span>
                          </p>
                        )}
                        <ul className="mt-3 space-y-1 text-sm">
                          {o.cameras.filter((c) => c.siteId === site.siteId).map((c) => (
                            <li key={c.cameraId} className="flex items-center gap-2">
                              <Dot tone={c.online ? 'live' : 'off'} />
                              <span className="truncate">{c.name}</span>
                              <span className="ml-auto text-xs text-muted"><span className="capitalize">{c.mode}</span> · {c.online ? 'Online' : 'Not reporting'}</span>
                            </li>
                          ))}
                          {!o.cameras.some((c) => c.siteId === site.siteId) && <li className="text-muted">No attendance cameras configured.</li>}
                        </ul>
                        {site.people.length > 0 && (
                          <details className="mt-3">
                            <summary className="min-h-11 cursor-pointer text-sm text-muted sm:min-h-0">Identified people inside ({site.people.length})</summary>
                            <div className="mt-2">
                              <Table
                                empty=""
                                head={['Name', 'Type', 'Since', ...(can('occupancy.correct') ? [''] : [])]}
                                rows={site.people.map((p) => ({
                                  key: p.key,
                                  cells: [
                                    p.name,
                                    <span className="capitalize">{p.type}</span>,
                                    <span className="tabular">{clock(p.since, org.timezone)}</span>,
                                    ...(can('occupancy.correct') ? [<Button variant="ghost" onClick={() => void action.run(async () => (await api.post('/occupancy/mark-left', { siteId: site.siteId, key: p.key }), data.refresh()))}>Mark as left</Button>] : []),
                                  ],
                                }))}
                              />
                            </div>
                          </details>
                        )}
                      </Panel>
                    ))}
                  </div>
                </Section>
              ))}
            {correcting && (
              <Dialog title={`Correct the count at ${correcting.siteName}`} onClose={() => setCorrecting(null)}>
                <CorrectionDialog site={correcting} onDone={() => (setCorrecting(null), data.refresh())} />
              </Dialog>
            )}
          </>
        );
      }}
    </Resource>
  );
}

function CorrectionDialog({ site, onDone }: { site: SiteOccupancy; onDone: () => void }) {
  const { api } = useWf();
  const [count, setCount] = useState(String(site.unknown));
  const [reason, setReason] = useState('');
  const action = useAction();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void action.run(async () => (await api.post('/occupancy/corrections', { siteId: site.siteId, unknownCount: Number(count), reason }), onDone()));
  };
  return (
    <form onSubmit={submit} className="space-y-3">
      <p className="text-sm text-muted">Set the number of unidentified people actually inside now. Identified people are not changed; use “Mark as left” for them.</p>
      <Field label="Unidentified people inside"><Input type="number" min={0} required value={count} onChange={(e) => setCount(e.target.value)} /></Field>
      <Field label="Reason"><Input required minLength={3} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      <ErrorNote error={action.error} />
      <div className="mt-5 flex justify-end"><Button type="submit" variant="primary" busy={action.busy}>Save correction</Button></div>
    </form>
  );
}
