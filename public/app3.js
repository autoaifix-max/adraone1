'use strict';
/* ADRA growth UI: courier board, stock-out, coupons, feedback, staff roles,
 * weekly export, WhatsApp official setup checklist. */
const $3=id=>document.getElementById(id);
document.querySelectorAll('#tabs button').forEach(b=>b.addEventListener('click',()=>{
  if(b.dataset.tab!=='growth') return;
  if(me&&$3('stfBranch')) $3('stfBranch').innerHTML=me.branches.map(x=>
    `<option value="${x.id}">${esc(x.name_ar)}</option>`).join('')+'<option value="">كل الفروع (محاسب)</option>';
  loadBoard(); loadCoupons(); loadFeedback(); loadStaff(); loadExportStatus();
}));
async function loadBoard(){ try{
  const d=await api('/api/courier/board');
  $3('boardList').innerHTML=d.orders.length?d.orders.map(o=>`<div class="line"><div>
    <b>${esc(o.code)}</b> <span class="badge">${esc(o.status)}</span>
    <small>${esc(o.branch)}${o.scheduled_slot?' · فتحة '+esc(o.scheduled_slot.replace('T',' ')):''} · ${esc(o.customer_name)} ${esc(o.customer_phone)}</small>
    <small>${o.items.map(i=>esc(i.product_name)+' ×'+i.qty).join('، ')} · ${o.total_sar} ر.س عند التسليم${o.customer_address?' · '+esc(o.customer_address):''}</small>
    <small><a href="${o.customer_whatsapp}" target="_blank" rel="noopener">واتساب العميل</a>
    ${o.maps_link?` · <a href="${o.maps_link}" target="_blank" rel="noopener">ملاحة العنوان (خرائط)</a>`:''}</small></div>
    <span>${o.status==='ready'?`<button onclick="boardTransition(${o.id},'out_for_delivery')">استلمت الطلب</button>`:''}
    ${o.status==='out_for_delivery'?`<button onclick="boardDeliver(${o.id})">تأكيد تسليم برمز</button>
    <label>أو صورة تسليم<input type="file" accept="image/png,image/jpeg,image/webp" onchange="boardProof(${o.id},this)"></label>`:''}</span></div>`).join('')
    :'<p>لا طلبات توصيل مسندة الآن.</p>';
}catch(e){ $3('boardList').textContent=e.message; } }
$3('boardLoad').onclick=loadBoard;
window.boardTransition=async(id,status)=>{ try{
  await api(`/api/orders/${id}/transition`,{method:'POST',body:JSON.stringify({status})}); loadBoard();
}catch(e){ alert(e.message); } };
window.boardDeliver=async id=>{ try{
  const code=prompt('رمز تأكيد التسليم من العميل')||'';
  await api(`/api/orders/${id}/transition`,{method:'POST',body:JSON.stringify({status:'delivered',delivery_code:code})});
  loadBoard();
}catch(e){ alert(e.message); } };
window.boardProof=async(id,input)=>{ try{
  const f=input.files[0]; if(!f) return;
  const data_base64=await new Promise((res,rej)=>{ const r=new FileReader();
    r.onload=()=>res(String(r.result).split(',')[1]); r.onerror=rej; r.readAsDataURL(f); });
  await api(`/api/orders/${id}/transition`,{method:'POST',body:JSON.stringify({status:'delivered',
    proof_photo:{filename:f.name,mime:f.type,data_base64}})});
  loadBoard();
}catch(e){ alert(e.message); } };
async function loadStock(){ try{
  const d=await api('/api/stockout');
  $3('stockOut').innerHTML=`<p class="hint">${esc(d.note)} · حد التنبيه ${d.threshold_hours} ساعة</p>`
    +d.branches.map(b=>`<h4>${esc(b.branch)}</h4>`+b.lines.filter(l=>l.available>0).map(l=>
      `<div class="line ${l.at_risk?'alert':''}"><div><b>${esc(l.product)}</b>
      <small>متاح ${l.available} · مسلّم اليوم ${l.delivered_today} · طلبات قائمة ${l.pending_orders} · متبقٍ تقديري ${l.remaining_est} ${esc(l.unit)}</small>
      <small>معدل بيع ~${l.rate_per_hour}/ساعة · نفاد خلال ${l.hours_left??'—'} ساعة${l.transfer_suggestion?` · اقتراح: تحويل ${l.transfer_suggestion.qty} من ${esc(l.transfer_suggestion.from_branch)} (يدوياً من التحويلات)`:''}</small></div>
      <span>${l.at_risk?'<span class="badge">نفاد متوقع</span>':''}</span></div>`).join('')).join('');
}catch(e){ $3('stockOut').textContent=e.message; } }
$3('stockLoad').onclick=loadStock;
async function loadCoupons(){ try{
  const {rows}=await api('/api/coupons');
  $3('couponList').innerHTML=rows.length?rows.map(c=>`<div class="line"><div>
    <b>${esc(c.code)}</b> <span class="badge">${esc(c.kind)} ${c.value}</span> ${c.active?'':'<span class="badge">موقوف</span>'}
    <small>استخدام ${c.impact.uses}${c.max_uses?'/'+c.max_uses:''} · طلبات ${c.impact.orders} · إيراد طلباتها ${c.impact.revenue_sar} ر.س · خصومات ${c.impact.discount_sar} ر.س${c.expires_at?' · ينتهي '+esc(c.expires_at):''}</small></div>
    <button onclick="toggleCoupon(${c.id},${c.active?0:1})">${c.active?'إيقاف':'تفعيل'}</button></div>`).join('')
    :'<p>لا كوبونات بعد.</p>';
}catch(e){ $3('couponList').textContent=e.message; } }
window.toggleCoupon=async(id,active)=>{ try{
  await api(`/api/coupons/${id}`,{method:'PUT',body:JSON.stringify({active})}); loadCoupons();
}catch(e){ alert(e.message); } };
$3('cpCreate').onclick=async()=>{ try{
  await api('/api/coupons',{method:'POST',body:JSON.stringify({code:$3('cpCode').value,kind:$3('cpKind').value,
    value:Number($3('cpValue').value),min_subtotal:Number($3('cpMin').value||0),
    max_uses:$3('cpMax').value?Number($3('cpMax').value):null,
    expires_at:$3('cpExp').value?$3('cpExp').value+'T23:59:59.000Z':null})});
  loadCoupons(); toast('أُنشئ الكوبون');
}catch(e){ alert(e.message); } };
async function loadFeedback(){ try{
  const d=await api('/api/feedback');
  $3('fbList').innerHTML=`<p class="hint">متوسط التقييم ${d.summary.avg_rating??'—'} · شكاوى ${d.summary.complaints} من ${d.summary.count}</p>`
    +(d.rows.map(f=>`<div class="line"><div><b>${esc(f.order_code)}</b> ${f.rating?'★'.repeat(f.rating):''}
      <small>${esc(f.branch)}${f.courier_name?' · المندوب '+esc(f.courier_name):''} · ${esc(f.created_at)}</small>
      ${f.complaint?`<small>شكوى: ${esc(f.complaint)}</small>`:''}</div><span></span></div>`).join('')||'<p>لا تقييمات بعد.</p>');
}catch(e){ $3('fbList').textContent=e.message; } }
$3('fbLoad').onclick=loadFeedback;
async function loadStaff(){ try{
  const {rows}=await api('/api/staff');
  $3('staffList').innerHTML=rows.map(u=>`<div class="line"><div><b>${esc(u.name)}</b>
    <span class="badge">${esc(u.role_ar)}</span><small>${esc(u.email)} · ${u.branches.map(b=>esc(b.name_ar)).join('، ')||'بلا فرع'}${u.lab_keys?.length?' · معامل: '+u.lab_keys.map(esc).join('، '):''}</small></div><span></span></div>`).join('');
}catch(e){ $3('staffList').textContent=e.message; } }
$3('stfCreate').onclick=async()=>{ try{
  await api('/api/staff',{method:'POST',body:JSON.stringify({name:$3('stfName').value,email:$3('stfEmail').value,
    role:$3('stfRole').value,password:$3('stfPass').value,
    branch_ids:$3('stfBranch').value?[Number($3('stfBranch').value)]:[],lab_keys:$3('stfLab')?.value?[$3('stfLab').value]:[]})});
  $3('stfPass').value=''; loadStaff(); toast('أُنشئ حساب الموظف');
}catch(e){ alert(e.message); } };
async function loadExportStatus(){ try{
  const s=await api('/api/export/weekly/status');
  $3('exportStatus').textContent=s.honest_note+(s.last_run?` آخر تصدير: ${s.last_run.created_at} (${s.last_run.format}، ${s.last_run.rows_count} صف).`:'');
}catch(e){ $3('exportStatus').textContent=e.message; } }
async function downloadWeekly(format){
  const r=await fetch('/api/export/weekly?format='+format,{headers:{Authorization:'Bearer '+token}});
  if(!r.ok){ alert((await r.json()).error||r.status); return; }
  const blob=await r.blob(); const a=document.createElement('a');
  a.href=URL.createObjectURL(blob); a.download='adra-weekly.'+(format==='xlsx'?'xlsx':'csv'); a.click();
  loadExportStatus();
}
$3('expWeekCsv').onclick=()=>downloadWeekly('csv');
$3('expWeekXlsx').onclick=()=>downloadWeekly('xlsx');
$3('waSetupLoad').onclick=async()=>{ try{
  const s=await api('/api/whatsapp/setup');
  $3('waSetupOut').innerHTML=`<p class="status">${s.official_api_configured?'بيانات الاعتماد موجودة — لم يُتحقق حياً بعد':'غير مفعّل حياً: روابط wa.me فقط'}</p>
    <p class="hint">${esc(s.note)}</p>`
    +s.checklist.map(c=>`<div class="line"><div><b>${c.done?'✓':'○'} ${esc(c.label)}</b>
      ${c.needs?`<small>يحتاج: ${esc(c.needs)}</small>`:''}</div><span></span></div>`).join('')
    +'<h4>الخطوات</h4>'+s.steps.map(x=>`<p class="hint">${esc(x)}</p>`).join('');
}catch(e){ $3('waSetupOut').textContent=e.message; } };
