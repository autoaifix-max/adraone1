'use strict';
/* ADRA modern-domain UI. */
const $10=id=>document.getElementById(id);
let mdInvoiceId=null;
const mdJson=(path,body)=>api(path,{method:'POST',body:JSON.stringify(body||{})});
function mdBranchOptions(){
  const opts=(me?.branches||[]).map(b=>`<option value="${b.id}">${esc(b.name_ar)}</option>`).join('');
  for(const id of ['mdBranch','mdStockBranch','mdLaborBranch'])if($10(id)&&!$10(id).innerHTML)$10(id).innerHTML=opts;
  if($10('mdLaborDate')&&!$10('mdLaborDate').value)$10('mdLaborDate').value=todayStr();
}
async function loadModern(){
  if(!$10('mdKds'))return;mdBranchOptions();
  try{
    const settings=await api('/api/settings').catch(()=>({}));
    const set=(id,v)=>{if($10(id))$10(id).value=v??'';};
    set('mdSetWaOrder',settings.whatsapp_order_enabled||'0');set('mdSetPhone',settings.phone_agent_enabled||'0');
    set('mdSetPhoneProvider',settings.phone_agent_provider||'');set('mdSetKds',settings.kds_enabled||'1');
    set('mdSetDeduct',settings.inventory_deduct_enabled||'1');set('mdSetAgentApi',settings.agent_api_enabled||'0');
    set('mdSetDynamic',settings.dynamic_pricing_enabled||'0');set('mdSetDynamicMax',settings.dynamic_max_discount_pct||20);
    set('mdSetMarketing',settings.customer_marketing_enabled||'0');
    set('mdSetCartReminder',settings.abandoned_cart_reminder_enabled||'0');
    set('mdSetIntegrations',settings.integrations_enabled||'0');
    const [phone,kds,conversations]=await Promise.all([
      api('/api/modern/phone/status'),api('/api/modern/kds'),api('/api/modern/conversations').catch(()=>({rows:[]}))]);
    $10('mdPhoneStatus').innerHTML=`<p class="status">وكيل الهاتف: ${phone.active?'مفعّل':'غير مفعّل حياً'}`
      +`${phone.provider?' · '+esc(phone.provider):''} · STT ${phone.stt_configured?'مهيأ':'غير مهيأ'} · TTS ${phone.tts_configured?'مهيأ':'غير مهيأ'}</p>
      <p class="hint">${esc(phone.note)}</p>`+
      conversations.rows.slice(0,5).map(c=>`<div class="line"><div><b>${esc(c.channel)} ${esc(c.phone)} — ${esc(c.state)}</b>
      <small>${esc(c.last_reply||'')}</small></div></div>`).join('');
    $10('mdKds').innerHTML=`<p class="status">KDS ${kds.enabled?'مفعّل':'موقوف'} · هدف ${kds.target_minutes} دقيقة ·
      انتظار ${kds.counts.queued} · تجهيز ${kds.counts.preparing} · جاهز ${kds.counts.ready} · متأخر ${kds.counts.late}</p>`+
      (kds.rows.map(t=>`<div class="line"><div><b>${esc(t.code)} — ${esc(t.station)} — أولوية ${t.priority}</b>
        <small>${esc(t.branch)} · ${esc(t.order_status)} · منذ ${t.elapsed_minutes} دقيقة${t.late?' · متأخر':''}
        · ${t.items.map(i=>esc(i.product_name)+' ×'+i.qty).join('، ')}</small></div>
        <span class="ops-actions"><button type="button" onclick="mdKdsAction(${t.id},'start')">بدء</button>
        <button type="button" onclick="mdKdsAction(${t.id},'ready')">جاهز</button>
        <button type="button" onclick="mdKdsAction(${t.id},'served')">إخفاء</button></span></div>`).join('')
      ||'<p class="hint">لا تذاكر مطبخ مفتوحة.</p>')+`<p class="hint">${esc(kds.note)}</p>`;
    if(!['owner','branch_manager','branch_supervisor'].includes(me?.role)){
      $10('mdInventory').innerHTML='<p class="hint">المخزون والعمالة والعروض والتكاملات للمدير/المشرف/الإدارة.</p>';return;
    }
    const [inventory,labor,offers,carts,realtime,integrations,products]=await Promise.all([
      api('/api/modern/inventory'),
      api('/api/modern/labor?date='+encodeURIComponent($10('mdLaborDate').value||todayStr())),
      api('/api/modern/dynamic-offers'),api('/api/modern/abandoned-carts'),
      api('/api/modern/realtime'),api('/api/modern/integrations'),
      api('/api/products').catch(()=>({rows:[]}))]);
    const productOpts=products.rows.map(p=>`<option value="${p.id}">${esc(p.name)}</option>`).join('');
    const ingredientOpts=inventory.ingredients.map(i=>`<option value="${i.id}">${esc(i.name)} (${esc(i.unit)})</option>`).join('');
    if($10('mdRecipeProduct'))$10('mdRecipeProduct').innerHTML=productOpts;
    if($10('mdRecipeIngredient'))$10('mdRecipeIngredient').innerHTML=ingredientOpts;
    if($10('mdStockIngredient'))$10('mdStockIngredient').innerHTML=ingredientOpts;
    $10('mdInventory').innerHTML=`<p class="hint">${esc(inventory.note)}</p>
      <h5>مخزون مكونات</h5>`+(inventory.stock.map(s=>`<div class="line"><div>
        <b>${esc(s.ingredient)} — ${esc(s.branch)}: ${s.qty} ${esc(s.unit)}${s.low?' ⚠ منخفض':''}</b>
        <small>حد إعادة طلب ${s.reorder_point}</small></div></div>`).join('')||'<p class="hint">لا مخزون مكونات مدخل.</p>')+
      '<h5>وصفات وتكلفة</h5>'+(inventory.recipes.map(r=>`<div class="line"><div><b>${esc(r.product)}</b>
        <small>${r.lines.map(l=>esc(l.ingredient)+' '+l.qty+' '+esc(l.ingredient_unit)).join('، ')}
        · تكلفة وصفة ${r.cost_known?r.cost+' ر.س':'غير مكتملة'} · هامش ${r.margin_sar??'غير محسوب'}</small></div></div>`).join('')
        ||'<p class="hint">لا وصفات مدخلة.</p>')+
      '<h5>طلبات شراء مقترحة</h5>'+inventory.purchase_orders.slice(0,5).map(p=>
        `<div class="line"><div><b>#${p.id} ${esc(p.status)} — ${p.total_sar??'تكلفة غير مكتملة'} ر.س</b>
        <small>${p.lines.map(l=>esc(l.ingredient)+' '+l.suggested_qty+' '+esc(l.unit)).join('، ')}</small></div>
        ${p.status==='proposed'?`<span><button type="button" onclick="mdPurchaseDecide(${p.id},true)">اعتماد</button>
        <button type="button" onclick="mdPurchaseDecide(${p.id},false)">رفض</button></span>`:''}</div>`).join('')+
      '<h5>فواتير مورد</h5>'+inventory.supplier_invoices.slice(0,5).map(i=>
        `<div class="line"><div><b>#${i.id} ${esc(i.status)} — ${esc(i.supplier||'مورد غير مذكور')}</b>
        <small>${i.rows.map(r=>esc(r.ingredient)+' ×'+r.qty).join('، ')} ${esc(i.note||'')}</small></div></div>`).join('');
    $10('mdLabor').innerHTML=`<p class="status">مبيعات ${labor.sales_sar} ر.س · تكلفة عمالة ${labor.labor_cost_sar??'غير محسوبة'}
      · نسبة ${labor.labor_pct??'—'}% · هدف ${labor.target_pct??'غير مدخل'}%</p><p class="hint">${esc(labor.note)}</p>`+
      (labor.shifts.map(s=>`<div class="line"><div><b>${esc(s.staff_name)} — ${esc(s.branch)} ${esc(s.start_time)}–${esc(s.end_time)}</b>
        <small>${esc(s.status)} · ${s.hours} ساعة · تكلفة/ساعة ${s.hourly_cost??'غير مدخلة'}</small></div>
        ${s.status==='draft'?`<span><button type="button" onclick="mdLaborDecide(${s.id},true)">اعتماد مدير</button>
        <button type="button" onclick="mdLaborDecide(${s.id},false)">رفض</button></span>`:''}</div>`).join('')
      ||'<p class="hint">لا ورديات لهذا التاريخ.</p>')+
      labor.attendance.slice(0,5).map(a=>`<p class="hint">حضور ${esc(a.staff_name||'')} ${esc(a.clock_in_at)}${a.clock_out_at?' ← '+esc(a.clock_out_at):' (مفتوح)'}</p>`).join('');
    if(me.role==='owner'){
      const keys=await api('/api/modern/api-keys');
      $10('mdApiKeys').innerHTML=`<p class="status">API الوكلاء ${keys.enabled?'مفعّل':'موقوف'} ·
        منيو ${esc(keys.menu_path)} · توثيق ${esc(keys.docs_path)}</p>`+
        keys.rows.map(k=>`<div class="line"><div><b>${esc(k.name)} — ${esc(k.prefix)}…</b>
          <small>${k.scopes.map(esc).join('، ')} · ${k.active?'نشط':'ملغي'} · آخر استخدام ${esc(k.last_used_at||'—')}</small></div>
          ${k.active?`<button type="button" onclick="mdRevokeKey(${k.id})">إلغاء</button>`:''}</div>`).join('');
    }else $10('mdApiKeys').innerHTML='<p class="hint">مفاتيح API للإدارة العليا.</p>';
    $10('mdOffers').innerHTML=`<p class="status">عروض ديناميكية ${offers.enabled?'مفعلة باعتماد':'موقوفة'} ·
      حد خصم ${offers.max_discount_pct}% · حد هامش ${offers.min_margin_pct}%</p><p class="hint">${esc(offers.note)}</p>`+
      offers.rows.map(o=>`<div class="line"><div><b>${esc(o.title)} — خصم ${o.discount_value}%</b>
        <small>سعر أساسي ${o.base_price} ← مقترح ${o.proposed_price} · ${esc(o.reason||'')} · ${esc(o.status)}</small></div>
        ${o.status==='proposed'&&me.role==='owner'?`<span><button type="button" onclick="mdOfferDecide(${o.id},true)">اعتماد ككوبون</button>
        <button type="button" onclick="mdOfferDecide(${o.id},false)">رفض</button></span>`:''}</div>`).join('');
    $10('mdCarts').innerHTML=carts.rows.map(c=>`<div class="line"><div>
      <b>${esc(c.phone)} — ${c.total_sar??'إجمالي غير مكتمل'} ر.س — ${esc(c.status)}</b>
      <small>موافقة تذكير: ${c.consent?'نعم':'لا'} · مصدر ${esc(c.source)}</small></div>
      <button type="button" onclick="mdRemindCart(${c.id})">تذكير/رابط موسوم</button></div>`).join('')
      ||'<p class="hint">لا سلال متروكة مسجلة.</p>';
    $10('mdRealtime').innerHTML=`<div class="grid">
      <div class="kpi"><b>مبيعات اليوم ${realtime.today.sales_sar} ر.س</b><small>طلبات ${realtime.today.order_sales_sar} · كاشير ${realtime.today.pos_sales_sar} · تغير ${realtime.sales_change_pct??'—'}%</small></div>
      <div class="kpi"><b>هدر ${realtime.today.waste} (${realtime.today.waste_pct??'—'}%)</b><small>تغير ${realtime.waste_change_pct??'—'}%</small></div>
      <div class="kpi"><b>عمالة ${realtime.labor.cost_sar??'غير محسوبة'} ر.س</b><small>نسبة ${realtime.labor.pct??'—'}%</small></div>
      <div class="kpi"><b>توصيل متأخر ${realtime.delivery.late}</b><small>متوسط ${realtime.delivery.avg_minutes??'—'} دقيقة</small></div>
      <div class="kpi"><b>ربحية متوقعة ${realtime.expected_profit_sar??'غير محسوبة'}</b><small>${esc(realtime.profit_note)}</small></div></div>`+
      realtime.deviations.map(d=>`<p class="error">تنبيه انحراف: ${esc(d.title)}</p>`).join('');
    $10('mdIntegrations').innerHTML=`<p class="hint">${esc(integrations.note)}</p>`+
      integrations.rows.map(r=>`<div class="line"><div><b>${esc(r.name)} — ${esc(r.kind)} — ${esc(r.status)}</b>
        <small>بيانات اعتماد خادم: ${r.configured?'موجودة':'غير موجودة'} · ${esc(r.env_names.api_key)} / ${esc(r.env_names.webhook_secret)}</small></div>
        ${!integrations.blocked_for_durat&&me.role==='owner'?`<span>
        <button type="button" onclick="mdIntegration('${r.kind}','${r.provider}','active')">تفعيل إن توفرت البيانات</button>
        <button type="button" onclick="mdIntegration('${r.kind}','${r.provider}','inactive')">إيقاف</button></span>`:''}</div>`).join('');
  }catch(e){if($10('mdOut'))$10('mdOut').textContent=e.message;}
}
window.mdKdsAction=async(id,action)=>{try{const r=await mdJson('/api/modern/kds/action',{ticket_id:id,action});
  toast('KDS: '+r.order.code+' '+r.order.status_ar);loadModern();}catch(e){toast(e.message);}};
window.mdPurchaseDecide=async(id,approve)=>{try{await mdJson('/api/modern/purchase/decide',{id,approve});loadModern();}catch(e){toast(e.message);}};
window.mdLaborDecide=async(id,approve)=>{try{await mdJson('/api/modern/labor/decide',{id,approve});loadModern();}catch(e){toast(e.message);}};
window.mdRevokeKey=async id=>{try{await api('/api/modern/api-keys/'+id,{method:'DELETE'});loadModern();}catch(e){toast(e.message);}};
window.mdOfferDecide=async(id,approve)=>{try{const r=await mdJson('/api/modern/dynamic-offers/decide',{id,approve});
  toast(r.coupon_code?'اعتُمد كوبون '+r.coupon_code:'تم');loadModern();}catch(e){toast(e.message);}};
window.mdRemindCart=async id=>{try{const r=await mdJson('/api/modern/abandoned-carts/'+id+'/remind');
  $10('mdOut').innerHTML=esc(r.sent?'أُرسل التذكير':(r.note||r.reason))+
    (r.wa_me_link?` <a href="${r.wa_me_link}" target="_blank" rel="noopener">رابط يدوي</a>`:'');loadModern();
}catch(e){toast(e.message);}};
window.mdIntegration=async(kind,provider,status)=>{try{
  await mdJson('/api/modern/integrations',{kind,provider,status});loadModern();}catch(e){toast(e.message);}};
if($10('mdLoad'))$10('mdLoad').onclick=loadModern;
const mdConversation=async path=>{try{
  const r=await mdJson(path,{phone:$10('mdPhone').value,name:$10('mdName').value||null,
    branch_id:Number($10('mdBranch').value),text:$10('mdMessage').value});
  $10('mdConversation').innerHTML=`<p class="status">${esc(r.reply).replace(/\n/g,'<br>')}</p>
    <p class="hint">الحالة ${esc(r.state)}${r.handoff?' · حُوّل لموظف':''}
    ${r.delivery?.note?' · '+esc(r.delivery.note):''}
    ${r.delivery?.wa_me_link?` · <a href="${r.delivery.wa_me_link}" target="_blank" rel="noopener">رابط wa.me موسوم</a>`:''}
    ${r.phone_agent?' · '+esc(r.phone_agent.note):''}</p>`;
  loadModern();
}catch(e){toast(e.message);}};
if($10('mdWaSim'))$10('mdWaSim').onclick=()=>mdConversation('/api/modern/conversation/simulate');
if($10('mdPhoneSim'))$10('mdPhoneSim').onclick=()=>mdConversation('/api/modern/phone/simulate');
if($10('mdVoice'))$10('mdVoice').onclick=()=>{
  const Rec=window.SpeechRecognition||window.webkitSpeechRecognition;
  if(!Rec)return toast('المتصفح لا يدعم الإملاء الصوتي؛ اكتب النص أو فعّل STT في الخادم');
  const rec=new Rec();rec.lang='ar-SA';rec.interimResults=false;
  rec.onresult=e=>{$10('mdMessage').value=e.results[0][0].transcript;toast('فُرّغ الصوت من المتصفح؛ راجعه قبل الإرسال');};
  rec.onerror=e=>toast('تعذر الإملاء: '+e.error);rec.start();};
if($10('mdIngredientSave'))$10('mdIngredientSave').onclick=async()=>{try{
  await mdJson('/api/modern/ingredients',{name:$10('mdIngredient').value,unit:$10('mdIngredientUnit').value,
    unit_cost:$10('mdIngredientCost').value||null,supplier:$10('mdSupplier').value});loadModern();
}catch(e){toast(e.message);}};
if($10('mdRecipeSave'))$10('mdRecipeSave').onclick=async()=>{try{
  await mdJson('/api/modern/recipe',{product_id:Number($10('mdRecipeProduct').value),lines:[{
    ingredient_id:Number($10('mdRecipeIngredient').value),qty:Number($10('mdRecipeQty').value),
    waste_pct:Number($10('mdRecipeWaste').value||0)}]});loadModern();
}catch(e){toast(e.message);}};
if($10('mdStockAdjust'))$10('mdStockAdjust').onclick=async()=>{try{
  await mdJson('/api/modern/stock/adjust',{branch_id:Number($10('mdStockBranch').value),
    ingredient_id:Number($10('mdStockIngredient').value),qty_delta:Number($10('mdStockDelta').value),
    reorder_point:Number($10('mdReorder').value||0)});loadModern();
}catch(e){toast(e.message);}};
if($10('mdPurchase'))$10('mdPurchase').onclick=async()=>{try{
  const r=await mdJson('/api/modern/purchase/propose',{branch_id:Number($10('mdStockBranch').value)});
  toast(r.note);loadModern();}catch(e){toast(e.message);}};
if($10('mdInvoiceImport'))$10('mdInvoiceImport').onclick=async()=>{try{
  const r=await mdJson('/api/modern/supplier-invoice',{branch_id:Number($10('mdStockBranch').value),
    supplier:$10('mdSupplier').value,text:$10('mdInvoiceText').value});
  mdInvoiceId=r.id;toast(r.note);loadModern();}catch(e){toast(e.message);}};
if($10('mdInvoiceApply'))$10('mdInvoiceApply').onclick=async()=>{try{
  if(!mdInvoiceId)return toast('استورد فاتورة أولاً');
  await mdJson('/api/modern/supplier-invoice/apply',{id:mdInvoiceId,branch_id:Number($10('mdStockBranch').value)});
  loadModern();}catch(e){toast(e.message);}};
if($10('mdLaborForecast'))$10('mdLaborForecast').onclick=async()=>{try{
  const r=await api(`/api/modern/labor/forecast?branch_id=${$10('mdLaborBranch').value}&date=${$10('mdLaborDate').value}`);
  $10('mdLabor').innerHTML=`<p class="status">توقع مبيعات ${r.expected_sales_sar} ر.س — ${esc(r.basis)}</p>`+
    r.hours.filter(h=>h.expected_orders>0).map(h=>`<p>${h.hour}:00 — طلبات متوقعة ${h.expected_orders} · موظفون ${h.recommended_staff}</p>`).join('')+
    `<p class="hint">${esc(r.note)}</p>`;
}catch(e){toast(e.message);}};
if($10('mdLaborDraft'))$10('mdLaborDraft').onclick=async()=>{try{
  const r=await mdJson('/api/modern/labor/draft',{branch_id:Number($10('mdLaborBranch').value),date:$10('mdLaborDate').value});
  toast(r.note);loadModern();}catch(e){toast(e.message);}};
if($10('mdClockIn'))$10('mdClockIn').onclick=async()=>{try{await mdJson('/api/modern/attendance',{action:'in'});loadModern();}catch(e){toast(e.message);}};
if($10('mdClockOut'))$10('mdClockOut').onclick=async()=>{try{await mdJson('/api/modern/attendance',{action:'out'});loadModern();}catch(e){toast(e.message);}};
if($10('mdApiKeyCreate'))$10('mdApiKeyCreate').onclick=async()=>{try{
  const r=await mdJson('/api/modern/api-keys',{name:$10('mdApiKeyName').value});
  $10('mdApiKeys').innerHTML=`<p class="error">انسخ المفتاح الآن؛ يظهر مرة واحدة:</p><p dir="ltr">${esc(r.api_key)}</p><p class="hint">${esc(r.note)}</p>`;
}catch(e){toast(e.message);}};
if($10('mdOffersPropose'))$10('mdOffersPropose').onclick=async()=>{try{
  const r=await mdJson('/api/modern/dynamic-offers/propose');toast('مقترحات جديدة: '+r.created);loadModern();
}catch(e){toast(e.message);}};
if($10('mdSaveSettings'))$10('mdSaveSettings').onclick=async()=>{try{
  await api('/api/settings',{method:'PUT',body:JSON.stringify({
    whatsapp_order_enabled:$10('mdSetWaOrder').value,phone_agent_enabled:$10('mdSetPhone').value,
    phone_agent_provider:$10('mdSetPhoneProvider').value,kds_enabled:$10('mdSetKds').value,
    inventory_deduct_enabled:$10('mdSetDeduct').value,agent_api_enabled:$10('mdSetAgentApi').value,
    dynamic_pricing_enabled:$10('mdSetDynamic').value,dynamic_max_discount_pct:$10('mdSetDynamicMax').value,
    customer_marketing_enabled:$10('mdSetMarketing').value,
    abandoned_cart_reminder_enabled:$10('mdSetCartReminder').value,
    integrations_enabled:$10('mdSetIntegrations').value})});
  toast('حُفظت تفعيلات المجال الحديث');loadModern();
}catch(e){toast(e.message);}};
document.querySelectorAll('#tabs button').forEach(b=>b.addEventListener('click',()=>{
  if(b.dataset.tab==='modern')loadModern();}));
