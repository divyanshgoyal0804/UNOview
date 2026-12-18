/** Presentation of the overview figures (pure, so it can be tested without a server). */
import { BarList, ColumnChart, type Datum } from '../../components/charts';
import { FreshnessNote, Stat, Stats } from '../../components/wfui';
import { clock, type Analytics, type Overview } from '../../lib/wf';

export function OverviewStats({ data }: { data: Overview }) {
  const a = data.attendance;
  const o = data.occupancy;
  return (
    <div className="space-y-3">
      <FreshnessNote freshness={o.freshness} lastUpdated={o.lastUpdated} />
      <Stats>
        <Stat label="Present today" value={<span className="text-gradient">{a.present}</span>} hint={a.scheduled ? `of ${a.scheduled} scheduled` : `of ${data.totalEmployees} employees`} />
        <Stat label="Employees inside" value={o.employees} hint={`${o.total} people on site`} />
        <Stat label="Late arrivals" value={a.late} />
        <Stat label="No record today" value={a.absent} hint={a.expected ? `${a.expected} not yet arrived` : undefined} />
        <Stat label="Pending verification" value={a.pending} hint={data.pendingReviews ? `${data.pendingReviews} sightings to review` : undefined} />
        <Stat label="Total employees" value={data.totalEmployees} />
      </Stats>
      <Stats>
        <Stat label="Visitors inside" value={o.visitors + o.contractors} />
        <Stat label="Visitors registered today" value={data.visitors.registered} />
        <Stat label="Total entries today" value={o.entries} />
        <Stat label="Total exits today" value={o.exits} />
        <Stat label="Current occupancy" value={o.total} hint={o.unknown ? `${o.unknown} unidentified` : undefined} />
        <Stat label="Peak occupancy" value={o.peak} />
      </Stats>
    </div>
  );
}

const day = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });

export function OverviewCharts({ data, timezone }: { data: Analytics; timezone: string }) {
  const daily = (pick: (d: Analytics['daily'][number]) => number | null): Datum[] => data.daily.map((d) => ({ label: day(d.date), value: pick(d) }));
  const hours = (rows: Analytics['arrivalsByHour']): Datum[] => rows.map((r) => ({ label: String(r.hour).padStart(2, '0'), title: `${String(r.hour).padStart(2, '0')}:00`, value: r.count }));
  const group = (rows: Analytics['departments']): Datum[] => rows.map((r) => ({ label: r.name, value: r.percentage, title: `${r.name}: ${r.present} present of ${r.scheduled} scheduled days` }));
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <ColumnChart title="Attendance percentage" data={daily((d) => d.percentage)} unit="%" max={100} />
      <ColumnChart title="Employees present per day" data={daily((d) => d.present)} />
      <BarList title="Attendance by department" data={group(data.departments)} unit="%" max={100} />
      <BarList title="Attendance by branch" data={group(data.branches)} unit="%" max={100} />
      <ColumnChart title="Arrivals by hour" data={hours(data.arrivalsByHour)} />
      <ColumnChart title="Departures by hour" data={hours(data.exitsByHour)} />
      <ColumnChart title="Late arrivals per day" data={daily((d) => d.late)} />
      <ColumnChart title="No recorded attendance per day" data={daily((d) => d.absent)} />
      <ColumnChart title="Visitors per day" data={data.visitorsByDay.map((v) => ({ label: day(v.date), value: v.count }))} />
      <ColumnChart title="Occupancy through the day" data={data.occupancy.map((p) => ({ label: clock(p.at, timezone), value: p.total }))} />
    </div>
  );
}
