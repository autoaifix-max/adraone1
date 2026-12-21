/* Courier app service worker: app shell offline, API never cached here
 * (last today payload + action queue live in localStorage in courier.js). */
const C='adra-courier-v2';
const ASSETS=['courier.html','courier.css','courier.js','courier-manifest.webmanifest',
  '/api/brand/logo.jpg','/api/store/icon/192.png','vendor/leaflet/leaflet.css','vendor/leaflet/leaflet.js'];
self.addEventListener('install',e=>{ self.skipWaiting();
  e.waitUntil(caches.open(C).then(c=>c.addAll(ASSETS)).catch(()=>{})); });
self.addEventListener('activate',e=>e.waitUntil(
  caches.keys().then(keys=>Promise.all(
    keys.filter(k=>k.startsWith('adra-courier-')&&k!==C).map(k=>caches.delete(k))))
    .then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{
  const url=new URL(e.request.url);
  if(url.pathname.includes('/api/')) return; /* live data / queued actions only */
  e.respondWith(fetch(e.request).then(r=>{ const cp=r.clone();
      caches.open(C).then(c=>c.put(e.request,cp)); return r; })
    .catch(()=>caches.match(e.request,{ignoreSearch:true})
      .then(m=>m||caches.match('courier.html'))));
});
