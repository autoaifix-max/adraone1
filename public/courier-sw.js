/* Courier app service worker: app shell offline, API never cached here
 * (last today payload + action queue live in localStorage in courier.js). */
const C='adra-courier-v7';
/* Leaflet (~160KB) loads lazily with the map tab and runtime-caches then;
   first courier install stays light on mobile data. */
const ASSETS=['courier.html','courier.css?v=courier4','courier.js?v=courier4','courier-manifest.webmanifest','mobile.js?v=mobile1',
  '/api/brand/logo.jpg','/api/store/icon/192.png'];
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

self.addEventListener('push',e=>{
  let d={title:'مناديب درة العنب',body:'لديك إشعار جديد',url:'/courier'};
  try{ if(e.data) d={...d,...e.data.json()}; }catch(err){ if(e.data) d.body=e.data.text(); }
  e.waitUntil(self.registration.showNotification(d.title,{
    body:d.body||'',icon:'/api/store/icon/192.png',badge:'/api/store/icon/192.png',
    tag:d.kind?('adra-'+d.kind):'adra-courier',renotify:true,
    vibrate:[160,70,160],data:{url:d.url||'/courier'}}));
});
self.addEventListener('notificationclick',e=>{
  e.notification.close();
  const url=(e.notification.data&&e.notification.data.url)||'/courier';
  e.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then(list=>{
    for(const c of list){ if(c.url.includes('/courier')&&'focus' in c) return c.focus(); }
    return clients.openWindow(url);
  }));
});
