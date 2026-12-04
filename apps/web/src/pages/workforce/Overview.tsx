import { useState } from 'react';
import { Link } from 'react-router';
import { Input, linkCls, Notice, useData, usePoll } from '../../components/ui';
import { Resource } from '../../components/wfui';
import { todayIn, useWf, type Analytics, type Overview } from '../../lib/wf';
import { AttendanceTable } from './AttendanceTable';
import { OverviewCharts, OverviewStats } from './OverviewView';
import type { AttendanceRow } from '../../lib/wf';

export function OverviewPage() {
  const { api, branchId, org, can, structure } = useWf();
  const [date, setDate] = useState(() => todayIn(org.timezone));
  const overview = useData(() => api.get<Overview>('/overview', { date, branchId }), [date]);
  const analytics = useData(() => api.get<Analytics>('/analytics', { to: date, branchId }), [date]);
  const rows = useData(() => (can('attendance.read') ? api.get<{ rows: AttendanceRow[]; total: number }>('/attendance', { date, branchId, limit: 10 }) : Promise.resolve({ rows: [], total: 0 })), [date]);
  usePoll(() => (overview.refresh(), rows.refresh()), 30_000);
  const setupNeeded = !structure.sites.length;

  return (
    <>
      {setupNeeded && (
        <Notice>
          No sites are assigned to a branch yet, so nothing is being recorded. {can('config.manage') && <Link to="/workforce/settings" className={linkCls}>Open settings</Link>}
        </Notice>
      )}
      <label className="flex items-center gap-2 text-sm text-muted">
        Date
        <Input type="date" value={date} max={todayIn(org.timezone)} onChange={(e) => e.target.value && setDate(e.target.value)} className="!w-auto" />
      </label>
      <Resource state={overview}>{(data) => <OverviewStats data={data} />}</Resource>
      <Resource state={analytics}>{(data) => <OverviewCharts data={data} timezone={org.timezone} />}</Resource>
      {can('attendance.read') && (
        <section>
          <div className="mb-2 flex items-baseline justify-between gap-3">
            <h2 className="text-base font-semibold">Employee attendance</h2>
            <Link to="/workforce/attendance" className={linkCls}>All {rows.data?.total ?? ''} records</Link>
          </div>
          <Resource state={rows}>{(data) => <AttendanceTable rows={data.rows} timezone={org.timezone} />}</Resource>
        </section>
      )}
    </>
  );
}
