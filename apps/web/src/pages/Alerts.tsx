import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { Icon } from '../components/icons';
import { BUTTON_BASE, Button, Empty, ErrorNote, formatTime, formatWhen, Loading, PageHeader, Panel, Segmented, Select, SeverityLabel, Skeleton, Tag, Toolbar, ToolbarSpacer, toolbarSelectCls, useData, linkCls } from '../components/ui';
import { useAlerts } from '../lib/alerts';
import { kindLabel, recordingLink, STATUS_LABEL } from '../lib/alertMeta';
import { api, type Alert, type AlertQuery, type AlertStatus, type Severity } from '../lib/api';

const PERIODS = [
  { value: '', label: 'Any time', ms: 0 },
  { value: '1h', label: 'Last hour', ms: 3600_000 },
  { value: '24h', label: 'Last 24 hours', ms: 24 * 3600_000 },
  { value: '7d', label: 'Last 7 days', ms: 7 * 24 * 3600_000 },
  { value: '30d', label: 'Last 30 days', ms: 30 * 24 * 3600_000 },
];

interface Filters {
  severity: Severity | '';
  status: AlertStatus | '';
  cameraId: string;
  period: string;
}
const NO_FILTERS: Filters = { severity: '', status: '', cameraId: '', period: '' };

function toQuery(f: Filters): AlertQuery {
  const ms = PERIODS.find((p) => p.value === f.period)?.ms ?? 0;
  return {
    ...(f.severity && { severity: f.severity }),
    ...(f.status && { status: f.status }),
    ...(f.cameraId && { cameraId: f.cameraId }),
    ...(ms && { from: new Date(Date.now() - ms).toISOString() }),
  };
}

function matches(a: Alert, f: Filters): boolean {
  if (f.severity && a.severity !== f.severity) return false;
  if (f.status && a.status !== f.status) return false;
  if (f.cameraId && a.cameraId !== f.cameraId) return false;
  return true;
}

/** Acknowledge / resolve with the shared busy and error handling. */
function useAlertActions(onChange: (a: Alert) => void) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const run = async (key: string, fn: () => Promise<{ alert: Alert }>) => {
    setBusy(key);
    setError(null);
    try {
      onChange((await fn()).alert);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };
  return {
    busy,
    error,
    ack: (id: string) => run(`ack:${id}`, () => api.ackAlert(id)),
    resolve: (id: string) => run(`resolve:${id}`, () => api.resolveAlert(id)),
  };
}

export function AlertsPage() {
  const cams = useData(() => api.cameras(), []);
  const { subscribe, refreshSummary } = useAlerts();
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [items, setItems] = useState<Alert[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const sentinel = useRef<HTMLDivElement>(null);
  const loadingMoreRef = useRef(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .alerts({ ...toQuery(filters), limit: 24 })
      .then((r) => {
        if (cancelled) return;
        setItems(r.alerts);
        setCursor(r.nextCursor);
      })
      .catch((e) => !cancelled && setError(e))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [filters]);

  const loadMore = useCallback(async () => {
    if (!cursor || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const r = await api.alerts({ ...toQuery(filtersRef.current), limit: 24, cursor });
      setItems((cur) => [...cur, ...r.alerts.filter((a) => !cur.some((c) => c.id === a.id))]);
      setCursor(r.nextCursor);
    } catch (e) {
      setError(e);
    } finally {
      loadingMoreRef.current = false;
      setLoadingMore(false);
    }
  }, [cursor]);

  // Infinite scroll: fetch the next page when the sentinel nears the viewport.
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !cursor) return;
    const io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && void loadMore(), { rootMargin: '400px' });
    io.observe(el);
    return () => io.disconnect();
  }, [cursor, loadMore, items.length]);

  // Live: new alerts appear at the top, changed ones update in place.
  useEffect(
    () =>
      subscribe((e) => {
        setItems((cur) => {
          const at = cur.findIndex((a) => a.id === e.alert.id);
          if (at >= 0) {
            const next = cur.slice();
            if (matches(e.alert, filtersRef.current)) next[at] = e.alert;
            else next.splice(at, 1);
            return next;
          }
          return e.type === 'created' && matches(e.alert, filtersRef.current) ? [e.alert, ...cur] : cur;
        });
      }),
    [subscribe],
  );

  const actions = useAlertActions((a) => {
    setItems((cur) => cur.map((x) => (x.id === a.id ? a : x)).filter((x) => matches(x, filtersRef.current)));
    refreshSummary();
  });

  const cameras = cams.data?.cameras ?? [];
  const filtered = JSON.stringify(filters) !== JSON.stringify(NO_FILTERS);
  const set = <K extends keyof Filters>(k: K, v: Filters[K]) => setFilters((f) => ({ ...f, [k]: v }));
  const hasCriticalNew = items.some((a) => a.status === 'new' && a.severity === 'critical');

  return (
    <div>
      <PageHeader title="Alerts" description="Incidents from your cameras, newest first." />
      <div className="space-y-4 px-4 pb-8 sm:px-8">
      <Toolbar sticky>
        <Segmented<Severity | ''>
          label="Severity"
          value={filters.severity}
          onChange={(v) => set('severity', v)}
          options={[
            { value: '', label: 'All' },
            { value: 'critical', label: 'Critical' },
            { value: 'warning', label: 'Warning' },
            { value: 'info', label: 'Info' },
          ]}
        />
        <Segmented<AlertStatus | ''>
          label="Status"
          value={filters.status}
          onChange={(v) => set('status', v)}
          options={[
            { value: '', label: 'Any status' },
            { value: 'new', label: 'New' },
            { value: 'acknowledged', label: 'Acknowledged' },
            { value: 'resolved', label: 'Resolved' },
          ]}
        />
        <label>
          <span className="sr-only">Camera</span>
          <Select value={filters.cameraId} onChange={(e) => set('cameraId', e.target.value)} className={`${toolbarSelectCls} w-full sm:w-48`}>
            <option value="">All cameras</option>
            {cameras.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </Select>
        </label>
        <label>
          <span className="sr-only">Time period</span>
          <Select value={filters.period} onChange={(e) => set('period', e.target.value)} className={`${toolbarSelectCls} w-full sm:w-40`}>
            {PERIODS.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </Select>
        </label>
        <ToolbarSpacer />
        {!loading && <span className="px-1 text-xs text-muted tabular" role="status">{items.length}{cursor ? '+' : ''} {items.length === 1 ? 'alert' : 'alerts'}</span>}
        {filtered && (
          <Button variant="ghost" onClick={() => setFilters(NO_FILTERS)}>
            Clear filters
          </Button>
        )}
      </Toolbar>

      <div>
        <ErrorNote error={error ?? actions.error} className="mb-4" />
        {loading ? (
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4" role="status" aria-label="Loading alerts">
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <Skeleton key={i} className="aspect-[4/3] rounded-xl" />
            ))}
          </div>
        ) : !items.length ? (
          filtered ? (
            <Empty icon="bell" title="No alerts match these filters" action={<Button onClick={() => setFilters(NO_FILTERS)}>Clear filters</Button>}>
              Try a longer period or another camera.
            </Empty>
          ) : (
            <Empty icon="bell" title="No alerts yet">
              When a camera is tampered with, loses video or detects something your rules watch for, it appears here and on your phone.
            </Empty>
          )
        ) : (
          <>
            {hasCriticalNew && <p className="sr-only" role="status">There are new critical alerts.</p>}
            <ul className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
              {items.map((a) => (
                <li key={a.id}>
                  <AlertCard alert={a} busy={actions.busy} onAck={() => void actions.ack(a.id)} onResolve={() => void actions.resolve(a.id)} />
                </li>
              ))}
            </ul>
            <div ref={sentinel} className="mt-6 flex min-h-11 justify-center">
              {loadingMore ? (
                <Loading label="Loading more" />
              ) : cursor ? (
                <Button onClick={() => void loadMore()}>Load more</Button>
              ) : (
                <p className="text-sm text-faint">That is everything in the last 30 days.</p>
              )}
            </div>
          </>
        )}
      </div>
      </div>
    </div>
  );
}

function Thumb({ alert, className = '' }: { alert: Alert; className?: string }) {
  const [failed, setFailed] = useState(false);
  return alert.hasSnapshot && !failed ? (
    <img src={api.alertSnapshotUrl(alert.id)} alt={`Still frame from ${alert.cameraName ?? 'the recorder'}`} loading="lazy" onError={() => setFailed(true)} className={`size-full bg-black object-cover ${className}`} />
  ) : (
    <div className="flex size-full flex-col items-center justify-center gap-1.5 bg-black text-faint">
      <Icon name="image" className="size-7" />
      <span className="text-xs">No still frame</span>
    </div>
  );
}

function StatusTag({ status }: { status: Alert['status'] }) {
  return (
    <Tag tone={status === 'new' ? 'accent' : status === 'resolved' ? 'live' : 'idle'}>
      {status === 'resolved' && <Icon name="check" className="size-3.5" />}
      {STATUS_LABEL[status]}
    </Tag>
  );
}

function AlertCard({ alert: a, busy, onAck, onResolve }: { alert: Alert; busy: string | null; onAck: () => void; onResolve: () => void }) {
  const isNew = a.status === 'new';
  const hot = a.severity === 'critical' && a.status !== 'resolved';
  return (
    <article className={`surface lift flex h-full flex-col overflow-hidden rounded-xl ${hot ? '!border-alert/50' : ''}`}>
      <Link to={`/alerts/${a.id}`} className="group block">
        <div className="relative aspect-video overflow-hidden bg-black">
          <Thumb alert={a} className="transition-transform duration-300 group-hover:scale-[1.03]" />
          <span className="osd-chip absolute left-2 top-2 inline-flex items-center px-2.5 py-1">
            <SeverityLabel severity={a.severity} className="text-xs font-medium" />
          </span>
          {a.count > 1 && <span className="osd-chip absolute right-2 top-2 px-2.5 py-1 text-xs tabular">{a.count} times</span>}
          <span className="osd-chip absolute bottom-2 left-2 max-w-[calc(100%-1rem)] truncate px-2.5 py-1 text-xs">{a.cameraName ?? 'Recorder'}</span>
        </div>
        <div className="px-4 pb-1 pt-3">
          <h2 className="line-clamp-2 font-medium leading-snug group-hover:text-accent-strong">{a.title}</h2>
          <p className="mt-1 flex flex-wrap items-center gap-x-2 text-sm text-muted">
            <time dateTime={a.startedAt} title={formatTime(a.startedAt)}>
              {formatWhen(a.startedAt)}
            </time>
          </p>
        </div>
      </Link>
      <div className="mt-auto flex items-center gap-2 px-4 pb-3 pt-2">
        <span className="mr-auto"><StatusTag status={a.status} /></span>
        {isNew && (
          <Button onClick={onAck} busy={busy === `ack:${a.id}`}>
            Acknowledge
          </Button>
        )}
        {a.status !== 'resolved' && (
          <Button variant={isNew ? 'ghost' : 'secondary'} onClick={onResolve} busy={busy === `resolve:${a.id}`}>
            Resolve
          </Button>
        )}
      </div>
    </article>
  );
}

export function AlertDetailPage() {
  const { id = '' } = useParams();
  const { subscribe, refreshSummary } = useAlerts();
  const { data, error, loading, setData } = useData(() => api.alert(id), [id]);
  const [imgFailed, setImgFailed] = useState(false);
  const actions = useAlertActions((a) => {
    setData({ alert: a });
    refreshSummary();
  });

  useEffect(() => subscribe((e) => e.alert.id === id && setData({ alert: e.alert })), [subscribe, id, setData]);

  if (loading) return <Loading label="Loading alert" />;
  if (error || !data)
    return (
      <div className="p-4 sm:p-8">
        <Link to="/alerts" className={`${linkCls} mb-3 gap-1.5`}>
          <Icon name="arrowLeft" className="size-4" />
          All alerts
        </Link>
        <ErrorNote error={error ?? new Error('Alert not found.')} />
      </div>
    );
  const a = data.alert;
  const rows: [string, React.ReactNode][] = [
    ['Camera', a.cameraId ? <Link to={`/cameras/${a.cameraId}`} className="text-accent hover:underline">{a.cameraName}</Link> : (a.cameraName ?? 'Recorder')],
    ['Type', kindLabel(a.kind)],
    ['Rule', a.ruleName ?? 'Rule removed'],
    ['First seen', formatTime(a.startedAt)],
    ['Last seen', formatTime(a.lastAt)],
    ['Times seen', <span className="tabular">{a.count}</span>],
  ];
  if (a.acknowledgedAt) rows.push(['Acknowledged', formatTime(a.acknowledgedAt)]);
  if (a.resolvedAt) rows.push(['Resolved', formatTime(a.resolvedAt)]);

  return (
    <div>
      <div className="px-4 pt-4 sm:px-8 sm:pt-6">
        <Link to="/alerts" className={`${linkCls} gap-1.5`}>
          <Icon name="arrowLeft" className="size-4" />
          All alerts
        </Link>
      </div>
      <PageHeader title={a.title} description={a.deviceLevel ? 'This concerns the recorder, not one camera.' : undefined} actions={<StatusTag status={a.status} />} />
      <div className="grid gap-6 px-4 pb-8 sm:px-8 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div>
          <div className="relative overflow-hidden rounded-2xl border border-line bg-black shadow-[0_0_60px_-30px_var(--color-glow)]">
            <div className="aspect-video">
              {a.hasSnapshot && !imgFailed ? (
                <img src={api.alertSnapshotUrl(a.id)} alt={`Still frame from ${a.cameraName ?? 'the recorder'} when the alert began`} onError={() => setImgFailed(true)} className="size-full object-contain" />
              ) : (
                <div className="flex size-full flex-col items-center justify-center gap-2 text-faint">
                  <Icon name="image" className="size-9" />
                  <span>No still frame was captured for this alert.</span>
                </div>
              )}
            </div>
            <span className="osd-chip absolute left-3 top-3 inline-flex items-center px-3 py-1.5">
              <SeverityLabel severity={a.severity} className="font-medium" />
            </span>
            <time dateTime={a.startedAt} className="osd-chip absolute bottom-3 left-3 px-3 py-1.5 text-xs tabular">{formatTime(a.startedAt)}</time>
          </div>
        </div>

        <aside className="space-y-4">
          <div className="flex flex-col gap-2">
            {a.cameraId && (
              <Link to={recordingLink(a.cameraId, a.startedAt)} className={`${BUTTON_BASE} bg-accent font-semibold text-accent-ink shadow-[inset_0_1px_0_rgb(255_255_255/0.4)] hover:bg-accent-strong hover:shadow-[0_0_26px_-4px_var(--color-glow)]`}>
                <Icon name="playback" className="size-4" />
                View recording
              </Link>
            )}
            <div className="flex gap-2">
              {a.status === 'new' && (
                <Button className="flex-1" onClick={() => void actions.ack(a.id)} busy={actions.busy === `ack:${a.id}`}>
                  Acknowledge
                </Button>
              )}
              {a.status !== 'resolved' && (
                <Button className="flex-1" onClick={() => void actions.resolve(a.id)} busy={actions.busy === `resolve:${a.id}`}>
                  Resolve
                </Button>
              )}
            </div>
            <ErrorNote error={actions.error} />
            {a.cameraId && <p className="text-xs text-faint">The recording starts 10 seconds before the alert.</p>}
          </div>
          <Panel>
            <dl className="grid grid-cols-[6.5rem_1fr] gap-x-4 gap-y-3 text-sm">
              {rows.map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="text-muted">{k}</dt>
                  <dd className="min-w-0 break-words">{v}</dd>
                </div>
              ))}
            </dl>
          </Panel>
        </aside>
      </div>
    </div>
  );
}
