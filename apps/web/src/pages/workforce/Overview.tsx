import { useState } from 'react';
import { Link } from 'react-router';
import { Input, linkCls, Notice, Section, Toolbar, ToolbarSpacer, useData, usePoll } from '../../components/ui';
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
      <Toolbar>
        <label className="flex items-center gap-2 text-sm text-muted">
          Date
          <Input type="date" value={date} max={todayIn(org.timezone)} onChange={(e) => e.target.value && setDate(e.target.value)} className="!w-auto" />
        </label>
        <ToolbarSpacer />
        <span className="px-2 text-xs text-muted">Updates every 30 seconds</span>
      </Toolbar>
      <Resource state={overview}>{(data) => <OverviewStats data={data} />}</Resource>
      <Section title="Trends" description="Attendance, arrivals and occupancy over the last days up to the chosen date.">
        <Resource state={analytics}>{(data) => <OverviewCharts data={data} timezone={org.timezone} />}</Resource>
      </Section>
      {can('attendance.read') && (
        <Section title="Employee attendance" description="Latest records for the chosen date." actions={<Link to="/workforce/attendance" className={linkCls}>All {rows.data?.total ?? ''} records</Link>}>
          <Resource state={rows}>{(data) => <AttendanceTable rows={data.rows} timezone={org.timezone} />}</Resource>
        </Section>
      )}
    </>
  );
}
