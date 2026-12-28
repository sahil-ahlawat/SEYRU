const CACHE_NAME = 'seyru-shell-v10';
const SHELL_FILES = [
  '/',
  '/style.css',
  '/app.js',
  '/qr.js',
  '/app.webmanifest',
  '/mark.svg',
  '/icon-180.png',
  '/icon-192.png',
  '/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_FILES)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith('seyru-shell-') && key !== CACHE_NAME) {
          await caches.delete(key);
        }
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const u = new URL(req.url);
  if (req.method !== 'GET' || u.origin !== location.origin || u.search || !SHELL_FILES.includes(u.pathname)) {
    return;
  }
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(u.pathname, clone)).catch(() => undefined);
        }
        return res;
      })
      .catch(async () => (await caches.open(CACHE_NAME)).match(u.pathname)),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const routeId = (event.notification.data && event.notification.data.routeId) || '';
  const targetUrl = routeId ? `/?chat=${encodeURIComponent(routeId)}` : '/';
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of wins) {
        if ('focus' in client) {
          await client.focus();
          client.postMessage({ type: 'open_chat', routeId });
          return;
        }
      }
      if (self.clients.openWindow) {
        await self.clients.openWindow(targetUrl);
      }
    })(),
  );
});
