/* ADRA service worker v13 — mobile/iPhone-safe updates.
 * Network-first for pages and JS/CSS (revalidating past the HTTP cache)
 * so a new deploy is never masked by a stale store on iOS; cache-first
 * only for immutable icons. Install tolerates individual asset
 * failures instead of failing the whole worker on slow mobile data. */
const C = 'adra-v15';
const ASSETS = ['.', 'index.html', 'store.html', 'style.css', 'store.css?v=store5', 'ui.js', 'app.js', 'app2.js', 'app3.js',
  'app4.js', 'app5.js', 'app6.js', 'app7.js', 'app8.js', 'app9.js', 'app10.js', 'app11.js', 'app12.js', 'app13.js', 'landing.html', 'landing.js', 'customer.html', 'customer.js', 'store.js?v=store5', 'voice-parse.js', 'manifest.webmanifest', 'store-manifest.webmanifest',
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

self.addEventListener('push',e=>{
  let d={title:'متجر درة العنب',body:'لديك تحديث على طلبك',url:'/store'};
  try{ if(e.data) d={...d,...e.data.json()}; }catch(err){ if(e.data) d.body=e.data.text(); }
  e.waitUntil(self.registration.showNotification(d.title,{
    body:d.body||'',icon:'/api/store/icon/192.png',badge:'/api/store/icon/192.png',
    tag:d.kind?('adra-store-'+d.kind):'adra-store',renotify:true,
    vibrate:[160,70,160],data:{url:d.url||'/store'}}));
});
self.addEventListener('notificationclick',e=>{
  e.notification.close();
  const url=(e.notification.data&&e.notification.data.url)||'/store';
  e.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then(list=>{
    for(const c of list){ if(c.url.includes('/store')&&'focus' in c) return c.focus(); }
    return clients.openWindow(url);
  }));
});
