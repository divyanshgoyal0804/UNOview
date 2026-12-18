import { useEffect, useState, type ButtonHTMLAttributes, type HTMLAttributes, type InputHTMLAttributes, type ReactNode, type Ref, type SelectHTMLAttributes } from 'react';
import { NavLink } from 'react-router';
import { ApiError } from '../lib/api';
import { Icon } from './icons';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';

const VARIANTS: Record<Variant, string> = {
  primary:
    'bg-accent text-accent-ink font-semibold shadow-[inset_0_1px_0_rgb(255_255_255/0.4)] hover:bg-accent-strong hover:shadow-[0_0_26px_-4px_var(--color-glow),inset_0_1px_0_rgb(255_255_255/0.45)] disabled:bg-raised disabled:text-faint disabled:shadow-none disabled:hover:bg-raised',
  secondary:
    'bg-white/[0.06] text-ink shadow-[inset_0_0_0_1px_rgb(255_255_255/0.1),inset_0_1px_0_rgb(255_255_255/0.06)] hover:bg-white/[0.11] hover:shadow-[inset_0_0_0_1px_rgb(255_255_255/0.2)] disabled:text-faint disabled:hover:bg-white/[0.06]',
  ghost: 'text-muted hover:text-ink hover:bg-white/[0.07] disabled:text-faint disabled:hover:bg-transparent',
  danger: 'bg-rec/[0.06] text-rec shadow-[inset_0_0_0_1px_rgb(255_90_95/0.4)] hover:bg-rec/15 disabled:opacity-50',
};

/** 44px tall on touch screens, 36px with a mouse. */
export const BUTTON_BASE =
  'inline-flex h-11 select-none items-center justify-center gap-2 rounded-md px-4 text-sm font-medium whitespace-nowrap transition-[background-color,box-shadow,color,transform] duration-150 active:scale-[0.97] disabled:cursor-not-allowed disabled:active:scale-100 sm:h-9 sm:px-3.5';

export function Button({ variant = 'secondary', className = '', busy, children, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; busy?: boolean; ref?: Ref<HTMLButtonElement> }) {
  return (
    <button type="button" {...rest} disabled={rest.disabled || busy} className={`${BUTTON_BASE} ${VARIANTS[variant]} ${className}`}>
      {busy && <span className="size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />}
      {children}
    </button>
  );
}

/** Link styled as a text button (navigation, not an action). */
export const linkCls = 'inline-flex min-h-11 items-center rounded-sm text-sm font-medium text-accent hover:text-accent-strong hover:underline underline-offset-4 sm:min-h-0';

export function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string | undefined; children: ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-[13px] font-medium text-muted">{label}</span>
      {children}
      {hint && !error && <span className="mt-1.5 block text-xs text-faint">{hint}</span>}
      {error && <span className="mt-1.5 block text-xs text-rec">{error}</span>}
    </label>
  );
}

/** 16px text on touch screens so iOS does not zoom the page when a field is focused. */
export const inputCls =
  'h-11 w-full rounded-md border border-line bg-black/30 px-3 text-base text-ink shadow-[inset_0_1px_2px_rgb(0_0_0/0.35)] transition-[border-color,box-shadow] placeholder:text-faint hover:border-line-strong focus:border-accent focus:outline-none focus:ring-4 focus:ring-accent/15 sm:h-9 sm:text-sm';

export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={`${inputCls} ${props.className ?? ''}`} />;
}

export function Select(props: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={`${inputCls} ${props.className ?? ''}`} />;
}

/** Compact select used inside toolbars. */
export const toolbarSelectCls = 'h-11 rounded-md border border-line bg-black/30 pl-3 text-sm text-ink transition-[border-color,box-shadow] hover:border-line-strong focus:border-accent focus:outline-none focus:ring-4 focus:ring-accent/15 disabled:text-faint sm:h-8';

/** Joined button group with one active option (layout, stream, timeline zoom...). */
export function Segmented<T extends string | number>({ label, value, options, onChange, className = '' }: { label: string; value: T; options: { value: T; label: string }[]; onChange: (v: T) => void; className?: string }) {
  return (
    <div role="radiogroup" aria-label={label} className={`inline-flex rounded-lg border border-line bg-black/30 p-0.5 ${className}`}>
      {options.map((o) => (
        <button
          type="button"
          key={String(o.value)}
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={`h-11 min-w-max flex-1 rounded-[10px] px-3 text-sm whitespace-nowrap tabular transition-[background-color,color,box-shadow] sm:h-7 sm:text-xs ${value === o.value ? 'bg-white/[0.12] font-medium text-ink shadow-[inset_0_0_0_1px_rgb(255_255_255/0.14),0_0_16px_-4px_var(--color-glow)]' : 'text-muted hover:text-ink'}`}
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
          <path d="M6 4.6v2.6M6 8.6v.1" stroke="#07080c" strokeWidth="1.3" strokeLinecap="round" />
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
      <span className={`relative h-6 w-10 rounded-full border transition-[background-color,box-shadow] ${checked ? 'border-accent bg-accent shadow-[0_0_16px_-2px_var(--color-glow)]' : 'border-line-strong bg-raised group-hover:bg-hover'} ${disabled ? 'opacity-50' : ''}`}>
        <span className={`absolute top-0.5 size-4.5 rounded-full transition-all duration-200 ease-[var(--ease-spring)] ${checked ? 'left-[calc(100%-1.375rem)] bg-accent-ink' : 'left-0.5 bg-muted'}`} />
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
      className={`inline-flex h-11 items-center gap-1.5 rounded-full border px-3.5 text-sm whitespace-nowrap transition-[background-color,border-color,color,box-shadow] disabled:cursor-not-allowed disabled:text-faint sm:h-8 ${selected ? 'border-accent/60 bg-accent/15 text-ink shadow-[0_0_16px_-6px_var(--color-glow)]' : 'border-line bg-white/[0.03] text-muted hover:border-line-strong hover:text-ink'}`}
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
    <span className={`inline-flex min-w-5 items-center justify-center rounded-full px-1.5 text-[11px] font-semibold leading-5 tabular ${urgent ? 'bg-alert text-white shadow-[0_0_12px_-2px_var(--color-alert)]' : 'bg-ink text-canvas'} ${className}`}>
      <span aria-hidden>{count > 99 ? '99+' : count}</span>
      <span className="sr-only">{count} new alerts</span>
    </span>
  );
}

export function PageHeader({ title, description, actions }: { title: string; description?: string; actions?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-4 gap-y-3 px-4 pb-5 pt-6 sm:px-8 sm:pt-9">
      <div className="min-w-0 max-w-2xl">
        <h1 className="text-[1.75rem] leading-[1.1] font-semibold tracking-[-0.035em] sm:text-[2rem]">{title}</h1>
        {description && <p className="mt-1.5 text-[15px] text-muted">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-x-3 gap-y-2">{actions}</div>}
    </header>
  );
}

export function Empty({ title, children, action, icon = 'image' }: { title: string; children?: ReactNode; action?: ReactNode; icon?: string }) {
  return (
    <div className="fade-in mx-auto flex max-w-md flex-col items-center px-6 py-16 text-center">
      <span className="glass mb-5 flex size-16 items-center justify-center rounded-2xl text-accent shadow-[0_0_40px_-8px_var(--color-glow)]">
        <Icon name={icon} className="size-7" />
      </span>
      <h2 className="text-xl font-semibold tracking-tight">{title}</h2>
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
    <div role="alert" className={`flex gap-2.5 rounded-lg border border-rec/40 bg-rec/10 px-3.5 py-3 text-sm text-[#ffc4c6] ${className}`}>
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
    <div className={`flex gap-2.5 rounded-lg border border-warn/40 bg-warn/10 px-3.5 py-3 text-sm text-[#ffdf9f] ${className}`}>
      <Dot tone="warn" className="mt-1" />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

export function Panel({ title, children, actions, className = '', flush = false }: { title?: string; children: ReactNode; actions?: ReactNode; className?: string; flush?: boolean }) {
  return (
    <section className={`surface rounded-xl ${className}`}>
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

/** Floating glass card. Use for content that sits over video or over a busy canvas; use Panel for ordinary page content. */
export function GlassCard({ children, className = '', interactive, strong, ...rest }: HTMLAttributes<HTMLDivElement> & { interactive?: boolean; strong?: boolean }) {
  return (
    <div {...rest} className={`${strong ? 'glass-strong' : 'glass'} rounded-xl ${interactive ? 'lift cursor-pointer' : ''} ${className}`}>
      {children}
    </div>
  );
}

/** Glass bar for filters and bulk actions that sits above a list or table. Put Segmented, Chip, Input, Select and Buttons in it. */
export function Toolbar({ children, className = '', sticky }: { children: ReactNode; className?: string; sticky?: boolean }) {
  return <div role="toolbar" className={`glass flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl px-2.5 py-2 ${sticky ? 'sticky top-2 z-20' : ''} ${className}`}>{children}</div>;
}

/** Pushes the toolbar items after it to the right edge. */
export const ToolbarSpacer = () => <div className="flex-1" aria-hidden />;

/** Keyboard key cap, e.g. <Kbd>⌘K</Kbd>. */
export function Kbd({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <kbd className={`inline-flex h-5 min-w-5 items-center justify-center rounded-[6px] border border-white/10 bg-white/[0.07] px-1.5 font-sans text-[11px] font-medium text-muted ${className}`}>{children}</kbd>;
}

/** Small tinted label ("Late", "Visitor", "On wall"). Tone adds colour; always keep the text. */
export function Tag({ children, tone = 'idle', className = '' }: { children: ReactNode; tone?: Tone; className?: string }) {
  const tones: Record<Tone, string> = {
    live: 'bg-live/12 text-live',
    rec: 'bg-rec/12 text-rec',
    off: 'bg-off/12 text-off',
    warn: 'bg-warn/12 text-warn',
    alert: 'bg-alert/12 text-alert',
    accent: 'bg-accent/12 text-accent',
    idle: 'bg-white/[0.07] text-muted',
  };
  return <span className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ${tones[tone]} ${className}`}>{children}</span>;
}

const AVATAR_SIZE = { sm: 'size-7 text-[11px]', md: 'size-9 text-xs', lg: 'size-12 text-sm', xl: 'size-16 text-lg' } as const;
const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('') || '?';
const hueOf = (name: string) => [...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);

/** Round person avatar: the picture when there is one, otherwise initials on a colour derived from the name. */
export function Avatar({ name, src, size = 'md', className = '' }: { name: string; src?: string | null; size?: keyof typeof AVATAR_SIZE; className?: string }) {
  const [failed, setFailed] = useState(false);
  const base = `inline-flex shrink-0 select-none items-center justify-center overflow-hidden rounded-full font-semibold ${AVATAR_SIZE[size]} ${className}`;
  if (src && !failed) return <img src={src} alt="" loading="lazy" onError={() => setFailed(true)} className={`${base} object-cover`} />;
  const h = hueOf(name);
  return (
    <span aria-hidden className={`${base} text-white`} style={{ background: `linear-gradient(135deg, hsl(${h} 55% 38%), hsl(${(h + 40) % 360} 60% 28%))`, boxShadow: 'inset 0 0 0 1px rgb(255 255 255 / 0.15)' }}>
      {initials(name)}
    </span>
  );
}

const FACE_SIZE = { sm: 'size-9', md: 'size-12', lg: 'size-20', xl: 'size-32' } as const;
/** Square face crop (rounded-lg) with a camera-icon fallback if the picture is missing. */
export function FaceThumb({ src, alt = '', size = 'md', className = '' }: { src: string | null | undefined; alt?: string; size?: keyof typeof FACE_SIZE; className?: string }) {
  const [failed, setFailed] = useState(false);
  const base = `${FACE_SIZE[size]} shrink-0 rounded-lg bg-black shadow-[inset_0_0_0_1px_rgb(255_255_255/0.1)] ${className}`;
  if (!src || failed) {
    return (
      <span className={`${base} inline-flex items-center justify-center text-faint`}>
        <Icon name="user" className="size-1/2" />
      </span>
    );
  }
  return <img src={src} alt={alt} loading="lazy" onError={() => setFailed(true)} className={`${base} object-cover`} />;
}

/** A titled block on a settings or detail page. layout="split" puts the title left and the content right on wide screens. */
export function Section({ title, description, actions, children, layout = 'stack', className = '' }: { title: string; description?: string; actions?: ReactNode; children: ReactNode; layout?: 'stack' | 'split'; className?: string }) {
  const head = (
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 max-w-prose">
        <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
        {description && <p className="mt-1 text-sm text-muted">{description}</p>}
      </div>
      {actions}
    </header>
  );
  if (layout === 'split') {
    return (
      <section className={`grid gap-4 lg:grid-cols-[17rem_minmax(0,1fr)] lg:gap-10 ${className}`}>
        <header className="min-w-0">
          <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
          {description && <p className="mt-1 text-sm text-muted">{description}</p>}
          {actions && <div className="mt-3">{actions}</div>}
        </header>
        <div className="min-w-0">{children}</div>
      </section>
    );
  }
  return (
    <section className={`space-y-4 ${className}`}>
      {head}
      {children}
    </section>
  );
}

/** Pill sub-navigation between sibling routes (workforce sections, settings tabs). Scrolls sideways on phones. */
export function SubNav({ label, items, className = '' }: { label: string; items: { to: string; label: string; end?: boolean; count?: number }[]; className?: string }) {
  return (
    <nav aria-label={label} className={`scroll-thin overflow-x-auto ${className}`}>
      <ul className="inline-flex gap-1 rounded-xl border border-line bg-black/25 p-1">
        {items.map((i) => (
          <li key={i.to}>
            <NavLink
              to={i.to}
              end={i.end ?? false}
              className={({ isActive }) =>
                `inline-flex h-10 items-center gap-2 rounded-[10px] px-3.5 text-sm font-medium whitespace-nowrap transition-[background-color,color,box-shadow] sm:h-8 ${isActive ? 'bg-white/[0.12] text-ink shadow-[inset_0_0_0_1px_rgb(255_255_255/0.14)]' : 'text-muted hover:text-ink'}`
              }
            >
              {i.label}
              {i.count ? <CountBadge count={i.count} /> : null}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** Shimmering placeholder block. Size it with classes: <Skeleton className="h-4 w-40" />. */
export function Skeleton({ className = '' }: { className?: string }) {
  return <div aria-hidden className={`skeleton ${className}`} />;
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
      <span className="size-4 animate-spin rounded-full border-2 border-line-strong border-t-accent shadow-[0_0_14px_-2px_var(--color-glow)]" aria-hidden />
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
