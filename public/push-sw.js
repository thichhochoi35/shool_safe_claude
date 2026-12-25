self.addEventListener('push', (e) => {
  const d = e.data ? e.data.json() : {};
  e.waitUntil(self.registration.showNotification(d.title || 'SchoolWatch: có cảnh báo', {
    body: d.body, tag: d.tag, renotify: !!d.tag, silent: !!d.silent, requireInteraction: d.level === 1,
    icon: '/pwa-192x192.png', data: { url: '/' },
  }));
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window' }).then((w) => (w[0] ? w[0].focus() : clients.openWindow(e.notification.data.url))));
});
