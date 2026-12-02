import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { api, type Camera } from '../lib/api';
import { useAuth } from '../lib/auth';
import { Icon } from '../components/icons';
import { Button, Dot, DEVICE_STATUS, Empty, ErrorNote, inputCls, linkCls, Loading, Segmented, toolbarSelectCls, useData, usePoll } from '../components/ui';
import { liveUrls, tileBtn, VideoTile } from '../components/VideoTile';
import { PtzControls, PtzOverlay } from '../components/PtzControls';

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
  // A phone shows one large picture; a desktop starts with a 2 x 2 wall.
  const phone = typeof window !== 'undefined' && window.matchMedia('(max-width: 639px)').matches;
  return { layout: phone ? 1 : 4, slots: [], stream: 'auto' };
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
  const [wallFullscreen, setWallFullscreen] = useState(false);
  const [ptzOpen, setPtzOpen] = useState(() => window.matchMedia('(min-width: 1024px)').matches);

  useEffect(() => {
    const sync = () => setWallFullscreen(document.fullscreenElement === wallRef.current);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);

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

  const toggleWallFullscreen = () => {
    const el = wallRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void el.requestFullscreen();
  };

  if (loading) return <Loading label="Loading cameras" />;
  if (error) return <div className="p-4 sm:p-6"><ErrorNote error={error} /></div>;
  if (!cameras.length) {
    return (
      <Empty
        icon="live"
        title="No cameras to show"
        action={user?.role === 'admin' ? <Link to="/discovery" className={linkCls}>Find devices on the network</Link> : undefined}
      >
        {user?.role === 'admin' ? 'Add a camera or NVR to start monitoring.' : 'Ask an administrator to give you access to cameras.'}
      </Empty>
    );
  }

  const selectedCam = byId.get(saved.slots[selectedSlot] ?? '');
  const selectedPtz = selectedCam?.ptz && selectedCam.canPtz ? selectedCam : undefined;
  const visible = cameras.filter((c) => !filter || `${c.name} ${c.deviceName}`.toLowerCase().includes(filter.toLowerCase()));

  return (
    <div className="flex min-h-full flex-col lg:h-full lg:flex-row">
      {/* On a phone the aside dissolves: wall first, then PTZ, then the camera list. */}
      <aside className="contents lg:flex lg:w-72 lg:shrink-0 lg:flex-col lg:border-r lg:border-line lg:bg-panel">
        <div className="order-3 flex min-h-0 flex-col border-t border-line bg-panel lg:order-none lg:flex-1 lg:border-t-0">
          <div className="border-b border-line p-3">
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter cameras"
              aria-label="Filter cameras"
              className={inputCls}
            />
            <p className="mt-2 text-xs text-faint">Pick a tile, then a camera to show in it.</p>
          </div>
          <ul className="scroll-thin max-h-80 flex-1 overflow-auto py-1 lg:max-h-none">
            {visible.map((c) => {
              const shown = saved.slots.includes(c.id);
              const st = DEVICE_STATUS[c.deviceStatus] ?? DEVICE_STATUS.unknown!;
              return (
                <li key={c.id}>
                  <button
                    onClick={() => assign(c.id)}
                    className={`flex min-h-12 w-full items-center gap-3 px-4 py-2 text-left text-sm hover:bg-raised lg:min-h-10 ${shown ? 'text-ink' : 'text-muted'}`}
                  >
                    <Dot tone={st.tone} />
                    <span className="min-w-0 flex-1 truncate">{c.name}</span>
                    {c.deviceStatus !== 'online' && <span className="text-xs text-faint">{st.label}</span>}
                    {shown && <span className="rounded-sm bg-accent/15 px-1.5 py-0.5 text-xs font-medium text-accent">On wall</span>}
                  </button>
                </li>
              );
            })}
            {!visible.length && <li className="px-4 py-3 text-sm text-faint">No camera matches.</li>}
          </ul>
        </div>
        {selectedPtz && (
          <div className="order-2 border-t border-line bg-panel lg:order-none lg:max-h-[55%] lg:overflow-auto">
            <button
              type="button"
              aria-expanded={ptzOpen}
              onClick={() => setPtzOpen((o) => !o)}
              className="flex min-h-12 w-full items-center gap-2 px-4 text-left text-sm font-semibold"
            >
              <Icon name="ptz" className="size-5 text-muted" />
              <span className="min-w-0 flex-1 truncate">PTZ: {selectedPtz.name}</span>
              <Icon name={ptzOpen ? 'chevronUp' : 'chevronDown'} className="size-4 text-muted" />
            </button>
            {ptzOpen && (
              <div className="p-4 pt-1">
                <PtzControls key={selectedPtz.id} camera={selectedPtz} />
              </div>
            )}
          </div>
        )}
      </aside>

      <section className="order-1 flex min-h-0 min-w-0 flex-col lg:order-none lg:flex-1">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line bg-panel px-3 py-2 sm:px-4">
          <Segmented
            label="Layout"
            value={saved.layout}
            options={LAYOUTS.map((l) => ({ value: l.n, label: l.label }))}
            onChange={(n) => {
              setSaved((s) => ({ ...s, layout: n }));
              setSelectedSlot((i) => Math.min(i, n - 1));
            }}
          />
          <label className="flex items-center gap-2 text-sm text-muted">
            Stream
            <select value={saved.stream} onChange={(e) => setSaved((s) => ({ ...s, stream: e.target.value as StreamChoice }))} className={toolbarSelectCls}>
              <option value="auto">Automatic</option>
              <option value="main">Main (full quality)</option>
              <option value="sub">Substream (low bandwidth)</option>
            </select>
          </label>
          <div className="flex-1" />
          <Button variant="ghost" onClick={toggleWallFullscreen} className="max-sm:hidden">
            <Icon name="expand" className="size-4" />
            Fullscreen wall
          </Button>
        </div>

        <div ref={wallRef} className="group/wall relative flex items-center bg-black p-[2px] lg:min-h-0 lg:flex-1 lg:[container-type:size] [&:fullscreen]:[container-type:size]">
          {/* Largest 16:9 wall that fits both the width and the height of the workspace. */}
          <div
            className="mx-auto grid w-full gap-[2px] lg:w-[min(100cqw,calc(100cqh*16/9))] group-[:fullscreen]/wall:w-[min(100cqw,calc(100cqh*16/9))]"
            style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
          >
            {Array.from({ length: saved.layout }, (_, i) => {
              const id = saved.slots[i];
              const cam = id ? byId.get(id) : undefined;
              if (!cam) {
                return (
                  <button
                    key={`empty-${i}`}
                    onClick={() => setSelectedSlot(i)}
                    className={`flex aspect-video flex-col items-center justify-center gap-1 bg-[#0a0c0f] text-xs text-faint outline-offset-[-2px] hover:text-muted ${selectedSlot === i ? 'outline-2 outline-accent' : ''}`}
                  >
                    <Icon name="plus" className="size-5" />
                    {selectedSlot === i ? 'Choose a camera' : 'Empty tile'}
                  </button>
                );
              }
              const stream = streamFor(cam);
              const info = cam.streams.find((s) => s.role === stream);
              const camPtz = cam.ptz && cam.canPtz;
              return (
                <VideoTile
                  key={`${i}-${cam.id}-${stream}`}
                  {...liveUrls(cam.id, stream)}
                  title={cam.name}
                  subtitle={[stream === 'main' ? 'Main' : 'Sub', info?.encoding, info?.width && info.height ? `${info.width}×${info.height}` : null].filter(Boolean).join(', ')}
                  selected={selectedSlot === i}
                  onSelect={() => setSelectedSlot(i)}
                  fullscreenOverlay={camPtz ? <PtzOverlay camera={cam} /> : undefined}
                  badge={
                    cam.deviceStatus !== 'online' ? (
                      <span className="osd-chip inline-flex items-center gap-1.5 px-2 py-1">
                        <Dot tone={(DEVICE_STATUS[cam.deviceStatus] ?? DEVICE_STATUS.unknown!).tone} />
                        {(DEVICE_STATUS[cam.deviceStatus] ?? DEVICE_STATUS.unknown!).label}
                      </span>
                    ) : undefined
                  }
                  controls={
                    <>
                      <Link to={`/playback?camera=${cam.id}`} onClick={(e) => e.stopPropagation()} className={tileBtn} aria-label={`Playback ${cam.name}`} title="Playback">
                        <Icon name="playback" className="size-4" />
                      </Link>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          clearSlot(i);
                        }}
                        className={tileBtn}
                        aria-label={`Remove ${cam.name} from the wall`}
                        title="Remove from wall"
                      >
                        <Icon name="x" className="size-4" />
                      </button>
                    </>
                  }
                />
              );
            })}
          </div>
          {wallFullscreen && selectedPtz && <PtzOverlay key={selectedPtz.id} camera={selectedPtz} />}
        </div>
      </section>
    </div>
  );
}
