'use strict';
/* ADRA ops UI: today-now, forecast, weekly, orders/couriers, alerts,
 * settings, voice fill (review before save), barcode scan, day report. */
const $2=id=>document.getElementById(id);
async function api2(path,opts={}){ return api(path,opts); }
function fillBranchSelects(){
  if(!me) return; const opts=me.branches.map(b=>`<option value="${b.id}">${esc(b.name_ar)}</option>`).join('');
  for(const id of ['fcBranch','noBranch']) if($2(id)) $2(id).innerHTML=opts;
  if($2('noProduct')) $2('noProduct').innerHTML=products.filter(p=>p.active)
    .map(p=>`<option value="${p.id}">${esc(p.name)} (${esc(p.unit)})</option>`).join('');
}
document.querySelectorAll('#tabs button').forEach(b=>b.addEventListener('click',()=>{
  fillBranchSelects();
  if(b.dataset.tab==='todaynow'){ loadTodayNow(); loadForecast(); loadWeekly(); }
  if(b.dataset.tab==='orders'){ loadOrders(); loadCouriers(); }
  if(b.dataset.tab==='alerts') loadAlerts();
  if(b.dataset.tab==='settings') loadSettings();
}));
async function loadTodayNow(){ try{
  const d=await api2('/api/today-now');
  $2('todayNowOut').innerHTML=`<p class="status">${d.date} · تنبيهات مفتوحة: ${d.open_alerts}</p><div class="grid">`
    +d.branches.map(b=>`<div class="kpi"><b>${esc(b.branch)}</b>${esc(b.status_ar)}<br>
      مستلم ${b.totals.received} · مباع ${b.totals.sold} · هدر ${b.totals.waste} · متبقٍ ${b.totals.remaining}<br>
      <small>طلبات اليوم: ${esc(JSON.stringify(b.orders))}</small></div>`).join('')+'</div>';
}catch(e){ $2('todayNowOut').textContent=e.message; } }
$2('todayNowBtn').onclick=loadTodayNow;
async function loadForecast(){ try{
  const d=await api2(`/api/forecast-v2?branch_id=${$2('fcBranch').value||branchId()}`);
  $2('fcOut').innerHTML=`<p class="hint">${esc(d.branch)} — غداً ${d.target_date} · بناءً على ${d.based_on_closed_days.length} يوم إغلاق فعلي. توقع لا رقم فعلي.</p>`
   +'<div class="scroll"><table><tr><th>المنتج</th><th>متوسط نفس اليوم</th><th>متوسط 7 أيام</th><th>متبقٍ فعلي</th><th>مقترح استلام</th><th>اعتماد الإدارة</th></tr>'
   +d.rows.map(r=>`<tr><td>${esc(r.product)}</td><td>${r.same_weekday_avg??'—'}</td><td>${r.avg_7d??'—'}</td>
     <td>${r.actual_remaining}</td><td><b>${r.suggested_received??'—'}</b></td>
     <td><input type="number" min="0" id="fcQty${r.product_id}" value="${r.approved_qty??r.suggested_received??''}" style="width:80px">
     <button onclick="approveFc(${d.branch_id},${r.product_id},'${r.target_date}',${r.suggested_received??'null'})">اعتماد</button></td></tr>`).join('')
   +'</table></div>';
}catch(e){ $2('fcOut').textContent=e.message; } }
$2('fcLoad').onclick=loadForecast;
window.approveFc=async(branch_id,product_id,target_date,suggested_qty)=>{ try{
  await api2('/api/forecast-decision',{method:'POST',body:JSON.stringify({branch_id,product_id,target_date,suggested_qty,
    approved_qty:Number($2('fcQty'+product_id).value)})}); toast('اعتمدت كمية الغد');
}catch(e){ alert(e.message); } };
async function loadWeekly(){ try{
  const d=await api2('/api/weekly');
  $2('weeklyOut').innerHTML=`<p class="hint">${d.from} إلى ${d.to}</p>`
   +d.branches.map(b=>`<div class="line"><div><b>${esc(b.branch)}</b><small>مستلم ${b.received} · مباع ${b.sold} · هدر ${b.waste} · متبقٍ ${b.remaining}</small></div></div>`).join('')
   +'<h4>أكبر فروقات المباع بين الفرعين</h4>'
   +(d.biggest_differences.map(p=>`<div class="line"><div><b>${esc(p.product)}</b><small>${esc(JSON.stringify(p.branches))}</small></div><b>${p.sold_diff}</b></div>`).join('')||'<p>لا بيانات بعد.</p>');
}catch(e){ $2('weeklyOut').textContent=e.message; } }
$2('weeklyBtn').onclick=loadWeekly;
/* orders + couriers */
let couriers=[];
async function loadCouriers(){ try{ couriers=(await api2('/api/couriers')).rows;
  $2('courierList').innerHTML=couriers.length?couriers.map(c=>`<div class="line"><div><b>${esc(c.name)}</b>
    <small>${esc(c.email)}${c.phone?' · '+esc(c.phone):''} · توصيلات نشطة ${c.active_deliveries} · سلّم ${c.delivered_total}</small></div></div>`).join('')
    :'<p>لا مندوبين بعد. أنشئ أول حساب مندوب.</p>';
}catch(e){ $2('courierList').textContent=e.message; } }
$2('ncCreate').onclick=async()=>{ try{
  await api2('/api/couriers',{method:'POST',body:JSON.stringify({name:$2('ncName').value,email:$2('ncEmail').value,
    phone:$2('ncPhone').value||null,password:$2('ncPass').value,branch_ids:[...document.querySelectorAll('.nc-branch:checked')].map(x=>Number(x.value))})});
  $2('ncPass').value=''; loadCouriers(); toast('أُنشئ حساب المندوب');
}catch(e){ alert(e.message); } };
const NEXT={new:[['confirmed','تأكيد'],['cancelled','إلغاء']],confirmed:[['preparing','بدء التجهيز'],['cancelled','إلغاء']],
 preparing:[['ready','جاهز'],['cancelled','إلغاء']],ready:[['out_for_delivery','خروج مع مندوب'],['delivered','تسليم مباشر']],
 out_for_delivery:[['delivered','تأكيد التسليم']],delivered:[],cancelled:[]};
async function loadOrders(){ try{
  const st=$2('ordStatus').value;
  const {rows}=await api2('/api/orders'+(st?`?status=${st}`:''));
  $2('orderList').innerHTML=rows.length?rows.map(o=>`<div class="line"><div>
    <b>${esc(o.code)}</b> <span class="badge">${esc(o.status_ar)}</span> <span class="badge">${esc(o.channel)}</span>
    <small>${esc(o.branch)} · ${esc(o.customer_name)} ${esc(o.customer_phone)}${o.customer_address?' · '+esc(o.customer_address):''}</small>
    <small>${o.items.map(i=>`${esc(i.product_name)} ×${i.qty}`).join('، ')} · ${o.total_complete?o.total_sar+' ر.س':'الإجمالي يُؤكد'} · الدفع: عند التسليم${o.courier_name?' · المندوب: '+esc(o.courier_name):''}</small>
    <small>${o.fulfillment==='delivery'?'توصيل'+(o.delivery_zone?' '+esc(o.delivery_zone):'')+(o.delivery_fee?' رسوم '+o.delivery_fee+' ر.س':' مجاني')+(o.delivery_needs_confirmation?' · ⚠ تأكيد قرب العميل':'')+(o.delivery_fee_reason?' · '+esc(o.delivery_fee_reason):''):'استلام'}${o.scheduled_slot?' · فتحة '+esc(o.scheduled_slot.replace('T',' ')):''}${o.discount_sar?' · خصم '+o.discount_sar+(o.coupon_code?' ('+esc(o.coupon_code)+')':''):''}</small></div>
    <span>${o.status==='ready'?`<select id="ordCourier${o.id}"><option value="">اختر مندوباً</option>${couriers.map(c=>`<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select>`:''}
    ${(NEXT[o.status]||[]).map(([s,label])=>`<button onclick="ordTransition(${o.id},'${s}')">${label}</button>`).join(' ')}</span></div>`).join('')
    :'<p>لا طلبات في هذه الحالة.</p>';
}catch(e){ $2('orderList').textContent=e.message; } }
$2('ordLoad').onclick=()=>{ loadCouriers().then(loadOrders); };
window.ordTransition=async(id,status)=>{ try{
  const body={status};
  if(status==='out_for_delivery') body.courier_id=Number(($2('ordCourier'+id)||{}).value)||undefined;
  if(status==='cancelled'){ body.note=prompt('سبب الرفض/الإلغاء'); if(!body.note) return; }
  if(status==='delivered'&&me.role==='courier') body.delivery_code=prompt('رمز تأكيد التسليم من العميل')||'';
  await api2(`/api/orders/${id}/transition`,{method:'POST',body:JSON.stringify(body)});
  loadOrders();
}catch(e){ alert(e.message); } };
$2('noCreate').onclick=async()=>{ try{
  const o=await api2('/api/orders',{method:'POST',body:JSON.stringify({branch_id:Number($2('noBranch').value),
    customer_name:$2('noName').value,customer_phone:$2('noPhone').value,customer_address:$2('noAddr').value||null,
    channel:'admin',items:[{product_id:Number($2('noProduct').value),qty:Number($2('noQty').value)}]})});
  $2('noOut').innerHTML=`أُنشئ الطلب ${esc(o.code)}${o.whatsapp_link?` · <a href="${o.whatsapp_link}" target="_blank" rel="noopener">ملخص واتساب</a>`:''}`;
  loadOrders();
}catch(e){ alert(e.message); } };
/* alerts + settings */
async function loadAlerts(){ try{
  const {rows}=await api2('/api/alerts');
  $2('alertList').innerHTML=rows.length?rows.map(a=>`<div class="line alert ${a.level===2?'l2':''}"><div>
    <b>${esc(a.title)}</b><small>${esc(a.created_at)} · ${a.status==='open'?'مفتوح':'مؤكد'}${a.details?' · '+esc(a.details):''}</small></div>
    ${a.status==='open'?`<button onclick="ackAlert(${a.id})">تأكيد الاطلاع</button>`:''}</div>`).join('')
    :'<p>لا تنبيهات.</p>';
}catch(e){ $2('alertList').textContent=e.message; } }
$2('alertsLoad').onclick=loadAlerts;
window.ackAlert=async id=>{ await api2(`/api/alerts/${id}/ack`,{method:'POST',body:'{}'}); loadAlerts(); };
async function loadSettings(){ try{
  const s=await api2('/api/settings');
  $2('setClose').value=s.close_time; $2('setEsc').value=s.escalation_minutes;
  $2('setWaste').value=s.waste_limit_pct; $2('setWa').value=s.whatsapp_number||'';
  $2('setFee').value=s.delivery_fee_default; $2('setMinOrder').value=s.delivery_min_order;
  $2('setFreeOver').value=s.delivery_free_over; $2('setZones').value=s.delivery_zones_json||'';
  if($2('setDeliveryApproved')){ $2('setDeliveryApproved').value=s.delivery_approved||'0';
    $2('setNearFree').value=s.delivery_near_free||'0';
    $2('setNearMinutes').value=s.delivery_near_minutes||5;
    $2('setDeliveryPolicy').textContent=s.delivery_approved==='1'
      ?`معتمدة: مجاني للقريب ضمن ${s.delivery_near_minutes||5} دقائق${s.delivery_near_free==='1'?'':' (غير مفعّل)'}، ومجاني لطلب ${s.delivery_free_over} ر.س فأكثر داخل عنيزة، و${s.delivery_fee_default} ر.س تحت ذلك والأبعد. حد أدنى ${s.delivery_min_order} ر.س.`
      :'الحالية افتراضية غير معتمدة؛ اضبطها واختر «معتمدة من الإدارة» لاعتمادها.'; }
  $2('setOpen').value=s.open_time; $2('setSlotClose').value=s.close_time_slots;
  $2('setSlotMin').value=s.slot_minutes; $2('setSlotCap').value=s.slot_capacity_per_branch;
  $2('setStockH').value=s.stockout_threshold_hours;
  if($2('setCourierCost')){ $2('setCourierCost').value=s.courier_cost_per_order||'';
    $2('setFixedCost').value=s.branch_daily_fixed_cost||'';
    $2('setChurnDays').value=s.churn_days||30; $2('setAnomalyPct').value=s.anomaly_threshold_pct||50; }
  const w=await fetch('/api/whatsapp/status').then(r=>r.json());
  $2('waStatus').textContent='حالة واتساب: '+w.note;
}catch(e){ $2('waStatus').textContent=e.message; } }
$2('setSave').onclick=async()=>{ try{
  await api2('/api/settings',{method:'PUT',body:JSON.stringify({close_time:$2('setClose').value,
    escalation_minutes:$2('setEsc').value,waste_limit_pct:$2('setWaste').value,whatsapp_number:$2('setWa').value,
    delivery_fee_default:$2('setFee').value,delivery_min_order:$2('setMinOrder').value,
    delivery_free_over:$2('setFreeOver').value,delivery_zones_json:$2('setZones').value,
    delivery_approved:$2('setDeliveryApproved')?$2('setDeliveryApproved').value:'0',
    delivery_near_free:$2('setNearFree')?$2('setNearFree').value:'0',
    delivery_near_minutes:$2('setNearMinutes')?$2('setNearMinutes').value:'5',
    open_time:$2('setOpen').value,close_time_slots:$2('setSlotClose').value,
    slot_minutes:$2('setSlotMin').value,slot_capacity_per_branch:$2('setSlotCap').value,
    stockout_threshold_hours:$2('setStockH').value,
    courier_cost_per_order:$2('setCourierCost')?$2('setCourierCost').value:'',
    branch_daily_fixed_cost:$2('setFixedCost')?$2('setFixedCost').value:'',
    churn_days:$2('setChurnDays')?$2('setChurnDays').value:'30',
    anomaly_threshold_pct:$2('setAnomalyPct')?$2('setAnomalyPct').value:'50'})});
  toast('حُفظت الإعدادات'); loadSettings();
}catch(e){ alert(e.message); } };
/* day report share */
$2('reportBtn').onclick=async()=>{ try{
  const r=await api2(`/api/report/day?branch_id=${branchId()}&date=${date()}`);
  $2('reportOut').textContent=r.text;
  const wa=$2('reportWa'); wa.hidden=!r.whatsapp_link; if(r.whatsapp_link) wa.href=r.whatsapp_link;
  const h=$2('reportHtml'); h.hidden=false;
  h.href='data:text/html;charset=utf-8,'+encodeURIComponent(r.html);
  const svg=$2('reportSvg'); svg.hidden=false; svg.download='adra-day-report.svg';
  svg.href='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(r.svg);
}catch(e){ alert(e.message); } };
/* voice fill: fills fields only, user reviews then saves via existing buttons */
$2('voiceFillBtn').onclick=()=>{
  const SR=window.SpeechRecognition||window.webkitSpeechRecognition;
  if(!SR) return alert('متصفحك لا يدعم التعرف الصوتي. جرّب Chrome على Android، أو أدخل يدوياً.');
  const rec=new SR(); rec.lang='ar-SA'; rec.interimResults=false;
  $2('voiceFillOut').textContent='تحدث الآن… مثال: استلمت ورق عنب كلاسيك مية وملفوف كلاسيك خمسين';
  rec.onresult=e=>{
    const text=e.results[0][0].transcript;
    const parsed=window.AdraVoice.parseVoiceEntry(text,products);
    let applied=0;
    for(const f of parsed.fills){
      const sel=f.field==='remaining'?`[data-rem="${f.product_id}"]`
        :f.field==='waste'?`[data-waste="waste_damaged"][data-pid="${f.product_id}"]`
        :`[data-rec="${f.product_id}"]`;
      const inp=document.querySelector(sel);
      if(inp&&!inp.disabled){ inp.value=f.qty; applied++; }
    }
    $2('voiceFillOut').textContent=`سمعت: «${text}» — مُلئ ${applied} حقل (${parsed.mode}). راجع الأرقام ثم احفظ؛ لم يُحفظ شيء تلقائياً.`;
  };
  rec.onerror=e=>{ $2('voiceFillOut').textContent='خطأ صوتي: '+e.error+' — أدخل يدوياً.'; };
  rec.start();
};
/* barcode/QR scan with manual fallback */
async function handleScanCode(code){ try{
  const r=await api2('/api/scan',{method:'POST',body:JSON.stringify({code})});
  if(r.kind==='product'){
    const inp=document.querySelector(`[data-rec="${r.product.id}"]`);
    if(inp&&!inp.disabled){ inp.value=Number(inp.value||0)+1;
      $2('scanOut').textContent=`${r.product.name}: زيد المستلم 1 (الآن ${inp.value}). راجع ثم احفظ.`;
      inp.dispatchEvent(new Event('input'));
    } else $2('scanOut').textContent=`منتج: ${r.product.name}`;
  } else if(r.kind==='transfer'){
    $2('scanOut').textContent=`تحويل ${r.transfer.code}: ${r.transfer.qty_sent} — أكّد الاستلام من تبويب التحويلات.`;
  } else $2('scanOut').textContent=`طلب ${r.order.code}: ${r.order.status_ar}`;
}catch(e){ $2('scanOut').textContent=e.message; } }
$2('scanManualBtn').onclick=()=>handleScanCode($2('scanManual').value);
$2('scanBtn').onclick=async()=>{
  if(!('BarcodeDetector' in window)||!navigator.mediaDevices?.getUserMedia)
    return alert('مسح الكاميرا غير مدعوم في هذا المتصفح. أدخل الرمز يدوياً في الحقل أسفله.');
  try{
    const stream=await navigator.mediaDevices.getUserMedia({video:{facingMode:'environment'}});
    const video=$2('scanVideo'); video.hidden=false; video.srcObject=stream; await video.play();
    const detector=new BarcodeDetector({formats:['qr_code','ean_13','ean_8','code_128','code_39','upc_a','upc_e']});
    const stop=()=>{ stream.getTracks().forEach(t=>t.stop()); video.hidden=true; };
    const tick=async()=>{ try{ const codes=await detector.detect(video);
      if(codes.length){ stop(); handleScanCode(codes[0].rawValue); return; } }catch(e){}
      if(!video.hidden) setTimeout(tick,350); };
    tick(); setTimeout(stop,30000);
  }catch(e){ alert('تعذر فتح الكاميرا: '+e.message+' — أدخل الرمز يدوياً.'); }
};
