'use strict';
/* Owner additions UI: morning voice, alerts, comparison, goals, one-tap
 * approvals, live map list, profit/break-even, decisions, emergency stop,
 * voice assistant. Owner only server-side; nothing auto-sends. */
const $14=id=>document.getElementById(id);
const line14=(t,b,a='')=>`<div class="line"><div><b>${esc(t)}</b><small>${b}</small></div><span>${a}</span></div>`;
let ownerHubData=null, ownerMorningText='';
document.querySelectorAll('#tabs button').forEach(b=>b.addEventListener('click',()=>{
  if(b.dataset.tab==='smart') loadOwnerHub();
}));
async function loadOwnerHub(){ try{
  const d=await api('/api/owner/hub'); ownerHubData=d;
  ownerMorningText=d.morning.body;
  const goalBranch=$14('ownerGoalBranch');
  if(goalBranch&&me&&me.branches.length) goalBranch.innerHTML=me.branches.map(b=>`<option value="${b.id}">${esc(b.name_ar)} — ${esc(b.city||'')}</option>`).join('');
  const emBranch=$14('ownerEmergencyBranch');
  if(emBranch&&me&&me.branches.length) emBranch.innerHTML=me.branches.map(b=>`<option value="${b.id}">${esc(b.name_ar)}</option>`).join('');
  const couriers=d.map.couriers.rows||d.map.couriers||[];
  const emCourier=$14('ownerEmergencyCourier');
  if(emCourier) emCourier.innerHTML=couriers.map(c=>`<option value="${c.id}">${esc(c.name)}${c.active?'':' (موقوف)'}</option>`).join('')||'<option value="">لا مناديب</option>';
  $14('ownerMorning').innerHTML=`<p>${esc(d.morning.body)}</p>
    <p class="hint">جدولة ${d.morning.schedule.enabled?'مفعلة':'غير مفعلة'} ${esc(d.morning.schedule.time)} قبل الفتح — ${esc(d.morning.schedule.note)}</p>`;
  $14('ownerComparison').innerHTML=
    `<h4>المدن آخر 7 أيام</h4>`+d.comparison.cities.map(c=>line14(c.city,
      `فروع ${c.branches} · مبيعات ${c.sales_sar} ر.س · طلبات ${c.orders} · متوسط طلب ${c.avg_order_sar??'—'} · هدر ${c.waste_pct??'غير محسوب'}%`)).join('')+
    `<h4>الفروع</h4>`+d.comparison.branches.map(b=>line14(`${b.branch} — ${b.city}`,
      `مبيعات ${b.sales_sar} ر.س (${b.sales_change_pct===null?'لا مقارنة':b.sales_change_pct+'% عن السابق'}) · طلبات ${b.orders} · مباع ${b.sold} · هدر ${b.waste_pct??'غير محسوب'}% · توصيل ${b.avg_delivery_minutes??'—'} دقيقة`)).join('')+
    `<p class="hint">${esc(d.comparison.note)}</p>`;
  $14('ownerGoals').innerHTML=d.goals.rows.length?d.goals.rows.map(g=>line14(
    `${g.branch} — ${g.period_ar}: ${g.metric_ar}`,
    `فعلي ${g.actual??'غير محسوب'} من هدف ${g.target} · تقدم ${g.progress_pct??'—'}%${g.deviation?' · ⚠️ انحراف ينبه المالك':''}`,
    `<button onclick="deleteOwnerGoal(${g.id})">حذف</button>`)).join('')
    :'<p>لا أهداف بعد. اضبط هدفاً يومياً أو أسبوعياً لكل فرع.</p>';
  $14('ownerApprovals').innerHTML=d.approvals.rows.length?d.approvals.rows.map(x=>line14(x.title,esc(x.detail),
    `<button class="big" onclick="decideOwnerApproval('${esc(x.key)}',true)">${esc(x.approve_label)}</button>
     <button onclick="decideOwnerApproval('${esc(x.key)}',false)">رفض</button>`)).join('')
    :'<p>لا مقترحات أو تجهيز أو حملات بانتظار اعتمادك.</p>';
  $14('ownerMap').innerHTML=
    `<h4>الفروع</h4>`+d.map.branches.map(b=>line14(`${b.branch} — ${b.city}${b.coming_soon?' (قريباً/موقوف)':''}`,
      `${esc(b.status_ar||'')} · طلبات ${b.orders} · مفتوحة ${b.open_orders} · مبيعات ${b.sales_sar} ر.س · مشاكل ${b.problems}`+
      (b.lat!==null?` · موقع ${b.lat}, ${b.lng}`:' · إحداثيات غير مضبوطة'),
      b.maps_url?`<a href="${esc(b.maps_url)}" target="_blank" rel="noopener"><button type="button">خريطة</button></a>`:'')).join('')+
    `<h4>مناديب بموقع حي (بإذنهم أثناء الوردية)</h4>`+(d.map.couriers_live.length?d.map.couriers_live.map(c=>line14(c.name,
      `${c.lat}, ${c.lng} · دقة ${c.accuracy??'—'}م · قبل ${c.stale_minutes??'—'} دقيقة`)).join(''):'<p>لا مندوب يشارك موقعه الآن.</p>')+
    `<h4>طلبات متأخرة</h4>`+(d.map.late_orders.length?d.map.late_orders.map(o=>line14(`${o.code} — ${o.branch}`,
      `${esc(o.status)} · متأخر ${o.late_minutes} دقيقة · ${esc(o.customer_neighborhood||'')}`)).join(''):'<p>لا طلبات متأخرة.</p>')+
    `<p class="hint">${esc(d.map.note)}</p>`;
  $14('ownerProfit').innerHTML=
    (d.profit.complete?'':'<p class="error">غير مكتملة — تكاليف ناقصة: '+d.profit.missing_costs.map(esc).join('، ')+'</p>')+
    d.profit.break_even.map(b=>line14(b.branch,
      `طلبات ${b.orders} · إيراد ${b.revenue} · ربح ${b.profit??'غير محسوب'} ر.س · مساهمة طلب ${b.contribution_per_order??'—'} · نقطة تعادل ${b.break_even_orders_per_day??'غير محسوبة'} طلب/يوم<br>${esc(b.note)}`)).join('')+
    `<p class="hint">${esc(d.profit.note)}</p>`;
  $14('ownerDecisions').innerHTML=d.decisions.rows.length?d.decisions.rows.map(r=>line14(
    `${r.decision==='approved'?'✅ اعتمدت':'❌ رفضت'}: ${r.title}`,
    `${esc(String(r.created_at).slice(0,16).replace('T',' '))}`+
    (r.effect?`<br>أثر قبل/بعد: مبيعات 7 أيام ${r.effect.sales_7d_change} ر.س · طلبات ${r.effect.orders_7d_change} · هدر ${r.effect.waste_7d_change}<br>${esc(r.effect.note)}`:'')
    )).join(''):'<p>لا قرارات مالك مسجلة بعد.</p>';
  $14('ownerEmergency').innerHTML=line14('حالة الإيقاف الطارئ',
    `ذكاء ${d.emergency.ai_emergency_stop?'موقوف':'يعمل'} · حملات جارية ${d.emergency.campaigns_running} · أتمتة نشطة ${d.emergency.automations_active} · مناديب نشطون ${d.emergency.couriers_active} · فروع موقوفة ${d.emergency.owner_branch_stop.length}`);
}catch(e){ const el=$14('ownerMorning'); if(el) el.textContent=e.message; } }
window.loadOwnerHub=loadOwnerHub;
window.decideOwnerApproval=async(key,approve)=>{ try{
  await api('/api/owner/approvals/decide',{method:'POST',body:JSON.stringify({key,approve})});
  toast(approve?'اعتُمد وسُجل القرار':'رُفض وسُجل القرار'); loadOwnerHub(); loadOwnerBoard();
}catch(e){ alert(e.message); } };
window.deleteOwnerGoal=async(id)=>{ try{
  await api('/api/owner/goals/'+id,{method:'DELETE'}); loadOwnerHub();
}catch(e){ alert(e.message); } };
if($14('ownerHubBtn')) $14('ownerHubBtn').onclick=loadOwnerHub;
if($14('ownerMorningSpeak')) $14('ownerMorningSpeak').onclick=()=>{
  if(!('speechSynthesis' in window)) return alert('متصفحك لا يدعم القراءة الصوتية');
  speechSynthesis.cancel(); const u=new SpeechSynthesisUtterance(ownerMorningText); u.lang='ar-SA'; speechSynthesis.speak(u); };
if($14('ownerMorningGen')) $14('ownerMorningGen').onclick=async()=>{ try{
  const d=await api('/api/owner/morning/generate',{method:'POST',body:'{}'});
  ownerMorningText=d.body; toast('وُلّد الملخص الصباحي وسُجل'); loadOwnerHub();
}catch(e){ alert(e.message); } };
if($14('ownerGoalSave')) $14('ownerGoalSave').onclick=async()=>{ try{
  await api('/api/owner/goals',{method:'POST',body:JSON.stringify({
    branch_id:Number($14('ownerGoalBranch').value),period:$14('ownerGoalPeriod').value,
    metric:$14('ownerGoalMetric').value,target:Number($14('ownerGoalTarget').value)})});
  toast('حُفظ الهدف'); loadOwnerHub();
}catch(e){ alert(e.message); } };
async function ownerEmergency(target,refId,stop){ try{
  const d=await api('/api/owner/emergency',{method:'POST',
    body:JSON.stringify({target,ref_id:refId?Number(refId):null,stop})});
  toast(d.note||'تم'); loadOwnerHub();
}catch(e){ alert(e.message); } }
if($14('ownerStopAi')) $14('ownerStopAi').onclick=()=>ownerEmergency('ai',null,true);
if($14('ownerResumeAi')) $14('ownerResumeAi').onclick=()=>ownerEmergency('ai',null,false);
if($14('ownerStopCampaigns')) $14('ownerStopCampaigns').onclick=()=>ownerEmergency('campaigns',null,true);
if($14('ownerStopBranch')) $14('ownerStopBranch').onclick=()=>ownerEmergency('branch',$14('ownerEmergencyBranch').value,true);
if($14('ownerResumeBranch')) $14('ownerResumeBranch').onclick=()=>ownerEmergency('branch',$14('ownerEmergencyBranch').value,false);
if($14('ownerStopCourier')) $14('ownerStopCourier').onclick=()=>ownerEmergency('courier',$14('ownerEmergencyCourier').value,true);
if($14('ownerResumeCourier')) $14('ownerResumeCourier').onclick=()=>ownerEmergency('courier',$14('ownerEmergencyCourier').value,false);
async function askOwnerAssistant(){ try{
  const q=$14('ownerAssistantQ').value.trim();
  const d=await api('/api/owner/assistant',{method:'POST',body:JSON.stringify({question:q})});
  $14('ownerAssistantOut').innerHTML=`<p>${esc(d.answer)}</p><p class="hint">${esc(d.note)}</p>`;
  if('speechSynthesis' in window){ speechSynthesis.cancel();
    const u=new SpeechSynthesisUtterance(d.voice_text); u.lang='ar-SA'; speechSynthesis.speak(u); }
}catch(e){ $14('ownerAssistantOut').textContent=e.message; } }
if($14('ownerAssistantAsk')) $14('ownerAssistantAsk').onclick=askOwnerAssistant;
if($14('ownerAssistantVoice')) $14('ownerAssistantVoice').onclick=()=>{
  const SR=window.SpeechRecognition||window.webkitSpeechRecognition;
  if(!SR) return alert('متصفحك لا يدعم التعرف الصوتي؛ اكتب سؤالك');
  const rec=new SR(); rec.lang='ar-SA'; rec.interimResults=false;
  rec.onresult=e=>{ $14('ownerAssistantQ').value=e.results[0][0].transcript; askOwnerAssistant(); };
  rec.onerror=()=>alert('تعذر سماع السؤال؛ جرّب الكتابة');
  rec.start(); };
