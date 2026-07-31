/*
 * MeshStrike service worker
 *
 * App-shell files are cached during installation. Cross-origin libraries and
 * Meshtastic SDK modules are cached as they are used, allowing subsequent
 * launches to work with limited or no network access.
 */
const CACHE_VERSION = 'meshstrike-pwa-v1';
const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './pwa.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  'https://cdn.jsdelivr.net/npm/vue@3.5.13/dist/vue.global.prod.js'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then(async cache => {
        // Cache local files as a group. Cache the CDN dependency separately so
        // a temporary CDN failure does not prevent the service worker install.
        await cache.addAll(APP_SHELL.filter(url => !url.startsWith('http')));
        try {
          await cache.add('https://cdn.jsdelivr.net/npm/vue@3.5.13/dist/vue.global.prod.js');
        } catch (error) {
          console.warn('[MeshStrike SW] Vue could not be pre-cached.', error);
        }
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys
        .filter(key => key !== CACHE_VERSION)
        .map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;

  const request = event.request;
  const url = new URL(request.url);
  const isNavigation = request.mode === 'navigate';
  const isAppFile = url.origin === self.location.origin;
  const isRuntimeDependency =
    url.hostname === 'cdn.jsdelivr.net' ||
    url.hostname === 'esm.sh' ||
    url.hostname === 'topedgedev.com';

  if (isNavigation) {
    event.respondWith(
      fetch(request)
        .then(response => {
          const copy = response.clone();
          caches.open(CACHE_VERSION).then(cache => cache.put('./index.html', copy));
          return response;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  if (isAppFile || isRuntimeDependency) {
    event.respondWith(
      caches.match(request).then(cached => {
        if (cached) return cached;
        return fetch(request).then(response => {
          // Cache successful and opaque cross-origin responses.
          if (response.ok || response.type === 'opaque') {
            const copy = response.clone();
            caches.open(CACHE_VERSION).then(cache => cache.put(request, copy));
          }
          return response;
        });
      })
    );
  }
});
