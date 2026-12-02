import { useEffect, useRef, useState, type ReactNode } from 'react';
import { REMOTE_ONLY_MESSAGE, StreamPlayer, type PlayerState } from '../lib/player';
import { Icon } from './icons';
import { Dot, type Tone } from './ui';

const STATE: Record<PlayerState, { tone: Tone; label: string }> = {
  connecting: { tone: 'accent', label: 'Connecting' },
  playing: { tone: 'live', label: 'Live' },
  reconnecting: { tone: 'warn', label: 'Reconnecting' },
  error: { tone: 'off', label: 'No signal' },
  stopped: { tone: 'idle', label: 'Stopped' },
};

/** Icon button over video. 36px with a mouse, 44px on touch. */
export const tileBtn = 'osd-chip pointer-events-auto inline-flex size-9 items-center justify-center text-white hover:bg-black/85 pointer-coarse:size-11';

export interface VideoTileProps {
  whepUrl: string;
  hlsUrl: string;
  title: string;
  subtitle?: string;
  /** Changing this key forces a reconnect (e.g. playback generation). */
  connectKey?: string | number;
  selected?: boolean;
  onSelect?: () => void;
  onDoubleClick?: () => void;
  badge?: ReactNode;
  liveLabel?: string;
  controls?: ReactNode;
  /** Rendered inside the element while it is fullscreen (e.g. the PTZ overlay), so it stays visible. */
  fullscreenOverlay?: ReactNode;
}

/** One video surface with a broadcast-style on-screen display. */
export function VideoTile({ whepUrl, hlsUrl, title, subtitle, connectKey, selected, onSelect, onDoubleClick, badge, liveLabel, controls, fullscreenOverlay }: VideoTileProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<PlayerState>('connecting');
  const [detail, setDetail] = useState<string | undefined>();
  const [transport, setTransport] = useState<'webrtc' | 'hls' | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const player = new StreamPlayer(video, {
      whepUrl,
      hlsUrl,
      onState: (s, d) => {
        setState(s);
        setDetail(d);
      },
      onTransport: setTransport,
    });
    player.start();
    return () => player.stop();
  }, [whepUrl, hlsUrl, connectKey, attempt]);

  useEffect(() => {
    const sync = () => setIsFullscreen(document.fullscreenElement === boxRef.current);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);

  const fullscreen = () => {
    const el = boxRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void el.requestFullscreen();
  };

  const s = STATE[state];
  const remoteOnly = state === 'error' && detail === REMOTE_ONLY_MESSAGE;
  // Hover-only controls are unreachable on touch: show them there (on the selected tile in a wall).
  const touchControls = selected === undefined || selected ? 'pointer-coarse:opacity-100' : '';
  return (
    <div
      ref={boxRef}
      onClick={onSelect}
      onDoubleClick={onDoubleClick ?? fullscreen}
      className={`@container group relative aspect-video min-h-0 w-full overflow-hidden bg-black outline-offset-[-2px] ${selected ? 'outline-2 outline-accent' : ''}`}
    >
      <video ref={videoRef} muted playsInline autoPlay className="size-full object-contain" />

      {state !== 'playing' && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-[#0a0c0f] px-3 pb-12 pt-9 text-center @xs:gap-2">
          {state === 'error' ? (
            <>
              <Icon name="image" className="hidden size-7 text-faint @md:block" />
              <span className="text-sm font-medium text-ink">{remoteOnly ? 'This camera needs WebRTC' : 'No signal'}</span>
              <span className="line-clamp-3 hidden max-w-[44ch] text-xs text-muted @xs:block">{detail ?? 'The camera stream is unavailable.'}</span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setAttempt((n) => n + 1);
                }}
                onDoubleClick={(e) => e.stopPropagation()}
                className="inline-flex h-9 shrink-0 items-center gap-2 rounded-md bg-raised px-3.5 text-sm font-medium text-ink hover:bg-hover pointer-coarse:h-11"
              >
                <Icon name="retry" className="size-4" />
                Retry
              </button>
            </>
          ) : (
            <>
              <span className="size-5 animate-spin rounded-full border-2 border-line-strong border-t-accent" aria-hidden />
              <span className="text-xs text-muted">{state === 'reconnecting' ? `Reconnecting${detail ? `: ${detail}` : ''}` : 'Connecting'}</span>
            </>
          )}
        </div>
      )}

      <div className="osd pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-2 p-2 text-xs font-medium text-white @sm:p-3">
        <span className="osd-chip inline-flex items-center gap-1.5 px-2 py-1">
          <Dot tone={liveLabel && state === 'playing' ? 'accent' : s.tone} pulse={state === 'connecting' || state === 'reconnecting'} />
          {state === 'playing' && liveLabel ? liveLabel : s.label}
        </span>
        <span className="flex items-start gap-1.5">
          {badge}
          {transport && state === 'playing' && <span className="osd-chip hidden px-2 py-1 text-white/75 @md:inline">{transport === 'webrtc' ? 'WebRTC' : 'HLS'}</span>}
        </span>
      </div>

      <div className="osd pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/30 to-transparent px-2.5 pb-2 pt-8 text-white @sm:px-3.5 @sm:pb-2.5">
        <div className="truncate text-xs font-semibold @sm:text-sm">{title}</div>
        {subtitle && <div className="hidden truncate text-xs text-white/70 @xs:block">{subtitle}</div>}
      </div>

      <div className={`pointer-events-none absolute right-2 bottom-2 flex gap-1.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 ${touchControls}`}>
        {controls}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            fullscreen();
          }}
          className={tileBtn}
          aria-label={`${isFullscreen ? 'Exit fullscreen' : 'Fullscreen'} ${title}`}
          title={isFullscreen ? 'Exit fullscreen' : 'Fullscreen'}
        >
          <Icon name={isFullscreen ? 'collapse' : 'expand'} className="size-4" />
        </button>
      </div>

      {isFullscreen && fullscreenOverlay}
    </div>
  );
}

export function liveUrls(cameraId: string, stream: 'main' | 'sub') {
  return {
    whepUrl: `/api/cameras/${cameraId}/live/${stream}/whep`,
    hlsUrl: `/api/cameras/${cameraId}/live/${stream}/hls/index.m3u8`,
  };
}
