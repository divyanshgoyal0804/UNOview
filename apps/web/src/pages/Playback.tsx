import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { api, type PlaybackState, type SearchResult } from '../lib/api';
import { Icon } from '../components/icons';
import { Button, Dot, Empty, ErrorNote, inputCls, Loading, Notice, Segmented, Select, toolbarSelectCls, useData } from '../components/ui';
import { VideoTile } from '../components/VideoTile';

const DAY = 24 * 3600_000;
const ZOOMS = [
  { label: '24 h', ms: DAY },
  { label: '6 h', ms: 6 * 3600_000 },
  { label: '1 h', ms: 3600_000 },
  { label: '10 min', ms: 10 * 60_000 },
];
const SPEEDS = [0.5, 1, 2, 4, 8];

function startOfLocalDay(d: Date): Date {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

function toDateInput(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const timecode = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

export function PlaybackPage() {
  const [params, setParams] = useSearchParams();
  const cams = useData(() => api.cameras(), []);
  const cameraId = params.get('camera') ?? '';
  // Deep link from an alert: ?camera=<id>&t=<ISO time> opens that day and starts playing at t.
  const [linkedStart] = useState<number | null>(() => {
    const ms = Date.parse(params.get('t') ?? '');
    return Number.isFinite(ms) ? ms : null;
  });
  const pendingStart = useRef<number | null>(linkedStart);
  const [day, setDay] = useState(() => startOfLocalDay(linkedStart !== null ? new Date(linkedStart) : new Date()));
  const [search, setSearch] = useState<SearchResult | null>(null);
  const [searchError, setSearchError] = useState<unknown>(null);
  const [searching, setSearching] = useState(false);
  const [pb, setPb] = useState<PlaybackState | null>(null);
  const [pbError, setPbError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [zoom, setZoom] = useState(DAY);
  const [nowTick, setNowTick] = useState(Date.now());
  const pbRef = useRef<PlaybackState | null>(null);
  pbRef.current = pb;

  const playable = (cams.data?.cameras ?? []).filter((c) => c.enabled);
  const camera = playable.find((c) => c.id === cameraId);

  // Stop the server session when leaving or switching camera.
  useEffect(
    () => () => {
      if (pbRef.current) void api.stopPlayback(pbRef.current.id).catch(() => undefined);
    },
    [cameraId],
  );

  const runSearch = useCallback(async () => {
    if (!camera?.playbackAvailable) return;
    setSearching(true);
    setSearchError(null);
    try {
      setSearch(await api.recordings(camera.id, day, new Date(day.getTime() + DAY)));
    } catch (e) {
      setSearch(null);
      setSearchError(e);
    } finally {
      setSearching(false);
    }
  }, [camera?.id, camera?.playbackAvailable, day]);

  useEffect(() => {
    setPb(null);
    setSearch(null);
    void runSearch();
  }, [runSearch]);

  // Server state every 2 s; local interpolation every 250 ms for a smooth playhead.
  useEffect(() => {
    if (!pb || pb.state === 'stopped') return;
    const poll = window.setInterval(() => {
      void api
        .playback(pb.id)
        .then((r) => setPb(r.playback))
        .catch(() => undefined);
    }, 2000);
    const tick = window.setInterval(() => setNowTick(Date.now()), 250);
    return () => {
      window.clearInterval(poll);
      window.clearInterval(tick);
    };
  }, [pb?.id, pb?.state]);

  const [lastSync, setLastSync] = useState(Date.now());
  useEffect(() => setLastSync(Date.now()), [pb?.position, pb?.generation]);
  const positionMs = useMemo(() => {
    if (!pb) return null;
    const base = Date.parse(pb.position);
    if (pb.state !== 'playing' || !pb.ready) return base;
    return base + (nowTick - lastSync) * pb.scale;
  }, [pb, nowTick, lastSync]);

  const act = async (fn: () => Promise<{ playback: PlaybackState }>) => {
    setBusy(true);
    setPbError(null);
    try {
      setPb((await fn()).playback);
    } catch (e) {
      setPbError(e);
    } finally {
      setBusy(false);
    }
  };

  const playAt = (ms: number) => {
    if (!camera) return;
    if (pb) void act(() => api.seek(pb.id, new Date(ms)));
    else void act(() => api.startPlayback(camera.id, new Date(ms)));
  };

  useEffect(() => {
    if (pendingStart.current === null || !camera?.playbackAvailable || !search || searching || pb) return;
    const at = pendingStart.current;
    pendingStart.current = null;
    playAt(at);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search, searching, camera?.playbackAvailable]);

  const segments = search?.segments ?? [];
  const firstSegment = segments[0];

  // Timeline window: whole day at 24 h; otherwise centred on the playhead.
  const windowStart = useMemo(() => {
    if (zoom === DAY) return day.getTime();
    const centre = positionMs ?? (firstSegment ? Date.parse(firstSegment.start) : day.getTime() + DAY / 2);
    return Math.min(Math.max(day.getTime(), centre - zoom / 2), day.getTime() + DAY - zoom);
  }, [zoom, day, positionMs, firstSegment]);

  if (cams.loading) return <Loading label="Loading cameras" />;
  if (cams.error) return <div className="p-4 sm:p-6"><ErrorNote error={cams.error} /></div>;

  return (
    <div className="flex min-h-full flex-col lg:h-full lg:min-h-0">
      <div className="grid grid-cols-2 items-end gap-3 border-b border-line bg-panel px-3 py-3 sm:flex sm:flex-wrap sm:px-4">
        <label className="col-span-2 sm:col-span-1 sm:min-w-56">
          <span className="mb-1.5 block text-sm font-medium text-muted">Camera</span>
          <Select value={cameraId} onChange={(e) => {
              pendingStart.current = null;
              setParams(e.target.value ? { camera: e.target.value } : {});
            }}>
            <option value="">Choose a camera</option>
            {playable.map((c) => (
              <option key={c.id} value={c.id} disabled={!c.playbackAvailable}>
                {c.name}
                {c.playbackAvailable ? '' : ' (no recording access)'}
              </option>
            ))}
          </Select>
        </label>
        <label>
          <span className="mb-1.5 block text-sm font-medium text-muted">Day</span>
          <input
            type="date"
            value={toDateInput(day)}
            max={toDateInput(new Date())}
            onChange={(e) => e.target.value && setDay(startOfLocalDay(new Date(`${e.target.value}T00:00:00`)))}
            className={`${inputCls} sm:w-auto`}
          />
        </label>
        <Button onClick={() => void runSearch()} busy={searching} disabled={!camera?.playbackAvailable}>
          <Icon name="discovery" className="size-4" />
          Search
        </Button>
      </div>

      {!camera ? (
        <Empty icon="playback" title="Choose a camera to review footage">Recorded video is read from the camera or the NVR that records it.</Empty>
      ) : !camera.playbackAvailable ? (
        <Empty icon="playback" title="Recordings are not available for this camera">
          This device does not offer ONVIF recording search and replay. An administrator can assign the NVR that records this camera in the camera settings.
        </Empty>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex aspect-video min-h-0 items-center justify-center bg-black lg:aspect-auto lg:flex-1">
            {pb && pb.state === 'playing' ? (
              <div className="w-full lg:max-w-[min(100%,calc((100dvh-300px)*16/9))]">
                <VideoTile
                  whepUrl={`/api/playback/${pb.id}/whep`}
                  hlsUrl={`/api/playback/${pb.id}/hls/index.m3u8`}
                  connectKey={pb.generation}
                  title={camera.name}
                  subtitle={positionMs ? new Date(positionMs).toLocaleString() : undefined}
                  liveLabel={pb.scale === 1 ? 'Playback' : `Playback ${pb.scale}×`}
                  badge={<span className="osd-chip inline-flex items-center gap-1.5 px-2 py-1"><Dot tone="rec" />Recorded</span>}
                />
              </div>
            ) : (
              <p className="px-6 text-center text-muted">
                {pb?.state === 'paused'
                  ? 'Paused. Resume to continue from the same moment.'
                  : searching
                    ? 'Searching the device for recordings…'
                    : segments.length
                      ? 'Click the timeline to start playback at that time.'
                      : search
                        ? 'No recordings on this day.'
                        : ''}
              </p>
            )}
          </div>

          <div className="border-t border-line bg-panel px-3 pb-5 pt-4 sm:px-4">
            <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-3">
              <span className="min-w-[8ch] text-3xl font-semibold tracking-tight tabular" aria-live="off">
                {positionMs ? timecode(positionMs) : '--:--:--'}
              </span>
              <div className="flex gap-1.5">
                <Button variant="secondary" disabled={!pb || busy} onClick={() => positionMs && playAt(positionMs - 30_000)} aria-label="Back 30 seconds">
                  <Icon name="rewind" className="size-4" />
                  30 s
                </Button>
                {pb?.state === 'playing' ? (
                  <Button variant="primary" busy={busy} onClick={() => void act(() => api.pause(pb.id))} className="min-w-28">
                    <Icon name="pause" className="size-4" />
                    Pause
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    busy={busy}
                    className="min-w-28"
                    disabled={!pb && !firstSegment}
                    onClick={() => (pb ? void act(() => api.resume(pb.id)) : firstSegment && playAt(Date.parse(firstSegment.start)))}
                  >
                    <Icon name="play" className="size-4" />
                    {pb ? 'Resume' : 'Play'}
                  </Button>
                )}
                <Button variant="secondary" disabled={!pb || busy} onClick={() => positionMs && playAt(positionMs + 30_000)} aria-label="Forward 30 seconds">
                  30 s
                  <Icon name="forward" className="size-4" />
                </Button>
              </div>
              <label className="flex items-center gap-2 text-sm text-muted">
                Speed
                <select
                  value={pb?.scale ?? 1}
                  disabled={!pb?.supportsScale || busy}
                  onChange={(e) => pb && void act(() => api.speed(pb.id, Number(e.target.value)))}
                  title={pb && !pb.supportsScale ? 'This recording source does not support speed control' : undefined}
                  className={toolbarSelectCls}
                >
                  {SPEEDS.map((s) => (
                    <option key={s} value={s}>
                      {s}×
                    </option>
                  ))}
                </select>
              </label>
              <div className="flex-1" />
              <Segmented label="Timeline zoom" value={zoom} onChange={setZoom} options={ZOOMS.map((z) => ({ value: z.ms, label: z.label }))} className="max-sm:w-full" />
            </div>

            <Timeline windowStart={windowStart} windowMs={zoom} segments={segments} position={positionMs} onSeek={playAt} />

            <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted">
              <span className="inline-flex items-center gap-1.5"><span className="inline-block h-2 w-4 rounded-[2px] bg-accent/70" /> Recorded</span>
              <span className="inline-flex items-center gap-1.5"><span className="inline-block h-3 w-0.5 bg-ink" /> Playing now</span>
              {segments.some((s) => s.precision === 'coarse') && (
                <span className="inline-flex items-center gap-1.5">
                  <span className="inline-block h-2 w-4 bg-[repeating-linear-gradient(135deg,#8e9dffaa_0_3px,transparent_3px_6px)]" /> Approximate (device reports only the recording span)
                </span>
              )}
              {pb?.sourceKind === 'vendor-rtsp' && <span>Using the vendor playback URL (ONVIF replay not available)</span>}
            </div>
            {search?.notes.map((n) => (
              <Notice key={n} className="mt-3">{n}</Notice>
            ))}
            <ErrorNote error={searchError ?? pbError ?? (pb?.error ? new Error(`Recorder connection: ${pb.error}`) : null)} className="mt-3" />
          </div>
        </div>
      )}
    </div>
  );
}

function Timeline({ windowStart, windowMs, segments, position, onSeek }: { windowStart: number; windowMs: number; segments: SearchResult['segments']; position: number | null; onSeek: (ms: number) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const end = windowStart + windowMs;
  const pct = (ms: number) => ((ms - windowStart) / windowMs) * 100;
  const atX = (clientX: number) => {
    const r = ref.current!.getBoundingClientRect();
    return windowStart + ((clientX - r.left) / r.width) * windowMs;
  };

  // Tick spacing adapts to zoom.
  const step = windowMs >= DAY ? 3600_000 : windowMs >= 6 * 3600_000 ? 30 * 60_000 : windowMs >= 3600_000 ? 5 * 60_000 : 60_000;
  const labelEvery = windowMs >= DAY ? 3 : windowMs >= 6 * 3600_000 ? 2 : windowMs >= 3600_000 ? 2 : 2;
  // Align ticks to local wall-clock time (e.g. IST is UTC+5:30, so UTC-aligned hours would land on :30).
  const localMidnight = startOfLocalDay(new Date(windowStart)).getTime();
  const ticks: number[] = [];
  for (let t = localMidnight + Math.ceil((windowStart - localMidnight) / step) * step; t <= end; t += step) ticks.push(t);

  const onKey = (e: React.KeyboardEvent) => {
    if (position === null) return;
    const delta = e.shiftKey ? 5 * 60_000 : 10_000;
    if (e.key === 'ArrowLeft') onSeek(position - delta);
    if (e.key === 'ArrowRight') onSeek(position + delta);
  };

  return (
    <div
      ref={ref}
      role="slider"
      tabIndex={0}
      aria-label="Recording timeline"
      aria-valuemin={windowStart}
      aria-valuemax={end}
      aria-valuenow={position ?? windowStart}
      aria-valuetext={position ? new Date(position).toLocaleString() : 'not playing'}
      onKeyDown={onKey}
      onMouseMove={(e) => setHover(atX(e.clientX))}
      onMouseLeave={() => setHover(null)}
      onClick={(e) => onSeek(atX(e.clientX))}
      className="relative h-20 cursor-crosshair select-none overflow-hidden rounded-md border border-line bg-canvas sm:h-16"
    >
      {/* recorded spans */}
      <div className="absolute inset-x-0 top-7 h-6 sm:top-6 sm:h-5">
        {segments.map((s) => {
          const a = Math.max(Date.parse(s.start), windowStart);
          const b = Math.min(Date.parse(s.end), end);
          if (b <= a) return null;
          return (
            <div
              key={`${s.recordingToken}-${s.start}`}
              className={`absolute inset-y-0 ${s.precision === 'exact' ? 'bg-accent/70' : 'bg-[repeating-linear-gradient(135deg,#8e9dffaa_0_3px,transparent_3px_6px)]'}`}
              style={{ left: `${pct(a)}%`, width: `${Math.max(0.15, pct(b) - pct(a))}%` }}
            />
          );
        })}
      </div>
      {/* ruler */}
      {ticks.map((t) => {
        const idx = Math.round((t - localMidnight) / step);
        const major = idx % labelEvery === 0;
        // Narrow screens only have room for every other label.
        const roomy = idx % (labelEvery * 2) === 0;
        return (
          <div key={t} className="absolute top-0 h-full" style={{ left: `${pct(t)}%` }}>
            <div className={`w-px ${major ? 'h-3 bg-line-strong' : 'h-1.5 bg-line'}`} />
            {major && <span className={`absolute top-3 text-[11px] text-faint tabular ${roomy ? '' : 'max-sm:hidden'} ${t <= windowStart ? 'translate-x-0.5' : t >= end ? '-translate-x-[calc(100%+2px)]' : '-translate-x-1/2'}`}>{new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })}</span>}
          </div>
        );
      })}
      {/* hover readout */}
      {hover !== null && (
        <div className="pointer-events-none absolute bottom-0 top-0 w-px bg-ink/30" style={{ left: `${pct(hover)}%` }}>
          <span className="absolute bottom-0.5 left-1 whitespace-nowrap rounded-sm bg-raised px-1 text-[10px] tabular">{timecode(hover)}</span>
        </div>
      )}
      {/* playhead */}
      {position !== null && position >= windowStart && position <= end && (
        <div className="pointer-events-none absolute inset-y-0 w-0.5 bg-ink shadow-[0_0_0_1px_rgb(0_0_0/0.5)]" style={{ left: `${pct(position)}%` }}>
          <div className="absolute -top-0.5 -left-[3px] size-2 rotate-45 bg-ink" />
        </div>
      )}
    </div>
  );
}
