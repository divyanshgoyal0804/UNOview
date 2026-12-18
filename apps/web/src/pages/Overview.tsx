import { useState } from 'react';
import { Link } from 'react-router';
import { api, type Alert } from '../lib/api';
import { Icon } from '../components/icons';
import { useAuth } from '../lib/auth';
import { useAlerts } from '../lib/alerts';
import { Stat, Stats } from '../components/wfui';
import { DEVICE_STATUS, Dot, Empty, ErrorNote, formatTime, formatWhen, GlassCard, KIND_LABEL, linkCls, Loading, PageHeader, Panel, SeverityLabel, Skeleton, Tag, useData, usePoll } from '../components/ui';

/** Mission control: what needs attention first, then recent alerts, then everything else. */
export function OverviewPage() {
  const { user } = useAuth();
  const admin = user?.role === 'admin';
  const { summary } = useAlerts();
  const cams = useData(() => api.cameras(), []);
  const devices = useData(() => (admin ? api.devices() : Promise.resolve({ devices: [] })), [admin]);
  const sites = useData(() => (admin ? api.sites() : Promise.resolve({ sites: [] })), [admin]);
  const recent = useData(() => api.alerts({ limit: 4 }), []);
  usePoll(() => (cams.refresh(), devices.refresh(), sites.refresh(), recent.refresh()), 30_000);

  if (cams.loading) return <Loading label="Loading overview" />;
  if (cams.error) return <div className="p-4 sm:p-8"><ErrorNote error={cams.error} /></div>;
  const cameras = cams.data?.cameras ?? [];
  const problems = cameras.filter((c) => c.deviceStatus !== 'online');
  const online = cameras.length - problems.length;
  const devList = devices.data?.devices ?? [];
  const siteList = sites.data?.sites ?? [];
  const edgeSites = siteList.filter((s) => s.mode === 'edge');
  const edgesOnline = edgeSites.filter((s) => s.agent?.online).length;
  const open = summary?.unresolved ?? 0;
  const critical = summary?.bySeverity.critical ?? 0;

  return (
    <div>
      <PageHeader
        title="Overview"
        description={cameras.length ? (problems.length ? `${problems.length} ${problems.length === 1 ? 'camera needs' : 'cameras need'} attention.` : 'Every camera answered at its last check.') : undefined}
        actions={cameras.length ? <Link to="/live" className={linkCls}>Open live view<Icon name="chevronRight" className="size-4" /></Link> : undefined}
      />
      {!cameras.length ? (
        <Empty icon="live" title="Nothing is being monitored yet" action={admin ? <Link to="/discovery" className={linkCls}>Find devices on the network</Link> : undefined}>
          {admin ? 'Discover ONVIF cameras and NVRs, then add them with their credentials.' : 'No cameras have been shared with you yet.'}
        </Empty>
      ) : (
        <div className="space-y-6 px-4 pb-8 sm:px-8">
          <Stats>
            <Stat label="Cameras online" value={<span className={problems.length ? '' : 'text-gradient'}>{online}<span className="text-muted"> / {cameras.length}</span></span>} hint={problems.length ? `${problems.length} not reachable` : 'All reachable'} />
            {admin && <Stat label="Sites" value={sites.loading ? '…' : siteList.length} hint={edgeSites.length ? `${edgesOnline} of ${edgeSites.length} edge agents online` : 'No edge agents'} />}
            {admin && <Stat label="Devices" value={devices.loading ? '…' : devList.length} hint={`${devList.filter((d) => d.status === 'online').length} online`} />}
            <Stat label="Open alerts" value={summary ? open : '…'} hint={summary ? `${summary.total} in the last 24 hours` : undefined} />
            <Stat label="Critical" value={summary ? critical : '…'} hint="Last 24 hours" />
            <Stat label="New" value={summary ? summary.byStatus.new : '…'} hint="Not yet acknowledged" />
          </Stats>

          <div className="grid gap-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
            <div className="min-w-0 space-y-6">
              <section aria-labelledby="ov-alerts">
                <div className="mb-3 flex items-baseline justify-between gap-3">
                  <h2 id="ov-alerts" className="text-lg font-semibold tracking-tight">Recent alerts</h2>
                  <Link to="/alerts" className={linkCls}>All alerts</Link>
                </div>
                {recent.loading ? (
                  <div className="grid gap-3 sm:grid-cols-2">
                    {[0, 1].map((i) => <Skeleton key={i} className="h-44 rounded-xl" />)}
                  </div>
                ) : recent.error ? (
                  <ErrorNote error={recent.error} />
                ) : !recent.data?.alerts.length ? (
                  <p className="surface flex items-center gap-2.5 rounded-xl px-4 py-4 text-muted"><Dot tone="live" />Quiet. No alerts have been raised.</p>
                ) : (
                  <ul className="grid gap-3 sm:grid-cols-2">
                    {recent.data.alerts.map((a) => (
                      <li key={a.id}><RecentAlert alert={a} /></li>
                    ))}
                  </ul>
                )}
              </section>

              <section aria-labelledby="ov-attn">
                <h2 id="ov-attn" className="mb-3 text-lg font-semibold tracking-tight">Needs attention</h2>
                {problems.length ? (
                  <ul className="surface divide-y divide-line rounded-xl">
                    {problems.map((c) => {
                      const s = DEVICE_STATUS[c.deviceStatus] ?? DEVICE_STATUS.unknown!;
                      return (
                        <li key={c.id} className="flex min-h-14 items-center gap-3 px-4 py-3">
                          <Dot tone={s.tone} />
                          <span className="min-w-0 flex-1 truncate">{c.name}</span>
                          <Tag tone={s.tone}>{s.label}</Tag>
                          {admin && <Link className={linkCls} to={`/devices/${c.deviceId}`}>Open device</Link>}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <p className="surface flex items-center gap-2.5 rounded-xl px-4 py-4 text-muted"><Dot tone="live" />All devices answered at their last check.</p>
                )}
              </section>

              <section aria-labelledby="ov-cams">
                <h2 id="ov-cams" className="mb-3 text-lg font-semibold tracking-tight">Cameras</h2>
                <ul className="grid gap-3 sm:grid-cols-2 2xl:grid-cols-3">
                  {cameras.map((c) => {
                    const s = DEVICE_STATUS[c.deviceStatus] ?? DEVICE_STATUS.unknown!;
                    const main = c.streams.find((x) => x.role === 'main');
                    return (
                      <li key={c.id}>
                        <Link to={`/cameras/${c.id}`} className="surface lift flex min-h-16 items-center gap-3 rounded-xl px-4 py-3">
                          <Dot tone={s.tone} />
                          <span className="sr-only">{s.label}:</span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium">{c.name}</span>
                            <span className="block truncate text-xs text-muted tabular">
                              {[main?.encoding, main?.width && `${main.width}×${main.height}`, c.playbackAvailable ? 'Recordings' : 'Live only'].filter(Boolean).join(' · ')}
                            </span>
                          </span>
                          <Icon name="chevronRight" className="size-4 text-faint" />
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </section>
            </div>

            <aside className="min-w-0 space-y-6">
              <section aria-labelledby="ov-jump">
                <h2 id="ov-jump" className="mb-3 text-lg font-semibold tracking-tight">Jump to</h2>
                <ul className="grid grid-cols-2 gap-3">
                  {[
                    { to: '/live', label: 'Live wall', icon: 'live' },
                    { to: '/playback', label: 'Playback', icon: 'playback' },
                    { to: '/alerts', label: 'Alerts', icon: 'bell' },
                    { to: '/rules', label: 'Alert rules', icon: 'rules' },
                  ].map((j) => (
                    <li key={j.to}>
                      <Link to={j.to}>
                        <GlassCard interactive className="flex min-h-16 items-center gap-3 px-4 py-3">
                          <Icon name={j.icon} className="size-5 text-accent" />
                          <span className="text-sm font-medium">{j.label}</span>
                        </GlassCard>
                      </Link>
                    </li>
                  ))}
                </ul>
                <p className="mt-3 text-xs text-faint">Press Ctrl+K or Cmd+K to reach anything.</p>
              </section>

              {admin && (
                <section aria-labelledby="ov-dev">
                  <h2 id="ov-dev" className="mb-3 text-lg font-semibold tracking-tight">Devices</h2>
                  {devList.length ? (
                    <Panel flush>
                      <ul className="divide-y divide-line">
                        {devList.map((d) => (
                          <li key={d.id}>
                            <Link to={`/devices/${d.id}`} className="flex min-h-12 items-center gap-2.5 px-4 py-2.5 hover:bg-white/[0.035]">
                              <Dot tone={(DEVICE_STATUS[d.status] ?? DEVICE_STATUS.unknown!).tone} />
                              <span className="sr-only">{(DEVICE_STATUS[d.status] ?? DEVICE_STATUS.unknown!).label}:</span>
                              <span className="min-w-0 flex-1 truncate">{d.name}</span>
                              <Tag>{KIND_LABEL[d.kind] ?? d.kind}</Tag>
                            </Link>
                          </li>
                        ))}
                      </ul>
                    </Panel>
                  ) : (
                    <p className="surface rounded-xl px-4 py-4 text-sm text-muted">No devices added yet.</p>
                  )}
                </section>
              )}
            </aside>
          </div>
        </div>
      )}
    </div>
  );
}

function RecentAlert({ alert: a }: { alert: Alert }) {
  const [failed, setFailed] = useState(false);
  return (
    <Link to={`/alerts/${a.id}`} className="surface lift group block overflow-hidden rounded-xl">
      <div className="relative aspect-video bg-black">
        {a.hasSnapshot && !failed ? (
          <img src={api.alertSnapshotUrl(a.id)} alt={`Still frame from ${a.cameraName ?? 'the recorder'}`} loading="lazy" onError={() => setFailed(true)} className="size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]" />
        ) : (
          <div className="flex size-full items-center justify-center text-faint"><Icon name="image" className="size-7" /></div>
        )}
        <span className="osd-chip absolute left-2 top-2 inline-flex items-center px-2.5 py-1"><SeverityLabel severity={a.severity} className="text-xs font-medium" /></span>
        {a.status === 'new' && <span className="osd-chip absolute right-2 top-2 px-2.5 py-1 text-xs text-accent">New</span>}
      </div>
      <div className="px-4 py-3">
        <div className="line-clamp-1 font-medium">{a.title}</div>
        <div className="mt-0.5 flex flex-wrap gap-x-2 text-sm text-muted">
          <span className="min-w-0 truncate">{a.cameraName ?? 'Recorder'}</span>
          <span aria-hidden>·</span>
          <time dateTime={a.startedAt} title={formatTime(a.startedAt)}>{formatWhen(a.startedAt)}</time>
        </div>
      </div>
    </Link>
  );
}
