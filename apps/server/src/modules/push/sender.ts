import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import { encryptPayload, fromB64u, vapidAuthorization, type VapidKeys } from './webpush.js';

export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PushMessage {
  /** JSON text, at most ~3.9 KB. */
  body: string;
  urgency: 'normal' | 'high';
  ttlSec: number;
}

/** Outcome of one delivery attempt. 404/410 mean the subscription is gone for good. */
export interface PushResult {
  status: number;
}

/** The only network edge of the notifier; replaced in tests. */
export interface PushSender {
  send(target: PushTarget, message: PushMessage, vapid: { keys: VapidKeys; subject: string }): Promise<PushResult>;
}

function isPrivateAddress(address: string): boolean {
  if (net.isIPv4(address)) {
    const [a, b] = address.split('.').map(Number) as [number, number];
    return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = address.toLowerCase();
  if (v6.startsWith('::ffff:')) return isPrivateAddress(v6.slice(7));
  return v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe8') || v6.startsWith('fe9') || v6.startsWith('fea') || v6.startsWith('feb');
}

/**
 * A subscription endpoint is chosen by the browser, but a hostile user can post any URL. Accept only public
 * https hosts (no IP literals, no single-label or internal names); the connection itself re-checks the resolved address.
 */
export function validateEndpoint(endpoint: string): string | null {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return 'endpoint must be a URL';
  }
  if (u.protocol !== 'https:') return 'endpoint must use https';
  if (u.username || u.password) return 'endpoint must not contain credentials';
  if (u.port && u.port !== '443') return 'endpoint must use the default https port';
  const host = u.hostname.toLowerCase();
  if (net.isIP(host) || host.startsWith('[')) return 'endpoint must use a host name';
  if (!host.includes('.') || /\.(local|localhost|internal|lan|home|corp|intranet)$/.test(host)) return 'endpoint host is not public';
  return null;
}

/** DNS lookup that refuses private/loopback/link-local answers (closes DNS rebinding for the actual connection). */
const publicLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return (callback as (e: Error | null, a?: unknown, f?: number) => void)(err);
    const list = (addresses as dns.LookupAddress[]).filter((a) => !isPrivateAddress(a.address));
    if (!list.length) return (callback as (e: Error | null) => void)(new Error('push endpoint resolves to a non-public address'));
    if ((options as { all?: boolean }).all) return (callback as (e: Error | null, a: dns.LookupAddress[]) => void)(null, list);
    return (callback as (e: Error | null, a: string, f: number) => void)(null, list[0]!.address, list[0]!.family);
  });
};

export class HttpsPushSender implements PushSender {
  constructor(private readonly timeoutMs = 10_000) {}

  async send(target: PushTarget, message: PushMessage, vapid: { keys: VapidKeys; subject: string }): Promise<PushResult> {
    const problem = validateEndpoint(target.endpoint);
    if (problem) return { status: 400 };
    const body = encryptPayload(Buffer.from(message.body, 'utf8'), fromB64u(target.p256dh), fromB64u(target.auth));
    const url = new URL(target.endpoint);
    return new Promise((resolve, reject) => {
      const req = https.request(
        url,
        {
          method: 'POST',
          lookup: publicLookup,
          timeout: this.timeoutMs,
          headers: {
            Authorization: vapidAuthorization(target.endpoint, vapid.keys, vapid.subject),
            'Content-Encoding': 'aes128gcm',
            'Content-Type': 'application/octet-stream',
            'Content-Length': body.length,
            TTL: String(message.ttlSec),
            Urgency: message.urgency,
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode ?? 0 }));
          res.on('error', reject);
        },
      );
      req.on('timeout', () => req.destroy(new Error('push service timeout')));
      req.on('error', reject);
      req.end(body);
    });
  }
}
