import type { ReactNode } from 'react';
import { NavLink, Outlet } from 'react-router';
import { useAuth } from '../lib/auth';

/** Inline 18px stroke icons (no icon dependency, works offline). */
const icons: Record<string, ReactNode> = {
  overview: <path d="M3 13h7V3H3zM14 21h7V11h-7zM14 3v5h7V3zM3 21h7v-5H3z" />,
  live: (
    <>
      <rect x="3" y="3" width="8" height="8" />
      <rect x="13" y="3" width="8" height="8" />
      <rect x="3" y="13" width="8" height="8" />
      <rect x="13" y="13" width="8" height="8" />
    </>
  ),
  playback: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  devices: (
    <>
      <rect x="3" y="6" width="13" height="9" rx="1" />
      <path d="M16 9l5-2v10l-5-2M7 19h5" />
    </>
  ),
  discovery: (
    <>
      <circle cx="11" cy="11" r="6" />
      <path d="M20 20l-4.5-4.5" />
    </>
  ),
  settings: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1" />
    </>
  ),
};

export function Icon({ name, className = 'size-[18px]' }: { name: string; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      {icons[name]}
    </svg>
  );
}

export function Shell() {
  const { user, logout } = useAuth();
  const admin = user?.role === 'admin';
  const items = [
    { to: '/', label: 'Overview', icon: 'overview', end: true },
    { to: '/live', label: 'Live', icon: 'live' },
    { to: '/playback', label: 'Playback', icon: 'playback' },
    ...(admin
      ? [
          { to: '/devices', label: 'Devices', icon: 'devices' },
          { to: '/discovery', label: 'Discovery', icon: 'discovery' },
          { to: '/settings', label: 'Settings', icon: 'settings' },
        ]
      : []),
  ];
  return (
    <div className="flex h-full">
      <nav aria-label="Main" className="flex w-[76px] shrink-0 flex-col items-center border-r border-line bg-panel py-3 md:w-[188px] md:items-stretch md:px-3">
        <div className="mb-6 flex items-center gap-2 px-2 pt-1">
          <svg viewBox="0 0 32 32" className="size-7 shrink-0" aria-hidden>
            <circle cx="16" cy="16" r="10" fill="none" stroke="#79B4F2" strokeWidth="3" />
            <circle cx="16" cy="16" r="3.5" fill="#3FB27F" />
          </svg>
          <span className="hidden text-[15px] font-semibold tracking-tight md:inline">UNOview</span>
        </div>
        <ul className="flex flex-1 flex-col gap-1">
          {items.map((i) => (
            <li key={i.to}>
              <NavLink
                to={i.to}
                end={i.end ?? false}
                title={i.label}
                className={({ isActive }) =>
                  `flex h-9 items-center justify-center gap-3 rounded px-2 text-[13px] md:justify-start ${isActive ? 'bg-raised text-ink' : 'text-muted hover:bg-raised/60 hover:text-ink'}`
                }
              >
                <Icon name={i.icon} />
                <span className="hidden md:inline">{i.label}</span>
              </NavLink>
            </li>
          ))}
        </ul>
        <div className="mt-4 border-t border-line pt-3 md:px-1">
          <div className="hidden truncate text-[13px] md:block">{user?.displayName ?? user?.username}</div>
          <div className="hidden text-xs capitalize text-faint md:block">{user?.role}</div>
          <button onClick={() => void logout()} className="mt-2 rounded px-2 py-1 text-xs text-muted hover:bg-raised hover:text-ink">
            Sign out
          </button>
        </div>
      </nav>
      <main className="min-w-0 flex-1 overflow-auto">
        <Outlet />
      </main>
    </div>
  );
}
