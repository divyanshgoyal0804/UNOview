import { useEffect, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from 'react';
import { ApiError } from '../lib/api';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';

const VARIANTS: Record<Variant, string> = {
  primary: 'bg-accent text-accent-ink hover:bg-[#93c4f5] disabled:bg-raised disabled:text-faint',
  secondary: 'bg-raised text-ink border border-line hover:border-line-strong disabled:text-faint',
  ghost: 'text-muted hover:text-ink hover:bg-raised',
  danger: 'bg-transparent text-rec border border-rec/40 hover:bg-rec/10',
};

export function Button({ variant = 'secondary', className = '', busy, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; busy?: boolean }) {
  return (
    <button
      {...rest}
      disabled={rest.disabled || busy}
      className={`inline-flex h-8 items-center gap-2 rounded px-3 text-[13px] font-medium transition-colors disabled:cursor-not-allowed ${VARIANTS[variant]} ${className}`}
    >
      {busy && <span className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />}
      {children}
    </button>
  );
}

export function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string | undefined; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-[13px] text-muted">{label}</span>
      {children}
      {hint && !error && <span className="mt-1 block text-xs text-faint">{hint}</span>}
      {error && <span className="mt-1 block text-xs text-rec">{error}</span>}
    </label>
  );
}

const inputCls = 'h-9 w-full rounded border border-line bg-canvas px-3 text-ink placeholder:text-faint focus:border-accent focus:outline-none';

export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={`${inputCls} ${props.className ?? ''}`} />;
}

export function Select(props: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={`${inputCls} pr-8 ${props.className ?? ''}`} />;
}

export type Tone = 'live' | 'rec' | 'warn' | 'idle' | 'accent';
const TONES: Record<Tone, string> = { live: 'bg-live', rec: 'bg-rec', warn: 'bg-warn', idle: 'bg-faint', accent: 'bg-accent' };

export function Dot({ tone, pulse }: { tone: Tone; pulse?: boolean }) {
  return <span className={`inline-block size-2 shrink-0 rounded-full ${TONES[tone]} ${pulse ? 'animate-pulse' : ''}`} aria-hidden />;
}

export const DEVICE_STATUS: Record<string, { tone: Tone; label: string }> = {
  online: { tone: 'live', label: 'Online' },
  offline: { tone: 'rec', label: 'Offline' },
  auth_failed: { tone: 'warn', label: 'Sign-in rejected' },
  error: { tone: 'warn', label: 'Error' },
  unknown: { tone: 'idle', label: 'Not checked' },
};

export function StatusLabel({ status }: { status: string }) {
  const s = DEVICE_STATUS[status] ?? DEVICE_STATUS.unknown!;
  return (
    <span className="inline-flex items-center gap-2 text-[13px]">
      <Dot tone={s.tone} />
      {s.label}
    </span>
  );
}

export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-4 border-b border-line px-6 pb-4 pt-6">
      <div className="max-w-2xl">
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {description && <p className="mt-1 text-muted">{description}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </header>
  );
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="mx-auto max-w-md px-6 py-16 text-center">
      <h2 className="text-base font-medium">{title}</h2>
      {children && <div className="mt-2 text-muted">{children}</div>}
      {action && <div className="mt-5 flex justify-center">{action}</div>}
    </div>
  );
}

export function ErrorNote({ error, className = '' }: { error: unknown; className?: string }) {
  if (!error) return null;
  const e = error as ApiError | Error;
  const details = e instanceof ApiError ? e.details : undefined;
  return (
    <div role="alert" className={`rounded border border-rec/40 bg-rec/10 px-3 py-2 text-[13px] text-[#f3b0b2] ${className}`}>
      {e.message}
      {details?.length ? (
        <ul className="mt-1 list-disc pl-5">
          {details.map((d) => (
            <li key={d.path + d.message}>
              {d.path ? `${d.path}: ` : ''}
              {d.message}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function Panel({ title, children, actions, className = '' }: { title?: string; children: ReactNode; actions?: ReactNode; className?: string }) {
  return (
    <section className={`rounded-md border border-line bg-panel ${className}`}>
      {title && (
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <h2 className="text-[13px] font-semibold">{title}</h2>
          {actions}
        </div>
      )}
      <div className="p-4">{children}</div>
    </section>
  );
}

/** Small async data hook with reload. */
export function useData<T>(load: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    load()
      .then((d) => !cancelled && (setData(d), setError(null)))
      .catch((e) => !cancelled && setError(e))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  /** Re-fetch without showing a loading state (for background polling). Keeps old data on error. */
  const refresh = () => {
    load()
      .then((d) => setData(d))
      .catch(() => undefined);
  };
  return { data, error, loading, reload: () => setTick((t) => t + 1), refresh, setData };
}

export function Loading({ label = 'Loading' }: { label?: string }) {
  return (
    <div className="flex items-center gap-3 px-6 py-10 text-muted" role="status">
      <span className="size-4 animate-spin rounded-full border-2 border-line-strong border-t-accent" aria-hidden />
      {label}…
    </div>
  );
}

export function formatTime(iso: string | null | undefined, withDate = true): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleString(undefined, withDate ? { dateStyle: 'medium', timeStyle: 'medium' } : { timeStyle: 'medium' });
}

export function resolution(w?: number | null, h?: number | null): string {
  return w && h ? `${w}×${h}` : '';
}

export const KIND_LABEL: Record<string, string> = { camera: 'Camera', nvr: 'NVR', dvr: 'DVR', encoder: 'Encoder', unknown: 'Unknown' };

export const PROTOCOL_LABEL: Record<string, string> = {
  onvif: 'ONVIF',
  dahua: 'CP Plus / Dahua API',
  hikvision: 'Hikvision ISAPI',
};

/** Re-run a callback on an interval while the page is visible. */
export function usePoll(fn: () => void, ms: number) {
  useEffect(() => {
    const t = window.setInterval(() => document.visibilityState === 'visible' && fn(), ms);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ms]);
}
