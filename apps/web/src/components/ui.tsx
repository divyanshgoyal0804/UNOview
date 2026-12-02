import { useEffect, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from 'react';
import { ApiError } from '../lib/api';
import { Icon } from './icons';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';

const VARIANTS: Record<Variant, string> = {
  primary: 'bg-accent text-accent-ink font-semibold hover:bg-accent-strong active:bg-accent disabled:bg-raised disabled:text-faint',
  secondary: 'bg-raised text-ink border border-line hover:bg-hover hover:border-line-strong disabled:text-faint disabled:hover:bg-raised',
  ghost: 'text-muted hover:text-ink hover:bg-raised disabled:text-faint disabled:hover:bg-transparent',
  danger: 'bg-transparent text-rec border border-rec/40 hover:bg-rec/10',
};

/** 44px tall on touch screens, 36px with a mouse. */
export const BUTTON_BASE =
  'inline-flex h-11 select-none items-center justify-center gap-2 rounded-md px-4 text-sm font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed sm:h-9 sm:px-3';

export function Button({ variant = 'secondary', className = '', busy, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; busy?: boolean }) {
  return (
    <button type="button" {...rest} disabled={rest.disabled || busy} className={`${BUTTON_BASE} ${VARIANTS[variant]} ${className}`}>
      {busy && <span className="size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />}
      {children}
    </button>
  );
}

/** Link styled as a text button (navigation, not an action). */
export const linkCls = 'inline-flex min-h-11 items-center rounded-sm text-sm font-medium text-accent hover:text-accent-strong hover:underline sm:min-h-0';

export function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string | undefined; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-sm font-medium text-muted">{label}</span>
      {children}
      {hint && !error && <span className="mt-1.5 block text-xs text-faint">{hint}</span>}
      {error && <span className="mt-1.5 block text-xs text-rec">{error}</span>}
    </label>
  );
}

/** 16px text on touch screens so iOS does not zoom the page when a field is focused. */
export const inputCls =
  'h-11 w-full rounded-md border border-line bg-canvas px-3 text-base text-ink placeholder:text-faint hover:border-line-strong focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/30 sm:h-9 sm:text-sm';

export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={`${inputCls} ${props.className ?? ''}`} />;
}

export function Select(props: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={`${inputCls} ${props.className ?? ''}`} />;
}

/** Compact select used inside toolbars. */
export const toolbarSelectCls = 'h-11 rounded-md border border-line bg-canvas pl-3 text-sm text-ink hover:border-line-strong focus:border-accent focus:outline-none disabled:text-faint sm:h-8';

/** Joined button group with one active option (layout, stream, timeline zoom...). */
export function Segmented<T extends string | number>({ label, value, options, onChange, className = '' }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; className?: string }) {
  return (
    <div role="radiogroup" aria-label={label} className={`inline-flex rounded-md border border-line bg-canvas p-0.5 ${className}`}>
      {options.map((o) => (
        <button
          type="button"
          key={String(o.value)}
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={`h-11 min-w-max flex-1 rounded-[5px] px-3 text-sm whitespace-nowrap tabular transition-colors sm:h-7 sm:text-xs ${value === o.value ? 'bg-hover font-medium text-ink shadow-[inset_0_0_0_1px_var(--color-line-strong)]' : 'text-muted hover:text-ink'}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export type Tone = 'live' | 'rec' | 'off' | 'warn' | 'alert' | 'idle' | 'accent';
const TONE_TEXT: Record<Tone, string> = { live: 'text-live', rec: 'text-rec', off: 'text-off', warn: 'text-warn', alert: 'text-alert', idle: 'text-faint', accent: 'text-accent' };

/** Status glyph. Each tone has its own shape so state never depends on colour alone. */
export function Dot({ tone, pulse, className = '' }: { tone: Tone; pulse?: boolean; className?: string }) {
  const common = { viewBox: '0 0 12 12', className: `size-3 shrink-0 ${TONE_TEXT[tone]} ${pulse ? 'animate-pulse' : ''} ${className}`, 'aria-hidden': true } as const;
  switch (tone) {
    case 'live':
      return (
        <svg {...common}>
          <circle cx="6" cy="6" r="2.6" fill="currentColor" />
          <circle cx="6" cy="6" r="5" fill="none" stroke="currentColor" strokeOpacity=".45" />
        </svg>
      );
    case 'rec':
      return (
        <svg {...common}>
          <circle cx="6" cy="6" r="4.5" fill="currentColor" />
        </svg>
      );
    case 'off':
      return (
        <svg {...common}>
          <circle cx="6" cy="6" r="4.6" fill="none" stroke="currentColor" strokeWidth="1.6" />
          <path d="M2.8 9.2l6.4-6.4" stroke="currentColor" strokeWidth="1.6" />
        </svg>
      );
    case 'warn':
      return (
        <svg {...common}>
          <path d="M6 1.6l5 8.8H1z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        </svg>
      );
    case 'alert':
      return (
        <svg {...common}>
          <path d="M6 1l5.4 9.6H.6z" fill="currentColor" stroke="currentColor" strokeWidth="1" strokeLinejoin="round" />
          <path d="M6 4.6v2.6M6 8.6v.1" stroke="#0d0f12" strokeWidth="1.3" strokeLinecap="round" />
        </svg>
      );
    case 'accent':
      return (
        <svg {...common}>
          <circle cx="6" cy="6" r="4.4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeDasharray="14 14" />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <circle cx="6" cy="6" r="4" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      );
  }
}

export const DEVICE_STATUS: Record<string, { tone: Tone; label: string }> = {
  online: { tone: 'live', label: 'Online' },
  offline: { tone: 'off', label: 'Offline' },
  auth_failed: { tone: 'warn', label: 'Sign-in rejected' },
  error: { tone: 'warn', label: 'Error' },
  unknown: { tone: 'idle', label: 'Not checked' },
};

export function StatusLabel({ status }: { status: string }) {
  const s = DEVICE_STATUS[status] ?? DEVICE_STATUS.unknown!;
  return (
    <span className="inline-flex items-center gap-2 text-sm">
      <Dot tone={s.tone} />
      {s.label}
    </span>
  );
}

export type SeverityName = 'info' | 'warning' | 'critical';
export const SEVERITY: Record<SeverityName, { tone: Tone; label: string }> = {
  critical: { tone: 'alert', label: 'Critical' },
  warning: { tone: 'warn', label: 'Warning' },
  info: { tone: 'idle', label: 'Info' },
};

/** Severity glyph and word; never colour alone. */
export function SeverityLabel({ severity, className = '' }: { severity: SeverityName; className?: string }) {
  const s = SEVERITY[severity];
  return (
    <span className={`inline-flex items-center gap-1.5 text-sm ${className}`}>
      <Dot tone={s.tone} />
      {s.label}
    </span>
  );
}

/** On/off switch. The 44px hit area is the button; the visible track is smaller. */
export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="group inline-flex h-11 w-12 shrink-0 items-center justify-center rounded-md disabled:cursor-not-allowed sm:h-8"
    >
      <span className={`relative h-6 w-10 rounded-[8px] border transition-colors ${checked ? 'border-accent bg-accent' : 'border-line-strong bg-raised group-hover:bg-hover'} ${disabled ? 'opacity-50' : ''}`}>
        <span className={`absolute top-0.5 size-4.5 rounded-[5px] transition-all ${checked ? 'left-[calc(100%-1.375rem)] bg-accent-ink' : 'left-0.5 bg-muted'}`} />
      </span>
    </button>
  );
}

/** Toggle chip for multi-select lists (event kinds, weekdays). The check mark means "selected" without relying on colour. */
export function Chip({ selected, onClick, children, disabled }: { selected: boolean; onClick: () => void; children: ReactNode; disabled?: boolean }) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex h-11 items-center gap-1.5 rounded-md border px-3 text-sm whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:text-faint sm:h-8 ${selected ? 'border-accent/60 bg-accent/15 text-ink' : 'border-line bg-canvas text-muted hover:border-line-strong hover:text-ink'}`}
    >
      {selected && <Icon name="check" className="size-4 text-accent" />}
      {children}
    </button>
  );
}

/** Small count badge for navigation. */
export function CountBadge({ count, urgent, className = '' }: { count: number; urgent?: boolean; className?: string }) {
  if (count <= 0) return null;
  return (
    <span className={`inline-flex min-w-5 items-center justify-center rounded-[6px] px-1 text-[11px] font-semibold leading-5 tabular ${urgent ? 'bg-alert text-white' : 'bg-ink text-canvas'} ${className}`}>
      <span aria-hidden>{count > 99 ? '99+' : count}</span>
      <span className="sr-only">{count} new alerts</span>
    </span>
  );
}

export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-4 gap-y-3 px-4 pb-4 pt-5 sm:px-6 sm:pt-7">
      <div className="min-w-0 max-w-2xl">
        <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
        {description && <p className="mt-1 text-muted">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-x-4 gap-y-2">{actions}</div>}
    </header>
  );
}

export function Empty({ title, children, action, icon = 'image' }: { title: string; children?: ReactNode; action?: ReactNode; icon?: string }) {
  return (
    <div className="mx-auto flex max-w-md flex-col items-center px-6 py-16 text-center">
      <span className="mb-5 flex size-14 items-center justify-center rounded-lg border border-line bg-panel text-faint">
        <Icon name={icon} className="size-6" />
      </span>
      <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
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
    <div role="alert" className={`flex gap-2.5 rounded-md border border-rec/40 bg-rec/10 px-3 py-2.5 text-sm text-[#ffc4c6] ${className}`}>
      <Dot tone="alert" className="mt-1 !text-rec" />
      <div className="min-w-0">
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
    </div>
  );
}

/** Warning callout (amber, with an icon). */
export function Notice({ children, className = '' }: { children: ReactNode; className?: string }) {
  return (
    <div className={`flex gap-2.5 rounded-md border border-warn/40 bg-warn/10 px-3 py-2.5 text-sm text-[#ffdf9f] ${className}`}>
      <Dot tone="warn" className="mt-1" />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

export function Panel({ title, children, actions, className = '', flush = false }: { title?: string; children: ReactNode; actions?: ReactNode; className?: string; flush?: boolean }) {
  return (
    <section className={`rounded-lg border border-line bg-panel ${className}`}>
      {title && (
        <div className="flex min-h-12 items-center justify-between gap-3 border-b border-line px-4 py-2">
          <h2 className="text-sm font-semibold">{title}</h2>
          {actions}
        </div>
      )}
      <div className={flush ? '' : 'p-4'}>{children}</div>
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
    <div className="flex items-center gap-3 px-4 py-10 text-muted sm:px-6" role="status">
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

/** "5 min ago", "Today, 14:02" or "3 Dec, 09:15". Full time goes in a title attribute. */
export function formatWhen(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '—';
  const d = new Date(iso);
  const diff = now - d.getTime();
  if (diff < 45_000) return 'Just now';
  if (diff < 3600_000) return `${Math.max(1, Math.round(diff / 60_000))} min ago`;
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === new Date(now).toDateString()) return `Today, ${time}`;
  if (d.toDateString() === new Date(now - 86_400_000).toDateString()) return `Yesterday, ${time}`;
  return `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}, ${time}`;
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
