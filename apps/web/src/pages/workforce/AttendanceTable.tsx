import { Link } from 'react-router';
import { linkCls } from '../../components/ui';
import { Badge, Table } from '../../components/wfui';
import { clock, duration, words, type AttendanceRow } from '../../lib/wf';

export function AttendanceTable({ rows, timezone, showDate = false }: { rows: AttendanceRow[]; timezone: string; showDate?: boolean }) {
  return (
    <Table
      empty="No attendance records match. Records appear once employees exist and cameras or manual entries report arrivals."
      head={[...(showDate ? ['Date'] : []), 'Employee ID', 'Name', 'Department', 'Branch', 'First check-in', 'Last check-out', 'Net working', 'Status', 'Verification']}
      rows={rows.map((r) => ({
        key: `${r.employeeId}|${r.date}`,
        cells: [
          ...(showDate ? [<span className="whitespace-nowrap tabular">{r.date}</span>] : []),
          <span className="tabular">{r.employeeCode}</span>,
          <Link className={linkCls} to={`/workforce/employees/${r.employeeId}`}>{r.fullName}</Link>,
          r.departmentName ?? '—',
          r.branchName,
          <span className="tabular">{clock(r.firstIn, timezone)}</span>,
          <span className="tabular">{r.inside ? 'Inside' : clock(r.lastOut, timezone)}</span>,
          <span className="tabular">{r.workSec ? duration(r.workSec) : '—'}</span>,
          <span className="flex flex-col items-start">
            <Badge status={r.status} />
            {r.early && <span className="text-xs text-muted">Left early</span>}
          </span>,
          <span title={r.flags.map(words).join(', ')} className="capitalize text-muted">{r.verification === 'none' ? '—' : r.verification}</span>,
        ],
      }))}
    />
  );
}
