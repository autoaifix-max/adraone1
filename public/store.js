'use strict';
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
let catalog={products:[],branches:[],whatsapp_number:''}; const cart=new Map();
async function api(path,opts={}){ return fetch(path,opts).then(async x=>{ const d=await x.json();
  if(!x.ok) throw new Error(d.error||x.status); return d; }); }
const post=(path,body)=>api(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
function cartSubtotal(){ return [...cart.entries()].reduce((s,[id,qty])=>{
  const p=catalog.products.find(x=>x.id===id); return s+(p&&p.price_known?p.price*qty:0); },0); }
function deliveryQuote(){
  if($('stFulfil').value!=='delivery') return {fee:0,min:0,free_over:null};
  const z=(catalog.delivery?.zones||[]).find(x=>x.name===$('stZone').value);
  const fee=z?z.fee:(catalog.delivery?.default_fee??10);
  const freeOver=z?z.free_over:(catalog.delivery?.free_over??80);
  const sub=cartSubtotal();
  return { fee:(freeOver>0&&sub>=freeOver)?0:fee, min:z?z.min_order:(catalog.delivery?.min_order??20), free_over:freeOver };
}
async function loadSlots(){
  try{ const d=await api('/api/store/slots');
    const branchId=Number($('stBranch').value);
    const b=d.branches.find(x=>x.branch_id===branchId)||d.branches[0];
    $('stSlot').innerHTML='<option value="">أقرب وقت ممكن</option>'+(b?b.slots.map(s=>
      `<option value="${s.slot}" ${s.full?'disabled':''}>اليوم ${s.time}${s.full?' (ممتلئة)':` (متبقٍ ${s.remaining})`}</option>`).join(''):'');
    if(d.suggestion?.suggested_branch)
      $('branchSuggest').textContent=`اقتراح الفرع الأقل ازدحاماً الآن: ${d.suggestion.suggested_branch} (${d.suggestion.basis})`;
  }catch(e){ /* slots optional */ }
}
async function load(){
  catalog=await api('/api/store/catalog');
  $('storeNote').textContent=(catalog.note||'')+' '+(catalog.payment||'');
  $('stBranch').innerHTML=catalog.branches.map(b=>`<option value="${b.id}">${esc(b.name_ar)} — ${esc(b.city)}</option>`).join('');
  $('stZone').innerHTML=(catalog.delivery?.zones||[]).map(z=>
    `<option value="${esc(z.name)}">${esc(z.name)} — توصيل ${z.fee} ر.س، حد أدنى ${z.min_order}، مجاني فوق ${z.free_over}</option>`).join('');
  $('deliveryNote').textContent=(catalog.delivery?.defaults_label||'')+' · '+(catalog.slots?.defaults_label||'');
  $('catalog').innerHTML=catalog.products.map(p=>`<div class="kpi"><b>${esc(p.name)}</b>
    <small>${esc(p.category)} · ${esc(p.unit)}${p.notes?' · '+esc(p.notes):''}</small><br>
    ${p.price_known?`<b>${p.price} ر.س</b> / ${esc(p.unit)}`:'<span class="badge">السعر يُؤكد عند تأكيد الطلب</span>'}
    <div class="row"><input type="number" min="0" step="any" inputmode="decimal" id="qty${p.id}" placeholder="الكمية (حد أدنى ${p.min_qty})">
    <button onclick="addToCart(${p.id})">أضف</button></div></div>`).join('')||'<p>الكتالوج غير متاح بعد.</p>';
  renderCart(); loadSlots();
  const q=new URLSearchParams(location.search);
  if(q.get('code')){ $('trCode').value=q.get('code'); $('trToken').value=q.get('token')||''; track(); }
  if(q.get('rate')){ $('fbCode').value=q.get('rate'); $('fbToken').value=q.get('token')||''; }
}
window.addToCart=id=>{
  const p=catalog.products.find(x=>x.id===id); const qty=Number($('qty'+id).value||0);
  if(qty<p.min_qty) return alert(`${p.name}: الحد الأدنى ${p.min_qty} ${p.unit}`);
  cart.set(id,qty); renderCart();
};
function renderCart(){
  const rows=[...cart.entries()].map(([id,qty])=>{ const p=catalog.products.find(x=>x.id===id);
    return `<div class="line"><div><b>${esc(p.name)}</b><small>${qty} ${esc(p.unit)}${p.price_known?' × '+p.price+' ر.س':''}</small></div>
    <button onclick="cart.delete(${id});renderCart()">حذف</button></div>`; }).join('');
  const sub=cartSubtotal(); const q=deliveryQuote();
  const warn=$('stFulfil').value==='delivery'&&sub>0&&sub<q.min
    ?`<p class="error">الحد الأدنى للتوصيل ${q.min} ر.س (قيمة افتراضية قابلة للتعديل) — أضف ${q.min-sub} ر.س أو اختر الاستلام.</p>`:'';
  $('cart').innerHTML=rows?rows+warn+`<p>الأصناف: <b>${sub} ر.س</b> · التوصيل: <b>${q.fee===0?'مجاني/استلام':q.fee+' ر.س'}</b>
    · الإجمالي قبل الكوبون/النقاط: <b>${sub+q.fee} ر.س</b> · الدفع عند التسليم</p>`
    :'<p>السلة فارغة. أضف منتجات من الأعلى.</p>';
}
['stFulfil','stZone'].forEach(id=>$(id).onchange=renderCart);
$('stBranch').onchange=loadSlots;
$('couponBtn').onclick=async()=>{ try{
  const v=await post('/api/store/coupon/validate',{code:$('stCoupon').value,subtotal:cartSubtotal(),phone:$('stPhone').value});
  $('couponOut').textContent=v.free_delivery?'كوبون توصيل مجاني صالح':`كوبون صالح: خصم ${v.discount} ر.س`;
}catch(e){ $('couponOut').textContent=e.message; } };
$('stOrder').onclick=async()=>{
  if(!cart.size) return alert('السلة فارغة');
  try{
    const r=await post('/api/store/orders',{branch_id:Number($('stBranch').value),customer_name:$('stName').value,
      customer_phone:$('stPhone').value,customer_address:$('stAddr').value||null,note:$('stNote').value||null,
      fulfillment:$('stFulfil').value,delivery_zone:$('stZone').value||null,
      scheduled_slot:$('stSlot').value||null,coupon_code:$('stCoupon').value.trim()||null,
      loyalty_redeem_points:Number($('stPoints').value||0),
      items:[...cart.entries()].map(([product_id,qty])=>({product_id,qty}))});
    cart.clear(); renderCart();
    $('stOut').innerHTML=`تم استلام طلبك <b>${esc(r.code)}</b> في ${esc(r.branch)}${r.scheduled_slot?' لفتحة '+esc(r.scheduled_slot.replace('T',' ')):''}.
      الإجمالي <b>${r.total_sar} ر.س</b>${r.discount_sar?' (خصم '+r.discount_sar+')':''}${r.delivery_fee?' شامل توصيل '+r.delivery_fee:''}.
      رمز تأكيد التسليم: <b>${esc(r.delivery_code)}</b> (أعطه المندوب، أو يصوّر التسليم). نقاطك الآن: ${r.points_balance}.<br>
      تتبع: <a href="/store?code=${encodeURIComponent(r.code)}&token=${encodeURIComponent(r.tracking_token)}">رابط التتبع</a>
      · بعد التسليم قيّم من <a href="${esc(r.rating_link)}">رابط التقييم</a>
      ${r.whatsapp_link?` · <a href="${r.whatsapp_link}" target="_blank" rel="noopener">إرسال ملخص الطلب واتساب</a>`:''}`;
  }catch(e){ alert(e.message); }
};
$('pfBtn').onclick=async()=>{ try{
  const p=await post('/api/store/profile',{phone:$('pfPhone').value,token:$('pfToken').value});
  $('pfOut').innerHTML=`<p class="status">${esc(p.name||'')} — نقاط الولاء: ${p.points_balance}</p>
    <p class="hint">${esc(p.loyalty_note)}</p>
    ${p.addresses.length?'<p>عناوين محفوظة: '+p.addresses.map(a=>esc(a.label)+': '+esc(a.address)).join(' · ')+'</p>':''}
    ${p.last_order?`<p>آخر طلب ${esc(p.last_order.code)}: ${p.last_order.items.map(i=>esc(i.product_name)+' ×'+i.qty).join('، ')}</p>
    <button id="reorderBtn" type="button">إعادة طلب آخر طلب (استلام)</button>`:''}`;
  const rb=$('reorderBtn'); if(rb) rb.onclick=async()=>{ try{
    const r=await post('/api/store/reorder',{phone:$('pfPhone').value,token:$('pfToken').value,fulfillment:'pickup'});
    $('pfOut').innerHTML=`أُنشئ طلب جديد <b>${esc(r.code)}</b> بإجمالي ${r.total_sar} ر.س. رمز التسليم ${esc(r.delivery_code)}.
      <a href="/store?code=${encodeURIComponent(r.code)}&token=${encodeURIComponent(r.tracking_token)}">تتبع</a>`;
  }catch(e){ alert(e.message); } };
}catch(e){ $('pfOut').textContent=e.message; } };
$('fbBtn').onclick=async()=>{ try{
  const r=await post('/api/store/feedback',{code:$('fbCode').value,token:$('fbToken').value,
    rating:$('fbRating').value?Number($('fbRating').value):null,complaint:$('fbComplaint').value||null});
  $('fbOut').textContent='شكراً — '+r.note;
}catch(e){ $('fbOut').textContent=e.message; } };
async function track(){
  try{
    const r=await api(`/api/store/orders/${encodeURIComponent($('trCode').value.trim())}?token=${encodeURIComponent($('trToken').value.trim())}`);
    $('trOut').innerHTML=`<p class="status">${esc(r.code)} — ${esc(r.status_ar)} (${esc(r.branch)})</p>
      <p>${r.items.map(i=>`${esc(i.product_name)} ×${i.qty}`).join('، ')} · ${r.total_complete?r.total_sar+' ر.س':'الإجمالي يُؤكد'}
      ${r.scheduled_slot?' · الفتحة '+esc(r.scheduled_slot.replace('T',' ')):''} · رمز التسليم ${esc(r.delivery_code)}</p>
      ${r.rating_link?`<p><a href="${esc(r.rating_link)}">قيّم طلبك</a></p>`:''}
      <p class="hint">${r.events.map(e=>esc(e.status_ar)+' '+esc(e.created_at)).join(' ← ')}</p>`;
  }catch(e){ $('trOut').textContent=e.message; }
}
$('trBtn').onclick=track;
load().catch(e=>{ $('catalog').textContent='تعذر تحميل الكتالوج: '+e.message; });
if('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(()=>{});
