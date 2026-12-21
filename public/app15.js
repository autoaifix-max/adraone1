'use strict';
/* Owner-priority ops: closing money, lab app, purchasing app. */
const $15=id=>document.getElementById(id);
const money15=n=>`${Number(n||0).toLocaleString('ar-SA',{maximumFractionDigits:2})} ر.س`;
const file15=async input=>{const f=input?.files?.[0];if(!f)return {};
  const b64=await new Promise((res,rej)=>{const r=new FileReader();r.onload=()=>res(String(r.result).split(',')[1]);r.onerror=rej;r.readAsDataURL(f);});
  return {receipt_filename:f.name,receipt_mime:f.type,receipt_data_base64:b64};};

/* ---- closing cash/card/expenses ---- */
window.renderClosingFinancials=d=>{
  if(!d||!$15('finSummary'))return;
  const f=d.financials||{};
  $15('finCash').value=f.cash_sales??0;$15('finCard').value=f.card_sales??0;
  $15('finOther').value=f.other_sales??0;$15('finVarianceNote').value=f.variance_note||'';
  const rec=d.recorded_sales||{};
  $15('finSummary').innerHTML=`<div class="line"><div><b>المسجل بالنظام: كاش متوقع ${money15(rec.cash)} · شبكة ${money15(rec.card)}${rec.other?' · أخرى '+money15(rec.other):''} · الإجمالي ${money15(rec.total)}</b>
    <small>طلبات مسلّمة ${rec.orders_count||0} + مبيعات كاشير ${rec.pos_count||0}. ${esc(rec.note||'')}</small>
    <small>المدخل ${money15(d.entered_sales)} · فرق الإجمالي ${d.variance??'—'} · فرق الكاش ${d.cash_variance??'—'} · فرق الشبكة ${d.card_variance??'—'} ر.س</small>
    <small>المصروفات ${money15(d.expenses_total)} · الصافي بعد المصروفات ${d.net??'—'} ر.س · صافي الكاش ${d.cash_net??'—'} ر.س</small></div><span></span></div>`
    +(d.categories?.length?`<div class="scroll"><table><tr><th>الفئة</th><th>متاح</th><th>مباع</th><th>هدر شامل</th><th>مكسور</th><th>متبقٍ</th></tr>
      ${d.categories.map(c=>`<tr><td><b>${esc(c.category)}</b></td><td>${c.available}</td><td>${c.sold}</td><td>${c.waste}</td><td>${c.broken}</td><td>${c.remaining}</td></tr>`).join('')}</table></div>`:'');
  $15('expList').innerHTML=d.expenses?.length?d.expenses.map(e=>`<div class="line"><div><b>${esc(e.category)} — ${money15(e.amount)}</b>
    <small>${esc(e.reason)} · ${{cash:'كاش',card:'شبكة',bank:'بنك'}[e.payment_method]||e.payment_method}${e.source_type?' · مرتبط بمشتريات':''}</small></div>
    <span>${e.has_receipt?`<a href="/api/day-expenses/${e.id}/receipt" target="_blank" rel="noopener"><button type="button">الإيصال</button></a>`:''}
    <button type="button" data-exp-del="${e.id}">حذف</button></span></div>`).join(''):'<p>لا مصروفات مدخلة اليوم.</p>';
  document.querySelectorAll('[data-exp-del]').forEach(b=>b.onclick=async()=>{try{
    renderClosingFinancials(await api(`/api/branches/${branchId()}/day/expenses/${b.dataset.expDel}?date=${date()}`,{method:'DELETE'}));
  }catch(e){alert(e.message);}});
  $15('ownerClosingText').textContent=d.report_text||'';
  const wa=$15('ownerWaLink'); if(d.owner_whatsapp_link){wa.href=d.owner_whatsapp_link;wa.hidden=false;}else wa.hidden=true;
};
async function loadClosingFinancials(){ if(!branchId())return;
  renderClosingFinancials(await api(`/api/branches/${branchId()}/day/financials?date=${date()}`)); }
if($15('finSave'))$15('finSave').onclick=async()=>{try{
  renderClosingFinancials(await api(`/api/branches/${branchId()}/day/financials`,{method:'POST',body:JSON.stringify({
    date:date(),cash_sales:Number($15('finCash').value||0),card_sales:Number($15('finCard').value||0),
    other_sales:Number($15('finOther').value||0),variance_note:$15('finVarianceNote').value||null})}));
  toast('حُفظت مبيعات الكاش والشبكة ورُوجع الفرق');
}catch(e){alert(e.message);}};
if($15('finRefresh'))$15('finRefresh').onclick=()=>loadClosingFinancials().catch(e=>alert(e.message));
if($15('expAdd'))$15('expAdd').onclick=async()=>{try{
  renderClosingFinancials(await api(`/api/branches/${branchId()}/day/expenses`,{method:'POST',body:JSON.stringify({
    date:date(),category:$15('expCategory').value,amount:Number($15('expAmount').value||0),
    reason:$15('expReason').value,payment_method:$15('expMethod').value,...await file15($15('expReceipt'))})}));
  $15('expCategory').value='';$15('expAmount').value='';$15('expReason').value='';$15('expReceipt').value='';
  toast('أُضيف المصروف للإغلاق');
}catch(e){alert(e.message);}};
if($15('notifyOwnerBtn'))$15('notifyOwnerBtn').onclick=async()=>{try{
  const d=await api(`/api/branches/${branchId()}/day/notify-owner`,{method:'POST',body:JSON.stringify({date:date(),force:true})});
  renderClosingFinancials(d);
  toast(d.whatsapp?.sent?'أُرسل الإغلاق للمالك داخل النظام وواتساب الرسمي':'أُرسل الإغلاق للمالك داخل النظام؛ واتساب اليدوي جاهز إن ظهر رابطه');
}catch(e){alert(e.message);}};
document.addEventListener('click',e=>{
  if(e.target.closest('[data-tab="day"]'))setTimeout(()=>loadClosingFinancials().catch(()=>{}),80);
  if(e.target.closest('[data-tab="labapp"]'))setTimeout(()=>loadLabApp().catch(err=>{$15('labOut').textContent=err.message;}),80);
  if(e.target.closest('[data-tab="purchases"]'))setTimeout(()=>loadPurchases().catch(err=>{$15('purOut').textContent=err.message;}),80);
});
if($15('branchSel'))$15('branchSel').addEventListener('change',()=>setTimeout(()=>loadClosingFinancials().catch(()=>{}),100));
if($15('dateSel'))$15('dateSel').addEventListener('change',()=>setTimeout(()=>loadClosingFinancials().catch(()=>{}),100));

/* ---- lab app ---- */
let labState=null;
async function loadLabApp(){
  if($15('labDate')&&!$15('labDate').value)$15('labDate').value=todayStr();
  const d=await api(`/api/lab/board?date=${$15('labDate').value||todayStr()}`);
  labState=d;
  const current=$15('labSel').value;
  $15('labSel').innerHTML=d.labs.map(x=>`<option value="${esc(x.lab.lab_key)}">${esc(x.lab.name_ar)}</option>`).join('');
  if(current&&d.labs.some(x=>x.lab.lab_key===current))$15('labSel').value=current;
  renderLabApp();
}
function labCurrent(){return labState?.labs.find(x=>x.lab.lab_key===$15('labSel').value)||labState?.labs[0];}
function renderLabApp(){
  const x=labCurrent(); if(!x){$15('labOut').innerHTML='<p>لا معمل مسند لحسابك.</p>';return;}
  const prod=new Map(x.production.map(p=>[p.product_id,p.qty_produced]));
  $15('labOut').innerHTML=`
    <div class="line"><div><b>${esc(x.lab.name_ar)} — ${esc(labState.date)}</b>
    <small>إنتاج مسجل ${x.totals.produced} · خرج للفروع ${x.totals.dispatched} · أكدت الفروع استلام ${x.totals.received}</small></div><span></span></div>
    <p class="hint">${esc(labState.note||'المعمل لورق العنب والملفوف والمحاشي فقط.')}</p><h4>إنتاج اليوم — ورق عنب وملفوف ومحاشي فقط</h4>
    ${labState.products.map(p=>`<div class="line"><div><b>${esc(p.name)}</b><small>${esc(p.category)} · ${esc(p.unit)}</small></div>
      <input type="number" min="0" step="any" inputmode="decimal" data-lab-prod="${p.id}" value="${prod.get(p.id)??0}" style="width:110px"></div>`).join('')}
    <button id="labProdSave" class="big" type="button">حفظ إنتاج اليوم</button>
    <h4>خروج جديد من المعمل لفرع — ورق عنب وملفوف ومحاشي فقط</h4>
    <div class="row wrap"><label>الفرع<select id="labDispatchBranch">${x.branches.map(b=>`<option value="${b.id}">${esc(b.city)} — ${esc(b.name_ar)}</option>`).join('')}</select></label>
    <label>السائق<input id="labDriver" placeholder="اسم السائق"></label>
    <label>المستلم<input id="labReceiver" placeholder="اسم المستلم بالفرع"></label>
    <label>ملاحظة<input id="labDispatchNote" placeholder="اختياري"></label></div>
    ${labState.products.map(p=>`<div class="line"><div><b>${esc(p.name)}</b><small>كم خرج للفرع؟</small></div>
      <input type="number" min="0" step="any" inputmode="decimal" data-lab-dispatch="${p.id}" value="0" style="width:110px"></div>`).join('')}
    <button id="labDispatchBtn" class="big" type="button">تسجيل الخروج وإرساله للفرع للتأكيد</button>
    <h4>خرج اليوم لكل فرع</h4>
    ${x.dispatched_by_branch.map(b=>`<div class="line"><div><b>${esc(b.city)} — ${esc(b.branch)}</b>
      <small>إرساليات ${b.orders} · خرج ${b.dispatched} · مؤكد الاستلام ${b.received} · فرق ${b.dispatched-b.received}</small></div><span></span></div>`).join('')}
    <h4>طلبات وإرساليات اليوم</h4>
    ${x.orders.length?x.orders.map(o=>`<div class="line"><div><b>${esc(o.code)} — ${esc(o.branch)}</b> <span class="badge">${esc(o.status)}</span>
      <small>${o.dispatched_at?'خرج '+esc(o.dispatched_at):'لم يخرج بعد'}${o.driver_name?' · سائق '+esc(o.driver_name):''}${o.receiver_name?' · مستلم '+esc(o.receiver_name):''}</small>
      <small>${o.items.map(i=>`${esc(i.product_name)}: مطلوب ${i.qty_requested}، خرج ${i.qty_dispatched??'—'}، استلم ${i.qty_received??'—'}${i.difference!==null?'، فرق '+i.difference:''}`).join('؛ ')}</small></div>
      <span>${o.status==='requested'?`<button type="button" data-lab-trans="${o.id}" data-status="preparing">بدء التجهيز</button>`:''}
      ${['requested','preparing'].includes(o.status)?`<button type="button" data-lab-trans="${o.id}" data-status="dispatched">خرج من المعمل</button>
      <button type="button" data-lab-trans="${o.id}" data-status="cancelled">إلغاء</button>`:''}</span></div>`).join(''):'<p>لا خروج أو طلبات لهذا المعمل في التاريخ.</p>'}`;
  $15('labProdSave').onclick=async()=>{try{
    labState=await api('/api/lab/production',{method:'POST',body:JSON.stringify({lab_key:x.lab.lab_key,date:labState.date,
      lines:[...document.querySelectorAll('[data-lab-prod]')].map(i=>({product_id:Number(i.dataset.labProd),qty_produced:Number(i.value||0)}))})});
    renderLabApp();toast('حُفظ إنتاج المعمل');
  }catch(e){alert(e.message);}};
  $15('labDispatchBtn').onclick=async()=>{try{
    const items=[...document.querySelectorAll('[data-lab-dispatch]')].map(i=>({product_id:Number(i.dataset.labDispatch),qty_dispatched:Number(i.value||0)})).filter(i=>i.qty_dispatched>0);
    labState=await api('/api/lab/dispatch',{method:'POST',body:JSON.stringify({lab_key:x.lab.lab_key,
      branch_id:Number($15('labDispatchBranch').value),date:labState.date,driver_name:$15('labDriver').value||null,
      receiver_name:$15('labReceiver').value||null,note:$15('labDispatchNote').value||null,items})});
    renderLabApp();toast('سُجل خروج المعمل وبانتظار تأكيد الفرع');
  }catch(e){alert(e.message);}};
  document.querySelectorAll('[data-lab-trans]').forEach(b=>b.onclick=async()=>{try{
    await api(`/api/factory-orders/${b.dataset.labTrans}/transition`,{method:'POST',body:JSON.stringify({
      status:b.dataset.status,date:labState.date,driver_name:prompt('اسم السائق (اختياري)')||null,
      receiver_name:prompt('اسم المستلم بالفرع (اختياري)')||null})});
    await loadLabApp();
  }catch(e){alert(e.message);}});
}
if($15('labLoad'))$15('labLoad').onclick=()=>loadLabApp().catch(e=>alert(e.message));
if($15('labSel'))$15('labSel').onchange=renderLabApp;

/* ---- purchasing app ---- */
let purState=null;
const purStatus={draft:'مسودة',proposed:'مقترح بانتظار المالك',pending_approval:'بانتظار اعتماد المالك',
  approved:'معتمد',rejected:'مرفوض',ordered:'مطلوب من المورد',partially_received:'مستلم جزئياً',received:'مستلم',cancelled:'ملغي'};
async function loadPurchases(){ purState=await api('/api/purchases/board'); renderPurchases(); }
function renderPurchases(){
  const d=purState; if(!d)return;
  const badge=$15('navbadge-purchases'); if(badge){badge.hidden=!d.summary.pending_approval;badge.textContent=d.summary.pending_approval||'';}
  $15('purOut').innerHTML=`
    <p class="hint">${esc(d.note)}</p>
    <div class="line"><div><b>بانتظار اعتماد المالك ${d.summary.pending_approval} · قيد التنفيذ ${d.summary.approved} · مواد منخفضة ${d.summary.low_stock}</b>
    <small>قيمة طلبات غير مدفوعة ${money15(d.summary.unpaid_total)} — تسجيل فقط، لا دفع تلقائي.</small></div><span></span></div>
    <h4>طلب شراء جديد</h4>
    <div class="row wrap">
      <label>المورد<select id="purSupplier"><option value="">مورد جديد بالأسفل</option>${d.suppliers.map(s=>`<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></label>
      <label>مورد جديد<input id="purSupplierNew" placeholder="اسم المورد"></label>
      <label>جوال المورد<input id="purSupplierPhone" inputmode="tel"></label>
      <label>الوجهة<select id="purDestType"><option value="branch">فرع</option><option value="lab">معمل</option></select></label>
      <label>الفرع<select id="purBranch">${d.branches.map(b=>`<option value="${b.id}">${esc(b.city)} — ${esc(b.name_ar)}</option>`).join('')}</select></label>
      <label>المعمل<select id="purLab">${d.labs.map(l=>`<option value="${esc(l.lab_key)}">${esc(l.name_ar)}</option>`).join('')}</select></label>
      <label>تاريخ الحاجة<input id="purNeeded" type="date" value="${todayStr()}"></label>
      <label>ملاحظة<input id="purNote"></label>
    </div>
    <div id="purLines"></div>
    <div class="row wrap"><button id="purAddLine" type="button">+ صنف</button>
    <button id="purCreate" class="big" type="button">إرسال طلب الشراء لاعتماد المالك</button></div>
    <h4>طلبات الشراء</h4>
    ${d.orders.length?d.orders.map(o=>`<div class="line"><div><b>${esc(o.code||('طلب '+o.id))} — ${esc(o.supplier||'مورد')}</b>
      <span class="badge">${esc(purStatus[o.status]||o.status)}</span>
      <small>${esc(o.destination_label||o.lab_key||('فرع '+o.branch_id))} · ${money15(o.total_sar)} · دفع: ${o.payment_status==='paid'?'مدفوع مسجل':'غير مدفوع'}${o.invoice_no?' · فاتورة '+esc(o.invoice_no):''}</small>
      <small>${o.items.map(i=>`${esc(i.ingredient_name)} ${i.qty_received||0}/${i.qty_ordered} ${esc(i.unit)} × ${money15(i.unit_price)}`).join('؛ ')}</small>
      ${['approved','ordered','partially_received'].includes(o.status)?`<span class="row wrap">
        ${o.items.map(i=>`<label>${esc(i.ingredient_name)} مستلم الآن<input type="number" min="0" step="any" data-pur-recv="${o.id}:${i.id}" value="${Math.max(0,Number(i.qty_ordered)-Number(i.qty_received||0))}" style="width:90px"></label>`).join('')}
        <label>رقم الفاتورة<input id="purInvNo${o.id}"></label>
        <label>إجمالي الفاتورة<input id="purInvTotal${o.id}" type="number" min="0" step="0.01"></label>
        <label>ملف الفاتورة<input id="purInvFile${o.id}" type="file" accept="image/png,image/jpeg,image/webp,application/pdf"></label>
        <label>الدفع<select id="purPay${o.id}"><option value="unpaid">غير مدفوع</option><option value="paid">مدفوع</option></select></label>
        <label>طريقة الدفع<select id="purPayMethod${o.id}"><option value="cash">كاش</option><option value="card">شبكة</option><option value="bank">بنك</option></select></label>
      </span>`:''}</div>
      <span>${['proposed','pending_approval','draft'].includes(o.status)&&me?.role==='owner'?`<button type="button" data-pur-decide="${o.id}" data-approve="1">اعتماد المالك</button><button type="button" data-pur-decide="${o.id}" data-approve="0">رفض</button>`:''}
      ${o.status==='approved'?`<button type="button" data-pur-action="${o.id}" data-action="ordered">طُلب من المورد</button>`:''}
      ${['approved','ordered','partially_received'].includes(o.status)?`<button type="button" data-pur-receive="${o.id}">تسجيل الاستلام والفاتورة</button>`:''}
      ${!['received','partially_received','cancelled','rejected'].includes(o.status)?`<button type="button" data-pur-action="${o.id}" data-action="cancel">إلغاء</button>`:''}</span></div>`).join(''):'<p>لا طلبات شراء بعد.</p>'}
    <h4>مخزون المواد</h4>
    ${d.material_stock.length?`<div class="scroll"><table><tr><th>المكان</th><th>المادة</th><th>الكمية</th><th>حد إعادة الطلب</th><th>الحالة</th></tr>
      ${d.material_stock.map(s=>`<tr><td>${esc(s.location_label)}</td><td>${esc(s.ingredient)}</td><td>${s.qty} ${esc(s.unit)}</td><td>${s.reorder_point}</td><td>${s.low?'منخفض':'متوفر'}</td></tr>`).join('')}</table></div>`:'<p>لا مخزون مواد مستلم بعد.</p>'}
    <h4>فواتير الموردين</h4>
    ${d.supplier_invoices.length?d.supplier_invoices.map(i=>`<div class="line"><div><b>${esc(i.supplier||'مورد')} — ${esc(i.invoice_no||'بلا رقم')}</b>
      <small>${i.total_sar!==null&&i.total_sar!==undefined?money15(i.total_sar):''} · ${esc(i.status||'')}</small></div>
      <span>${i.has_file?`<a href="/api/supplier-invoices/${i.id}/file" target="_blank" rel="noopener"><button type="button">الفاتورة</button></a>`:''}</span></div>`).join(''):'<p>لا فواتير موردين بعد.</p>'}`;
  const addLine=()=>{const row=document.createElement('div');row.className='row wrap pur-line';
    row.innerHTML=`<label>المادة<input data-pur-name list="purIngredients" placeholder="ورق عنب / أرز / زيت"></label>
      <datalist id="purIngredients">${d.ingredients.map(i=>`<option value="${esc(i.name)}">`).join('')}</datalist>
      <label>الكمية<input data-pur-qty type="number" min="0" step="any" inputmode="decimal"></label>
      <label>الوحدة<input data-pur-unit value="كجم" style="width:80px"></label>
      <label>سعر الوحدة<input data-pur-price type="number" min="0" step="0.01" inputmode="decimal"></label>`;
    $15('purLines').appendChild(row);};
  addLine();
  $15('purAddLine').onclick=addLine;
  $15('purCreate').onclick=async()=>{try{
    const items=[...document.querySelectorAll('.pur-line')].map(r=>({ingredient_name:r.querySelector('[data-pur-name]').value,
      qty_ordered:Number(r.querySelector('[data-pur-qty]').value||0),unit:r.querySelector('[data-pur-unit]').value,
      unit_price:Number(r.querySelector('[data-pur-price]').value||0)})).filter(i=>i.ingredient_name&&i.qty_ordered>0);
    await api('/api/purchases',{method:'POST',body:JSON.stringify({
      supplier_id:$15('purSupplier').value?Number($15('purSupplier').value):null,
      supplier:$15('purSupplierNew').value||null,supplier_phone:$15('purSupplierPhone').value||null,
      destination_type:$15('purDestType').value,branch_id:Number($15('purBranch').value||0)||null,
      lab_key:$15('purLab').value||null,needed_date:$15('purNeeded').value||null,note:$15('purNote').value||null,items})});
    await loadPurchases();toast('أُنشئ طلب الشراء وبانتظار اعتماد المالك');
  }catch(e){alert(e.message);}};
  document.querySelectorAll('[data-pur-decide]').forEach(b=>b.onclick=async()=>{try{
    await api(`/api/purchases/${b.dataset.purDecide}/decide`,{method:'POST',body:JSON.stringify({approve:b.dataset.approve==='1'})});
    await loadPurchases();
  }catch(e){alert(e.message);}});
  document.querySelectorAll('[data-pur-action]').forEach(b=>b.onclick=async()=>{try{
    await api(`/api/purchases/${b.dataset.purAction}/${b.dataset.action}`,{method:'POST',body:'{}'});
    await loadPurchases();
  }catch(e){alert(e.message);}});
  document.querySelectorAll('[data-pur-receive]').forEach(b=>b.onclick=async()=>{try{
    const id=b.dataset.purReceive;
    const items=[...document.querySelectorAll(`[data-pur-recv^="${id}:"]`)].map(i=>({
      purchase_order_item_id:Number(i.dataset.purRecv.split(':')[1]),qty_received:Number(i.value||0)})).filter(i=>i.qty_received>0);
    await api(`/api/purchases/${id}/receive`,{method:'POST',body:JSON.stringify({items,
      invoice_no:$15('purInvNo'+id).value||null,
      invoice_total:$15('purInvTotal'+id).value===''?undefined:Number($15('purInvTotal'+id).value),
      payment_status:$15('purPay'+id).value,paid_method:$15('purPayMethod'+id).value,
      ...await file15($15('purInvFile'+id))})});
    await loadPurchases();toast('سُجل الاستلام وحُدّث مخزون المواد');
  }catch(e){alert(e.message);}});
}
if($15('purLoad'))$15('purLoad').onclick=()=>loadPurchases().catch(e=>alert(e.message));
