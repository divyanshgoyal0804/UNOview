import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { api, type Camera } from '../lib/api';
import { Icon } from './icons';
import { Button, ErrorNote, inputCls } from './ui';

/** While a control is held, the move is re-sent this often (the server stops the camera ~1.5 s after the last one). */
const KEEPALIVE_MS = 500;

type Vec = { pan: number; tilt: number; zoom: number };

/** `deg` rotates an up-arrow glyph. */
const PAD: { deg: number; aria: string; pan: number; tilt: number }[] = [
  { deg: -45, aria: 'Up left', pan: -1, tilt: 1 },
  { deg: 0, aria: 'Up', pan: 0, tilt: 1 },
  { deg: 45, aria: 'Up right', pan: 1, tilt: 1 },
  { deg: -90, aria: 'Left', pan: -1, tilt: 0 },
  { deg: 0, aria: '', pan: 0, tilt: 0 },
  { deg: 90, aria: 'Right', pan: 1, tilt: 0 },
  { deg: -135, aria: 'Down left', pan: -1, tilt: -1 },
  { deg: 180, aria: 'Down', pan: 0, tilt: -1 },
  { deg: 135, aria: 'Down right', pan: 1, tilt: -1 },
];

const KEYS: Record<string, [number, number]> = { ArrowUp: [0, 1], ArrowDown: [0, -1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };

/** 48px: comfortably above the 44px touch minimum. Press-and-hold, so they must not scroll or select. */
const holdBtn = 'flex size-12 select-none items-center justify-center rounded-full bg-white/[0.06] text-ink touch-none shadow-[inset_0_0_0_1px_rgb(255_255_255/0.1)] transition-[background-color,box-shadow,transform] hover:bg-white/[0.12] active:scale-95 active:bg-accent active:text-accent-ink active:shadow-[0_0_20px_-2px_var(--color-glow)]';

/** PTZ pad: press-and-hold arrows, zoom, speed, focus/iris and presets. Only mount for cameras with `ptz && canPtz`. */
export function PtzControls({ camera }: { camera: Camera }) {
  const id = camera.id;
  const [speed, setSpeed] = useState(5);
  const [error, setError] = useState<unknown>(null);
  const [presets, setPresets] = useState<{ token: string; name: string }[] | null>(null);
  const [presetsError, setPresetsError] = useState<unknown>(null);
  const [newName, setNewName] = useState('');
  const held = useRef<{ timer: number; stop: () => Promise<unknown> } | null>(null);
  const speedRef = useRef(speed);
  speedRef.current = speed;

  const release = useCallback(() => {
    const h = held.current;
    if (!h) return;
    held.current = null;
    window.clearInterval(h.timer);
    h.stop().catch((e) => setError(e));
  }, []);

  /** Start repeating `send` while held; `stop` runs on release. */
  const hold = useCallback(
    (send: () => Promise<unknown>, stop: () => Promise<unknown>) => {
      release();
      const fire = () => send().catch((e) => setError(e));
      setError(null);
      fire();
      held.current = { timer: window.setInterval(fire, KEEPALIVE_MS), stop };
    },
    [release],
  );

  const move = useCallback(
    (pan: number, tilt: number, zoom: number) => {
      const k = speedRef.current / 8;
      const v: Vec = { pan: pan * k, tilt: tilt * k, zoom: zoom * k };
      hold(() => api.ptzMove(id, v), () => api.ptzStop(id));
    },
    [hold, id],
  );

  // Stop on blur, tab hide, and unmount.
  useEffect(() => {
    const onHide = () => document.hidden && release();
    window.addEventListener('blur', release);
    document.addEventListener('visibilitychange', onHide);
    return () => {
      window.removeEventListener('blur', release);
      document.removeEventListener('visibilitychange', onHide);
      release();
    };
  }, [release]);

  const loadPresets = useCallback(() => {
    api.ptzPresets(id).then((r) => setPresets(r.presets), (e) => setPresetsError(e));
  }, [id]);
  useEffect(() => {
    setPresets(null);
    loadPresets();
  }, [loadPresets]);

  const press = (fn: () => void) => ({
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      e.preventDefault();
      e.currentTarget.setPointerCapture?.(e.pointerId);
      fn();
    },
    onPointerUp: release,
    onPointerCancel: release,
    onLostPointerCapture: release,
    onContextMenu: (e: { preventDefault(): void }) => e.preventDefault(),
  });

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const dir = KEYS[e.key];
    if (!dir || e.repeat) return;
    e.preventDefault();
    move(dir[0], dir[1], 0);
  };
  const onKeyUp = (e: KeyboardEvent<HTMLDivElement>) => {
    if (KEYS[e.key]) release();
  };

  const lens = (kind: 'focus' | 'iris', dir: 'near' | 'far' | 'open' | 'close') =>
    hold(
      () => (kind === 'focus' ? api.ptzFocus(id, dir as 'near' | 'far') : api.ptzIris(id, dir as 'open' | 'close')),
      () => (kind === 'focus' ? api.ptzFocus(id, 'stop') : api.ptzIris(id, 'stop')),
    );

  const run = (fn: () => Promise<unknown>, after?: () => void) => fn().then(() => after?.(), (e) => setError(e));

  return (
    <div className="space-y-5" tabIndex={0} onKeyDown={onKeyDown} onKeyUp={onKeyUp} onBlur={release} aria-label="PTZ controls (arrow keys move the camera)">
      <div className="flex items-center justify-center gap-5">
        <div className="glass grid grid-cols-3 gap-1 rounded-[2rem] p-1.5" role="group" aria-label="Direction">
          {PAD.map((b, i) =>
            b.aria ? (
              <button key={i} type="button" aria-label={b.aria} className={holdBtn} {...press(() => move(b.pan, b.tilt, 0))}>
                <svg viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ transform: `rotate(${b.deg}deg)` }} aria-hidden>
                  <path d="M12 19V5M5.5 11.5L12 5l6.5 6.5" />
                </svg>
              </button>
            ) : (
              <span key={i} className="flex size-12 items-center justify-center" aria-hidden>
                <span className="size-2 rounded-full bg-accent/60" />
              </span>
            ),
          )}
        </div>
        <div className="glass flex flex-col items-center gap-1 rounded-full p-1.5" role="group" aria-label="Zoom">
          <button type="button" aria-label="Zoom in" className={holdBtn} {...press(() => move(0, 0, 1))}>
            <Icon name="plus" />
          </button>
          <span className="text-xs text-muted" aria-hidden>Zoom</span>
          <button type="button" aria-label="Zoom out" className={holdBtn} {...press(() => move(0, 0, -1))}>
            <Icon name="minus" />
          </button>
        </div>
      </div>

      <label className="flex min-h-11 items-center gap-3 text-sm text-muted">
        Speed
        <input type="range" min={1} max={8} value={speed} onChange={(e) => setSpeed(Number(e.target.value))} className="h-11 flex-1 accent-[var(--color-accent)]" aria-label="PTZ speed" />
        <span className="tabular w-4 text-right text-ink">{speed}</span>
      </label>

      <div className="grid grid-cols-2 gap-1.5 text-sm" role="group" aria-label="Focus and iris">
        {([['focus', 'near', 'Focus near'], ['focus', 'far', 'Focus far'], ['iris', 'open', 'Iris open'], ['iris', 'close', 'Iris close']] as const).map(([k, d, label]) => (
          <button key={label} type="button" className="h-11 select-none touch-none rounded-full bg-white/[0.06] px-2 text-muted shadow-[inset_0_0_0_1px_rgb(255_255_255/0.1)] transition-[background-color,color,transform] hover:bg-white/[0.12] hover:text-ink active:scale-[0.97] active:bg-accent active:text-accent-ink sm:h-9" {...press(() => lens(k, d))}>
            {label}
          </button>
        ))}
      </div>

      <ErrorNote error={error} />

      <div>
        <h3 className="mb-1.5 text-sm font-semibold">Presets</h3>
        <ErrorNote error={presetsError} className="mb-2" />
        {presets && presets.length === 0 && <p className="text-sm text-faint">No presets saved yet.</p>}
        <ul className="scroll-thin max-h-44 divide-y divide-line overflow-auto text-sm">
          {presets?.map((p) => (
            <li key={p.token} className="flex items-center gap-1">
              <span className="min-w-0 flex-1 truncate">{p.name}</span>
              <Button variant="secondary" className="rounded-full" onClick={() => void run(() => api.ptzGoto(id, p.token))}>Go</Button>
              <Button
                variant="ghost"
                onClick={() => {
                  if (window.confirm(`Delete preset "${p.name}"?`)) void run(() => api.ptzDeletePreset(id, p.token), loadPresets);
                }}
              >
                Delete
              </Button>
            </li>
          ))}
        </ul>
        <form
          className="mt-2 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!newName.trim()) return;
            void run(() => api.ptzSavePreset(id, newName.trim()), () => {
              setNewName('');
              loadPresets();
            });
          }}
        >
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            maxLength={64}
            placeholder="Save current view as…"
            aria-label="New preset name"
            className={`${inputCls} min-w-0 flex-1`}
          />
          <Button type="submit">Save</Button>
        </form>
      </div>
    </div>
  );
}

/**
 * PTZ on top of fullscreen video: a collapsed "PTZ" button that opens the controls.
 * Render inside the element that is fullscreen, otherwise the browser hides it.
 */
export function PtzOverlay({ camera }: { camera: Camera }) {
  const [open, setOpen] = useState(false);
  // The tile double-click and click handlers must not fire from inside the overlay.
  const stop = { onClick: (e: { stopPropagation(): void }) => e.stopPropagation(), onDoubleClick: (e: { stopPropagation(): void }) => e.stopPropagation() };
  return (
    <div className="absolute bottom-16 left-3 z-10 flex max-h-[75%] flex-col items-start gap-2" {...stop}>
      {open && (
        <div className="glass-strong scroll-thin pop-in w-[19rem] max-w-[calc(100vw-1.5rem)] overflow-auto rounded-2xl p-4" role="region" aria-label={`PTZ controls for ${camera.name}`}>
          <PtzControls camera={camera} />
        </div>
      )}
      <button
        type="button"
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen((o) => !o)}
        className="osd-chip inline-flex h-11 items-center gap-2 rounded-full px-3.5 text-sm font-medium text-white hover:bg-black/80"
      >
        <Icon name="ptz" className="size-5" />
        PTZ
        <Icon name={open ? 'chevronDown' : 'chevronUp'} className="size-4 text-white/70" />
      </button>
    </div>
  );
}
