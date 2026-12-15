import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router';
import { useAlerts } from '../lib/alerts';
import { request } from '../lib/api';
import type { WfMe } from '../lib/wf';
import { useAuth } from '../lib/auth';
import { Icon, Logo } from './icons';
import { Toasts } from './Toasts';
import { CountBadge } from './ui';

interface NavItem {
  to: string;
  label: string;
  icon: string;
  end?: boolean;
}

const MAIN: NavItem[] = [
  { to: '/', label: 'Overview', icon: 'overview', end: true },
  { to: '/live', label: 'Live', icon: 'live' },
  { to: '/playback', label: 'Playback', icon: 'playback' },
  { to: '/alerts', label: 'Alerts', icon: 'bell' },
];
const ADMIN: NavItem[] = [
  { to: '/devices', label: 'Devices', icon: 'devices' },
  { to: '/discovery', label: 'Discovery', icon: 'discovery' },
  { to: '/rules', label: 'Alert rules', icon: 'rules' },
  { to: '/logs', label: 'Edge logs', icon: 'logs' },
  { to: '/settings', label: 'Settings', icon: 'settings' },
];
const WORKFORCE: NavItem = { to: '/workforce', label: 'Workforce Intelligence', icon: 'workforce' };
/** Personal settings, for everyone. */
const ME: NavItem[] = [{ to: '/notifications', label: 'Notifications', icon: 'phone' }];

export function Shell() {
  const { user, logout } = useAuth();
  const admin = user?.role === 'admin';
  const [moreOpen, setMoreOpen] = useState(false);
  const location = useLocation();
  useEffect(() => setMoreOpen(false), [location.pathname]);
  useEffect(() => {
    if (!moreOpen) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setMoreOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [moreOpen]);

  // The workforce section appears only for people who have a part in it.
  const [workforce, setWorkforce] = useState(admin);
  useEffect(() => {
    request<WfMe>('GET', '/api/wf/me').then((me) => setWorkforce(me.platformAdmin || me.orgs.length > 0)).catch(() => undefined);
  }, [user?.id]);
  const main = workforce ? [...MAIN, WORKFORCE] : MAIN;

  const { unread } = useAlerts();
  const badgeFor = (i: NavItem) => (i.to === '/alerts' ? unread : 0);

  const sidebarLink = (i: NavItem) => (
    <li key={i.to}>
      <NavLink
        to={i.to}
        end={i.end ?? false}
        title={i.label}
        className={({ isActive }) =>
          `flex h-10 items-center justify-center gap-3 rounded-md px-3 text-sm font-medium lg:justify-start ${isActive ? 'bg-raised text-ink shadow-[inset_2px_0_0_var(--color-accent)]' : 'text-muted hover:bg-raised/60 hover:text-ink'}`
        }
      >
        <span className="relative">
          <Icon name={i.icon} />
          <CountBadge count={badgeFor(i)} className="absolute -right-2.5 -top-2 lg:hidden" />
        </span>
        <span className="hidden lg:inline">{i.label}</span>
        <span className="sr-only lg:hidden">{i.label}</span>
        <CountBadge count={badgeFor(i)} className="ml-auto hidden lg:inline-flex" />
      </NavLink>
    </li>
  );

  const moreActive = ['/', '/workforce', ...ME.map((a) => a.to), ...ADMIN.map((a) => a.to)].some((p) => (p === '/' ? location.pathname === '/' : location.pathname.startsWith(p)));
  const tabCls = (active: boolean) => `flex h-14 flex-1 flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${active ? 'text-accent' : 'text-muted'}`;

  return (
    <div className="flex h-full flex-col sm:flex-row">
      {/* Desktop and tablet: sidebar */}
      <nav aria-label="Main" className="hidden w-[72px] shrink-0 flex-col border-r border-line bg-panel px-3 py-4 sm:flex lg:w-[232px]">
        <div className="mb-7 flex items-center justify-center gap-3 px-1 lg:justify-start">
          <Logo className="size-8 shrink-0" />
          <span className="hidden text-lg font-semibold tracking-tight lg:inline">UNOview</span>
        </div>
        <ul className="flex flex-col gap-1">{main.map(sidebarLink)}</ul>
        {admin && (
          <>
            <div className="mx-2 my-3 border-t border-line" />
            <ul className="flex flex-col gap-1">{ADMIN.map(sidebarLink)}</ul>
          </>
        )}
        <div className="flex-1" />
        <ul className="mb-3 flex flex-col gap-1 border-t border-line pt-3">{ME.map(sidebarLink)}</ul>
        <div className="border-t border-line pt-3">
          <div className="hidden px-2 lg:block">
            <div className="truncate text-sm font-medium">{user?.displayName ?? user?.username}</div>
            <div className="text-xs capitalize text-faint">{user?.role}</div>
          </div>
          <button
            onClick={() => void logout()}
            title="Sign out"
            className="mt-2 flex h-10 w-full items-center justify-center gap-3 rounded-md px-3 text-sm text-muted hover:bg-raised hover:text-ink lg:justify-start"
          >
            <Icon name="logout" />
            <span className="hidden lg:inline">Sign out</span>
            <span className="sr-only lg:hidden">Sign out</span>
          </button>
        </div>
      </nav>

      <main className="min-h-0 min-w-0 flex-1 overflow-auto">
        <Outlet />
      </main>
      <Toasts />

      {/* Phone: bottom navigation */}
      <nav aria-label="Main" className="pb-safe shrink-0 border-t border-line bg-panel sm:hidden">
        <ul className="flex">
          {MAIN.filter((i) => i.to !== '/').map((i) => (
            <li key={i.to} className="flex flex-1">
              <NavLink to={i.to} className={({ isActive }) => `${tabCls(isActive)} relative`}>
                {({ isActive }) => (
                  <>
                    {isActive && <span className="absolute inset-x-5 top-0 h-0.5 rounded-b bg-accent" aria-hidden />}
                    <span className="relative">
                      <Icon name={i.icon} className="size-6" />
                      <CountBadge count={badgeFor(i)} className="absolute -right-3 -top-1.5" />
                    </span>
                    {i.label}
                  </>
                )}
              </NavLink>
            </li>
          ))}
          <li className="flex flex-1">
            <button type="button" aria-haspopup="dialog" aria-expanded={moreOpen} onClick={() => setMoreOpen((o) => !o)} className={`${tabCls(moreActive || moreOpen)} relative w-full`}>
              {(moreActive || moreOpen) && <span className="absolute inset-x-5 top-0 h-0.5 rounded-b bg-accent" aria-hidden />}
              <Icon name="more" className="size-6" />
              More
            </button>
          </li>
        </ul>
      </nav>

      {moreOpen && (
        <div className="fixed inset-0 z-40 sm:hidden" role="dialog" aria-modal="true" aria-label="More">
          <button className="absolute inset-0 bg-black/60" aria-label="Close menu" onClick={() => setMoreOpen(false)} />
          <div className="sheet-in pb-safe absolute inset-x-0 bottom-0 rounded-t-lg border-t border-line bg-panel px-3 pb-3 pt-2 shadow-pop">
            <div className="mx-auto mb-2 h-1 w-9 rounded-full bg-line-strong" aria-hidden />
            <div className="flex items-center gap-3 px-3 py-3">
              <Logo className="size-9" />
              <div className="min-w-0 flex-1">
                <div className="truncate font-semibold">{user?.displayName ?? user?.username}</div>
                <div className="text-xs capitalize text-faint">{user?.role}</div>
              </div>
            </div>
            <ul className="border-t border-line pt-2">
              {[MAIN[0]!, ...(workforce ? [WORKFORCE] : []), ...ME, ...(admin ? ADMIN : [])].map((i) => (
                <li key={i.to}>
                  <NavLink to={i.to} end={i.end ?? false} className={({ isActive }) => `flex h-12 items-center gap-3 rounded-md px-3 text-base ${isActive ? 'bg-raised text-ink' : 'text-ink'}`}>
                    <Icon name={i.icon} className="size-5 text-muted" />
                    {i.label}
                  </NavLink>
                </li>
              ))}
              <li>
                <button onClick={() => void logout()} className="flex h-12 w-full items-center gap-3 rounded-md px-3 text-base text-muted">
                  <Icon name="logout" className="size-5" />
                  Sign out
                </button>
              </li>
            </ul>
          </div>
        </div>
      )}
    </div>
  );
}
