import { useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, type DeviceProtocol, type DiscoveredDevice, type DiscoveryResult } from '../lib/api';
import { Button, ErrorNote, Field, Input, linkCls, Notice, PageHeader, Panel, Select, useData } from '../components/ui';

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
            Add by address
          </Button>
        }
      />
      <div className="space-y-6 p-4 sm:p-6">
        <div className="grid items-end gap-3 sm:flex sm:flex-wrap">
          <label className="min-w-48">
            <span className="mb-1.5 block text-sm font-medium text-muted">Site</span>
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
            <span className="mb-1.5 block text-sm font-medium text-muted">Listen for</span>
            <Select value={timeoutMs} onChange={(e) => setTimeoutMs(Number(e.target.value))}>
              <option value={2000}>2 seconds</option>
              <option value={4000}>4 seconds</option>
              <option value={8000}>8 seconds</option>
            </Select>
          </label>
          <label className="sm:min-w-56">
            <span className="mb-1.5 block text-sm font-medium text-muted">Also probe subnet (optional)</span>
            <Input value={sweep} onChange={(e) => setSweep(e.target.value)} placeholder="192.168.1.0/24" />
          </label>
          <Button variant="primary" busy={busy} onClick={() => void run()} className="max-sm:w-full">
            {busy ? 'Searching' : 'Search network'}
          </Button>
        </div>
        <p className="max-w-3xl text-xs text-faint">
          Multicast discovery only reaches devices on the same network segment. For cameras across VLANs or a VPN, enter their subnet so each address is probed directly.
        </p>

        <ErrorNote error={error} />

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
            <Panel title={`${result.devices.length} ${result.devices.length === 1 ? 'device' : 'devices'} found in ${(result.stats.durationMs / 1000).toFixed(1)} s`}>
              {result.devices.length === 0 ? (
                <p className="text-muted">
                  No ONVIF devices answered. Check that ONVIF is enabled on the device (on CP Plus and Dahua firmware it is often off by default) and that this server is on the same network.
                </p>
              ) : (
                <>
                <ul className="-m-4 divide-y divide-line sm:hidden">
                  {result.devices.map((d) => (
                    <li key={d.endpointReference} className="space-y-1 p-4">
                      <div className="font-medium">{d.scopeInfo.name ?? d.scopeInfo.hardware ?? 'Unnamed device'}</div>
                      <div className="text-sm text-muted tabular">
                        {d.xaddrs[0] ? new URL(d.xaddrs[0]).host : 'No usable address'} · {d.scopeInfo.types.some((t) => /recorder|nvr|dvr/i.test(t)) ? 'Recorder' : 'Camera'}
                      </div>
                      <div className="pt-2">
                        {d.registeredDeviceId ? (
                          <Link to={`/devices/${d.registeredDeviceId}`} className={linkCls}>Already added</Link>
                        ) : (
                          <Button disabled={!d.xaddrs.length} onClick={() => setAdding(d)}>Add device</Button>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
                <div className="-m-4 hidden overflow-x-auto sm:block">
                  <table className="w-full text-left text-sm">
                    <thead className="text-xs text-muted">
                      <tr className="border-b border-line">
                        <th className="px-4 py-2.5 font-medium">Device</th>
                        <th className="px-4 py-2.5 font-medium">Address</th>
                        <th className="px-4 py-2.5 font-medium">Type</th>
                        <th className="px-4 py-2.5 font-medium">ONVIF profiles</th>
                        <th className="px-4 py-2" />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {result.devices.map((d) => {
                        const nvr = d.scopeInfo.types.some((t) => /recorder|nvr|dvr/i.test(t));
                        return (
                          <tr key={d.endpointReference}>
                            <td className="px-4 py-2.5">
                              <div>{d.scopeInfo.name ?? d.scopeInfo.hardware ?? 'Unnamed device'}</div>
                              {d.scopeInfo.hardware && d.scopeInfo.hardware !== d.scopeInfo.name && <div className="text-xs text-muted">{d.scopeInfo.hardware}</div>}
                            </td>
                            <td className="px-4 py-2.5 tabular">
                              {d.xaddrs[0] ? new URL(d.xaddrs[0]).host : <span className="text-warn">No usable address</span>}
                              {d.rejectedXaddrs.length > 0 && <div className="text-xs text-faint">{d.rejectedXaddrs.length} address(es) blocked by network policy</div>}
                            </td>
                            <td className="px-4 py-2.5 text-muted">{nvr ? 'Recorder' : 'Camera'}</td>
                            <td className="px-4 py-2.5 text-muted">{d.scopeInfo.profiles.join(', ') || 'Not advertised'}</td>
                            <td className="px-4 py-2.5 text-right">
                              {d.registeredDeviceId ? (
                                <Link to={`/devices/${d.registeredDeviceId}`} className={linkCls}>
                                  Already added
                                </Link>
                              ) : (
                                <Button disabled={!d.xaddrs.length} onClick={() => setAdding(d)}>
                                  Add device
                                </Button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                </>
              )}
            </Panel>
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
    <div className="fixed inset-0 z-40 flex items-end justify-center bg-black/65 sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-labelledby="add-title">
      <form onSubmit={submit} className="max-h-full w-full max-w-lg space-y-4 overflow-auto rounded-lg border border-line bg-panel p-5 shadow-2xl">
        <div>
          <h2 id="add-title" className="text-lg font-semibold tracking-tight">Add device</h2>
          <p className="mt-1 text-sm text-muted">UNOview signs in to the device, reads its channels and streams, and stores the password encrypted.</p>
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
        <div className="flex justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" busy={busy}>
            {busy ? 'Connecting' : 'Add device'}
          </Button>
        </div>
      </form>
    </div>
  );
}
