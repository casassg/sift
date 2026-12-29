const CACHE_NAME = 'sift-pwa-v18';
const ASSETS = [
  './',
  './index.html',
  './styles.css?v=18',
  './config.js?v=18',
  './sift-hooks.js?v=18',
  './gmail-adapter.js?v=18',
  './gmail-reconciler.js?v=18',
  './mailbox-worker.js?v=18',
  './sift_ui.wasm?v=18',
  './sift_worker.wasm?v=18',
  './vendor/blood-dom.min.js?v=18',
  './vendor/purify.es.mjs',
  './manifest.webmanifest',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(req, { cache: 'no-cache' })
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req))
  );
});
