'use strict';
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
let catalog={products:[],branches:[],whatsapp_number:''}; const cart=new Map();
async function load(){
  catalog=await fetch('/api/store/catalog').then(r=>r.json());
  $('storeNote').textContent=(catalog.note||'')+' '+(catalog.payment||'');
  $('stBranch').innerHTML=catalog.branches.map(b=>`<option value="${b.id}">${esc(b.name_ar)} — ${esc(b.city)}</option>`).join('');
  $('catalog').innerHTML=catalog.products.map(p=>`<div class="kpi"><b>${esc(p.name)}</b>
    <small>${esc(p.category)} · ${esc(p.unit)}${p.notes?' · '+esc(p.notes):''}</small><br>
    ${p.price_known?`<b>${p.price} ر.س</b> / ${esc(p.unit)}`:'<span class="badge">السعر يُؤكد عند تأكيد الطلب</span>'}
    <div class="row"><input type="number" min="0" step="any" inputmode="decimal" id="qty${p.id}" placeholder="الكمية (حد أدنى ${p.min_qty})">
    <button onclick="addToCart(${p.id})">أضف</button></div></div>`).join('')||'<p>الكتالوج غير متاح بعد.</p>';
  const q=new URLSearchParams(location.search);
  if(q.get('code')){ $('trCode').value=q.get('code'); $('trToken').value=q.get('token')||''; track(); }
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
  const known=[...cart.entries()].reduce((s,[id,qty])=>{const p=catalog.products.find(x=>x.id===id);
    return s+(p.price_known?p.price*qty:0);},0);
  const hasUnknown=[...cart.keys()].some(id=>!catalog.products.find(x=>x.id===id).price_known);
  $('cart').innerHTML=rows?rows+`<p><b>${hasUnknown?'إجمالي الأصناف معلومة السعر: '+known+' ر.س (الباقي يُؤكد عند التأكيد)':'الإجمالي: '+known+' ر.س'}</b> · الدفع عند التسليم</p>`
    :'<p>السلة فارغة. أضف منتجات من الأعلى.</p>';
}
$('stOrder').onclick=async()=>{
  if(!cart.size) return alert('السلة فارغة');
  try{
    const r=await fetch('/api/store/orders',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({branch_id:Number($('stBranch').value),customer_name:$('stName').value,
        customer_phone:$('stPhone').value,customer_address:$('stAddr').value||null,note:$('stNote').value||null,
        items:[...cart.entries()].map(([product_id,qty])=>({product_id,qty}))})}).then(async x=>{
          const d=await x.json(); if(!x.ok) throw new Error(d.error||x.status); return d; });
    cart.clear(); renderCart();
    $('stOut').innerHTML=`تم استلام طلبك <b>${esc(r.code)}</b> في ${esc(r.branch)}. رمز تأكيد التسليم: <b>${esc(r.delivery_code)}</b> (أعطه المندوب عند الاستلام).<br>
      تتبع: <a href="/store?code=${encodeURIComponent(r.code)}&token=${encodeURIComponent(r.tracking_token)}">رابط التتبع</a>
      ${r.whatsapp_link?` · <a href="${r.whatsapp_link}" target="_blank" rel="noopener">إرسال ملخص الطلب واتساب</a>`:''}`;
  }catch(e){ alert(e.message); }
};
async function track(){
  try{
    const r=await fetch(`/api/store/orders/${encodeURIComponent($('trCode').value.trim())}?token=${encodeURIComponent($('trToken').value.trim())}`)
      .then(async x=>{ const d=await x.json(); if(!x.ok) throw new Error(d.error||x.status); return d; });
    $('trOut').innerHTML=`<p class="status">${esc(r.code)} — ${esc(r.status_ar)} (${esc(r.branch)})</p>
      <p>${r.items.map(i=>`${esc(i.product_name)} ×${i.qty}`).join('، ')} · ${r.total_complete?r.total_sar+' ر.س':'الإجمالي يُؤكد'} · رمز التسليم ${esc(r.delivery_code)}</p>
      <p class="hint">${r.events.map(e=>esc(e.status_ar)+' '+esc(e.created_at)).join(' ← ')}</p>`;
  }catch(e){ $('trOut').textContent=e.message; }
}
$('trBtn').onclick=track;
load().catch(e=>{ $('catalog').textContent='تعذر تحميل الكتالوج: '+e.message; });
if('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(()=>{});
