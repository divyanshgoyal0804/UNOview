import { useState } from 'react';
import { Button, Empty, ErrorNote, formatTime, Input, linkCls, Panel, Select, Tag, Toolbar, useData } from '../../components/ui';
import { Resource, useAction } from '../../components/wfui';
import { todayIn, useWf, type Report } from '../../lib/wf';

export function ReportsPage() {
  const { api, branchId, org, structure } = useWf();
  const [date, setDate] = useState(() => todayIn(org.timezone));
  const [scope, setScope] = useState(branchId || (org.branchIds ? (structure.branches[0]?.id ?? '') : ''));
  const reports = useData(() => api.get<{ reports: Report[] }>('/reports', { branchId }), []);
  const action = useAction();
  return (
    <>
      <Toolbar>
        <label className="flex items-center gap-2 text-sm text-muted">Date<Input type="date" value={date} max={todayIn(org.timezone)} onChange={(e) => e.target.value && setDate(e.target.value)} className="!w-auto" /></label>
        <label className="flex items-center gap-2 text-sm text-muted">
          Scope
          <Select value={scope} onChange={(e) => setScope(e.target.value)} className="!w-auto">
            {!org.branchIds && <option value="">Whole organisation</option>}
            {structure.branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </Select>
        </label>
        <div className="flex-1" aria-hidden />
        <Button variant="primary" busy={action.busy} onClick={() => void action.run(async () => (await api.post('/reports', { date, branchId: scope || null }), reports.reload()))}>
          Generate summary
        </Button>
      </Toolbar>
      <p className="max-w-2xl text-sm text-muted">Summaries are also produced automatically at the time set under Settings. For row-by-row data, export from Attendance.</p>
      <ErrorNote error={action.error} />
      <Resource state={reports}>
        {(d) =>
          !d.reports.length ? (
            <Empty icon="rules" title="No summaries yet">Generate one for any date, or wait for the daily run.</Empty>
          ) : (
            <div className="space-y-3">
              {d.reports.map((r) => (
                <Panel key={r.id} title={`${r.branchName ?? org.name} · ${r.date}`} actions={<Tag className="tabular">Generated {formatTime(r.generatedAt)}</Tag>}>
                  <p className="max-w-3xl whitespace-pre-line text-sm leading-relaxed">{r.summary}</p>
                  <p className="mt-4 flex flex-wrap gap-x-5 gap-y-1 border-t border-line pt-3 text-sm">
                    {(['csv', 'xlsx', 'txt'] as const).map((f) => (
                      <a key={f} className={linkCls} href={api.url(`/reports/${r.id}/download`, { format: f })} download>
                        Download {f === 'xlsx' ? 'Excel' : f === 'csv' ? 'CSV' : 'text'}
                      </a>
                    ))}
                  </p>
                </Panel>
              ))}
            </div>
          )
        }
      </Resource>
    </>
  );
}
