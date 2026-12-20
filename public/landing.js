'use strict';
const esc=s=>String(s??'').replace(/[&<>\"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
fetch('/api/platform/plans').then(r=>r.json()).then(d=>{
  document.getElementById('plans').innerHTML=d.plans.map(p=>`<div class="kpi">
    <b>${esc(p.name)} — ${p.price_sar_monthly} ر.س/شهر (مقترح)</b><br>
    <small>${p.limits.branches} فرع · ${p.limits.couriers} مندوب · ${p.limits.orders_monthly} طلب/شهر ·
    ذكاء ${p.limits.ai_requests_daily} طلب/يوم</small><br>${p.features.map(esc).join(' · ')}
    <br><a href="/?trial=1#restaurants">بدء تجربة ${d.trial_days} يوماً</a></div>`).join('');
  document.getElementById('plansNote').textContent=d.note;
}).catch(e=>{document.getElementById('plans').textContent='تعذر تحميل الباقات: '+e.message;});
