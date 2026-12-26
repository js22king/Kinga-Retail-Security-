/* Kinga service worker: shows silent alarm banners from Web Push and opens the tracking view on tap.
   Payload (src/domain/push.ts webPayload): {title, body, url, tag, incidentId, kind, requireInteraction, vibrate, silent}. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (_) { d = { title: 'Kinga alert', body: event.data ? event.data.text() : '' }; }
  const title = d.title || 'Kinga alert';
  event.waitUntil(self.registration.showNotification(title, {
    body: d.body || '',
    tag: d.tag || 'kinga',
    renotify: true,
    silent: true, // never a sound: the store stays silent on-site
    requireInteraction: Boolean(d.requireInteraction),
    vibrate: Array.isArray(d.vibrate) ? d.vibrate : [],
    icon: 'icon.svg',
    badge: 'icon.svg',
    data: { url: d.url || '/', incidentId: d.incidentId },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const path = (event.notification.data && event.notification.data.url) || '/';
  const target = new URL('./#' + path, self.registration.scope).href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (w.url.startsWith(self.registration.scope)) { await w.focus(); return w.navigate(target); }
    }
    return self.clients.openWindow(target);
  })());
});

// Browsers rotate subscriptions now and then; tell the app so it can re-register with the backend.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(self.clients.matchAll({ type: 'window' }).then((ws) => ws.forEach((w) => w.postMessage({ type: 'kinga-push-resubscribe' }))));
});
