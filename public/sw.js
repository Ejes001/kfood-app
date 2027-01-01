/* eslint-disable no-restricted-globals */
/**
 * Service Worker minimal — hanya meng-cache shell aplikasi statis agar
 * halaman tetap bisa dibuka saat sinyal terputus.
 *
 * PRIVASI & KEAMANAN:
 * - TIDAK pernah meng-cache /api/*, respons dengan Authorization, atau data pelanggan.
 * - Semua permintaan API dilewatkan ke jaringan (network-only).
 * - Precache hanya aset statis lokal (HTML/CSS/JS/font/gambar UI).
 */

const CACHE_NAME = 'kas-food-shell-v1';
const SHELL_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './icon.svg',
  './manifest.webmanifest',
  './vendor/fonts/fonts.css',
  './vendor/fonts/plus-jakarta-sans-latin.woff2',
  './vendor/fonts/plus-jakarta-sans-latin-ext.woff2',
  './vendor/leaflet/leaflet.css',
  './vendor/leaflet/leaflet.js',
  './vendor/leaflet/images/layers.png',
  './vendor/leaflet/images/layers-2x.png',
  './vendor/leaflet/images/marker-icon.png',
  './vendor/leaflet/images/marker-icon-2x.png',
  './vendor/leaflet/images/marker-shadow.png',
  './js/app.js',
  './js/admin.js',
  './js/api.js',
  './js/config.js',
  './js/courier.js',
  './js/courier-live.js',
  './js/device-assist.js',
  './js/map-loader.js',
  './js/offline-queue.js',
  './js/sound.js',
  './js/utils.js',
];

const FALLBACK_HTML = './index.html';

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await Promise.allSettled(
        SHELL_ASSETS.map((path) =>
          cache.add(new Request(new URL(path, self.registration.scope).href, { cache: 'reload' }))
        )
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith('kas-food-shell-') && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

function isApiOrAuthorized(request, url) {
  return url.pathname.includes('/api/') || request.headers.has('Authorization');
}

function cacheValidResponse(cache, request, response) {
  if (response && response.ok && response.type === 'basic') {
    try {
      cache.put(request, response.clone());
    } catch {
      // abaikan bila kuota penuh
    }
  }
  return response;
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  if (
    request.method !== 'GET' ||
    url.origin !== self.location.origin ||
    isApiOrAuthorized(request, url)
  ) {
    // API & permintaan eksternal (tile peta, Google Maps/WA): murni jaringan, tanpa cache SW.
    return;
  }

  const isNavigation = request.mode === 'navigate';
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      try {
        const response = await fetch(request);
        if (isNavigation && !response.ok) {
          return (await cache.match(FALLBACK_HTML)) || response;
        }
        cacheValidResponse(cache, request, response);
        return response;
      } catch {
        const cached = await cache.match(request, { ignoreSearch: true });
        if (cached) return cached;
        if (isNavigation) {
          const fallback = await cache.match(FALLBACK_HTML);
          if (fallback) return fallback;
        }
        return new Response(
          'Aplikasi sedang luring dan shell belum tersimpan. Sambungkan internet lalu muat ulang halaman.',
          { status: 503, statusText: 'Service Unavailable', headers: { 'Content-Type': 'text/plain; charset=utf-8' } }
        );
      }
    })()
  );
});
