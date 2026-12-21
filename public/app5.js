'use strict';
/* ADRA app-icon home: navigation, badges, cashier, couriers, warehouse,
 * factory orders, expanded settings, search, theme. */
const $5 = id => document.getElementById(id);
const money = n => (Math.round(Number(n||0)*100)/100).toLocaleString('ar-SA');

/* زر رجوع داخلي + زر رجوع الجوال: كل قسم خطوة في سجل المتصفح،
   فالرجوع يعود للقسم السابق ولا يغلق النظام إلا من الرئيسية.
   المسودات والسلال في DOM/التخزين المحلي فلا تضيع بالتنقل. */
let navDepth=0,navPop=false,currentTab='home';
function updateBackBtn(){ const b=$5('backBtn'); if(b) b.hidden=currentTab==='home'&&navDepth===0; }
function pushTabHistory(name){
  if(navPop||name===currentTab) { currentTab=name; updateBackBtn(); return; }
  currentTab=name; navDepth++;
  try{ history.pushState({adraTab:name,depth:navDepth},'','#'+name); }catch(e){}
  updateBackBtn();
}
try{ history.replaceState({adraTab:'home',depth:0},'',location.pathname+location.search); }catch(e){}
window.addEventListener('popstate',e=>{
  const name=e.state?.adraTab||'home';
  navDepth=Math.max(0,Number(e.state?.depth||0));
  navPop=true; showTab(name); navPop=false;
  currentTab=name; updateBackBtn();
});
if($5('backBtn')) $5('backBtn').onclick=()=>{
  if(navDepth>0) history.back();
  else showTab('home');
};
function showTab(name){
  if(name==='store'){ window.open('/store','_blank','noopener'); return; }
  if(name==='courier-app'){ window.open('/courier','_blank','noopener'); return; }
  const btn=document.querySelector(`#tabs button[data-tab="${name}"]`);
  if(btn){ btn.click(); return; }
  document.querySelectorAll('.tab').forEach(t=>t.hidden=t.id!=='tab-'+name);
}
window.showTab=showTab;
document.querySelectorAll('[data-app]').forEach(b=>b.onclick=()=>showTab(b.dataset.app));
document.querySelectorAll('[data-nav]').forEach(b=>b.onclick=()=>showTab(b.dataset.nav));
document.querySelectorAll('[data-goto]').forEach(b=>b.onclick=()=>showTab(b.dataset.goto));
document.querySelectorAll('#tabs button').forEach(b=>b.addEventListener('click',()=>{
  pushTabHistory(b.dataset.tab);
  document.querySelectorAll('#bottomNav button').forEach(x=>
    x.classList.toggle('active',x.dataset.nav===b.dataset.tab));
  if(b.dataset.tab==='home') loadHome();
  if(b.dataset.tab==='pos'){ fillPosBranches(); renderPosProducts(); loadPosSales(); }
  if(b.dataset.tab==='couriers'){ loadCourierBoard(); loadCourierMgmt(); }
  if(b.dataset.tab==='warehouse') loadWarehouse();
  if(b.dataset.tab==='factory'){ fillFactory(); loadFactory(); }
  if(b.dataset.tab==='settings') loadSettingsExtra();
}));
/* search filters app tiles; Enter opens first match */
if($5('appSearch')){
  $5('appSearch').addEventListener('input',e=>{
    const q=e.target.value.trim();
    document.querySelectorAll('.app-tile').forEach(t=>{
      t.style.display=!q||t.dataset.search.includes(q)?'':'none'; });
    if(q) showTabKeepHome();
  });
  $5('appSearch').addEventListener('keydown',e=>{
    if(e.key!=='Enter') return;
    const first=[...document.querySelectorAll('.app-tile')].find(t=>t.style.display!=='none');
    if(first) showTab(first.dataset.app);
  });
}
function showTabKeepHome(){
  document.querySelectorAll('.tab').forEach(t=>t.hidden=t.id!=='tab-home');
  document.querySelectorAll('#tabs button').forEach(x=>x.classList.toggle('active',x.dataset.tab==='home'));
}
/* theme: saved choice wins, else settings default, else dark */
function applyTheme(t){
  document.documentElement.dataset.theme=t==='light'?'light':'dark';
  localStorage.setItem('adra_theme',document.documentElement.dataset.theme);
}
applyTheme(localStorage.getItem('adra_theme')||'dark');
if($5('themeBtn')) $5('themeBtn').onclick=()=>
  applyTheme(document.documentElement.dataset.theme==='light'?'dark':'light');

/* ---------- home badges ---------- */
async function loadHome(){
  try{
    const d=await api('/api/home');
    for(const [k,v] of Object.entries(d.badges)){
      for(const id of ['badge-'+k,'navbadge-'+k]){
        const el=$5(id); if(!el) continue;
        el.hidden=!v; el.textContent=v>99?'99+':v;
      }
    }
    $5('homeOut').textContent=`${d.date} · تنبيهات مفتوحة ${d.badges.alerts} · طلبات قائمة ${d.badges.orders}`
      +` · تحويلات معلقة ${d.badges.transfers} · طلبات معمل قائمة ${d.badges.factory}`;
  }catch(e){ if($5('homeOut')) $5('homeOut').textContent=e.message; }
}

/* ---------- cashier ---------- */
let posCart=new Map(persist.get('adra_pos_cart',[]).filter(([id,q])=>Number(id)&&Number(q)>0));
const savePosCart=()=>persist.set('adra_pos_cart',[...posCart.entries()]);
function fillPosBranches(){
  if(!me) return;
  const opts=me.branches.map(b=>`<option value="${b.id}">${esc(b.name_ar)}</option>`).join('');
  if($5('posBranch')&&!$5('posBranch').options.length) $5('posBranch').innerHTML=opts;
  if($5('facBranch')&&!$5('facBranch').options.length) $5('facBranch').innerHTML=opts;
}
function renderPosProducts(){
  const q=($5('posSearch')?.value||'').trim();
  const list=products.filter(p=>p.active&&(!q||p.name.includes(q)||(p.category||'').includes(q)));
  $5('posProducts').innerHTML=list.map(p=>`<div class="pos-item">
    <button type="button" class="pos-add" onclick="posAdd(${p.id})"><b>${esc(p.name)}</b>
    <small>${esc(p.category)} · ${esc(p.unit)}${p.min_qty?' · حد أدنى '+p.min_qty:''}</small>
    <span class="price">${p.reference_price===null?'السعر غير مؤكد':money(p.reference_price)+' ر.س'}</span>
    <small>${posCart.get(p.id)?'في السلة: '+posCart.get(p.id):'اضغط للإضافة'}</small></button>
    <span class="quick-qty">${[5,10,20].map(n=>`<button type="button" onclick="posAdd(${p.id},${n})">+${n}</button>`).join('')}
    <input type="number" min="0" step="any" inputmode="decimal" placeholder="كمية" aria-label="كمية ${esc(p.name)}"
      onchange="posSetQty(${p.id},this.value)"></span></div>`).join('')
    ||'<p>لا أصناف مطابقة.</p>';
  renderPosCart();
}
window.posAdd=(id,qty=1)=>{
  const p=products.find(x=>x.id===id);
  if(p.reference_price===null) return alert(`${p.name}: لا سعر مؤكد؛ أكّده من إدارة المنتجات أولاً`);
  const min=p.min_qty??(/حد أدنى 5/.test(p.notes||'')?5:1);
  posCart.set(id,Math.max(min,(posCart.get(id)||0)+qty));
  savePosCart(); renderPosProducts();
};
window.posSetQty=(id,value)=>{
  const p=products.find(x=>x.id===id);
  if(p.reference_price===null) return alert(`${p.name}: لا سعر مؤكد؛ أكّده من إدارة المنتجات أولاً`);
  const min=p.min_qty??(/حد أدنى 5/.test(p.notes||'')?5:1);
  const qty=Number(value||0);
  if(qty<=0) posCart.delete(id); else posCart.set(id,Math.max(min,qty));
  savePosCart(); renderPosProducts();
};
window.posQty=(id,delta)=>{
  const p=products.find(x=>x.id===id);
  const min=p.min_qty??(/حد أدنى 5/.test(p.notes||'')?5:1);
  const next=(posCart.get(id)||0)+delta;
  if(next<min) posCart.delete(id); else posCart.set(id,next);
  savePosCart(); renderPosProducts();
};
function posTotal(){
  let total=0;
  for(const [id,qty] of posCart){ const p=products.find(x=>x.id===id); total+=(p.reference_price||0)*qty; }
  return Math.round(total*100)/100;
}
function renderPosCart(){
  const rows=[...posCart.entries()].map(([id,qty])=>{
    const p=products.find(x=>x.id===id);
    return `<div class="line"><div><b>${esc(p.name)}</b><small>${money(p.reference_price)} ر.س × ${qty} ${esc(p.unit)} = ${money(p.reference_price*qty)} ر.س</small></div>
      <span class="qty-ctl"><button type="button" onclick="posQty(${id},1)">+</button><b>${qty}</b>
      <button type="button" onclick="posQty(${id},-1)">−</button></span></div>`;
  }).join('');
  $5('posCart').innerHTML=rows||'<p class="hint">السلة فارغة. اضغط صنفاً لإضافته.</p>';
  $5('posTotal').textContent='الإجمالي: '+money(posTotal())+' ر.س';
  const sticky=$5('posSticky');
  if(sticky){ sticky.hidden=!posCart.size;
    $5('posStickyTotal').textContent='الإجمالي: '+money(posTotal())+' ر.س · '+posCart.size+' صنف'; }
  updatePosChange();
}
function updatePosChange(){
  const tendered=Number($5('posTendered')?.value||0), total=posTotal();
  $5('posChange').textContent=$5('posPay')?.value==='cash'&&tendered>0
    ? (tendered>=total?`الباقي للعميل: ${money(tendered-total)} ر.س`:`المستلم أقل من الإجمالي بـ${money(total-tendered)} ر.س`) : '';
}
if($5('posSearch')) $5('posSearch').addEventListener('input',renderPosProducts);
if($5('posStickySell')) $5('posStickySell').onclick=()=>$5('posSell').click();
if($5('posTendered')) $5('posTendered').addEventListener('input',updatePosChange);
if($5('posPay')) $5('posPay').addEventListener('change',updatePosChange);
if($5('posSell')) $5('posSell').onclick=async()=>{ try{
  if(!posCart.size) return alert('السلة فارغة');
  const sale=await api('/api/pos/sales',{method:'POST',body:JSON.stringify({
    branch_id:Number($5('posBranch').value),
    items:[...posCart.entries()].map(([product_id,qty])=>({product_id,qty})),
    payment_method:$5('posPay').value,
    tendered_sar:$5('posTendered').value?Number($5('posTendered').value):null,
    customer_name:$5('posCustomer').value||null})});
  posCart.clear(); persist.clear('adra_pos_cart'); $5('posTendered').value=''; $5('posCustomer').value='';
  renderPosProducts();
  $5('posReceipt').innerHTML=`<div class="kpi"><b>تم البيع ${esc(sale.code)} — ${money(sale.total_sar)} ر.س</b>
    ${esc(sale.branch)} · ${esc(sale.payment_method_ar)}${sale.change_sar!==null&&sale.change_sar!==undefined?' · الباقي '+money(sale.change_sar)+' ر.س':''}<br>
    <span class="row wrap"><a href="data:text/html;charset=utf-8,${encodeURIComponent(sale.receipt.html)}" target="_blank" rel="noopener"><button type="button">طباعة الإيصال / PDF</button></a>
    ${sale.receipt.whatsapp_link?`<a href="${sale.receipt.whatsapp_link}" target="_blank" rel="noopener"><button type="button">مشاركة واتساب</button></a>`:''}
    <button type="button" id="posCopyReceipt">نسخ نص الإيصال</button></span></div>`;
  $5('posCopyReceipt').onclick=()=>navigator.clipboard?.writeText(sale.receipt.text).then(()=>toast('نُسخ الإيصال'));
  loadPosSales(); loadHome(); loadDay().catch(()=>{});
}catch(e){ alert(e.message); } };
async function loadPosSales(){ try{
  const d=await api('/api/pos/sales?date='+todayStr());
  $5('posList').innerHTML=`<p class="hint">اليوم: ${d.totals.count} عملية · ${money(d.totals.total_sar)} ر.س`
    +` (نقدي ${money(d.totals.by_payment.cash||0)} · شبكة ${money(d.totals.by_payment.card||0)} · عند الاستلام ${money(d.totals.by_payment.on_pickup||0)})</p>`
    +(d.rows.map(s=>`<div class="line"><div><b>${esc(s.code)}</b> <span class="badge">${esc(s.payment_method_ar)}</span>
      <small>${esc(s.branch)} · ${s.items.map(i=>esc(i.product_name)+' ×'+i.qty).join('، ')}</small></div>
      <b>${money(s.total_sar)} ر.س</b></div>`).join('')||'<p>لا مبيعات كاشير اليوم بعد.</p>');
}catch(e){ $5('posList').textContent=e.message; } }
if($5('posLoad')) $5('posLoad').onclick=loadPosSales;

/* ---------- couriers section ---------- */
async function loadCourierBoard(){ try{
  const d=await api('/api/courier/board');
  $5('courierBoardList').innerHTML=d.orders.length?d.orders.map(o=>`<div class="line"><div>
    <b>${esc(o.code)}</b> <span class="badge">${esc(o.status)}</span>
    <small>${esc(o.branch)}${o.scheduled_slot?' · فتحة '+esc(o.scheduled_slot.replace('T',' ')):''} · ${esc(o.customer_name)} ${esc(o.customer_phone)}</small>
    <small>${o.items.map(i=>esc(i.product_name)+' ×'+i.qty).join('، ')} · ${money(o.total_sar)} ر.س عند التسليم${o.customer_address?' · '+esc(o.customer_address):''}</small>
    <small><a href="${o.customer_whatsapp}" target="_blank" rel="noopener">واتساب العميل</a>
    ${o.maps_link?` · <a href="${o.maps_link}" target="_blank" rel="noopener">ملاحة العنوان</a>`:''}</small></div>
    <span>${o.status==='ready'?`<button onclick="boardTransition(${o.id},'out_for_delivery')">استلمت الطلب</button>`:''}
    ${o.status==='out_for_delivery'?`<button onclick="boardDeliver(${o.id})">تأكيد تسليم برمز</button>`:''}</span></div>`).join('')
    :'<p>لا طلبات توصيل مسندة الآن.</p>';
}catch(e){ $5('courierBoardList').textContent=e.message; } }
async function loadCourierMgmt(){ try{
  const {rows}=await api('/api/couriers');
  $5('courierMgmtList').innerHTML=rows.length?rows.map(c=>`<div class="line"><div><b>${esc(c.name)}</b>
    <small>${esc(c.email)}${c.phone?' · '+esc(c.phone):''} · توصيلات نشطة ${c.active_deliveries} · سلّم ${c.delivered_total}</small></div></div>`).join('')
    :'<p>لا مندوبين بعد. أنشئ أول حساب مندوب.</p>';
}catch(e){ $5('courierMgmtList').textContent=e.message; } }
if($5('courierBoardLoad')) $5('courierBoardLoad').onclick=()=>{ loadCourierBoard(); loadCourierMgmt(); };
if($5('nc2Create')) $5('nc2Create').onclick=async()=>{ try{
  await api('/api/couriers',{method:'POST',body:JSON.stringify({name:$5('nc2Name').value,email:$5('nc2Email').value,
    phone:$5('nc2Phone').value||null,password:$5('nc2Pass').value,branch_ids:[...document.querySelectorAll('.nc2-branch:checked')].map(x=>Number(x.value))})});
  $5('nc2Pass').value=''; loadCourierMgmt(); toast('أُنشئ حساب المندوب');
}catch(e){ alert(e.message); } };

/* ---------- warehouse ---------- */
async function loadWarehouse(){ try{
  if($5('whDate')&&!$5('whDate').value) $5('whDate').value=todayStr();
  const d=await api('/api/warehouse?date='+$5('whDate').value);
  $5('whOut').innerHTML=d.branches.map(b=>`<h4>${esc(b.branch)} — ${esc(b.status_ar)}</h4>
    <div class="scroll"><table><tr><th>المنتج</th><th>مرحّل</th><th>مستلم</th><th>وارد</th><th>المتاح</th>
    <th>مباع مسجل</th><th>هدر</th><th>صادر</th><th>متاح الآن</th><th>متبقٍ فعلي</th></tr>
    ${b.lines.map(l=>`<tr><td>${esc(l.product)}<br><small>${esc(l.unit)}</small></td><td>${l.carryover}</td>
      <td>${l.received}</td><td>${l.transfer_in}</td><td><b>${l.available}</b></td>
      <td>${l.sold_recorded} (طلبات ${l.orders_qty} + كاشير ${l.pos_qty})</td><td>${l.waste}</td>
      <td>${l.transfer_out}</td><td><b>${l.available_now}</b></td><td>${l.remaining??'—'}</td></tr>`).join('')}
    </table></div>`).join('')+`<p class="hint">${esc(d.source)}</p>`;
}catch(e){ $5('whOut').textContent=e.message; } }
if($5('whLoad')) $5('whLoad').onclick=loadWarehouse;

/* ---------- factory orders ---------- */
function fillFactory(){
  fillPosBranches();
  if($5('facDate')&&!$5('facDate').value) $5('facDate').value=todayStr();
  const savedFac=persist.get('adra_factory_qty',{});
  $5('facItems').innerHTML=products.filter(p=>p.active).map(p=>`<div class="line">
    <div><b>${esc(p.name)}</b><small>${esc(p.category)} · ${esc(p.unit)}</small></div>
    <input type="number" min="0" step="any" inputmode="decimal" data-fac="${p.id}" value="${savedFac[p.id]||0}" aria-label="كمية ${esc(p.name)}"></div>`).join('');
  document.querySelectorAll('[data-fac]').forEach(i=>i.addEventListener('input',()=>{
    const all={}; document.querySelectorAll('[data-fac]').forEach(x=>{ if(Number(x.value)>0) all[x.dataset.fac]=Number(x.value); });
    persist.set('adra_factory_qty',all); }));
}
if($5('facCreate')) $5('facCreate').onclick=async()=>{ try{
  const items=[...document.querySelectorAll('[data-fac]')]
    .map(i=>({product_id:Number(i.dataset.fac),qty:Number(i.value||0)})).filter(i=>i.qty>0);
  if(!items.length) return alert('أدخل كمية صنف واحد على الأقل');
  const o=await api('/api/factory-orders',{method:'POST',body:JSON.stringify({
    branch_id:Number($5('facBranch').value),needed_date:$5('facDate').value||null,
    note:$5('facNote').value||null,items})});
  toast('أُنشئ طلب المعمل '+o.code); persist.clear('adra_factory_qty'); fillFactory(); loadFactory(); loadHome();
}catch(e){ alert(e.message); } };
const FAC_NEXT={requested:[['preparing','بدء التجهيز'],['dispatched','خرج من المعمل'],['cancelled','إلغاء']],
  preparing:[['dispatched','خرج من المعمل'],['cancelled','إلغاء']],
  dispatched:[['received','تأكيد الاستلام في الفرع'],['cancelled','إلغاء']],received:[],cancelled:[]};
async function loadFactory(){ try{
  const st=$5('facStatus').value;
  const {rows}=await api('/api/factory-orders'+(st?`?status=${st}`:''));
  $5('facList').innerHTML=rows.length?rows.map(o=>`<div class="line"><div>
    <b>${esc(o.code)}</b> <span class="badge">${esc(o.status_ar)}</span>
    <small>إلى ${esc(o.branch)} · حاجة ${esc(o.needed_date||'—')}${o.note?' · '+esc(o.note):''}</small>
    <small>${o.items.map(i=>`${esc(i.product_name)} ×${i.qty_requested}${i.qty_received!==null&&i.qty_received!==undefined?' (استُلم '+i.qty_received+')':''}`).join('، ')}</small></div>
    <span>${(FAC_NEXT[o.status]||[]).map(([s,label])=>
      `<button onclick="facTransition(${o.id},'${s}')">${label}</button>`).join(' ')}</span></div>`).join('')
    :'<p>لا طلبات معمل في هذه الحالة.</p>';
}catch(e){ $5('facList').textContent=e.message; } }
if($5('facLoad')) $5('facLoad').onclick=loadFactory;
window.facTransition=async(id,status)=>{ try{
  const body={status};
  if(status==='received'){
    const {rows}=await api('/api/factory-orders');
    const o=rows.find(x=>x.id===id);
    body.items=o.items.map(i=>{
      const v=prompt(`المستلم فعلياً من ${i.product_name} (${i.unit}) — المطلوب ${i.qty_requested}`,i.qty_requested);
      if(v===null) throw new Error('أُلغي تأكيد الاستلام');
      return {product_id:i.product_id,qty_received:Number(v)};
    });
  }
  const o=await api(`/api/factory-orders/${id}/transition`,{method:'POST',body:JSON.stringify(body)});
  toast(`طلب المعمل ${o.code}: ${o.status_ar}`+(status==='received'?' — أُضيف المستلم إلى حركة اليوم':''));
  loadFactory(); loadHome(); loadDay().catch(()=>{});
}catch(e){ alert(e.message); } };

/* ---------- expanded settings ---------- */
async function loadSettingsExtra(){ try{
  const s=await api('/api/settings');
  const set=(id,v)=>{ if($5(id)) $5(id).value=v??''; };
  set('setBizName',s.business_name); set('setBizPhone',s.business_phone);
  set('setBizCity',s.business_city); set('setFactoryName',s.factory_name);
  set('setBranchJson',s.branch_settings_json); set('setAlertsOn',s.alerts_enabled||'1');
  set('setPaper',s.receipt_paper_size||'80mm'); set('setReceiptFooter',s.receipt_footer);
  set('setTheme',s.theme_default||'dark');
  if(!localStorage.getItem('adra_theme')) applyTheme(s.theme_default||'dark');
}catch(e){} }
const origSetSave=$5('setSave')?.onclick;
if($5('setSave')) $5('setSave').onclick=async()=>{
  if(origSetSave) await origSetSave();
  try{
    await api('/api/settings',{method:'PUT',body:JSON.stringify({
      business_name:$5('setBizName').value,business_phone:$5('setBizPhone').value,
      business_city:$5('setBizCity').value,factory_name:$5('setFactoryName').value,
      branch_settings_json:$5('setBranchJson').value,alerts_enabled:$5('setAlertsOn').value,
      receipt_paper_size:$5('setPaper').value,receipt_footer:$5('setReceiptFooter').value,
      theme_default:$5('setTheme').value})});
    applyTheme($5('setTheme').value);
  }catch(e){ alert(e.message); }
};
/* badges on login */
const origStart=window.startApp;
if(typeof startApp==='function'){
  const iv=setInterval(()=>{ if(me){ clearInterval(iv); loadHome(); } },600);
  setTimeout(()=>clearInterval(iv),30000);
}
