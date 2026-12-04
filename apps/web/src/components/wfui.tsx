/** Shared workforce pieces, built on the UNOview design system. */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { FRESHNESS, STATUS_LABEL, words, type Freshness } from '../lib/wf';
import { Button, Dot, ErrorNote, Loading } from './ui';

export function Badge({ status }: { status: string }) {
  const s = STATUS_LABEL[status] ?? { tone: 'idle' as const, label: words(status) };
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <Dot tone={s.tone} />
      {s.label}
    </span>
  );
}

export function FreshnessNote({ freshness, lastUpdated, className = '' }: { freshness: Freshness; lastUpdated: string | null; className?: string }) {
  const f = FRESHNESS[freshness];
  return (
    <p className={`flex flex-wrap items-center gap-2 text-sm ${className}`} role="status">
      <Dot tone={f.tone} />
      <span>{f.label}</span>
      <span className="text-muted tabular">{lastUpdated ? `Last update ${new Date(lastUpdated).toLocaleString()}` : 'No updates yet'}</span>
    </p>
  );
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: string | undefined }) {
  return (
    <div className="min-w-0 rounded-lg border border-line bg-panel px-4 py-3">
      <div className="text-xs text-muted">{label}</div>
      <div className="mt-0.5 text-2xl font-semibold tracking-tight tabular">{value}</div>
      {hint && <div className="text-xs text-faint">{hint}</div>}
    </div>
  );
}

export const Stats = ({ children }: { children: ReactNode }) => <div className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-6">{children}</div>;

/** Table that scrolls sideways on small screens, with an explicit empty state. */
export function Table({ head, rows, empty }: { head: string[]; rows: { key: string; cells: ReactNode[] }[]; empty: string }) {
  if (!rows.length) return <p className="rounded-lg border border-line bg-panel px-4 py-8 text-center text-muted">{empty}</p>;
  return (
    <div className="overflow-x-auto rounded-lg border border-line bg-panel">
      <table className="w-full text-left text-sm">
        <thead>
          <tr className="border-b border-line text-xs text-muted">
            {head.map((h) => (
              <th key={h} scope="col" className="whitespace-nowrap px-3 py-2.5 font-medium">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.map((r) => (
            <tr key={r.key} className="hover:bg-raised/50">
              {r.cells.map((c, i) => (
                <td key={i} className="px-3 py-2.5 align-middle">{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Dialog({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog ref={ref} onClose={onClose} aria-label={title} className={`m-auto max-h-[90vh] w-[calc(100%-2rem)] overflow-auto rounded-lg border border-line bg-panel p-0 text-ink shadow-pop backdrop:bg-black/60 ${wide ? 'max-w-3xl' : 'max-w-lg'}`}>
      <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
        <h2 className="font-semibold">{title}</h2>
        <Button variant="ghost" onClick={onClose}>Close</Button>
      </div>
      <div className="p-4">{children}</div>
    </dialog>
  );
}

/** Run an action with busy and error state; used by every form and row button. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const run = async (fn: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      return true;
    } catch (err) {
      setError(err);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run, setError };
}

/** Standard loading / error / content states for a fetched resource. */
export function Resource<T>({ state, children }: { state: { data: T | null; error: unknown; loading: boolean; reload: () => void }; children: (data: T) => ReactNode }) {
  if (state.error) {
    return (
      <div className="space-y-3">
        <ErrorNote error={state.error} />
        <Button onClick={state.reload}>Try again</Button>
      </div>
    );
  }
  if (!state.data) return <Loading />;
  return <>{children(state.data)}</>;
}
