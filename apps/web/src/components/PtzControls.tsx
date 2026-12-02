import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { api, type Camera } from '../lib/api';
import { Button, ErrorNote } from './ui';

/** While a control is held, the move is re-sent this often (the server stops the camera ~1.5 s after the last one). */
const KEEPALIVE_MS = 500;

type Vec = { pan: number; tilt: number; zoom: number };

const PAD: { label: string; aria: string; pan: number; tilt: number }[] = [
  { label: '↖', aria: 'Up left', pan: -1, tilt: 1 },
  { label: '↑', aria: 'Up', pan: 0, tilt: 1 },
  { label: '↗', aria: 'Up right', pan: 1, tilt: 1 },
  { label: '←', aria: 'Left', pan: -1, tilt: 0 },
  { label: '', aria: '', pan: 0, tilt: 0 },
  { label: '→', aria: 'Right', pan: 1, tilt: 0 },
  { label: '↙', aria: 'Down left', pan: -1, tilt: -1 },
  { label: '↓', aria: 'Down', pan: 0, tilt: -1 },
  { label: '↘', aria: 'Down right', pan: 1, tilt: -1 },
];

const KEYS: Record<string, [number, number]> = { ArrowUp: [0, 1], ArrowDown: [0, -1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };

const holdBtn = 'flex size-10 select-none items-center justify-center rounded border border-line bg-raised text-ink touch-none hover:border-line-strong active:bg-accent active:text-accent-ink';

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
    <div className="space-y-4" tabIndex={0} onKeyDown={onKeyDown} onKeyUp={onKeyUp} onBlur={release} aria-label="PTZ controls (arrow keys move the camera)">
      <div className="flex items-start gap-4">
        <div className="grid grid-cols-3 gap-1" role="group" aria-label="Direction">
          {PAD.map((b, i) =>
            b.aria ? (
              <button key={i} type="button" aria-label={b.aria} className={holdBtn} {...press(() => move(b.pan, b.tilt, 0))}>
                {b.label}
              </button>
            ) : (
              <span key={i} />
            ),
          )}
        </div>
        <div className="flex flex-col gap-1" role="group" aria-label="Zoom">
          <button type="button" aria-label="Zoom in" className={holdBtn} {...press(() => move(0, 0, 1))}>+</button>
          <button type="button" aria-label="Zoom out" className={holdBtn} {...press(() => move(0, 0, -1))}>−</button>
        </div>
      </div>

      <label className="flex items-center gap-3 text-[13px] text-muted">
        Speed
        <input type="range" min={1} max={8} value={speed} onChange={(e) => setSpeed(Number(e.target.value))} className="flex-1 accent-[#79b4f2]" aria-label="PTZ speed" />
        <span className="tabular w-4 text-ink">{speed}</span>
      </label>

      <div className="flex flex-wrap gap-1 text-[12px]" role="group" aria-label="Focus and iris">
        {([['focus', 'near', 'Focus near'], ['focus', 'far', 'Focus far'], ['iris', 'open', 'Iris open'], ['iris', 'close', 'Iris close']] as const).map(([k, d, label]) => (
          <button key={label} type="button" className="h-7 select-none touch-none rounded border border-line bg-raised px-2 text-muted hover:text-ink active:bg-accent active:text-accent-ink" {...press(() => lens(k, d))}>
            {label}
          </button>
        ))}
      </div>

      <ErrorNote error={error} />

      <div>
        <h3 className="mb-1 text-[13px] font-semibold">Presets</h3>
        <ErrorNote error={presetsError} className="mb-2" />
        {presets && presets.length === 0 && <p className="text-xs text-faint">No presets saved.</p>}
        <ul className="max-h-40 space-y-1 overflow-auto text-[13px]">
          {presets?.map((p) => (
            <li key={p.token} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate">{p.name}</span>
              <Button variant="ghost" onClick={() => void run(() => api.ptzGoto(id, p.token))}>Go</Button>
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
            className="h-8 min-w-0 flex-1 rounded border border-line bg-canvas px-2 text-[13px] placeholder:text-faint focus:border-accent focus:outline-none"
          />
          <Button type="submit">Save</Button>
        </form>
      </div>
    </div>
  );
}
