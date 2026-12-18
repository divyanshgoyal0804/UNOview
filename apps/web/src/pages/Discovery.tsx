import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, type DeviceProtocol, type DiscoveredDevice, type DiscoveryResult } from '../lib/api';
import { Icon } from '../components/icons';
import { Dialog } from '../components/wfui';
import { Button, Empty, ErrorNote, Field, Input, linkCls, Notice, PageHeader, Select, Skeleton, Tag, Toolbar, ToolbarSpacer, useData } from '../components/ui';

export function DiscoveryPage() {
  const sites = useData(() => api.sites(), []);
  const [siteId, setSiteId] = useState('00000000-0000-0000-0000-000000000001');
  const [timeoutMs, setTimeoutMs] = useState(4000);
  const [sweep, setSweep] = useState('');
  const [result, setResult] = useState<DiscoveryResult | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState<DiscoveredDevice | 'manual' | null>(null);

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      setResult(await api.discover({ siteId, timeoutMs, ...(sweep.trim() && { sweep: sweep.trim() }) }));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const failedIfaces = result?.interfaces.filter((i) => i.status === 'error') ?? [];

  return (
    <div>
      <PageHeader
        title="Device discovery"
        description="Finds ONVIF cameras, NVRs and DVRs on the site's network. Recorders without ONVIF can be added by address."
        actions={
          <Button variant="secondary" onClick={() => setAdding('manual')}>
            <Icon name="plus" className="size-4" />
            Add by address
          </Button>
        }
      />
      <div className="space-y-6 px-4 pb-8 sm:px-8">
        <Toolbar className="items-end">
          <label className="min-w-48">
            <span className="mb-1 block text-xs font-medium text-muted">Site</span>
            <Select value={siteId} onChange={(e) => setSiteId(e.target.value)}>
              {(sites.data?.sites ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                  {s.mode === 'edge' ? (s.agent?.online ? ' (edge agent online)' : ' (edge agent offline)') : ''}
                </option>
              ))}
            </Select>
          </label>
          <label>
            <span className="mb-1 block text-xs font-medium text-muted">Listen for</span>
            <Select value={timeoutMs} onChange={(e) => setTimeoutMs(Number(e.target.value))}>
              <option value={2000}>2 seconds</option>
              <option value={4000}>4 seconds</option>
              <option value={8000}>8 seconds</option>
            </Select>
          </label>
          <label className="sm:min-w-56">
            <span className="mb-1 block text-xs font-medium text-muted">Also probe subnet (optional)</span>
            <Input value={sweep} onChange={(e) => setSweep(e.target.value)} placeholder="192.168.1.0/24" />
          </label>
          <ToolbarSpacer />
          <Button variant="primary" busy={busy} onClick={() => void run()} className="max-sm:w-full">
            <Icon name="discovery" className="size-4" />
            {busy ? 'Searching' : 'Search network'}
          </Button>
        </Toolbar>
        <p className="max-w-3xl text-xs text-muted">
          Multicast discovery only reaches devices on the same network segment. For cameras across VLANs or a VPN, enter their subnet so each address is probed directly.
        </p>

        <ErrorNote error={error} />

        {busy && !result && (
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3" role="status" aria-label="Searching the network">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-32 rounded-xl" />
            ))}
          </div>
        )}

        {!result && !busy && !error && (
          <Empty icon="discovery" title="Find cameras on your network" action={<Button variant="primary" onClick={() => void run()}>Search network</Button>}>
            UNOview listens for ONVIF devices on this site. Recorders without ONVIF can be added by address.
          </Empty>
        )}

        {result && (
          <>
            {failedIfaces.length > 0 && (
              <Notice>
                {failedIfaces.map((i) => (
                  <div key={i.name}>
                    Could not probe on {i.name} ({i.address}): {i.error}
                    {i.error === 'EHOSTUNREACH' && i.name !== 'unicast' ? '. On macOS, allow Local Network access for the app running the server.' : ''}
                  </div>
                ))}
              </Notice>
            )}
            {result.warnings.map((w) => (
              <Notice key={w}>{w}</Notice>
            ))}
            <h2 className="text-lg font-semibold tracking-tight">
              {result.devices.length} {result.devices.length === 1 ? 'device' : 'devices'} found
              <span className="ml-2 text-sm font-normal text-muted tabular">in {(result.stats.durationMs / 1000).toFixed(1)} s</span>
            </h2>
            {result.devices.length === 0 ? (
              <Empty icon="discovery" title="No ONVIF devices answered" action={<Button onClick={() => setAdding('manual')}>Add by address</Button>}>
                Check that ONVIF is enabled on the device (on CP Plus and Dahua firmware it is often off by default) and that this server is on the same network.
              </Empty>
            ) : (
              <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {result.devices.map((d) => {
                  const nvr = d.scopeInfo.types.some((t) => /recorder|nvr|dvr/i.test(t));
                  return (
                    <li key={d.endpointReference} className="surface flex flex-col rounded-xl p-4">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="truncate font-semibold">{d.scopeInfo.name ?? d.scopeInfo.hardware ?? 'Unnamed device'}</div>
                          {d.scopeInfo.hardware && d.scopeInfo.hardware !== d.scopeInfo.name && <div className="truncate text-xs text-muted">{d.scopeInfo.hardware}</div>}
                        </div>
                        <Tag>{nvr ? 'Recorder' : 'Camera'}</Tag>
                      </div>
                      <div className="mt-3 text-sm tabular">
                        {d.xaddrs[0] ? new URL(d.xaddrs[0]).host : <Tag tone="warn">No usable address</Tag>}
                        {d.rejectedXaddrs.length > 0 && <div className="text-xs text-muted">{d.rejectedXaddrs.length} address(es) blocked by network policy</div>}
                      </div>
                      <div className="mt-1 text-xs text-muted">ONVIF profiles: {d.scopeInfo.profiles.join(', ') || 'Not advertised'}</div>
                      <div className="mt-4 flex flex-1 items-end">
                        {d.registeredDeviceId ? (
                          <span className="inline-flex flex-wrap items-center gap-3">
                            <Tag tone="live"><Icon name="check" className="size-3.5" />Added</Tag>
                            <Link to={`/devices/${d.registeredDeviceId}`} className={linkCls}>Open device</Link>
                          </span>
                        ) : (
                          <Button variant="primary" disabled={!d.xaddrs.length} onClick={() => setAdding(d)}>
                            Add device
                          </Button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </>
        )}
      </div>
      {adding && (
        <AddDeviceDialog
          siteId={siteId}
          siteName={sites.data?.sites.find((s) => s.id === siteId)?.name ?? 'Local site'}
          device={adding === 'manual' ? null : adding}
          onClose={() => setAdding(null)}
        />
      )}
    </div>
  );
}

const PROTOCOL_HELP: Record<DeviceProtocol, string> = {
  onvif: 'IP cameras, NVRs and DVRs with ONVIF enabled. Live view, plus recordings where the device supports ONVIF playback.',
  dahua: 'CP Plus, Dahua and other Dahua-platform NVRs, XVRs and DVRs, using their web API. Works without ONVIF. Live view, recording search and playback for every channel.',
  hikvision: 'Hikvision NVRs and DVRs through ISAPI. Works without ONVIF. Live view, recording search and playback for every channel.',
};

/** Discovered CP Plus / Dahua recorders usually refuse ONVIF logins; default them to the vendor API. */
function guessProtocol(device: DiscoveredDevice | null): DeviceProtocol {
  if (!device) return 'onvif';
  const text = `${device.scopes.join(' ')} ${JSON.stringify(device.scopeInfo)}`;
  if (/cp[\s_%-]*plus|aditya|dahua/i.test(text)) return 'dahua';
  if (/hikvision/i.test(text)) return 'hikvision';
  return 'onvif';
}

const looksLikeOnvifAuthFailure = (err: unknown) => /NotAuthorized|rejected credentials/i.test((err as Error | null)?.message ?? '');

function AddDeviceDialog({ siteId, siteName, device, onClose }: { siteId: string; siteName: string; device: DiscoveredDevice | null; onClose: () => void }) {
  const navigate = useNavigate();
  const [protocol, setProtocol] = useState<DeviceProtocol>(() => guessProtocol(device));
  const [address, setAddress] = useState(device?.xaddrs[0] ?? '');
  const [httpPort, setHttpPort] = useState('80');
  const [rtspPort, setRtspPort] = useState('554');
  const [channels, setChannels] = useState('');
  const [name, setName] = useState(device?.scopeInfo.name ?? '');
  const [username, setUsername] = useState('admin');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const raw = address.trim();
      const isUrl = /^https?:\/\//i.test(raw);
      const host = isUrl ? new URL(raw).hostname.replace(/^\[|\]$/g, '') : raw;
      const vendor = protocol !== 'onvif';
      const { device: created } = await api.addDevice({
        siteId,
        protocol,
        ...(isUrl && !vendor ? { deviceServiceUrl: raw } : { host }),
        ...(vendor && httpPort && Number(httpPort) !== 80 && { port: Number(httpPort) }),
        ...(vendor && rtspPort && { rtspPort: Number(rtspPort) }),
        ...(vendor && channels && { channels: Number(channels) }),
        username,
        password,
        ...(name.trim() && { name: name.trim() }),
        ...(device && { endpointReference: device.endpointReference, scopes: device.scopes }),
      });
      navigate(`/devices/${created.id}`);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog title="Add device" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <div>
          <p className="text-sm text-muted">UNOview signs in to the device, reads its channels and streams, and stores the password encrypted.</p>
          <p className="mt-2 text-sm">
            Site: <span className="font-medium">{siteName}</span>
          </p>
        </div>
        <Field label="Connect using" hint={PROTOCOL_HELP[protocol]}>
          <Select value={protocol} onChange={(e) => setProtocol(e.target.value as DeviceProtocol)}>
            <option value="onvif">ONVIF (any brand)</option>
            <option value="dahua">CP Plus / Dahua NVR or DVR (no ONVIF needed)</option>
            <option value="hikvision">Hikvision NVR or DVR (no ONVIF needed)</option>
          </Select>
        </Field>
        <Field label="Address" hint={protocol === 'onvif' ? 'ONVIF device service URL, or just the IP address' : 'IP address of the recorder'}>
          <Input value={address} onChange={(e) => setAddress(e.target.value)} placeholder="192.168.1.108" required />
        </Field>
        {protocol !== 'onvif' && (
          <div className="grid grid-cols-3 gap-3">
            <Field label="Web (HTTP) port"><Input inputMode="numeric" value={httpPort} onChange={(e) => setHttpPort(e.target.value.replace(/\D/g, ''))} /></Field>
            <Field label="RTSP port"><Input inputMode="numeric" value={rtspPort} onChange={(e) => setRtspPort(e.target.value.replace(/\D/g, ''))} /></Field>
            <Field label="Channels" hint="Blank = ask device"><Input inputMode="numeric" value={channels} onChange={(e) => setChannels(e.target.value.replace(/\D/g, ''))} placeholder="Auto" /></Field>
          </div>
        )}
        <Field label="Name" hint="Optional. Defaults to manufacturer and model.">
          <Input value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label={protocol === 'onvif' ? 'ONVIF username' : 'Username'}>
            <Input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" required />
          </Field>
          <Field label="Password">
            <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" required />
          </Field>
        </div>
        <ErrorNote error={error} />
        {protocol === 'onvif' && looksLikeOnvifAuthFailure(error) && (
          <p className="text-sm text-muted">
            The device refused the ONVIF sign-in. CP Plus and Dahua recorders often keep ONVIF users separate from the web login.{' '}
            <button type="button" className="font-medium text-accent underline underline-offset-2" onClick={() => { setProtocol('dahua'); setError(null); }}>
              Try CP Plus / Dahua instead
            </button>
          </p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" busy={busy}>
            {busy ? 'Connecting' : 'Add device'}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
