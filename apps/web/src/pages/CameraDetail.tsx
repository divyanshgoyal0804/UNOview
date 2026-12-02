import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { api } from '../lib/api';
import { Icon } from '../components/icons';
import { useAuth } from '../lib/auth';
import { Button, ErrorNote, Field, Input, linkCls, Loading, PageHeader, Panel, resolution, Segmented, Select, StatusLabel, useData } from '../components/ui';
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
  if (error || !data) return <div className="p-4 sm:p-6"><ErrorNote error={error} /></div>;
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
    <div>
      <PageHeader
        title={c.name}
        description={`${c.deviceName}${c.deviceKind === 'nvr' ? `, channel ${c.channel}` : ''}`}
        actions={
          <>
            {c.playbackAvailable && <Link to={`/playback?camera=${c.id}`} className={linkCls}>Review recordings</Link>}
            {admin && <Link to={`/devices/${c.deviceId}`} className={linkCls}>Open device</Link>}
          </>
        }
      />
      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 p-4 sm:p-6 xl:grid-cols-[minmax(0,3fr)_minmax(320px,1fr)]">
        <div className="min-w-0 space-y-3 max-sm:-mx-4">
          {c.enabled ? (
            <VideoTile
              key={stream}
              {...liveUrls(c.id, stream)}
              title={c.name}
              subtitle={stream === 'main' ? 'Main stream' : 'Substream'}
              fullscreenOverlay={c.ptz && c.canPtz ? <PtzOverlay camera={c} /> : undefined}
            />
          ) : (
            <div className="flex aspect-video items-center justify-center bg-[#0a0c0f] text-muted">This camera is disabled.</div>
          )}
          <div className="px-4 sm:px-0">
          <Segmented
            label="Stream"
            value={stream}
            onChange={setStream}
            className="max-sm:flex"
            options={c.streams.map((s) => ({ value: s.role, label: `${s.role === 'main' ? 'Main' : 'Substream'} ${resolution(s.width, s.height)}`.trim() }))}
          />
          </div>
        </div>

        <div className="space-y-6">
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

          {admin && (
            <Panel title="Camera settings">
              <div className="space-y-4">
                <Field label="Name"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
                <label className="flex min-h-11 items-center gap-3 text-sm sm:min-h-0 sm:gap-2">
                  <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} className="size-4" />
                  Show this camera in live and playback views
                </label>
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
                  {saved && <span className="inline-flex items-center gap-1.5 text-sm text-live"><Icon name="check" className="size-4" />Settings saved</span>}
                </div>
              </div>
            </Panel>
          )}
        </div>
      </div>
    </div>
  );
}
