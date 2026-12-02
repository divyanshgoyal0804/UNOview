import { createHmac } from 'node:crypto';

export interface IceServer {
  urls: string[];
  username?: string;
  credential?: string;
}

export const TURN_TTL_SEC = 3600;

/** coturn `use-auth-secret` REST credentials: username `<unix-expiry>:<userId>`, credential base64(HMAC-SHA1(secret, username)). */
export function turnCredentials(secret: string, userId: string, nowMs = Date.now(), ttlSec = TURN_TTL_SEC): { username: string; credential: string } {
  const username = `${Math.floor(nowMs / 1000) + ttlSec}:${userId}`;
  return { username, credential: createHmac('sha1', secret).update(username).digest('base64') };
}

export function iceServersFor(cfg: { WEBRTC_STUN_URLS: string[]; TURN_URLS: string[]; TURN_SHARED_SECRET?: string | undefined }, userId: string, nowMs = Date.now()): IceServer[] {
  const servers: IceServer[] = [];
  if (cfg.WEBRTC_STUN_URLS.length) servers.push({ urls: cfg.WEBRTC_STUN_URLS });
  if (cfg.TURN_URLS.length && cfg.TURN_SHARED_SECRET) servers.push({ urls: cfg.TURN_URLS, ...turnCredentials(cfg.TURN_SHARED_SECRET, userId, nowMs) });
  return servers;
}
