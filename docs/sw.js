// Network first for the app shell, cached copy when offline. Never touches /api or /w (self-hosted relay).
// All paths are relative to this file, so the same worker works at / (Umbrel) and at /captions/ (GitHub Pages).
// Its scope is the folder it lives in, so on robroth.ca it can only ever control /captions/.
const C = "captions-v4";
const SHELL = ["./", "index.html", "help.html", "app.js", "app.css", "config.js", "mqtt_relay.js", "vendor/qr.js", "vendor/mqtt.min.js", "manifest.webmanifest", "icons/icon-192.png"];
const HOME = new URL("./", self.location).pathname;
self.addEventListener("install", (e) => { e.waitUntil(caches.open(C).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener("activate", (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== C).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin || !u.pathname.startsWith(HOME) || u.pathname.startsWith(HOME + "api/") || u.pathname.startsWith(HOME + "w/")) return;
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok) { const copy = r.clone(); caches.open(C).then((c) => c.put(e.request, copy)); }
    return r;
  }).catch(() => caches.match(e.request).then((r) => r || caches.match("index.html"))));
});
