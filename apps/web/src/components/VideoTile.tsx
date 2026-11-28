import { useEffect, useRef, useState, type ReactNode } from 'react';
import { StreamPlayer, type PlayerState } from '../lib/player';
import { Dot, type Tone } from './ui';

const STATE: Record<PlayerState, { tone: Tone; label: string }> = {
  connecting: { tone: 'accent', label: 'Connecting' },
  playing: { tone: 'live', label: 'Live' },
  reconnecting: { tone: 'warn', label: 'Reconnecting' },
  error: { tone: 'rec', label: 'No signal' },
  stopped: { tone: 'idle', label: 'Stopped' },
};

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
}

/** One video surface with a broadcast-style on-screen display. */
export function VideoTile({ whepUrl, hlsUrl, title, subtitle, connectKey, selected, onSelect, onDoubleClick, badge, liveLabel, controls }: VideoTileProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<PlayerState>('connecting');
  const [detail, setDetail] = useState<string | undefined>();
  const [transport, setTransport] = useState<'webrtc' | 'hls' | null>(null);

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
  }, [whepUrl, hlsUrl, connectKey]);

  const fullscreen = () => {
    const el = boxRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else void el.requestFullscreen();
  };

  const s = STATE[state];
  return (
    <div
      ref={boxRef}
      onClick={onSelect}
      onDoubleClick={onDoubleClick ?? fullscreen}
      className={`@container group relative aspect-video min-h-0 w-full overflow-hidden bg-black outline-offset-[-2px] ${selected ? 'outline-2 outline-accent' : ''}`}
    >
      <video ref={videoRef} muted playsInline autoPlay className="size-full object-contain" />

      {state !== 'playing' && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[#0d1014] text-center">
          {state === 'error' ? (
            <>
              <span className="text-[13px] text-ink">No signal</span>
              <span className="max-w-[80%] text-xs text-muted">{detail ?? 'The camera stream is unavailable.'}</span>
            </>
          ) : (
            <>
              <span className="size-5 animate-spin rounded-full border-2 border-line-strong border-t-accent" aria-hidden />
              <span className="text-xs text-muted">{state === 'reconnecting' ? `Reconnecting${detail ? ` — ${detail}` : ''}` : 'Connecting'}</span>
            </>
          )}
        </div>
      )}

      <div className="osd pointer-events-none absolute inset-x-0 top-0 flex items-start justify-end gap-2 p-2 text-[11px] text-white">
        {badge}
        {transport && state === 'playing' && <span className="hidden rounded-sm @sm:inline bg-black/50 px-1.5 py-0.5 text-white/80">{transport === 'webrtc' ? 'WebRTC' : 'HLS'}</span>}
        <span className="inline-flex items-center gap-1.5 rounded-sm bg-black/50 px-1.5 py-0.5">
          <Dot tone={s.tone} pulse={state === 'connecting' || state === 'reconnecting'} />
          {state === 'playing' && liveLabel ? liveLabel : s.label}
        </span>
      </div>

      <div className="osd pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/70 to-transparent px-2 pb-1.5 pt-6 text-white @sm:px-3 @sm:pb-2">
        <div className="truncate text-[12px] font-medium @sm:text-[13px]">{title}</div>
        {subtitle && <div className="hidden truncate text-[11px] text-white/70 @xs:block">{subtitle}</div>}
      </div>

      <div className="absolute right-2 bottom-2 flex gap-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
        {controls}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            fullscreen();
          }}
          className="rounded-sm bg-black/60 px-2 py-1 text-[11px] text-white hover:bg-black/80"
          aria-label={`Fullscreen ${title}`}
        >
          Fullscreen
        </button>
      </div>
    </div>
  );
}

export function liveUrls(cameraId: string, stream: 'main' | 'sub') {
  return {
    whepUrl: `/api/cameras/${cameraId}/live/${stream}/whep`,
    hlsUrl: `/api/cameras/${cameraId}/live/${stream}/hls/index.m3u8`,
  };
}
