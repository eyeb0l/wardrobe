const CACHE = "open-wardrobe-shell-v1";
const IMAGE_CACHE = "wardrobe-images-v1";
const SHELL_CACHE_PREFIX = "open-wardrobe-shell-";
const IMAGE_CACHE_PREFIX = "wardrobe-images-";
const ACTIVE_CACHES = new Set([CACHE, IMAGE_CACHE]);
const MAX_IMAGE_ENTRIES = 800;
const SHELL = ["/", "/manifest.webmanifest"];

const isWardrobeCache = (key) => key.startsWith(SHELL_CACHE_PREFIX) || key.startsWith(IMAGE_CACHE_PREFIX);

function isCacheableShellResponse(response) {
  const contentType = (response.headers?.get("content-type") || "").toLowerCase();
  return response.ok
    && !response.redirected
    && response.type !== "opaque"
    && response.type !== "opaqueredirect"
    && contentType.startsWith("text/html");
}

async function trimImages(cache) {
  const keys = await cache.keys();
  const overflow = keys.length - MAX_IMAGE_ENTRIES;
  if (overflow > 0) await Promise.all(keys.slice(0, overflow).map((request) => cache.delete(request)));
}

async function fetchAndCacheImage(request, cache) {
  const response = await fetch(request);
  const contentType = response.headers.get("content-type") || "";
  if (response.ok && !response.redirected && contentType.startsWith("image/")) {
    await cache.put(request, response.clone());
    await trimImages(cache);
  }
  return response;
}

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(Promise.all([
    caches.keys().then((keys) => Promise.all(
      keys
        .filter((key) => isWardrobeCache(key) && !ACTIVE_CACHES.has(key))
        .map((key) => caches.delete(key)),
    )),
  ]));
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;

  if (url.pathname.startsWith("/_ipx/")) {
    event.respondWith(caches.open(IMAGE_CACHE).then(async (cache) => {
      const cached = await cache.match(request);
      const update = fetchAndCacheImage(request, cache);
      if (cached) {
        event.waitUntil(update.catch(() => undefined));
        return cached;
      }
      return update;
    }));
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(fetch(request).then((response) => {
      if (isCacheableShellResponse(response)) {
        const copy = response.clone();
        event.waitUntil(caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => undefined));
      }
      return response;
    }).catch(() => caches.open(CACHE).then((cache) => cache.match(request).then((cached) => cached || cache.match("/")))));
  }
});
