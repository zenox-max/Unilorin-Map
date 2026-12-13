/* UNILORIN Maps service worker — same-origin static caching for repeat
   visits and offline campus data. Cross-origin tiles (Esri/OpenFreeMap/AWS
   DEM) are deliberately NOT intercepted: they stay under each provider's
   HTTP caching/licensing terms. Bump CACHE_VERSION to invalidate. */
const CACHE_VERSION = "unilorin-static-v2";
const MAX_ENTRIES = 250;
const STATIC_RE = /\.(js|mjs|css|geojson|json|jpg|jpeg|png|svg|ico|webp|woff2)$/i;

async function trim(cache) {
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - MAX_ENTRIES; i++) await cache.delete(keys[i]);
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then((cache) => cache.add("/"))
      .then(() => self.skipWaiting())
      .catch(() => undefined),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(names.filter((n) => n !== CACHE_VERSION).map((n) => caches.delete(n))))
      .then(() => caches.open(CACHE_VERSION).then(trim))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // provider tiles: leave to HTTP cache
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((res) => {
          const copy = res.clone();
          caches.open(CACHE_VERSION).then((c) => c.put("/", copy)).catch(() => undefined);
          return res;
        })
        .catch(() => caches.match("/")),
    );
    return;
  }
  if (url.pathname.endsWith(".geojson")) {
    // Campus data updates must reach returning phones immediately:
    // network-first, cache only as offline fallback.
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_VERSION).then((c) => c.put(request, copy)).catch(() => undefined);
          }
          return res;
        })
        .catch(() => caches.match(request)),
    );
    return;
  }
  if (STATIC_RE.test(url.pathname)) {
    event.respondWith(
      caches.match(request).then((cached) => {
        if (cached) return cached;
        return fetch(request).then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_VERSION)
              .then((c) => c.put(request, copy).then(() => trim(c)))
              .catch(() => undefined);
          }
          return res;
        });
      }),
    );
  }
});
