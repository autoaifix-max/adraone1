'use strict';
let token=localStorage.getItem('adra_token')||''; let me=null; let dayView=null; let products=[];
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
async function api(path,opts={}){
  const r=await fetch(path,{...opts,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',...(opts.headers||{})}});
  if(opts.raw){ if(!r.ok) throw new Error((await r.json().catch(()=>({}))).error||r.status); return r; }
  const data=await r.json().catch(()=>({}));
  if(!r.ok) throw new Error(data.error||r.status);
  return data;
}
const todayStr=()=>new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Riyadh'});
let saveTimer=null;
const autosave=(fn)=>{ $('saveState').textContent='جارٍ الحفظ…'; clearTimeout(saveTimer);
  saveTimer=setTimeout(async()=>{ try{ await fn(); $('saveState').textContent='حُفظت المسودة تلقائياً '+new Date().toLocaleTimeString('ar-SA'); }
    catch(e){ $('saveState').textContent='خطأ حفظ: '+e.message; } },700); };

async function checkSetup(){
  try{ const r=await fetch('/api/setup/status').then(x=>x.json());
    if(r.needsSetup){ $('setupBox').hidden=false; $('loginBox').hidden=true; }
  }catch(e){}
}
$('setupBtn').onclick=async()=>{
  try{ const r=await fetch('/api/setup',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({adminPassword:$('setupAdmin').value,fakhriyahPassword:$('setupFakhriyah').value,qadisiyahPassword:$('setupQadisiyah').value})}).then(x=>x.json());
    if(!r.ok) throw new Error(r.error||'فشل الإعداد');
    $('setupBox').hidden=true; $('loginBox').hidden=false;
    toast('اكتمل الإعداد. سجّل الدخول الآن بكلمة مرور الإدارة.');
  }catch(e){ $('setupError').textContent=e.message; }
};
checkSetup();
/* Branch login picker: city -> branch fills admin.<branch> username.
   Owner keeps existing login; no default password exists. */
let loginBranches=[];
async function loadLoginBranches(){
  try{ const r=await fetch('/api/login/branches').then(x=>x.json());
    loginBranches=r.branches||[];
    const cities=[...new Set(loginBranches.map(b=>b.city))];
    $('loginCity').innerHTML='<option value="">المالك — دخول حالي</option>'
      +cities.map(c=>`<option value="${esc(c)}">${esc(c)}</option>`).join('');
  }catch(e){}
}
$('loginCity').onchange=()=>{
  const city=$('loginCity').value;
  const list=loginBranches.filter(b=>b.city===city);
  $('loginBranch').innerHTML=list.length
    ? list.map(b=>`<option value="${esc(b.username||'')}" ${b.coming_soon?'disabled':''}>${esc(b.name_ar)}${b.district?' — '+esc(b.district):''}${b.coming_soon?' (قريباً)':''}</option>`).join('')
    : '<option value="">اختر مدينة أولاً</option>';
  if(list.length&&list[0].username&&!list[0].coming_soon) $('email').value=list[0].username;
  if(!city) $('email').value='admin@durat.local';
};
$('loginBranch').onchange=()=>{ if($('loginBranch').value) $('email').value=$('loginBranch').value; };
loadLoginBranches();

$('loginBtn').onclick=async()=>{
  try{ const r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({email:$('email').value,password:$('password').value})}).then(x=>x.json());
    if(!r.token) throw new Error(r.error||'فشل الدخول');
    token=r.token; localStorage.setItem('adra_token',token); me=r.user; startApp();
  }catch(e){ alert(e.message); }
};
async function startApp(){
  if(!me) me=(await api('/api/me')).user;
  if(me.must_change_password){ $('loginBox').hidden=true; $('changePwBox').hidden=false; return; }
  $('loginBox').hidden=true; $('app').hidden=false;
  $('who').textContent=`${me.name} — ${me.role_ar||''}${me.branches.length?' — '+me.branches.map(b=>b.name_ar).join('، '):''}${me.lab_keys?.length?' — معامل '+me.lab_keys.join('، '):''}`;
  const opts=me.branches.map(b=>`<option value="${b.id}">${esc(b.name_ar)}</option>`).join('');
  $('branchSel').innerHTML=opts; $('trFrom').innerHTML=opts; $('trTo').innerHTML=opts;
  if(me.branches[1]) $('trTo').value=me.branches[1].id;
  for(const id of ['dateSel','dashFrom','dashTo','repFrom','repTo']) $(id).value=todayStr();
  await loadProducts(); if(me.branches.length){ await loadDay(); await loadTransfers(); }
  bubble('مرحباً. سجّل استلام اليوم من تبويب «اليوم»، وأغلق في نهاية الدوام بالمتبقي والهدر، وسأحسب المباع.');
}
document.querySelectorAll('#tabs button').forEach(b=>b.onclick=()=>{
  document.querySelectorAll('#tabs button').forEach(x=>x.classList.toggle('active',x===b));
  document.querySelectorAll('.tab').forEach(t=>t.hidden=t.id!=='tab-'+b.dataset.tab);
  if(b.dataset.tab==='dash') loadDash();
  if(b.dataset.tab==='transfers') loadTransfers();
  if(b.dataset.tab==='products') loadProducts(true);
});
const branchId=()=>Number($('branchSel').value), date=()=>$('dateSel').value||todayStr();
$('loadDay').onclick=()=>loadDay().catch(e=>alert(e.message));
$('branchSel').onchange=()=>loadDay().catch(()=>{}); $('dateSel').onchange=()=>loadDay().catch(()=>{});

async function loadDay(){
  dayView=await api(`/api/branches/${branchId()}/day?date=${date()}`);
  renderDay();
}
function renderDay(){
  const v=dayView, closed=v.day.status==='closed';
  $('dayStatus').textContent=`${v.day.branch} — ${v.date} — الحالة: ${v.day.status_ar}`;
  $('receiving').innerHTML=v.lines.map(l=>`<div class="line">
    <div><b>${esc(l.product_name)}</b><small>${esc(l.category)} · ${esc(l.source_ar||'')} · ${esc(l.unit)} · مرحّل ${l.carryover} · تحويل وارد ${l.transfer_in} · المتاح <span data-avail="${l.product_id}">${l.available}</span>${l.note?' · '+esc(l.note):''}</small></div>
    <span class="row"><input type="number" min="0" step="any" inputmode="decimal" data-rec="${l.product_id}" value="${l.received}" ${closed?'disabled':''} aria-label="${esc(l.received_label||'مستلم')} ${esc(l.product_name)}">
    ${closed?'':[5,10,20].map(n=>`<button type="button" data-rec-add="${l.product_id}" data-add="${n}">+${n}</button>`).join('')}</span>
  </div>`).join('')||'<p>لا منتجات بعد. أضفها من تبويب المنتجات.</p>';
  const recInputs=[...document.querySelectorAll('[data-rec]')];
  recInputs.forEach((inp,i)=>{ inp.oninput=()=>autosave(()=>saveReceiving(false));
    inp.addEventListener('keydown',e=>{ if(e.key==='Enter'){ e.preventDefault();
      const next=recInputs[i+1]; if(next){ next.focus(); next.select(); } } }); });
  const wasteCols=[['waste_damaged','تالف'],['waste_broken','مكسور'],['waste_burnt','محروق'],['waste_unfit','غير صالح'],['waste_internal','تذوق/داخلي'],['waste_adjustment','تسوية']];
  $('closingTable').innerHTML='<tr><th class="sticky-col">المنتج</th><th>متبقي فعلي</th><th>المتاح</th><th>مباع محسوب</th>'
    +wasteCols.map(c=>`<th>${c[1]}</th>`).join('')+'<th>مرحّل</th><th>مستلم</th><th>وارد</th><th>صادر</th></tr>'
    +v.lines.map(l=>`<tr><td class="sticky-col"><b>${esc(l.product_name)}</b><br><small>${esc(l.unit)} · ${esc(l.source_ar||'')}</small></td>
      <td><input type="number" min="0" step="any" inputmode="decimal" data-rem="${l.product_id}" value="${l.closing_remaining??''}" ${closed?'disabled':''} aria-label="متبقي ${esc(l.product_name)}"></td>
      <td data-avail-cell="${l.product_id}">${l.available}</td><td><b data-sold-cell="${l.product_id}">${l.sold??'—'}</b></td>`
      +wasteCols.map(c=>`<td><input type="number" min="0" step="any" inputmode="decimal" data-waste="${c[0]}" data-pid="${l.product_id}" value="${l[c[0]]}" ${closed?'disabled':''}></td>`).join('')
      +`<td>${l.carryover}</td><td>${l.received}</td><td>${l.transfer_in}</td><td>${l.transfer_out}</td></tr>`).join('');
  document.querySelectorAll('[data-rec-add]').forEach(b=>b.onclick=()=>{
    const inp=document.querySelector(`[data-rec="${b.dataset.recAdd}"]`);
    inp.value=Number(inp.value||0)+Number(b.dataset.add); autosave(()=>saveReceiving(false)); });
  document.querySelectorAll('[data-waste],[data-rem]').forEach(inp=>inp.oninput=()=>autosave(()=>saveClosing(false)));
  const cg=$('closeGuide'); if(cg){ const nowR=new Date(new Date().toLocaleString('en-US',{timeZone:'Asia/Riyadh'}));
    const mins=nowR.getHours()*60+nowR.getMinutes();
    cg.textContent=closed?'الإغلاق معتمد — المباع والمتبقي والهدر مسجلة.'
      :(mins>=30&&mins<60)?'⏰ تذكير إغلاق 1 فجراً: أدخل المتبقي الفعلي والهدر الآن ثم راجع واعتمد.'
      :(mins>=60&&mins<540)?'⚠ تجاوز وقت الإغلاق 1 فجراً: أكمل الإغلاق الموجه واعتمد — صُعّد للمالك إن تأخر.'
      :'الإغلاق الموجه الساعة 1 فجراً بتوقيت الرياض، مع تذكير قبلها بنصف ساعة.'; }
  $('closeNote').value=v.day.note||'';
  $('approveBtn').disabled=closed; $('readyBtn').disabled=closed; $('draftBtn').disabled=closed;
  $('closeErrors').textContent=closed?'الإغلاق معتمد. التعديل بعده للإدارة العليا فقط مع سبب ويسجل في التدقيق.':'';
}
async function saveReceiving(rerender=true){
  const lines=[...document.querySelectorAll('[data-rec]')].map(i=>{const l=dayView.lines.find(x=>x.product_id===Number(i.dataset.rec));return {product_id:Number(i.dataset.rec),received:Number(i.value||0),source:l?.source_ar||null};});
  dayView=await api(`/api/branches/${branchId()}/day/receiving`,{method:'POST',body:JSON.stringify({date:date(),lines})});
  if(rerender){ renderDay(); return; }
  // In-place update only: re-rendering destroyed the focused input mid-entry.
  $('dayStatus').textContent=`${dayView.day.branch} — ${dayView.date} — الحالة: ${dayView.day.status_ar}`;
  for(const l of dayView.lines){
    const a=document.querySelector(`[data-avail="${l.product_id}"]`); if(a) a.textContent=l.available;
    const c=document.querySelector(`[data-avail-cell="${l.product_id}"]`); if(c) c.textContent=l.available;
    const sd=document.querySelector(`[data-sold-cell="${l.product_id}"]`); if(sd) sd.textContent=l.sold??'—';
  }
}
async function fillReceiving(source){ try{
  dayView=await api(`/api/branches/${branchId()}/day/fill-receiving`,{method:'POST',
    body:JSON.stringify({date:date(),source})}); renderDay();
  toast('عُبّئت بداية اليوم كمسودة — راجع الكميات وعدّل الاستثناءات ثم جاهز للبيع');
}catch(e){ alert(e.message); } }
if($('fillYesterdayBtn')) $('fillYesterdayBtn').onclick=()=>fillReceiving('yesterday');
if($('fillPrepBtn')) $('fillPrepBtn').onclick=()=>fillReceiving('prep');
$('readyBtn').onclick=async()=>{ try{ await saveReceiving(true);
  dayView=await api(`/api/branches/${branchId()}/day/ready`,{method:'POST',body:JSON.stringify({date:date()})}); renderDay();
}catch(e){alert(e.message);} };
function closingLines(){
  return dayView.lines.map(l=>{ const o={product_id:l.product_id,
    closing_remaining:document.querySelector(`[data-rem="${l.product_id}"]`).value===''?null:Number(document.querySelector(`[data-rem="${l.product_id}"]`).value)};
    document.querySelectorAll(`[data-waste][data-pid="${l.product_id}"]`).forEach(i=>o[i.dataset.waste]=Number(i.value||0));
    if(o.waste_adjustment>0) o.adjustment_reason=prompt(`سبب تسوية ${l.product_name}`)||'';
    return o; });
}
async function saveClosing(rerender=true){
  dayView=await api(`/api/branches/${branchId()}/day/closing`,{method:'POST',
    body:JSON.stringify({date:date(),lines:closingLines(),note:$('closeNote').value||null})});
  $('closeErrors').textContent=(dayView.errors||[]).join('\n');
  if(rerender) renderDay();
  return dayView;
}
$('draftBtn').onclick=()=>saveClosing().then(()=>$('saveState').textContent='حُفظت المسودة').catch(e=>alert(e.message));
$('approveBtn').onclick=async()=>{
  try{ await saveClosing(false);
    const f=$('photo').files[0];
    if(f){ const b64=await new Promise((res,rej)=>{const r=new FileReader();
      r.onload=()=>res(String(r.result).split(',')[1]); r.onerror=rej; r.readAsDataURL(f);});
      await api(`/api/branches/${branchId()}/day/attachment`,{method:'POST',
        body:JSON.stringify({date:date(),filename:f.name,mime:f.type,data_base64:b64})}); }
    const closing=await api(`/api/branches/${branchId()}/day/approve`,{method:'POST',body:JSON.stringify({date:date(),
      financials:{cash_sales:Number(document.getElementById('finCash')?.value||0),card_sales:Number(document.getElementById('finCard')?.value||0),
      other_sales:Number(document.getElementById('finOther')?.value||0),variance_note:document.getElementById('finVarianceNote')?.value||null}})});
    dayView=closing.view; renderDay();
    if(window.renderClosingFinancials) renderClosingFinancials(closing);
    toast('اعتمد الإغلاق وأُرسل للمالك داخل النظام. المباع: '+dayView.totals.sold+' · الصافي: '+(closing.net??'—')+' ر.س');
  }catch(e){ $('closeErrors').textContent=e.message; }
};
/* transfers */
async function loadTransfers(){
  const {rows}=await api('/api/transfers');
  $('transferList').innerHTML=rows.length?rows.map(t=>`<div class="line"><div>
    <b>${esc(t.code)}</b> ${esc(t.product_name)} — ${t.qty_sent} ${esc(t.unit)}<small>
    ${esc(t.from_branch)} ← ${esc(t.to_branch)} · ${t.status==='confirmed'?`مؤكد: استلم ${t.qty_received}، الفرق ${t.difference}`:'بانتظار تأكيد الاستلام'}</small></div>
    ${t.status==='pending'?`<span><input type="number" min="0" step="any" id="confirmQty${t.id}" value="${t.qty_sent}" style="width:80px">
    <button onclick="confirmTr(${t.id})">تأكيد الاستلام</button></span>`:''}</div>`).join('')
    :'<p>لا تحويلات بعد.</p>';
}
window.confirmTr=async id=>{ try{ await api(`/api/transfers/${id}/confirm`,{method:'POST',
  body:JSON.stringify({qty_received:Number($('confirmQty'+id).value),date:todayStr()})});
  await loadTransfers(); await loadDay(); }catch(e){alert(e.message);} };
$('trCreate').onclick=async()=>{ try{
  await api('/api/transfers',{method:'POST',body:JSON.stringify({
    from_branch_id:Number($('trFrom').value),to_branch_id:Number($('trTo').value),
    product_id:Number($('trProduct').value),qty:Number($('trQty').value),date:todayStr(),
    idempotency_key:Date.now()+'-'+Math.random().toString(36).slice(2)})});
  await loadTransfers(); await loadDay(); }catch(e){alert(e.message);} };
/* products */
async function loadProducts(render=false){
  products=(await api('/api/products?all=1')).rows;
  $('trProduct').innerHTML=products.filter(p=>p.active).map(p=>`<option value="${p.id}">${esc(p.name)} (${esc(p.unit)})</option>`).join('');
  if(render) $('productList').innerHTML=products.map(p=>`<div class="line"><div>
    <b>${esc(p.name)}</b> <span class="badge">${esc(p.category)}</span><small>${esc(p.unit)} · ترتيب ${p.sort_order}${p.notes?' · '+esc(p.notes):''} · ${p.active?'مفعّل':'موقوف'}</small></div>
    <span><button onclick="toggleProduct(${p.id},${p.active?0:1})">${p.active?'إيقاف':'تفعيل'}</button>
    <button onclick="renameProduct(${p.id})">تعديل الاسم</button></span></div>`).join('');
}
window.toggleProduct=async(id,active)=>{ await api('/api/products/'+id,{method:'PUT',body:JSON.stringify({active})}); loadProducts(true); loadDay(); };
window.renameProduct=async id=>{ const p=products.find(x=>x.id===id); const name=prompt('اسم المنتج',p.name);
  if(name){ await api('/api/products/'+id,{method:'PUT',body:JSON.stringify({name})}); loadProducts(true); loadDay(); } };
$('npAdd').onclick=async()=>{ try{ await api('/api/products',{method:'POST',body:JSON.stringify({
  name:$('npName').value,unit:$('npUnit').value,category:$('npCat').value||'عام',sort_order:Number($('npSort').value||100)})});
  $('npName').value=''; loadProducts(true); loadDay(); }catch(e){alert(e.message);} };
/* dashboard */
async function loadDash(){
  const d=await api(`/api/dashboard?from=${$('dashFrom').value}&to=${$('dashTo').value}`);
  const tbl=(title,rows,cols)=>`<h4>${title}</h4>`+(rows.length?'<div class="scroll"><table><tr>'+cols.map(c=>`<th>${c[1]}</th>`).join('')+'</tr>'
    +rows.map(r=>'<tr>'+cols.map(c=>`<td>${esc(r[c[0]]??'—')}</td>`).join('')+'</tr>').join('')+'</table></div>':'<p>لا بيانات.</p>');
  $('dashOut').innerHTML=
    tbl('مقارنة الفرعين',d.branches,[['branch','الفرع'],['received','مستلم'],['sold','مباع محسوب'],['remaining','متبقٍ'],['waste','هدر'],['transfer_in','وارد'],['transfer_out','صادر']])
    +tbl('الأكثر حركة',d.top_products,[['product','المنتج'],['sold','مباع'],['remaining','متبقٍ'],['waste','هدر']])
    +tbl('الأقل حركة',d.slow_products,[['product','المنتج'],['sold','مباع'],['remaining','متبقٍ']])
    +tbl('هدر متكرر',d.repeated_waste,[['product','المنتج'],['waste','الهدر'],['waste_days','أيام الهدر']])
    +tbl('لم يعتمد إغلاقه',d.unclosed,[['branch','الفرع'],['date','التاريخ'],['status','الحالة']])
    +tbl('فروقات تحتاج مراجعة',d.discrepancies,[['code','التحويل'],['product','المنتج'],['from','من'],['to','إلى'],['status','الحالة'],['difference','الفرق']]);
}
$('dashLoad').onclick=()=>loadDash().catch(e=>alert(e.message));
/* reports */
async function loadHistory(){
  const {rows}=await api(`/api/history?from=${$('repFrom').value}&to=${$('repTo').value}`);
  $('historyTable').innerHTML='<tr><th>التاريخ</th><th>الفرع</th><th>المنتج</th><th>مرحّل</th><th>مستلم</th><th>وارد</th><th>المتاح</th><th>مباع</th><th>هدر</th><th>صادر</th><th>متبقٍ</th><th>الحالة</th><th>أدخلها</th><th>اعتمد</th></tr>'
    +rows.map(r=>`<tr><td>${r.date}</td><td>${esc(r.branch)}</td><td>${esc(r.product)}</td><td>${r.carryover}</td><td>${r.received}</td>
      <td>${r.transfer_in}</td><td>${r.available}</td><td>${r.sold??'—'}</td><td>${r.waste_total}</td><td>${r.transfer_out}</td>
      <td>${r.remaining??'—'}</td><td>${esc(r.status_ar)}</td><td>${esc(r.entered_by||'')}</td><td>${esc(r.approved_by||'')}</td></tr>`).join('');
}
$('repLoad').onclick=()=>loadHistory().catch(e=>alert(e.message));
async function download(format){
  const r=await api(`/api/export?format=${format}&from=${$('repFrom').value}&to=${$('repTo').value}`,{raw:true});
  const a=document.createElement('a'); a.href=URL.createObjectURL(await r.blob());
  a.download='adra-movement.'+(format==='xlsx'?'xlsx':'csv'); a.click();
}
$('expCsv').onclick=()=>download('csv').catch(e=>alert(e.message));
$('expXlsx').onclick=()=>download('xlsx').catch(e=>alert(e.message));
$('backupBtn').onclick=async()=>{ try{ const r=await api('/api/backup',{method:'POST',body:'{}'});
  $('backupOut').textContent=`نسخة احتياطية: ${r.file} — سلامة ${r.ok?'سليمة':'غير سليمة'}، ${r.tables} جدولاً`;
}catch(e){alert(e.message);} };
/* chat + voice */
function bubble(text,meFlag){const d=document.createElement('div');d.className='bubble'+(meFlag?' me':'');d.textContent=text;$('chat').appendChild(d);}
async function ask(message){ bubble(message,true);
  try{ const r=await api('/api/chat',{method:'POST',body:JSON.stringify({message})});
    bubble(`[${r.agent}] ${r.answer_ar}`); speak(r.answer_ar);
  }catch(e){ bubble('خطأ: '+e.message); } }
$('sendBtn').onclick=()=>{const v=$('msg').value.trim();if(v){$('msg').value='';ask(v);}};
$('msg').addEventListener('keydown',e=>{if(e.key==='Enter')$('sendBtn').click();});
document.querySelectorAll('[data-q]').forEach(b=>b.onclick=()=>ask(b.dataset.q));
let rec=null;
function speak(text){if(!('speechSynthesis' in window))return;speechSynthesis.cancel();
  const u=new SpeechSynthesisUtterance(text);u.lang='ar-SA';speechSynthesis.speak(u);}
$('voiceBtn').onclick=()=>{ const SR=window.SpeechRecognition||window.webkitSpeechRecognition;
  if(!SR) return alert('متصفحك لا يدعم التعرف الصوتي. جرّب Chrome.');
  speechSynthesis.cancel(); rec=new SR(); rec.lang='ar-SA';
  $('stopBtn').hidden=false;
  rec.onresult=e=>{$('stopBtn').hidden=true;ask(e.results[0][0].transcript);};
  rec.onerror=e=>{$('stopBtn').hidden=true;bubble('خطأ صوتي: '+e.error);};
  rec.onend=()=>{$('stopBtn').hidden=true;}; rec.start(); };
$('stopBtn').onclick=()=>{if(rec)rec.stop();speechSynthesis.cancel();$('stopBtn').hidden=true;};
if('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(()=>{});
if(token) startApp().catch(()=>{localStorage.removeItem('adra_token');token='';});

/* smart closing: zero-all / suggested fill, then edit exceptions only */
function smartCloseFill(mode){
  if(!dayView) return;
  for(const l of dayView.lines){
    const inp=document.querySelector(`[data-rem="${l.product_id}"]`);
    if(!inp||inp.disabled) continue;
    if(mode==='zero') inp.value=0;
    else { const recorded=(l.orders_qty||0)+(l.pos_qty||0);
      const waste=['waste_damaged','waste_broken','waste_burnt','waste_unfit','waste_internal','waste_adjustment']
        .reduce((a,f)=>a+(Number(document.querySelector(`[data-waste="${f}"][data-pid="${l.product_id}"]`)?.value||0)),0);
      inp.value=Math.max(0,(l.available||0)-recorded-waste-(l.transfer_out||0)); }
  }
  autosave(()=>saveClosing(false));
  toast(mode==='zero'?'المتبقي صفر للكل — عدّل الاستثناءات فقط':'عُبّئ المتبقي المقترح من المباع المسجل — راجع الاستثناءات');
}
if($('closeZeroBtn')) $('closeZeroBtn').onclick=()=>smartCloseFill('zero');
if($('closeSuggestBtn')) $('closeSuggestBtn').onclick=()=>smartCloseFill('suggest');

$('changePwBtn').onclick=async()=>{
  try{ await api('/api/change-password',{method:'POST',body:JSON.stringify({
    current_password:$('curPw').value,new_password:$('newPw').value})});
    $('curPw').value=''; $('newPw').value='';
    me=(await api('/api/me')).user; $('changePwBox').hidden=true; startApp();
  }catch(e){ $('changePwError').textContent=e.message; }
};
/* Owner branch-password setup (settings tab) */
async function loadBranchLogins(){
  const box=$('branchLoginsList'); if(!box||!me||me.role!=='owner') return;
  try{ const r=await api('/api/branch-logins');
    box.innerHTML=r.branches.map(b=>`<div class="line"><div><b>${esc(b.city)} — ${esc(b.name_ar)}</b>
      <small>${esc(b.district||'')} · ${esc(b.lab_name||'بلا معمل مضبوط')} · اسم المستخدم: <b>${esc(b.username||'—')}</b>
      · ${b.has_account?(b.must_change_password?'حساب مؤقت بانتظار تغيير الفرع':'حساب مفعّل'):'لا حساب بعد'}${b.coming_soon?' · قريباً':''}</small></div>
      <span class="row"><input type="password" autocomplete="new-password" placeholder="كلمة مؤقتة 12+" data-branch-pw="${b.branch_id}" aria-label="كلمة مرور ${esc(b.name_ar)}">
      <button type="button" data-branch-set="${b.branch_id}">ضبط</button></span></div>`).join('');
    box.querySelectorAll('[data-branch-set]').forEach(btn=>btn.onclick=async()=>{
      const inp=box.querySelector(`[data-branch-pw="${btn.dataset.branchSet}"]`);
      try{ const r2=await api('/api/branch-logins',{method:'POST',body:JSON.stringify({
        branch_id:Number(btn.dataset.branchSet),password:inp.value})});
        inp.value=''; toast('ضُبط حساب '+r2.username+' وسيُجبر الفرع على تغيير كلمته عند أول دخول');
        loadBranchLogins();
      }catch(e){ alert(e.message); }
    });
  }catch(e){ box.innerHTML='<p class="error">'+esc(e.message)+'</p>'; }
}
document.querySelectorAll('#tabs button').forEach(b=>b.addEventListener('click',()=>{
  if(b.dataset.tab==='settings') loadBranchLogins(); }));
