/* ADRA service worker v13 — mobile/iPhone-safe updates.
 * Network-first for pages and JS/CSS (revalidating past the HTTP cache)
 * so a new deploy is never masked by a stale store on iOS; cache-first
 * only for immutable icons. Install tolerates individual asset
 * failures instead of failing the whole worker on slow mobile data. */
const C = 'adra-v14';
const ASSETS = ['.', 'index.html', 'store.html', 'style.css', 'store.css?v=store4', 'ui.js', 'app.js', 'app2.js', 'app3.js',
  'app4.js', 'app5.js', 'app6.js', 'app7.js', 'app8.js', 'app9.js', 'app10.js', 'landing.html', 'landing.js', 'customer.html', 'customer.js', 'store.js?v=store4', 'voice-parse.js', 'manifest.webmanifest', 'store-manifest.webmanifest',
  '/api/brand/logo.jpg', '/api/store/icon/180.png', '/api/store/icon/192.png', '/api/store/icon/512.png',
  'vendor/leaflet/leaflet.css', 'vendor/leaflet/leaflet.js'];
self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(caches.open(C).then(c =>
    Promise.allSettled(ASSETS.map(a => c.add(a)))));
});
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(keys => Promise.all(keys.filter(k => k !== C).map(k => caches.delete(k))))
    .then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/store/icon/') && url.pathname!=='/api/brand/logo.jpg') return;
  if (url.origin !== self.location.origin) return;
  const immutable = url.pathname.startsWith('/api/store/icon/') || url.pathname==='/api/brand/logo.jpg'
    || /\.(png|svg|woff2?)$/.test(url.pathname);
  if (immutable) {
    e.respondWith(caches.match(e.request, { ignoreSearch: true }).then(hit =>
      hit || fetch(e.request).then(r => {
        if (r.ok) { const cp = r.clone(); caches.open(C).then(c => c.put(e.request, cp)); }
        return r;
      })));
    return;
  }
  // Pages + JS/CSS/manifest: network-first with revalidation, so store
  // updates reach iPhone home-screen installs immediately; the cache
  // is only an offline fallback.
  e.respondWith(
    fetch(e.request, { cache: 'no-cache' }).then(r => {
      if (r.ok) { const cp = r.clone(); caches.open(C).then(c => c.put(e.request, cp)); }
      return r;
    }).catch(async () => {
      const hit = await caches.match(e.request, { ignoreSearch: true });
      if (hit) return hit;
      if (e.request.mode === 'navigate')
        return caches.match(url.pathname.startsWith('/store') ? 'store.html' : 'index.html');
      return Response.error();
    }));
});
