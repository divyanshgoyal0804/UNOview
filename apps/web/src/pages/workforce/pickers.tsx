import { useState } from 'react';
import { Button, Field, Input, useData } from '../../components/ui';
import { useWf } from '../../lib/wf';

type Person = { id: string; fullName: string; employeeCode?: string };

/** Type-ahead over employee names (works for reception, who cannot open employee records). */
export function EmployeePicker({ value, onChange, label = 'Employee' }: { value: Person | null; onChange: (p: Person | null) => void; label?: string }) {
  const { api } = useWf();
  const [q, setQ] = useState('');
  const found = useData(() => (q.trim().length >= 2 ? api.get<{ hosts: Person[] }>('/hosts', { q: q.trim() }) : Promise.resolve({ hosts: [] as Person[] })), [q]);
  if (value) {
    return (
      <div className="flex items-center gap-3 text-sm">
        <span className="text-muted">{label}:</span>
        <span className="font-medium">{value.fullName}</span>
        <Button variant="ghost" onClick={() => onChange(null)}>Change</Button>
      </div>
    );
  }
  return (
    <div>
      <Field label={label}>
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Type a name or employee ID" />
      </Field>
      {q.trim().length >= 2 && (
        <ul className="mt-1 max-h-48 overflow-auto rounded-md border border-line bg-canvas">
          {found.data?.hosts.map((h) => (
            <li key={h.id}>
              <button
                type="button"
                className="flex min-h-11 w-full items-center justify-between gap-3 px-3 text-left text-sm hover:bg-raised sm:min-h-9"
                onClick={() => {
                  onChange(h);
                  setQ('');
                }}
              >
                <span>{h.fullName}</span>
                <span className="text-xs text-faint tabular">{h.employeeCode}</span>
              </button>
            </li>
          ))}
          {found.data && !found.data.hosts.length && <li className="px-3 py-2 text-sm text-muted">No one matches.</li>}
        </ul>
      )}
    </div>
  );
}
