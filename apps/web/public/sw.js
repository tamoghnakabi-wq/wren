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
  // An approval can be answered from the notification, where the browser shows buttons (Chrome and Edge; iPhones and
  // Safari don't). Approve is only there when the notification says everything it would do, and not on Android,
  // where a locked phone in someone else's hand shows it too.
  const a = data.approval && typeof data.approval.id === 'string' ? data.approval : null;
  const quick = a && a.whole === true && !/Android/i.test(self.navigator.userAgent);
  const actions = a ? [quick ? { action: 'approve', title: 'Approve' } : { action: 'open', title: 'Review' }, { action: 'deny', title: 'Deny' }] : [];
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || '',
      tag: data.tag || undefined,
      renotify: !!data.tag,
      icon: '/icon-192.png',
      badge: '/badge-72.png',
      actions,
      requireInteraction: !!a,
      data: { url: data.url || '/app', approval: a ? a.id : undefined },
    }),
  );
});

/** Answer an approval with the signed-in user's session. What went wrong is said in another notification. */
async function decide(id, approve, url) {
  let problem = '';
  try {
    const res = await fetch('/api/approvals/' + encodeURIComponent(id), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ approve, via: 'push' }),
    });
    const r = await res.json().catch(() => ({}));
    if (!res.ok) problem = r.error || 'Open Wren and answer there.';
    else if (r.status !== (approve ? 'approved' : 'denied')) problem = 'It was already answered, or it ran out.';
  } catch (e) {
    problem = 'There’s no connection. Open Wren and answer there.';
  }
  if (problem) await self.registration.showNotification(approve ? 'Couldn’t approve it' : 'Couldn’t deny it', { body: problem, tag: 'approval-' + id, icon: '/icon-192.png', badge: '/badge-72.png', data: { url } });
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const asked = event.notification.data && event.notification.data.approval;
  if (asked && (event.action === 'approve' || event.action === 'deny')) {
    event.waitUntil(decide(asked, event.action === 'approve', event.notification.data.url));
    return;
  }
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
