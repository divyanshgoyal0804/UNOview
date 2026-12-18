import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router';
import { useAlerts } from '../lib/alerts';
import { useAuth } from '../lib/auth';
import { usePopover } from '../lib/usePopover';
import { useWfAccess } from '../lib/wfAccess';
import { CommandPalette } from './CommandPalette';
import { Icon, Logo } from './icons';
import { buildNav, titleFor, type NavItem } from './nav';
import { Toasts } from './Toasts';
import { Avatar, CountBadge, Kbd } from './ui';

/** Arrow keys, Home and End move between menu items. */
function menuKeys(e: ReactKeyboardEvent<HTMLElement>) {
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  const i = items.indexOf(document.activeElement as HTMLElement);
  const to = e.key === 'ArrowDown' ? (i + 1) % items.length : e.key === 'ArrowUp' ? (i - 1 + items.length) % items.length : e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : -1;
  if (to < 0) return;
  e.preventDefault();
  items[to]?.focus();
}

export function Shell() {
  const { user, logout } = useAuth();
  const admin = user?.role === 'admin';
  const { workforce } = useWfAccess();
  const location = useLocation();
  const { unread } = useAlerts();
  const nav = useMemo(() => buildNav({ admin, workforce }), [admin, workforce]);

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [userOpen, setUserOpen] = useState(false);
  const moreBtn = useRef<HTMLButtonElement>(null);
  const morePanel = useRef<HTMLDivElement>(null);
  const userBtn = useRef<HTMLButtonElement>(null);
  const userPanel = useRef<HTMLDivElement>(null);
  usePopover(moreOpen, () => setMoreOpen(false), moreBtn, morePanel);
  usePopover(userOpen, () => setUserOpen(false), userBtn, userPanel);
  useEffect(() => {
    setMoreOpen(false);
    setUserOpen(false);
  }, [location.pathname]);

  // ⌘K / Ctrl+K from anywhere.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const crumb = titleFor(location.pathname);
  const name = user?.displayName ?? user?.username ?? '';
  const moreActive = nav.more.some((i) => (i.to === '/' ? location.pathname === '/' : location.pathname.startsWith(i.to)));
  const badgeFor = (i: NavItem) => (i.to === '/alerts' ? unread : 0);

  const dockItem = (active: boolean) =>
    `group relative flex h-14 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-2xl px-1 text-[11px] font-medium transition-[background-color,color,box-shadow] duration-200 sm:h-11 sm:flex-none sm:flex-row sm:gap-2 sm:px-3.5 sm:text-sm ${
      active ? 'bg-accent/15 text-accent-strong shadow-[inset_0_0_0_1px_rgb(79_208_255/0.35),0_0_22px_-6px_var(--color-glow)]' : 'text-muted hover:bg-white/[0.07] hover:text-ink'
    }`;

  return (
    <div className="flex h-full flex-col">
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-3 focus:z-[60] focus:rounded-md focus:bg-accent focus:px-3 focus:py-2 focus:text-accent-ink">Skip to content</a>

      {/* Top bar */}
      <header className="glass relative z-30 flex h-14 shrink-0 items-center gap-2 rounded-none px-3 sm:gap-4 sm:px-5">
        <Link to="/" aria-label="UNOview home" className="flex shrink-0 items-center gap-2.5 rounded-lg">
          <Logo className="size-8" />
          <span className="hidden text-[15px] font-semibold tracking-[-0.03em] md:inline">UNOview</span>
        </Link>
        <div className="mx-1 hidden h-5 w-px bg-line-strong md:block" aria-hidden />
        <nav aria-label="Breadcrumb" className="min-w-0 text-sm">
          <ol className="flex min-w-0 items-center gap-1.5">
            {crumb.parent && (
              <li className="hidden shrink-0 text-muted sm:block">
                {crumb.parent}
                <span className="ml-1.5 text-faint" aria-hidden>/</span>
              </li>
            )}
            <li className="truncate font-semibold tracking-[-0.02em]" aria-current="page">{crumb.title}</li>
          </ol>
        </nav>
        <div className="flex-1" />

        <button
          type="button"
          onClick={() => setPaletteOpen(true)}
          aria-haspopup="dialog"
          aria-label="Search people, cameras and pages"
          className="flex h-10 items-center gap-2.5 rounded-full bg-white/[0.06] px-3.5 text-sm text-muted shadow-[inset_0_0_0_1px_rgb(255_255_255/0.1)] transition-[background-color,box-shadow] hover:bg-white/[0.1] hover:text-ink sm:w-72 lg:w-96"
        >
          <Icon name="search" className="size-4 shrink-0" />
          <span className="hidden min-w-0 flex-1 truncate text-left sm:block">Search people, cameras, pages…</span>
          <Kbd className="hidden sm:inline-flex">⌘K</Kbd>
        </button>

        <Link to="/alerts" aria-label={unread ? `Alerts, ${unread} new` : 'Alerts'} title="Alerts" className="relative inline-flex size-10 shrink-0 items-center justify-center rounded-full text-muted transition-colors hover:bg-white/[0.08] hover:text-ink">
          <Icon name="bell" />
          <CountBadge count={unread} urgent className="absolute -right-0.5 -top-0.5 !min-w-[18px] !text-[10px] !leading-[18px]" />
        </Link>

        <div className="relative">
          <button ref={userBtn} type="button" aria-haspopup="menu" aria-expanded={userOpen} aria-label={`Account menu, ${name}`} onClick={() => setUserOpen((o) => !o)} className="inline-flex size-10 items-center justify-center rounded-full transition-shadow hover:shadow-[0_0_0_2px_var(--color-line-strong)]">
            <Avatar name={name || '?'} size="md" />
          </button>
          {userOpen && (
            <div ref={userPanel} role="menu" aria-label="Account" onKeyDown={menuKeys} className="glass-strong pop-in absolute right-0 top-full z-50 mt-2 w-64 origin-top-right rounded-2xl p-2" style={{ transformOrigin: 'top right' }}>
              <div className="flex items-center gap-3 px-3 py-2.5">
                <Avatar name={name || '?'} size="lg" />
                <div className="min-w-0">
                  <div className="truncate font-semibold">{name}</div>
                  <div className="text-xs capitalize text-faint">{user?.role}</div>
                </div>
              </div>
              <div className="my-1 border-t border-line" />
              <Link role="menuitem" to="/notifications" className="flex h-11 items-center gap-3 rounded-lg px-3 text-sm text-muted hover:bg-white/[0.08] hover:text-ink">
                <Icon name="phone" className="size-5" />
                Notifications
              </Link>
              <button role="menuitem" type="button" onClick={() => void logout()} className="flex h-11 w-full items-center gap-3 rounded-lg px-3 text-sm text-muted hover:bg-white/[0.08] hover:text-ink">
                <Icon name="logout" className="size-5" />
                Sign out
              </button>
            </div>
          )}
        </div>
      </header>

      <main id="main" tabIndex={-1} className="min-h-0 min-w-0 flex-1 overflow-auto pb-[var(--dock-space)] focus:outline-none">
        <Outlet />
      </main>
      <Toasts />

      {/* Floating dock (desktop and tablet) / bottom tab bar (phone) */}
      <nav aria-label="Main" className="pb-safe glass-strong fixed inset-x-0 bottom-0 z-40 rounded-t-2xl px-2 pt-1.5 pb-1 sm:inset-x-auto sm:bottom-4 sm:left-1/2 sm:-translate-x-1/2 sm:rounded-[28px] sm:p-2 sm:pb-2 sm:shadow-[var(--shadow-dock)]">
        <ul className="flex items-center gap-0.5 sm:gap-1">
          {nav.dock.map((i) => (
            <li key={i.to} className="flex min-w-0 flex-1 sm:flex-none">
              <NavLink to={i.to} end={i.end ?? false} title={i.label} className={({ isActive }) => `${dockItem(isActive)} w-full`}>
                <span className="relative">
                  <Icon name={i.icon} className="size-6 sm:size-5" />
                  <CountBadge count={badgeFor(i)} urgent className="absolute -right-2.5 -top-1.5 !min-w-[18px] !text-[10px] !leading-[18px]" />
                </span>
                <span className="truncate">{i.label}</span>
              </NavLink>
            </li>
          ))}
          <li className="relative flex min-w-0 flex-1 sm:flex-none">
            <button ref={moreBtn} type="button" aria-haspopup="menu" aria-expanded={moreOpen} onClick={() => setMoreOpen((o) => !o)} className={`${dockItem(moreActive || moreOpen)} w-full`}>
              <Icon name="more" className="size-6 sm:size-5" />
              <span>More</span>
            </button>
            {moreOpen && (
              <div ref={morePanel} role="menu" aria-label="More" onKeyDown={menuKeys} className="glass-strong pop-in absolute bottom-full right-0 z-50 mb-3 w-60 rounded-2xl p-2">
                {nav.more.map((i) => (
                  <NavLink
                    key={i.to}
                    role="menuitem"
                    to={i.to}
                    end={i.end ?? false}
                    ref={(el) => {
                      if (el && i === nav.more[0]) queueMicrotask(() => el.focus({ preventScroll: true }));
                    }}
                    className={({ isActive }) => `flex h-11 items-center gap-3 rounded-lg px-3 text-sm ${isActive ? 'bg-accent/15 text-accent-strong' : 'text-ink hover:bg-white/[0.08]'}`}
                  >
                    <Icon name={i.icon} className="size-5 text-muted" />
                    {i.label}
                  </NavLink>
                ))}
              </div>
            )}
          </li>
        </ul>
      </nav>

      {paletteOpen && <CommandPalette items={nav.all} onClose={() => setPaletteOpen(false)} />}
    </div>
  );
}
