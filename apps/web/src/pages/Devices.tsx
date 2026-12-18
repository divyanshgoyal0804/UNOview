import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api } from '../lib/api';
import { Icon } from '../components/icons';
import { Dialog } from '../components/wfui';
import { BUTTON_BASE, Button, Empty, ErrorNote, Field, formatTime, Input, KIND_LABEL, linkCls, Loading, Notice, PageHeader, Panel, PROTOCOL_LABEL, resolution, Skeleton, StatusLabel, Tag, useData, usePoll } from '../components/ui';

const primaryLink = `${BUTTON_BASE} bg-accent text-accent-ink font-semibold hover:bg-accent-strong`;

const recordingsLabel = (d: { capabilities?: { replay?: boolean; vendorApi?: { name: string; playback?: boolean } | null } | null; adapterId?: string | null }) =>
  d.capabilities?.replay ? 'ONVIF' : d.capabilities?.vendorApi?.playback ? PROTOCOL_LABEL[d.capabilities.vendorApi.name === 'dahua-cgi' ? 'dahua' : 'hikvision'] : d.adapterId === 'dahua-compatible' ? 'Dahua API' : 'None';

export function DevicesPage() {
  const { data, error, loading, reload, refresh } = useData(() => api.devices(), []);
  usePoll(refresh, 30_000);
  return (
    <div>
      <PageHeader
        title="Devices"
        description="Cameras and recorders UNOview connects to."
        actions={
          <Link to="/discovery" className={primaryLink}>
            <Icon name="discovery" className="size-4" />
            Find devices
          </Link>
        }
      />
      <div className="space-y-4 px-4 pb-8 sm:px-8">
        {Boolean(error) && (
          <div className="space-y-3">
            <ErrorNote error={error} />
            <Button onClick={reload}>Try again</Button>
          </div>
        )}
        {loading && !data ? (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3" role="status" aria-label="Loading devices">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-36 rounded-xl" />
            ))}
          </div>
        ) : data && !data.devices.length ? (
          <Empty icon="devices" title="No devices yet" action={<Link to="/discovery" className={primaryLink}>Search the network</Link>}>
            Add an ONVIF camera or NVR and its cameras will show up here.
          </Empty>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {data?.devices.map((d) => (
              <li key={d.id}>
                <Link to={`/devices/${d.id}`} className="surface lift block h-full rounded-xl p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="truncate font-semibold">{d.name}</div>
                      <div className="mt-0.5 truncate text-sm text-muted">{[d.manufacturer, d.model].filter(Boolean).join(' ') || KIND_LABEL[d.kind] || d.kind}</div>
                    </div>
                    <Tag>{KIND_LABEL[d.kind] ?? d.kind}</Tag>
                  </div>
                  <div className="mt-3">
                    <StatusLabel status={d.status} />
                  </div>
                  <dl className="mt-3 grid grid-cols-3 gap-2 border-t border-line pt-3 text-sm">
                    <div className="min-w-0">
                      <dt className="text-xs text-muted">Address</dt>
                      <dd className="truncate tabular" title={d.host}>{d.host}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted">Channels</dt>
                      <dd className="tabular">{d.cameraCount}</dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="text-xs text-muted">Recordings</dt>
                      <dd className="truncate">{recordingsLabel(d)}</dd>
                    </div>
                  </dl>
                  <div className="mt-2 text-xs text-faint">Via {PROTOCOL_LABEL[d.protocol] ?? d.protocol}</div>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export function DeviceDetailPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { data, error, loading, reload, refresh } = useData(() => api.device(id), [id]);
  usePoll(refresh, 30_000);
  const cams = useData(() => api.cameras(), [id]);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [credsOpen, setCredsOpen] = useState(false);
  const [connOpen, setConnOpen] = useState(false);

  const run = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    setActionError(null);
    try {
      await fn();
      reload();
      cams.reload();
    } catch (e) {
      setActionError(e);
      reload();
    } finally {
      setBusy(null);
    }
  };

  if (loading && !data) return <Loading label="Loading device" />;
  if (error || !data) return <div className="space-y-3 p-4 sm:p-6"><ErrorNote error={error} /><Button onClick={reload}>Try again</Button></div>;
  const { device: d, profiles } = data;
  const caps = d.capabilities;
  const cameras = (cams.data?.cameras ?? []).filter((c) => c.deviceId === d.id);
  const notes = (d.statusMessage ?? '').split('; ').filter((n) => n && !/^service \w+ not available/.test(n));
  const skewMin = caps?.clockOffsetMs ? Math.round(caps.clockOffsetMs / 60_000) : 0;

  return (
    <div>
      <div className="px-4 pt-4 sm:px-8">
        <Link to="/devices" className={linkCls}>
          <Icon name="arrowLeft" className="mr-1.5 size-4" />
          All devices
        </Link>
      </div>
      <PageHeader
        title={d.name}
        description={[d.manufacturer, d.model, d.firmwareVersion && `firmware ${d.firmwareVersion}`].filter(Boolean).join(', ')}
        actions={
          <>
            <Button busy={busy === 'refresh'} onClick={() => void run('refresh', () => api.refreshDevice(d.id))}>
              Check device again
            </Button>
            <Button onClick={() => setCredsOpen(true)}>Change credentials</Button>
            {d.protocol !== 'onvif' && <Button onClick={() => setConnOpen(true)}>Connection settings</Button>}
            <Button
              variant="danger"
              busy={busy === 'delete'}
              onClick={() => {
                if (window.confirm(`Remove ${d.name}? Its cameras disappear from all views.`)) void run('delete', () => api.deleteDevice(d.id)).then(() => navigate('/devices'));
              }}
            >
              Remove
            </Button>
          </>
        }
      />
      <div className="space-y-6 px-4 pb-8 sm:px-8">
        <ErrorNote error={actionError} />
        {d.status !== 'online' && d.statusMessage && (
          <Notice>{d.statusMessage}</Notice>
        )}
        {d.status === 'online' && notes.length > 0 && (
          <ul className="list-disc space-y-0.5 pl-5 text-sm text-muted">
            {notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        )}
        {Math.abs(skewMin) >= 5 && (
          <Notice>
            The device clock is {Math.abs(skewMin)} minutes {skewMin > 0 ? 'ahead' : 'behind'}. Sign-in still works, but recording times follow the device clock. Enable NTP on the device.
          </Notice>
        )}

        <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-2">
          <Panel title="Identity">
            <dl className="grid grid-cols-[9rem_1fr] gap-y-2 text-sm">
              <dt className="text-muted">Status</dt>
              <dd><StatusLabel status={d.status} /></dd>
              <dt className="text-muted">Type</dt>
              <dd>{d.kind === 'nvr' ? 'Network video recorder (NVR)' : d.kind === 'dvr' ? 'Digital video recorder (DVR / XVR)' : d.kind === 'camera' ? 'IP camera' : d.kind}</dd>
              <dt className="text-muted">Device service</dt>
              <dd className="break-all tabular">{d.deviceServiceUrl}</dd>
              <dt className="text-muted">Serial number</dt>
              <dd className="tabular">{d.serialNumber ?? '—'}</dd>
              <dt className="text-muted">Connected via</dt>
              <dd>
                {d.protocol === 'dahua'
                  ? 'CP Plus / Dahua web API (no ONVIF)'
                  : d.protocol === 'hikvision'
                    ? 'Hikvision ISAPI (no ONVIF)'
                    : d.adapterId === 'dahua-compatible'
                      ? 'ONVIF, with the CP Plus / Dahua API for recordings'
                      : 'ONVIF'}
              </dd>
              <dt className="text-muted">Last answered</dt>
              <dd className="tabular">{d.lastSeenAt ? `${formatTime(d.lastSeenAt)}${d.latencyMs !== null ? `, ${d.latencyMs} ms` : ''}` : '—'}</dd>
              <dt className="text-muted">Signed in as</dt>
              <dd>{d.credentialUsername}</dd>
              <dt className="text-muted">Last checked</dt>
              <dd>{formatTime(d.lastProbeAt)}</dd>
            </dl>
          </Panel>

          <Panel title={d.protocol === 'onvif' ? 'ONVIF services' : 'Integration'}>
            {caps?.vendorApi && d.protocol !== 'onvif' ? (
              <p className="text-sm text-muted">
                This recorder is connected through its {caps.vendorApi.name === 'dahua-cgi' ? 'CP Plus / Dahua' : 'Hikvision'} web API instead of ONVIF:
                live view, recording search and playback for all {caps.videoSourceCount} channels.
              </p>
            ) : caps ? (
              <>
                <p className="mb-3 text-sm text-muted">
                  Profiles implied by the services: {caps.inferredProfiles.join(', ') || 'none'}. This is not a conformance claim.
                </p>
                <ul className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-sm sm:grid-cols-3">
                  {caps.services.map((s) => (
                    <li key={s.name} className={`flex items-center gap-2 ${s.supported ? '' : 'text-faint'}`} title={s.reason ?? s.path}>
                      <Icon name={s.supported ? 'check' : 'minus'} className={`size-4 ${s.supported ? 'text-live' : 'text-faint'}`} />
                      <span className="sr-only">{s.supported ? 'Supported:' : 'Not available:'}</span>
                      {serviceLabel(s.name)}
                      {s.version && <span className="text-xs text-faint tabular">{s.version}</span>}
                    </li>
                  ))}
                </ul>
                {d.recordingSummary && (
                  <p className="mt-3 text-sm text-muted">
                    {d.recordingSummary.numberRecordings} recording(s)
                    {d.recordingSummary.dataFrom && `, from ${formatTime(d.recordingSummary.dataFrom)} to ${formatTime(d.recordingSummary.dataUntil)}`}.
                  </p>
                )}
              </>
            ) : (
              <p className="text-muted">Not identified yet.</p>
            )}
          </Panel>
        </div>

        <Panel title={`Cameras (${cameras.length})`} flush>
          {cameras.length === 0 && <p className="px-4 py-6 text-sm text-muted">No cameras found on this device yet. Check the device again to refresh its channels.</p>}
          <ul className="divide-y divide-line">
            {cameras.map((c) => (
              <li key={c.id} className="flex min-h-12 items-center gap-3 px-4 py-2 text-sm">
                <span className="w-12 text-muted tabular">CH{c.channel}</span>
                <Link to={`/cameras/${c.id}`} className="flex-1 hover:text-accent">{c.name}</Link>
                {!c.enabled && <Tag>Disabled</Tag>}
                <Link to={`/playback?camera=${c.id}`} className={`${linkCls} ${c.playbackAvailable ? '' : 'hidden'}`}>Playback</Link>
              </li>
            ))}
          </ul>
        </Panel>

        <Panel title={`Media profiles (${profiles.length})`} flush>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-muted">
                <tr className="border-b border-line">
                  <th className="px-4 py-2.5 font-medium">Profile</th>
                  <th className="px-4 py-2.5 font-medium">Role</th>
                  <th className="px-4 py-2.5 font-medium">Video</th>
                  <th className="px-4 py-2.5 font-medium">Service</th>
                  <th className="px-4 py-2.5 font-medium">Stream address</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {profiles.map((p) => (
                  <tr key={p.token}>
                    <td className="px-4 py-2">{p.name}</td>
                    <td className="px-4 py-2 text-muted">{p.role === 'main' ? 'Main' : p.role === 'sub' ? 'Substream' : '—'}</td>
                    <td className="px-4 py-2 tabular">{[p.video?.encoding, resolution(p.video?.width, p.video?.height), p.video?.frameRate && `${p.video.frameRate} fps`, p.video?.bitrateKbps && `${p.video.bitrateKbps} kbps`].filter(Boolean).join(', ')}</td>
                    <td className="px-4 py-2 text-muted">{p.mediaService === 'media2' ? 'Media2' : p.mediaService === 'vendor' ? 'Vendor RTSP' : 'Media'}</td>
                    <td className="max-w-md truncate px-4 py-2 text-xs text-muted tabular" title={p.streamUri ?? ''}>{p.streamUri ?? 'Not retrieved'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      </div>
      {connOpen && (
        <ConnectionDialog
          deviceId={d.id}
          rtspPort={d.connectionOptions.rtspPort ?? 554}
          channels={d.connectionOptions.channels ?? null}
          onClose={() => setConnOpen(false)}
          onSaved={() => (setConnOpen(false), reload(), cams.reload())}
        />
      )}
      {credsOpen && <CredentialsDialog deviceId={d.id} username={d.credentialUsername ?? ''} onClose={() => setCredsOpen(false)} onSaved={() => (setCredsOpen(false), reload())} />}
    </div>
  );
}

const SERVICE_LABELS: Record<string, string> = {
  device: 'Device', media: 'Media', media2: 'Media2', ptz: 'PTZ', imaging: 'Imaging', events: 'Events', analytics: 'Analytics',
  deviceIO: 'Device I/O', recording: 'Recording', search: 'Search', replay: 'Replay', receiver: 'Receiver',
};
const serviceLabel = (n: string) => SERVICE_LABELS[n] ?? n;

function CredentialsDialog({ deviceId, username: initial, onClose, onSaved }: { deviceId: string; username: string; onClose: () => void; onSaved: () => void }) {
  const [username, setUsername] = useState(initial);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.setCredentials(deviceId, username, password);
      onSaved();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title="Change credentials" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <p className="text-sm text-muted">The new credentials are tested against the device before they are saved.</p>
        <Field label="ONVIF username"><Input value={username} onChange={(e) => setUsername(e.target.value)} required /></Field>
        <Field label="Password"><Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" required /></Field>
        <ErrorNote error={error} />
        <div className="mt-5 flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" busy={busy}>Test and save</Button>
        </div>
      </form>
    </Dialog>
  );
}

function ConnectionDialog({ deviceId, rtspPort, channels, onClose, onSaved }: { deviceId: string; rtspPort: number; channels: number | null; onClose: () => void; onSaved: () => void }) {
  const [port, setPort] = useState(String(rtspPort));
  const [ch, setCh] = useState(channels ? String(channels) : '');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.updateConnection(deviceId, { rtspPort: port ? Number(port) : null, channels: ch ? Number(ch) : null });
      onSaved();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title="Connection settings" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <p className="text-sm text-muted">Live and recorded video are read from the recorder&apos;s RTSP port. Open streams reconnect with the new settings.</p>
        <Field label="RTSP port" hint="CP Plus / Dahua and Hikvision default to 554"><Input inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} required /></Field>
        <Field label="Channels" hint="Blank = use the number the recorder reports"><Input inputMode="numeric" value={ch} onChange={(e) => setCh(e.target.value.replace(/\D/g, ''))} placeholder="Auto" /></Field>
        <ErrorNote error={error} />
        <div className="mt-5 flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" busy={busy}>Save and reconnect</Button>
        </div>
      </form>
    </Dialog>
  );
}
