import { api } from './api';

/** Browser side of Web Push: service worker registration, permission, subscription. */

export interface PushSupport {
  supported: boolean;
  /** iPhone/iPad Safari only delivers push to a page added to the Home Screen. */
  needsHomeScreen: boolean;
  permission: NotificationPermission | 'unsupported';
}

const isIos = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => (navigator as Navigator & { standalone?: boolean }).standalone === true || window.matchMedia('(display-mode: standalone)').matches;

export function pushSupport(): PushSupport {
  const needsHomeScreen = isIos() && !isStandalone();
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window && window.isSecureContext;
  return { supported, needsHomeScreen, permission: 'Notification' in window ? Notification.permission : 'unsupported' };
}

let registration: Promise<ServiceWorkerRegistration | null> | null = null;

/** Register /sw.js once (after sign-in). Safe to call repeatedly; resolves null where unsupported. */
export function registerServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!registration) {
    registration =
      'serviceWorker' in navigator && window.isSecureContext
        ? navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => null)
        : Promise.resolve(null);
  }
  return registration;
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  const reg = await registerServiceWorker();
  if (!reg || !('pushManager' in reg)) return null;
  await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

function keyBytes(b64url: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (b64url.length % 4)) % 4);
  const raw = atob((b64url + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function sameKey(sub: PushSubscription, publicKey: string): boolean {
  const k = sub.options?.applicationServerKey;
  if (!k) return true;
  const have = new Uint8Array(k);
  const want = keyBytes(publicKey);
  return have.length === want.length && have.every((b, i) => b === want[i]);
}

/** Ask permission (call from a click), subscribe this browser and register it with the server. */
export async function enablePush(): Promise<void> {
  const reg = await registerServiceWorker();
  if (!reg) throw new Error('Notifications need a secure (https) connection and a browser that supports them.');
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') throw new Error('Notifications are blocked for this site. Allow them in the browser settings, then try again.');
  await navigator.serviceWorker.ready;
  const { publicKey } = await api.pushPublicKey();
  let sub = await reg.pushManager.getSubscription();
  // New server keys invalidate an old subscription.
  if (sub && !sameKey(sub, publicKey)) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
  const json = sub.toJSON();
  if (!json.endpoint || !json.keys?.p256dh || !json.keys.auth) throw new Error('The browser returned an incomplete subscription.');
  await api.pushSubscribe({ endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } });
}

export async function disablePush(): Promise<void> {
  const sub = await currentSubscription();
  if (!sub) return;
  await api.pushUnsubscribe(sub.endpoint).catch(() => undefined);
  await sub.unsubscribe().catch(() => undefined);
}
