/* Keeps the app itself (pages, dictionary, speech engine code) on the phone so it opens
   without internet. The 1.26 GB sound model is stored separately by engine.js. */
const SHELL = "accent-coach-shell-v3";
const ORT = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/";

self.addEventListener("install", e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll([
    "./", "index.html", "engine.js", "cmu.json", "refpitch.json", "vocab.json", "manifest.webmanifest",
    "icon-180.png", "icon-192.png", "icon-512.png", "icon-maskable-512.png"
  ])).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => e.waitUntil(
  caches.keys()
    .then(ks => Promise.all(ks.filter(k => k.startsWith("accent-coach-shell-") && k !== SHELL).map(k => caches.delete(k))))
    .then(() => self.clients.claim())));

self.addEventListener("fetch", e => {
  const req = e.request, url = new URL(req.url);
  if (req.method !== "GET" || req.headers.has("range")) return;
  if (url.href.startsWith(ORT)) {
    // speech engine code never changes for a given version: use the saved copy first
    e.respondWith(caches.open(SHELL).then(async c => {
      const hit = await c.match(req.url);
      if (hit) return hit;
      const r = await fetch(req);
      if (r.ok) c.put(req.url, r.clone());
      return r;
    }));
  } else if (url.origin === location.origin) {
    // app files: get the latest when online, fall back to the saved copy offline
    e.respondWith(fetch(req).then(r => {
      if (r.ok) { const copy = r.clone(); caches.open(SHELL).then(c => c.put(req, copy)); }
      return r;
    }).catch(() => caches.match(req, { ignoreSearch: true }).then(r => r || caches.match("index.html"))));
  }
});
