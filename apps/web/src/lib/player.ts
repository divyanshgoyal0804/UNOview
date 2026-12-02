import type HlsType from 'hls.js';

/**
 * Video transport for one <video> element.
 *  - WebRTC via WHEP (primary, sub-second latency), signalling through the UNOview API.
 *  - HLS (fallback) when WebRTC fails or is unavailable.
 * Reconnects with backoff on failure; callers observe state via onState.
 */

export type PlayerState = 'connecting' | 'playing' | 'reconnecting' | 'error' | 'stopped';

export interface PlayerOptions {
  /** POST target for the SDP offer, e.g. /api/cameras/:id/live/main/whep */
  whepUrl: string;
  /** HLS playlist URL, e.g. /api/cameras/:id/live/main/hls/index.m3u8 */
  hlsUrl: string;
  onState: (state: PlayerState, detail?: string) => void;
  onTransport?: (t: 'webrtc' | 'hls') => void;
  preferHls?: boolean;
  /** Give up and show an error after this many consecutive failures. 0 = never. */
  maxAttempts?: number;
}

export const REMOTE_ONLY_MESSAGE = 'This camera is at a remote site and streams over WebRTC only. WebRTC could not connect; check your network (UDP may be blocked) or ask your administrator to configure a TURN server.';

class RemoteWebRtcOnlyError extends Error {
  constructor() {
    super(REMOTE_ONLY_MESSAGE);
  }
}

let iceServersCache: { at: number; servers: RTCIceServer[] } | null = null;

/** ICE servers (STUN / time-limited TURN) from the server; falls back to none (host candidates only). */
async function loadIceServers(): Promise<RTCIceServer[]> {
  if (iceServersCache && Date.now() - iceServersCache.at < 10 * 60_000) return iceServersCache.servers;
  try {
    const res = await fetch('/api/media/ice-servers', { credentials: 'same-origin' });
    if (!res.ok) return [];
    const body = (await res.json()) as { iceServers?: RTCIceServer[] };
    const servers = body.iceServers ?? [];
    iceServersCache = { at: Date.now(), servers };
    return servers;
  } catch {
    return [];
  }
}

export class StreamPlayer {
  private pc: RTCPeerConnection | null = null;
  private hls: HlsType | null = null;
  private sessionUrl: string | null = null;
  private stopped = false;
  private attempts = 0;
  private retryTimer: number | null = null;
  private stallTimer: number | null = null;
  private webrtcFailures = 0;

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly opts: PlayerOptions,
  ) {}

  start(): void {
    this.stopped = false;
    this.attempts = 0;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) window.clearTimeout(this.retryTimer);
    this.teardown();
    this.opts.onState('stopped');
  }

  private teardown(): void {
    if (this.stallTimer) window.clearInterval(this.stallTimer);
    this.stallTimer = null;
    if (this.sessionUrl) {
      void fetch(this.sessionUrl, { method: 'DELETE', credentials: 'same-origin' }).catch(() => undefined);
      this.sessionUrl = null;
    }
    this.pc?.close();
    this.pc = null;
    this.hls?.destroy();
    this.hls = null;
    this.video.srcObject = null;
    this.video.removeAttribute('src');
  }

  private scheduleRetry(reason: string): void {
    this.teardown();
    if (this.stopped) return;
    this.attempts += 1;
    const max = this.opts.maxAttempts ?? 0;
    if (max && this.attempts >= max) {
      this.opts.onState('error', reason);
      return;
    }
    this.opts.onState('reconnecting', reason);
    const delay = Math.min(15_000, 1000 * 2 ** Math.min(this.attempts, 4));
    this.retryTimer = window.setTimeout(() => void this.connect(), delay);
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.opts.onState(this.attempts ? 'reconnecting' : 'connecting');
    const useHls = this.opts.preferHls || this.webrtcFailures >= 2 || typeof RTCPeerConnection === 'undefined';
    try {
      if (useHls) await this.connectHls();
      else await this.connectWebRtc();
    } catch (err) {
      if (err instanceof RemoteWebRtcOnlyError) {
        this.teardown();
        this.opts.onState('error', err.message);
        return;
      }
      if (!useHls) this.webrtcFailures += 1;
      this.scheduleRetry((err as Error).message);
    }
  }

  private async connectWebRtc(): Promise<void> {
    const pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle', iceServers: await loadIceServers() });
    this.pc = pc;
    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });
    const stream = new MediaStream();
    pc.ontrack = (ev) => {
      stream.addTrack(ev.track);
      this.video.srcObject = stream;
    };
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        this.webrtcFailures += 1;
        this.scheduleRetry(`WebRTC ${pc.connectionState}`);
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceGathering(pc, 2000);
    const res = await fetch(this.opts.whepUrl, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/sdp' },
      body: pc.localDescription?.sdp ?? offer.sdp ?? '',
    });
    if (res.status !== 201) {
      const body = await res.json().catch(() => null);
      throw new Error(body?.error?.message ?? `stream unavailable (${res.status})`);
    }
    this.sessionUrl = res.headers.get('Location');
    await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
    this.opts.onTransport?.('webrtc');
    await this.waitForPlayback();
  }

  private async connectHls(): Promise<void> {
    // Loaded on demand: only needed when WebRTC is unavailable.
    const Hls = (await import('hls.js')).default;
    // Remote sites have no HLS: the server answers 409 once; do not enter a retry loop.
    const probe = await fetch(this.opts.hlsUrl, { credentials: 'same-origin' }).catch(() => null);
    if (probe?.status === 409) throw new RemoteWebRtcOnlyError();
    if (this.video.canPlayType('application/vnd.apple.mpegurl') && !Hls.isSupported()) {
      this.video.src = this.opts.hlsUrl;
    } else if (Hls.isSupported()) {
      const hls = new Hls({ lowLatencyMode: true, liveSyncDurationCount: 2, xhrSetup: (xhr) => {
          xhr.withCredentials = true;
        } });
      this.hls = hls;
      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (data.fatal && this.hls === hls) this.scheduleRetry(`HLS ${data.details}`);
      });
      hls.loadSource(this.opts.hlsUrl);
      hls.attachMedia(this.video);
    } else {
      throw new Error('this browser supports neither WebRTC nor HLS');
    }
    this.opts.onTransport?.('hls');
    await this.waitForPlayback();
  }

  /** Resolve once frames render; then watch for stalls (camera dropped). */
  private waitForPlayback(): Promise<void> {
    return new Promise((resolve, reject) => {
      const timeout = window.setTimeout(() => reject(new Error('no video received')), 20_000);
      const onPlaying = () => {
        window.clearTimeout(timeout);
        this.video.removeEventListener('playing', onPlaying);
        this.attempts = 0;
        this.opts.onState('playing');
        this.watchStall();
        resolve();
      };
      this.video.addEventListener('playing', onPlaying);
      void this.video.play().catch(() => undefined);
    });
  }

  private watchStall(): void {
    let last = this.video.currentTime;
    let stalledFor = 0;
    this.stallTimer = window.setInterval(() => {
      if (this.video.paused) return;
      if (this.video.currentTime === last) stalledFor += 2;
      else stalledFor = 0;
      last = this.video.currentTime;
      if (stalledFor >= 8) this.scheduleRetry('video stalled');
    }, 2000);
  }
}

function waitForIceGathering(pc: RTCPeerConnection, ms: number): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();
  return new Promise((resolve) => {
    const t = window.setTimeout(resolve, ms);
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') {
        window.clearTimeout(t);
        resolve();
      }
    });
  });
}
