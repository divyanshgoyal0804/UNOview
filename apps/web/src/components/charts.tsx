/**
 * Small single-series charts. One hue (magnitude), thin marks with rounded data ends, values on hover/focus,
 * and a table view of the same numbers.
 */
import { useState } from 'react';

export interface Datum {
  label: string;
  value: number | null;
  /** Longer text for the tooltip and table. */
  title?: string;
}

const show = (v: number | null, unit: string) => (v === null ? 'no data' : `${v}${unit}`);

function Card({ title, data, unit, empty, children }: { title: string; data: Datum[]; unit: string; empty: string; children: React.ReactNode }) {
  const [table, setTable] = useState(false);
  const hasData = data.some((d) => d.value);
  return (
    <figure className="min-w-0 rounded-lg border border-line bg-panel p-4">
      <figcaption className="mb-3 flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold">{title}</h3>
        {hasData && (
          <button type="button" aria-pressed={table} onClick={() => setTable((t) => !t)} className="min-h-11 text-xs text-muted hover:text-ink sm:min-h-0">
            {table ? 'Show chart' : 'Show table'}
          </button>
        )}
      </figcaption>
      {!hasData ? (
        <p className="flex h-36 items-center justify-center text-center text-sm text-faint">{empty}</p>
      ) : table ? (
        <div className="max-h-56 overflow-auto">
          <table className="w-full text-sm">
            <thead className="sr-only"><tr><th>Label</th><th>Value</th></tr></thead>
            <tbody className="divide-y divide-line">
              {data.map((d) => (
                <tr key={d.label + (d.title ?? '')}>
                  <td className="py-1 text-muted">{d.title ?? d.label}</td>
                  <td className="py-1 text-right tabular">{show(d.value, unit)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        children
      )}
    </figure>
  );
}

/** Vertical columns for a time axis. */
export function ColumnChart({ title, data, unit = '', max, empty = 'No data for this period yet.' }: { title: string; data: Datum[]; unit?: string; max?: number; empty?: string }) {
  const [active, setActive] = useState<number | null>(null);
  const top = max ?? Math.max(1, ...data.map((d) => d.value ?? 0));
  const hovered = active === null ? null : data[active];
  const every = Math.max(1, Math.ceil(data.length / 7));
  return (
    <Card title={title} data={data} unit={unit} empty={empty}>
      <div className="flex justify-between text-xs text-faint tabular" aria-live="polite">
        <span>{top}{unit}</span>
        <span className="text-ink">{hovered ? `${hovered.title ?? hovered.label}: ${show(hovered.value, unit)}` : ''}</span>
      </div>
      <div className="mt-1 flex h-32 items-end gap-0.5 border-b border-t border-line/60" onMouseLeave={() => setActive(null)}>
        {data.map((d, i) => (
          <button
            type="button"
            key={i}
            aria-label={`${d.title ?? d.label}: ${show(d.value, unit)}`}
            onMouseEnter={() => setActive(i)}
            onFocus={() => setActive(i)}
            onBlur={() => setActive(null)}
            className="group flex h-full min-w-0 flex-1 items-end justify-center"
          >
            <span
              className={`block w-full max-w-6 rounded-t-[4px] ${active === i ? 'bg-accent-strong' : 'bg-accent'}`}
              style={{ height: d.value ? `max(2px, ${Math.min(100, (d.value / top) * 100)}%)` : 0 }}
            />
          </button>
        ))}
      </div>
      <div className="mt-1 flex gap-0.5 text-[11px] text-faint tabular" aria-hidden>
        {data.map((d, i) => (
          <span key={i} className="min-w-0 flex-1 whitespace-nowrap">{i % every === 0 ? d.label : ''}</span>
        ))}
      </div>
    </Card>
  );
}

/** Horizontal bars with direct labels, for comparing groups. */
export function BarList({ title, data, unit = '', max, empty = 'No data for this period yet.' }: { title: string; data: Datum[]; unit?: string; max?: number; empty?: string }) {
  const top = max ?? Math.max(1, ...data.map((d) => d.value ?? 0));
  return (
    <Card title={title} data={data} unit={unit} empty={empty}>
      <ul className="max-h-56 space-y-2 overflow-auto">
        {data.map((d) => (
          <li key={d.label} title={d.title ?? `${d.label}: ${show(d.value, unit)}`}>
            <div className="flex justify-between gap-3 text-sm">
              <span className="truncate text-muted">{d.label}</span>
              <span className="tabular">{show(d.value, unit)}</span>
            </div>
            <div className="mt-1 h-2 rounded-[4px] bg-raised">
              <div className="h-2 rounded-[4px] bg-accent" style={{ width: `${Math.min(100, ((d.value ?? 0) / top) * 100)}%` }} />
            </div>
          </li>
        ))}
      </ul>
    </Card>
  );
}
