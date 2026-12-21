'use strict';
/* كاشير التوصيل: قبول طلبات المتجر + إسناد مندوب من قائمة منسدلة.
   لا بيع استلام فوري هنا؛ الأرشيف السابق في app5 للاطلاع فقط. */
const $12=id=>document.getElementById(id);
const esc12=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let dcOrders=[],dcCouriers=[],dcProfiles=[],dcKnown=new Set(),dcTimer=null,dcFirst=true;

function dcBranchId(){ return Number($12('posBranch')?.value||0)||null; }
function dcCandidates(branchId){
  const account=dcCouriers.map(c=>({key:'u:'+c.id,label:c.name,type:'حساب تطبيق',
    branches:(c.branches||[]).map(b=>b.id),status:c.courier_status||'available',
    load:Number(c.active_orders||0),phone:c.phone||''}));
  const profile=dcProfiles.filter(p=>p.active).map(p=>({key:'p:'+p.id,label:p.name,type:'بلا حساب دخول',
    branches:p.branch_ids||[],status:p.status||'available',load:Number(p.active_orders||0),phone:p.phone||''}));
  return [...account,...profile]
    .filter(c=>!c.branches.length||c.branches.includes(branchId))
    .sort((a,b)=>(a.status==='unavailable')-(b.status==='unavailable')||a.load-b.load||a.label.localeCompare(b.label,'ar'));
}
function dcCourierOptions(branchId,selectedKey){
  const list=dcCandidates(branchId);
  const statusAr={available:'متاح',busy:'مشغول',unavailable:'غير متاح'};
  return '<option value="">اختر مندوباً من فرع الطلب…</option>'+list.map(c=>{
    const cross=c.branches.length&&!c.branches.includes(branchId);
    const unassignedBranch=!c.branches.length;
    return `<option value="${esc12(c.key)}" ${c.key===selectedKey?'selected':''} ${c.status==='unavailable'?'disabled':''}>${esc12(c.label)} — ${statusAr[c.status]||esc12(c.status)} — حمل ${c.load} طلب — ${esc12(c.type)}${unassignedBranch?' — فرعه غير محدد':''}${cross?' — فرع آخر (إدارة عليا)':''}</option>`;
  }).join('')+(list.length?'':'<option value="" disabled>لا مناديب متاحين لهذا الفرع</option>');
}
function dcSelectedKey(o){
  if(o.courier_id) return 'u:'+o.courier_id;
  if(o.courier_profile_id) return 'p:'+o.courier_profile_id;
  return '';
}
function dcOrderCard(o){
  const items=(o.items||[]).map(i=>`${esc12(i.product_name)} × ${i.qty}`).join('، ');
  const channel={store:'متجر',admin:'يدوي',whatsapp:'واتساب',phone:'هاتف'}[o.channel]||o.channel;
  const statusAr={new:'جديد — بانتظار القبول',confirmed:'مقبول',preparing:'قيد التجهيز',ready:'جاهز',
    out_for_delivery:'مع المندوب',delivered:'تم التسليم',cancelled:'مرفوض/ملغي'}[o.status]||o.status;
  const canAssign=['new','confirmed','preparing','ready'].includes(o.status);
  const wa=o.customer_phone?'https://wa.me/'+String(o.customer_phone).replace(/\D/g,'').replace(/^0/,'966'):'';
  return `<article class="card dc-order" data-dc-order="${o.id}">
   <div class="row wrap"><b>${esc12(o.code)}</b><span class="badge">${esc12(statusAr)}</span>
   <span>${esc12(o.branch_name||'')}</span><span>${esc12(channel)}</span>
   <span>${Number(o.total_sar).toLocaleString('ar-SA')} ر.س</span>
   <span>${esc12(o.slot_label||o.slot||'')}</span></div>
   <p>${esc12(o.customer_name)} — ${esc12(o.customer_phone)} — ${esc12(o.customer_neighborhood||'')} — ${esc12(o.customer_address||'')}</p>
   <p class="hint">${items}${o.note?' — ملاحظة: '+esc12(o.note):''}</p>
   <p class="hint">المندوب: <b>${esc12(o.courier_name||o.courier_profile_name||'غير مسند')}</b>
   ${o.delivery_fee_sar!=null?' — التوصيل: '+Number(o.delivery_fee_sar)+' ر.س':''}
   ${o.verify_proximity?' — ⚠ أكّد قرب العميل':''}</p>
   ${canAssign?`<label>المندوب (فرع الطلب وحالته وحمله)
     <select data-dc-courier="${o.id}">${dcCourierOptions(o.branch_id,dcSelectedKey(o))}</select></label>`:''}
   <div class="row wrap">
   ${o.status==='new'?`<button class="big" data-dc-accept-assign="${o.id}">قبول وإسناد للمندوب المختار</button>
     <button data-dc-act="confirmed" data-id="${o.id}">قبول فقط</button>
     <button data-dc-act="cancelled" data-id="${o.id}">رفض بسبب</button>`:''}
   ${o.status==='confirmed'?`<button class="big" data-dc-act="preparing" data-id="${o.id}">بدء التجهيز</button>`:''}
   ${o.status==='preparing'?`<button class="big" data-dc-act="ready" data-id="${o.id}">جاهز للتسليم للمندوب</button>`:''}
   ${canAssign?`<button data-dc-assign="${o.id}">${o.courier_id||o.courier_profile_id?'إعادة إسناد':'إسناد للمندوب'}</button>`:''}
   ${o.status==='ready'?`<button class="big" data-dc-out="${o.id}">خرج مع المندوب</button>`:''}
   ${wa?`<a class="button" target="_blank" rel="noopener" href="${wa}">واتساب العميل (يدوي)</a>`:''}
   </div></article>`;
}
function dcRenderManualCouriers(){
  const sel=$12('dcCourier'); if(!sel) return;
  const prev=sel.value;
  sel.innerHTML=dcCourierOptions(dcBranchId(),prev);
}
async function dcLoad(silent=false){
  if(!$12('dcOrders')) return;
  try{
    const [orders,couriers,profiles]=await Promise.all([
      api('/api/orders?fulfillment=delivery&limit=100'),
      api('/api/couriers').catch(()=>[]),
      api('/api/courier-profiles').catch(()=>[])]);
    dcCouriers=Array.isArray(couriers)?couriers:(couriers.rows||couriers.couriers||[]);
    dcProfiles=Array.isArray(profiles)?profiles:(profiles.profiles||[]);
    let rows=(orders.rows||orders.orders||orders).filter(o=>o.fulfillment==='delivery');
    const fresh=rows.filter(o=>o.status==='new'&&!dcKnown.has(o.id));
    if(!dcFirst&&fresh.length) dcAlertNew(fresh);
    rows.forEach(o=>dcKnown.add(o.id)); dcFirst=false;
    const branch=dcBranchId(),status=$12('dcStatus').value,q=$12('dcQ').value.trim();
    if(branch) rows=rows.filter(o=>o.branch_id===branch);
    if(status) rows=rows.filter(o=>o.status===status);
    else rows=rows.filter(o=>!['delivered','cancelled'].includes(o.status));
    if(q) rows=rows.filter(o=>(o.code+' '+o.customer_phone+' '+o.customer_name).includes(q));
    dcOrders=rows;
    /* التحديث الدوري لا يمسح اختيار مندوب لم يُسند بعد */
    const chosen={};
    document.querySelectorAll('[data-dc-courier]').forEach(s=>{ if(s.value) chosen[s.dataset.dcCourier]=s.value; });
    $12('dcOrders').innerHTML=rows.length?rows.map(dcOrderCard).join('')
      :'<p class="hint">لا طلبات توصيل مطابقة الآن. طلب المتجر الجديد يظهر هنا تلقائياً خلال ثوانٍ.</p>';
    for(const [id,key] of Object.entries(chosen)){
      const sel=document.querySelector(`[data-dc-courier="${id}"]`);
      if(sel&&!sel.value) sel.value=key;
    }
    // اقتراح مندوب مسبقاً للطلب الجديد غير المسند
    for(const o of rows.filter(x=>x.status==='new'&&!x.courier_id&&!x.courier_profile_id)){
      api(`/api/orders/${o.id}/assignment-suggestion`).then(s=>{
        const sel=document.querySelector(`[data-dc-courier="${o.id}"]`);
        if(sel&&!sel.value&&s.suggested) sel.value=s.suggested.key;
      }).catch(()=>{});
    }
    dcRenderManualCouriers();
    if(!silent) $12('dcOut').textContent='آخر تحديث: '+new Date().toLocaleTimeString('ar-SA')+' — '+rows.length+' طلباً';
  }catch(e){ if(!silent) $12('dcOut').textContent=e.message; }
}
function dcAlertNew(fresh){
  try{ const ctx=new (window.AudioContext||window.webkitAudioContext)();
    const o=ctx.createOscillator(),g=ctx.createGain(); o.frequency.value=880;
    o.connect(g); g.connect(ctx.destination); g.gain.value=.08;
    o.start(); o.stop(ctx.currentTime+.35); }catch(e){}
  if(navigator.vibrate) navigator.vibrate([160,70,160]);
  if('Notification' in window&&Notification.permission==='granted')
    new Notification('طلب توصيل جديد في كاشير درة العنب',
      {body:fresh.map(o=>o.code+' — '+o.customer_name).join('\n'),icon:'/api/brand/logo.jpg'});
  if(typeof toast==='function') toast('طلب توصيل جديد: '+fresh.map(o=>o.code).join('، '));
}
async function dcAssign(orderId,key){
  if(!key) throw new Error('اختر مندوباً من القائمة المنسدلة أولاً');
  const body=key.startsWith('p:')?{courier_profile_id:Number(key.slice(2))}:{courier_id:Number(key.slice(2))};
  return api(`/api/orders/${orderId}/assign`,{method:'POST',body:JSON.stringify(body)});
}
async function dcAct(orderId,status){
  let note=null;
  if(status==='cancelled'){
    note=prompt('سبب رفض الطلب (يظهر في سجل الطلب):');
    if(!note||!note.trim()) return;
  }
  const r=await api(`/api/orders/${orderId}/transition`,
    {method:'POST',body:JSON.stringify({status,note})});
  if(typeof toast==='function') toast(r.duplicate?'الطلب في هذه الحالة أصلاً ولم يُكرر':
    status==='confirmed'?'قُبل الطلب — اختر المندوب وأسنده':'حُدّث الطلب');
  await dcLoad(true);
}
document.addEventListener('click',async e=>{
  const aa=e.target.closest('[data-dc-accept-assign]');
  const act=e.target.closest('[data-dc-act]');
  const asg=e.target.closest('[data-dc-assign]');
  const out=e.target.closest('[data-dc-out]');
  try{
    if(aa){
      /* ضغطة واحدة: قبول + إسناد للمندوب المختار من القائمة المنسدلة */
      const id=Number(aa.dataset.dcAcceptAssign);
      const key=document.querySelector(`[data-dc-courier="${id}"]`)?.value;
      if(!key){ alert('اختر مندوباً من القائمة المنسدلة أولاً، أو «قبول فقط»'); return; }
      aa.disabled=true;
      await api(`/api/orders/${id}/transition`,{method:'POST',body:JSON.stringify({status:'confirmed'})});
      const r=await dcAssign(id,key);
      if(typeof toast==='function') toast('قُبل الطلب وأُسند إلى '+r.courier_name+
        (r.has_login?' ووصل إشعار تطبيق المندوب':' — بلا حساب دخول، استخدم واتساب اليدوي'));
      if(r.courier_whatsapp_link&&!r.has_login) window.open(r.courier_whatsapp_link,'_blank','noopener');
      await dcLoad(true);
    }
    else if(act) await dcAct(Number(act.dataset.id),act.dataset.dcAct);
    else if(asg){
      const id=Number(asg.dataset.dcAssign);
      const key=document.querySelector(`[data-dc-courier="${id}"]`)?.value;
      const r=await dcAssign(id,key);
      if(typeof toast==='function') toast(r.duplicate?'مسند إلى هذا المندوب أصلاً ولم يُكرر الإشعار':
        'أُسند إلى '+r.courier_name+(r.has_login?' ووصل إشعار تطبيق المندوب':' — بلا حساب دخول، استخدم واتساب اليدوي'));
      if(r.courier_whatsapp_link&&!r.has_login) window.open(r.courier_whatsapp_link,'_blank','noopener');
      await dcLoad(true);
    } else if(out){
      const id=Number(out.dataset.dcOut);
      const key=document.querySelector(`[data-dc-courier="${id}"]`)?.value;
      const order=dcOrders.find(o=>o.id===id);
      if(key&&key!==dcSelectedKey(order)) await dcAssign(id,key);
      await dcAct(id,'out_for_delivery');
    }
  }catch(err){ alert(err.message); }
});
if($12('dcLoad')) $12('dcLoad').onclick=()=>dcLoad();
if($12('dcStatus')) $12('dcStatus').onchange=()=>dcLoad(true);
let dcQTimer=null;
if($12('dcQ')) $12('dcQ').addEventListener('input',()=>{clearTimeout(dcQTimer);dcQTimer=setTimeout(()=>dcLoad(true),250);});
if($12('posBranch')) $12('posBranch').addEventListener('change',()=>dcLoad(true));
if($12('dcAlerts')) $12('dcAlerts').onclick=async()=>{
  if(!('Notification' in window)){ alert('المتصفح لا يدعم إشعارات سطح المكتب؛ الصوت والتحديث التلقائي يعملان داخل الصفحة'); return; }
  const p=await Notification.requestPermission();
  alert(p==='granted'?'تنبيه الطلب الجديد مفعّل':'لم يُسمح بالإشعارات؛ الصوت والتحديث التلقائي يعملان داخل الصفحة');
};
/* طلب توصيل يدوي من سلة app5 */
async function dcCreateManual(){
  const branch=dcBranchId();
  if(!branch) return alert('اختر الفرع');
  const items=[...posCart.entries()].map(([product_id,qty])=>({product_id,qty}));
  if(!items.length) return alert('اختر صنفاً واحداً على الأقل');
  const name=$12('dcName').value.trim(),phone=$12('dcPhone').value.trim();
  if(!name||!phone) return alert('اسم العميل وجواله مطلوبان لطلب التوصيل');
  try{
    const order=await api('/api/orders',{method:'POST',body:JSON.stringify({
      branch_id:branch,customer_name:name,customer_phone:phone,
      customer_neighborhood:$12('dcNeighborhood').value.trim(),
      customer_address:$12('dcAddress').value.trim(),
      note:$12('dcNote').value.trim()||null,
      fulfillment:'delivery',channel:'admin',items})});
    await api(`/api/orders/${order.id}/transition`,
      {method:'POST',body:JSON.stringify({status:'confirmed'})});
    let assigned=null;
    if($12('dcCourier').value) assigned=await dcAssign(order.id,$12('dcCourier').value);
    posCart.clear(); if(typeof renderPosCart==='function') renderPosCart();
    $12('posReceipt').innerHTML=`<p class="status">أُنشئ وقُبل طلب التوصيل ${esc12(order.code)} — ${Number(order.total_sar)} ر.س${assigned?' وأُسند إلى '+esc12(assigned.courier_name):' — اختر مندوبه من القائمة أعلاه'}.</p>`;
    await dcLoad(true);
  }catch(e){ alert(e.message); }
}
if($12('posSell')) $12('posSell').onclick=dcCreateManual;
if($12('posStickySell')) $12('posStickySell').onclick=dcCreateManual;
/* فتح التبويب + تحديث دوري أثناء فتحه */
document.addEventListener('click',e=>{
  if(e.target.closest('[data-tab="pos"]')) setTimeout(()=>dcLoad(),50);
});
dcTimer=setInterval(()=>{
  const tab=$12('tab-pos');
  if(tab&&!tab.hidden&&navigator.onLine) dcLoad(true);
},15000);
window.loadDeliveryCashier=dcLoad;
