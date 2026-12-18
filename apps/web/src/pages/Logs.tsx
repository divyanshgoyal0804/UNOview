import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { api, type EdgeLog, type LogLevel } from '../lib/api';
import { Button, Dot, Empty, ErrorNote, Input, Loading, PageHeader, Select, Skeleton, Tag, Toolbar, ToolbarSpacer, toolbarSelectCls, useData } from '../components/ui';

/** Lines kept in the browser; older ones scroll off (they stay in the server history). */
const MAX_LINES = 3000;
const PAGE = 300;

/** Level colour is always paired with the level word (and a edge stripe for warn/error). */
const LEVEL_CLS: Record<LogLevel, { text: string; row: string }> = {
  debug: { text: 'text-faint', row: 'border-transparent text-muted' },
  info: { text: 'text-accent', row: 'border-transparent text-ink' },
  warn: { text: 'text-warn', row: 'border-warn bg-warn/[0.05] text-ink' },
  error: { text: 'text-rec', row: 'border-rec bg-rec/[0.07] text-ink' },
};

function clock(iso: string): string {
  const d = new Date(iso);
  return `${d.toLocaleDateString([], { month: 'short', day: '2-digit' })} ${d.toLocaleTimeString([], { hour12: false })}`;
}

/** The edge machine's logs (agent, MediaMTX, system services), live. Admin only. */
export function LogsPage() {
  const { siteId } = useParams();
  const navigate = useNavigate();
  const sites = useData(() => api.sites(), []);
  const edgeSites = useMemo(() => (sites.data?.sites ?? []).filter((s) => s.mode === 'edge'), [sites.data]);
  const site = edgeSites.find((s) => s.id === siteId) ?? null;

  useEffect(() => {
    if (!siteId && edgeSites[0]) navigate(`/logs/${edgeSites[0].id}`, { replace: true });
  }, [siteId, edgeSites, navigate]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        title="Edge logs"
        description="What the edge machines are doing, live. Passwords and tokens are removed before logs leave the machine."
        actions={
          edgeSites.length > 1 ? (
            <Select className={toolbarSelectCls} aria-label="Site" value={siteId ?? ''} onChange={(e) => navigate(`/logs/${e.target.value}`)}>
              {edgeSites.map((s) => (
                <option key={s.id} value={s.id}>{s.name}</option>
              ))}
            </Select>
          ) : undefined
        }
      />
      {sites.loading && <Loading label="Loading sites" />}
      <ErrorNote error={sites.error} className="mx-4 sm:mx-8" />
      {!sites.loading && !edgeSites.length && (
        <div className="px-4 sm:px-8"><Empty title="No edge sites yet" icon="devices">Create a remote site in Settings and install the edge agent on its machine. Its logs appear here.</Empty></div>
      )}
      {site && <LogViewer key={site.id} siteId={site.id} online={Boolean(site.agent?.online)} />}
    </div>
  );
}

function LogViewer({ siteId, online: initialOnline }: { siteId: string; online: boolean }) {
  const [level, setLevel] = useState<LogLevel | ''>('');
  const [source, setSource] = useState('');
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [lines, setLines] = useState<EdgeLog[]>([]);
  const [sources, setSources] = useState<string[]>([]);
  const [online, setOnline] = useState(initialOnline);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(true);
  const [paused, setPaused] = useState(false);
  const [follow, setFollow] = useState(true);
  const [wrap, setWrap] = useState(true);
  const [more, setMore] = useState(true);
  const held = useRef<EdgeLog[]>([]);
  const pausedRef = useRef(false);
  const box = useRef<HTMLDivElement>(null);
  pausedRef.current = paused;

  useEffect(() => {
    const t = setTimeout(() => setQ(text.trim()), 300);
    return () => clearTimeout(t);
  }, [text]);

  const filters = useMemo(() => ({ ...(level && { level }), ...(source && { source }), ...(q && { q }) }), [level, source, q]);

  const append = useCallback((incoming: EdgeLog[]) => {
    setLines((cur) => {
      const last = cur.length ? cur[cur.length - 1]!.id : 0;
      const fresh = incoming.filter((l) => l.id > last);
      if (!fresh.length) return cur;
      const next = cur.concat(fresh);
      return next.length > MAX_LINES ? next.slice(next.length - MAX_LINES) : next;
    });
  }, []);

  // History first, then the live stream from the newest line we have; the server replays anything missed in between.
  useEffect(() => {
    let es: EventSource | null = null;
    let cancelled = false;
    setLoading(true);
    setLines([]);
    held.current = [];
    api
      .siteLogs(siteId, { ...filters, limit: PAGE })
      .then((r) => {
        if (cancelled) return;
        setLines(r.lines);
        setSources(r.sources);
        setOnline(r.online);
        setMore(r.lines.length >= PAGE);
        setError(null);
        const p = new URLSearchParams({ after: String(r.lines.length ? r.lines[r.lines.length - 1]!.id : 0), ...filters });
        es = new EventSource(`/api/sites/${siteId}/logs/stream?${p}`);
        es.addEventListener('log', (e) => {
          const data = JSON.parse((e as MessageEvent<string>).data) as { lines: EdgeLog[]; online: boolean };
          setOnline(data.online);
          if (pausedRef.current) held.current.push(...data.lines);
          else append(data.lines);
        });
        es.onerror = () => {
          // EventSource retries by itself; once it gives up (e.g. the session ended) the next API call shows the sign-in page.
          if (es?.readyState === EventSource.CLOSED) setError(new Error('Live connection closed. Reload the page to reconnect.'));
        };
      })
      .catch((e) => !cancelled && setError(e))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
      es?.close();
    };
  }, [siteId, filters, append]);

  useEffect(() => {
    if (!paused && held.current.length) {
      append(held.current);
      held.current = [];
    }
  }, [paused, append]);

  useEffect(() => {
    if (follow && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [lines, follow]);

  const older = async () => {
    const first = lines[0]?.id;
    if (!first) return;
    try {
      const r = await api.siteLogs(siteId, { ...filters, limit: PAGE, before: first });
      setLines((cur) => r.lines.concat(cur));
      setMore(r.lines.length >= PAGE);
      setFollow(false);
    } catch (e) {
      setError(e);
    }
  };

  const download = () => {
    const body = lines.map((l) => `${l.t} ${l.level.toUpperCase().padEnd(5)} [${l.source}] ${l.msg}`).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([body], { type: 'text/plain' }));
    a.download = `edge-logs-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.txt`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 px-4 pb-4 sm:px-8">
      <Toolbar sticky>
        <span className="inline-flex items-center gap-2 px-1 text-sm">
          <Dot tone={online ? 'live' : 'off'} pulse={online && !paused} />
          {online ? 'Agent connected' : 'Agent offline (showing stored lines)'}
        </span>
        <Select className={toolbarSelectCls} aria-label="Minimum level" value={level} onChange={(e) => setLevel(e.target.value as LogLevel | '')}>
          <option value="">All levels</option>
          <option value="info">Info and above</option>
          <option value="warn">Warnings and errors</option>
          <option value="error">Errors only</option>
        </Select>
        <Select className={toolbarSelectCls} aria-label="Source" value={source} onChange={(e) => setSource(e.target.value)}>
          <option value="">All sources</option>
          {sources.map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </Select>
        <div className="min-w-48 flex-1 sm:max-w-xs">
          <Input aria-label="Search logs" placeholder="Search logs" value={text} onChange={(e) => setText(e.target.value)} />
        </div>
        <ToolbarSpacer />
        <Button variant={paused ? 'primary' : 'secondary'} onClick={() => setPaused((p) => !p)} aria-pressed={paused}>{paused ? 'Resume' : 'Pause'}</Button>
        <Button variant={follow ? 'primary' : 'secondary'} onClick={() => setFollow((f) => !f)} aria-pressed={follow}>Follow</Button>
        <Button variant="secondary" onClick={() => setWrap((w) => !w)} aria-pressed={wrap}>{wrap ? 'No wrap' : 'Wrap'}</Button>
        <Button variant="ghost" onClick={download} disabled={!lines.length}>Download</Button>
      </Toolbar>
      <ErrorNote error={error} />
      <div
        ref={box}
        onScroll={(e) => {
          const el = e.currentTarget;
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          if (!atBottom && follow) setFollow(false);
        }}
        className="scroll-thin min-h-[50vh] flex-1 overflow-auto rounded-xl border border-line bg-black py-2 font-mono text-xs leading-5 shadow-[inset_0_1px_0_rgb(255_255_255/0.04)]"
        role="log"
        aria-live="off"
        aria-label="Edge log lines"
      >
        {more && lines.length > 0 && (
          <button type="button" onClick={() => void older()} className="mb-2 ml-3 inline-flex min-h-11 items-center rounded-sm text-accent hover:text-accent-strong hover:underline sm:min-h-0">Load older lines</button>
        )}
        {loading && !lines.length && (
          <div className="space-y-2 px-3" aria-hidden>
            {[78, 52, 90, 64, 70, 40].map((w, i) => (
              <div key={i} style={{ width: `${w}%` }}><Skeleton className="h-3.5" /></div>
            ))}
          </div>
        )}
        {!loading && !lines.length && <p className="px-4 py-6 text-sm text-muted">No log lines yet. They appear here as soon as the edge agent (version with log shipping) is running and connected.</p>}
        {lines.map((l) => (
          <div key={l.id} className={`flex gap-2 border-l-2 px-3 hover:bg-white/[0.04] ${LEVEL_CLS[l.level].row}`}>
            <span className="shrink-0 text-faint tabular">{clock(l.t)}</span>
            <span className={`w-12 shrink-0 font-semibold uppercase ${LEVEL_CLS[l.level].text}`}>{l.level}</span>
            <span className="max-w-40 shrink-0 truncate text-muted" title={l.source}>{l.source}</span>
            <span className={wrap ? 'min-w-0 whitespace-pre-wrap break-words' : 'whitespace-pre'}>{l.msg}</span>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted" role="status">
        <span className="tabular">{lines.length} lines</span>
        {paused && <Tag tone="warn">Paused: new lines are held until you resume</Tag>}
        {!paused && !follow && lines.length > 0 && <Tag>Not following: press Follow to jump to the newest line</Tag>}
      </div>
    </div>
  );
}
