const C='adra-v8';
const ASSETS=['.','index.html','store.html','style.css','store.css','ui.js','app.js','app2.js','app3.js',
  'app4.js','app5.js','app6.js','app7.js','app8.js','app9.js','app10.js','landing.html','landing.js','customer.html','customer.js','store.js','voice-parse.js','manifest.webmanifest','store-manifest.webmanifest',
  'icon.svg','vendor/leaflet/leaflet.css','vendor/leaflet/leaflet.js'];
self.addEventListener('install',e=>{ self.skipWaiting();
  e.waitUntil(caches.open(C).then(c=>c.addAll(ASSETS))); });
self.addEventListener('activate',e=>e.waitUntil(
  caches.keys().then(keys=>Promise.all(keys.filter(k=>k!==C).map(k=>caches.delete(k))))
    .then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{ if(e.request.url.includes('/api/'))return;
  e.respondWith(fetch(e.request).then(r=>{ const cp=r.clone();
    caches.open(C).then(c=>c.put(e.request,cp)); return r;
  }).catch(()=>caches.match(e.request))); });
