/* UNOview service worker: Web Push notifications only. No caching, no offline mode (live video needs the network). */

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'UNOview', body: event.data ? event.data.text() : '' };
  }
  const critical = data.severity === 'critical';
  const options = {
    body: data.body || '',
    // One notification per alert; a later push for the same alert replaces it (and re-alerts when critical).
    tag: data.tag || data.alertId || undefined,
    renotify: Boolean(critical && (data.tag || data.alertId)),
    requireInteraction: critical,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    timestamp: data.at ? Date.parse(data.at) || Date.now() : Date.now(),
    data: { alertId: data.alertId || null, url: typeof data.url === 'string' && /^\/[a-z]/.test(data.url) ? data.url : null },
  };
  // The image is a short-lived signed link, so no cookie is needed.
  if (data.image) options.image = data.image;
  event.waitUntil(self.registration.showNotification(data.title || 'UNOview', options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const alertId = event.notification.data && event.notification.data.alertId;
  const url = event.notification.data && event.notification.data.url;
  const path = url || (alertId ? '/alerts/' + encodeURIComponent(alertId) : '/alerts');
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const open = windows.find((w) => new URL(w.url).origin === self.location.origin);
      if (open) {
        await open.focus();
        open.postMessage({ type: 'navigate', path });
        return;
      }
      await self.clients.openWindow(path);
    })(),
  );
});
