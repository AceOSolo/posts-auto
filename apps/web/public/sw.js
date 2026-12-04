/**
 * Service worker de Rostra (M6, NOT-02) : affiche les notifications poussées par le serveur et
 * ouvre la bonne page au toucher. Rien d'autre : pas de cache hors ligne, pour ne jamais montrer
 * un post périmé à valider.
 */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  const title = typeof data.title === 'string' && data.title !== '' ? data.title : 'Rostra';
  event.waitUntil(
    self.registration.showNotification(title, {
      body: typeof data.body === 'string' ? data.body : '',
      tag: typeof data.tag === 'string' ? data.tag : undefined,
      icon: '/icones/rostra-192.png',
      badge: '/icones/rostra-badge-96.png',
      lang: 'fr',
      data: { url: typeof data.url === 'string' ? data.url : '/notifications' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  // Seulement une page de Rostra : jamais une adresse extérieure.
  const target = new URL(event.notification.data && event.notification.data.url ? event.notification.data.url : '/notifications', self.location.origin);
  if (target.origin !== self.location.origin) return;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      const open = windows.find((w) => w.url === target.href);
      return open ? open.focus() : self.clients.openWindow(target.href);
    }),
  );
});
