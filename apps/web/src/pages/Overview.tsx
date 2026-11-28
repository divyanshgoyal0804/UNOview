import { Link } from 'react-router';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { DEVICE_STATUS, Dot, Empty, ErrorNote, KIND_LABEL, Loading, PageHeader, useData, usePoll } from '../components/ui';

/** Operational summary: what needs attention first, then everything else. */
export function OverviewPage() {
  const { user } = useAuth();
  const admin = user?.role === 'admin';
  const cams = useData(() => api.cameras(), []);
  const devices = useData(() => (admin ? api.devices() : Promise.resolve({ devices: [] })), [admin]);
  usePoll(() => (cams.refresh(), devices.refresh()), 30_000);

  if (cams.loading) return <Loading />;
  if (cams.error) return <div className="p-6"><ErrorNote error={cams.error} /></div>;
  const cameras = cams.data?.cameras ?? [];
  const problems = cameras.filter((c) => c.deviceStatus !== 'online');
  const devList = devices.data?.devices ?? [];

  return (
    <div>
      <PageHeader
        title="Overview"
        description={cameras.length ? `${cameras.length - problems.length} of ${cameras.length} cameras reachable.` : undefined}
      />
      {!cameras.length ? (
        <Empty title="Nothing is being monitored yet" action={admin ? <Link to="/discovery" className="text-accent hover:underline">Find devices on the network</Link> : undefined}>
          {admin ? 'Discover ONVIF cameras and NVRs, then add them with their credentials.' : 'No cameras have been shared with you yet.'}
        </Empty>
      ) : (
        <div className="grid gap-6 p-6 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
          <section>
            <h2 className="mb-2 text-[13px] font-semibold">Needs attention</h2>
            {problems.length ? (
              <ul className="divide-y divide-line rounded-md border border-line bg-panel">
                {problems.map((c) => {
                  const s = DEVICE_STATUS[c.deviceStatus] ?? DEVICE_STATUS.unknown!;
                  return (
                    <li key={c.id} className="flex items-center gap-3 px-4 py-3">
                      <Dot tone={s.tone} />
                      <span className="flex-1 truncate">{c.name}</span>
                      <span className="text-[13px] text-muted">{s.label}</span>
                      {admin && <Link className="text-[13px] text-accent hover:underline" to={`/devices/${c.deviceId}`}>Open device</Link>}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="rounded-md border border-line bg-panel px-4 py-3 text-muted">All devices answered at their last check.</p>
            )}

            <h2 className="mb-2 mt-6 text-[13px] font-semibold">Cameras</h2>
            <ul className="divide-y divide-line rounded-md border border-line bg-panel">
              {cameras.map((c) => {
                const s = DEVICE_STATUS[c.deviceStatus] ?? DEVICE_STATUS.unknown!;
                const main = c.streams.find((x) => x.role === 'main');
                return (
                  <li key={c.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
                    <Dot tone={s.tone} />
                    <Link to={`/cameras/${c.id}`} className="min-w-0 flex-1 truncate hover:text-accent">
                      {c.name}
                    </Link>
                    <span className="text-xs text-muted tabular">{main ? [main.encoding, main.width && `${main.width}×${main.height}`].filter(Boolean).join(' ') : ''}</span>
                    <span className="w-24 text-right text-xs text-muted">{c.playbackAvailable ? 'Recordings' : 'Live only'}</span>
                  </li>
                );
              })}
            </ul>
          </section>
          {admin && (
            <aside>
              <h2 className="mb-2 text-[13px] font-semibold">Devices</h2>
              <ul className="divide-y divide-line rounded-md border border-line bg-panel">
                {devList.map((d) => (
                  <li key={d.id} className="px-4 py-2.5">
                    <Link to={`/devices/${d.id}`} className="flex items-center gap-2 hover:text-accent">
                      <Dot tone={(DEVICE_STATUS[d.status] ?? DEVICE_STATUS.unknown!).tone} />
                      <span className="flex-1 truncate">{d.name}</span>
                      <span className="text-xs text-muted">{KIND_LABEL[d.kind] ?? d.kind}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </aside>
          )}
        </div>
      )}
    </div>
  );
}
