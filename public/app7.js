'use strict';
/* Courier + store-order operations + OpenStreetMap/Leaflet tracking.
 * Location is opt-in from the courier's own phone during a shift only. */
const $7=id=>document.getElementById(id);
let courierMap=null,courierMarkers=[],locationWatch=null,lastOrderIds=new Set(),ordersPoll=null;

function injectOpsUi(){
  const couriersTab=$7('tab-couriers');
  if(couriersTab&&!$7('courierOps')){
    const d=document.createElement('div'); d.id='courierOps';
    d.innerHTML=`<h4>حالتي وموقعي (للمندوب)</h4>
      <div class="row wrap"><label>حالة التوفر<select id="myCourierStatus">
        <option value="available">متاح</option><option value="busy">مشغول</option><option value="unavailable">غير متاح</option></select></label>
      <button type="button" id="myStatusSave">حفظ الحالة</button></div>
      <p class="hint">مشاركة الموقع اختيارية وبإذنك الصريح أثناء الوردية/التوصيل فقط. لا تتبع خفي ولا موقع خارج الوردية. الدقة تعتمد على GPS وإذن المتصفح؛ إبقاء الصفحة مفتوحة يحسّن التحديث.</p>
      <div class="row wrap"><button type="button" id="locStart">بدء مشاركة موقعي أثناء الوردية</button>
      <button type="button" id="locStop">إيقاف المشاركة وحذف موقعي</button></div>
      <p id="locOut" class="hint">الموقع غير مشارك من هذه الصفحة.</p>
      <h4>إشعاراتي</h4><div id="notifList"></div>
      <h4>خريطة المناديب والطلبات والفرعين</h4>
      <button type="button" id="mapLoad" class="big">تحديث الخريطة والقائمة</button>
      <div id="courierMap" class="map-box" aria-label="خريطة مواقع المناديب"></div>
      <p class="hint">© OpenStreetMap contributors · Leaflet. القائمة التالية بديل كامل عند تعذر بلاطات الخريطة.</p>
      <div id="mapList"></div>
      <h4>ملفات المناديب — تواصل وإسناد بلا حساب دخول</h4>
      <p class="hint">الملف يحمل الاسم ورقم واتساب للإسناد والتواصل فقط، ولا ينشئ كلمة مرور أو حساب دخول. حساب الدخول تنشئه الإدارة لاحقاً بكلمة يختارها أبو مانع. الرقم لا يظهر للعميل إلا عند خروج طلبه وبعد تفعيل الإدارة ذلك من الإعدادات.</p>
      <div id="profileList"></div>
      <div class="row wrap"><label>اسم المندوب<input id="profName"></label>
      <label>واتساب<input id="profPhone" placeholder="+9665..."></label>
      <label>حي/منطقة<input id="profZone" placeholder="اختياري"></label>
      <label>مدينة وفرع المندوب<select id="profBranch"></select></label>
      <button type="button" id="profCreate">إضافة ملف بلا حساب دخول</button></div>
      <h4>أداء المناديب اليوم</h4><button type="button" id="perfLoad">تحديث الأداء والتقارير اليومية</button>
      <div id="perfList"></div>`;
    couriersTab.insertBefore(d,couriersTab.children[2]||null);
  }
  const ordersTab=$7('tab-orders');
  if(ordersTab&&!$7('ordFilters2')){
    const d=document.createElement('div'); d.id='ordFilters2'; d.className='row wrap';
    d.innerHTML=`<label>بحث رقم/جوال/اسم/حي<input id="ordQ" type="search" placeholder="AD-… أو 05…"></label>
      <label>الفرع<select id="ordBranch"><option value="">كل فروعي</option></select></label>
      <label>التاريخ<input id="ordDate" type="date"></label>
      <label>القناة<select id="ordChannel"><option value="">الكل</option><option value="store">متجر</option>
      <option value="admin">إدارة</option><option value="whatsapp">واتساب</option></select></label>
      <label>التنفيذ<select id="ordFulfil"><option value="">الكل</option><option value="delivery">توصيل</option>
      <option value="pickup">استلام</option></select></label>`;
    const list=$7('orderList'); ordersTab.insertBefore(d,list);
    const n=document.createElement('div'); n.id='orderNotifList';
    ordersTab.insertBefore(n,d);
  }
  if($7('ordBranch')&&typeof me!=='undefined'&&me)
    $7('ordBranch').innerHTML='<option value="">كل فروعي</option>'+me.branches.map(b=>`<option value="${b.id}">${esc(b.name_ar)}</option>`).join('');
  if(typeof me!=='undefined'&&me) for(const [box,cls] of [['nc2Branches','nc2-branch'],['ncBranches','nc-branch']]){
    const el=$7(box); if(el&&!el.querySelector('input'))
      el.innerHTML='فرع المندوب: '+me.branches.map(b=>`<label><input type="checkbox" class="${cls}" value="${b.id}"> ${esc(b.name_ar)}</label>`).join(' ');
  }
  const nc=$7('nc2Create');
  if(nc&&!$7('nc2Zone')){
    nc.insertAdjacentHTML('beforebegin',`<label>حي/منطقة المندوب<input id="nc2Zone" placeholder="اختياري"></label>
      <label>حد طلبات متزامنة<input id="nc2Max" type="number" min="1" max="50" value="3"></label>
      <label>الحالة<select id="nc2Status"><option value="available">متاح</option><option value="busy">مشغول</option>
      <option value="unavailable">غير متاح</option></select></label>`);
  }
}
async function loadNotifications(targetId='notifList'){
  const el=$7(targetId); if(!el) return;
  try{ const d=await api('/api/notifications');
    el.innerHTML=d.rows.length?d.rows.map(n=>`<div class="line notif"><div><b>${esc(n.title)}</b>
      <small>${esc(n.created_at)}${n.branch?' · '+esc(n.branch):''}${n.body?' · '+esc(n.body):''}</small></div>
      <button onclick="ackNotif(${n.id})">تم</button></div>`).join('')
      :'<p class="hint">لا إشعارات مفتوحة.</p>';
    const badge=$7('navbadge-orders');
    if(badge&&d.open_count){badge.hidden=false;badge.textContent=d.open_count;}
  }catch(e){ el.textContent=e.message; }
}
window.ackNotif=async id=>{ await api(`/api/notifications/${id}/ack`,{method:'POST',body:'{}'});
  loadNotifications(); loadNotifications('orderNotifList'); };

/* ---- courier board (own orders for courier; active deliveries for staff) ---- */
async function loadCourierBoard7(){
  injectOpsUi();
  const targets=[$7('courierBoardList'),$7('boardList')].filter(Boolean);
  try{ const d=await api('/api/courier/board');
    const html=d.orders.length?d.orders.map(o=>`<div class="line courier-card"><div>
      <b>${esc(o.code)}</b> <span class="badge">${o.status==='ready'?'جاهز — استلم من الفرع':'مع المندوب'}</span>
      <small>${esc(o.branch)}${o.scheduled_slot?' · فتحة '+esc(o.scheduled_slot.replace('T',' ')):''}
      ${o.customer_neighborhood?' · حي '+esc(o.customer_neighborhood):o.delivery_zone?' · '+esc(o.delivery_zone):''}</small>
      <small>${esc(o.customer_name)} · ${esc(o.customer_phone)}${o.customer_address?' · '+esc(o.customer_address):''}</small>
      <small>${o.items.map(i=>esc(i.product_name)+' ×'+i.qty).join('، ')} · ${o.total_sar??'يُؤكد'} ر.س عند التسليم</small>
      ${o.delivery_failure_reason?`<small class="error">تعذر سابق: ${esc(o.delivery_failure_reason)}</small>`:''}
      <small><a href="${o.customer_call_link||('tel:'+esc(o.customer_phone))}">اتصال</a> ·
      <a href="${o.customer_whatsapp}" target="_blank" rel="noopener">واتساب العميل</a>
      ${o.maps_link?` · <a href="${o.maps_link}" target="_blank" rel="noopener">ملاحة العنوان</a>`:''}</small></div>
      <span class="ops-actions">
      ${o.status==='ready'?`<button onclick="boardTransition(${o.id},'out_for_delivery')">استلمت من الفرع</button>`:''}
      ${o.status==='out_for_delivery'?`<button onclick="boardDeliver(${o.id})">تسليم برمز</button>
        <label>صورة تسليم<input type="file" accept="image/png,image/jpeg,image/webp" onchange="boardProof(${o.id},this)"></label>`:''}
      <button onclick="failOrder(${o.id})">تعذر التسليم</button>
      <button onclick="printOrder7(${o.id})">فاتورة/ملصق</button></span></div>`).join('')
      :'<p>لا طلبات توصيل مسندة الآن.</p>';
    targets.forEach(t=>t.innerHTML=html);
    loadNotifications();
  }catch(e){ targets.forEach(t=>t.textContent=e.message); }
}
window.failOrder=async id=>{ const reason=prompt('سبب تعذر التسليم'); if(!reason) return;
  try{ await api(`/api/orders/${id}/fail-delivery`,{method:'POST',body:JSON.stringify({reason})});
    loadCourierBoard7(); if(typeof loadOrders==='function') loadOrders();
  }catch(e){ alert(e.message); } };
window.printOrder7=async id=>{ try{
  const r=await fetch(`/api/orders/${id}/print`,{headers:{Authorization:'Bearer '+token}});
  if(!r.ok) throw new Error((await r.json()).error||r.status);
  const blob=await r.blob(); window.open(URL.createObjectURL(blob),'_blank','noopener');
}catch(e){ alert(e.message); } };

/* ---- courier management + performance + map ---- */
async function loadCourierMgmt7(){
  injectOpsUi();
  try{ const {rows}=await api('/api/couriers'); couriers=rows;
    window.courierProfiles=await api('/api/courier-profiles').catch(()=>[]);
    if($7('profBranch')&&typeof me!=='undefined'&&me)
      $7('profBranch').innerHTML=me.branches.map(b=>`<option value="${b.id}">${esc(b.city||'')} — ${esc(b.name_ar)}</option>`).join('');
    if($7('profileList')) $7('profileList').innerHTML=window.courierProfiles.length
      ?window.courierProfiles.map(pr=>`<div class="line courier-card"><div><b>${esc(pr.name)}</b>
        <span class="badge">${esc(pr.status_ar)}</span> <span class="badge">${pr.has_login?'مرتبط بحساب دخول':'بلا حساب دخول'}</span>
        <small>${esc(pr.phone)} · ${pr.branch_ids.length?esc(pr.branches.map(b=>(b.city?b.city+' — ':'')+(b.name_ar||b.name)).join('، ')):'مدينة وفرع غير محددين — حددهما قبل الإسناد'} · نشط ${pr.active_orders}/${pr.max_active}</small></div>
        <span class="ops-actions"><a href="${pr.whatsapp_link}" target="_blank" rel="noopener"><button type="button">واتساب</button></a>
        <label>فرعه<select id="pb${pr.id}"><option value="">غير محدد</option>${(typeof me!=='undefined'&&me?me.branches:[]).map(b=>`<option value="${b.id}" ${pr.branch_ids.includes(b.id)?'selected':''}>${esc(b.name_ar)}</option>`).join('')}</select></label>
        <button onclick="saveProfileBranch7(${pr.id})">حفظ الفرع</button>
        <button onclick="toggleProfile7(${pr.id},${pr.active?0:1})">${pr.active?'إيقاف':'تفعيل'}</button></span></div>`).join('')
      :'<p>لا ملفات مناديب بعد.</p>';
    const html=rows.length?rows.map(c=>`<div class="line courier-card"><div>
      <b>${esc(c.name)}</b> <span class="badge">${c.active?esc(c.courier_status_ar):'موقوف'}</span>
      <small>${esc(c.email)}${c.phone?' · '+esc(c.phone):''} · ${c.branches.map(b=>esc(b.name_ar)).join('، ')||'بلا فرع'}
      ${c.courier_zone?' · منطقة '+esc(c.courier_zone):''}</small>
      <small>نشط ${c.active_deliveries}/${c.courier_max_active} · متبقٍ ${c.capacity_left} · سلّم ${c.delivered_total} · تعذر ${c.failed_total}</small>
      <div class="row wrap"><label>الحالة<select id="cs${c.id}">
        ${['available','busy','unavailable'].map(x=>`<option value="${x}" ${c.courier_status===x?'selected':''}>${{available:'متاح',busy:'مشغول',unavailable:'غير متاح'}[x]}</option>`).join('')}</select></label>
      <label>حد متزامن<input id="cm${c.id}" type="number" min="1" max="50" value="${c.courier_max_active}"></label>
      <label>الحي/المنطقة<input id="cz${c.id}" value="${esc(c.courier_zone||'')}"></label></div></div>
      <span class="ops-actions"><button onclick="saveCourier7(${c.id})">حفظ</button>
      <button onclick="toggleCourier7(${c.id},${c.active?0:1})">${c.active?'إيقاف':'تفعيل'}</button>
      ${c.whatsapp_link?`<a href="${c.whatsapp_link}" target="_blank" rel="noopener"><button type="button">واتساب</button></a>`:''}</span></div>`).join('')
      :'<p>لا مندوبين بعد. أنشئ أول حساب مندوب.</p>';
    if($7('courierMgmtList')) $7('courierMgmtList').innerHTML=html;
    if($7('courierList')) $7('courierList').innerHTML=html;
  }catch(e){ if($7('courierMgmtList')) $7('courierMgmtList').textContent=e.message; }
}
window.saveProfileBranch7=async id=>{ try{
  const v=$7('pb'+id).value;
  await api(`/api/courier-profiles/${id}`,{method:'PUT',body:JSON.stringify({branch_ids:v?[Number(v)]:[]})});
  loadCourierMgmt7(); toast('حُفظ فرع المندوب');
}catch(e){ alert(e.message); } };
window.toggleProfile7=async(id,active)=>{ try{
  await api(`/api/courier-profiles/${id}`,{method:'PUT',body:JSON.stringify({active:!!active})});
  loadCourierMgmt7();
}catch(e){ alert(e.message); } };
window.saveCourier7=async id=>{ try{
  await api(`/api/couriers/${id}`,{method:'PUT',body:JSON.stringify({
    courier_status:$7('cs'+id).value,courier_max_active:Number($7('cm'+id).value),
    courier_zone:$7('cz'+id).value||null})});
  loadCourierMgmt7(); loadCourierMap();
}catch(e){ alert(e.message); } };
window.toggleCourier7=async(id,active)=>{ try{
  await api(`/api/couriers/${id}`,{method:'PUT',body:JSON.stringify({active:!!active})});
  loadCourierMgmt7();
}catch(e){ alert(e.message); } };
async function loadPerformance(){
  injectOpsUi(); const el=$7('perfList'); if(!el) return;
  try{ const d=await api('/api/couriers/performance');
    el.innerHTML=d.rows.length?d.rows.map(c=>`<div class="line"><div><b>${esc(c.name)}</b>
      <span class="badge">${c.active?esc(c.courier_status_ar):'موقوف'}</span>
      <small>سلّم اليوم ${c.delivered_today} · إجمالي ${c.delivered_total} · نشط ${c.active_deliveries}
      · متوسط زمن اليوم ${c.avg_delivery_minutes_today??'—'} دقيقة · تعذر اليوم ${c.failed_today}
      · تقييم ${c.rating_avg??'—'} (${c.rating_count})</small></div>
      <span class="ops-actions">${c.whatsapp_link?`<a href="${c.whatsapp_link}" target="_blank" rel="noopener"><button type="button">تقرير واتساب</button></a>`:''}
      <button onclick="copyPerf(${c.courier_id})">نسخ التقرير</button></span></div>`).join('')
      :'<p>لا مندوبين بعد.</p>';
    window._perfRows=d.rows;
  }catch(e){ el.textContent=e.message; }
}
window.copyPerf=id=>{ const r=(window._perfRows||[]).find(x=>x.courier_id===id);
  if(r) navigator.clipboard?.writeText(r.daily_report).then(()=>toast('نُسخ التقرير اليومي')); };
function pinIcon(label,cls=''){
  return window.L?L.divIcon({className:'',html:`<div class="map-pin ${cls}">${esc(label)}</div>`,
    iconSize:[38,34],iconAnchor:[19,17]}):null;
}
async function loadCourierMap(){
  injectOpsUi(); const list=$7('mapList'); if(!list) return;
  try{ const d=await api('/api/couriers/map');
    const points=[];
    list.innerHTML=`<p class="hint">${esc(d.map.note)} · الموقع القديم: أكثر من ${d.stale_minutes} دقائق.</p>`
      +'<h5>المناديب</h5>'+(d.couriers.map(c=>`<div class="line"><div><b>${esc(c.name)}</b>
        <span class="badge">${esc(c.location_status)}</span>
        <small>${esc(c.courier_status_ar)} · نشط ${c.active_deliveries}/${c.courier_max_active}
        ${c.location?` · ${c.location.lat.toFixed(5)}, ${c.location.lng.toFixed(5)} · دقة ${c.location.accuracy_m??'—'}م · قبل ${c.location.age_minutes} دقيقة`:' · لا إحداثيات مشاركة'}</small></div>
        <span>${c.location?`<a href="https://www.openstreetmap.org/?mlat=${c.location.lat}&mlon=${c.location.lng}#map=16/${c.location.lat}/${c.location.lng}" target="_blank" rel="noopener">فتح الموقع</a>`:''}</span></div>`).join('')||'<p>لا مناديب.</p>')
      +'<h5>الطلبات النشطة</h5>'+(d.orders.map(o=>`<div class="line"><div><b>${esc(o.code)}</b>
        <span class="badge">${o.status==='ready'?'جاهز':'مع المندوب'}</span>
        <small>${esc(o.branch)} · ${esc(o.customer_name)}${o.customer_neighborhood?' · حي '+esc(o.customer_neighborhood):''}
        ${o.courier_name?' · '+esc(o.courier_name):' · بلا مندوب'}
        ${o.customer_location?` · موقع عميل ${o.customer_location.lat.toFixed(5)}, ${o.customer_location.lng.toFixed(5)}`:' · لا إحداثيات عميل'}</small></div><span></span></div>`).join('')||'<p>لا طلبات نشطة.</p>')
      +'<h5>الفرعان</h5>'+d.branches.map(b=>`<div class="line"><div><b>${esc(b.name_ar)}</b>
        <small>${b.lat!==null?b.lat+', '+b.lng:esc(b.location_note)}</small></div><span></span></div>`).join('');
    await ensureLeaflet().catch(()=>null);
    if(!window.L){ list.insertAdjacentHTML('afterbegin','<p class="error">تعذرت مكتبة الخريطة؛ القائمة والإحداثيات أدناه هي البديل.</p>'); return; }
    if(!courierMap){
      courierMap=L.map('courierMap',{scrollWheelZoom:true}).setView([26.09,43.98],12);
      L.tileLayer(d.map.tile_url,{maxZoom:19,attribution:d.map.attribution}).addTo(courierMap);
    }
    courierMarkers.forEach(m=>m.remove()); courierMarkers=[];
    const add=(lat,lng,label,cls,popup)=>{ if(lat===null||lat===undefined) return;
      const m=L.marker([lat,lng],{icon:pinIcon(label,cls)}).addTo(courierMap).bindPopup(popup);
      courierMarkers.push(m); points.push([lat,lng]); };
    d.branches.forEach(b=>add(b.lat,b.lng,'فرع','branch',`<b>${esc(b.name_ar)}</b>`));
    d.couriers.forEach(c=>{ if(c.location) add(c.location.lat,c.location.lng,'مندوب',
      c.location.stale?'stale':'',`<b>${esc(c.name)}</b><br>${esc(c.location_status)}<br>قبل ${c.location.age_minutes} دقيقة`); });
    d.orders.forEach(o=>{ if(o.customer_location) add(o.customer_location.lat,o.customer_location.lng,
      'طلب','order',`<b>${esc(o.code)}</b><br>${esc(o.customer_name)}`); });
    if(points.length) courierMap.fitBounds(points,{padding:[35,35],maxZoom:16});
    setTimeout(()=>courierMap.invalidateSize(),80);
  }catch(e){ list.textContent=e.message; }
}

/* ---- own status + explicit location sharing ---- */
async function sendLocation(pos){
  const r=await api('/api/courier/location',{method:'POST',body:JSON.stringify({
    sharing:true,lat:pos.coords.latitude,lng:pos.coords.longitude,accuracy:pos.coords.accuracy})});
  if($7('locOut')) $7('locOut').textContent=`موقعك يُشارك الآن أثناء الوردية · دقة تقريبية ${Math.round(pos.coords.accuracy||0)}م · آخر تحديث ${new Date().toLocaleTimeString('ar-SA')}. اضغط الإيقاف عند انتهاء الوردية.`;
  return r;
}
function bindCourierOps(){
  injectOpsUi();
  if($7('myStatusSave')) $7('myStatusSave').onclick=async()=>{ try{
    await api('/api/courier/status',{method:'POST',body:JSON.stringify({status:$7('myCourierStatus').value})});
    toast('حُفظت حالة التوفر');
  }catch(e){ alert(e.message); } };
  if($7('locStart')) $7('locStart').onclick=()=>{
    if(!navigator.geolocation) return alert('المتصفح لا يدعم تحديد الموقع؛ جرّب Chrome على Android أو Safari على iPhone واسمح بالموقع.');
    if($7('locOut')) $7('locOut').textContent='جارٍ طلب إذن الموقع من المتصفح…';
    locationWatch=navigator.geolocation.watchPosition(
      pos=>sendLocation(pos).catch(e=>{ if($7('locOut')) $7('locOut').textContent=e.message; }),
      e=>{ if($7('locOut')) $7('locOut').textContent='تعذر الموقع: '+e.message+' — اسمح بالموقع الدقيق لهذا الموقع من إعدادات المتصفح.'; },
      {enableHighAccuracy:true,maximumAge:15000,timeout:20000});
  };
  if($7('locStop')) $7('locStop').onclick=async()=>{ try{
    if(locationWatch!==null) navigator.geolocation.clearWatch(locationWatch);
    locationWatch=null;
    const r=await api('/api/courier/location',{method:'POST',body:JSON.stringify({sharing:false})});
    if($7('locOut')) $7('locOut').textContent=r.note;
  }catch(e){ alert(e.message); } };
  if($7('profCreate')) $7('profCreate').onclick=async()=>{ try{
    await api('/api/courier-profiles',{method:'POST',body:JSON.stringify({
      name:$7('profName').value,phone:$7('profPhone').value,zone:$7('profZone').value||null,branch_ids:$7('profBranch')?.value?[Number($7('profBranch').value)]:[]})});
    loadCourierMgmt7(); toast('أُضيف ملف المندوب بلا حساب دخول');
  }catch(e){ alert(e.message); } };
  if($7('mapLoad')) $7('mapLoad').onclick=loadCourierMap;
  if($7('perfLoad')) $7('perfLoad').onclick=loadPerformance;
  const nc=$7('nc2Create');
  if(nc&&!nc.dataset.ops7){ nc.dataset.ops7='1';
    nc.onclick=async()=>{ try{
      await api('/api/couriers',{method:'POST',body:JSON.stringify({name:$7('nc2Name').value,
        email:$7('nc2Email').value,phone:$7('nc2Phone').value||null,password:$7('nc2Pass').value,
        branch_ids:[...document.querySelectorAll('.nc2-branch:checked')].map(x=>Number(x.value)),courier_zone:$7('nc2Zone')?.value||null,
        courier_max_active:Number($7('nc2Max')?.value||3),courier_status:$7('nc2Status')?.value||'available'})});
      $7('nc2Pass').value=''; loadCourierMgmt7(); toast('أُنشئ حساب المندوب');
    }catch(e){ alert(e.message); } };
  }
}

/* ---- order management ---- */
async function loadOrders7(){
  injectOpsUi(); await loadCourierMgmt7().catch(()=>{});
  const params=new URLSearchParams();
  const put=(k,id)=>{ const v=$7(id)?.value; if(v) params.set(k,v); };
  put('status','ordStatus'); put('q','ordQ'); put('branch_id','ordBranch');
  put('date','ordDate'); put('channel','ordChannel'); put('fulfillment','ordFulfil');
  const savedAssign={};
  document.querySelectorAll('[id^="ordCourier"]').forEach(sel=>{ if(sel.value) savedAssign[sel.id]=sel.value; });
  try{ const {rows}=await api('/api/orders'+(params.toString()?'?'+params:''));
    const fresh=rows.filter(o=>o.status==='new'&&!lastOrderIds.has(o.id));
    if(lastOrderIds.size&&fresh.length&&typeof Notification!=='undefined'&&Notification.permission==='granted')
      new Notification('طلب جديد في أدرى',{body:fresh.map(o=>o.code).join('، ')});
    lastOrderIds=new Set(rows.map(o=>o.id));
    $7('orderList').innerHTML=rows.length?rows.map(o=>`<div class="line courier-card"><div>
      <b>${esc(o.code)}</b> <span class="badge">${esc(o.status_ar)}</span> <span class="badge">${esc(o.channel)}</span>
      ${o.status==='new'?'<span class="badge">جديد</span>':''}
      <small>${esc(o.branch)} · ${esc(o.customer_name)} ${esc(o.customer_phone)}
      ${o.customer_neighborhood?' · حي '+esc(o.customer_neighborhood):''}${o.customer_address?' · '+esc(o.customer_address):''}</small>
      <small>${o.items.map(i=>`${esc(i.product_name)} ×${i.qty}`).join('، ')} · ${o.total_complete?o.total_sar+' ر.س':'الإجمالي يُؤكد'}
      · الدفع عند التسليم${o.courier_name?' · المندوب '+esc(o.courier_name):''}</small>
      <small>${o.fulfillment==='delivery'?'توصيل'+(o.delivery_zone?' '+esc(o.delivery_zone):'')+(o.delivery_fee?' رسوم '+o.delivery_fee+' ر.س':' مجاني')+(o.delivery_needs_confirmation?' · ⚠ تأكيد قرب العميل':'')+(o.delivery_fee_reason?' · '+esc(o.delivery_fee_reason):''):'استلام'}
      ${o.scheduled_slot?' · فتحة '+esc(o.scheduled_slot.replace('T',' ')):''}
      ${o.discount_sar?' · خصم '+o.discount_sar+(o.coupon_code?' ('+esc(o.coupon_code)+')':''):''}
      ${o.delivery_failure_reason?' · تعذر: '+esc(o.delivery_failure_reason):''}
      ${o.rejection_reason?' · سبب الرفض/الإلغاء: '+esc(o.rejection_reason):''}</small>
      <small><a href="tel:${esc(o.customer_phone)}">اتصال</a> ·
      <a href="https://wa.me/${esc(String(o.customer_phone).replace(/\D/g,'').replace(/^0/,'966'))}?text=${encodeURIComponent('طلب درة العنب '+o.code+' حالته '+o.status_ar)}" target="_blank" rel="noopener">واتساب العميل</a></small></div>
      <span class="ops-actions">
      ${o.fulfillment==='delivery'&&['new','confirmed','preparing','ready','out_for_delivery'].includes(o.status)
        ?`<select id="ordCourier${o.id}"><option value="">اختر مندوباً</option>
          ${(window.courierProfiles||[]).filter(pr=>pr.active).map(pr=>`<option value="p:${pr.id}" ${o.courier_profile_id===pr.id?'selected':''}>${esc(pr.name)} (ملف بلا دخول · ${esc(pr.status_ar)} ${pr.active_orders}/${pr.max_active})</option>`).join('')}${couriers.filter(c=>c.active).map(c=>`<option value="${c.id}" ${o.courier_id===c.id?'selected':''}>${esc(c.name)} (${esc(c.courier_status_ar)} ${c.active_deliveries}/${c.courier_max_active})</option>`).join('')}</select>
          <button onclick="suggestAssign(${o.id})">اقتراح إسناد</button>
          <button onclick="assignOrder7(${o.id})">${o.courier_id?'إعادة إسناد':'إسناد باعتماد المشرف'}</button>`:''}
      ${(NEXT[o.status]||[]).map(([s,label])=>`<button onclick="ordTransition7(${o.id},'${s}')">${label}</button>`).join('')}
      ${['ready','out_for_delivery'].includes(o.status)?`<button onclick="failOrder(${o.id})">تعذر</button>`:''}
      <button onclick="printOrder7(${o.id})">فاتورة/ملصق</button></span>
      <small id="assignOut${o.id}"></small></div>`).join('')
      :'<p>لا طلبات مطابقة للفلاتر.</p>';
    for(const [id,v] of Object.entries(savedAssign)){ const sel=$7(id); if(sel&&!sel.value) sel.value=v; }
    // Preselect the suggested courier for new unassigned delivery orders so
    // assignment is: open orders -> confirm assign (2 clicks).
    for(const o of rows.filter(o=>o.status==='new'&&o.fulfillment==='delivery'&&!o.courier_id&&!o.courier_profile_id)){
      const sel=$7('ordCourier'+o.id); if(!sel||sel.value) continue;
      api(`/api/orders/${o.id}/assignment-suggestion`).then(d=>{
        const v=d.suggested_courier_profile_id?'p:'+d.suggested_courier_profile_id:(d.suggested_courier_id||'');
        if(v&&!sel.value){ sel.value=String(v);
          const out=$7('assignOut'+o.id);
          const best=d.candidates.find(c=>c.eligible);
          if(out&&best) out.textContent='المقترح مختار مسبقاً: '+best.name+' ('+best.reasons.join('، ')+') — اضغط إسناد للاعتماد';
        }
      }).catch(()=>{});
    }
    loadNotifications('orderNotifList');
  }catch(e){ $7('orderList').textContent=e.message; }
}
window.suggestAssign=async id=>{ try{
  const d=await api(`/api/orders/${id}/assignment-suggestion`);
  const el=$7('assignOut'+id);
  if(el) el.textContent=d.candidates.length
    ?d.candidates.map(c=>`${c.name}: ${c.eligible?'مؤهل':'غير مؤهل'} (${c.reasons.join('، ')})`).join(' | ')
    :'لا مناديب بعد.';
  if($7('ordCourier'+id)) $7('ordCourier'+id).value=d.suggested_courier_profile_id?'p:'+d.suggested_courier_profile_id:(d.suggested_courier_id||'');
}catch(e){ alert(e.message); } };
window.assignOrder7=async id=>{ try{
  const v=$7('ordCourier'+id)?.value||'';
  if(!v) return alert('اختر مندوباً أو اضغط اقتراح إسناد');
  const body=v.startsWith('p:')?{courier_profile_id:Number(v.slice(2))}:{courier_id:Number(v)};
  const r=await api(`/api/orders/${id}/assign`,{method:'POST',body:JSON.stringify(body)});
  toast('أُسند الطلب إلى '+r.courier_name);
  const out=$7('assignOut'+id);
  if(out) out.innerHTML=r.courier_whatsapp_link
    ?`أُسند إلى ${esc(r.courier_name)} · <a href="${r.courier_whatsapp_link}" target="_blank" rel="noopener"><button type="button">واتساب المندوب بالملخص</button></a>`
    :'أُسند إلى '+esc(r.courier_name);
  setTimeout(loadOrders7,4000);
}catch(e){ alert(e.message); } };
window.ordTransition7=async(id,status)=>{ try{
  const body={status};
  if(status==='out_for_delivery'){ const v=$7('ordCourier'+id)?.value||''; if(v&&!v.startsWith('p:')) body.courier_id=Number(v); }
  if(status==='cancelled'){ body.note=prompt('سبب الرفض/الإلغاء'); if(!body.note) return; }
  if(status==='delivered'&&me.role==='courier') body.delivery_code=prompt('رمز تأكيد التسليم من العميل')||'';
  await api(`/api/orders/${id}/transition`,{method:'POST',body:JSON.stringify(body)});
  loadOrders7(); loadCourierBoard7();
}catch(e){ alert(e.message); } };

/* settings additions */
async function loadAuthority7(){ try{
  const a=await api('/api/ai/authority');
  if($7('setAiAuthority')) $7('setAiAuthority').value=a.level;
  if($7('setAiMaxDiscount')) $7('setAiMaxDiscount').value=a.limits.max_discount_percent;
  if($7('setAiMaxUses')) $7('setAiMaxUses').value=a.limits.max_coupon_uses;
  if($7('setAiMaxTransfer')) $7('setAiMaxTransfer').value=a.limits.max_transfer_qty;
  if($7('setAiMaxPrep')) $7('setAiMaxPrep').value=a.limits.max_prep_qty;
  if($7('aiAuthorityOut')) $7('aiAuthorityOut').textContent=a.note+(a.emergency_stop?' · الإيقاف الطارئ مفعّل الآن':'');
}catch(e){} }
async function loadSettings7(){ loadAuthority7(); try{
  const s=await api('/api/settings');
  if($7('setCustLoc')) $7('setCustLoc').value=s.customer_location_tracking_enabled||'0';
  if($7('setCourierWa')) $7('setCourierWa').value=s.expose_courier_whatsapp_to_customer||'0';
  if($7('setLocStale')) $7('setLocStale').value=s.courier_location_stale_minutes||5;
  if($7('setOrderLate')) $7('setOrderLate').value=s.order_late_minutes||60;
  if($7('setWorkHours')) $7('setWorkHours').value=s.work_hours_enforced||'0';
}catch(e){} }
const prevSetSave7=$7('setSave')?.onclick;
if($7('setSave')) $7('setSave').onclick=async()=>{
  if(prevSetSave7) await prevSetSave7();
  try{ await api('/api/settings',{method:'PUT',body:JSON.stringify({
    customer_location_tracking_enabled:$7('setCustLoc')?.value||'0',expose_courier_whatsapp_to_customer:$7('setCourierWa')?.value||'0',
    courier_location_stale_minutes:$7('setLocStale')?.value||'5',
    order_late_minutes:$7('setOrderLate')?.value||'60',
    work_hours_enforced:$7('setWorkHours')?.value||'0'})});
  }catch(e){ alert(e.message); }
};

if($7('aiAuthoritySave')) $7('aiAuthoritySave').onclick=async()=>{ try{
  const level=$7('setAiAuthority').value; let confirm=null;
  if(level==='max_auto'){ confirm=prompt('تأكيد صريح: اكتب «أفعّل أقصى تنفيذ» لتفعيل أقصى تنفيذ تلقائي ضمن الحدود الصلبة');
    if(confirm!=='أفعّل أقصى تنفيذ') return alert('لم يُفعّل أقصى تنفيذ؛ التأكيد غير مطابق'); }
  const a=await api('/api/ai/authority',{method:'PUT',body:JSON.stringify({level,confirm,limits:{
    max_discount_percent:Number($7('setAiMaxDiscount').value),max_coupon_uses:Number($7('setAiMaxUses').value),
    max_transfer_qty:Number($7('setAiMaxTransfer').value),max_prep_qty:Number($7('setAiMaxPrep').value)}})});
  toast('صلاحية الذكاء الآن: '+a.level_ar); loadAuthority7();
}catch(e){ alert(e.message); } };
if($7('aiEmergencyStop')) $7('aiEmergencyStop').onclick=async()=>{ try{
  await api('/api/ai/authority/emergency-stop',{method:'POST',body:JSON.stringify({stop:true})});
  toast('توقف تنفيذ الذكاء فوراً'); loadAuthority7();
}catch(e){ alert(e.message); } };
if($7('aiEmergencyResume')) $7('aiEmergencyResume').onclick=async()=>{ try{
  await api('/api/ai/authority/emergency-stop',{method:'POST',body:JSON.stringify({stop:false})});
  toast('أُلغي الإيقاف الطارئ'); loadAuthority7();
}catch(e){ alert(e.message); } };
/* wire tabs + polling for new orders while orders tab is open */
document.querySelectorAll('#tabs button').forEach(b=>b.addEventListener('click',()=>{
  injectOpsUi(); bindCourierOps();
  if(b.dataset.tab==='couriers'){ loadCourierBoard7(); loadCourierMgmt7(); loadCourierMap(); loadPerformance(); }
  if(b.dataset.tab==='orders'){ loadOrders7();
    clearInterval(ordersPoll);
    ordersPoll=setInterval(()=>{ if(!$7('tab-orders').hidden) loadOrders7(); },30000);
  }
  if(b.dataset.tab==='settings') loadSettings7();
}));
if($7('ordLoad')) $7('ordLoad').onclick=loadOrders7;
if($7('courierBoardLoad')) $7('courierBoardLoad').onclick=()=>{ loadCourierBoard7(); loadCourierMgmt7(); loadCourierMap(); loadPerformance(); };
if($7('boardLoad')) $7('boardLoad').onclick=loadCourierBoard7;
loadOrders=loadOrders7; loadCouriers=loadCourierMgmt7;
loadCourierBoard=loadCourierBoard7; loadBoard=loadCourierBoard7;
injectOpsUi(); bindCourierOps();
