const CACHE_NAME = "hktg-shell-v13";
const SHELL_ASSETS = [
  "./",
  "./index.html",
  "./styles.css",
  "./manifest.json",
  "./icon.svg",
  "./js/app.js",
  "./js/api.js",
  "./js/icons.js",
  "./js/static_engine.js",
  "./js/i18n.js",
  "./js/state.js",
  "./js/ui.js",
  "./js/version.js",
  "./js/views/nearby.js",
  "./js/views/bookmarks.js",
  "./js/views/transfers.js",
  "./js/views/search.js"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  // Never intercept /api/ or /static-data/ (avoids iOS Safari SW fetch/cache bugs; static JSON uses ?v= versioning)
  if (url.pathname.includes("/api/") || url.pathname.includes("/static-data/")) return;

  event.respondWith(
    fetch(event.request)
      .then((resp) => {
        if (resp.ok && event.request.method === "GET") {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        }
        return resp;
      })
      .catch(async () => {
        const hit = await caches.match(event.request);
        return hit || new Response("Offline", { status: 503, statusText: "Offline" });
      })
  );
});
