import { ModelProgress } from '../src/pages/workforce/Settings';
// Rendering tests with react-dom/server: no browser needed. Interactions are not covered here.
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { BarList, ColumnChart } from '../src/components/charts';
import { Resource } from '../src/components/wfui';
import { duration, qs, tabsFor, zonedIso, type AttendanceRow, type Location, type Overview, type Visit, type WfPermission } from '../src/lib/wf';
import { AttendanceTable } from '../src/pages/workforce/AttendanceTable';
import { countWithin } from '../src/pages/workforce/Occupancy';
import { OverviewStats } from '../src/pages/workforce/OverviewView';
import { VisitorTable } from '../src/pages/workforce/VisitorTable';

const html = (node: ReactElement) => renderToStaticMarkup(<MemoryRouter>{node}</MemoryRouter>);
const text = (node: ReactElement) => html(node).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

const overview: Overview = {
  date: '2026-12-01',
  totalEmployees: 200,
  attendance: { scheduled: 200, present: 184, absent: 16, late: 12, early: 1, expected: 0, on_leave: 0, pending: 3, inside: 100, departed: 84, incomplete: 0 },
  visitors: { registered: 23, arrived: 20, inside: 4, pending_approval: 0, overdue: 0 },
  pendingReviews: 2,
  occupancy: { total: 104, employees: 100, visitors: 4, contractors: 0, unknown: 0, unattributedExits: 0, entries: 230, exits: 126, peak: 207, freshness: 'stale', lastUpdated: null },
};

const row: AttendanceRow = {
  employeeId: 'e1', employeeCode: 'E-001', fullName: 'Asha Rao', date: '2026-12-01', branchName: 'Head Office', departmentName: 'Sales', shiftName: 'General', method: 'face',
  status: 'late', late: true, early: false, inside: false, closed: true, firstIn: '2026-12-01T04:10:00Z', lastOut: '2026-12-01T12:30:00Z', premisesSec: 30000, outsideSec: 0,
  workSec: 30000, lateSec: 600, earlySec: 0, overtimeSec: 0, flags: [], verification: 'verified',
} as AttendanceRow & { closed: boolean };

const visit: Visit = {
  id: 'v1', branchName: 'HQ', siteId: 's', siteName: 'HQ site', locationName: null, fullName: 'Vik Visitor', phone: null, company: 'Parcel Co', purpose: null, category: 'delivery',
  hostName: 'Asha Rao', status: 'checked_in', passCode: 'ABCDEFGH23', expectedAt: null, expectedMin: 30, checkedInAt: '2026-12-01T05:00:00Z', checkedOutAt: null, createdAt: '2026-12-01T05:00:00Z', overdue: true,
};

describe('overview dashboard', () => {
  it('shows every headline figure and says when the data is not live', () => {
    const t = text(<OverviewStats data={overview} />);
    for (const s of ['Total employees 200', 'Present today 184', 'No record today 16', 'Late arrivals 12', 'Peak occupancy 207', 'Visitors registered today 23', 'Total entries today 230']) expect(t).toContain(s);
    expect(t).toContain('Not live: cameras are not reporting');
    expect(t).toContain('No updates yet');
  });

  it('charts show an empty state rather than an empty axis, and label their values', () => {
    expect(text(<ColumnChart title="Late arrivals per day" data={[{ label: '1 Dec', value: 0 }]} />)).toContain('No data for this period yet.');
    expect(html(<ColumnChart title="Present" data={[{ label: '1 Dec', value: 7 }]} />)).toContain('aria-label="1 Dec: 7"');
    expect(text(<BarList title="By department" unit="%" max={100} data={[{ label: 'Sales', value: 92 }, { label: 'Ops', value: null }]} />)).toContain('Sales 92%');
  });
});

describe('attendance table', () => {
  it('renders the required columns in the organisation time zone', () => {
    const t = text(<AttendanceTable rows={[row]} timezone="Asia/Kolkata" />);
    for (const s of ['Employee ID', 'First check-in', 'Last check-out', 'Net working', 'Verification', 'E-001', 'Asha Rao', '09:40', '18:00', '8h 20m', 'Late', 'verified']) expect(t).toContain(s);
    expect(html(<AttendanceTable rows={[row]} timezone="UTC" />)).toContain('href="/workforce/employees/e1"');
  });
  it('explains an empty table', () => {
    expect(text(<AttendanceTable rows={[]} timezone="UTC" />)).toContain('No attendance records match.');
  });
});

describe('visitors', () => {
  it('shows host, status and overdue, with actions only when provided', () => {
    const t = text(<VisitorTable visits={[visit]} timezone="UTC" />);
    expect(t).toContain('Vik Visitor');
    expect(t).toContain('Inside');
    expect(t).toContain('Overdue');
    expect(t).not.toContain('Actions');
    expect(text(<VisitorTable visits={[visit]} timezone="UTC" actions={() => <button>Check out</button>} />)).toContain('Check out');
    expect(text(<VisitorTable visits={[]} timezone="UTC" />)).toContain('No visitors to show.');
  });
});

describe('role-based visibility', () => {
  const tabs = (permissions: WfPermission[], employeeId: string | null = null) => tabsFor({ permissions, employeeId }).map((t) => t.label);
  it('gives a guard only visitors and occupancy', () => {
    expect(tabs(['visitors.read', 'visitors.manage', 'occupancy.read'])).toEqual(['Visitors', 'Live occupancy']);
  });
  it('gives an employee only their own records', () => {
    expect(tabs([], 'e1')).toEqual(['My attendance']);
  });
  it('gives an administrator every section', () => {
    expect(tabs(['reports.read', 'employees.read', 'attendance.read', 'visitors.read', 'occupancy.read', 'shifts.manage', 'config.manage'])).toEqual([
      'Overview', 'Employees', 'Attendance', 'Visitors', 'Live occupancy', 'Departments', 'Shifts', 'Reports', 'Settings',
    ]);
  });
});

describe('states, filters and helpers', () => {
  const state = { data: null, error: null, loading: true, reload: () => undefined };
  it('has loading and error states', () => {
    expect(text(<Resource state={state}>{() => 'x'}</Resource>)).toContain('Loading');
    const failed = text(<Resource state={{ ...state, error: new Error('server unreachable') }}>{() => 'x'}</Resource>);
    expect(failed).toContain('server unreachable');
    expect(failed).toContain('Try again');
  });
  it('builds filter queries without empty values', () => {
    expect(qs({ from: '2026-12-01', branchId: '', status: 'late', offset: 0, q: undefined })).toBe('?from=2026-12-01&status=late&offset=0');
    expect(qs({ q: '' })).toBe('');
  });
  it('converts organisation wall-clock times and durations', () => {
    expect(zonedIso('2026-12-01', '09:00', 'Asia/Kolkata')).toBe('2026-12-01T03:30:00.000Z');
    expect(duration(30000)).toBe('8h 20m');
    expect(duration(null)).toBe('—');
  });
  it('rolls zone counts up to floors and buildings', () => {
    const loc = (id: string, parentId: string | null): Location => ({ id, parentId, siteId: 's', kind: 'zone', name: id, capacity: null, restricted: false });
    expect(countWithin([loc('b', null), loc('f', 'b'), loc('z', 'f')], { z: 3, f: 1 }, 'b')).toBe(4);
  });
});

describe('privacy model switch', () => {
  it('distinguishes saved and loaded models, offline sites, retries and skipped pictures', () => {
    const render = (status: 'waiting' | 'done') => text(<ModelProgress data={{
      model: 'auraface-v1', edges: [{ name: 'Office', online: true, loadedModel: 'sface-2021dec', reason: null },
        { name: 'Remote', online: false, loadedModel: null, reason: null }],
      reembed: { status, done: 2, total: 2, skipped: 1, error: status === 'waiting' ? 'Check connectivity' : null },
    }} />);
    const waiting = render('waiting');
    for (const label of ['auraface-v1', 'Loaded sface-2021dec', 'Offline', 'Waiting to retry', 'Check connectivity']) expect(waiting).toContain(label);
    expect(render('done')).toContain('Finished · 2 of 2 pictures processed · 1 skipped');
  });
});
