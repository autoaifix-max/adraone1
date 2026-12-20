'use strict';
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
let catalog={products:[],branches:[],whatsapp_number:''};
const STORE_SLUG=(location.pathname.match(/^\/store\/([a-z0-9-]+)$/)||[])[1]||'';
const cartKey='adra_store_cart'+(STORE_SLUG?'_'+STORE_SLUG:'');
const cart=new Map(persist.get(cartKey,[]).filter(([id,q])=>Number(id)&&Number(q)>0));
const saveStoreCart=()=>persist.set(cartKey,[...cart.entries()]); let customerLocation=null,trackMap=null;
async function api(path,opts={}){ return fetch(path,opts).then(async x=>{ const d=await x.json();
  if(!x.ok) throw new Error(d.error||x.status); return d; }); }
const post=(path,body)=>api(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
function cartSubtotal(){ return [...cart.entries()].reduce((s,[id,qty])=>{
  const p=catalog.products.find(x=>x.id===id); return s+(p&&p.price_known?p.price*qty:0); },0); }
function haversineKm(aLat,aLng,bLat,bLng){ const rad=d=>d*Math.PI/180;
  const dLat=rad(bLat-aLat),dLng=rad(bLng-aLng);
  const h=Math.sin(dLat/2)**2+Math.cos(rad(aLat))*Math.cos(rad(bLat))*Math.sin(dLng/2)**2;
  return 2*6371*Math.asin(Math.sqrt(h)); }
function deliveryQuote(){
  if($('stFulfil').value!=='delivery') return {fee:0,min:0,free_over:null,reason:'استلام من الفرع — بلا رسوم توصيل'};
  const d=catalog.delivery||{}; const sub=cartSubtotal();
  if(d.near_free){
    const nearMin=d.near_minutes??5, freeOver=d.free_over??50, fee0=d.default_fee??10;
    const branch=catalog.branches.find(b=>b.id===Number($('stBranch').value));
    let dist=null,eta=null,nearByCoords=null;
    if(customerLocation&&branch&&branch.lat!=null&&branch.lng!=null){
      dist=Math.round(haversineKm(branch.lat,branch.lng,customerLocation.lat,customerLocation.lng)*100)/100;
      eta=Math.round(dist*1.3/30*60*100)/100; nearByCoords=eta<=nearMin; }
    const choice=$('stZone').value;
    if(freeOver>0&&sub>=freeOver) return {fee:0,min:d.min_order??0,free_over:freeOver,
      reason:`توصيل مجاني لأن طلبك ${sub} ر.س (${freeOver} ر.س فأكثر داخل عنيزة)`};
    if(nearByCoords===true) return {fee:0,min:d.min_order??0,free_over:freeOver,
      reason:`توصيل مجاني لأن موقعك قريب من الفرع المنفذ تقديرياً (${dist} كم، نحو ${eta} دقيقة قيادة تقديرية ضمن ${nearMin} دقائق)`};
    if(nearByCoords===false) return {fee:fee0,min:d.min_order??0,free_over:freeOver,
      reason:`رسوم توصيل ${fee0} ر.س لأن طلبك تحت ${freeOver} ر.س وموقعك أبعد من ${nearMin} دقائق تقديرياً (${dist} كم، نحو ${eta} دقيقة قيادة تقديرية)${choice==='near'?'؛ اخترت «قريب» فيؤكد المشرف القرب عند المراجعة':''}`};
    if(choice==='near') return {fee:0,min:d.min_order??0,free_over:freeOver,
      reason:`توصيل مجاني لاختيارك «قريب ضمن ${nearMin} دقائق» — يؤكد المشرف القرب عند مراجعة الطلب`};
    return {fee:fee0,min:d.min_order??0,free_over:freeOver,
      reason:`رسوم توصيل ${fee0} ر.س لأن طلبك تحت ${freeOver} ر.س ولم يُؤكد أنك قريب ضمن ${nearMin} دقائق؛ أرفق موقعك أو اختر «قريب» إن كنت قريباً`};
  }
  const z=(d.zones||[]).find(x=>x.name===$('stZone').value);
  const fee=z?z.fee:(d.default_fee??10);
  const freeOver=z?z.free_over:(d.free_over??80);
  const free=freeOver>0&&sub>=freeOver;
  return { fee:free?0:fee, min:z?z.min_order:(d.min_order??20), free_over:freeOver,
    reason:free?`توصيل مجاني لأن طلبك ${sub} ر.س (${freeOver} ر.س فأكثر)`:`رسوم توصيل ${fee} ر.س` };
}
async function loadSlots(){
  try{ const d=await api('/api/store/slots'+(STORE_SLUG?'?restaurant='+STORE_SLUG:''));
    const branchId=Number($('stBranch').value);
    const b=d.branches.find(x=>x.branch_id===branchId)||d.branches[0];
    $('stSlot').innerHTML='<option value="">أقرب وقت ممكن</option>'+(b?b.slots.map(s=>
      `<option value="${s.slot}" ${s.full?'disabled':''}>${s.after_midnight?'بعد منتصف الليل':'اليوم'} ${s.time}${s.full?' (ممتلئة)':` (متبقٍ ${s.remaining})`}</option>`).join(''):'');
    if(d.suggestion?.suggested_branch)
      $('branchSuggest').textContent=`اقتراح الفرع الأقل ازدحاماً الآن: ${d.suggestion.suggested_branch} (${d.suggestion.basis})`;
  }catch(e){ /* slots optional */ }
}
async function load(){
  catalog=await api('/api/store/catalog'+(STORE_SLUG?'?restaurant='+STORE_SLUG:''));
  if(catalog.restaurant?.name){ document.title='متجر '+catalog.restaurant.name; const h=document.querySelector('header h1'); if(h)h.textContent='متجر '+catalog.restaurant.name; }
  $('storeNote').textContent=(catalog.note||'')+' '+(catalog.payment||'');
  $('stBranch').innerHTML=catalog.branches.map(b=>`<option value="${b.id}">${esc(b.name_ar)} — ${esc(b.city)}</option>`).join('');
  if(catalog.delivery?.near_free){
    const n=catalog.delivery.near_minutes??5;
    $('stZone').innerHTML=
      `<option value="auto">احسب قربي من موقعي المرفق</option>`+
      `<option value="near">قريب ضمن ${n} دقائق من الفرع — توصيل مجاني</option>`+
      `<option value="far">أبعد من ${n} دقائق — ${catalog.delivery.default_fee} ر.س تحت ${catalog.delivery.free_over} ر.س</option>`;
  } else $('stZone').innerHTML=(catalog.delivery?.zones||[]).map(z=>
    `<option value="${esc(z.name)}">${esc(z.name)} — توصيل ${z.fee} ر.س، حد أدنى ${z.min_order}، مجاني فوق ${z.free_over}</option>`).join('');
  $('deliveryNote').textContent=(catalog.delivery?.policy_label||catalog.delivery?.defaults_label||'')
    +' '+(catalog.delivery?.proximity_basis||'')+' · '+(catalog.slots?.defaults_label||'');
  $('stCategory').innerHTML='<option value="">كل التصنيفات</option>'+(catalog.categories||[]).map(c=>`<option>${esc(c)}</option>`).join('');
  renderCatalog();
  renderCart(); loadSlots();
  const q=new URLSearchParams(location.search);
  if(q.get('code')){ $('trCode').value=q.get('code'); $('trToken').value=q.get('token')||''; track(); }
  if(q.get('rate')){ $('fbCode').value=q.get('rate'); $('fbToken').value=q.get('token')||''; }
}
function renderCatalog(){
  const q=($('stSearch').value||'').trim(); const cat=$('stCategory').value;
  const branchId=$('stBranch').value;
  const rows=catalog.products.filter(p=>(!cat||p.category===cat)&&(!q||p.name.includes(q)||p.category.includes(q)));
  $('catalog').innerHTML=rows.map(p=>{ const a=p.availability?.[branchId];
    const avail=a?.known?`المتاح المتبقي تقديرياً: ${a.remaining_est} ${esc(p.unit)}`:'المتاح يُؤكد عند تأكيد الطلب';
    const qty=cart.get(p.id)||0;
    return `<div class="kpi"><b>${esc(p.name)}</b>
    <small>${esc(p.category)} · ${esc(p.unit)}${p.notes?' · '+esc(p.notes):''}</small><br>
    ${p.price_known?`<b>${p.price} ر.س</b> / ${esc(p.unit)}`:'<span class="badge">السعر يُؤكد عند تأكيد الطلب</span>'}
    <small>${avail} · حد أدنى ${p.min_qty}</small>
    <div class="row"><span class="qty-ctl"><button type="button" onclick="stepQty(${p.id},-1)">−</button>
    <input type="number" min="0" step="any" inputmode="decimal" id="qty${p.id}" value="${qty||''}" placeholder="الكمية" aria-label="كمية ${esc(p.name)}">
    <button type="button" onclick="stepQty(${p.id},1)">+</button></span>
    <button onclick="addToCart(${p.id})">أضف للسلة</button></div></div>`;}).join('')
    ||'<p>لا منتجات مطابقة للبحث أو التصنيف.</p>';
}
window.stepQty=(id,dir)=>{ const p=catalog.products.find(x=>x.id===id);
  const input=$('qty'+id); let qty=Number(input.value||0)+dir*(p.min_qty||1);
  if(qty<p.min_qty) qty=dir>0?p.min_qty:0;
  input.value=qty||''; if(qty) cart.set(id,qty); else cart.delete(id); renderCart(); };
$('stSearch').oninput=renderCatalog; $('stCategory').onchange=renderCatalog;
window.addToCart=id=>{
  const p=catalog.products.find(x=>x.id===id); const qty=Number($('qty'+id).value||0);
  if(qty<p.min_qty) return alert(`${p.name}: الحد الأدنى ${p.min_qty} ${p.unit}`);
  cart.set(id,qty); renderCart();
};
function renderCart(){ saveStoreCart();
  const rows=[...cart.entries()].map(([id,qty])=>{ const p=catalog.products.find(x=>x.id===id);
    return `<div class="line"><div><b>${esc(p.name)}</b><small>${qty} ${esc(p.unit)}${p.price_known?' × '+p.price+' ر.س = '+(qty*p.price)+' ر.س':''}</small></div>
    <span class="ops-actions"><button onclick="stepQty(${id},-1);renderCatalog()">−</button><button onclick="stepQty(${id},1);renderCatalog()">+</button><button onclick="cart.delete(${id});renderCart();renderCatalog()">حذف</button></span></div>`; }).join('');
  const sub=cartSubtotal(); const q=deliveryQuote();
  const warn=$('stFulfil').value==='delivery'&&sub>0&&sub<q.min
    ?`<p class="error">الحد الأدنى للتوصيل ${q.min} ر.س${catalog.delivery?.approved?'':' (قيمة افتراضية قابلة للتعديل)'} — أضف ${q.min-sub} ر.س أو اختر الاستلام.</p>`:'';
  $('cart').innerHTML=rows?rows+warn+`<p>الأصناف: <b>${sub} ر.س</b> · التوصيل: <b>${q.fee===0?'مجاني':q.fee+' ر.س'}</b>
    · الإجمالي قبل الكوبون/النقاط: <b>${sub+q.fee} ر.س</b> · الدفع عند التسليم</p>
    <p class="hint">${esc(q.reason||'')}</p>`
    :'<p>السلة فارغة. أضف منتجات من الأعلى.</p>';
}
['stFulfil','stZone'].forEach(id=>$(id).onchange=renderCart);
$('stBranch').onchange=()=>{ loadSlots(); renderCatalog(); renderCart(); };
$('stLocBtn').onclick=()=>{
  if(!navigator.geolocation) return alert('المتصفح لا يدعم تحديد الموقع؛ اكتب الحي والعنوان يدوياً.');
  $('stLocOut').textContent='جارٍ طلب إذن الموقع…';
  navigator.geolocation.getCurrentPosition(pos=>{
    customerLocation={lat:pos.coords.latitude,lng:pos.coords.longitude};
    $('stLocOut').textContent=`أُرفق موقعك الحالي للتوصيل · دقة تقريبية ${Math.round(pos.coords.accuracy||0)}م. حُسب قربك من الفرع في السلة أدناه.`;
    renderCart();
  },e=>{ $('stLocOut').textContent='تعذر الموقع: '+e.message+' — اكتب الحي والعنوان يدوياً.'; },
  {enableHighAccuracy:true,timeout:20000});
};
$('couponBtn').onclick=async()=>{ try{
  const v=await post('/api/store/coupon/validate',{restaurant_slug:STORE_SLUG,code:$('stCoupon').value,subtotal:cartSubtotal(),phone:$('stPhone').value});
  $('couponOut').textContent=v.free_delivery?'كوبون توصيل مجاني صالح':`كوبون صالح: خصم ${v.discount} ر.س`;
}catch(e){ $('couponOut').textContent=e.message; } };
$('stOrder').onclick=async()=>{
  if(!cart.size) return alert('السلة فارغة');
  try{
    const r=await post('/api/store/orders',{restaurant_slug:STORE_SLUG,branch_id:Number($('stBranch').value),customer_name:$('stName').value,
      customer_phone:$('stPhone').value,customer_address:$('stAddr').value||null,customer_neighborhood:$('stNeighborhood').value||null,
      customer_lat:customerLocation?.lat??null,customer_lng:customerLocation?.lng??null,note:$('stNote').value||null,
      fulfillment:$('stFulfil').value,
      delivery_zone:catalog.delivery?.near_free?null:($('stZone').value||null),
      delivery_near:catalog.delivery?.near_free?($('stZone').value==='near'?true:$('stZone').value==='far'?false:null):null,
      scheduled_slot:$('stSlot').value||null,coupon_code:$('stCoupon').value.trim()||null,
      loyalty_redeem_points:Number($('stPoints').value||0),
      items:[...cart.entries()].map(([product_id,qty])=>({product_id,qty}))});
    const paymentMethod=$('stPayment')?.value||'cash_on_delivery';
    let paymentNote='';
    if(paymentMethod!=='cash_on_delivery'){
      try{const pay=await post('/api/store/payment',{restaurant_slug:STORE_SLUG,code:r.code,
        token:r.tracking_token,method:paymentMethod});
        paymentNote=pay.created?` دفع إلكتروني: ${pay.status}${pay.checkout_url?' — أكمل من رابط المزود':''}`
          :` الدفع الإلكتروني غير مفعّل بعد؛ يبقى الدفع عند التسليم. ${pay.note||''}`;
        if(pay.checkout_url)paymentNote+=` <a href="${esc(pay.checkout_url)}">إكمال الدفع</a>`;
      }catch(e){paymentNote=' تعذر بدء الدفع الإلكتروني: '+e.message+' — يبقى الدفع عند التسليم.';}
    }
    cart.clear(); persist.clear(cartKey); renderCart();
    $('stOut').innerHTML=`تم استلام طلبك <b>${esc(r.code)}</b> في ${esc(r.branch)}${r.scheduled_slot?' لفتحة '+esc(r.scheduled_slot.replace('T',' ')):''}.
      الإجمالي <b>${r.total_sar} ر.س</b>${r.discount_sar?' (خصم '+r.discount_sar+')':''}${r.fulfillment==='delivery'?(r.delivery_fee?' شامل توصيل '+r.delivery_fee+' ر.س':' والتوصيل مجاني'):''}${r.delivery_fee_reason?' — '+esc(r.delivery_fee_reason):''}.
      رمز تأكيد التسليم: <b>${esc(r.delivery_code)}</b> (أعطه المندوب، أو يصوّر التسليم). نقاطك الآن: ${r.points_balance}.<br>
      تتبع: <a href="/store?code=${encodeURIComponent(r.code)}&token=${encodeURIComponent(r.tracking_token)}">رابط التتبع</a>
      · بعد التسليم قيّم من <a href="${esc(r.rating_link)}">رابط التقييم</a>
      ${r.whatsapp_link?` · <a href="${r.whatsapp_link}" target="_blank" rel="noopener">إرسال ملخص الطلب واتساب</a>`:''}${paymentNote}`;
  }catch(e){ alert(e.message); }
};
$('stSaveCart').onclick=async()=>{try{
  if(!cart.size)return alert('السلة فارغة');
  if(!$('stConsent').checked)return alert('فعّل موافقة التذكير أولاً');
  const r=await post('/api/customer/abandoned-cart',{restaurant_slug:STORE_SLUG,
    branch_id:Number($('stBranch').value),phone:$('stPhone').value,customer_name:$('stName').value,
    source:'store',consent:true,items:[...cart.entries()].map(([product_id,qty])=>({product_id,qty}))});
  $('stOut').textContent=r.note+' إجمالي السلة '+(r.total_sar??'غير مكتمل')+' ر.س.';
}catch(e){alert(e.message);}};
$('pfBtn').onclick=async()=>{ try{
  const p=await post('/api/store/profile',{restaurant_slug:STORE_SLUG,phone:$('pfPhone').value,token:$('pfToken').value});
  $('pfOut').innerHTML=`<p class="status">${esc(p.name||'')} — نقاط الولاء: ${p.points_balance}</p>
    <p class="hint">${esc(p.loyalty_note)}</p>
    ${p.addresses.length?'<p>عناوين محفوظة: '+p.addresses.map(a=>esc(a.label)+': '+esc(a.address)).join(' · ')+'</p>':''}
    ${p.last_order?`<p>آخر طلب ${esc(p.last_order.code)}: ${p.last_order.items.map(i=>esc(i.product_name)+' ×'+i.qty).join('، ')}</p>
    <button id="reorderBtn" type="button">إعادة طلب آخر طلب (استلام)</button>`:''}`;
  const rb=$('reorderBtn'); if(rb) rb.onclick=async()=>{ try{
    const r=await post('/api/store/reorder',{restaurant_slug:STORE_SLUG,phone:$('pfPhone').value,token:$('pfToken').value,fulfillment:'pickup'});
    $('pfOut').innerHTML=`أُنشئ طلب جديد <b>${esc(r.code)}</b> بإجمالي ${r.total_sar} ر.س. رمز التسليم ${esc(r.delivery_code)}.
      <a href="/store?code=${encodeURIComponent(r.code)}&token=${encodeURIComponent(r.tracking_token)}">تتبع</a>`;
  }catch(e){ alert(e.message); } };
}catch(e){ $('pfOut').textContent=e.message; } };
$('fbBtn').onclick=async()=>{ try{
  const r=await post('/api/store/feedback',{restaurant_slug:STORE_SLUG,code:$('fbCode').value,token:$('fbToken').value,
    rating:$('fbRating').value?Number($('fbRating').value):null,complaint:$('fbComplaint').value||null});
  $('fbOut').textContent='شكراً — '+r.note;
}catch(e){ $('fbOut').textContent=e.message; } };
async function track(){
  try{
    const r=await api(`/api/store/orders/${encodeURIComponent($('trCode').value.trim())}?token=${encodeURIComponent($('trToken').value.trim())}`);
    $('trOut').innerHTML=`<p class="status">${esc(r.code)} — ${esc(r.status_ar)} (${esc(r.branch)})</p>
      <p>${r.items.map(i=>`${esc(i.product_name)} ×${i.qty}`).join('، ')} · ${r.total_complete?r.total_sar+' ر.س':'الإجمالي يُؤكد'}
      ${r.scheduled_slot?' · الفتحة '+esc(r.scheduled_slot.replace('T',' ')):''} · رمز التسليم ${esc(r.delivery_code)}</p>
      ${r.delivery_fee_reason?`<p class="hint">${esc(r.delivery_fee_reason)}</p>`:''}
      ${r.rating_link?`<p><a href="${esc(r.rating_link)}">قيّم طلبك</a></p>`:''}
      <p class="hint">${r.events.map(e=>esc(e.status_ar)+' '+esc(e.created_at)).join(' ← ')}</p>
      ${r.courier_location?`<p class="status">موقع المندوب: ${r.courier_location.lat.toFixed(5)}, ${r.courier_location.lng.toFixed(5)}
        · قبل ${r.courier_location.age_minutes} دقيقة${r.courier_location.stale?' (قديم)':''}</p>
        <p class="hint">${esc(r.courier_location.note)}</p>`:'<p class="hint">موقع المندوب يظهر عند خروج الطلب للتوصيل إن فعّلته الإدارة وشاركه المندوب.</p>'}`;
    const mapEl=$('trackMap');
    if(r.courier_location){ await ensureLeaflet().catch(()=>null); }
    if(r.courier_location&&window.L){ mapEl.hidden=false;
      if(!trackMap){ trackMap=L.map('trackMap').setView([r.courier_location.lat,r.courier_location.lng],15);
        L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'© OpenStreetMap contributors'}).addTo(trackMap); }
      if(window._trackMarker) window._trackMarker.remove();
      window._trackMarker=L.marker([r.courier_location.lat,r.courier_location.lng],
        {icon:L.divIcon({className:'',html:'<div class="map-pin">مندوب</div>',iconSize:[52,34],iconAnchor:[26,17]})})
        .addTo(trackMap).bindPopup('مندوب طلبك '+esc(r.code));
      trackMap.setView([r.courier_location.lat,r.courier_location.lng],15);
      setTimeout(()=>trackMap.invalidateSize(),80);
    } else if(mapEl) mapEl.hidden=true;
  }catch(e){ $('trOut').textContent=e.message; }
}
$('trBtn').onclick=track;
const CUSTOMER_FIELDS=['stName','stPhone','stAddr','stNeighborhood','stNote','stFulfil','stZone'];
(function restoreCustomer(){ const saved=persist.get('adra_store_customer',{});
  for(const id of CUSTOMER_FIELDS){ const el=$(id); if(el&&saved[id]) el.value=saved[id]; }
  const save=()=>persist.set('adra_store_customer',
    Object.fromEntries(CUSTOMER_FIELDS.map(id=>[id,$(id)?.value||''])));
  for(const id of CUSTOMER_FIELDS){ const el=$(id);
    if(el){ el.addEventListener('input',save); el.addEventListener('change',save); } }
})();
load().catch(e=>{ $('catalog').textContent='تعذر تحميل الكتالوج: '+e.message; });
if('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(()=>{});
