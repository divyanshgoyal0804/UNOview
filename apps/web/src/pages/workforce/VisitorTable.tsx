import type { ReactNode } from 'react';
import { Avatar, Tag } from '../../components/ui';
import { Badge, Table } from '../../components/wfui';
import { clock, type Visit } from '../../lib/wf';

export function VisitorTable({ visits, timezone, actions }: { visits: Visit[]; timezone: string; actions?: (v: Visit) => ReactNode }) {
  return (
    <Table
      empty="No visitors to show. Registered and expected visitors appear here."
      head={['Visitor', 'Category', 'Host', 'Location', 'Arrived', 'Left', 'Status', ...(actions ? ['Actions'] : [])]}
      rows={visits.map((v) => ({
        key: v.id,
        cells: [
          <span className="flex items-center gap-3">
            <Avatar name={v.fullName} />
            <span className="flex flex-col">
              <span className="font-medium">{v.fullName}</span>
              {v.company && <span className="text-xs text-muted">{v.company}</span>}
            </span>
          </span>,
          <Tag className="capitalize">{v.category}</Tag>,
          v.hostName ?? '—',
          [v.siteName, v.locationName].filter(Boolean).join(', ') || '—',
          <span className="tabular">{v.checkedInAt ? `${new Date(v.checkedInAt).toLocaleDateString()} ${clock(v.checkedInAt, timezone)}` : '—'}</span>,
          <span className="tabular">{clock(v.checkedOutAt, timezone)}</span>,
          <span className="flex flex-col items-start">
            <Badge status={v.status} />
            {v.overdue && <Tag tone="warn" className="mt-1">Overdue</Tag>}
          </span>,
          ...(actions ? [actions(v)] : []),
        ],
      }))}
    />
  );
}
