'use strict';
/* ADRA platform batch UI: readiness, plans/owner, templates, menu import,
 * payment/WhatsApp status, morning report, backup/monitor/export. */
const $9=id=>document.getElementById(id);
let pfMenuImportId=null,pfReportText='';
const pfJson=(path,body)=>api(path,{method:'POST',body:JSON.stringify(body||{})});
function pfFileBase64(file){return new Promise((resolve,reject)=>{const r=new FileReader();
  r.onload=()=>resolve(String(r.result).split(',')[1]||'');r.onerror=reject;r.readAsDataURL(file);});}
async function loadPlatform(){
  if(!$9('pfReadiness'))return;
  try{
    const [settings,plans,templates]=await Promise.all([
      api('/api/settings').catch(()=>({})),api('/api/platform/plans'),api('/api/platform/templates')]);
    const set=(id,v)=>{if($9(id))$9(id).value=v??'';};
    set('pfDeliveryApproved',settings.delivery_approved||'0');set('pfHoursApproved',settings.work_hours_approved||'0');
    set('pfStorePublic',settings.store_public_enabled||'0');set('pfPaymentEnabled',settings.payment_enabled||'0');
    set('pfPaymentProvider',settings.payment_provider||'');set('pfWaLimit',settings.whatsapp_monthly_limit||100);
    set('pfWaCost',settings.whatsapp_cost_per_message_sar||'');set('pfReportEnabled',settings.owner_report_enabled||'0');
    set('pfReportTime',settings.owner_report_time||'07:00');set('pfBackupEnabled',settings.backup_schedule_enabled||'0');
    set('pfBackupDay',settings.backup_schedule_day||'saturday');set('pfBackupTime',settings.backup_schedule_time||'03:00');
    set('pfExportFormat',settings.export_schedule_format||'csv');set('pfSlowMs',settings.health_slow_catalog_ms||1500);
    set('pfVision',settings.ai_vision_enabled||'0');
    if($9('pfTemplate'))$9('pfTemplate').innerHTML=templates.rows.map(t=>
      `<option value="${esc(t.code)}">${esc(t.name)} — ${t.categories.map(c=>esc(c.name)).join('، ')}</option>`).join('');
    if(me?.role!=='owner'){
      $9('pfReadiness').innerHTML='<p class="hint">شاشة المنصة والبيع للإدارة العليا. الباقات المقترحة: '+
        plans.plans.map(p=>`${esc(p.name)} ${p.price_sar_monthly} ر.س/شهر`).join(' · ')+'</p>';
      return;
    }
    const [readiness,owner,payment,wa,jobs,reports]=await Promise.all([
      api('/api/platform/readiness'),api('/api/platform/owner'),api('/api/platform/payment/status'),
      api('/api/platform/whatsapp/templates'),api('/api/platform/jobs'),api('/api/platform/owner-reports')]);
    $9('pfReadiness').innerHTML=`<h4>جاهزية التشغيل ${readiness.score.done}/${readiness.score.total} (${readiness.score.pct}%)</h4>`+
      readiness.items.map(i=>`<div class="line"><div><b>${i.done?'✓':'○'} ${esc(i.label)}</b>
        <small>${esc(i.detail)}</small></div><button type="button" data-goto="${esc(i.link)}">إكمال</button></div>`).join('')+
      `<p class="hint">${esc(readiness.note)}</p>`;
    $9('pfReadiness').querySelectorAll('[data-goto]').forEach(b=>b.onclick=()=>{
      document.querySelector(`#tabs button[data-tab="${b.dataset.goto}"]`)?.click();});
    $9('pfOwner').innerHTML=`<p class="hint">${esc(plans.note)} تجربة ${plans.trial_days} يوماً.</p>
      <div class="grid">${plans.plans.map(p=>`<div class="kpi"><b>${esc(p.name)} — ${p.price_sar_monthly} ر.س/شهر مقترح</b>
      <small>${p.limits.branches} فرع · ${p.limits.couriers} مندوب · ${p.limits.orders_monthly} طلب/شهر · ذكاء ${p.limits.ai_requests_daily}/يوم</small>
      <br>${p.features.map(esc).join(' · ')}</div>`).join('')}</div>`+
      owner.rows.map(r=>`<div class="line"><div><b>${esc(r.name)}</b>
        <small>${r.branches} فرع · ${r.products} منتج · طلبات اليوم ${r.orders_today} · مفتوحة ${r.open_orders}
        · تنبيهات ${r.open_alerts} · هدر اليوم ${r.waste_today} · كاشير اليوم ${r.pos_today_sar} ر.س</small>
        <small>اشتراك مقترح: ${esc(r.subscription.plan_name)} (${esc(r.subscription.status)})
        ${r.subscription.trial_days_left!=null?'· تجربة متبقية '+r.subscription.trial_days_left+' يوم':''}
        · استخدام ${r.subscription.usage.branches}/${r.subscription.limits.branches} فرع،
        ${r.subscription.usage.orders_monthly}/${r.subscription.limits.orders_monthly} طلب</small>
        <small>فواتير مقترحة: ${r.invoices.map(i=>esc(i.code)+' '+i.amount_sar+' ر.س ('+esc(i.status)+')').join('، ')||'لا فواتير'}</small></div>
        <a href="${esc(r.store_path)}" target="_blank" rel="noopener">المتجر</a></div>`).join('')+
      `<p class="hint">${esc(owner.note)} إجمالي شهري مقترح ${owner.totals.proposed_monthly_sar} ر.س.</p>`;
    if($9('pfSubOrg'))$9('pfSubOrg').innerHTML=owner.rows.map(r=>
      `<option value="${r.org_id}">${esc(r.name)}</option>`).join('');
    $9('pfPayment').innerHTML=`<p class="status">الدفع الإلكتروني: ${payment.active?'مفعّل':'غير مفعّل'}`
      +`${payment.provider?' · '+esc(payment.provider):''} · مدى وApple Pay + الدفع عند الاستلام</p>
      <p class="hint">${esc(payment.note)} مفاتيح الخادم: سر ${payment.has_secret?'موجود':'غير موجود'}،
      عام ${payment.has_public_key?'موجود':'غير موجود'}، Webhook ${payment.has_webhook_secret?'موجود':'غير موجود'} (لا تُعرض القيم).</p>`;
    $9('pfWhatsapp').innerHTML=`<p class="status">قوالب واتساب: مرسل هذا الشهر ${wa.usage.sent}/${wa.usage.monthly_limit}
      · متبقٍ ${wa.usage.remaining} · تكلفة تقديرية ${wa.usage.estimated_cost_sar??'غير مدخلة'} ر.س</p>
      <p class="hint">${esc(wa.note)} ${esc(wa.usage.cost_note)}</p>`+
      wa.rows.map(t=>`<div class="line"><div><b>${esc(t.name)}</b><small>${esc(t.template_key)} · ${esc(t.status)} · ${esc(t.body)}</small></div></div>`).join('');
    if($9('pfWaTemplate'))$9('pfWaTemplate').innerHTML=wa.rows.map(t=>
      `<option value="${esc(t.template_key)}">${esc(t.name)} (${esc(t.status)})</option>`).join('');
    $9('pfJobs').innerHTML='<h4>مهام المنصة</h4>'+(jobs.rows.map(j=>
      `<div class="line"><div><b>${esc(j.kind)} — ${esc(j.status)}</b>
      <small>${esc(j.created_at)} · ${esc(JSON.stringify(j.details))}</small></div>
      ${j.has_download?`<button type="button" onclick="pfDownloadJob(${j.id})">تنزيل</button>`:''}</div>`).join('')
      ||'<p class="hint">لا مهام بعد.</p>');
    if(reports.rows[0]){pfReportText=reports.rows[0].body;
      $9('pfReport').innerHTML=`<p class="status">${esc(reports.rows[0].body)}</p>`;}
  }catch(e){if($9('pfOut'))$9('pfOut').textContent=e.message;}
}
window.pfDownloadJob=async id=>{
  try{const r=await api('/api/platform/jobs/'+id+'/download',{raw:true});
    const blob=await r.blob();const a=document.createElement('a');
    a.href=URL.createObjectURL(blob);a.download='adra-job-'+id;a.click();URL.revokeObjectURL(a.href);
  }catch(e){toast(e.message);}
};
if($9('pfLoad'))$9('pfLoad').onclick=loadPlatform;
if($9('pfSaveSettings'))$9('pfSaveSettings').onclick=async()=>{try{
  await api('/api/settings',{method:'PUT',body:JSON.stringify({
    delivery_approved:$9('pfDeliveryApproved').value,work_hours_approved:$9('pfHoursApproved').value,
    store_public_enabled:$9('pfStorePublic').value,payment_enabled:$9('pfPaymentEnabled').value,
    payment_provider:$9('pfPaymentProvider').value,whatsapp_monthly_limit:$9('pfWaLimit').value,
    whatsapp_cost_per_message_sar:$9('pfWaCost').value,owner_report_enabled:$9('pfReportEnabled').value,
    owner_report_time:$9('pfReportTime').value,backup_schedule_enabled:$9('pfBackupEnabled').value,
    backup_schedule_day:$9('pfBackupDay').value,backup_schedule_time:$9('pfBackupTime').value,
    export_schedule_format:$9('pfExportFormat').value,health_slow_catalog_ms:$9('pfSlowMs').value,
    ai_vision_enabled:$9('pfVision').value})});
  toast('حُفظت الاعتمادات والتفعيلات');loadPlatform();
}catch(e){toast(e.message);}};
if($9('pfTrialDay'))$9('pfTrialDay').onclick=async()=>{try{
  if(!confirm('تأكيد أن حركة يوم اختبارية كاملة نُفذت فعلاً؟'))return;
  await pfJson('/api/platform/readiness/trial-day');toast('سُجل اكتمال اليوم الاختباري');loadPlatform();
}catch(e){toast(e.message);}};
if($9('pfSubSave'))$9('pfSubSave').onclick=async()=>{try{
  const r=await pfJson('/api/platform/subscription',{org_id:Number($9('pfSubOrg').value),
    plan_code:$9('pfSubPlan').value,status:$9('pfSubStatus').value});
  toast(r.note);loadPlatform();
}catch(e){toast(e.message);}};
if($9('pfInvoice'))$9('pfInvoice').onclick=async()=>{try{
  const r=await pfJson('/api/platform/invoice',{org_id:Number($9('pfSubOrg').value)});
  toast(`فاتورة مقترحة ${r.code}: ${r.amount_sar} ر.س`);loadPlatform();
}catch(e){toast(e.message);}};
if($9('pfTemplateDraft'))$9('pfTemplateDraft').onclick=async()=>{try{
  const r=await pfJson('/api/platform/templates/draft',{template_code:$9('pfTemplate').value,
    restaurant_name:$9('pfTemplateName').value,city:$9('pfTemplateCity').value,
    branches:$9('pfTemplateBranches').value});
  $9('pfTemplateOut').innerHTML=`<p class="status">${esc(r.mode_ar)} — مسودة #${r.id}</p>
    <p>${r.draft.products.map(p=>esc(p.name)+' ('+esc(p.category)+')').join('، ')}</p>
    <p class="error">ناقص: ${r.draft.missing.map(esc).join('؛ ')}</p>
    <button type="button" data-goto="restaurants">فتح معالج المطعم للمراجعة والاعتماد</button>`;
  $9('pfTemplateOut').querySelector('[data-goto]').onclick=()=>
    document.querySelector('#tabs button[data-tab="restaurants"]')?.click();
}catch(e){toast(e.message);}};
if($9('pfMenuImport'))$9('pfMenuImport').onclick=async()=>{try{
  const file=$9('pfMenuFile').files[0];let body={text:$9('pfMenuText').value};
  if(file)body={filename:file.name,mime:file.type,content_base64:await pfFileBase64(file)};
  const r=await pfJson('/api/platform/menu-import',body);pfMenuImportId=r.id;
  $9('pfMenuRows').value=JSON.stringify(r.rows,null,2);
  $9('pfMenuOut').innerHTML=`<p class="status">معاينة #${r.id} (${esc(r.status)}): ${r.rows.length} صف</p>
    <p class="hint">${esc(r.note||'')} ${esc(r.next||'')}</p>
    ${r.missing.length?'<p class="error">'+r.missing.map(esc).join('؛ ')+'</p>':''}`;
}catch(e){toast(e.message);}};
if($9('pfMenuApply'))$9('pfMenuApply').onclick=async()=>{try{
  if(!pfMenuImportId)return toast('استورد منيو أولاً');
  const rows=JSON.parse($9('pfMenuRows').value||'[]');
  const r=await pfJson('/api/platform/menu-import/apply',{import_id:pfMenuImportId,rows});
  toast(`طُبق المنيو: جديد ${r.created}، محدث ${r.updated}، بلا سعر ${r.unpriced}`);loadPlatform();
}catch(e){toast(e.message);}};
if($9('pfWaSend'))$9('pfWaSend').onclick=async()=>{try{
  const r=await pfJson('/api/platform/whatsapp/send-template',{template_key:$9('pfWaTemplate').value,
    phone:$9('pfWaPhone').value,vars:$9('pfWaVars').value.split('|').map(x=>x.trim())});
  $9('pfOut').innerHTML=esc(r.sent?'أُرسل رسمياً':(r.note||r.reason||'لم يُرسل'))+
    (r.wa_me_link?` <a href="${r.wa_me_link}" target="_blank" rel="noopener">رابط wa.me يدوي</a>`:'')+
    '<br>'+esc(r.text||'');
  loadPlatform();
}catch(e){toast(e.message);}};
if($9('pfReportGenerate'))$9('pfReportGenerate').onclick=async()=>{try{
  const r=await pfJson('/api/platform/owner-report',{});pfReportText=r.body;
  $9('pfReport').innerHTML=`<p class="status">${esc(r.body)}</p><p class="hint">${esc(r.schedule.note)} ${esc(r.voice_note)}</p>`;
}catch(e){toast(e.message);}};
if($9('pfReportSpeak'))$9('pfReportSpeak').onclick=()=>{
  if(!pfReportText)return toast('ولّد التقرير أولاً');
  const u=new SpeechSynthesisUtterance(pfReportText);u.lang='ar-SA';speechSynthesis.speak(u);};
const pfAction=(id,path,label)=>{if($9(id))$9(id).onclick=async()=>{try{
  const r=await pfJson(path);$9('pfOut').textContent=label+': '+JSON.stringify(r).slice(0,1200);loadPlatform();
}catch(e){toast(e.message);}};};
pfAction('pfMonitor','/api/platform/monitor','مراقبة');
pfAction('pfBackup','/api/platform/backup','نسخ');
pfAction('pfExportRun','/api/platform/export/run','تصدير');
pfAction('pfRunDue','/api/platform/jobs/run-due','مهام مستحقة');
if($9('pfRestoreVerify'))$9('pfRestoreVerify').onclick=async()=>{try{
  const r=await pfJson('/api/platform/restore/verify',{snapshot:JSON.parse($9('pfRestoreJson').value)});
  toast('لقطة صالحة: '+JSON.stringify(r.counts));
}catch(e){toast(e.message);}};
if($9('pfRestore'))$9('pfRestore').onclick=async()=>{try{
  if(!confirm('استعادة إعدادات ومنتجات وكوبونات وقوالب اللقطة إلى المطعم الحالي؟'))return;
  const r=await pfJson('/api/platform/restore',{snapshot:JSON.parse($9('pfRestoreJson').value),confirm:'استعيد'});
  toast(r.note);loadPlatform();
}catch(e){toast(e.message);}};
document.querySelectorAll('#tabs button').forEach(b=>b.addEventListener('click',()=>{
  if(b.dataset.tab==='platform')loadPlatform();}));
