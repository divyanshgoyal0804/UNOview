import { useEffect, useRef, useState } from 'react';
import type { Geometry, Point } from '../lib/api';
import { api } from '../lib/api';
import { Icon } from './icons';
import { Button, Notice, Segmented } from './ui';

type Direction = 'any' | 'a_to_b' | 'b_to_a';
type Tool = 'zone' | 'line';

interface Draft {
  zone: Point[];
  closed: boolean;
  a: Point | null;
  b: Point | null;
  direction: Direction;
}

const clamp = (n: number) => Math.min(1, Math.max(0, n));
const round = (n: number) => Math.round(clamp(n) * 10000) / 10000;

function fromValue(v: Geometry | null): Draft {
  return {
    zone: v?.zone ? v.zone.map((p) => [...p] as Point) : [],
    closed: Boolean(v?.zone && v.zone.length >= 3),
    a: v?.line ? ([...v.line.a] as Point) : null,
    b: v?.line ? ([...v.line.b] as Point) : null,
    direction: v?.line?.direction ?? 'any',
  };
}

/** Only finished shapes leave the editor; a half-drawn zone is not saved. Coordinates are normalized 0..1 (x right, y down). */
export function composeGeometry(d: Draft): Geometry | null {
  const g: Geometry = {};
  if (d.closed && d.zone.length >= 3) g.zone = d.zone;
  if (d.a && d.b) g.line = { a: d.a, b: d.b, direction: d.direction };
  return g.zone || g.line ? g : null;
}

/**
 * Draw an analytics area over a still frame from the camera: a polygon zone and/or a line with a direction.
 * Line direction: the arrow marks the crossings that count. `a_to_b` = objects moving towards the right-hand
 * side when looking from A to B (screen view, y down); `b_to_a` = the opposite; `any` = both ways.
 */
export function GeometryEditor({ cameraId, value, onChange, lineOnly = false }: { cameraId: string | null; value: Geometry | null; onChange: (g: Geometry | null) => void; lineOnly?: boolean }) {
  // A line-only editor (entry/exit lines) needs one definite direction, never "both ways".
  const [draft, setDraft] = useState<Draft>(() => {
    const d = fromValue(value);
    return lineOnly && d.direction === 'any' ? { ...d, direction: 'a_to_b' } : d;
  });
  const draftRef = useRef(draft);
  const [tool, setTool] = useState<Tool>(lineOnly ? 'line' : 'zone');
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [aspect, setAspect] = useState(16 / 9);
  const [frame, setFrame] = useState<'loading' | 'ok' | 'failed'>('loading');
  const [nonce, setNonce] = useState(1);
  const box = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<{ kind: 'zone' | 'a' | 'b'; index: number } | null>(null);

  const apply = (next: Draft) => {
    draftRef.current = next;
    setDraft(next);
    onChange(composeGeometry(next));
  };

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    setFrame(cameraId ? 'loading' : 'failed');
  }, [cameraId, nonce]);

  const at = (e: { clientX: number; clientY: number }): Point => {
    const r = svg.current!.getBoundingClientRect();
    return [round((e.clientX - r.left) / r.width), round((e.clientY - r.top) / r.height)];
  };
  const px = (p: Point) => ({ x: p[0] * size.w, y: p[1] * size.h });
  const near = (p: Point, q: Point, pxDist: number) => Math.hypot((p[0] - q[0]) * size.w, (p[1] - q[1]) * size.h) < pxDist;

  const onBackgroundDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || drag.current) return;
    const p = at(e);
    const d = draftRef.current;
    if (tool === 'zone') {
      if (d.closed) return;
      const last = d.zone[d.zone.length - 1];
      if (last && near(p, last, 10)) return; // second click of a double-click
      apply({ ...d, zone: [...d.zone, p] });
    } else {
      if (!d.a) apply({ ...d, a: p });
      else if (!d.b) apply({ ...d, b: p });
    }
  };

  const startDrag = (kind: 'zone' | 'a' | 'b', index: number) => (e: React.PointerEvent) => {
    e.stopPropagation();
    const d = draftRef.current;
    // Clicking the first corner of an open zone with 3+ corners finishes it.
    if (kind === 'zone' && index === 0 && !d.closed && d.zone.length >= 3) {
      apply({ ...d, closed: true });
      return;
    }
    drag.current = { kind, index };
    svg.current?.setPointerCapture(e.pointerId);
  };
  const onMove = (e: React.PointerEvent) => {
    const g = drag.current;
    if (!g) return;
    const p = at(e);
    const d = draftRef.current;
    if (g.kind === 'zone') apply({ ...d, zone: d.zone.map((q, i) => (i === g.index ? p : q)) });
    else apply({ ...d, [g.kind]: p });
  };
  const endDrag = (e: React.PointerEvent) => {
    if (drag.current) svg.current?.releasePointerCapture(e.pointerId);
    drag.current = null;
  };

  const nudge = (kind: 'zone' | 'a' | 'b', index: number) => (e: React.KeyboardEvent) => {
    const step = e.shiftKey ? 0.05 : 0.01;
    const d = draftRef.current;
    const move = (dx: number, dy: number) => {
      e.preventDefault();
      const cur = kind === 'zone' ? d.zone[index]! : d[kind]!;
      const p: Point = [round(cur[0] + dx), round(cur[1] + dy)];
      apply(kind === 'zone' ? { ...d, zone: d.zone.map((q, i) => (i === index ? p : q)) } : { ...d, [kind]: p });
    };
    if (e.key === 'ArrowLeft') move(-step, 0);
    else if (e.key === 'ArrowRight') move(step, 0);
    else if (e.key === 'ArrowUp') move(0, -step);
    else if (e.key === 'ArrowDown') move(0, step);
    else if ((e.key === 'Delete' || e.key === 'Backspace') && kind === 'zone' && d.zone.length > (d.closed ? 3 : 0)) {
      e.preventDefault();
      apply({ ...d, zone: d.zone.filter((_, i) => i !== index) });
    }
  };

  const finishZone = () => draft.zone.length >= 3 && apply({ ...draft, closed: true });
  const stroke = 'var(--color-accent)';
  const zonePts = draft.zone.map(px);
  const polyStr = zonePts.map((p) => `${p.x},${p.y}`).join(' ');

  // Direction arrow(s) at the middle of the line, perpendicular to it.
  const arrows: { from: { x: number; y: number }; to: { x: number; y: number } }[] = [];
  if (draft.a && draft.b) {
    const a = px(draft.a);
    const b = px(draft.b);
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const n = { x: -(b.y - a.y) / len, y: (b.x - a.x) / len };
    const m = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const reach = 34;
    if (draft.direction !== 'b_to_a') arrows.push({ from: m, to: { x: m.x + n.x * reach, y: m.y + n.y * reach } });
    if (draft.direction !== 'a_to_b') arrows.push({ from: m, to: { x: m.x - n.x * reach, y: m.y - n.y * reach } });
  }

  const hint =
    tool === 'zone'
      ? draft.closed
        ? 'Drag a corner to move it. Select a corner and press Delete to remove it.'
        : draft.zone.length < 3
          ? 'Tap the picture to place the corners of the area to watch.'
          : 'Tap the first corner, double-click, or press Close area to finish.'
      : !draft.a
        ? 'Tap the picture to place the first end of the line.'
        : !draft.b
          ? 'Tap again to place the other end.'
          : 'Drag either end to move it. The arrow marks the crossings that count.';

  return (
    <div>
      <div className="glass mb-3 flex flex-wrap items-center gap-3 rounded-xl px-2.5 py-2">
        {!lineOnly && <Segmented<Tool>
          label="Drawing tool"
          value={tool}
          onChange={setTool}
          options={[
            { value: 'zone', label: 'Area' },
            { value: 'line', label: 'Line' },
          ]}
        />}
        <p className="min-w-0 flex-1 text-sm text-muted" role="status">{hint}</p>
      </div>

      <div ref={box} className="relative w-full select-none overflow-hidden rounded-2xl border border-line bg-black" style={{ aspectRatio: String(aspect) }}>
        {cameraId && frame !== 'failed' && (
          <img
            key={nonce}
            src={api.cameraSnapshotUrl(cameraId, nonce)}
            alt="Current picture from the camera, used as the background for drawing"
            draggable={false}
            onLoad={(e) => {
              const i = e.currentTarget;
              if (i.naturalWidth && i.naturalHeight) setAspect(i.naturalWidth / i.naturalHeight);
              setFrame('ok');
            }}
            onError={() => setFrame('failed')}
            className="absolute inset-0 size-full object-fill"
          />
        )}
        {frame === 'failed' && (
          <div className="absolute inset-0 flex items-center justify-center bg-[repeating-linear-gradient(45deg,var(--color-canvas)_0_12px,var(--color-panel)_12px_24px)] px-6 text-center text-sm text-muted">
            {cameraId ? 'The camera did not return a picture. You can still draw on this blank frame.' : 'Choose a camera to draw on its picture, or draw on this blank frame.'}
          </div>
        )}
        <svg
          ref={svg}
          width={size.w}
          height={size.h}
          className="absolute inset-0 touch-none"
          style={{ cursor: (tool === 'zone' && !draft.closed) || (tool === 'line' && !(draft.a && draft.b)) ? 'crosshair' : 'default' }}
          onPointerDown={onBackgroundDown}
          onPointerMove={onMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onDoubleClick={() => tool === 'zone' && !draft.closed && finishZone()}
        >
          {draft.zone.length >= 2 && (
            <>
              {draft.closed ? (
                <>
                  <polygon points={polyStr} fill="none" stroke="rgb(0 0 0 / .65)" strokeWidth="6" strokeLinejoin="round" />
                  <polygon points={polyStr} fill="rgb(79 208 255 / .22)" stroke={stroke} strokeWidth="2.5" strokeLinejoin="round" />
                </>
              ) : (
                <>
                  <polyline points={polyStr} fill="none" stroke="rgb(0 0 0 / .65)" strokeWidth="6" strokeLinejoin="round" strokeLinecap="round" />
                  <polyline points={polyStr} fill="none" stroke={stroke} strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round" />
                  {zonePts.length >= 3 && <line x1={zonePts.at(-1)!.x} y1={zonePts.at(-1)!.y} x2={zonePts[0]!.x} y2={zonePts[0]!.y} stroke={stroke} strokeWidth="1.5" strokeDasharray="5 5" strokeOpacity=".7" />}
                </>
              )}
            </>
          )}
          {draft.a && draft.b && (
            <>
              <line x1={px(draft.a).x} y1={px(draft.a).y} x2={px(draft.b).x} y2={px(draft.b).y} stroke="rgb(0 0 0 / .65)" strokeWidth="7" strokeLinecap="round" />
              <line x1={px(draft.a).x} y1={px(draft.a).y} x2={px(draft.b).x} y2={px(draft.b).y} stroke={stroke} strokeWidth="3" strokeLinecap="round" />
              {arrows.map((ar, i) => (
                <Arrow key={i} from={ar.from} to={ar.to} />
              ))}
            </>
          )}

          {zonePts.map((p, i) => (
            <Handle key={`z${i}`} x={p.x} y={p.y} label={`Area corner ${i + 1}. Arrow keys move it.`} first={i === 0 && !draft.closed && zonePts.length >= 3} onDown={startDrag('zone', i)} onKey={nudge('zone', i)} />
          ))}
          {draft.a && <Handle x={px(draft.a).x} y={px(draft.a).y} label="Line end A. Arrow keys move it." tag="A" onDown={startDrag('a', 0)} onKey={nudge('a', 0)} />}
          {draft.b && <Handle x={px(draft.b).x} y={px(draft.b).y} label="Line end B. Arrow keys move it." tag="B" onDown={startDrag('b', 0)} onKey={nudge('b', 0)} />}
        </svg>
      </div>

      <div className="glass mt-3 flex flex-wrap items-center gap-2 rounded-xl px-2.5 py-2">
        {tool === 'zone' ? (
          <>
            <Button onClick={finishZone} disabled={draft.closed || draft.zone.length < 3}>
              <Icon name="check" className="size-4" />
              Close area
            </Button>
            <Button variant="ghost" onClick={() => apply({ ...draft, zone: draft.zone.slice(0, -1) })} disabled={draft.closed || !draft.zone.length}>
              Undo point
            </Button>
            <Button variant="ghost" onClick={() => apply({ ...draft, zone: [], closed: false })} disabled={!draft.zone.length}>
              <Icon name="trash" className="size-4" />
              Clear area
            </Button>
          </>
        ) : (
          <>
            <Segmented<Direction>
              label="Crossing direction"
              value={draft.direction}
              onChange={(direction) => apply({ ...draft, direction })}
              options={[
                ...(lineOnly ? [] : [{ value: 'any' as const, label: 'Both ways' }]),
                { value: 'a_to_b', label: 'One way' },
                { value: 'b_to_a', label: 'Other way' },
              ]}
            />
            <Button variant="ghost" onClick={() => apply({ ...draft, a: null, b: null })} disabled={!draft.a}>
              <Icon name="trash" className="size-4" />
              Clear line
            </Button>
          </>
        )}
        <span className="flex-1" />
        {cameraId && (
          <Button variant="ghost" onClick={() => setNonce((n) => n + 1)}>
            <Icon name="retry" className="size-4" />
            New picture
          </Button>
        )}
      </div>
      {!draft.closed && draft.zone.length > 0 && <Notice className="mt-3">The area is not finished, so it is not saved yet. Close it to keep it.</Notice>}
    </div>
  );
}

function Arrow({ from, to }: { from: { x: number; y: number }; to: { x: number; y: number } }) {
  const ang = Math.atan2(to.y - from.y, to.x - from.x);
  const head = (r: number) => `${to.x - 12 * Math.cos(ang) + r * 7 * Math.cos(ang + Math.PI / 2)},${to.y - 12 * Math.sin(ang) + r * 7 * Math.sin(ang + Math.PI / 2)}`;
  const tri = `${to.x + 2 * Math.cos(ang)},${to.y + 2 * Math.sin(ang)} ${head(1)} ${head(-1)}`;
  return (
    <g strokeLinecap="round" strokeLinejoin="round">
      <line x1={from.x} y1={from.y} x2={to.x - 8 * Math.cos(ang)} y2={to.y - 8 * Math.sin(ang)} stroke="rgb(0 0 0 / .65)" strokeWidth="7" />
      <polygon points={tri} fill="rgb(0 0 0 / .65)" stroke="rgb(0 0 0 / .65)" strokeWidth="4" />
      <line x1={from.x} y1={from.y} x2={to.x - 8 * Math.cos(ang)} y2={to.y - 8 * Math.sin(ang)} stroke={'var(--color-accent-strong)'} strokeWidth="3" />
      <polygon points={tri} fill={'var(--color-accent-strong)'} />
    </g>
  );
}

function Handle({ x, y, label, tag, first, onDown, onKey }: { x: number; y: number; label: string; tag?: string; first?: boolean; onDown: (e: React.PointerEvent) => void; onKey: (e: React.KeyboardEvent) => void }) {
  return (
    <g tabIndex={0} role="button" aria-label={label} onPointerDown={onDown} onKeyDown={onKey} className="group cursor-grab outline-none active:cursor-grabbing">
      {/* generous invisible target: 44px */}
      <circle cx={x} cy={y} r={22} fill="transparent" />
      <circle cx={x} cy={y} r={first ? 9 : 7} fill="var(--color-canvas)" stroke={first ? 'var(--color-ink)' : 'var(--color-accent)'} strokeWidth="2.5" className="group-focus-visible:fill-accent" />
      {tag && (
        <text x={x} y={y - 14} textAnchor="middle" fontSize="13" fontWeight="600" fill="white" stroke="rgb(0 0 0 / .8)" strokeWidth="3" paintOrder="stroke">
          {tag}
        </text>
      )}
    </g>
  );
}
