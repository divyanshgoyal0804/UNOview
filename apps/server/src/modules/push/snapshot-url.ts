import { createHmac } from 'node:crypto';
import { safeEqual } from '../../lib/crypto.js';

export const SNAPSHOT_URL_TTL_SEC = 600;

/**
 * Short-lived signed link to an alert snapshot, so a service worker can show it without a cookie.
 * HMAC-SHA256 over "alert-snapshot:<alertId>:<exp>" with a key derived from the server's credential key;
 * the signature binds the alert id and the expiry.
 */
export class SnapshotSigner {
  private readonly key: Buffer;

  constructor(masterKeyB64: string) {
    this.key = createHmac('sha256', Buffer.from(masterKeyB64, 'base64')).update('unoview/alert-snapshot-url/v1').digest();
  }

  private mac(alertId: string, exp: number): string {
    return createHmac('sha256', this.key).update(`alert-snapshot:${alertId}:${exp}`).digest('base64url');
  }

  /** Relative URL, valid for `ttlSec` seconds. */
  url(alertId: string, nowMs = Date.now(), ttlSec = SNAPSHOT_URL_TTL_SEC): string {
    const exp = Math.floor(nowMs / 1000) + ttlSec;
    return `/api/alerts/${alertId}/snapshot?exp=${exp}&sig=${this.mac(alertId, exp)}`;
  }

  verify(alertId: string, sig: string, exp: number, nowMs = Date.now()): boolean {
    if (!Number.isInteger(exp) || exp * 1000 < nowMs) return false;
    return safeEqual(this.mac(alertId, exp), sig);
  }
}
