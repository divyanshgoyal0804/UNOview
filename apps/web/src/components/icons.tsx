import type { ReactNode } from 'react';

/** Inline stroke icons (no icon dependency, works offline). 24px grid, 1.7 stroke. */
const paths: Record<string, ReactNode> = {
  overview: <path d="M4 13h6V4H4zM14 20h6v-9h-6zM14 4v4h6V4zM4 20h6v-3H4z" />,
  live: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="3" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  playback: (
    <>
      <path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1" />
      <path d="M3 4v4.5h4.5" />
      <path d="M12 8v4.2l2.8 1.8" />
    </>
  ),
  bell: <path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 21a2 2 0 0 0 4 0" />,
  more: (
    <>
      <circle cx="5.5" cy="12" r="1.2" fill="currentColor" />
      <circle cx="12" cy="12" r="1.2" fill="currentColor" />
      <circle cx="18.5" cy="12" r="1.2" fill="currentColor" />
    </>
  ),
  devices: (
    <>
      <rect x="3" y="4" width="18" height="6" rx="1.8" />
      <rect x="3" y="14" width="18" height="6" rx="1.8" />
      <path d="M7 7h.01M7 17h.01" />
    </>
  ),
  discovery: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M20.5 20.5l-4.9-4.9" />
    </>
  ),
  settings: (
    <>
      <path d="M4 7h9M17 7h3M4 17h3M11 17h9" />
      <circle cx="15" cy="7" r="2" />
      <circle cx="9" cy="17" r="2" />
    </>
  ),
  logs: <path d="M4 6h16v12H4zM8 10l2.5 2L8 14M13 14h3" />,
  logout: <path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M10 8l-4 4 4 4M6 12h10" />,
  expand: <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />,
  collapse: <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />,
  chevronUp: <path d="M6 15l6-6 6 6" />,
  chevronDown: <path d="M6 9l6 6 6-6" />,
  chevronLeft: <path d="M15 6l-6 6 6 6" />,
  chevronRight: <path d="M9 6l6 6-6 6" />,
  ptz: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M12 3v3M12 18v3M3 12h3M18 12h3M7 7l-1.5-1.5M17 7l1.5-1.5M7 17l-1.5 1.5M17 17l1.5 1.5" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  play: <path d="M7 5l12 7-12 7z" fill="currentColor" />,
  pause: <path d="M8 5v14M16 5v14" strokeWidth="2.6" />,
  x: <path d="M6 6l12 12M18 6L6 18" />,
  rewind: <path d="M11 7l-6 5 6 5zM19 7l-6 5 6 5z" />,
  forward: <path d="M13 7l6 5-6 5zM5 7l6 5-6 5z" />,
  retry: <path d="M20 12a8 8 0 1 1-2.5-5.8M20 4v5h-5" />,
  image: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M3 16l5-5 4 4 3-3 6 6" />
    </>
  ),
  rules: (
    <>
      <path d="M4 7h16M4 12h10M4 17h6" />
      <circle cx="18" cy="16" r="3" />
    </>
  ),
  phone: (
    <>
      <rect x="7" y="3" width="10" height="18" rx="2.5" />
      <path d="M11 18h2" />
    </>
  ),
  workforce: (
    <>
      <circle cx="9" cy="8" r="3.2" />
      <path d="M3.5 19a5.5 5.5 0 0 1 11 0M16 5.5a3 3 0 0 1 0 5.6M17.5 14a5 5 0 0 1 3 4.6" />
    </>
  ),
  trash: <path d="M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13M10 11v6M14 11v6" />,
  edit: <path d="M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4" />,
  arrowLeft: <path d="M19 12H5M11 6l-6 6 6 6" />,
  check: <path d="M5 12.5l4.5 4.5L19 7.5" />,
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M20.5 20.5l-4.9-4.9" />
    </>
  ),
  rail: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M15 4v16" />
    </>
  ),
  grid: <path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z" />,
  user: (
    <>
      <circle cx="12" cy="8.5" r="3.5" />
      <path d="M5 20a7 7 0 0 1 14 0" />
    </>
  ),
  arrowIn: <path d="M5 12h12M12 6l6 6-6 6" />,
  arrowOut: <path d="M19 12H7M12 6l-6 6 6 6" />,
  eye: (
    <>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
      <circle cx="12" cy="12" r="2.8" />
    </>
  ),
  focus: <path d="M9 4H5a1 1 0 0 0-1 1v4M15 4h4a1 1 0 0 1 1 1v4M9 20H5a1 1 0 0 1-1-1v-4M15 20h4a1 1 0 0 0 1-1v-4M9 12h6" />,
};

export function Icon({ name, className = 'size-5' }: { name: string; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" className={`shrink-0 ${className}`} aria-hidden>
      {paths[name]}
    </svg>
  );
}

/** UNOview mark: a "U" whose counter is a lens, on an ion-cyan tile. */
export function Logo({ className = 'size-8' }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" className={className} aria-hidden>
      <defs>
        <linearGradient id="uv-logo" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#8fe2ff" />
          <stop offset="1" stopColor="#3aa6ff" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="18" fill="url(#uv-logo)" />
      <path d="M19 15v19a13 13 0 0 0 26 0V15" fill="none" stroke="#021923" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="32" cy="30" r="4.6" fill="#021923" />
    </svg>
  );
}
