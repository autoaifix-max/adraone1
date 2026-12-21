'use strict';
/* ADRA smart decision UI: overview, prep order, anomalies, offers, churn,
 * assignment, courier route, occasions, photo review, profitability,
 * proposals (owner approval executes; nothing auto-executes). */
const $4=id=>document.getElementById(id);
const line4=(title,body,actions='')=>`<div class="line"><div><b>${esc(title)}</b><small>${body}</small></div><span>${actions}</span></div>`;
document.querySelectorAll('#tabs button').forEach(b=>b.addEventListener('click',()=>{
  if(b.dataset.tab!=='smart') return;
  loadOwnerBoard(); loadSmartOverview(); loadProposals(); loadPrep(); loadCosts();
  if(me&&$4('costProduct')&&products.length)
    $4('costProduct').innerHTML=products.map(p=>`<option value="${p.id}">${esc(p.name)}</option>`).join('');
}));
async function loadSmartOverview(){ try{
  const d=await api('/api/smart/overview');
  $4('smartOverview').innerHTML=
    `<div class="grid">${d.branches.map(b=>`<div class="kpi"><b>${esc(b.branch)}</b>${esc(b.status_ar)}<br>
      مستلم ${b.totals.received} · مباع ${b.totals.sold} · هدر ${b.totals.waste} · متبقٍ ${b.totals.remaining}</div>`).join('')}
      <div class="kpi"><b>${d.orders_today}</b>طلبات اليوم</div>
      <div class="kpi"><b>${d.open_alerts}</b>تنبيهات مفتوحة</div>
      <div class="kpi"><b>${d.anomalies.length}</b>شذوذ</div>
      <div class="kpi"><b>${d.churn_at_risk}</b>عميل على وشك الفقد</div>
      <div class="kpi"><b>${d.pending_proposals}</b>مقترح بانتظار الاعتماد</div></div>
     <p class="hint">${esc(d.kind)} — ${esc(d.source)}</p>
     <p><b>إجراءات مقترحة:</b> ${d.suggested_actions.map(esc).join('؛ ')}</p>`;
}catch(e){ $4('smartOverview').textContent=e.message; } }

async function loadOwnerBoard(){ try{
  const d=await api('/api/smart/owner-board'); const k=d.kpis;
  const sev={3:'🔴 حرج',2:'🟠 مهم',1:'🟡 متابعة'};
  $4('ownerBoard').innerHTML=
   `<div class="grid">
     <div class="kpi"><b>${k.sales_sar_today} ر.س</b>مبيعات مسلّمة اليوم</div>
     <div class="kpi"><b>${k.orders_today}</b>طلبات اليوم (${k.delivered_today} مسلّم)</div>
     <div class="kpi"><b>${k.sold_recorded}</b>مباع مسجل (طلبات/كاشير)</div>
     <div class="kpi"><b>${k.waste}</b>هدر اليوم</div>
     <div class="kpi"><b>${k.remaining_est}</b>متبقٍ تقديري</div>
     <div class="kpi"><b>${k.late_orders}</b>طلب متأخر</div>
     <div class="kpi"><b>${k.open_alerts}</b>تنبيه مفتوح</div>
     <div class="kpi"><b>${k.profit_7d??'غير محسوبة'}</b>ربح 7 أيام ر.س</div></div>
    <p class="hint">${esc(k.profit_note)}</p>
    <h4>قرارات تحتاجك اليوم</h4>${d.decisions_today.length?d.decisions_today.map(x=>line4(x.title,esc(x.action))).join(''):'<p>لا قرارات معلقة الآن.</p>'}
    <h4>المشاكل وما يجب إصلاحه (مرتبة بالخطورة)</h4>${d.problems.length?d.problems.map(x=>line4(
      `${sev[x.severity]||''} ${x.title}`,`${esc(x.reason)}<br>الدليل: ${esc(x.evidence)}<br><b>الخطوة:</b> ${esc(x.action)}`)).join(''):'<p>لا مشاكل مرصودة الآن.</p>'}
    <h4>الفروع اليوم</h4>${d.branches.map(b=>line4(`${b.branch} — ${b.status_ar}`,
      `مستلم ${b.received} · مرحّل ${b.carryover} · وارد ${b.transfer_in} · متاح ${b.available} · مباع ${b.sold_computed??('مسجل '+b.sold_recorded)} · هدر ${b.waste} (${b.waste_pct}%) · متبقٍ ${b.remaining_entered??('تقديري '+b.remaining_est)} · طلبات ${b.orders} · مبيعات ${b.sales_sar} ر.س`)).join('')}
    <h4>تنبؤ غد (موسوم — ليس رقماً فعلياً)</h4>${d.forecast_tomorrow.map(f=>line4(
      `${f.branch} — ${f.target_date}`,
      f.forecast_sold_total===null?'بيانات إغلاق غير كافية للتنبؤ بعد':
      `مباع متوقع ${f.forecast_sold_total} · مستلم مقترح ${f.suggested_received_total} · فترة ${esc(f.period)} · عينة ${f.sample_days} يوم إغلاق<br>`+
      f.top.map(t=>`${esc(t.product)}: متوقع ${t.forecast_sold}، مقترح ${t.suggested_received}`).join(' · '))).join('')}
    <p class="hint">${esc(d.note)} — ${esc(d.source)}</p>`;
}catch(e){ $4('ownerBoard').textContent=e.message; } }
if($4('ownerBoardBtn')) $4('ownerBoardBtn').onclick=loadOwnerBoard;
$4('smartOverviewBtn').onclick=loadSmartOverview;

async function loadProposals(){ try{
  const d=await api('/api/smart/proposals');
  $4('proposalList').innerHTML=d.rows.length?d.rows.map(p=>line4(p.title,
    `${esc(p.kind)} · ${esc(p.status)} · ${esc(String(p.created_at).slice(0,16).replace('T',' '))}`+
    (p.result?.note?`<br>${esc(p.result.note)}`:'')+
    (p.result?.whatsapp_link?`<br><a href="${p.result.whatsapp_link}" target="_blank" rel="noopener">فتح واتساب للإرسال يدوياً</a>`:''),
    p.status==='pending'?`<button onclick="decideProposal(${p.id},true)">اعتماد وتنفيذ</button>
      <button onclick="decideProposal(${p.id},false)">رفض</button>`:'')).join('')
    :'<p>لا مقترحات بعد. ولّد عروضاً أو رسائل استرجاع أو اطلب من المساعد تحويلاً.</p>';
}catch(e){ $4('proposalList').textContent=e.message; } }
window.decideProposal=async(id,approve)=>{ try{
  await api(`/api/smart/proposals/${id}/${approve?'approve':'reject'}`,{method:'POST',body:'{}'});
  loadProposals(); loadSmartOverview();
}catch(e){ alert(e.message); } };
$4('proposalsBtn').onclick=loadProposals;

async function loadPrep(){ try{
  const d=await api('/api/smart/prep');
  $4('prepOut').innerHTML=d.lines&&d.lines.length?
    `<p>أمر تجهيز ${esc(d.target_date)} — <b>${d.status==='approved'?'معتمد':'مسودة بانتظار اعتماد الإدارة'}</b></p>`+
    d.lines.filter(l=>(l.suggested_qty||0)>0).map(l=>line4(`${l.branch} — ${l.product}`,
      `مقترح ${l.suggested_qty} ${esc(l.unit)} · معتمد ${l.approved_qty??'—'} · مباع متوقع ${l.basis.forecast_sold??'—'} · متبقٍ فعلي ${l.basis.actual_remaining} · هدر ${l.basis.waste_rate_pct}%`)).join('')+
    `<p class="hint">توقع مبني على مباع وهدر ومتبقي فعليين ويوم الأسبوع.</p>`
    :'<p>لا أمر تجهيز للغد بعد.</p>';
}catch(e){ $4('prepOut').textContent=e.message; } }
$4('prepGenBtn').onclick=async()=>{ try{
  await api('/api/smart/prep/generate',{method:'POST',body:'{}'}); loadPrep();
}catch(e){ alert(e.message); } };
$4('prepApproveBtn').onclick=async()=>{ try{
  await api('/api/smart/prep/approve',{method:'POST',body:'{}'}); loadPrep(); toast('اعتُمد أمر التجهيز');
}catch(e){ alert(e.message); } };
$4('prepCsvBtn').onclick=async()=>{ try{
  const r=await api('/api/smart/prep?format=csv',{raw:true});
  const blob=await r.blob(); const a=document.createElement('a');
  a.href=URL.createObjectURL(blob); a.download='adra-prep.csv'; a.click(); URL.revokeObjectURL(a.href);
}catch(e){ alert(e.message); } };

$4('anomalyBtn').onclick=async()=>{ try{
  const d=await api('/api/smart/anomalies');
  $4('anomalyOut').innerHTML=d.anomalies.length?d.anomalies.map(a=>line4(
    `${a.branch} — ${a.product}: ${a.metric_ar} ${a.value} ${esc(a.unit)}`,
    `${esc(a.date)} · وسيط النمط ${a.baseline_median} · فرق ${a.diff_pct}% (${esc(a.direction)})<br>${esc(a.possible_cause)}`+
    (a.other_branches.length?`<br>الفرع الآخر: ${a.other_branches.map(b=>esc(b.branch)+' مباع '+b.sold+' هدر '+b.waste).join('، ')}`:''))).join('')
    :`<p>لا شذوذ فوق حد ${d.threshold_pct}%${d.note?' — '+esc(d.note):''}</p>`;
}catch(e){ $4('anomalyOut').textContent=e.message; } };

$4('offersBtn').onclick=async()=>{ try{
  const d=await api('/api/smart/offers');
  $4('offersOut').innerHTML=(d.suggestions.length?d.suggestions.map(s=>line4(
    `${s.product}: خصم مقترح ${s.suggested_discount_pct}%`,
    `${esc(s.reason)} · مباع ${s.sold} من متاح ${s.available}`)).join(''):'<p>لا منتجات بطيئة فوق الحد، أو لا إغلاقات كافية.</p>')
    +`<p class="hint">${esc(d.note)}</p>`;
}catch(e){ $4('offersOut').textContent=e.message; } };
$4('offersProposeBtn').onclick=async()=>{ try{
  const d=await api('/api/smart/offers/propose',{method:'POST',body:'{}'});
  alert(`أُنشئ ${d.proposals.length} مقترح عرض بانتظار اعتماد الإدارة — لم يُنشر شيء`);
  loadProposals();
}catch(e){ alert(e.message); } };
$4('offerImpactBtn').onclick=async()=>{ try{
  const d=await api('/api/smart/offers/impact?code='+encodeURIComponent($4('impactCode').value.trim()));
  $4('offersOut').innerHTML=`<p>كوبون ${esc(d.coupon)}: استخدامات ${d.uses}، طلبات ${d.orders} (مسلّمة ${d.delivered})،
    إيراد ${d.revenue} ر.س، خصومات ${d.discounts} ر.س. ${esc(d.verdict)}</p>`;
}catch(e){ $4('offersOut').textContent=e.message; } };

$4('churnBtn').onclick=async()=>{ try{
  const d=await api('/api/smart/churn');
  $4('churnOut').innerHTML=(d.at_risk.length?d.at_risk.map(c=>line4(
    `${c.name||c.phone} — آخر طلب قبل ${c.days_since} يوماً`,
    `طلبات ${c.orders} · إنفاق ${c.total_spent} ر.س · نقاط ${c.points_balance}<br>${esc(c.suggested_message)}`,
    c.whatsapp_link?`<a href="${c.whatsapp_link}" target="_blank" rel="noopener"><button type="button">واتساب يدوي</button></a>`:'')).join('')
    :`<p>لا عملاء تجاوزوا حد ${d.threshold_days} يوماً.</p>`)+`<p class="hint">${esc(d.note)}</p>`;
}catch(e){ $4('churnOut').textContent=e.message; } };
$4('churnProposeBtn').onclick=async()=>{ try{
  const d=await api('/api/smart/churn/propose',{method:'POST',body:'{}'});
  alert(`أُنشئ ${d.proposals.length} مقترح رسالة بانتظار الاعتماد — لا إرسال تلقائي`);
  loadProposals();
}catch(e){ alert(e.message); } };

$4('assignBtn').onclick=async()=>{ try{
  const orderId=Number($4('assignOrderId').value);
  const d=await api('/api/smart/assignment',{method:'POST',body:JSON.stringify(orderId?{order_id:orderId}:{})});
  $4('assignOut').innerHTML=d.ranked.map((b,i)=>line4(
    `${i===0?'المقترح: ':''}${b.branch} — نقاط ${b.score}`,
    b.reasons.map(esc).join(' · ')+(b.shortages.length?`<br>نقص: ${b.shortages.map(s=>esc(s.product)+' يحتاج '+s.needed+' والحر '+s.free).join('، ')}`:''))).join('')
    +`<p class="hint">${esc(d.note)}</p>`;
}catch(e){ $4('assignOut').textContent=e.message; } };

$4('routeBtn').onclick=async()=>{ try{
  const d=await api('/api/smart/route');
  $4('routeOut').innerHTML=(d.routes.length?d.routes.map(g=>
    `<h4>${esc(g.courier||'مندوب')} — ${g.stops.length} محطة (${g.zones.map(esc).join('، ')})`+
    `${g.avg_delivery_minutes!==null?` · متوسط توصيلة مقاس ${g.avg_delivery_minutes} دقيقة (${g.measured_deliveries})`:''}</h4>`+
    g.stops.map(s=>line4(`${s.sequence}. ${s.code} — ${s.customer}`,
      `${esc(s.zone)}${s.slot?' · فتحة '+esc(s.slot.replace('T',' ')):''} · ${esc(s.address||'استلام')}<br>`+
      s.items.map(i=>esc(i.product_name)+' ×'+i.qty).join('، '),
      `${s.customer_whatsapp?`<a href="${s.customer_whatsapp}" target="_blank" rel="noopener"><button type="button">واتساب</button></a>`:''}
       ${s.maps_link?`<a href="${s.maps_link}" target="_blank" rel="noopener"><button type="button">ملاحة</button></a>`:''}`)).join('')
    ).join(''):'<p>لا طلبات مسندة جاهزة/مع مندوب الآن.</p>')+`<p class="hint">${esc(d.note)}</p>`;
}catch(e){ $4('routeOut').textContent=e.message; } };

$4('occasionsBtn').onclick=async()=>{ try{
  const d=await api('/api/smart/occasions');
  $4('occasionsOut').innerHTML=
    (d.top_boxes.length?`<p>أعلى البوكسات طلباً: ${d.top_boxes.map(b=>esc(b.product)+' ('+b.qty+')').join('، ')}</p>`:'')+
    d.upcoming.map(u=>line4(`${u.day} ${u.date}${u.weekend?' (نهاية أسبوع)':''}`,
      `توقع بوكسات: ${u.forecast_box_qty??'لا عينة كافية'} · أيام عينة ${u.sample_days} · توقع لا طلب مؤكد`)).join('')+
    `<p class="hint">${esc(d.note)} — ${esc(d.source)}</p>`;
}catch(e){ $4('occasionsOut').textContent=e.message; } };

async function loadPhotoReviews(){ try{
  const d=await api('/api/smart/photo-reviews');
  $4('photoList').innerHTML=d.rows.length?d.rows.map(r=>line4(
    `صورة ${r.kind==='closing'?'إغلاق':'تسليم'} #${r.id} — ${r.status}`,
    (r.auto_flags.length?'نواقص: '+r.auto_flags.map(f=>esc(f.label)).join('، '):'قائمة الفحص مكتملة')+
    (r.review_note?`<br>${esc(r.review_note)}`:''),
    ['pending','needs_review'].includes(r.status)?
      `<button onclick="reviewPhoto(${r.id},'approved')">اعتماد بشري</button>
       <button onclick="reviewPhoto(${r.id},'rejected')">رفض</button>`:'')).join('')
    :'<p>لا مراجعات صور بعد.</p>';
}catch(e){ $4('photoList').textContent=e.message; } }
window.reviewPhoto=async(id,decision)=>{ try{
  await api(`/api/smart/photo-reviews/${id}/review`,{method:'POST',
    body:JSON.stringify({decision,note:prompt('ملاحظة المراجعة (اختياري)')||null})});
  loadPhotoReviews();
}catch(e){ alert(e.message); } };
$4('photoCreateBtn').onclick=async()=>{ try{
  const kind=$4('photoKind').value, ref=Number($4('photoRef').value);
  const body={kind,checklist:{clear:$4('chkClear').checked,quantity_visible:$4('chkQty').checked,
    packaging_ok:$4('chkPack').checked,label_visible:$4('chkLabel').checked}};
  if(kind==='closing') body.attachment_id=ref||null; else body.delivery_proof_id=ref||null;
  const r=await api('/api/smart/photo-reviews',{method:'POST',body:JSON.stringify(body)});
  alert(r.status==='needs_review'?'أُنشئت ورُفع تنبيه مراجعة بشرية لنقص في قائمة الفحص':'أُنشئت بانتظار مراجعة بشرية');
  loadPhotoReviews();
}catch(e){ alert(e.message); } };
$4('photoLoadBtn').onclick=loadPhotoReviews;

async function loadCosts(){ try{
  const d=await api('/api/smart/costs');
  $4('costList').innerHTML=d.rows.map(r=>line4(r.product,
    `سعر ${r.price??'غير مؤكد'} · تكلفة وحدة ${r.unit_cost??'غير مدخلة'} · تغليف ${r.packaging_cost??'—'}`)).join('')
    +`<p class="hint">تكلفة مندوب/طلب: ${d.courier_cost_per_order??'غير مدخلة'} · ثابت يومي/فرع: ${d.branch_daily_fixed_cost??'غير مدخل'} — تُضبط من الإعدادات. ${esc(d.note)}</p>`;
}catch(e){ $4('costList').textContent=e.message; } }
$4('costSaveBtn').onclick=async()=>{ try{
  await api('/api/smart/costs',{method:'POST',body:JSON.stringify({
    product_id:Number($4('costProduct').value),unit_cost:Number($4('costUnit').value),
    packaging_cost:Number($4('costPack').value||0)})});
  loadCosts();
}catch(e){ alert(e.message); } };
$4('profitBtn').onclick=async()=>{ try{
  const d=await api('/api/smart/profitability');
  $4('profitOut').innerHTML=
    (d.complete?'':'<p class="error">ناقصة — أدخل: '+d.missing_costs.map(esc).join('، ')+'</p>')+
    `<h4>الفروع ${esc(d.from)} إلى ${esc(d.to)}</h4>`+
    (d.branches.length?d.branches.map(b=>line4(b.branch,
      `طلبات ${b.orders} · إيراد ${b.revenue} · أصناف ${b.item_cost} · توصيل ${b.delivery_cost} · هدر ${b.waste_cost} · ثابت ${b.fixed_cost??'—'} · <b>ربح ${b.profit??'ناقص'}</b> ر.س`)).join(''):'<p>لا طلبات مسلّمة في الفترة.</p>')+
    `<h4>المنتجات</h4>`+
    (d.products.length?d.products.map(p=>line4(p.product,
      `كمية ${p.qty} · إيراد ${p.revenue} · تكلفة ${p.item_cost} · هدر ${p.waste_qty} (${p.waste_cost} ر.س) · <b>ربح ${p.profit??'تكلفة غير مدخلة'}</b> ر.س`)).join(''):'')+
    `<p class="hint">${esc(d.note)}</p>`;
}catch(e){ $4('profitOut').textContent=e.message; } };
