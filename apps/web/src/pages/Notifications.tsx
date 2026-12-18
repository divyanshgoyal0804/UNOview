import { useEffect, useMemo, useState } from 'react';
import { Icon } from '../components/icons';
import { Button, Chip, Dot, ErrorNote, Field, formatWhen, Input, Notice, PageHeader, Panel, Section, Segmented, Select, Skeleton, Switch, Tag, useData } from '../components/ui';
import { api, type NotificationOptions, type NotificationSettings, type Severity } from '../lib/api';
import { currentSubscription, disablePush, enablePush, pushSupport } from '../lib/push';

const browserZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return 'UTC';
  }
};

const useDevicesData = () => useData(() => api.pushDevices(), []);
type DevicesData = ReturnType<typeof useDevicesData>;

export function NotificationsPage() {
  const devices = useDevicesData();
  return (
    <div>
      <PageHeader title="Notifications" description="Get an alert on this phone or computer, even when UNOview is closed." />
      <div className="space-y-10 px-4 pb-8 sm:px-8">
        <Section layout="split" title="Devices" description="Register this phone or computer, and see everything else that gets your alerts.">
          <div className="space-y-4">
            <ThisDevice devices={devices} />
            <Devices devices={devices} />
          </div>
        </Section>
        <Section layout="split" title="What to send" description="Choose which alerts reach you. Applies to every device you registered.">
          <Preferences />
        </Section>
      </div>
    </div>
  );
}

function ThisDevice({ devices }: { devices: DevicesData }) {
  const support = useMemo(pushSupport, []);
  const [endpoint, setEndpoint] = useState<string | null | undefined>(undefined);
  const [permission, setPermission] = useState(support.permission);
  const [busy, setBusy] = useState<'enable' | 'disable' | 'test' | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<string | null>(null);

  useEffect(() => {
    void currentSubscription().then((s) => setEndpoint(s?.endpoint ?? null), () => setEndpoint(null));
  }, []);

  const registered = endpoint ? devices.data?.subscriptions.some((d) => d.endpoint === endpoint) : false;
  const on = Boolean(endpoint && registered && permission === 'granted');

  const run = async (kind: 'enable' | 'disable' | 'test', fn: () => Promise<void>) => {
    setBusy(kind);
    setError(null);
    setResult(null);
    try {
      await fn();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
      if ('Notification' in window) setPermission(Notification.permission);
    }
  };

  const enable = () =>
    run('enable', async () => {
      await enablePush();
      setEndpoint((await currentSubscription())?.endpoint ?? null);
      devices.reload();
    });
  const disable = () =>
    run('disable', async () => {
      await disablePush();
      setEndpoint(null);
      devices.reload();
    });
  const test = () =>
    run('test', async () => {
      const r = await api.pushTest();
      setResult(r.sent ? `Sent to ${r.sent} ${r.sent === 1 ? 'device' : 'devices'}. It should arrive in a few seconds.` : 'No device received it. Turn notifications on first.');
      devices.reload();
    });

  return (
    <Panel>
      {support.needsHomeScreen && (
        <Notice className="mb-4">
          <strong className="font-semibold">On iPhone, add UNOview to the Home Screen first.</strong> In Safari tap Share, then Add to Home Screen, and open UNOview from there. iOS only allows notifications for apps added this way.
        </Notice>
      )}
      {!support.supported && !support.needsHomeScreen && (
        <Notice className="mb-4">This browser cannot receive notifications here. They need a current browser and a secure (https) connection.</Notice>
      )}
      {permission === 'denied' && (
        <Notice className="mb-4">Notifications are blocked for UNOview in this browser. Allow them in the site settings (the lock icon in the address bar), then come back.</Notice>
      )}
      <div className="flex items-center gap-3">
        <span className="mr-auto min-w-0">
          <span className="flex items-center gap-2 font-medium">
            <Dot tone={on ? 'live' : 'idle'} />
            {on ? 'Notifications are on' : 'Notifications are off'}
            <Tag tone="accent">This device</Tag>
          </span>
          <span className="mt-0.5 block text-sm text-muted">{on ? 'This device is registered and will be alerted.' : 'Turn them on to be alerted on this device.'}</span>
        </span>
        {on ? (
          <Button onClick={() => void disable()} busy={busy === 'disable'}>
            Turn off
          </Button>
        ) : (
          <Button variant="primary" onClick={() => void enable()} busy={busy === 'enable'} disabled={!support.supported || support.needsHomeScreen || permission === 'denied'}>
            <Icon name="bell" className="size-4" />
            Turn on
          </Button>
        )}
      </div>
      {on && (
        <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-line pt-4">
          <Button onClick={() => void test()} busy={busy === 'test'}>
            Send a test notification
          </Button>
          {result && <p className="text-sm text-muted" role="status">{result}</p>}
        </div>
      )}
      <ErrorNote error={error ?? devices.error} className="mt-4" />
    </Panel>
  );
}

function Devices({ devices }: { devices: DevicesData }) {
  const [mine, setMine] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    void currentSubscription().then((s) => setMine(s?.endpoint ?? null), () => undefined);
  }, [devices.data]);
  const list = devices.data?.subscriptions ?? [];
  const remove = async (id: string) => {
    setError(null);
    try {
      await api.pushRemoveDevice(id);
      devices.reload();
    } catch (e) {
      setError(e);
    }
  };
  return (
    <Panel title="Registered devices" flush>
      {!list.length ? (
        <p className="px-4 py-4 text-sm text-muted">No devices yet. Turn notifications on from each phone or computer you want alerted on.</p>
      ) : (
        <ul className="divide-y divide-line">
          {list.map((d) => (
            <li key={d.id} className="flex min-h-14 items-center gap-3 px-4 py-2.5">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-white/[0.06] text-muted"><Icon name="phone" className="size-5" /></span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 font-medium">
                  <span className="truncate">{d.label}</span>
                  {d.endpoint === mine && <Tag tone="accent">This device</Tag>}
                </div>
                <div className="text-xs text-muted">
                  {d.lastError ? `Last delivery failed: ${d.lastError}` : d.lastUsedAt ? `Last alert ${formatWhen(d.lastUsedAt)}` : `Added ${formatWhen(d.createdAt)}`}
                </div>
              </div>
              <Button variant="ghost" onClick={() => void remove(d.id)} aria-label={`Remove ${d.label}`}>
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
      <ErrorNote error={error} className="m-4" />
    </Panel>
  );
}

const DEFAULTS: NotificationSettings = { enabled: true, minSeverity: 'warning', siteIds: null, cameraIds: null, quietHours: null };

function Preferences() {
  const { data, error, loading } = useData(() => api.notificationSettings(), []);
  if (loading) return <Panel><div className="space-y-3" role="status" aria-label="Loading preferences"><Skeleton className="h-5 w-1/2" /><Skeleton className="h-9 w-2/3" /><Skeleton className="h-9 w-1/2" /></div></Panel>;
  if (error || !data) return <ErrorNote error={error} />;
  return <PreferencesForm initial={data.settings} options={data.options} />;
}

function PreferencesForm({ initial, options }: { initial: NotificationSettings; options: NotificationOptions }) {
  const [s, setS] = useState<NotificationSettings>(initial);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const patch = (p: Partial<NotificationSettings>) => {
    setS((cur) => ({ ...cur, ...p }));
    setSaved(false);
  };

  const zones = useMemo(() => {
    try {
      return (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? [];
    } catch {
      return [];
    }
  }, []);
  const multiSite = options.sites.length > 1;
  const chosenCameras = s.cameraIds !== null;
  const visibleCameras = options.cameras.filter((c) => !s.siteIds || s.siteIds.includes(c.siteId));

  const toggle = (list: string[] | null, all: string[], id: string): string[] => {
    const cur = list ?? all;
    return cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id];
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const res = await api.saveNotificationSettings(s);
      setS(res.settings);
      setSaved(true);
    } catch (e) {
      setError(e);
    } finally {
      setSaving(false);
    }
  };

  const quiet = s.quietHours;
  return (
    <Panel>
      <div className="space-y-6">
        <div className="flex items-center gap-3">
          <div className="mr-auto">
            <div className="font-medium">Send me notifications</div>
            <div className="text-sm text-muted">Applies to every device you registered.</div>
          </div>
          <Switch checked={s.enabled} onChange={(v) => patch({ enabled: v })} label="Send me notifications" />
        </div>

        <fieldset disabled={!s.enabled} className="space-y-6 disabled:opacity-50">
          <div>
            <div className="mb-1.5 text-sm font-medium text-muted">Alert me for</div>
            <Segmented<Severity>
              label="Minimum severity"
              value={s.minSeverity}
              onChange={(v) => patch({ minSeverity: v })}
              options={[
                { value: 'info', label: 'Everything' },
                { value: 'warning', label: 'Warning and up' },
                { value: 'critical', label: 'Critical only' },
              ]}
              className="w-full sm:w-auto"
            />
          </div>

          {multiSite && (
            <div>
              <div className="mb-1.5 text-sm font-medium text-muted">Sites</div>
              <div className="flex flex-wrap gap-2">
                {options.sites.map((site) => (
                  <Chip
                    key={site.id}
                    selected={!s.siteIds || s.siteIds.includes(site.id)}
                    onClick={() => {
                      const next = toggle(s.siteIds, options.sites.map((x) => x.id), site.id);
                      patch({ siteIds: next.length === options.sites.length ? null : next });
                    }}
                  >
                    {site.name}
                  </Chip>
                ))}
              </div>
            </div>
          )}

          <div>
            <div className="mb-1.5 text-sm font-medium text-muted">Cameras</div>
            <Segmented<'all' | 'some'>
              label="Cameras"
              value={chosenCameras ? 'some' : 'all'}
              onChange={(v) => patch({ cameraIds: v === 'all' ? null : options.cameras.map((c) => c.id) })}
              options={[
                { value: 'all', label: 'All my cameras' },
                { value: 'some', label: 'Choose cameras' },
              ]}
              className="w-full sm:w-auto"
            />
            {chosenCameras && (
              <div className="mt-3 flex flex-wrap gap-2">
                {visibleCameras.map((c) => (
                  <Chip key={c.id} selected={s.cameraIds!.includes(c.id)} onClick={() => patch({ cameraIds: toggle(s.cameraIds, [], c.id) })}>
                    {c.name}
                  </Chip>
                ))}
                {!visibleCameras.length && <p className="text-sm text-muted">No cameras available.</p>}
              </div>
            )}
            {chosenCameras && s.cameraIds!.length === 0 && <p className="mt-2 text-xs text-warn">No camera selected: you will not be alerted for any camera.</p>}
          </div>

          <div>
            <div className="flex items-center gap-3">
              <div className="mr-auto">
                <div className="font-medium">Quiet hours</div>
                <div className="text-sm text-muted">Mute everything except critical alerts.</div>
              </div>
              <Switch
                checked={quiet !== null}
                onChange={(v) => patch({ quietHours: v ? { start: '22:00', end: '07:00', timezone: browserZone() } : null })}
                label="Quiet hours"
              />
            </div>
            {quiet && (
              <div className="mt-3 grid grid-cols-2 gap-3">
                <Field label="From">
                  <Input type="time" value={quiet.start} onChange={(e) => e.target.value && patch({ quietHours: { ...quiet, start: e.target.value } })} />
                </Field>
                <Field label="Until">
                  <Input type="time" value={quiet.end} onChange={(e) => e.target.value && patch({ quietHours: { ...quiet, end: e.target.value } })} />
                </Field>
                <div className="col-span-2">
                  <Field label="Time zone">
                    <Select value={quiet.timezone ?? browserZone()} onChange={(e) => patch({ quietHours: { ...quiet, timezone: e.target.value } })}>
                      {[...new Set([quiet.timezone ?? browserZone(), ...zones])].map((z) => (
                        <option key={z} value={z}>
                          {z}
                        </option>
                      ))}
                    </Select>
                  </Field>
                </div>
                {quiet.start === quiet.end && <p className="col-span-2 text-xs text-warn">From and until must differ.</p>}
              </div>
            )}
          </div>
        </fieldset>

        <ErrorNote error={error} />
        <div className="flex items-center gap-3 border-t border-line pt-4">
          <Button variant="primary" onClick={() => void save()} busy={saving} disabled={Boolean(quiet && quiet.start === quiet.end)}>
            Save preferences
          </Button>
          {saved && <span className="inline-flex items-center gap-1.5 text-sm text-muted" role="status"><Icon name="check" className="size-4 text-live" />Saved</span>}
          <button type="button" className="ml-auto text-sm text-muted hover:text-ink" onClick={() => { setS(DEFAULTS); setSaved(false); }}>
            Reset
          </button>
        </div>
      </div>
    </Panel>
  );
}
