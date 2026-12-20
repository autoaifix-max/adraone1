'use strict';
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>\"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
async function api(path,opts={}){const r=await fetch(path,opts);const d=await r.json().catch(()=>({}));
  if(!r.ok)throw new Error(d.error||r.status);return d;}
const post=(path,body)=>api(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
let restaurants=[];
async function loadRestaurants(){
  const q=$('cuSearch').value.trim();
  const d=await api('/api/customer/restaurants'+(q?'?q='+encodeURIComponent(q):''));
  restaurants=d.rows;$('cuNote').textContent=d.note;
  $('cuRestaurants').innerHTML=d.rows.map(r=>`<div class="kpi"><b>${esc(r.name)}</b>
    <small>${esc(r.activity||'')} · ${esc(r.city||'')} · ${r.branches.map(b=>esc(b.name_ar)).join('، ')}</small><br>
    ${r.products.slice(0,8).map(p=>`${esc(p.name)}${p.price!=null?' '+p.price+' ر.س':''}`).join(' · ')}
    <br><a class="big" href="${esc(r.store_path)}">اطلب من ${esc(r.name)}</a>
    ${r.whatsapp_number?` · <a href="https://wa.me/${esc(r.whatsapp_number)}" target="_blank" rel="noopener">واتساب</a>`:''}</div>`).join('')
    ||'<p>لا مطاعم مفعلة مطابقة.</p>';
  $('cuOrg').innerHTML=d.rows.map(r=>`<option value="${esc(r.slug)}">${esc(r.name)}</option>`).join('');
  if(d.rows[0])loadReviews(d.rows[0].slug);
}
async function loadReviews(slug){
  try{const d=await api('/api/customer/reviews?restaurant='+encodeURIComponent(slug));
    $('cuReviews').innerHTML=`<p class="status">متوسط ${d.average??'—'} من ${d.count} مراجعة</p>`+
      d.rows.map(r=>`<p>${'★'.repeat(r.rating)} ${esc(r.body||'')} <small>${esc(r.order_code)}</small></p>`).join('')+
      `<p class="hint">${esc(d.note)}</p>`;
  }catch(e){$('cuReviews').textContent=e.message;}
}
$('cuSearchBtn').onclick=()=>loadRestaurants().catch(e=>alert(e.message));
$('cuSearch').addEventListener('keydown',e=>{if(e.key==='Enter')loadRestaurants().catch(err=>alert(err.message));});
$('cuTrackBtn').onclick=async()=>{try{
  const r=await api(`/api/store/orders/${encodeURIComponent($('cuCode').value.trim())}?token=${encodeURIComponent($('cuToken').value.trim())}`);
  $('cuTrackOut').innerHTML=`<p class="status">${esc(r.code)} — ${esc(r.status_ar)} (${esc(r.branch)})</p>
    <p>${r.items.map(i=>esc(i.product_name)+' ×'+i.qty).join('، ')} · ${r.total_complete?r.total_sar+' ر.س':'الإجمالي يُؤكد'}
    · رمز التسليم ${esc(r.delivery_code)}</p>`;
}catch(e){$('cuTrackOut').textContent=e.message;}};
async function loadProfile(){
  const p=await post('/api/customer/profile/unified',{restaurant_slug:$('cuOrg').value,
    phone:$('cuPhone').value,token:$('cuProfileToken').value});
  $('cuMarketing').checked=!!p.consents.marketing;$('cuWhatsappConsent').checked=!!p.consents.whatsapp;
  $('cuProfileOut').innerHTML=`<p class="status">${esc(p.name||'')} — نقاط ${p.points_balance} · إنفاق موحد ${p.lifetime_spend_sar} ر.س · ${esc(p.segment)}</p>
    <p>طلبات متجر/واتساب: ${p.channels.orders.map(o=>esc(o.code)+' ('+esc(o.channel)+')').join('، ')||'لا طلبات'}</p>
    <p>كاشير: ${p.channels.pos.map(o=>esc(o.code)).join('، ')||'لا مبيعات مرتبطة'}</p>
    <p>عروض شخصية بموافقتك: ${p.personalized_offers.map(o=>esc(o.code)).join('، ')||'لا عروض مفعلة'}</p>
    <p class="hint">${esc(p.privacy_note)}</p>`;
  loadReviews($('cuOrg').value);
}
$('cuProfileBtn').onclick=()=>loadProfile().catch(e=>$('cuProfileOut').textContent=e.message);
$('cuConsentBtn').onclick=async()=>{try{
  await post('/api/customer/consent',{restaurant_slug:$('cuOrg').value,phone:$('cuPhone').value,
    token:$('cuProfileToken').value,marketing:$('cuMarketing').checked,
    whatsapp:$('cuWhatsappConsent').checked,preferred_channel:'customer_app'});
  await loadProfile();
}catch(e){$('cuProfileOut').textContent=e.message;}};
loadRestaurants().catch(e=>{$('cuRestaurants').textContent=e.message;});
