import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { api, type Alert } from '../lib/api';
import { useAlerts } from '../lib/alerts';
import { clock, todayIn, wfClient, type EntryEvent } from '../lib/wf';
import { useWfAccess } from '../lib/wfAccess';
import { Icon } from './icons';
import { Dot, ErrorNote, FaceThumb, Segmented, SEVERITY, Skeleton } from './ui';

const POLL_MS = 10_000;
const MAX_ITEMS = 40;

type Item =
  | { key: string; at: number; kind: 'alert'; alert: Alert; fresh: boolean }
  | { key: string; at: number; kind: 'cross'; event: EntryEvent; fresh: boolean };

type Filter = 'all' | 'alerts' | 'people';

/**
 * Newest-first feed of what the system just noticed: alerts (live stream) and, for people who may review them,
 * workforce entry/exit crossings (polled every 10 s). Works without a workforce organisation.
 */
export function ActivityRail({ onClose, className = '' }: { onClose?: () => void; className?: string }) {
  const { subscribe, connected } = useAlerts();
  const { org, can } = useWfAccess();
  const orgId = org?.id;
  const tz = org?.timezone;
  // The events endpoint requires events.review; attendance readers without it would only see an error.
  const wfOn = Boolean(orgId && can('events.review'));

  const [alerts, setAlerts] = useState<Map<string, { alert: Alert; fresh: boolean }>>(new Map());
  const [alertsLoading, setAlertsLoading] = useState(true);
  const [alertsError, setAlertsError] = useState<unknown>(null);
  const [cross, setCross] = useState<{ event: EntryEvent; fresh: boolean }[]>([]);
  const [crossLoading, setCrossLoading] = useState(wfOn);
  const [crossError, setCrossError] = useState<unknown>(null);
  const seenCross = useRef<Set<string> | null>(null);
  const [filter, setFilter] = useState<Filter>('all');

  // Alerts: a recent backlog, then the live stream.
  const loadAlerts = useCallback(() => {
    setAlertsLoading(true);
    api
      .alerts({ limit: 20 })
      .then((r) => {
        setAlerts((prev) => {
          const next = new Map(prev);
          for (const a of r.alerts) if (!next.has(a.id)) next.set(a.id, { alert: a, fresh: false });
          return next;
        });
        setAlertsError(null);
      })
      .catch(setAlertsError)
      .finally(() => setAlertsLoading(false));
  }, []);
  useEffect(loadAlerts, [loadAlerts]);
  useEffect(
    () =>
      subscribe((e) => {
        setAlerts((prev) => {
          const next = new Map(prev);
          next.set(e.alert.id, { alert: e.alert, fresh: e.type === 'created' || e.reason === 'repeat' });
          return next;
        });
      }),
    [subscribe],
  );

  // Workforce crossings.
  const loadCross = useCallback(() => {
    if (!orgId || !tz) return;
    const date = todayIn(tz);
    wfClient(orgId)
      .get<{ events: EntryEvent[] }>('/events', { filter: 'all', date, limit: 30 })
      .then((r) => {
        const first = seenCross.current === null;
        const seen = seenCross.current ?? new Set<string>();
        setCross(r.events.map((event) => ({ event, fresh: !first && !seen.has(event.id) })));
        r.events.forEach((e) => seen.add(e.id));
        seenCross.current = seen;
        setCrossError(null);
      })
      .catch(setCrossError)
      .finally(() => setCrossLoading(false));
  }, [orgId, tz]);
  useEffect(() => {
    if (!wfOn) {
      setCross([]);
      setCrossLoading(false);
      return;
    }
    seenCross.current = null;
    setCrossLoading(true);
    loadCross();
    const t = window.setInterval(() => document.visibilityState === 'visible' && loadCross(), POLL_MS);
    return () => window.clearInterval(t);
  }, [wfOn, loadCross]);

  const items = useMemo<Item[]>(() => {
    const list: Item[] = [];
    if (filter !== 'people') for (const { alert, fresh } of alerts.values()) list.push({ key: `a:${alert.id}`, at: Date.parse(alert.lastAt), kind: 'alert', alert, fresh });
    if (filter !== 'alerts') for (const { event, fresh } of cross) list.push({ key: `c:${event.id}`, at: Date.parse(event.at), kind: 'cross', event, fresh });
    return list.sort((a, b) => b.at - a.at).slice(0, MAX_ITEMS);
  }, [alerts, cross, filter]);

  const loading = alertsLoading && crossLoading && !items.length;
  const wf = orgId ? wfClient(orgId) : null;

  return (
    <aside aria-label="Live activity" className={`glass-strong flex min-h-0 flex-col overflow-hidden rounded-2xl ${className}`}>
      <header className="flex items-center gap-2 px-4 pt-3.5 pb-2">
        <Dot tone={connected ? 'live' : 'off'} pulse={connected} />
        <h2 className="text-sm font-semibold tracking-tight">Live activity</h2>
        <span className="text-xs text-faint">{connected ? 'Streaming' : 'Reconnecting'}</span>
        <div className="flex-1" />
        {onClose && (
          <button type="button" onClick={onClose} aria-label="Hide live activity" title="Hide live activity" className="inline-flex size-9 items-center justify-center rounded-md text-muted hover:bg-white/[0.08] hover:text-ink pointer-coarse:size-11">
            <Icon name="x" className="size-4" />
          </button>
        )}
      </header>
      {wfOn && (
        <div className="px-4 pb-2">
          <Segmented<Filter> label="Show" value={filter} onChange={setFilter} options={[{ value: 'all', label: 'All' }, { value: 'alerts', label: 'Alerts' }, { value: 'people', label: 'People' }]} className="w-full" />
        </div>
      )}
      <div className="scroll-thin min-h-0 flex-1 overflow-auto px-2 pb-2" aria-live="polite" aria-relevant="additions">
        {(alertsError && filter !== 'people') || (crossError && filter !== 'alerts') ? (
          <div className="space-y-2 px-2 pb-2">
            {alertsError && filter !== 'people' ? <ErrorNote error={alertsError} /> : null}
            {crossError && filter !== 'alerts' ? <ErrorNote error={crossError} /> : null}
            <button type="button" onClick={() => (loadAlerts(), loadCross())} className="min-h-9 text-sm text-accent hover:text-accent-strong hover:underline">Try again</button>
          </div>
        ) : null}
        {loading ? (
          <ul className="space-y-2 p-2" aria-label="Loading activity" role="status">
            {[0, 1, 2, 3, 4].map((i) => (
              <li key={i} className="flex items-center gap-3">
                <Skeleton className="size-10 shrink-0" />
                <div className="flex-1 space-y-1.5"><Skeleton className="h-3.5 w-3/4" /><Skeleton className="h-3 w-1/2" /></div>
              </li>
            ))}
          </ul>
        ) : !items.length && !alertsError && !crossError ? (
          <div className="px-4 py-10 text-center text-sm text-muted">
            <Icon name="eye" className="mx-auto mb-2 size-6 text-faint" />
            All quiet. New alerts{wfOn ? ' and people crossing your cameras' : ''} will appear here as they happen.
          </div>
        ) : (
          <ul className="space-y-0.5">
            {items.map((it) => (
              <li key={it.key} className={it.fresh ? 'feed-in rounded-lg' : ''}>
                {it.kind === 'alert' ? <AlertRow alert={it.alert} /> : <CrossRow event={it.event} tz={tz} thumb={wf ? (id) => wf.url(`/events/${id}/faces/0`) : undefined} />}
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}

const rowCls = 'flex min-h-14 items-center gap-3 rounded-lg px-2 py-2 hover:bg-white/[0.07]';

function AlertRow({ alert: a }: { alert: Alert }) {
  const sev = SEVERITY[a.severity];
  return (
    <Link to={`/alerts/${a.id}`} className={rowCls}>
      {a.hasSnapshot ? (
        <img src={api.alertSnapshotUrl(a.id)} alt="" loading="lazy" className="size-10 shrink-0 rounded-lg bg-black object-cover" />
      ) : (
        <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-white/[0.06]"><Icon name="bell" className="size-5 text-muted" /></span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium">{a.title}</span>
        <span className="flex items-center gap-1.5 text-xs text-muted">
          <Dot tone={sev.tone} className="size-2.5" />
          {sev.label}
          <span className="truncate text-faint">{a.cameraName ?? 'Recorder'}</span>
        </span>
      </span>
      <time dateTime={a.lastAt} className="shrink-0 text-xs text-faint tabular">{clock(a.lastAt)}</time>
    </Link>
  );
}

function CrossRow({ event: e, tz, thumb }: { event: EntryEvent; tz: string | undefined; thumb: ((id: string) => string) | undefined }) {
  const who = e.employeeName ?? e.visitorName ?? 'Unrecognised';
  const known = Boolean(e.employeeName || e.visitorName);
  const dir = e.direction === 'in' ? { icon: 'arrowIn', label: 'Entered' } : e.direction === 'out' ? { icon: 'arrowOut', label: 'Left' } : { icon: 'eye', label: 'Seen' };
  const to = e.employeeId ? `/workforce/employees/${e.employeeId}` : e.visitId ? '/workforce/visitors' : '/workforce/attendance';
  return (
    <Link to={to} className={rowCls}>
      {e.faces > 0 && thumb ? (
        <FaceThumb src={thumb(e.id)} size="sm" className="!size-10" />
      ) : (
        <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-white/[0.06] text-muted"><Icon name={dir.icon} className="size-5" /></span>
      )}
      <span className="min-w-0 flex-1">
        <span className={`block truncate text-sm font-medium ${known ? '' : 'text-warn'}`}>{who}</span>
        <span className="flex items-center gap-1.5 text-xs text-muted">
          <Icon name={dir.icon} className="size-3.5" />
          {dir.label}
          <span className="truncate text-faint">{e.cameraName ?? e.siteName}</span>
        </span>
      </span>
      <time dateTime={e.at} className="shrink-0 text-xs text-faint tabular">{clock(e.at, tz)}</time>
    </Link>
  );
}
