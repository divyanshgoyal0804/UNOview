import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { api, type Camera } from '../lib/api';
import { useWfAccess } from '../lib/wfAccess';
import { wfClient } from '../lib/wf';
import { Icon } from './icons';
import type { NavItem } from './nav';
import { Avatar, Dot, DEVICE_STATUS, Kbd } from './ui';

type Result = { id: string; group: 'Pages' | 'Cameras' | 'People'; label: string; hint?: string; icon?: string; to: string; person?: boolean; tone?: 'live' | 'off' | 'warn' | 'idle' };

/** Higher is better; -1 = no match. Substring beats subsequence; earlier and tighter beats later and looser. */
export function fuzzyScore(text: string, query: string): number {
  const t = text.toLowerCase();
  const q = query.toLowerCase().trim();
  if (!q) return 0;
  const at = t.indexOf(q);
  if (at >= 0) return 200 - at - (t.length - q.length) * 0.1;
  let ti = 0;
  let gaps = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found < 0) return -1;
    gaps += found - ti;
    ti = found + 1;
  }
  return Math.max(1, 100 - gaps);
}

/** ⌘K / Ctrl+K palette: pages, cameras and (with a workforce organisation) employees. Native <dialog> gives the focus trap and Esc. */
export function CommandPalette({ items, onClose }: { items: NavItem[]; onClose: () => void }) {
  const navigate = useNavigate();
  const { org } = useWfAccess();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const [cameras, setCameras] = useState<Camera[]>([]);
  const [people, setPeople] = useState<{ id: string; fullName: string; employeeCode?: string }[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    dialogRef.current?.showModal();
  }, []);

  useEffect(() => {
    let cancelled = false;
    api
      .cameras()
      .then((r) => !cancelled && setCameras(r.cameras))
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const orgId = org?.id;
  const term = q.trim();
  useEffect(() => {
    if (!orgId || term.length < 2) {
      setPeople([]);
      setSearching(false);
      return;
    }
    let cancelled = false;
    setSearching(true);
    const t = window.setTimeout(() => {
      wfClient(orgId)
        .get<{ hosts: { id: string; fullName: string; employeeCode?: string }[] }>('/hosts', { q: term })
        .then((r) => !cancelled && setPeople(r.hosts.slice(0, 6)))
        .catch(() => !cancelled && setPeople([]))
        .finally(() => !cancelled && setSearching(false));
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [orgId, term]);

  const results = useMemo<Result[]>(() => {
    const pages = items
      .map((i) => ({ i, s: Math.max(fuzzyScore(i.label, q), fuzzyScore(i.keywords ?? '', q) - 40) }))
      .filter((x) => !term || x.s > 0)
      .sort((a, b) => b.s - a.s)
      .map<Result>(({ i }) => ({ id: `page:${i.to}`, group: 'Pages', label: i.label, icon: i.icon, to: i.to }));
    const cams = cameras
      .filter((c) => c.enabled)
      .map((c) => ({ c, s: Math.max(fuzzyScore(c.name, q), fuzzyScore(c.deviceName, q) - 30) }))
      .filter((x) => !term || x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, term ? 6 : 4)
      .map<Result>(({ c }) => {
        const st = DEVICE_STATUS[c.deviceStatus] ?? DEVICE_STATUS.unknown!;
        return { id: `cam:${c.id}`, group: 'Cameras', label: c.name, hint: `${c.deviceName} · ${st.label}`, to: `/cameras/${c.id}`, tone: st.tone as Result['tone'] };
      });
    const staff = people.map<Result>((p) => ({ id: `emp:${p.id}`, group: 'People', label: p.fullName, hint: p.employeeCode, to: `/workforce/employees/${p.id}`, person: true }));
    return [...pages.slice(0, term ? 6 : 8), ...cams, ...staff];
  }, [items, cameras, people, q, term]);

  useEffect(() => setActive(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active, results]);

  const go = (r: Result | undefined) => {
    if (!r) return;
    onClose();
    navigate(r.to);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => (results.length ? (a + 1) % results.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => (results.length ? (a - 1 + results.length) % results.length : 0));
    } else if (e.key === 'Home') {
      setActive(0);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      go(results[active]);
    }
  };

  const groups: Result['group'][] = ['Pages', 'Cameras', 'People'];
  return (
    <dialog
      ref={dialogRef}
      onClose={onClose}
      aria-label="Command palette"
      onMouseDown={(e) => e.target === dialogRef.current && dialogRef.current?.close()}
      className="glass-strong mx-auto mt-[10vh] mb-auto max-h-[75vh] w-[min(42rem,calc(100%-1.5rem))] overflow-hidden rounded-2xl bg-transparent p-0 text-ink"
    >
      <div className="flex items-center gap-3 border-b border-line px-4">
        <Icon name="search" className="size-5 text-accent" />
        <input
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={onKeyDown}
          role="combobox"
          aria-expanded="true"
          aria-controls="cmd-list"
          aria-autocomplete="list"
          aria-activedescendant={results[active] ? `cmd-opt-${active}` : undefined}
          aria-label="Search people, cameras and pages"
          placeholder={org ? 'Search people, cameras, pages…' : 'Search cameras and pages…'}
          className="h-14 min-w-0 flex-1 bg-transparent text-base text-ink placeholder:text-faint focus:outline-none"
        />
        <Kbd>Esc</Kbd>
      </div>
      <ul ref={listRef} id="cmd-list" role="listbox" aria-label="Results" className="scroll-thin max-h-[calc(75vh-7rem)] overflow-auto p-2">
        {groups.map((g) => {
          const rows = results.map((r, idx) => ({ r, idx })).filter((x) => x.r.group === g);
          if (!rows.length) return null;
          return (
            <li key={g} role="presentation">
              <div className="px-3 pt-2 pb-1 text-xs font-medium text-faint" role="presentation">{g}</div>
              <ul role="group" aria-label={g}>
                {rows.map(({ r, idx }) => (
                  <li
                    key={r.id}
                    id={`cmd-opt-${idx}`}
                    role="option"
                    aria-selected={idx === active}
                    onMouseMove={() => setActive(idx)}
                    onClick={() => go(r)}
                    className={`flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-3 py-2 ${idx === active ? 'bg-white/[0.09] shadow-[inset_0_0_0_1px_rgb(255_255_255/0.1)]' : ''}`}
                  >
                    {r.person ? <Avatar name={r.label} size="sm" /> : r.icon ? <Icon name={r.icon} className="size-5 text-muted" /> : <Dot tone={r.tone ?? 'idle'} className="mx-1" />}
                    <span className="min-w-0 flex-1 truncate">{r.label}</span>
                    {r.hint && <span className="truncate text-xs text-faint">{r.hint}</span>}
                    {idx === active && <Icon name="arrowIn" className="size-4 text-accent" />}
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
        {!results.length && (
          <li role="presentation" className="px-3 py-10 text-center text-sm text-muted">
            {searching ? 'Searching…' : `Nothing matches “${term}”.`}
          </li>
        )}
      </ul>
      <div className="flex items-center gap-4 border-t border-line px-4 py-2 text-xs text-faint max-sm:hidden" aria-hidden>
        <span className="flex items-center gap-1.5"><Kbd>↑</Kbd><Kbd>↓</Kbd> move</span>
        <span className="flex items-center gap-1.5"><Kbd>↵</Kbd> open</span>
        <span className="ml-auto">{searching ? 'Searching people…' : 'UNOview'}</span>
      </div>
    </dialog>
  );
}
