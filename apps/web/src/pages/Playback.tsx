import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import { api, type PlaybackState, type SearchResult } from '../lib/api';
import { Button, Empty, ErrorNote, Loading, Select, useData } from '../components/ui';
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
  const [day, setDay] = useState(() => startOfLocalDay(new Date()));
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

  const segments = search?.segments ?? [];
  const firstSegment = segments[0];

  // Timeline window: whole day at 24 h; otherwise centred on the playhead.
  const windowStart = useMemo(() => {
    if (zoom === DAY) return day.getTime();
    const centre = positionMs ?? (firstSegment ? Date.parse(firstSegment.start) : day.getTime() + DAY / 2);
    return Math.min(Math.max(day.getTime(), centre - zoom / 2), day.getTime() + DAY - zoom);
  }, [zoom, day, positionMs, firstSegment]);

  if (cams.loading) return <Loading label="Loading cameras" />;
  if (cams.error) return <div className="p-6"><ErrorNote error={cams.error} /></div>;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-end gap-3 border-b border-line px-4 py-3">
        <label className="min-w-56">
          <span className="mb-1 block text-xs text-muted">Camera</span>
          <Select value={cameraId} onChange={(e) => setParams(e.target.value ? { camera: e.target.value } : {})}>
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
          <span className="mb-1 block text-xs text-muted">Day</span>
          <input
            type="date"
            value={toDateInput(day)}
            max={toDateInput(new Date())}
            onChange={(e) => e.target.value && setDay(startOfLocalDay(new Date(`${e.target.value}T00:00:00`)))}
            className="h-9 rounded border border-line bg-canvas px-3 text-ink [color-scheme:dark] focus:border-accent focus:outline-none"
          />
        </label>
        <Button onClick={() => void runSearch()} busy={searching} disabled={!camera?.playbackAvailable}>
          Search recordings
        </Button>
      </div>

      {!camera ? (
        <Empty title="Choose a camera to review footage">Recorded video is read from the camera or the NVR that records it.</Empty>
      ) : !camera.playbackAvailable ? (
        <Empty title="Recordings are not available for this camera">
          This device does not offer ONVIF recording search and replay. An administrator can assign the NVR that records this camera in the camera settings.
        </Empty>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1 items-center justify-center bg-black">
            {pb && pb.state === 'playing' ? (
              <div className="w-full max-w-[min(100%,calc((100vh-260px)*16/9))]">
                <VideoTile
                  whepUrl={`/api/playback/${pb.id}/whep`}
                  hlsUrl={`/api/playback/${pb.id}/hls/index.m3u8`}
                  connectKey={pb.generation}
                  title={camera.name}
                  subtitle={positionMs ? new Date(positionMs).toLocaleString() : undefined}
                  liveLabel={pb.scale === 1 ? 'Playback' : `Playback ${pb.scale}×`}
                  badge={<span className="rounded-sm bg-rec/80 px-1.5 py-0.5 text-white">Recorded</span>}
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

          <div className="border-t border-line bg-panel px-4 pb-4 pt-3">
            <div className="mb-3 flex flex-wrap items-center gap-3">
              <span className="min-w-[8ch] text-2xl font-medium tabular" aria-live="off">
                {positionMs ? timecode(positionMs) : '--:--:--'}
              </span>
              <div className="flex gap-1">
                <Button variant="ghost" disabled={!pb || busy} onClick={() => positionMs && playAt(positionMs - 30_000)} aria-label="Back 30 seconds">
                  −30 s
                </Button>
                {pb?.state === 'playing' ? (
                  <Button variant="primary" busy={busy} onClick={() => void act(() => api.pause(pb.id))}>
                    Pause
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    busy={busy}
                    disabled={!pb && !firstSegment}
                    onClick={() => (pb ? void act(() => api.resume(pb.id)) : firstSegment && playAt(Date.parse(firstSegment.start)))}
                  >
                    {pb ? 'Resume' : 'Play'}
                  </Button>
                )}
                <Button variant="ghost" disabled={!pb || busy} onClick={() => positionMs && playAt(positionMs + 30_000)} aria-label="Forward 30 seconds">
                  +30 s
                </Button>
              </div>
              <label className="flex items-center gap-2 text-xs text-muted">
                Speed
                <select
                  value={pb?.scale ?? 1}
                  disabled={!pb?.supportsScale || busy}
                  onChange={(e) => pb && void act(() => api.speed(pb.id, Number(e.target.value)))}
                  title={pb && !pb.supportsScale ? 'This recording source does not support speed control' : undefined}
                  className="h-7 rounded border border-line bg-canvas px-2 text-ink disabled:text-faint"
                >
                  {SPEEDS.map((s) => (
                    <option key={s} value={s}>
                      {s}×
                    </option>
                  ))}
                </select>
              </label>
              <div className="flex-1" />
              <div role="radiogroup" aria-label="Timeline zoom" className="flex rounded border border-line">
                {ZOOMS.map((z) => (
                  <button key={z.ms} role="radio" aria-checked={zoom === z.ms} onClick={() => setZoom(z.ms)} className={`h-7 px-2.5 text-[12px] ${zoom === z.ms ? 'bg-raised text-ink' : 'text-muted hover:text-ink'}`}>
                    {z.label}
                  </button>
                ))}
              </div>
            </div>

            <Timeline windowStart={windowStart} windowMs={zoom} segments={segments} position={positionMs} onSeek={playAt} />

            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-faint">
              <span className="inline-flex items-center gap-1.5"><span className="inline-block h-2 w-4 bg-accent/70" /> Recorded</span>
              {segments.some((s) => s.precision === 'coarse') && (
                <span className="inline-flex items-center gap-1.5">
                  <span className="inline-block h-2 w-4 bg-[repeating-linear-gradient(135deg,#79b4f2aa_0_3px,transparent_3px_6px)]" /> Approximate (device reports only the recording span)
                </span>
              )}
              {pb?.sourceKind === 'vendor-rtsp' && <span>Using the vendor playback URL (ONVIF replay not available)</span>}
            </div>
            {search?.notes.map((n) => (
              <p key={n} className="mt-1 text-xs text-warn">{n}</p>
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
      className="relative h-16 cursor-crosshair select-none rounded border border-line bg-canvas"
    >
      {/* recorded spans */}
      <div className="absolute inset-x-0 top-6 h-5">
        {segments.map((s) => {
          const a = Math.max(Date.parse(s.start), windowStart);
          const b = Math.min(Date.parse(s.end), end);
          if (b <= a) return null;
          return (
            <div
              key={`${s.recordingToken}-${s.start}`}
              className={`absolute inset-y-0 ${s.precision === 'exact' ? 'bg-accent/70' : 'bg-[repeating-linear-gradient(135deg,#79b4f2aa_0_3px,transparent_3px_6px)]'}`}
              style={{ left: `${pct(a)}%`, width: `${Math.max(0.15, pct(b) - pct(a))}%` }}
            />
          );
        })}
      </div>
      {/* ruler */}
      {ticks.map((t) => {
        const major = Math.round((t - localMidnight) / step) % labelEvery === 0;
        return (
          <div key={t} className="absolute top-0 h-full" style={{ left: `${pct(t)}%` }}>
            <div className={`w-px ${major ? 'h-3 bg-line-strong' : 'h-1.5 bg-line'}`} />
            {major && <span className={`absolute top-3 text-[10px] text-faint tabular ${t <= windowStart ? 'translate-x-0.5' : t >= end ? '-translate-x-[calc(100%+2px)]' : '-translate-x-1/2'}`}>{new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })}</span>}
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
        <div className="pointer-events-none absolute -top-1 -bottom-1 w-0.5 bg-rec" style={{ left: `${pct(position)}%` }}>
          <div className="absolute -top-0.5 -left-[3px] size-2 rotate-45 bg-rec" />
        </div>
      )}
    </div>
  );
}
