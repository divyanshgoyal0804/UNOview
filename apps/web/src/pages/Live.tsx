import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { api, type Camera } from '../lib/api';
import { useAuth } from '../lib/auth';
import { Button, Dot, DEVICE_STATUS, Empty, ErrorNote, Loading, useData, usePoll } from '../components/ui';
import { liveUrls, VideoTile } from '../components/VideoTile';
import { PtzControls } from '../components/PtzControls';

const LAYOUTS = [
  { n: 1, label: 'Single' },
  { n: 4, label: '2 × 2' },
  { n: 9, label: '3 × 3' },
  { n: 16, label: '4 × 4' },
] as const;

type StreamChoice = 'auto' | 'main' | 'sub';
const STORE_KEY = 'unoview.live.v1';

interface Saved {
  layout: number;
  slots: (string | null)[];
  stream: StreamChoice;
}

function loadSaved(): Saved {
  try {
    const v = JSON.parse(localStorage.getItem(STORE_KEY) ?? '') as Saved;
    if (LAYOUTS.some((l) => l.n === v.layout) && Array.isArray(v.slots)) return v;
  } catch {
    /* default */
  }
  return { layout: 4, slots: [], stream: 'auto' };
}

export function LivePage() {
  const { user } = useAuth();
  const { data, error, loading, refresh } = useData(() => api.cameras(), []);
  // Keep device status current on a wall that runs all day.
  usePoll(refresh, 30_000);
  const [saved, setSaved] = useState<Saved>(loadSaved);
  const [selectedSlot, setSelectedSlot] = useState(0);
  const [filter, setFilter] = useState('');
  const wallRef = useRef<HTMLDivElement>(null);

  const cameras = data?.cameras.filter((c) => c.enabled) ?? [];
  const byId = useMemo(() => new Map(cameras.map((c) => [c.id, c])), [cameras]);

  // First visit: fill the wall with the first cameras.
  useEffect(() => {
    if (!data) return;
    setSaved((s) => {
      const valid = s.slots.map((id) => (id && byId.has(id) ? id : null));
      if (valid.some(Boolean)) return { ...s, slots: valid };
      return { ...s, slots: cameras.slice(0, s.layout).map((c) => c.id) };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  useEffect(() => localStorage.setItem(STORE_KEY, JSON.stringify(saved)), [saved]);

  const cols = Math.sqrt(saved.layout);
  // Single view uses the main stream; grids use the substream to save bandwidth/decoder load.
  const streamFor = (c: Camera): 'main' | 'sub' => {
    const hasSub = c.streams.some((s) => s.role === 'sub');
    if (saved.stream === 'main' || !hasSub) return 'main';
    if (saved.stream === 'sub') return 'sub';
    return saved.layout === 1 ? 'main' : 'sub';
  };

  const assign = (cameraId: string) => {
    setSaved((s) => {
      const slots = [...s.slots];
      while (slots.length < s.layout) slots.push(null);
      slots[selectedSlot] = cameraId;
      return { ...s, slots };
    });
    setSelectedSlot((i) => Math.min(saved.layout - 1, i + 1));
  };

  const clearSlot = (i: number) =>
    setSaved((s) => {
      const slots = [...s.slots];
      slots[i] = null;
      return { ...s, slots };
    });

  const wallFullscreen = () => {
    const el = wallRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void el.requestFullscreen();
  };

  if (loading) return <Loading label="Loading cameras" />;
  if (error) return <div className="p-6"><ErrorNote error={error} /></div>;
  if (!cameras.length) {
    return (
      <Empty
        title="No cameras to show"
        action={user?.role === 'admin' ? <Link to="/discovery" className="text-accent hover:underline">Find devices on the network</Link> : undefined}
      >
        {user?.role === 'admin' ? 'Add a camera or NVR to start monitoring.' : 'Ask an administrator to give you access to cameras.'}
      </Empty>
    );
  }

  const selectedCam = byId.get(saved.slots[selectedSlot] ?? '');
  const visible = cameras.filter((c) => !filter || `${c.name} ${c.deviceName}`.toLowerCase().includes(filter.toLowerCase()));

  return (
    <div className="flex h-full min-h-0 flex-col lg:flex-row">
      <aside className="flex max-h-56 shrink-0 flex-col border-b border-line bg-panel lg:max-h-none lg:w-64 lg:border-r lg:border-b-0">
        <div className="border-b border-line p-3">
          <input
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter cameras"
            aria-label="Filter cameras"
            className="h-8 w-full rounded border border-line bg-canvas px-2 text-[13px] placeholder:text-faint focus:border-accent focus:outline-none"
          />
          <p className="mt-2 text-xs text-faint">Pick a tile, then a camera to show in it.</p>
        </div>
        <ul className="flex-1 overflow-auto py-1">
          {visible.map((c) => {
            const shown = saved.slots.includes(c.id);
            const st = DEVICE_STATUS[c.deviceStatus] ?? DEVICE_STATUS.unknown!;
            return (
              <li key={c.id}>
                <button
                  onClick={() => assign(c.id)}
                  className={`flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] hover:bg-raised ${shown ? 'text-ink' : 'text-muted'}`}
                >
                  <Dot tone={st.tone} />
                  <span className="min-w-0 flex-1 truncate">{c.name}</span>
                  {shown && <span className="text-[11px] text-accent">On wall</span>}
                </button>
              </li>
            );
          })}
        </ul>
        {selectedCam?.ptz && selectedCam.canPtz && (
          <div className="max-h-[28rem] overflow-auto border-t border-line p-3">
            <h2 className="mb-2 truncate text-[13px] font-semibold">PTZ: {selectedCam.name}</h2>
            <PtzControls key={selectedCam.id} camera={selectedCam} />
          </div>
        )}
      </aside>

      <section className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-2">
          <div role="radiogroup" aria-label="Layout" className="flex rounded border border-line">
            {LAYOUTS.map((l) => (
              <button
                key={l.n}
                role="radio"
                aria-checked={saved.layout === l.n}
                onClick={() => {
                  setSaved((s) => ({ ...s, layout: l.n }));
                  setSelectedSlot((i) => Math.min(i, l.n - 1));
                }}
                className={`h-7 px-3 text-[12px] tabular ${saved.layout === l.n ? 'bg-raised text-ink' : 'text-muted hover:text-ink'}`}
              >
                {l.label}
              </button>
            ))}
          </div>
          <label className="flex items-center gap-2 text-[12px] text-muted">
            Stream
            <select
              value={saved.stream}
              onChange={(e) => setSaved((s) => ({ ...s, stream: e.target.value as StreamChoice }))}
              className="h-7 rounded border border-line bg-canvas px-2 text-ink"
            >
              <option value="auto">Automatic</option>
              <option value="main">Main (full quality)</option>
              <option value="sub">Substream (low bandwidth)</option>
            </select>
          </label>
          <div className="flex-1" />
          <Button variant="ghost" onClick={wallFullscreen}>
            Fullscreen wall
          </Button>
        </div>

        <div ref={wallRef} className="flex min-h-0 flex-1 items-center bg-black p-[2px] [container-type:size]">
          {/* Largest 16:9 wall that fits both the width and the height of the workspace. */}
          <div className="mx-auto grid gap-[2px]" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, width: 'min(100cqw, calc(100cqh * 16 / 9))' }}>
            {Array.from({ length: saved.layout }, (_, i) => {
              const id = saved.slots[i];
              const cam = id ? byId.get(id) : undefined;
              if (!cam) {
                return (
                  <button
                    key={`empty-${i}`}
                    onClick={() => setSelectedSlot(i)}
                    className={`flex aspect-video items-center justify-center bg-[#0d1014] text-xs text-faint outline-offset-[-2px] hover:text-muted ${selectedSlot === i ? 'outline-2 outline-accent' : ''}`}
                  >
                    {selectedSlot === i ? 'Choose a camera from the list' : 'Empty tile'}
                  </button>
                );
              }
              const stream = streamFor(cam);
              const info = cam.streams.find((s) => s.role === stream);
              return (
                <VideoTile
                  key={`${i}-${cam.id}-${stream}`}
                  {...liveUrls(cam.id, stream)}
                  title={cam.name}
                  subtitle={[stream === 'main' ? 'Main' : 'Sub', info?.encoding, info?.width && info.height ? `${info.width}×${info.height}` : null].filter(Boolean).join(', ')}
                  selected={selectedSlot === i}
                  onSelect={() => setSelectedSlot(i)}
                  badge={
                    cam.deviceStatus !== 'online' ? (
                      <span className="rounded-sm bg-rec/80 px-1.5 py-0.5 text-white">{(DEVICE_STATUS[cam.deviceStatus] ?? DEVICE_STATUS.unknown!).label}</span>
                    ) : undefined
                  }
                  controls={
                    <>
                      <Link
                        to={`/playback?camera=${cam.id}`}
                        onClick={(e) => e.stopPropagation()}
                        className="rounded-sm bg-black/60 px-2 py-1 text-[11px] text-white hover:bg-black/80"
                      >
                        Playback
                      </Link>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          clearSlot(i);
                        }}
                        className="rounded-sm bg-black/60 px-2 py-1 text-[11px] text-white hover:bg-black/80"
                      >
                        Remove
                      </button>
                    </>
                  }
                />
              );
            })}
          </div>
        </div>
      </section>
    </div>
  );
}
