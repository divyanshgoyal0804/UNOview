import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { api, type Camera } from '../lib/api';
import { useAlerts } from '../lib/alerts';
import { useAuth } from '../lib/auth';
import { usePopover } from '../lib/usePopover';
import { ActivityRail } from '../components/ActivityRail';
import { Icon } from '../components/icons';
import { Button, CountBadge, Dot, DEVICE_STATUS, Empty, ErrorNote, inputCls, linkCls, Loading, Segmented, Tag, Toolbar, toolbarSelectCls, useData, usePoll } from '../components/ui';
import { liveUrls, tileBtn, VideoTile } from '../components/VideoTile';
import { PtzControls, PtzOverlay } from '../components/PtzControls';

const LAYOUTS = [
  { n: 1, label: '1' },
  { n: 4, label: '4' },
  { n: 9, label: '9' },
  { n: 16, label: '16' },
] as const;

type StreamChoice = 'auto' | 'main' | 'sub';
const STORE_KEY = 'unoview.live.v1';
const RAIL_KEY = 'unoview.live.rail';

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

function useMedia(query: string): boolean {
  const [match, setMatch] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const on = () => setMatch(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, [query]);
  return match;
}

/** Height of the filmstrip under a focused tile (kept in one place: the focus tile's size is derived from it). */
const STRIP = '6.4rem';

export function LivePage() {
  const { user } = useAuth();
  const { data, error, loading, refresh } = useData(() => api.cameras(), []);
  // Keep device status current on a wall that runs all day.
  usePoll(refresh, 30_000);
  const { unread } = useAlerts();
  const [saved, setSaved] = useState<Saved>(loadSaved);
  const [selectedSlot, setSelectedSlot] = useState(0);
  const [focusSlot, setFocusSlot] = useState<number | null>(null);
  const [filter, setFilter] = useState('');
  const wallRef = useRef<HTMLDivElement>(null);
  const [wallFullscreen, setWallFullscreen] = useState(false);
  const desktop = useMedia('(min-width: 1024px)');
  const [ptzOpen, setPtzOpen] = useState(() => window.matchMedia('(min-width: 1024px)').matches);
  /** Desktop: the rail beside the video (remembered). Phone: a bottom sheet. */
  const [railOpen, setRailOpen] = useState(() => localStorage.getItem(RAIL_KEY) !== 'closed');
  const [sheetOpen, setSheetOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const pickerBtn = useRef<HTMLButtonElement>(null);
  const pickerPanel = useRef<HTMLDivElement>(null);
  const closePicker = useCallback(() => setPickerOpen(false), []);
  usePopover(pickerOpen, closePicker, pickerBtn, pickerPanel);
  useEffect(() => localStorage.setItem(RAIL_KEY, railOpen ? 'open' : 'closed'), [railOpen]);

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
  // Single view and a focused tile use the main stream; grids and the filmstrip use the substream to save bandwidth/decoder load.
  const streamFor = (c: Camera, big = false): 'main' | 'sub' => {
    const hasSub = c.streams.some((s) => s.role === 'sub');
    if (saved.stream === 'main' || !hasSub) return 'main';
    if (saved.stream === 'sub') return 'sub';
    return saved.layout === 1 || big ? 'main' : 'sub';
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

  const clearSlot = (i: number) => {
    setSaved((s) => {
      const slots = [...s.slots];
      slots[i] = null;
      return { ...s, slots };
    });
    setFocusSlot((f) => (f === i ? null : f));
  };

  const toggleWallFullscreen = () => {
    const el = wallRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void el.requestFullscreen();
  };

  const toggleFocus = (i: number) => {
    setSelectedSlot(i);
    setFocusSlot((f) => (f === i ? null : i));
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
  const focused = focusSlot !== null && saved.layout > 1 && saved.slots[focusSlot] && byId.has(saved.slots[focusSlot]!) ? focusSlot : null;
  const showPtz = Boolean(selectedPtz && ptzOpen);

  const tile = (i: number, variant: 'grid' | 'big' | 'strip') => {
    const id = saved.slots[i];
    const cam = id ? byId.get(id) : undefined;
    if (!cam) {
      return (
        <button
          key={`empty-${i}`}
          onClick={() => setSelectedSlot(i)}
          className={`flex aspect-video flex-col items-center justify-center gap-1 bg-white/[0.025] text-xs text-faint transition-colors hover:bg-white/[0.06] hover:text-muted ${selectedSlot === i ? 'shadow-[inset_0_0_0_2px_var(--color-accent),inset_0_0_32px_-4px_var(--color-glow)] text-accent' : ''}`}
        >
          <Icon name="plus" className="size-5" />
          {selectedSlot === i ? 'Choose a camera' : 'Empty tile'}
        </button>
      );
    }
    const stream = streamFor(cam, variant === 'big');
    const info = cam.streams.find((s) => s.role === stream);
    const camPtz = cam.ptz && cam.canPtz;
    const st = DEVICE_STATUS[cam.deviceStatus] ?? DEVICE_STATUS.unknown!;
    return (
      <VideoTile
        key={`${i}-${cam.id}-${stream}`}
        {...liveUrls(cam.id, stream)}
        title={cam.name}
        subtitle={[stream === 'main' ? 'Main' : 'Sub', info?.encoding, info?.width && info.height ? `${info.width}×${info.height}` : null].filter(Boolean).join(', ')}
        selected={selectedSlot === i}
        onSelect={() => (variant === 'strip' ? toggleFocus(i) : setSelectedSlot(i))}
        {...(variant === 'big' ? { onDoubleClick: () => toggleFocus(i) } : saved.layout > 1 && variant === 'grid' ? { onDoubleClick: () => toggleFocus(i) } : {})}
        fullscreenOverlay={camPtz ? <PtzOverlay camera={cam} /> : undefined}
        badge={
          cam.deviceStatus !== 'online' ? (
            <span className="osd-chip inline-flex items-center gap-1.5 rounded-full px-2.5 py-1">
              <Dot tone={st.tone} />
              {st.label}
            </span>
          ) : undefined
        }
        controls={
          <>
            {saved.layout > 1 && variant !== 'strip' && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  toggleFocus(i);
                }}
                className={tileBtn}
                aria-label={variant === 'big' ? `Back to grid from ${cam.name}` : `Focus ${cam.name}`}
                title={variant === 'big' ? 'Back to grid' : 'Focus this camera'}
              >
                <Icon name={variant === 'big' ? 'grid' : 'focus'} className="size-4" />
              </button>
            )}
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
  };

  const rail = desktop && railOpen;
  const sideCol = desktop && (rail || showPtz);

  return (
    <div className="flex min-h-full flex-col lg:h-full">
      <Toolbar className="m-2 mb-0 shrink-0">
        <Segmented
          label="Layout"
          value={saved.layout}
          options={LAYOUTS.map((l) => ({ value: l.n, label: l.label }))}
          onChange={(n) => {
            setSaved((s) => ({ ...s, layout: n }));
            setSelectedSlot((i) => Math.min(i, n - 1));
            setFocusSlot(null);
          }}
        />

        <div className="relative">
          <Button ref={pickerBtn} variant="secondary" aria-haspopup="dialog" aria-expanded={pickerOpen} onClick={() => setPickerOpen((o) => !o)}>
            <Icon name="live" className="size-4" />
            Cameras
          </Button>
          {pickerOpen && (
            <div ref={pickerPanel} role="dialog" aria-label="Choose a camera" className="glass-strong pop-in absolute left-0 top-full z-40 mt-2 flex max-h-[min(28rem,70vh)] w-[min(22rem,calc(100vw-1rem))] flex-col overflow-hidden rounded-2xl" style={{ transformOrigin: 'top left' }}>
              <div className="border-b border-line p-3">
                <input autoFocus value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter cameras" aria-label="Filter cameras" className={inputCls} />
                <p className="mt-2 text-xs text-faint">Showing in tile {selectedSlot + 1}. Pick a camera to put there.</p>
              </div>
              <ul className="scroll-thin min-h-0 flex-1 overflow-auto p-1.5">
                {visible.map((c) => {
                  const shown = saved.slots.includes(c.id);
                  const st = DEVICE_STATUS[c.deviceStatus] ?? DEVICE_STATUS.unknown!;
                  return (
                    <li key={c.id}>
                      <button
                        onClick={() => assign(c.id)}
                        className={`flex min-h-12 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm hover:bg-white/[0.08] lg:min-h-10 ${shown ? 'text-ink' : 'text-muted'}`}
                      >
                        <Dot tone={st.tone} />
                        <span className="min-w-0 flex-1 truncate">{c.name}</span>
                        {c.deviceStatus !== 'online' && <span className="text-xs text-faint">{st.label}</span>}
                        {shown && <Tag tone="accent">On wall</Tag>}
                      </button>
                    </li>
                  );
                })}
                {!visible.length && <li className="px-3 py-3 text-sm text-faint">No camera matches.</li>}
              </ul>
            </div>
          )}
        </div>

        <label className="flex items-center gap-2 text-sm text-muted">
          <span className="max-sm:sr-only">Stream</span>
          <select value={saved.stream} onChange={(e) => setSaved((s) => ({ ...s, stream: e.target.value as StreamChoice }))} className={toolbarSelectCls}>
            <option value="auto">Automatic</option>
            <option value="main">Main (full quality)</option>
            <option value="sub">Substream (low bandwidth)</option>
          </select>
        </label>

        <div className="flex-1" />

        {focused !== null && (
          <Button variant="ghost" onClick={() => setFocusSlot(null)}>
            <Icon name="grid" className="size-4" />
            <span className="max-sm:hidden">Back to grid</span>
          </Button>
        )}
        {selectedPtz && (
          <Button variant="ghost" aria-pressed={ptzOpen} onClick={() => setPtzOpen((o) => !o)}>
            <Icon name="ptz" className="size-4" />
            <span className="max-sm:hidden">PTZ</span>
          </Button>
        )}
        <Button variant="ghost" onClick={toggleWallFullscreen} className="max-sm:hidden">
          <Icon name="expand" className="size-4" />
          Fullscreen wall
        </Button>
        <Button
          variant={desktop ? (railOpen ? 'secondary' : 'ghost') : sheetOpen ? 'secondary' : 'ghost'}
          aria-pressed={desktop ? railOpen : sheetOpen}
          onClick={() => (desktop ? setRailOpen((o) => !o) : setSheetOpen((o) => !o))}
        >
          <Icon name="rail" className="size-4" />
          <span className="max-sm:hidden">Activity</span>
          <CountBadge count={unread} urgent />
        </Button>
      </Toolbar>

      <div className="flex min-h-0 flex-1 flex-col gap-2 p-2 lg:flex-row">
        <div
          ref={wallRef}
          className="group/wall relative flex min-w-0 flex-col overflow-hidden rounded-2xl bg-black shadow-[0_0_0_1px_rgb(255_255_255/0.08)] lg:min-h-0 lg:flex-1 lg:[container-type:size] [&:fullscreen]:rounded-none [&:fullscreen]:[container-type:size]"
        >
          {focused === null ? (
            <div className="flex w-full flex-1 items-center">
              {/* Largest 16:9 wall that fits both the width and the height of the workspace. */}
              <div
                className="mx-auto grid w-full gap-[2px] lg:w-[min(100cqw,calc(100cqh*16/9))] group-[:fullscreen]/wall:w-[min(100cqw,calc(100cqh*16/9))]"
                style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
              >
                {Array.from({ length: saved.layout }, (_, i) => tile(i, 'grid'))}
              </div>
            </div>
          ) : (
            <div className="flex w-full flex-1 flex-col gap-[2px]">
              <div className="flex flex-1 items-center justify-center">
                <div className="w-full lg:w-[min(100cqw,calc((100cqh-var(--strip))*16/9))] group-[:fullscreen]/wall:w-[min(100cqw,calc((100cqh-var(--strip))*16/9))]" style={{ ['--strip' as string]: STRIP }}>
                  {tile(focused, 'big')}
                </div>
              </div>
              <ul className="scroll-thin flex shrink-0 gap-[2px] overflow-x-auto" style={{ height: STRIP }} aria-label="Other cameras on the wall">
                {Array.from({ length: saved.layout }, (_, i) => i)
                  .filter((i) => i !== focused && saved.slots[i] && byId.has(saved.slots[i]!))
                  .map((i) => (
                    <li key={i} className="h-full w-[11.4rem] shrink-0">{tile(i, 'strip')}</li>
                  ))}
              </ul>
            </div>
          )}
          {wallFullscreen && selectedPtz && <PtzOverlay key={selectedPtz.id} camera={selectedPtz} />}
        </div>

        {/* Phone: PTZ sits under the wall. */}
        {!desktop && showPtz && selectedPtz && (
          <section aria-label={`PTZ controls for ${selectedPtz.name}`} className="glass rounded-2xl p-4">
            <h2 className="mb-3 truncate text-sm font-semibold">PTZ: {selectedPtz.name}</h2>
            <PtzControls key={selectedPtz.id} camera={selectedPtz} />
          </section>
        )}

        {sideCol && (
          <div className="flex min-h-0 w-80 shrink-0 flex-col gap-2 xl:w-[22rem]">
            {showPtz && selectedPtz && (
              <section aria-label={`PTZ controls for ${selectedPtz.name}`} className="glass scroll-thin max-h-[60%] overflow-auto rounded-2xl p-4">
                <h2 className="mb-3 flex items-center gap-2 truncate text-sm font-semibold">
                  <Icon name="ptz" className="size-4 text-muted" />
                  PTZ: {selectedPtz.name}
                </h2>
                <PtzControls key={selectedPtz.id} camera={selectedPtz} />
              </section>
            )}
            {rail && <ActivityRail onClose={() => setRailOpen(false)} className="min-h-0 flex-1" />}
          </div>
        )}
      </div>

      {/* Phone: activity as a bottom sheet above the tab bar. */}
      {!desktop && sheetOpen && (
        <div className="sheet-in fixed inset-x-2 z-30 h-[55vh] max-h-[34rem]" style={{ bottom: 'calc(var(--dock-space) + 0.25rem)' }}>
          <ActivityRail onClose={() => setSheetOpen(false)} className="h-full" />
        </div>
      )}
    </div>
  );
}
