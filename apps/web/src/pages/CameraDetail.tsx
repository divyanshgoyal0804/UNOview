import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { api } from '../lib/api';
import { Icon } from '../components/icons';
import { useAuth } from '../lib/auth';
import { BUTTON_BASE, Button, ErrorNote, Field, Input, linkCls, Loading, PageHeader, Panel, resolution, Section, Segmented, Select, StatusLabel, Switch, Tag, Toolbar, useData } from '../components/ui';
import { liveUrls, VideoTile } from '../components/VideoTile';
import { PtzControls, PtzOverlay } from '../components/PtzControls';

export function CameraDetailPage() {
  const { id = '' } = useParams();
  const { user } = useAuth();
  const admin = user?.role === 'admin';
  const { data, error, loading, setData } = useData(() => api.camera(id), [id]);
  const devices = useData(() => (admin ? api.devices() : Promise.resolve({ devices: [] })), [admin]);
  const [stream, setStream] = useState<'main' | 'sub'>('main');
  const [form, setForm] = useState({ name: '', enabled: true, playbackDeviceId: '', playbackChannel: '', recordingToken: '', ptzOverride: 'auto' });
  const [saveError, setSaveError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    const c = data?.camera;
    if (c) setForm({ name: c.name, enabled: c.enabled, playbackDeviceId: c.playbackDeviceId ?? '', playbackChannel: c.playbackChannel ? String(c.playbackChannel) : '', recordingToken: c.recordingToken ?? '', ptzOverride: c.ptzOverride === true ? 'on' : c.ptzOverride === false ? 'off' : 'auto' });
  }, [data?.camera]);

  if (loading && !data) return <Loading label="Loading camera" />;
  if (error || !data) return <div className="space-y-3 p-4 sm:p-6"><ErrorNote error={error} /></div>;
  const c = data.camera;
  const nvrs = (devices.data?.devices ?? []).filter((d) => d.id !== c.deviceId && (d.capabilities?.replay || d.adapterId === 'dahua-compatible'));

  const save = async () => {
    setSaving(true);
    setSaveError(null);
    setSaved(false);
    try {
      const r = await api.updateCamera(c.id, {
        name: form.name,
        enabled: form.enabled,
        playbackDeviceId: form.playbackDeviceId || null,
        playbackChannel: form.playbackChannel ? Number(form.playbackChannel) : null,
        recordingToken: form.recordingToken.trim() || null,
        ptzOverride: form.ptzOverride === 'on' ? true : form.ptzOverride === 'off' ? false : null,
      });
      setData({ camera: r.camera });
      setSaved(true);
    } catch (e) {
      setSaveError(e);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="pb-8">
      <div className="px-4 pt-4 sm:px-8">
        <Link to="/live" className={linkCls}>
          <Icon name="arrowLeft" className="mr-1.5 size-4" />
          Live view
        </Link>
      </div>
      <PageHeader
        title={c.name}
        description={`${c.deviceName}${c.deviceKind === 'nvr' ? `, channel ${c.channel}` : ''}`}
        actions={
          <>
            <StatusLabel status={c.deviceStatus} />
            {c.playbackAvailable && (
              <Link to={`/playback?camera=${c.id}`} className={`${BUTTON_BASE} ${'bg-white/[0.06] text-ink shadow-[inset_0_0_0_1px_rgb(255_255_255/0.1)] hover:bg-white/[0.11]'}`}>
                <Icon name="playback" className="size-4" />
                Review recordings
              </Link>
            )}
            {admin && <Link to={`/devices/${c.deviceId}`} className={linkCls}>Open device</Link>}
          </>
        }
      />
      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 px-2 sm:px-8 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0 space-y-3">
          <div className="overflow-hidden rounded-2xl bg-black">
            {c.enabled ? (
              <VideoTile
                key={stream}
                {...liveUrls(c.id, stream)}
                title={c.name}
                subtitle={stream === 'main' ? 'Main stream' : 'Substream'}
                fullscreenOverlay={c.ptz && c.canPtz ? <PtzOverlay camera={c} /> : undefined}
              />
            ) : (
              <div className="flex aspect-video flex-col items-center justify-center gap-2 text-muted">
                <Icon name="image" className="size-7 text-faint" />
                This camera is disabled.
              </div>
            )}
          </div>
          <Toolbar>
            <Segmented
              label="Stream"
              value={stream}
              onChange={setStream}
              className="max-sm:flex max-sm:w-full"
              options={c.streams.map((s) => ({ value: s.role, label: `${s.role === 'main' ? 'Main' : 'Substream'} ${resolution(s.width, s.height)}`.trim() }))}
            />
          </Toolbar>
        </div>

        <div className="space-y-4 px-2 sm:px-0">
          {c.ptz && c.canPtz && c.enabled && (
            <Panel title="PTZ control">
              <PtzControls camera={c} />
            </Panel>
          )}
          <Panel title="Status">
            <dl className="grid grid-cols-[7.5rem_1fr] gap-y-2.5 text-sm">
              <dt className="text-muted">Device</dt>
              <dd><StatusLabel status={c.deviceStatus} /></dd>
              <dt className="text-muted">Model</dt>
              <dd>{[c.manufacturer, c.model].filter(Boolean).join(' ') || '—'}</dd>
              {c.streams.map((s) => (
                <div key={s.role} className="contents">
                  <dt className="text-muted">{s.role === 'main' ? 'Main stream' : 'Substream'}</dt>
                  <dd className="tabular">{[s.encoding, resolution(s.width, s.height), s.frameRate && `${s.frameRate} fps`].filter(Boolean).join(', ') || '—'}</dd>
                </div>
              ))}
              <dt className="text-muted">PTZ</dt>
              <dd>{c.ptz ? (c.canPtz ? 'Available' : 'Supported (no control permission)') : 'No'}</dd>
              <dt className="text-muted">Recordings</dt>
              <dd>{c.playbackAvailable ? (c.playbackDeviceId ? 'From assigned recorder' : 'From this device') : 'Not available'}</dd>
            </dl>
          </Panel>
        </div>
      </div>

      {admin && (
        <div className="mt-10 px-4 sm:px-8">
          <Section layout="split" title="Camera settings" description="Name, visibility, and where recordings and PTZ come from.">
            <Panel>
              <div className="max-w-xl space-y-4">
                <Field label="Name"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div className="text-sm font-medium">Show in live and playback</div>
                    <div className="text-xs text-muted">Turn off to hide this camera from every view.</div>
                  </div>
                  <Switch checked={form.enabled} onChange={(v) => setForm({ ...form, enabled: v })} label="Show this camera in live and playback views" />
                </div>
                <Field label="Recorder for playback" hint="Use when an NVR records this camera, so footage comes from the NVR while live video comes from the camera.">
                  <Select value={form.playbackDeviceId} onChange={(e) => setForm({ ...form, playbackDeviceId: e.target.value })}>
                    <option value="">This device</option>
                    {nvrs.map((d) => (
                      <option key={d.id} value={d.id}>{d.name}</option>
                    ))}
                  </Select>
                </Field>
                {form.playbackDeviceId && (
                  <Field label="Channel on the recorder">
                    <Input type="number" min={1} value={form.playbackChannel} onChange={(e) => setForm({ ...form, playbackChannel: e.target.value })} />
                  </Field>
                )}
                <Field label="Recording token" hint="Optional. Pins the ONVIF recording when automatic channel matching picks the wrong one.">
                  <Input value={form.recordingToken} onChange={(e) => setForm({ ...form, recordingToken: e.target.value })} />
                </Field>
                <Field label="PTZ" hint="Automatic uses what the device reports. Force on for PTZ cameras behind an NVR that does not report it.">
                  <Select value={form.ptzOverride} onChange={(e) => setForm({ ...form, ptzOverride: e.target.value })}>
                    <option value="auto">Automatic</option>
                    <option value="on">Always on</option>
                    <option value="off">Disabled</option>
                  </Select>
                </Field>
                <ErrorNote error={saveError} />
                <div className="flex items-center gap-3">
                  <Button variant="primary" busy={saving} onClick={() => void save()}>Save settings</Button>
                  {saved && <Tag tone="live"><Icon name="check" className="size-3.5" />Saved</Tag>}
                </div>
              </div>
            </Panel>
          </Section>
        </div>
      )}
    </div>
  );
}
