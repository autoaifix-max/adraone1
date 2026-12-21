'use strict';
/* ADRA launch batch UI: first-day checklist, WhatsApp official readiness,
 * Haseem draft (new clients only), trial-client follow-up, product photos,
 * Moyasar readiness, weekly owner report, external backup, morning voice. */
const $11=id=>document.getElementById(id);
const lnJson=(path,body,method='POST')=>api(path,{method,body:JSON.stringify(body||{})});
let lnWeeklyText='',lnMorningText='';
function lnLine(done,label,detail){return `<div class="line"><div><b>${done?'✓':'○'} ${esc(label)}</b><small>${esc(detail||'')}</small></div></div>`;}
async function loadLaunch(){
  if(!$11('lnFirstDay')||me?.role!=='owner')return;
  try{
    const branchId=$11('lnBranch')?.value;
    const [first,wa,pay,weekly,backup,morning,trials,products]=await Promise.all([
      api('/api/launch/first-day'+(branchId?'?branch_id='+branchId:'')),
      api('/api/launch/whatsapp'),api('/api/launch/payment/readiness'),
      api('/api/launch/weekly'),api('/api/launch/backup/external'),
      api('/api/launch/morning'),api('/api/launch/trial-clients'),
      api('/api/products').catch(()=>({rows:[]}))]);
    if($11('lnBranch')&&!$11('lnBranch').innerHTML)
      $11('lnBranch').innerHTML=(me.branches||[]).map(b=>`<option value="${b.id}">${esc(b.name_ar)}</option>`).join('');
    $11('lnFirstDay').innerHTML=`<h4>أول يوم حقيقي — فرع واحد (${first.score.done}/${first.score.total})</h4>`+
      first.items.map(i=>lnLine(i.done,i.label,i.detail)).join('')+
      `<p class="hint">${esc(first.note||'')}</p>`;
    $11('lnWhatsapp').innerHTML=`<p class="status">واتساب الأعمال الرسمي: ${wa.official?.official_api_configured?'مهيأ ببيانات خادم':'غير مفعّل حياً — روابط wa.me والمحاكاة فقط'}</p>
      <p class="hint">قوالب ${wa.templates?.rows?.length??wa.rows?.length??0} · مرسل هذا الشهر ${wa.templates?.usage?.sent??wa.usage?.sent??0}/${wa.templates?.usage?.monthly_limit??wa.usage?.monthly_limit??100}
      · تكلفة تقديرية ${wa.templates?.usage?.estimated_cost_sar??wa.usage?.estimated_cost_sar??'غير مدخلة'} ر.س</p>`+
      (wa.steps||[]).map(s=>lnLine(s.done,s.label,s.needs||s.detail)).join('');
    $11('lnPayment').innerHTML=`<p class="status">Moyasar مدى وApple Pay: ${pay.active?'مفعّل':pay.configured?'مهيأ غير مفعّل':'غير مفعّل'} · وضع ${esc(pay.mode||'غير معروف')}</p>
      <p class="hint">${esc(pay.note||'')} Webhook: ${pay.has_webhook_secret?'سر موجود':'سر غير موجود'} (لا تُعرض القيم).</p>`;
    lnWeeklyText=weekly.text||'';
    $11('lnWeekly').innerHTML=`<p class="status">أسبوع ${esc(weekly.from)} إلى ${esc(weekly.to)}: مبيعات ${weekly.metrics?.sales_sar??'—'} ر.س · طلبات متجر ${weekly.metrics?.store_orders??'—'} · هدر ${weekly.metrics?.waste??'—'} · ربحية ${weekly.metrics?.profit_sar??'غير محسوبة (تكاليف ناقصة)'}</p>
      <pre class="hint" style="white-space:pre-wrap">${esc(lnWeeklyText)}</pre>
      <p class="hint">جدولة داخلية: ${weekly.schedule?.enabled?'مفعلة':'موقوفة'} ${esc(weekly.schedule?.day||'')} ${esc(weekly.schedule?.time||'')}</p>
      ${weekly.whatsapp_link?`<a href="${esc(weekly.whatsapp_link)}" target="_blank" rel="noopener">إرسال يدوي بواتساب</a>`:''}`;
    $11('lnBackup').innerHTML=`<p class="status">نسخ خارجي Drive: ${backup.configured?'مهيأ ببيانات خادم':'غير مربوط — ملف تصدير جاهز للتنزيل فقط'}</p>
      <p class="hint">${esc(backup.note||'')}</p>`+(backup.steps||[]).map(s=>lnLine(s.done,s.label,s.needs||s.detail)).join('');
    lnMorningText=morning.voice_text||morning.body||'';
    $11('lnMorning').innerHTML=`<p class="hint" style="white-space:pre-wrap">${esc(lnMorningText)}</p>
      <p class="hint">جدولة: ${morning.schedule?.enabled?'مفعلة':'موقوفة'} ${esc(morning.schedule?.time||'')} · الصوت من متصفحك اختيارياً.</p>`;
    $11('lnTrials').innerHTML=(trials.rows||[]).map(t=>`<div class="line"><div>
      <b>${esc(t.restaurant_name)} — ${esc(t.stage)} · باقة مقترحة ${t.plan_price_sar} ر.س</b>
      <small>${esc(t.activity||'')} · ${esc(t.city||'')} · عائق دفع: ${esc(t.payment_obstacle||'غير مسجل')} · متابعة ${esc(t.next_followup_at||'—')}</small>
      <small>${(t.followups||[]).slice(0,3).map(f=>esc(f.note)).join(' | ')}</small></div>
      <button type="button" onclick="lnFollowup(${t.id})">تسجيل متابعة</button></div>`).join('')
      ||'<p class="hint">لا عملاء تجريبيين مسجلين بعد. أضف أول مطعم تجريبي 14 يوماً من النموذج.</p>';
    if($11('lnProduct'))$11('lnProduct').innerHTML=(products.rows||[]).map(p=>
      `<option value="${p.id}">${esc(p.name)}${p.has_image?' ✓ صورة حقيقية':''}</option>`).join('');
    lnPreviewImage();
  }catch(e){ if($11('lnOut'))$11('lnOut').textContent=e.message; }
}
function lnPreviewImage(){
  const id=$11('lnProduct')?.value; if(!id||!$11('lnImagePreview'))return;
  $11('lnImagePreview').innerHTML=`<img src="/api/store/products/${id}/image" alt="صورة المنتج الحقيقية" style="max-width:180px;max-height:140px;border-radius:12px" onerror="this.outerHTML='<span class=hint>لا صورة حقيقية بعد — يظهر الرسم التوضيحي في المتجر</span>'">`;
}
window.lnFollowup=async id=>{
  const note=prompt('نتيجة المتابعة وعائق الدفع إن وجد:'); if(!note)return;
  await lnJson(`/api/launch/trial-clients/${id}/followup`,{note}); toast('سُجلت المتابعة'); loadLaunch(); };
document.addEventListener('DOMContentLoaded',()=>{
  const on=(id,fn)=>{if($11(id))$11(id).onclick=async()=>{try{await fn();}catch(e){toast(e.message);}};};
  on('lnLoad',loadLaunch);
  on('lnConfirmStore',async()=>{await lnJson('/api/launch/first-day/confirm',
    {branch_id:Number($11('lnBranch').value),store_confirmed:true});toast('سُجل تأكيد المتجر من جوالك');loadLaunch();});
  on('lnHaseem',async()=>{const r=await api('/api/launch/haseem');
    $11('lnHaseemOut').innerHTML=`<p class="status">حسيم: ${esc(r.status||'غير مفعّل')} · مسودة فواتير ${r.invoices?.length||0} · قيود ${r.journal?.length||0} · إجمالي ${r.total_sar??0} ر.س</p><p class="hint">${esc(r.note||'')}</p>`;});
  on('lnTrialAdd',async()=>{await lnJson('/api/launch/trial-clients',{
    restaurant_name:$11('lnTrialName').value,activity:$11('lnTrialActivity').value,city:$11('lnTrialCity').value,
    contact:$11('lnTrialContact').value,plan_code:$11('lnTrialPlan').value,
    payment_obstacle:$11('lnTrialObstacle').value,note:$11('lnTrialNote').value});
    toast('أُضيف عميل تجريبي 14 يوماً');loadLaunch();});
  on('lnImageUpload',async()=>{const f=$11('lnImageFile').files[0];if(!f)throw new Error('اختر صورة منتج حقيقية أولاً');
    const data=await pfFileBase64(f);
    await lnJson(`/api/launch/products/${$11('lnProduct').value}/image`,
      {filename:f.name,mime:f.type,data_base64:data});
    toast('رُفعت صورة المنتج الحقيقية');loadLaunch();});
  on('lnImageDelete',async()=>{await api(`/api/launch/products/${$11('lnProduct').value}/image`,{method:'DELETE'});
    toast('حُذفت الصورة؛ عاد الرسم التوضيحي');loadLaunch();});
  on('lnPayTest',async()=>{const r=await lnJson('/api/launch/payment/test',{});
    toast(r.note||'فحص جاهزية الدفع اكتمل دون خصم');loadLaunch();});
  on('lnWeeklyCopy',async()=>{await navigator.clipboard.writeText(lnWeeklyText);toast('نُسخ التقرير الأسبوعي');});
  on('lnBackupRun',async()=>{const r=await lnJson('/api/launch/backup/external/run',{});
    toast(r.uploaded?'رُفع النسخ إلى Drive':(r.note||'أُنشئ ملف تصدير جاهز؛ لم يُرفع لDrive'));loadLaunch();});
  on('lnMorningSpeak',async()=>{if(!('speechSynthesis' in window))throw new Error('متصفحك لا يدعم القراءة الصوتية');
    speechSynthesis.cancel();const u=new SpeechSynthesisUtterance(lnMorningText);u.lang='ar-SA';speechSynthesis.speak(u);});
  if($11('lnBranch'))$11('lnBranch').onchange=loadLaunch;
  if($11('lnProduct'))$11('lnProduct').onchange=lnPreviewImage;
  document.querySelectorAll('#tabs button').forEach(b=>b.addEventListener('click',()=>{
    if(b.dataset.tab==='platform')loadLaunch();}));
});
