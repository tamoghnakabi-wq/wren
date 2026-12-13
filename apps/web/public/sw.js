// Wren service worker: Web Push notifications.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = { title: 'Wren', body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'Wren';
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || '',
      tag: data.tag || undefined,
      renotify: !!data.tag,
      icon: '/icon-192.png',
      badge: '/badge-72.png',
      data: { url: data.url || '/app' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const raw = (event.notification.data && typeof event.notification.data.url === 'string' && event.notification.data.url) || '/app';
  let dest = new URL('/app', self.location.origin);
  if (raw.startsWith('/') && !raw.startsWith('//') && !raw.includes('\\')) {
    try {
      const u = new URL(raw, self.location.origin);
      if (u.origin === self.location.origin && (u.pathname === '/app' || u.pathname.startsWith('/app/'))) dest = u;
    } catch {}
  }
  const url = dest.href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if (c.url.startsWith(self.location.origin) && 'focus' in c) {
          c.navigate(url);
          return c.focus();
        }
      }
      return self.clients.openWindow(url);
    }),
  );
});
