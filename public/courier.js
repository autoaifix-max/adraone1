'use strict';
/* Separate courier web app. Same ADRA orders/database; courier sees own
 * assigned orders only. Offline: last today payload cached locally and
 * actions queued with a client_key the server dedupes on replay. */
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const LS={today:'adraCourierToday',queue:'adraCourierQueue',sound:'adraCourierSound'};
let state=null, map=null, mapLayer=null, watchId=null, lastNotifIds=new Set(), deferredInstall=null;

function toast(msg){const t=$('toast');t.textContent=msg;t.hidden=false;
  clearTimeout(toast._h);toast._h=setTimeout(()=>t.hidden=true,4200);}
function clientKey(){return 'ca-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,10);}
function queue(){try{return JSON.parse(localStorage.getItem(LS.queue)||'[]')}catch(e){return[]}}
function setQueue(q){localStorage.setItem(LS.queue,JSON.stringify(q));renderQueue();}
function renderQueue(){const n=queue().length;
  $('queueState').textContent=n?`إجراءات بانتظار المزامنة: ${n}`:'';}
async function api(path,opts={}){
  const r=await fetch(path,{headers:{'Content-Type':'application/json'},...opts});
  const body=await r.json().catch(()=>({}));
  if(!r.ok){const e=new Error(body.error||('خطأ '+r.status));e.status=r.status;throw e;}
  return body;
}
/* Queue an action when offline / network fails; server dedupes by client_key. */
async function courierAction(payload,{queueIfOffline=true}={}){
  const body={client_key:clientKey(),...payload};
  try{
    const r=await api('/api/courier-app/action',{method:'POST',body:JSON.stringify(body)});
    return r;
  }catch(e){
    if(queueIfOffline && (e instanceof TypeError || !navigator.onLine)){
      const q=queue();q.push(body);setQueue(q);
      toast('حُفظ الإجراء وسيُزامن عند عودة الشبكة دون تكرار');
      return {ok:true,queued:true};
    }
    throw e;
  }
}
async function flushQueue(){
  if(!navigator.onLine) return;
  let q=queue(); if(!q.length){renderQueue();return;}
  const left=[];
  for(const item of q){
    try{ await api('/api/courier-app/action',{method:'POST',body:JSON.stringify(item)}); }
    catch(e){ if(e.status===401){left.push(item,...q.slice(q.indexOf(item)+1));break;}
      /* Validation errors are final (e.g. already delivered): drop, don't loop. */
      if(!(e instanceof TypeError)) toast('إجراء متزامن رُفض: '+e.message);
      else left.push(item); }
  }
  setQueue(left);
  if(q.length&&!left.length) toast('زُومنت كل الإجراءات المحفوظة');
}
function beep(){ if(navigator.vibrate) navigator.vibrate([160,70,160]);
  if(localStorage.getItem(LS.sound)!=='1')return;
  try{const ctx=new (window.AudioContext||window.webkitAudioContext)();
    const o=ctx.createOscillator(),g=ctx.createGain();o.frequency.value=880;
    o.connect(g);g.connect(ctx.destination);g.gain.value=.12;o.start();
    setTimeout(()=>{o.stop();ctx.close();},350);}catch(e){}
}

function statusAr(s){return {new:'جديد',confirmed:'مؤكد',preparing:'قيد التجهيز',ready:'جاهز للاستلام من الفرع',
  out_for_delivery:'معي — خرجت للتوصيل',delivered:'تم التسليم',cancelled:'ملغي'}[s]||s;}
function slotText(o){return o.scheduled_slot?o.scheduled_slot.replace('T',' '):'أقرب وقت';}
function orderCard(o){
  const cls=o.status==='out_for_delivery'?'out':o.status==='delivered'?'done':'';
  return `<article class="order ${cls}">
    <div class="row between"><h3>${esc(o.code)}</h3><span class="badge ${o.status==='delivered'?'ok':o.status==='out_for_delivery'?'warn':''}">${esc(statusAr(o.status))}</span></div>
    <p class="meta">${esc(o.branch)} · ${esc(slotText(o))}${o.customer_neighborhood?' · حي '+esc(o.customer_neighborhood):''}</p>
    <p><b>${esc(o.customer_name)}</b>${o.customer_address?'<br>'+esc(o.customer_address):''}${o.note?'<br>ملاحظة: '+esc(o.note):''}</p>
    <ul class="items">${o.items.map(i=>`<li>${esc(i.product_name)} — ${i.qty} ${esc(i.unit)}</li>`).join('')}</ul>
    <p class="meta">الإجمالي عند التسليم: <b>${o.total_complete?esc(o.total_sar)+' ر.س':'يُؤكد عند تأكيد الطلب'}</b></p>
    <div class="actions">
      <a href="${esc(o.call_link)}">📞 اتصال</a>
      <a href="${esc(o.whatsapp_link)}" target="_blank" rel="noopener">واتساب</a>
      ${o.maps_link?`<a href="${esc(o.maps_link)}" target="_blank" rel="noopener">🧭 ملاحة</a>`:''}
      ${o.status==='ready'?`<button type="button" class="primary" data-pickup="${o.id}">استلمت — خروج للتوصيل</button>`:''}
      ${o.status==='out_for_delivery'?`<button type="button" class="primary" data-detail="${o.id}">تم التسليم — رمز العميل</button>`
        :`<button type="button" data-detail="${o.id}">التفاصيل والإجراءات</button>`}
    </div></article>`;
}
function render(){
  if(!state) return;
  $('loginBox').hidden=true;$('appBox').hidden=false;$('logoutBtn').hidden=false;
  $('who').textContent=state.courier.name+' · '+(state.courier.branches.map(b=>b.name_ar).join('، ')||'فروعه');
  const shift=state.shift;
  $('shiftState').textContent=shift?'وردية بدأت '+new Date(shift.started_at).toLocaleTimeString('ar-SA',{hour:'2-digit',minute:'2-digit'}):'لا وردية';
  $('shiftState').className='badge '+(shift?'ok':'warn');
  document.querySelectorAll('[data-status]').forEach(b=>
    b.classList.toggle('active',b.dataset.status===state.courier.status));
  const active=state.orders.filter(o=>o.status!=='delivered');
  $('ordersBadge').hidden=!active.length;$('ordersBadge').textContent=active.length;
  $('orders').innerHTML=state.orders.length?state.orders.map(orderCard).join('')
    :'<div class="card"><p>لا طلبات مسندة إليك الآن. عند إسناد طلب سيظهر هنا مع تنبيه.</p></div>';
  document.querySelectorAll('[data-detail]').forEach(b=>b.onclick=()=>openOrder(Number(b.dataset.detail)));
  document.querySelectorAll('[data-pickup]').forEach(b=>b.onclick=async()=>{
    b.disabled=true;
    try{const r=await courierAction({kind:'pickup',order_id:Number(b.dataset.pickup)});
      toast(r.queued?'حُفظ الاستلام للمزامنة':'استلمت الطلب — بالتوفيق');refresh({silent:true});}
    catch(e){b.disabled=false;toast(e.message);}});
  const p=state.performance||{};
  $('perf').innerHTML=[
    ['مسلّم اليوم',p.delivered_today??0],['نشط الآن',p.active_deliveries??active.length],
    ['متوسط الزمن',p.avg_delivery_minutes_today==null?'—':p.avg_delivery_minutes_today+' د'],
    ['تعذر اليوم',p.failed_today??0],
    ['التقييم',p.rating_avg==null?'—':p.rating_avg+' ('+(p.rating_count||0)+')'],
    ['مسلّم إجمالاً',p.delivered_total??0],
  ].map(([k,v])=>`<div class="perf"><b>${esc(v)}</b>${esc(k)}</div>`).join('');
  $('profile').innerHTML=`<p><b>${esc(state.courier.name)}</b><br>${esc(state.courier.email||'')}`+
    `${state.courier.phone?'<br>'+esc(state.courier.phone):''}`+
    `<br>الحالة: ${esc(state.courier.status_ar)} · حد الطلبات المتزامنة: ${esc(state.courier.max_active)}`+
    `${state.courier.zone?'<br>المنطقة: '+esc(state.courier.zone):''}</p>`;
  $('notifBadge').hidden=!state.notifications_open;$('notifBadge').textContent=state.notifications_open||'';
  $('notifs').innerHTML=state.notifications.length?state.notifications.map(n=>
    `<div class="notif"><b>${esc(n.title)}</b>${n.body?'<br><span class="hint">'+esc(n.body)+'</span>':''}`+
    `<div class="row"><button type="button" data-ack="${n.id}">اطلعت</button></div></div>`).join('')
    :'<p class="hint">لا إشعارات مفتوحة.</p>';
  document.querySelectorAll('[data-ack]').forEach(b=>b.onclick=async()=>{
    try{await api('/api/notifications/'+b.dataset.ack+'/ack',{method:'POST',body:'{}'});refresh();}
    catch(e){toast(e.message);}});
  $('routeList').innerHTML=state.route.length?state.route.map(r=>
    `<li><b>${esc(r.code)}</b> — ${esc(statusAr(r.status))}${r.neighborhood?' · '+esc(r.neighborhood):''}`+
    `${r.maps_link?` · <a href="${esc(r.maps_link)}" target="_blank" rel="noopener">ملاحة</a>`:''}</li>`).join('')
    :'<li class="hint">لا طلبات جاهزة أو خارجة للتوصيل الآن.</li>';
  const loc=state.location;
  $('locState').textContent=loc
    ?`تشارك موقعك الآن · آخر تحديث ${new Date(loc.updated_at).toLocaleTimeString('ar-SA')}`+
      `${loc.accuracy_m!=null?' · الدقة ±'+Math.round(loc.accuracy_m)+'م':''}${loc.stale?' · الموقع قديم':''}`
    :'لا تشارك موقعك الآن.';
  renderQueue(); renderPushState();
  if(map) drawMap();
}
async function refresh({silent=false}={}){
  try{
    await flushQueue();
    const fresh=await api('/api/courier-app/today');
    const newIds=new Set(fresh.notifications.map(n=>n.id));
    const freshNotifs=fresh.notifications.filter(n=>!lastNotifIds.has(n.id));
    if(state && freshNotifs.some(n=>['order_assigned','order_ready','order_late','push_test'].includes(n.kind))){
      beep(); toast(freshNotifs[0].title);
      if('Notification' in window&&Notification.permission==='granted'&&document.hidden)
        navigator.serviceWorker?.ready.then(r=>r.showNotification(freshNotifs[0].title,
          {body:freshNotifs[0].body||'',icon:'/api/store/icon/192.png',vibrate:[160,70,160],
           tag:'adra-'+freshNotifs[0].kind,data:{url:'/courier'}})).catch(()=>{});
    }
    lastNotifIds=newIds; state=fresh;
    localStorage.setItem(LS.today,JSON.stringify(fresh));
    $('offlineNote').hidden=true; render();
  }catch(e){
    if(e.status===401){showLogin();return;}
    const cached=localStorage.getItem(LS.today);
    if(cached && !state){state=JSON.parse(cached);render();}
    $('offlineNote').hidden=false;
    if(!silent) toast('تعذر التحديث: '+e.message);
  }
}
function showLogin(){$('loginBox').hidden=false;$('appBox').hidden=true;$('logoutBtn').hidden=true;state=null;}

/* رجوع داخلي: تبويب أو تفاصيل طلب = خطوة في سجل المتصفح، فزر
   رجوع الجوال يغلق التفاصيل/يعود للتبويب السابق ولا يخرج إلا من
   طلبات اليوم. قائمة المزامنة محفوظة فلا تضيع إجراءات. */
let courierNavDepth=0,courierNavPop=false,courierTab='today',courierModal=false;
function updateCourierBack(){ const b=$('courierBackBtn');
  if(b) b.hidden=!courierModal&&courierTab==='today'&&courierNavDepth===0; }
function pushCourierHistory(state){
  if(courierNavPop) return;
  courierNavDepth++;
  try{ history.pushState({...state,depth:courierNavDepth},'',
    location.pathname+location.search); }catch(e){}
  updateCourierBack();
}
try{ history.replaceState({courierTab:'today',depth:0},'',
  location.pathname+location.search); }catch(e){}
function showCourierTab(tab){
  document.querySelectorAll('[data-tab]').forEach(x=>
    x.classList.toggle('active',x.dataset.tab===tab));
  for(const t of ['today','map','perf','notifs'])
    $('tab-'+t).hidden=t!==tab;
  courierTab=tab;
  if(tab==='map') drawMap();
  updateCourierBack();
}
window.addEventListener('popstate',e=>{
  courierNavDepth=Math.max(0,Number(e.state?.depth||0));
  if(courierModal&&!e.state?.courierModal){
    courierModal=false; $('orderModal').hidden=true;
  }
  courierNavPop=true;
  if(e.state?.courierTab) showCourierTab(e.state.courierTab);
  courierNavPop=false; updateCourierBack();
});
if($('courierBackBtn')) $('courierBackBtn').onclick=()=>{
  if(courierNavDepth>0) history.back();
  else if(courierModal){ courierModal=false; $('orderModal').hidden=true; updateCourierBack(); }
  else showCourierTab('today');
};
function openOrder(id){
  const o=state.orders.find(x=>x.id===id); if(!o)return;
  $('orderTitle').textContent='طلب '+o.code;
  const canPickup=o.status==='ready', canDeliver=o.status==='out_for_delivery';
  $('orderDetail').innerHTML=`
    <p><span class="badge">${esc(statusAr(o.status))}</span> ${esc(o.branch)} · ${esc(slotText(o))}</p>
    <p><b>${esc(o.customer_name)}</b> · ${esc(o.customer_phone)}
    ${o.customer_neighborhood?'<br>الحي: '+esc(o.customer_neighborhood):''}
    ${o.customer_address?'<br>العنوان: '+esc(o.customer_address):''}
    ${o.note?'<br>ملاحظة: '+esc(o.note):''}</p>
    <ul class="items">${o.items.map(i=>`<li>${esc(i.product_name)} — ${i.qty} ${esc(i.unit)}${i.unit_price!=null?' · '+i.unit_price+' ر.س':''}</li>`).join('')}</ul>
    <p>الإجمالي عند التسليم: <b>${o.total_complete?esc(o.total_sar)+' ر.س':'يُؤكد عند تأكيد الطلب'}</b></p>
    <div class="row wrap">
      <a href="${esc(o.call_link)}"><button type="button">📞 اتصال بالعميل</button></a>
      <a href="${esc(o.whatsapp_link)}" target="_blank" rel="noopener"><button type="button">واتساب العميل</button></a>
      ${o.maps_link?`<a href="${esc(o.maps_link)}" target="_blank" rel="noopener"><button type="button">🧭 ملاحة للعنوان</button></a>`:''}
    </div>
    ${canPickup?'<button id="pickupBtn" class="big primary" type="button">استلمت من الفرع — خروج للتوصيل</button>':''}
    ${canDeliver?`<label>رمز تسليم العميل<input id="delCode" inputmode="numeric" autocomplete="one-time-code" placeholder="الرمز الذي يعطيك إياه العميل"></label>
      <label>أو صورة تسليم<input id="delPhoto" type="file" accept="image/png,image/jpeg,image/webp" capture="environment"></label>
      <button id="deliverBtn" class="big primary" type="button">تم التسليم</button>`:''}
    ${['ready','out_for_delivery'].includes(o.status)?`<label>سبب تعذر التسليم<input id="failReason" placeholder="مثال: العميل لا يرد"></label>
      <button id="failBtn" class="big danger-outline" type="button">تعذر التسليم — إعادة للجاهزية</button>`:''}
    <p id="orderErr" class="error" role="alert"></p>`;
  $('orderModal').hidden=false;
  courierModal=true; pushCourierHistory({courierTab,courierModal:id});
  const done=async(promise)=>{try{const r=await promise;
      toast(r.queued?'حُفظ الإجراء للمزامنة':'تم');refresh({silent:true});
      if(courierNavDepth>0) history.back();
      else {courierModal=false;$('orderModal').hidden=true;updateCourierBack();}}
    catch(e){$('orderErr').textContent=e.message;}};
  if(canPickup) $('pickupBtn').onclick=()=>done(courierAction({kind:'pickup',order_id:o.id}));
  if(canDeliver) $('deliverBtn').onclick=async()=>{
    const file=$('delPhoto').files[0]; let proof=null;
    if(file){ if(file.size>5*1024*1024){$('orderErr').textContent='حجم الصورة يتجاوز 5MB';return;}
      proof={filename:file.name,mime:file.type,
        data_base64:await new Promise(res=>{const r=new FileReader();
          r.onload=()=>res(String(r.result).split(',')[1]);r.readAsDataURL(file);})}; }
    done(courierAction({kind:'deliver',order_id:o.id,
      delivery_code:$('delCode').value.trim()||null,proof_photo:proof}));
  };
  const fb=$('failBtn'); if(fb) fb.onclick=()=>{
    const reason=$('failReason').value.trim();
    if(!reason){$('orderErr').textContent='سبب تعذر التسليم مطلوب';return;}
    done(courierAction({kind:'fail',order_id:o.id,reason}));};
}
$('modalClose').onclick=()=>{ if(courierNavDepth>0) history.back(); else { courierModal=false; $('orderModal').hidden=true; updateCourierBack(); } };
$('orderModal').addEventListener('click',e=>{if(e.target.id==='orderModal')$('modalClose').click();});

/* ---- map (Leaflet lazy-loaded only when the map tab opens) ---- */
function loadLeaflet(){
  return new Promise((resolve,reject)=>{
    if(window.L) return resolve();
    const css=document.createElement('link');css.rel='stylesheet';css.href='vendor/leaflet/leaflet.css';
    document.head.appendChild(css);
    const s=document.createElement('script');s.src='vendor/leaflet/leaflet.js';
    s.onload=resolve;s.onerror=reject;document.head.appendChild(s);
  });
}
async function drawMap(){
  try{ await loadLeaflet(); }catch(e){ $('locState').textContent='تعذر تحميل الخريطة؛ قائمة المسار أسفلها بديل كامل.'; return; }
  if(!map){ map=L.map('map'); L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    {attribution:'© OpenStreetMap contributors',maxZoom:19}).addTo(map); }
  if(mapLayer) mapLayer.remove();
  mapLayer=L.layerGroup().addTo(map);
  const pts=[];
  const add=(lat,lng,label)=>{ if(lat==null||lng==null)return;
    L.marker([lat,lng]).addTo(mapLayer).bindPopup(label); pts.push([lat,lng]); };
  if(state.location) add(state.location.lat,state.location.lng,'موقعي الآن');
  for(const b of state.courier.branches) add(b.lat,b.lng,'فرع '+esc(b.name_ar));
  for(const o of state.orders) if(o.customer_location)
    add(o.customer_location.lat,o.customer_location.lng,'طلب '+esc(o.code)+' — '+esc(o.customer_name));
  if(pts.length) map.fitBounds(pts,{padding:[30,30],maxZoom:15});
  else map.setView([26.09,43.98],12); /* Unaizah fallback view only */
  setTimeout(()=>map.invalidateSize(),80);
}

/* ---- location sharing: explicit consent, shift only ---- */
let lastLocSent=0,lastLocPos=null;
function sendLocation(pos){
  /* GPS fires every second or two; sending+refreshing each time drains
     battery and data. Send at most every 20s or after ~40m movement. */
  const now=Date.now();
  const moved=!lastLocPos||Math.abs(pos.coords.latitude-lastLocPos.lat)>0.00036
    ||Math.abs(pos.coords.longitude-lastLocPos.lng)>0.00036;
  if(now-lastLocSent<20000&&!moved) return;
  lastLocSent=now; lastLocPos={lat:pos.coords.latitude,lng:pos.coords.longitude};
  courierAction({kind:'location',location:{sharing:true,
    lat:pos.coords.latitude,lng:pos.coords.longitude,accuracy:pos.coords.accuracy}},
    {queueIfOffline:false}).then(()=>refresh({silent:true})).catch(e=>toast(e.message));
}
$('locStart').onclick=()=>{
  if(!state||!state.shift){toast('ابدأ الوردية أولاً؛ الموقع أثناء الوردية فقط');return;}
  if(!navigator.geolocation){toast('المتصفح لا يدعم تحديد الموقع');return;}
  $('locState').textContent='بانتظار إذن المتصفح وموقع GPS…';
  watchId=navigator.geolocation.watchPosition(sendLocation,
    e=>{$('locState').textContent='تعذر الموقع: '+e.message+' — اسمح بالموقع من إعدادات المتصفح.';},
    {enableHighAccuracy:true,maximumAge:15000,timeout:20000});
};
$('locStop').onclick=async()=>{
  if(watchId!==null){navigator.geolocation.clearWatch(watchId);watchId=null;}
  try{await courierAction({kind:'location',location:{sharing:false}});
    toast('أُوقفت مشاركة الموقع وحُذفت الإحداثيات');refresh({silent:true});}
  catch(e){toast(e.message);}
};

/* ---- shift / status / tabs / session ---- */
$('shiftStart').onclick=async()=>{try{await courierAction({kind:'shift_start'});
  toast('بدأت الوردية');refresh({silent:true});}catch(e){toast(e.message);}};
$('shiftEnd').onclick=async()=>{try{const r=await courierAction({kind:'shift_end'});
  if(watchId!==null){navigator.geolocation.clearWatch(watchId);watchId=null;}
  toast(r.warning||'انتهت الوردية وأُوقفت مشاركة الموقع');refresh({silent:true});}
  catch(e){toast(e.message);}};
document.querySelectorAll('[data-status]').forEach(b=>b.onclick=async()=>{
  try{await courierAction({kind:'status',status:b.dataset.status});
    if(b.dataset.status==='unavailable'&&watchId!==null){
      navigator.geolocation.clearWatch(watchId);watchId=null;}
    refresh({silent:true});}catch(e){toast(e.message);}});
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>{
  if(b.dataset.tab!==courierTab) pushCourierHistory({courierTab:b.dataset.tab});
  showCourierTab(b.dataset.tab);
});
$('refreshBtn').onclick=()=>refresh();
$('soundToggle').checked=localStorage.getItem(LS.sound)==='1';
$('soundToggle').onchange=e=>localStorage.setItem(LS.sound,e.target.checked?'1':'0');
$('loginBtn').onclick=async()=>{
  $('loginErr').textContent='';
  try{
    const r=await api('/api/login',{method:'POST',body:JSON.stringify(
      {email:$('email').value.trim(),password:$('password').value})});
    if(r.user.role!=='courier'){
      await api('/api/logout',{method:'POST',body:'{}'}).catch(()=>{});
      $('loginErr').textContent='هذا الحساب ليس مندوباً؛ استخدم نظام أدرى الرئيسي.';
      return;
    }
    $('password').value=''; await refresh();
  }catch(e){$('loginErr').textContent=e.message;}
};
$('password').addEventListener('keydown',e=>{if(e.key==='Enter')$('loginBtn').click();});
$('logoutBtn').onclick=async()=>{
  if(watchId!==null){navigator.geolocation.clearWatch(watchId);watchId=null;}
  await api('/api/logout',{method:'POST',body:'{}'}).catch(()=>{});
  localStorage.removeItem(LS.today); localStorage.removeItem(LS.queue); showLogin();
};
function netBadge(){const on=navigator.onLine;
  $('netBadge').textContent=on?'متصل':'دون اتصال';
  $('netBadge').className='badge '+(on?'ok':'off');}
window.addEventListener('online',()=>{netBadge();refresh({silent:true});});
window.addEventListener('offline',netBadge);
window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();deferredInstall=e;$('installBtn').hidden=false;});
$('installBtn').onclick=async()=>{ if(!deferredInstall)return;
  deferredInstall.prompt(); await deferredInstall.userChoice.catch(()=>{});
  deferredInstall=null;$('installBtn').hidden=true; };
if('serviceWorker' in navigator)
  navigator.serviceWorker.register('courier-sw.js',{scope:'courier'}).catch(()=>{});
netBadge(); renderQueue(); refresh({silent:true});
setInterval(()=>{ if(state&&navigator.onLine) refresh({silent:true}); },15000);

/* ---- Web Push: permission + subscription; polling/sound fallback ---- */
function urlB64ToUint8(base64){
  const pad='='.repeat((4-base64.length%4)%4);
  const raw=atob((base64+pad).replace(/-/g,'+').replace(/_/g,'/'));
  return Uint8Array.from(raw,c=>c.charCodeAt(0));
}
function renderPushState(){
  const el=$('pushState'); if(!el) return;
  const supported='serviceWorker' in navigator&&'PushManager' in window&&'Notification' in window;
  const subs=state?.push?.subscriptions||0;
  el.textContent=!supported
    ?'هذا المتصفح لا يدعم Web Push؛ البديل المفعّل: تحديث دوري كل 15 ثانية وصوت واهتزاز داخل التطبيق، وواتساب يدوي من الكاشير عند الحاجة. على آيفون ثبّت التطبيق على الشاشة الرئيسية وافتحه من الأيقونة ثم فعّل الإشعارات.'
    :Notification.permission==='denied'
      ?'إشعارات الجوال مرفوضة/محظورة لهذا الموقع. لفتحها: أيقونة القفل أو إعدادات الموقع بجانب العنوان ← الإشعارات ← سماح، ثم حدّث الصفحة واضغط زر التفعيل. على آيفون: ثبّت التطبيق على الشاشة الرئيسية ثم الإعدادات ← الإشعارات ← مناديب درة العنب ← سماح. حتى ذلك يعمل التحديث الدوري والصوت والاهتزاز.'
      :subs?'إشعارات الجوال مفعّلة على هذا الجهاز/الحساب، مع تحديث دوري وصوت واهتزاز داخل التطبيق.'
        :'اضغط «🔔 تفعيل إشعارات الجوال» فتظهر نافذة إذن المتصفح للقبول؛ لا تظهر إلا من ضغطتك. إشعاراتك للإسناد والجاهزية والتأخر فقط.';
  if($('pushTest')) $('pushTest').hidden=!subs;
  if($('pushDisable')) $('pushDisable').hidden=!subs;
  if($('pushEnable')) $('pushEnable').textContent=subs?'🔔 الإشعارات مفعّلة':'🔔 تفعيل إشعارات الجوال';
}
async function enablePush(){
  /* Permission window first, synchronously from the courier's tap. */
  if(!('serviceWorker' in navigator)||!('PushManager' in window)||!('Notification' in window)){
    toast('المتصفح لا يدعم Web Push؛ يعمل التحديث الدوري والصوت والاهتزاز'); renderPushState(); return;
  }
  const permissionPromise=Notification.requestPermission();
  try{
    const perm=await permissionPromise;
    if(perm!=='granted'){ toast('لم يُسمح بالإشعارات — خطوات فتح الإذن ظاهرة أسفل الزر'); renderPushState(); return; }
    const reg=await navigator.serviceWorker.ready;
    const cfg=await api('/api/courier-app/push/config');
    let sub=await reg.pushManager.getSubscription();
    if(!sub) sub=await reg.pushManager.subscribe({userVisibleOnly:true,
      applicationServerKey:urlB64ToUint8(cfg.public_key)});
    await api('/api/courier-app/push/subscribe',{method:'POST',body:JSON.stringify(sub.toJSON())});
    localStorage.setItem(LS.sound,'1'); $('soundToggle').checked=true;
    const test=await api('/api/courier-app/push/test',{method:'POST',body:'{}'}).catch(()=>null);
    toast(test?'✅ فُعّلت إشعارات الجوال وأُرسل إشعار تجريبي':'✅ فُعّلت إشعارات الجوال');
    if(navigator.vibrate) navigator.vibrate(120);
    await refresh({silent:true});
  }catch(e){ toast('تعذر تفعيل الإشعارات: '+e.message); renderPushState(); }
}
if($('pushEnable')) $('pushEnable').onclick=enablePush;
if($('pushTest')) $('pushTest').onclick=async()=>{ try{
  await api('/api/courier-app/push/test',{method:'POST',body:'{}'});
  toast('أُرسل إشعار تجريبي'); refresh({silent:true});
}catch(e){toast(e.message);} };
document.addEventListener('visibilitychange',()=>{ if(!document.hidden&&state) refresh({silent:true}); });

async function disablePush(){
  try{
    const reg=await navigator.serviceWorker.ready;
    const sub=await reg.pushManager.getSubscription();
    if(sub){
      await api('/api/courier-app/push/unsubscribe',{method:'POST',
        body:JSON.stringify({endpoint:sub.endpoint})}).catch(()=>null);
      await sub.unsubscribe();
    }
    toast('أُوقفت إشعارات الجوال على هذا الجهاز');
    await refresh({silent:true}); renderPushState();
  }catch(e){ toast(e.message); }
}
if($('pushDisable')) $('pushDisable').onclick=disablePush;
