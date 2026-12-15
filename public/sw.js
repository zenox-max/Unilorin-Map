/* UNILORIN Maps service worker — offline-first shell, data and tiles.
   TEMPLATE: scripts/generate-sw.mjs replaces __CACHE_VERSION__ and
   __PRECACHE_URLS__ in the built copy (dist/sw.js) at build time.
   - App shell + same-origin data: precached / network-first with cache fallback.
   - Map tiles (vector + satellite + DEM, cross-origin): cache-first in a
     stable tile cache that survives shell updates (offline packs live here).
   Bump by rebuilding — the generator hashes the precache list into the version. */
const CACHE_VERSION = "__CACHE_VERSION__";
const SHELL_CACHE = CACHE_VERSION + "-shell";
const DATA_CACHE = CACHE_VERSION + "-data";
const TILE_CACHE = "unilorin-tiles-v1";
const MAX_TILE_ENTRIES = 2500;
const PRECACHE_URLS = __PRECACHE_URLS__;
const STATIC_RE = /\.(js|mjs|css|png|svg|ico|webp|woff2|webmanifest)$/i;
const TILE_HOSTS = [
  "tiles.openfreemap.org",
  "services.arcgisonline.com",
  "tiles.stadiamaps.com",
  "elevation-tiles-prod.s3.amazonaws.com",
];

async function trim(cache, max) {
  try {
    const keys = await cache.keys();
    for (let i = 0; i < keys.length - max; i++) await cache.delete(keys[i]);
  } catch { /* best effort */ }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      for (const url of PRECACHE_URLS) {
        try { await cache.add(url); } catch { /* one bad asset must not fail install */ }
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = new Set([SHELL_CACHE, DATA_CACHE, TILE_CACHE]);
      const names = await caches.keys();
      await Promise.all(names.filter((n) => !keep.has(n)).map((n) => caches.delete(n)));
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  let url;
  try { url = new URL(request.url); } catch { return; }

  // Cross-origin map tiles: cache-first (offline packs + viewed areas).
  if (url.origin !== self.location.origin && TILE_HOSTS.includes(url.hostname)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(TILE_CACHE);
        const hit = await cache.match(request, { ignoreVary: true });
        if (hit) return hit;
        const res = await fetch(request);
        if (res && (res.ok || res.type === "opaque")) {
          const copy = res.clone();
          cache.put(request, copy).then(() => trim(cache, MAX_TILE_ENTRIES)).catch(() => undefined);
        }
        return res;
      })(),
    );
    return;
  }

  if (url.origin !== self.location.origin) return; // other cross-origin: leave alone

  // Document navigations: network-first, precached shell as offline fallback.
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((res) => {
          const copy = res.clone();
          caches.open(SHELL_CACHE).then((c) => c.put("/", copy)).catch(() => undefined);
          return res;
        })
        .catch(async () => (await caches.match("/")) || (await caches.match("/index.html"))),
    );
    return;
  }

  // Campus data: network-first so updates land immediately, cache as fallback.
  if (/\.(geojson|json)$/i.test(url.pathname)) {
    event.respondWith(
      (async () => {
        try {
          const res = await fetch(request);
          if (res.ok) {
            const copy = res.clone();
            caches.open(DATA_CACHE).then((c) => c.put(request, copy)).catch(() => undefined);
          }
          return res;
        } catch {
          const hit = (await caches.match(request, { ignoreVary: true })) || (await caches.open(DATA_CACHE).then((c) => c.match(request, { ignoreVary: true })));
          if (hit) return hit;
          throw new Error("offline and not cached: " + url.pathname);
        }
      })(),
    );
    return;
  }

  // App shell assets: cache-first.
  if (STATIC_RE.test(url.pathname)) {
    event.respondWith(
      (async () => {
        const hit = await caches.match(request, { ignoreSearch: true, ignoreVary: true });
        if (hit) return hit;
        const res = await fetch(request);
        if (res.ok) {
          const copy = res.clone();
          caches.open(SHELL_CACHE).then((c) => c.put(request, copy)).catch(() => undefined);
        }
        return res;
      })(),
    );
  }
});
