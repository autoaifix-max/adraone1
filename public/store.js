'use strict';
/* Customer store (2026-12-20 improvement): visual cards with original
 * illustrative SVG art (never claimed as product photos), category chips,
 * search/sort/availability filter, featured boxes, one-tap stepper cart
 * (no duplicate add button), sticky cart bar, free-delivery progress with
 * a one-tap completion suggestion, short 3-step checkout with optional
 * fields folded, live tracking timeline with auto-refresh, star rating,
 * PWA install prompt. Prices/delivery/hours come only from the catalog API. */
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const fmt=n=>{const v=Math.round(Number(n||0)*100)/100;return Number.isInteger(v)?String(v):v.toFixed(2);};
/* جوال العميل قد يُكتب بأرقام عربية (٠٥…) — تطبيعها قبل التحقق والإرسال */
const normDigits=s=>String(s??'').replace(/[٠-٩]/g,d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g,d=>'۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
let catalog={products:[],branches:[],whatsapp_number:''};
const STORE_SLUG=(location.pathname.match(/^\/store\/([a-z0-9-]+)$/)||[])[1]||'';
const cartKey='adra_store_cart'+(STORE_SLUG?'_'+STORE_SLUG:'');
const cart=new Map(persist.get(cartKey,[]).filter(([id,q])=>Number(id)&&Number(q)>0));
const saveStoreCart=()=>persist.set(cartKey,[...cart.entries()]);
let customerLocation=null,trackMap=null,couponState=null,trackTimer=null;
async function api(path,opts={}){ return fetch(path,opts).then(async x=>{ const d=await x.json();
  if(!x.ok) throw new Error(d.error||x.status); return d; }); }
const post=(path,body)=>api(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
const productById=id=>catalog.products.find(x=>x.id===Number(id));

/* ---------- قياس تحويل بخصوصية: جلسة عشوائية بلا هوية/جوال/IP ----------
   أحداث قمع فقط (visit/cart/checkout_start/cart_abandoned) برقم جلسة
   عشوائي في sessionStorage، وفشل القياس لا يعطّل الطلب أبداً. */
const funnelSessionKey=(()=>{ try{
  let k=sessionStorage.getItem('adra_store_funnel_session');
  if(!k){ k=(window.crypto?.randomUUID?crypto.randomUUID()
    :'s'+Date.now().toString(36)+Math.random().toString(36).slice(2,12));
    sessionStorage.setItem('adra_store_funnel_session',k); }
  return k; }catch(e){ return 's'+Math.random().toString(36).slice(2,14); } })();
const funnelSent=new Set();
try{ for(const ev of ['visit','cart','checkout_start','cart_abandoned'])
  if(sessionStorage.getItem('adra_funnel_sent_'+ev)) funnelSent.add(ev); }catch(e){}
let funnelOrderPlaced=false;
const cartItemsCount=()=>[...cart.values()].reduce((s,q)=>s+Number(q||0),0);
function funnelPayload(event,reason){
  return { restaurant_slug:STORE_SLUG||catalog.restaurant?.slug||'',
    event, session_key:funnelSessionKey,
    branch_id:Number($('stBranch')?.value)||null,
    cart_value:Math.round(cartSubtotal()*100)/100,
    items_count:cartItemsCount(), reason:reason||null };
}
function funnelEvent(event,reason=null,{beacon=false,once=true}={}){
  try{
    if(once&&funnelSent.has(event)) return;
    if(once){ funnelSent.add(event);
      try{ sessionStorage.setItem('adra_funnel_sent_'+event,'1'); }catch(e){} }
    const body=JSON.stringify(funnelPayload(event,reason));
    if(beacon&&navigator.sendBeacon){
      if(navigator.sendBeacon('/api/store/funnel-events',
        new Blob([body],{type:'application/json'}))) return;
    }
    fetch('/api/store/funnel-events',{method:'POST',keepalive:true,
      headers:{'Content-Type':'application/json'},body}).catch(()=>{});
  }catch(e){ /* القياس لا يعطّل الطلب */ }
}
const funnelCartIfAdded=before=>{ if(cartItemsCount()>before) funnelEvent('cart'); };
window.addEventListener('pagehide',()=>{
  if(cart.size&&!funnelOrderPlaced) funnelEvent('cart_abandoned',null,{beacon:true});
});
document.querySelectorAll('[data-abandon-reason]').forEach(btn=>{
  btn.onclick=()=>{ funnelEvent('cart_abandoned',btn.dataset.abandonReason);
    document.querySelectorAll('[data-abandon-reason]').forEach(b=>{
      b.disabled=true; b.classList.toggle('on',b===btn); });
    const t=$('abandonThanks'); if(t) t.hidden=false; };
});

/* ---------- بحث عربي أسرع: تطبيع + مرادفات + فهرس مسبق ---------- */
const BEST_SELLER_CAT='__best_seller__';
const normArabic=s=>normDigits(s)
  .replace(/[\u064B-\u0652\u0670\u0640]/g,'')
  .replace(/[إأآٱ]/g,'ا').replace(/ة/g,'ه').replace(/ى/g,'ي')
  .replace(/ؤ/g,'و').replace(/ئ/g,'ي').toLowerCase().trim();
const expandSynonyms=t=>{ let out=' '+t+' ';
  if(/(^|\s)حار(ه)?(\s|$)/.test(out)) out+=' سبايسي ';
  if(out.includes('سبايسي')) out+=' حار ';
  return out; };
let searchIndex=new Map();
function buildSearchIndex(){
  searchIndex=new Map(catalog.products.map(p=>[p.id,
    expandSynonyms(normArabic([p.name,p.category,p.notes||''].join(' ')))]));
}
const bestRank=p=>{ const r=Number(p.best_seller_rank);
  return Number.isFinite(r)&&r>0?r:null; };

function cartSubtotal(){ return [...cart.entries()].reduce((s,[id,qty])=>{
  const p=productById(id); return s+(p&&p.price_known?p.price*qty:0); },0); }
function haversineKm(aLat,aLng,bLat,bLng){ const rad=d=>d*Math.PI/180;
  const dLat=rad(bLat-aLat),dLng=rad(bLng-aLng);
  const h=Math.sin(dLat/2)**2+Math.cos(rad(aLat))*Math.cos(rad(bLat))*Math.sin(dLng/2)**2;
  return 2*6371*Math.asin(Math.sqrt(h)); }
function deliveryQuote(){
  if($('stFulfil').value!=='delivery') return {fee:0,min:0,free_over:null,reason:'استلام من الفرع — بلا رسوم توصيل'};
  const d=catalog.delivery||{}; const sub=cartSubtotal();
  if(couponState?.free_delivery) return {fee:0,min:d.min_order??0,free_over:d.free_over??null,
    reason:'توصيل مجاني بكوبون '+couponState.code};
  if(d.near_free){
    const nearMin=d.near_minutes??5, freeOver=d.free_over??50, fee0=d.default_fee??10;
    const branch=catalog.branches.find(b=>b.id===Number($('stBranch').value));
    let dist=null,eta=null,nearByCoords=null;
    if(customerLocation&&branch&&branch.lat!=null&&branch.lng!=null){
      dist=Math.round(haversineKm(branch.lat,branch.lng,customerLocation.lat,customerLocation.lng)*100)/100;
      eta=Math.round(dist*1.3/30*60*100)/100; nearByCoords=eta<=nearMin; }
    const choice=$('stZone').value;
    if(freeOver>0&&sub>=freeOver) return {fee:0,min:d.min_order??0,free_over:freeOver,
      reason:`توصيل مجاني لأن طلبك ${fmt(sub)} ر.س (${freeOver} ر.س فأكثر داخل ${branch?.city||'مدينة الفرع'})`};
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
    reason:free?`توصيل مجاني لأن طلبك ${fmt(sub)} ر.س (${freeOver} ر.س فأكثر)`:`رسوم توصيل ${fee} ر.س` };
}
/* Cheapest sensible completion to the free-delivery threshold: prefer a
 * single box over dozens of single pieces (score = overshoot + qty). */
function freeDeliverySuggestion(){
  const q=deliveryQuote(); const sub=cartSubtotal();
  if($('stFulfil').value!=='delivery'||!q.free_over||sub<=0||sub>=q.free_over||q.fee<=0) return null;
  const gap=q.free_over-sub; let best=null;
  for(const p of catalog.products){
    if(!p.price_known||p.price<=0) continue;
    const qty=Math.max(p.min_qty||1,Math.ceil(gap/p.price));
    const added=qty*p.price, overshoot=added-gap, score=overshoot*2+qty;
    if(!best||score<best.score) best={p,qty,added,score};
  }
  return best?{gap,...best}:null;
}
/* ---------- original illustrative art per category (not product photos) ---------- */
function artFor(p){
  const c=p.category||''; const spicy=/سبايسي/.test(p.name);
  const roll=(x,y,r,fill)=>`<g transform="translate(${x} ${y}) rotate(-18)"><rect x="${-r}" y="${-r*0.42}" width="${r*2}" height="${r*0.84}" rx="${r*0.42}" fill="${fill}"/><path d="M${-r} 0h${r*2}" stroke="#00000030" stroke-width="3"/></g>`;
  const leaf=(x,y,s,fill)=>`<path transform="translate(${x} ${y}) scale(${s})" d="M0 26C-22 4-14-26 12-38c6 24-2 50-12 64Z" fill="${fill}"/>`;
  let inner='',bg='#ecfccb';
  if(/ورق عنب/.test(c)){ bg='#dcfce7'; inner=leaf(38,58,1,'#16a34a')+leaf(112,58,1,'#15803d')
    +roll(58,52,26,'#4d7c0f')+roll(92,62,26,'#65a30d')+roll(75,38,24,'#84cc16'); }
  else if(/ملفوف/.test(c)){ bg='#fef9c3'; inner=leaf(36,60,1,'#a3e635')+leaf(114,60,1,'#84cc16')
    +roll(58,52,26,'#d9f99d')+roll(92,62,26,'#ecfccb')+roll(75,38,24,'#bef264'); }
  else if(/محاشي/.test(c)){ bg='#ffedd5'; inner=roll(52,58,24,'#ea580c')+roll(84,44,24,'#16a34a')
    +roll(102,66,22,'#facc15')+`<circle cx="66" cy="30" r="9" fill="#dc2626"/>`; }
  else if(/كبة/.test(c)){ bg='#fef3c7'; inner=[48,78,108].map((x,i)=>
    `<path transform="translate(${x} ${58+(i%2)*10})" d="M0-26C16-8 16 12 0 28C-16 12-16-8 0-26Z" fill="#b45309"/>`).join('')
    +leaf(28,66,.8,'#16a34a')+leaf(126,66,.8,'#15803d'); }
  else if(/فتة/.test(c)){ bg='#fce7f3'; inner=`<path d="M28 48h94l-10 34a10 10 0 0 1-10 7H48a10 10 0 0 1-10-7Z" fill="#9d174d"/>
    <ellipse cx="75" cy="48" rx="47" ry="10" fill="#fdf2f8"/><circle cx="55" cy="44" r="7" fill="#f59e0b"/>
    <circle cx="78" cy="42" r="7" fill="#dc2626"/><circle cx="98" cy="45" r="7" fill="#16a34a"/>`; }
  else if(/بوكس/.test(c)){ bg='#e0e7ff'; inner=`<rect x="26" y="34" width="98" height="56" rx="10" fill="#7c2d12"/>
    <rect x="26" y="34" width="98" height="16" rx="8" fill="#9a3412"/><rect x="68" y="34" width="14" height="56" fill="#facc15"/>
    ${roll(52,66,17,'#65a30d')}${roll(98,66,17,'#84cc16')}`; }
  else { bg='#f1f5f9'; inner=`<circle cx="75" cy="56" r="36" fill="#fff" stroke="#cbd5e1" stroke-width="4"/>
    <circle cx="75" cy="56" r="22" fill="#fde68a"/>`+leaf(75,66,.7,'#16a34a'); }
  if(spicy) inner+=`<path transform="translate(126 22)" d="M0 0c10 2 14 12 8 22C2 16-2 8 0 0Z" fill="#dc2626"/><path d="M126 22c2-6 8-8 12-6" stroke="#15803d" stroke-width="4" fill="none"/>`;
  return `<svg viewBox="0 0 150 100" aria-hidden="true"><rect width="150" height="100" fill="${bg}"/>
    <ellipse cx="75" cy="90" rx="56" ry="7" fill="#00000018"/>${inner}</svg>`;
}
function availInfo(p){
  const a=p.availability?.[$('stBranch').value];
  if(a?.known) return a.remaining_est>0
    ?{cls:'ok',text:`متوفر: ${fmt(a.remaining_est)} ${p.unit}`,out:false}
    :{cls:'out',text:'نفد في الفرع',out:true};
  return {cls:'ask',text:'يُؤكد عند الطلب',out:false};
}
function stepperHtml(p){
  const qty=cart.get(p.id)||0; const min=p.min_qty||1;
  if(!qty) return `<button type="button" class="add-btn" onclick="stepQty(${p.id},1)"
    aria-label="أضف ${esc(p.name)} إلى السلة${min>1?`، يبدأ بـ${min}`:''}">إضافة للسلة</button>`;
  const quick=p.unit==='حبة'&&p.price_known&&p.price<=2
    ?`<div class="quick-row">${[10,20].map(n=>`<button type="button" onclick="addQty(${p.id},${n})" aria-label="أضف ${n} من ${esc(p.name)}">+${n}</button>`).join('')}</div>`:'';
  return `<div class="stepper">
    <button type="button" class="minus" onclick="stepQty(${p.id},-1)" aria-label="إنقاص ${esc(p.name)}">−</button>
    <input type="number" min="0" step="any" inputmode="decimal" enterkeyhint="done" dir="ltr" id="qty${p.id}" value="${qty}"
      aria-label="كمية ${esc(p.name)}" onchange="setQty(${p.id},this.value)">
    <button type="button" onclick="stepQty(${p.id},1)" aria-label="زيادة ${esc(p.name)}">+</button></div>${quick}`;
}
function cardHtml(p,featured=false){
  const a=availInfo(p); const qty=cart.get(p.id)||0;
  const badge=featured?( /جمعات/.test(p.name)?'للجمعات':/عائلة/.test(p.name)?'للعائلة':'بوكس مميز')
    :(/سبايسي/.test(p.name)?'🌶 سبايسي':'');
  return `<article class="p-card${qty?' in-cart':''}" data-pid="${p.id}">
    <div class="p-art">${p.has_image&&p.image_url?`<img class="p-photo" src="${esc(p.image_url)}" alt="${esc(p.name)}" loading="lazy">`:artFor(p)}${badge?`<span class="p-badge">${badge}</span>`:''}${bestRank(p)&&bestRank(p)<=3?'<span class="p-badge p-badge-best">🔥 الأكثر مبيعاً</span>':''}
    ${p.has_image?'':'<span class="art-tag">رسم توضيحي</span>'}</div>
    <div class="p-body"><h3>${esc(p.name)}</h3>
    ${p.min_qty>1||p.notes?`<span class="p-meta">${p.min_qty>1?`حد أدنى ${p.min_qty} ${esc(p.unit)}`:''}${p.min_qty>1&&p.notes?' · ':''}${p.notes?esc(p.notes):''}</span>`:''}
    ${p.price_known?`<span class="p-price">${fmt(p.price)} ر.س <small>/ ${esc(p.unit)}${p.min_qty>1?` · حد ${p.min_qty}`:''}</small></span>`
      :'<span class="p-price"><small>السعر يُؤكد عند تأكيد الطلب</small></span>'}
    <span class="p-avail ${a.cls}">${esc(a.text)}</span>
    <div class="p-actions">${a.out?'<button type="button" class="add-btn" disabled>غير متوفر</button>':stepperHtml(p)}</div>
    </div></article>`;
}
function renderFeatured(){
  const boxes=catalog.products.filter(p=>/بوكس/.test(p.category)&&p.price_known&&p.price>=50)
    .sort((a,b)=>b.price-a.price).slice(0,2);
  $('featuredSection').hidden=!boxes.length;
  $('featured').innerHTML=boxes.map(p=>cardHtml(p,true)).join('');
}
function renderCatalog(){
  if(searchIndex.size!==catalog.products.length) buildSearchIndex();
  const qTokens=expandSynonyms(normArabic($('stSearch').value||''))
    .split(/\s+/).filter(Boolean);
  const cat=$('stCategory').value;
  const onlyAvail=$('stOnlyAvail').checked; const sort=$('stSort').value;
  let rows=catalog.products.filter(p=>(!cat
      ||(cat===BEST_SELLER_CAT?bestRank(p)!==null:p.category===cat))
    &&qTokens.every(t=>(searchIndex.get(p.id)||'').includes(t))
    &&(!onlyAvail||availInfo(p).cls==='ok'));
  const byRank=(a,b)=>(bestRank(a)??1e9)-(bestRank(b)??1e9)
    ||a.name.localeCompare(b.name,'ar');
  if(sort==='best-seller'||(cat===BEST_SELLER_CAT&&sort==='default'))
    rows=[...rows].sort(byRank);
  if(sort==='price-asc') rows=[...rows].sort((a,b)=>(a.price??1e9)-(b.price??1e9));
  if(sort==='price-desc') rows=[...rows].sort((a,b)=>(b.price??-1)-(a.price??-1));
  if(sort==='name') rows=[...rows].sort((a,b)=>a.name.localeCompare(b.name,'ar'));
  $('catalog').innerHTML=rows.map(p=>cardHtml(p)).join('')
    ||'<p>لا منتجات مطابقة. جرّب كلمة أخرى أو ألغِ «المتوفر المؤكد فقط».</p>';
  $('catalogCount').textContent=rows.length?`عرض ${rows.length} من ${catalog.products.length} منتجاً`:'';
  renderFeatured();
}
function renderChips(){
  const hasBest=catalog.products.some(p=>bestRank(p)!==null);
  const cats=['',...(hasBest?[BEST_SELLER_CAT]:[]),...(catalog.categories||[])];
  $('catChips').innerHTML=cats.map(c=>`<button type="button" role="tab"
    class="cat-chip${c===BEST_SELLER_CAT?' cat-chip-best':''}${$('stCategory').value===c?' on':''}" data-cat="${esc(c)}"
    aria-selected="${$('stCategory').value===c}">${c===BEST_SELLER_CAT?'🔥 الأكثر مبيعاً':c?esc(c):'الكل'}</button>`).join('');
  $('catChips').querySelectorAll('.cat-chip').forEach(b=>b.onclick=()=>{
    $('stCategory').value=b.dataset.cat; renderChips(); renderCatalog(); });
}
/* تحديث بطاقة الصنف وحده (كتالوج + بوكسات) بدل إعادة رسم ٢٠ بطاقة عند
   كل نقرة: أسرع على الجوال ولا يقفز التمرير ولا يضيع تركيز حقل الكمية. */
function refreshCard(id){ const p=productById(id); if(!p) return;
  document.querySelectorAll(`.p-card[data-pid="${id}"]`).forEach(card=>{
    card.classList.toggle('in-cart',!!cart.get(id));
    const act=card.querySelector('.p-actions');
    if(act) act.innerHTML=availInfo(p).out
      ?'<button type="button" class="add-btn" disabled>غير متوفر</button>':stepperHtml(p);
  }); }
function refreshAllCards(){ for(const p of catalog.products) refreshCard(p.id); }
window.setQty=(id,value)=>{ const before=cartItemsCount();
  const p=productById(id); let qty=Number(normDigits(value)||0);
  if(qty>0&&qty<(p.min_qty||1)){ qty=p.min_qty||1; toast(`${p.name}: الحد الأدنى ${qty} ${p.unit}`); }
  if(qty>0) cart.set(id,qty); else cart.delete(id);
  couponState=null; renderCart(); refreshCard(id); funnelCartIfAdded(before); };
window.stepQty=(id,dir)=>{ const before=cartItemsCount();
  const p=productById(id); const min=p.min_qty||1;
  const cur=cart.get(id)||0; let qty=cur+dir*min;
  if(dir>0&&cur===0) qty=min;
  if(qty<min) qty=0;
  if(qty) cart.set(id,qty); else cart.delete(id);
  couponState=null; renderCart(); refreshCard(id); funnelCartIfAdded(before); };
window.addQty=(id,n)=>{ const before=cartItemsCount(); const p=productById(id);
  cart.set(id,(cart.get(id)||0)+n); couponState=null; renderCart(); refreshCard(id);
  funnelCartIfAdded(before);
  toast(`أُضيف ${n} ${p.unit} من ${p.name}`); };
window.removeFromCart=id=>{ cart.delete(id); couponState=null; renderCart(); refreshCard(id); };
window.applySuggestion=()=>{ const s=freeDeliverySuggestion(); if(!s) return;
  const before=cartItemsCount();
  cart.set(s.p.id,(cart.get(s.p.id)||0)+s.qty); couponState=null;
  renderCart(); refreshCard(s.p.id); funnelCartIfAdded(before); toast(`أُضيف ${s.p.name} ×${s.qty} — توصيلك الآن مجاني`); };
function renderCart(){ saveStoreCart();
  const rows=[...cart.entries()].map(([id,qty])=>{ const p=productById(id); if(!p) return '';
    return `<div class="cart-line"><div><b>${esc(p.name)}</b>
      <small>${fmt(qty)} ${esc(p.unit)}${p.price_known?' × '+fmt(p.price)+' ر.س = '+fmt(qty*p.price)+' ر.س':' · السعر يُؤكد'}</small>
      <button type="button" class="remove-btn" onclick="removeFromCart(${id})">حذف من السلة</button></div>
      <div class="stepper"><button type="button" class="minus" onclick="stepQty(${id},-1)" aria-label="إنقاص ${esc(p.name)}">−</button>
      <input type="number" min="0" step="any" inputmode="decimal" enterkeyhint="done" dir="ltr" value="${qty}" aria-label="كمية ${esc(p.name)}" onchange="setQty(${id},this.value)">
      <button type="button" onclick="stepQty(${id},1)" aria-label="زيادة ${esc(p.name)}">+</button></div></div>`; }).join('');
  $('cart').innerHTML=rows||'<p class="hint">سلتك فارغة — أضف منتجات من الأعلى بضغطة واحدة.</p>';
  const abandonBox=$('abandonBox'); if(abandonBox) abandonBox.hidden=!cart.size;
  renderSummary(); renderSticky();
}
function totals(){
  const sub=cartSubtotal(); const q=deliveryQuote();
  const couponDisc=couponState&&!couponState.free_delivery?Math.min(couponState.discount||0,sub):0;
  const capPct=Number(catalog.loyalty?.max_discount_pct??20);
  const points=Math.min(Math.max(0,Math.floor(Number($('stPoints').value||0))),
    Math.floor(sub*capPct/100));
  const discount=Math.min(sub,couponDisc+points);
  return {sub,q,couponDisc,points,discount,total:Math.max(0,sub-discount)+q.fee};
}
function renderSummary(){
  const t=totals(); const branch=catalog.branches.find(b=>b.id===Number($('stBranch').value));
  const hours=catalog.slots?.policy_label||'';
  const warn=$('stFulfil').value==='delivery'&&t.sub>0&&t.sub<t.q.min
    ?`<p class="error">الحد الأدنى للتوصيل ${t.q.min} ر.س — أضف ${fmt(t.q.min-t.sub)} ر.س أو اختر الاستلام.</p>`:'';
  $('summaryBox').innerHTML=cart.size?`
    <div class="sum-line"><span>الأصناف (${cart.size} صنف)</span><b>${fmt(t.sub)} ر.س</b></div>
    ${t.couponDisc?`<div class="sum-line"><span>خصم الكوبون ${esc(couponState.code)}</span><b>−${fmt(t.couponDisc)} ر.س</b></div>`:''}
    ${t.points?`<div class="sum-line"><span>نقاط ولاء مستبدلة</span><b>−${fmt(t.points)} ر.س</b></div>`:''}
    <div class="sum-line"><span>${$('stFulfil').value==='delivery'?'التوصيل':'الاستلام من الفرع'}</span>
      <b>${t.q.fee===0?'مجاني':fmt(t.q.fee)+' ر.س'}</b></div>
    <p class="hint">${esc(t.q.reason||'')}</p>${warn}
    <div class="sum-line sum-total"><span>الإجمالي عند التسليم</span><span>${fmt(t.total)} ر.س</span></div>
    <p class="hint">${branch?'فرع التنفيذ: '+esc(branch.name_ar)+' — '+esc(branch.city):''}${hours?' · '+esc(hours):''}</p>`
    :'<p class="hint">أضف منتجات لتظهر هنا الأصناف والتوصيل والإجمالي قبل التأكيد.</p>';
  /* free-delivery progress */
  const s=freeDeliverySuggestion(); const box=$('freeProgress');
  if($('stFulfil').value==='delivery'&&t.q.free_over&&t.sub>0&&t.sub<t.q.free_over&&t.q.fee>0){
    const pct=Math.min(100,Math.round(t.sub/t.q.free_over*100));
    box.innerHTML=`<div class="free-box"><b>🚚 باقي ${fmt(t.q.free_over-t.sub)} ر.س ويصير توصيلك مجانياً</b>
      <div class="free-bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><i style="width:${pct}%"></i></div>
      ${s?`<span>اقتراح إكمال: ${esc(s.p.name)} ×${s.qty} بـ${fmt(s.added)} ر.س بدل دفع ${fmt(t.q.fee)} ر.س توصيلاً.</span><br>
      <button type="button" class="suggest-btn" onclick="applySuggestion()">أضف ${esc(s.p.name)} ×${s.qty} واجعل التوصيل مجانياً</button>`:''}</div>`;
  } else if($('stFulfil').value==='delivery'&&t.q.fee===0&&t.sub>0){
    box.innerHTML=`<div class="free-box done"><b>✅ توصيلك مجاني</b> — ${esc(t.q.reason||'')}</div>`;
  } else box.innerHTML='';
}
function renderSticky(){
  const bar=$('stickyBar'); const t=totals();
  bar.hidden=!cart.size;
  document.body.classList.toggle('has-cart',!!cart.size);
  /* Bottom-nav cart badge (distinct items) + live total. */
  const badge=$('navCartBadge');
  if(badge){ badge.hidden=!cart.size; badge.textContent=cart.size||''; }
  const navTotal=$('navCartTotal');
  if(navTotal) navTotal.textContent=cart.size?fmt(t.total)+' ر.س':'';
  const navCart=$('navCart');
  if(navCart) navCart.setAttribute('aria-label',cart.size
    ?`السلة: ${cart.size} صنف، الإجمالي ${fmt(t.total)} ريال — إتمام الطلب`:'السلة، فارغة');
  if(!cart.size) return;
  $('stickyTotal').textContent=fmt(t.total)+' ر.س';
  $('stickyMeta').textContent=`${cart.size} صنف · أصناف ${fmt(t.sub)} ر.س · توصيل ${t.q.fee===0?'مجاني':fmt(t.q.fee)+' ر.س'}`;
}
function openNowInfo(){
  const s=catalog.slots||{}; if(!s.open||!s.close) return null;
  const parts=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Riyadh',hour:'2-digit',minute:'2-digit',hour12:false})
    .formatToParts(new Date()); const h=Number(parts.find(x=>x.type==='hour').value)%24;
  const m=Number(parts.find(x=>x.type==='minute').value); const nowMin=h*60+m;
  const [oh,om]=s.open.split(':').map(Number),[ch,cm]=s.close.split(':').map(Number);
  const openMin=oh*60+om, closeMin=ch*60+cm;
  const open=closeMin>openMin?(nowMin>=openMin&&nowMin<closeMin):(nowMin>=openMin||nowMin<closeMin);
  return {open,label:`${s.open} – ${s.close}${s.overnight?' بعد منتصف الليل':''}`};
}
function renderHero(){
  const info=openNowInfo(); const d=catalog.delivery||{};
  const chips=[];
  if(info) chips.push(`<span class="hero-chip ${info.open?'open':'closed'}">${info.open?'🟢 مفتوح الآن':'🔴 مغلق الآن'} · يومياً ${esc(info.label)}</span>`);
  if(d.near_free) chips.push(`<span class="hero-chip">🚚 توصيل مجاني للقريب ضمن ${d.near_minutes??5} دقائق ولطلبات ${d.free_over??50} ر.س فأكثر</span>`);
  chips.push(`<span class="hero-chip">🏪 ${catalog.branches.map(b=>esc(b.name_ar)).join(' · ')}</span>`);
  chips.push('<span class="hero-chip">💵 الدفع عند الاستلام</span>');
  $('heroInfo').innerHTML=chips.join('');
  updateBranchContact();
  $('footNote').textContent=(catalog.note||'')+' '+(catalog.payment||'');
}
function updateBranchContact(){
  const branch=catalog.branches.find(b=>b.id===Number($('stBranch')?.value))||catalog.branches[0];
  const number=String(branch?.whatsapp_number||branch?.phone||catalog.whatsapp_number||'').replace(/\D/g,'');
  const wa=$('waBtn'), navWa=$('navWa'), call=$('callBtn');
  if(!number){ if(wa)wa.hidden=true; if(navWa)navWa.hidden=true; if(call)call.hidden=true; return; }
  const href=`https://wa.me/${number}?text=${encodeURIComponent('مرحباً درة العنب، أستفسر عن طلب'+(branch?' — فرع '+branch.name_ar:''))}`;
  if(wa){ wa.hidden=false; wa.href=href; }
  if(navWa){ navWa.hidden=false; navWa.href=href; }
  if(call){ call.hidden=false; call.href='tel:+'+number; }
  const heroCall=$('heroCallBtn'); if(heroCall) heroCall.href='tel:+'+number;
}
async function loadSlots(preloaded=null){
  try{ const d=preloaded||await api('/api/store/slots'+(STORE_SLUG?'?restaurant='+STORE_SLUG:''));
    const branchId=Number($('stBranch').value);
    const b=d.branches.find(x=>x.branch_id===branchId)||d.branches[0];
    $('stSlot').innerHTML='<option value="">أقرب وقت ممكن</option>'+(b?b.slots.map(s=>
      `<option value="${s.slot}" ${s.full?'disabled':''}>${s.after_midnight?'بعد منتصف الليل':'اليوم'} ${s.time}${s.full?' (ممتلئة)':` (متبقٍ ${s.remaining})`}</option>`).join(''):'');
    if(d.suggestion?.suggested_branch)
      $('branchSuggest').textContent=`اقتراح الفرع الأقل ازدحاماً الآن: ${d.suggestion.suggested_branch} (${d.suggestion.basis})`;
  }catch(e){ /* slots optional */ }
}
async function load(){
  /* الكتالوج والفتحات بالتوازي: رحلة شبكة واحدة بدل رحلتين متتابعتين */
  const [cat,slotsData]=await Promise.all([
    api('/api/store/catalog'+(STORE_SLUG?'?restaurant='+STORE_SLUG:'')),
    api('/api/store/slots'+(STORE_SLUG?'?restaurant='+STORE_SLUG:'')).catch(()=>null)]);
  catalog=cat;
  if(catalog.restaurant?.slug && catalog.restaurant.slug!=='durat-alenab'){ const bl=$('brandLogo'); if(bl) bl.hidden=true; }
  if(catalog.restaurant?.name){ document.title='متجر '+catalog.restaurant.name;
    $('storeTitle').textContent=catalog.restaurant.name; }
  $('storeNote').textContent='الأسعار المعروضة من قائمة المطعم المعتمدة؛ اضغط «إضافة للسلة» ثم عدّل الكمية.';
  $('stBranch').innerHTML=catalog.branches.map(b=>
    `<option value="${b.id}">${esc(b.name_ar)} — ${esc(b.city)} (${esc(b.open||'')}–${esc(b.close||'')})</option>`).join('');
  /* فرع العميل العائد محفوظ: عميل الرياض لا يعيد الاختيار كل مرة */
  const savedBranch=Number(persist.get('adra_store_branch'+(STORE_SLUG?'_'+STORE_SLUG:''),0));
  if(savedBranch&&catalog.branches.some(b=>b.id===savedBranch)) $('stBranch').value=String(savedBranch);
  const kicker=document.querySelector('.hero-kicker');
  if(kicker) kicker.textContent=[...new Set(catalog.branches.map(b=>b.city))].join(' وال')
    +' · '+catalog.branches.map(b=>b.name_ar).join(' · ')
      +((catalog.coming_soon_branches||[]).length?' · قريباً: '+catalog.coming_soon_branches.map(b=>b.city).join('، '):'');
  updateBranchContact();
  if(catalog.delivery?.near_free){
    const n=catalog.delivery.near_minutes??5;
    $('stZone').innerHTML=
      `<option value="auto">احسب قربي من موقعي المرفق</option>`+
      `<option value="near">قريب ضمن ${n} دقائق من الفرع — توصيل مجاني</option>`+
      `<option value="far">أبعد من ${n} دقائق — ${catalog.delivery.default_fee} ر.س تحت ${catalog.delivery.free_over} ر.س</option>`;
  } else $('stZone').innerHTML=(catalog.delivery?.zones||[]).map(z=>
    `<option value="${esc(z.name)}">${esc(z.name)} — توصيل ${z.fee} ر.س، حد أدنى ${z.min_order}، مجاني فوق ${z.free_over}</option>`).join('');
  $('deliveryNote').textContent=(catalog.delivery?.policy_label||catalog.delivery?.defaults_label||'')
    +' '+(catalog.delivery?.proximity_basis||'')+' · '+(catalog.slots?.policy_label||catalog.slots?.defaults_label||'');
  $('stCategory').innerHTML='<option value="">كل التصنيفات</option>'
    +`<option value="${BEST_SELLER_CAT}">🔥 الأكثر مبيعاً</option>`
    +(catalog.categories||[]).map(c=>`<option>${esc(c)}</option>`).join('');
  buildSearchIndex();
  if(catalog.loyalty) $('loyaltyHint').textContent=
    `(نقطة = 1 ر.س، حد الاستبدال ${catalog.loyalty.max_discount_pct}% من الأصناف، وتكسب نقطة لكل ${catalog.loyalty.points_per_10sar?Math.round(10/catalog.loyalty.points_per_10sar):10} ر.س)`;
  const pay=$('stPayment');
  if(catalog.payment_methods&&!catalog.payment_methods.electronic_enabled){
    /* لا خيارات معطلة تربك العميل: الدفع عند التسليم فقط حتى التفعيل */
    pay.closest('label').hidden=true;
    const note=document.createElement('p'); note.className='hint';
    note.textContent='💵 الدفع عند الاستلام/التسليم.';
    pay.closest('label').after(note);
  }
  renderHero(); renderChips(); renderCatalog(); renderCart(); renderOccasions(); loadSlots(slotsData);
  funnelEvent('visit');
  const q=new URLSearchParams(location.search);
  if(q.get('code')){ $('trCode').value=q.get('code'); $('trToken').value=q.get('token')||'';
    track(); $('trackSection').scrollIntoView({behavior:'smooth'}); }
  if(q.get('rate')){ $('fbCode').value=q.get('rate'); $('fbToken').value=q.get('token')||'';
    $('feedbackBox').open=true; $('trackSection').scrollIntoView({behavior:'smooth'}); }
}
function setFulfil(v){
  $('stFulfil').value=v;
  $('segDelivery').classList.toggle('on',v==='delivery');
  $('segPickup').classList.toggle('on',v==='pickup');
  $('segDelivery').setAttribute('aria-pressed',v==='delivery');
  $('segPickup').setAttribute('aria-pressed',v==='pickup');
  const delivery=v==='delivery';
  $('zoneLabel').style.display=delivery?'':'none';
  $('hoodLabel').style.display=delivery?'':'none';
  $('addrLabel').style.display=delivery?'':'none';
  renderCart();
}
$('segDelivery').onclick=()=>setFulfil('delivery');
$('segPickup').onclick=()=>setFulfil('pickup');
let searchTimer=null;
$('stSearch').oninput=()=>{ clearTimeout(searchTimer); searchTimer=setTimeout(renderCatalog,120); };
$('stSort').onchange=renderCatalog;
$('stOnlyAvail').onchange=renderCatalog;
$('stZone').onchange=renderCart;
$('stPoints').oninput=renderSummary;
$('stBranch').onchange=()=>{ persist.set('adra_store_branch'+(STORE_SLUG?'_'+STORE_SLUG:''),Number($('stBranch').value)); updateBranchContact(); loadSlots(); renderCatalog(); renderCart(); };
$('stickyGo').onclick=()=>{ funnelEvent('checkout_start'); goNavSection('cart'); };
$('stLocBtn').onclick=()=>{
  if(!navigator.geolocation) return alert('المتصفح لا يدعم تحديد الموقع؛ اكتب الحي والعنوان يدوياً.');
  const btn=$('stLocBtn'); btn.disabled=true;
  $('stLocOut').textContent='جارٍ طلب إذن الموقع… اسمح للمتصفح عند ظهور السؤال.';
  navigator.geolocation.getCurrentPosition(pos=>{
    btn.disabled=false;
    customerLocation={lat:pos.coords.latitude,lng:pos.coords.longitude};
    /* متجر واحد: أقرب فرع مفتوح يحدد مدينة العميل وفرعه آلياً بإذن
       موقعه؛ الاختيار اليدوي من قائمة الفرع يبقى متاحاً دائماً. */
    const ranked=(catalog.branches||[]).filter(b=>b.lat!=null&&b.lng!=null)
      .map(b=>({b,km:haversineKm(b.lat,b.lng,customerLocation.lat,customerLocation.lng)}))
      .sort((a,b)=>a.km-b.km);
    let autoNote='';
    if(ranked.length){ const {b,km}=ranked[0];
      if(km>60){
        /* خارج مدن الفروع: لا نبدّل مدينته لفرع بعيد مئات الكيلومترات
           فيصله طلب لا يمكن توصيله؛ يختار فرعاً يدوياً أو يستلم منه. */
        autoNote=` موقعك يبعد نحو ${km.toFixed(0)} كم عن أقرب فرع (${b.city} — ${b.name_ar})، فقد تكون خارج نطاق التوصيل؛ اختر الفرع يدوياً إن كنت ستستلم منه أو تواصل معنا.`;
      } else {
        $('stBranch').value=String(b.id);
        persist.set('adra_store_branch'+(STORE_SLUG?'_'+STORE_SLUG:''),Number(b.id));
        updateBranchContact(); loadSlots(); renderCatalog();
        autoNote=` حددنا مدينتك آلياً: ${b.city} — أقرب فرع ${b.name_ar} (نحو ${km.toFixed(1)} كم)، ويمكنك تغييره يدوياً.`;
      }
    }
    $('stLocOut').textContent=`أُرفق موقعك الحالي للتوصيل · دقة تقريبية ${Math.round(pos.coords.accuracy||0)}م.${autoNote} حُسب قربك من الفرع في ملخص الطلب.`;
    renderCart();
  },e=>{ btn.disabled=false;
    const why=e.code===1?'رفضت إذن الموقع — فعّله من إعدادات المتصفح لهذا الموقع أو اكتب الحي والعنوان يدوياً'
      :e.code===2?'تعذر تحديد موقعك الآن — اكتب الحي والعنوان يدوياً'
      :'انتهت مهلة تحديد الموقع — حاول مجدداً أو اكتب الحي والعنوان يدوياً';
    $('stLocOut').textContent=why+'.'; },
  {enableHighAccuracy:true,timeout:20000,maximumAge:60000});
};
$('couponBtn').onclick=async()=>{ try{
  const v=await post('/api/store/coupon/validate',{restaurant_slug:STORE_SLUG,code:$('stCoupon').value,subtotal:cartSubtotal(),phone:$('stPhone').value});
  couponState={code:$('stCoupon').value.trim(),discount:v.discount,free_delivery:v.free_delivery};
  if(window.incentiveEvent) incentiveEvent('first_order_coupon','coupon',{coupon_code:$('stCoupon').value.trim()});
  $('couponOut').textContent=v.free_delivery?'✅ كوبون توصيل مجاني صالح — ظهر في الملخص':`✅ كوبون صالح: خصم ${fmt(v.discount)} ر.س — ظهر في الملخص`;
  renderCart();
}catch(e){ couponState=null; $('couponOut').textContent='⚠ '+e.message; renderCart(); } };
$('stOrder').onclick=async()=>{ funnelEvent('checkout_start');
  const fieldErr=(id,msg)=>{ const el=$(id);
    $('stOut').innerHTML='<p class="error" role="alert">⚠ '+esc(msg)+'</p>';
    el.scrollIntoView({behavior:'smooth',block:'center'});
    setTimeout(()=>el.focus({preventScroll:true}),350); };
  if(!cart.size){ $('catalogSection').scrollIntoView({behavior:'smooth'});
    return toast('السلة فارغة — أضف منتجات أولاً'); }
  if(!$('stName').value.trim()) return fieldErr('stName','اكتب اسمك لإتمام الطلب');
  $('stPhone').value=normDigits($('stPhone').value).replace(/[^\d+]/g,'');
  if($('stPhone').value.replace(/\D/g,'').length<9) return fieldErr('stPhone','اكتب رقم جوال صحيحاً (مثال 05xxxxxxxx)');
  if($('stFulfil').value==='delivery'&&!$('stAddr').value.trim())
    return fieldErr('stAddr','اكتب عنوان التوصيل: الحي والشارع وأقرب معلم');
  const btn=$('stOrder'); btn.disabled=true; btn.textContent='جارٍ إرسال الطلب…';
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
    funnelOrderPlaced=true;
    cart.clear(); persist.clear(cartKey); couponState=null; renderCart(); refreshAllCards();
    $('stOut').innerHTML=`✅ تم استلام طلبك <b>${esc(r.code)}</b> في ${esc(r.branch)}${r.scheduled_slot?' لفتحة '+esc(r.scheduled_slot.replace('T',' ')):''}.<br>
      الإجمالي <b>${fmt(r.total_sar)} ر.س</b>${r.discount_sar?' (خصم '+fmt(r.discount_sar)+')':''}${r.fulfillment==='delivery'?(r.delivery_fee?' شامل توصيل '+fmt(r.delivery_fee)+' ر.س':' والتوصيل مجاني'):''}${r.delivery_fee_reason?' — '+esc(r.delivery_fee_reason):''}.<br>
      رمز تأكيد التسليم: <span class="delivery-code">${esc(r.delivery_code)}</span> أعطه المندوب عند الاستلام.<br>
      نقاط ولائك الآن: ${r.points_balance}.<br>
      <a href="/store?code=${encodeURIComponent(r.code)}&token=${encodeURIComponent(r.tracking_token)}">تتبع طلبك مباشرة</a>
      · بعد التسليم قيّم من <a href="${esc(r.rating_link)}">رابط التقييم</a>
      ${r.whatsapp_link?` · <a href="${r.whatsapp_link}" target="_blank" rel="noopener">إرسال ملخص الطلب واتساب</a>`:''}${paymentNote}`;
    $('trCode').value=r.code; $('trToken').value=r.tracking_token;
    try{ localStorage.setItem('adra_store_last_order',JSON.stringify({code:r.code,token:r.tracking_token,phone:$('stPhone').value})); }catch(e){}
    if(window.incentiveEvent) incentiveEvent('encouragement_card','order',{order_code:r.code,coupon_code:$('stCoupon').value.trim()||undefined});
    toast('تم استلام طلبك '+r.code);
    $('stOut').scrollIntoView({behavior:'smooth',block:'center'});
  }catch(e){ alert(e.message); }
  finally{ btn.disabled=false; btn.textContent='إرسال الطلب'; }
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
    <div class="row wrap"><button id="reorderBtn" type="button">🔁 إعادة طلب آخر طلب (استلام)</button>
    <button id="reorderCartBtn" type="button" class="ghost-btn">وضعه في السلة وتعديله</button></div>`:''}`;
  const rb=$('reorderBtn'); if(rb) rb.onclick=async()=>{ try{
    const r=await post('/api/store/reorder',{restaurant_slug:STORE_SLUG,phone:$('pfPhone').value,token:$('pfToken').value,fulfillment:'pickup'});
    $('pfOut').innerHTML=`أُنشئ طلب جديد <b>${esc(r.code)}</b> بإجمالي ${fmt(r.total_sar)} ر.س. رمز التسليم ${esc(r.delivery_code)}.
      <a href="/store?code=${encodeURIComponent(r.code)}&token=${encodeURIComponent(r.tracking_token)}">تتبع</a>`;
  }catch(e){ alert(e.message); } };
  const rc=$('reorderCartBtn'); if(rc) rc.onclick=()=>{
    const before=cartItemsCount();
    for(const i of p.last_order.items) if(productById(i.product_id)) cart.set(i.product_id,i.qty);
    couponState=null; renderCart(); refreshAllCards(); funnelCartIfAdded(before);
    $('checkoutSection').scrollIntoView({behavior:'smooth'}); toast('وُضع طلبك السابق في السلة'); };
}catch(e){ $('pfOut').textContent=e.message; } };
document.querySelectorAll('.stars button').forEach(b=>b.onclick=()=>{
  $('fbRating').value=b.dataset.star;
  document.querySelectorAll('.stars button').forEach(x=>
    x.classList.toggle('on',Number(x.dataset.star)<=Number(b.dataset.star))); });
$('fbRating').onchange=()=>document.querySelectorAll('.stars button').forEach(x=>
  x.classList.toggle('on',Number(x.dataset.star)<=Number($('fbRating').value||0)));
$('fbBtn').onclick=async()=>{ try{
  const r=await post('/api/store/feedback',{restaurant_slug:STORE_SLUG,code:$('fbCode').value,token:$('fbToken').value,
    rating:$('fbRating').value?Number($('fbRating').value):null,complaint:$('fbComplaint').value||null});
  $('fbOut').textContent='شكراً — '+r.note; toast('وصلنا تقييمك، شكراً');
}catch(e){ $('fbOut').textContent=e.message; } };
const TRACK_STEPS=[['new','استُلم','🧾'],['confirmed','تأكد','✅'],['preparing','يُجهّز','👨‍🍳'],
  ['ready','جاهز','📦'],['out_for_delivery','مع المندوب','🛵'],['delivered','تم التسليم','🎉']];
const trackIcon=key=>(TRACK_STEPS.find(([s])=>s===key)||[])[2]||'•';
/* خطوات الخادم الجديدة إن وصلت (tracking_steps) وإلا الخطوات الحالية،
   وبأيقونات في الحالتين. */
function trackingTimeline(r){
  if(r.status==='cancelled') return '<p class="error">✖ هذا الطلب ملغي.</p>';
  let steps=null;
  if(Array.isArray(r.tracking_steps)&&r.tracking_steps.length){
    const cur=r.tracking_steps.findIndex(s=>(s.key||s.status||s.id)===r.status);
    steps=r.tracking_steps.map((s,i)=>{
      const key=s.key||s.status||s.id||'';
      const label=s.label_ar||s.label||s.title
        ||(TRACK_STEPS.find(([k])=>k===key)||[])[1]||key;
      const state=s.state||(s.done||s.completed?'done'
        :(s.current||s.active||i===cur)?'now':(cur>=0&&i<cur)?'done':'');
      return {key,label,icon:s.icon||trackIcon(key),state};
    });
  } else {
    const idx=TRACK_STEPS.findIndex(([s])=>s===r.status);
    steps=TRACK_STEPS.map(([key,label,icon],i)=>
      ({key,label,icon,state:i<idx?'done':i===idx?'now':''}));
  }
  return `<ol class="timeline">${steps.map(s=>
    `<li class="${s.state}"><span class="timeline-icon" aria-hidden="true">${esc(s.icon)}</span>${esc(s.label)}</li>`).join('')}</ol>`;
}
async function track(silent=false){
  try{
    const r=await api(`/api/store/orders/${encodeURIComponent($('trCode').value.trim())}?token=${encodeURIComponent($('trToken').value.trim())}`);
    const timeline=trackingTimeline(r);
    $('trOut').innerHTML=`<p class="status">${esc(r.code)} — ${esc(r.status_ar)} (${esc(r.branch)})</p>
      ${timeline}
      ${r.next_step_ar?`<p class="track-next">⏭ الخطوة التالية: <b>${esc(r.next_step_ar)}</b></p>`:''}
      ${r.courier_label?`<p class="track-courier">🛵 ${esc(r.courier_label)}</p>`:''}
      ${r.eta_label?`<p>🕐 ${esc(r.eta_label)}</p>`:''}
      <p>${r.items.map(i=>`${esc(i.product_name)} ×${fmt(i.qty)}`).join('، ')} · ${r.total_complete?fmt(r.total_sar)+' ر.س':'الإجمالي يُؤكد'}
      ${r.scheduled_slot?' · الفتحة '+esc(r.scheduled_slot.replace('T',' ')):''}</p>
      <p>رمز تأكيد التسليم: <span class="delivery-code">${esc(r.delivery_code)}</span></p>
      ${r.delivery_fee_reason?`<p class="hint">${esc(r.delivery_fee_reason)}</p>`:''}
      <p class="row wrap">${r.whatsapp_link?`<a class="hero-btn wa" href="${r.whatsapp_link}" target="_blank" rel="noopener">واتساب المتجر عن طلبي</a>`:''}
      ${catalog.whatsapp_number?`<a class="hero-btn" id="heroCallBtn" href="tel:+${String(catalog.whatsapp_number).replace(/\D/g,'')}">📞 اتصال بالمتجر</a>`:''}
      ${r.courier_location?`<a class="hero-btn" target="_blank" rel="noopener" href="${isIOSDevice()
        ?`https://maps.apple.com/?q=${r.courier_location.lat},${r.courier_location.lng}`
        :`https://www.google.com/maps/search/?api=1&query=${r.courier_location.lat},${r.courier_location.lng}`}">🗺 موقع المندوب في الخرائط</a>`:''}
      ${r.courier_whatsapp_link?`<a class="hero-btn wa" href="${r.courier_whatsapp_link}" target="_blank" rel="noopener">واتساب المندوب</a>`:''}
      ${r.rating_link?`<a class="hero-btn primary" href="${esc(r.rating_link)}">⭐ قيّم طلبك</a>`:''}</p>
      <p class="hint">${r.events.map(e=>esc(e.status_ar)+' '+esc(e.created_at)).join(' ← ')}</p>
      ${r.courier_location?`<p class="status">موقع المندوب: ${r.courier_location.lat.toFixed(5)}, ${r.courier_location.lng.toFixed(5)}
        · قبل ${r.courier_location.age_minutes} دقيقة${r.courier_location.stale?' (قديم)':''}</p>
        <p class="hint">${esc(r.map_note||r.courier_location.note||'')}</p>`
        :`<p class="hint">${esc(r.map_note||'موقع المندوب يظهر عند خروج الطلب للتوصيل إن فعّلته الإدارة وشاركه المندوب.')}</p>`}`;
    const mapEl=$('trackMap');
    if(r.courier_location){ await ensureLeaflet().catch(()=>null); }
    if(r.courier_location&&window.L){ mapEl.hidden=false;
      if(!trackMap){ trackMap=L.map('trackMap',{scrollWheelZoom:false}).setView([r.courier_location.lat,r.courier_location.lng],15);
        L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,attribution:'© OpenStreetMap contributors'}).addTo(trackMap); }
      if(window._trackMarker) window._trackMarker.remove();
      window._trackMarker=L.marker([r.courier_location.lat,r.courier_location.lng],
        {icon:L.divIcon({className:'',html:'<div class="map-pin">مندوب</div>',iconSize:[52,34],iconAnchor:[26,17]})})
        .addTo(trackMap).bindPopup('مندوب طلبك '+esc(r.code));
      trackMap.setView([r.courier_location.lat,r.courier_location.lng],15);
      setTimeout(()=>trackMap.invalidateSize(),80);
      if(!window._trackResize){ window._trackResize=true;
        addEventListener('resize',()=>trackMap&&trackMap.invalidateSize());
        addEventListener('orientationchange',()=>setTimeout(()=>trackMap&&trackMap.invalidateSize(),250)); }
    } else if(mapEl) mapEl.hidden=true;
    clearInterval(trackTimer);
    if(!['delivered','cancelled'].includes(r.status))
      trackTimer=setInterval(()=>track(true),
        r.status==='out_for_delivery'?15000:30000);
    const pushBtn=$('pushEnableTrackBtn');
    if(pushBtn) pushBtn.classList.toggle('push-highlight',
      !['delivered','cancelled'].includes(r.status)
      &&localStorage.getItem('adra_store_push')!=='1');
  }catch(e){ if(!silent) $('trOut').textContent=e.message; }
}
$('trBtn').onclick=()=>track();
const CUSTOMER_FIELDS=['stName','stPhone','stAddr','stNeighborhood','stNote'];
(function restoreCustomer(){ const saved=persist.get('adra_store_customer',{});
  if(saved.stPhone&&$('pfPhone')) $('pfPhone').value=saved.stPhone;
  for(const id of CUSTOMER_FIELDS){ const el=$(id); if(el&&saved[id]) el.value=saved[id]; }
  const save=()=>persist.set('adra_store_customer',
    Object.fromEntries(CUSTOMER_FIELDS.map(id=>[id,$(id)?.value||''])));
  for(const id of CUSTOMER_FIELDS){ const el=$(id);
    if(el){ el.addEventListener('input',save); el.addEventListener('change',save); } }
  if(saved.stFulfil) setFulfil(saved.stFulfil);
  const saveFulfil=()=>{ const s=persist.get('adra_store_customer',{}); s.stFulfil=$('stFulfil').value;
    persist.set('adra_store_customer',s); };
  $('segDelivery').addEventListener('click',saveFulfil);
  $('segPickup').addEventListener('click',saveFulfil);
})();
let installPrompt=null;
const isIOSDevice=()=>/iPhone|iPad|iPod/.test(navigator.userAgent)
  ||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1);
const isStandalone=()=>window.matchMedia('(display-mode: standalone)').matches
  ||navigator.standalone===true;
window.addEventListener('beforeinstallprompt',e=>{ e.preventDefault(); installPrompt=e; });
function showInstallSheet(){
  const ua=navigator.userAgent;
  const inApp=/WhatsApp|Instagram|FBAN|FBAV|Twitter|Snapchat|TikTok/.test(ua);
  let steps;
  if(inApp) steps='<li>افتح هذا الرابط في متصفح '+(isIOSDevice()?'Safari':'Chrome')
    +' من قائمة النقاط الثلاث أعلى الشاشة (فتح في المتصفح).</li>'
    +'<li>ثم اضغط زر «ثبّت المتجر على جوالك» هناك.</li>';
  else if(isIOSDevice()) steps='<li>اضغط زر المشاركة <b>⬆</b> أسفل شاشة Safari.</li>'
    +'<li>مرّر واختر <b>«إضافة إلى الشاشة الرئيسية»</b>.</li>'
    +'<li>اضغط <b>«إضافة»</b> — ستظهر أيقونة «درة العنب» على شاشتك.</li>';
  else steps='<li>اضغط قائمة النقاط الثلاث <b>⋮</b> في المتصفح.</li>'
    +'<li>اختر <b>«تثبيت التطبيق»</b> أو «الإضافة إلى الشاشة الرئيسية».</li>'
    +'<li>أكّد التثبيت — ستظهر أيقونة «درة العنب» على شاشتك.</li>';
  $('installSteps').innerHTML='<ol>'+steps+'</ol>'
    +'<p class="hint">بعد التثبيت يفتح المتجر كتطبيق بأيقونته، وسلتك وبياناتك محفوظة.</p>';
  $('installSheet').hidden=false;
  pushStoreHistory('install');
  $('installClose').focus();
}
$('installClose').onclick=()=>{ if(storeNavDepth>0) history.back(); else $('installSheet').hidden=true; };
$('installSheet').addEventListener('click',e=>{
  if(e.target===$('installSheet')) $('installSheet').hidden=true; });
if(isStandalone()) $('installBtn').hidden=true;
$('installBtn').onclick=async()=>{
  if(installPrompt){ installPrompt.prompt();
    const choice=await installPrompt.userChoice.catch(()=>null);
    installPrompt=null;
    if(choice?.outcome==='accepted') $('installBtn').hidden=true;
    return; }
  showInstallSheet();
};
/* ---------- bottom navigation: smooth scroll + active section ---------- */
function setActiveNav(key){
  document.querySelectorAll('.bottom-nav-item[data-nav]').forEach(el=>{
    const on=el.dataset.nav===key;
    el.classList.toggle('on',on);
    if(on) el.setAttribute('aria-current','page'); else el.removeAttribute('aria-current');
  });
}
/* رجوع داخلي: كل قسم/خطوة في سجل المتصفح فزر رجوع الجوال يعود
   للخطوة السابقة ولا يخرج إلا من المنتجات (الرئيسية). السلة وبيانات
   العميل محفوظة محلياً فلا تضيع. */
let storeNavDepth=0,storeNavPop=false,storeNavKey='products';
function updateStoreBack(){ const b=$('storeBackBtn');
  if(b) b.hidden=storeNavKey==='products'&&storeNavDepth===0; }
function pushStoreHistory(key){
  if(storeNavPop||key===storeNavKey){ storeNavKey=key; updateStoreBack(); return; }
  storeNavKey=key; storeNavDepth++;
  try{ history.pushState({adraSection:key,depth:storeNavDepth},'',
    location.pathname+location.search+'#'+key); }catch(e){}
  updateStoreBack();
}
try{ history.replaceState({adraSection:'products',depth:0},'',
  location.pathname+location.search); }catch(e){}
window.addEventListener('popstate',e=>{
  const key=e.state?.adraSection||'products';
  storeNavDepth=Math.max(0,Number(e.state?.depth||0));
  if(!$('installSheet').hidden) $('installSheet').hidden=true;
  storeNavPop=true; goNavSection(key); storeNavPop=false;
  storeNavKey=key; updateStoreBack();
});
if($('storeBackBtn')) $('storeBackBtn').onclick=()=>{
  if(storeNavDepth>0) history.back();
  else goNavSection('products');
};
function goNavSection(key){
  if(key==='cart') funnelEvent('checkout_start');
  let targetId={products:'catalogSection',boxes:'featuredSection',cart:'checkoutSection',
    track:'trackSection',account:'accountSection'}[key];
  if(key==='boxes'&&$('featuredSection').hidden){
    /* No featured boxes for this restaurant: filter the catalog instead. */
    const cat=(catalog.categories||[]).find(c=>/بوكس/.test(c));
    if(cat){ $('stCategory').value=cat; renderChips(); renderCatalog(); }
    targetId='catalogSection';
  }
  if(key==='account') $('accountSection').open=true;
  const el=$(targetId); if(!el) return;
  pushStoreHistory(key);
  setActiveNav(key);
  el.scrollIntoView({behavior:'smooth',block:'start'});
}
document.querySelectorAll('.bottom-nav-item[data-target]').forEach(el=>
  el.addEventListener('click',()=>goNavSection(el.dataset.nav)));
document.querySelectorAll('a[href="#catalogSection"],a[href="#trackSection"]').forEach(a=>
  a.addEventListener('click',e=>{ e.preventDefault();
    goNavSection(a.getAttribute('href')==='#trackSection'?'track':'products'); }));
if('IntersectionObserver' in window){
  const sectionNav={catalogSection:'products',featuredSection:'boxes',
    checkoutSection:'cart',accountSection:'account',trackSection:'track'};
  const navObserver=new IntersectionObserver(entries=>{
    for(const e of entries) if(e.isIntersecting&&sectionNav[e.target.id])
      setActiveNav(sectionNav[e.target.id]);
  },{rootMargin:'-30% 0px -55% 0px'});
  for(const id of Object.keys(sectionNav)){ const el=$(id); if(el) navObserver.observe(el); }
}
load().catch(e=>{ $('catalog').textContent='تعذر تحميل الكتالوج: '+e.message; });
if('serviceWorker' in navigator){
  const hadController=!!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js')
    .then(reg=>reg.update().catch(()=>{})).catch(()=>{});
  navigator.serviceWorker.addEventListener('controllerchange',()=>{
    if(hadController&&!sessionStorage.getItem('adra_sw_reloaded')){
      sessionStorage.setItem('adra_sw_reloaded','1'); location.reload(); }
  });
}

/* ---- 🔔 إشعارات الجوال: إذن المتصفح عند الضغط مباشرة، حالة طلب فقط ---- */
function pushSupported(){ return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window; }
function pushProof(){
  const saved=(()=>{ try{return JSON.parse(localStorage.getItem('adra_store_last_order')||'null');}catch(e){return null;} })();
  return { phone:$('stPhone')?.value||saved?.phone||'',
    order_code:$('trCode')?.value?.trim()||saved?.code||'',
    tracking_token:$('trToken')?.value?.trim()||saved?.token||'' };
}
function renderStorePushState(extra=''){
  const el=$('pushState'); if(!el) return;
  const supported=pushSupported();
  const perm=supported?Notification.permission:'unsupported';
  const subscribed=localStorage.getItem('adra_store_push')==='1';
  el.textContent=extra||(!supported
    ?'هذا المتصفح لا يدعم إشعارات Web Push؛ البديل: تتبع الحالة هنا يتحدث تلقائياً، وواتساب المتجر. على آيفون ثبّت المتجر على الشاشة الرئيسية أولاً ثم افتحه من الأيقونة وفعّل الإشعارات.'
    :perm==='denied'
      ?'إشعارات الجوال مرفوضة/محظورة لهذا الموقع. لفتحها: اضغط أيقونة القفل أو إعدادات الموقع بجانب العنوان ← الإشعارات ← سماح، ثم حدّث الصفحة واضغط زر التفعيل. على آيفون: الإعدادات ← الإشعارات ← متجر درة العنب ← سماح (بعد تثبيته على الشاشة الرئيسية). حتى ذلك يعمل تتبع الحالة والواتساب.'
      :perm==='granted'&&subscribed
        ?'✅ إشعارات الجوال مفعّلة على هذا الجهاز لحالة طلبك فقط؛ لا إشعارات تسويقية دون موافقة منفصلة.'
        :perm==='granted'
          ?'إذن الإشعارات مقبول من المتصفح؛ أكمل الاشتراك برقم طلبك ورمز تتبعه لتصلك حالته.'
          :'اضغط «🔔 تفعيل إشعارات الجوال» فتظهر نافذة إذن المتصفح للقبول؛ لا تظهر إلا من ضغطتك. الإشعارات لحالة طلبك فقط.');
  if($('pushDisableBtn')) $('pushDisableBtn').hidden=!(supported&&subscribed);
  if($('pushTestBtn')) $('pushTestBtn').hidden=!(supported&&subscribed);
  for(const id of ['pushEnableBtn','pushEnableTrackBtn'])
    if($(id)) $(id).textContent=subscribed&&perm==='granted'?'🔔 الإشعارات مفعّلة':'🔔 تفعيل إشعارات الجوال';
}
function urlB64ToUint8Store(base64){
  const pad='='.repeat((4-base64.length%4)%4);
  const raw=atob((base64+pad).replace(/-/g,'+').replace(/_/g,'/'));
  return Uint8Array.from(raw,c=>c.charCodeAt(0));
}
async function enableStorePush(){
  /* Notification.requestPermission is called first, synchronously from the
     user's tap, so the browser permission window can appear. */
  if(!pushSupported()){ renderStorePushState(); toast('المتصفح لا يدعم إشعارات الجوال؛ يعمل تتبع الحالة والواتساب'); return; }
  const permissionPromise=Notification.requestPermission();
  try{
    const perm=await permissionPromise;
    if(perm!=='granted'){ renderStorePushState(); toast('لم يُسمح بالإشعارات — خطوات فتح الإذن ظاهرة أسفل زر التفعيل'); return; }
    const proof=pushProof();
    if(!proof.order_code||!proof.tracking_token){
      renderStorePushState('✅ قبلت إذن الإشعارات. لإتمام الاشتراك اكتب رقم طلبك ورمز تتبعه في قسم التتبع ثم اضغط زر التفعيل مرة أخرى؛ هكذا تصلك حالة طلبك أنت فقط.');
      $('trackSection').scrollIntoView({behavior:'smooth'}); $('trCode').focus(); return;
    }
    const reg=await navigator.serviceWorker.ready;
    const cfg=await api('/api/store/push/config'+(STORE_SLUG?'?restaurant='+encodeURIComponent(STORE_SLUG):''));
    let sub=await reg.pushManager.getSubscription();
    if(!sub) sub=await reg.pushManager.subscribe({userVisibleOnly:true,
      applicationServerKey:urlB64ToUint8Store(cfg.public_key)});
    await post('/api/store/push/subscribe',{restaurant_slug:STORE_SLUG||undefined,
      ...proof,subscription:sub.toJSON(),consent_marketing:false});
    localStorage.setItem('adra_store_push','1');
    renderStorePushState();
    const test=await post('/api/store/push/test',{restaurant_slug:STORE_SLUG||undefined,...proof})
      .catch(e=>({sent:0,error:e.message}));
    toast(test.sent?'✅ فُعّلت إشعارات الجوال وأُرسل إشعار تجريبي':'✅ فُعّلت إشعارات الجوال لحالة طلبك');
    if(navigator.vibrate) navigator.vibrate(120);
  }catch(e){ renderStorePushState('تعذر تفعيل الإشعارات: '+e.message); toast(e.message); }
}
async function disableStorePush(){
  try{
    const reg=await navigator.serviceWorker.ready;
    const sub=await reg.pushManager.getSubscription();
    if(sub){
      await post('/api/store/push/unsubscribe',{restaurant_slug:STORE_SLUG||undefined,
        ...pushProof(),endpoint:sub.endpoint}).catch(()=>null);
      await sub.unsubscribe();
    }
    localStorage.removeItem('adra_store_push');
    renderStorePushState('أُوقفت إشعارات الجوال على هذا الجهاز. يمكنك إعادة تفعيلها بزر التفعيل وموافقة المتصفح.');
    toast('أُوقفت إشعارات الجوال');
  }catch(e){ toast(e.message); }
}
for(const id of ['pushEnableBtn','pushEnableTrackBtn'])
  if($(id)) $(id).onclick=enableStorePush;
if($('pushDisableBtn')) $('pushDisableBtn').onclick=disableStorePush;
if($('pushTestBtn')) $('pushTestBtn').onclick=async()=>{ try{
  const r=await post('/api/store/push/test',{restaurant_slug:STORE_SLUG||undefined,...pushProof()});
  toast(r.sent?'أُرسل إشعار تجريبي':'تعذر إرسال الإشعار التجريبي');
}catch(e){ toast(e.message); } };
renderStorePushState();


/* ---------- بوكسات مناسبات: أرخص تركيبة بوكسات من الأسعار المؤكدة فقط.
   البوكسات هي الأساس والحبات المفردة تكملة للباقي (أقل من ٥٠)، لأن
   الحبة المفردة أرخص من حبة البوكس فالأرخص حرفياً يلغي البوكسات كلها؛
   الهدف الصغير تحت ٥٠ حبة يُغطى بالحبات المفردة وحدها. ---------- */
let occasionPerGuest=4, occasionCombo=null;
function occasionParts(){
  const priced=catalog.products.filter(p=>p.price_known&&p.price>0);
  const piecesOf=p=>{ const m=normDigits([p.name,p.notes||''].join(' '))
      .match(/(\d+)\s*حبه|(\d+)\s*حبة/); return m?Number(m[1]||m[2]):null; };
  const box=(n,nameRe)=>priced.find(p=>nameRe.test(p.name)
      ||(piecesOf(p)===n&&/بوكس/.test((p.category||'')+' '+p.name)))||null;
  const singles=priced.filter(p=>p.unit==='حبة'&&!/بوكس/.test(p.category||''))
    .sort((a,b)=>a.price-b.price
      ||(/كلاسيك/.test(a.name)?0:1)-(/كلاسيك/.test(b.name)?0:1));
  return { box50:box(50,/عائلة/), box100:box(100,/جمعات/), single:singles[0]||null };
}
function cheapestOccasionCombo(target){
  const {box50,box100,single}=occasionParts();
  if(!box50&&!box100&&!single) return null;
  let best=null;
  const max100=box100?Math.ceil(target/100):0;
  const max50=box50?Math.ceil(target/50):0;
  for(let n100=0;n100<=max100;n100++) for(let n50=0;n50<=max50;n50++){
    const boxPieces=n100*100+n50*50;
    let nSingle=Math.max(0,target-boxPieces);
    /* بوكسات أساساً: لا كلها حبات لهدف ٥٠+، ولا تكملة حبات ٥٠+ مع بوكس */
    if(!boxPieces&&(box50||box100)&&target>=50) continue;
    if(boxPieces&&nSingle>=50) continue;
    if(nSingle>0&&!single) continue;
    if(nSingle>0) nSingle=Math.max(nSingle,single.min_qty||1);
    if(!n100&&!n50&&!nSingle) continue;
    const pieces=boxPieces+nSingle;
    if(pieces<target) continue;
    const cost=n100*(box100?.price||0)+n50*(box50?.price||0)+nSingle*(single?.price||0);
    const items=n100+n50+nSingle;
    if(!best||cost<best.cost||(cost===best.cost
        &&(pieces<best.pieces||(pieces===best.pieces&&items<best.items))))
      best={cost,pieces,items,lines:[
        ...(n100?[{p:box100,qty:n100}]:[]),
        ...(n50?[{p:box50,qty:n50}]:[]),
        ...(nSingle?[{p:single,qty:nSingle}]:[])]};
  }
  return best;
}
function occasionDeliveryNote(total){
  const d=catalog.delivery||{};
  if(d.near_free){
    const freeOver=d.free_over??50, fee=d.default_fee??10, near=d.near_minutes??5;
    return total>=freeOver
      ?`🚚 التوصيل مجاني: أصناف الاقتراح ${fmt(total)} ر.س (${freeOver} ر.س فأكثر داخل مدينة الفرع)، والقريب ضمن ${near} دقائق مجاني أيضاً. الاستلام من الفرع بلا رسوم.`
      :`🚚 التوصيل: مجاني للقريب ضمن ${near} دقائق من الفرع أو لطلب ${freeOver} ر.س فأكثر داخل مدينة الفرع، وإلا ${fmt(fee)} ر.س. الاستلام من الفرع بلا رسوم.`;
  }
  if(d.free_over) return total>=d.free_over
    ?`🚚 التوصيل مجاني لطلب ${fmt(d.free_over)} ر.س فأكثر حسب قاعدة المتجر.`
    :`🚚 رسوم التوصيل حسب منطقة الفرع، ومجاني لطلب ${fmt(d.free_over)} ر.س فأكثر.`;
  return '🚚 رسوم التوصيل تظهر في ملخص الطلب قبل التأكيد؛ الاستلام من الفرع بلا رسوم.';
}
function renderOccasions(){
  const sec=$('occasionsSection'); if(!sec) return;
  const guests=Math.min(500,Math.max(1,Math.floor(Number(normDigits($('occGuests').value))||0)));
  const target=guests*occasionPerGuest;
  occasionCombo=target>0?cheapestOccasionCombo(target):null;
  sec.hidden=!occasionCombo;
  if(!occasionCombo) return;
  const c=occasionCombo;
  $('occResult').innerHTML=`
    <p class="occasion-target">هدفك: <b>${guests} ضيف × ${occasionPerGuest} حبات = ${target} حبة</b>
      — الاقتراح يغطي <b>${c.pieces} حبة</b>${c.pieces>target?` (زيادة ${c.pieces-target})`:''}.</p>
    <ul class="occasion-lines">${c.lines.map(({p,qty})=>
      `<li><span>${esc(p.name)} × ${qty}</span><b>${fmt(p.price*qty)} ر.س</b></li>`).join('')}</ul>
    <div class="sum-line sum-total"><span>سعر الأصناف</span><span>${fmt(c.cost)} ر.س</span></div>
    <p class="hint">${esc(occasionDeliveryNote(c.cost))}</p>
    <p class="hint">اقتراح قابل للتعديل بالكامل في السلة قبل التأكيد — لا يُرسل أي طلب إلا بضغطك «إرسال الطلب».</p>`;
}
document.querySelectorAll('[data-per]').forEach(btn=>btn.onclick=()=>{
  occasionPerGuest=Number(btn.dataset.per);
  document.querySelectorAll('[data-per]').forEach(b=>{
    b.classList.toggle('on',b===btn);
    b.setAttribute('aria-pressed',String(b===btn)); });
  renderOccasions(); });
if($('occGuests')) $('occGuests').oninput=renderOccasions;
if($('occAddBtn')) $('occAddBtn').onclick=()=>{
  if(!occasionCombo) return;
  const before=cartItemsCount();
  for(const {p,qty} of occasionCombo.lines)
    cart.set(p.id,(cart.get(p.id)||0)+qty);
  couponState=null; renderCart(); refreshAllCards(); funnelCartIfAdded(before);
  const opt=$('optionalBox'); if(opt) opt.open=true;
  goNavSection('cart');
  toast('أُضيف اقتراح المناسبات للسلة — اختر فتحة الاستلام/التوصيل');
  setTimeout(()=>{ const slot=$('stSlot');
    slot.scrollIntoView({behavior:'smooth',block:'center'});
    slot.focus({preventScroll:true}); },450);
};

/* ---- حوافز تشجيع الطلب: بلا خصم مخترع، بطاقة خفيفة قابلة للإغلاق ---- */
function incentiveEvent(key,kind,extra={}){
  try{ fetch('/api/store/incentive-events',{method:'POST',keepalive:true,
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify({restaurant_slug:STORE_SLUG||undefined,incentive_key:key,kind,...extra})}).catch(()=>{}); }catch(e){}
}
window.incentiveEvent=incentiveEvent;
/* مدة كوبون أول طلب وحده إن وصلا من الخادم (يظهر فقط إن وُجد الكوبون) */
function couponMetaText(c){
  if(!c) return '';
  const parts=[];
  if(c.expires_at){ const d=new Date(c.expires_at);
    if(!Number.isNaN(d.getTime())) parts.push('صالح حتى '
      +d.toLocaleDateString('ar-SA-u-ca-gregory',{day:'numeric',month:'long',year:'numeric'})); }
  if(c.per_phone_limit) parts.push(Number(c.per_phone_limit)===1
    ?'مرة واحدة لكل جوال':`حتى ${c.per_phone_limit} مرات لكل جوال`);
  if(c.max_uses) parts.push(`حد الاستخدام الكلي ${c.max_uses}`);
  return parts.length?' ('+parts.join(' · ')+')':'';
}
function incentiveChips(){
  const inc=catalog.incentives; if(!inc||!inc.enabled) return [];
  const chips=[];
  if(inc.free_delivery) chips.push({key:'free_delivery',
    label:`🚚 توصيل مجاني لطلب ${fmt(inc.free_over_sar)} ر.س فأكثر`,
    act:()=>{ $('checkoutSection').scrollIntoView({behavior:'smooth'}); }});
  if(inc.boxes) chips.push({key:'boxes',label:'🎁 بوكسات العائلة والجمعات',
    act:()=>goNavSection('boxes')});
  if(inc.quick_reorder) chips.push({key:'quick_reorder',label:'🔁 إعادة طلبك السابق بسرعة',
    act:()=>goNavSection('account')});
  if(inc.loyalty) chips.push({key:'loyalty',label:'⭐ نقاط ولاء على طلباتك',
    act:()=>goNavSection('account')});
  if(inc.first_order_coupon) chips.push({key:'first_order_coupon',
    label:'🎟 '+inc.first_order_coupon.label+couponMetaText(inc.first_order_coupon),
    act:()=>{ $('stCoupon').value=inc.first_order_coupon.code;
      $('checkoutSection').scrollIntoView({behavior:'smooth'});
      toast('وُضع كوبون أول طلب في خانة الكوبون — تحقق منه قبل التأكيد'); }});
  if(inc.tracking_push) chips.push({key:'tracking_push',label:'🔔 تتبع حي وإشعارات حالة طلبك',
    act:()=>{ enableStorePush(); }});
  chips.push({key:'quick_reorder',label:'⚡ اطلب بثلاث نقرات: اختر، أضف، أكّد',
    act:()=>$('catalogSection').scrollIntoView({behavior:'smooth'})});
  return chips;
}
function renderIncentives(){
  const strip=$('incentiveStrip'); if(!strip) return;
  const chips=incentiveChips();
  strip.hidden=!chips.length;
  strip.innerHTML=chips.map((c,i)=>
    `<button type="button" class="incentive-chip" data-incentive-chip="${i}">${esc(c.label)}</button>`).join('');
  strip.querySelectorAll('[data-incentive-chip]').forEach(btn=>{
    btn.onclick=()=>{ const c=chips[Number(btn.dataset.incentiveChip)];
      incentiveEvent(c.key,'click'); c.act(); };
  });
  if(chips.length) incentiveEvent('encouragement_card','view');
  maybeShowIncentiveCard();
}
function maybeShowIncentiveCard(){
  const inc=catalog.incentives; const card=$('incentiveCard');
  if(!card||!inc||!inc.enabled||!inc.card?.enabled) return;
  const dismissedAt=Number(localStorage.getItem('adra_incentive_dismissed_at')||0);
  const cooldownMs=(inc.card.cooldown_days||7)*864e5;
  if(dismissedAt&&Date.now()-dismissedAt<cooldownMs) return;
  if(sessionStorage.getItem('adra_incentive_shown')) return;
  setTimeout(()=>{
    if(!card.hidden) return;
    const suggestion=typeof freeDeliverySuggestion==='function'?freeDeliverySuggestion():null;
    let title,body,cta,key,act;
    if(inc.first_order_coupon){
      key='first_order_coupon'; title='🎟 أول طلب من المتجر؟';
      body=inc.first_order_coupon.label+couponMetaText(inc.first_order_coupon)+' — يظهر الخصم في ملخص طلبك قبل التأكيد.';
      cta='استخدم الكوبون';
      act=()=>{ $('stCoupon').value=inc.first_order_coupon.code;
        $('checkoutSection').scrollIntoView({behavior:'smooth'}); };
    }else if(suggestion){
      key='free_delivery'; title='🚚 توصيلك يقترب من المجاني';
      body=`أضف ${suggestion.p.name} ×${suggestion.qty} بـ${fmt(suggestion.added)} ر.س ويصير توصيلك مجانياً بدل دفع رسوم التوصيل.`;
      cta='أضف واجعل التوصيل مجانياً'; act=()=>window.applySuggestion();
    }else if(inc.boxes){
      key='boxes'; title='🎁 جمعة قريبة؟';
      body='بوكسات العائلة والجمعات جاهزة بالأسعار المعتمدة، والتوصيل مجاني لطلب '+fmt(inc.free_over_sar)+' ر.س فأكثر.';
      cta='شاهد البوكسات'; act=()=>goNavSection('boxes');
    }else return;
    $('incentiveCardBody').innerHTML=
      `<b>${esc(title)}</b><p>${esc(body)}</p><button type="button" class="incentive-cta" id="incentiveCta">${esc(cta)}</button>`;
    card.hidden=false;
    sessionStorage.setItem('adra_incentive_shown','1');
    incentiveEvent(key,'view');
    $('incentiveCta').onclick=()=>{ incentiveEvent(key,'click'); card.hidden=true; act(); };
    $('incentiveClose').onclick=()=>{
      card.hidden=true;
      localStorage.setItem('adra_incentive_dismissed_at',String(Date.now()));
      incentiveEvent('encouragement_card','dismiss');
    };
  },1200);
}
(function waitCatalogIncentives(){
  if(catalog.products&&catalog.products.length){ renderIncentives(); return; }
  setTimeout(waitCatalogIncentives,400);
})();
