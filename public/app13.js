'use strict';
/* التسويق الإلكتروني: حملات باعتماد الإدارة، أتمتة بموافقة وحدود،
   اقتراحات رفع مبيعات من بيانات فعلية. لا إرسال تلقائي دون قناة مفعلة. */
const $13 = id => document.getElementById(id);
const esc13 = s => String(s ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let mkData = null;

async function loadMarketing() {
  if (!$13('mkSummary') || !me) return;
  try {
    const [data, prods, optouts] = await Promise.all([
      api('/api/marketing/overview'),
      api('/api/products?all=1').catch(() => ({ rows: products || [] })),
      api('/api/marketing/optouts').catch(() => ({ rows: [] }))]);
    mkData = data;
    const branchOpts = '<option value="">كل الفروع</option>' + (me.branches || [])
      .map(b => `<option value="${b.id}">${esc13(b.name_ar)}</option>`).join('');
    if (!$13('mkBranch').dataset.filled) {
      $13('mkBranch').innerHTML = branchOpts;
      $13('mkAutoBranch').innerHTML = branchOpts;
      const cities = [...new Set((me.branches || []).map(b => b.city).filter(Boolean))];
      $13('mkCity').innerHTML = '<option value="">كل المدن</option>'
        + cities.map(c => `<option value="${esc13(c)}">${esc13(c)}</option>`).join('');
      $13('mkBranch').dataset.filled = '1';
    }
    $13('mkAudience').innerHTML = Object.entries(data.audiences)
      .map(([k, v]) => `<option value="${k}">${esc13(v)}</option>`).join('');
    $13('mkTrigger').innerHTML = (data.templates || [])
      .map(t => `<option value="${t.key}">${esc13(t.title)}</option>`).join('');
    $13('mkProduct').innerHTML = '<option value="">بلا منتج محدد</option>' + (prods.rows || [])
      .filter(p => p.active !== 0)
      .map(p => `<option value="${p.id}">${esc13(p.name)}${p.reference_price ? ' — ' + p.reference_price + ' ر.س' : ''}</option>`).join('');
    const msgs = Object.entries(data.messages_this_month || {})
      .map(([k, v]) => `${k}: ${v}`).join(' · ') || 'لا رسائل هذا الشهر';
    $13('mkSummary').innerHTML = `<div class="line"><div>
      <b>عملاء موافقون على واتساب التسويقي: ${data.consented_whatsapp_customers}</b>
      <small>إلغاءات اشتراك مسجلة: ${data.optouts} · رسائل الشهر: ${esc13(msgs)}</small>
      <small>التسويق في الإعدادات: ${data.marketing_enabled ? 'مفعل' : 'غير مفعل'} ·
      واتساب الرسمي: ${data.official_whatsapp_configured ? 'مهيأ ببيانات خادم' : 'غير مفعل — روابط يدوية موسومة'} ·
      حد الخصم: ${data.limits.max_discount_pct}% ·
      تكلفة الرسالة: ${data.limits.cost_per_message_sar ?? 'غير مدخلة'}</small>
      <small>${esc13(data.whatsapp_note || '')}</small><small>${esc13(data.note)}</small></div></div>`;
    const inc=data.incentives;
    if(inc){
      const st=inc.settings||{};
      const setV=(id,v)=>{ if($13(id)) $13(id).value=String(v??''); };
      setV('incEnabled',st.store_incentives_enabled); setV('incFree',st.incentive_free_delivery);
      setV('incReorder',st.incentive_quick_reorder); setV('incBoxes',st.incentive_boxes);
      setV('incLoyalty',st.incentive_loyalty); setV('incPush',st.incentive_tracking_push);
      setV('incCard',st.incentive_card_enabled); setV('incCooldown',st.incentive_card_cooldown_days);
      setV('incFirst',st.incentive_first_order_enabled); setV('incFirstCode',st.incentive_first_order_coupon_code);
      setV('incFirstKind',st.incentive_first_order_kind||'percent');
      setV('incFirstValue',st.incentive_first_order_value);
      setV('incFirstDays',st.incentive_first_order_days);
      setV('incFirstUses',st.incentive_first_order_max_uses);
      setV('incFirstMin',st.incentive_first_order_min_subtotal||0);
      setV('incMaxDiscount',st.marketing_max_discount_pct);
      const stats=Object.entries(inc.stats||{});
      $13('mkIncentives').innerHTML=`<div class="line"><div>
        <b>قياس الحوافز: ${stats.length?stats.map(([k,v])=>
          `${esc13(k)} مشاهدات ${v.views} · نقر ${v.clicks} · طلبات ${v.orders} · كوبونات ${v.coupons} · إغلاق ${v.dismissals}`).join(' | '):'لا أحداث بعد'}</b>
        <small>${esc13(inc.note||'')}</small>
        <small>كوبون أول طلب ظاهر للعميل الآن: ${inc.config?.first_order_coupon?esc13(inc.config.first_order_coupon.label):'لا — غير مفعل أو لا كوبون معتمد'}</small>
        </div></div>`;
    }
    const fn=data.store_funnel;
    if($13('mkFunnel')) $13('mkFunnel').innerHTML=fn?`<div class="line"><div>
      <b>آخر ${fn.period_days} أيام: زيارة ${fn.counts.visit} · سلة ${fn.counts.cart} · بدء طلب ${fn.counts.checkout_start} · طلب ${fn.counts.order} · إلغاء ${fn.counts.cancelled} · ترك سلة ${fn.counts.cart_abandoned}</b>
      <small>زيارة→سلة ${fn.rates.visit_to_cart_pct??'—'}% · سلة→بدء ${fn.rates.cart_to_checkout_pct??'—'}% · بدء→طلب ${fn.rates.checkout_to_order_pct??'—'}% · زيارة→طلب ${fn.rates.visit_to_order_pct??'—'}% · ترك من السلال ${fn.rates.abandon_pct_of_carts??'—'}% · إلغاء من الطلبات ${fn.rates.cancel_pct_of_orders??'—'}%</small>
      <small>أسباب ترك السلة: ${fn.reasons.length?fn.reasons.map(r=>esc13(r.label)+' '+r.count).join(' · '):'لا أسباب مذكورة بعد'}${fn.avg_cart_value_sar!=null?' · متوسط سلة '+fn.avg_cart_value_sar+' ر.س':''}</small>
      <small>${fn.suggestion?esc13(fn.suggestion.text):esc13(fn.note)}</small>
      </div></div>`:'<p class="hint">قياس التحويل للمالك فقط.</p>';
    $13('mkSuggestions').innerHTML = (data.suggestions || []).length
      ? data.suggestions.map(s => `<div class="line"><div>
          <b>${esc13(s.title)}</b>
          <small>${esc13(s.reason)}</small>
          <small>المصدر: ${esc13(s.source_metric.label)} = ${esc13(s.source_metric.value)} (${esc13(s.source_metric.period)})</small>
          <small>الخطوة: ${esc13(s.step)}</small>
          <small>القياس: ${esc13(s.measurement)}</small>
          ${s.coupon ? `<small>كوبون مقترح باعتماد الحملة: ${esc13(s.coupon.code)} — ${s.coupon.kind === 'free_delivery' ? 'توصيل مجاني' : s.coupon.value + (s.coupon.kind === 'percent' ? '%' : ' ر.س')} لطلب ${s.coupon.min_subtotal} ر.س فأكثر، حد ${s.coupon.max_uses} استخداماً</small>` : ''}
          </div>${me.role === 'owner'
            ? `<button type="button" data-mk-suggest="${esc13(s.key)}">اعتماد الاقتراح كمسودة حملة</button>` : ''}</div>`).join('')
      : `<p class="hint">${esc13(data.suggestion_note || 'لا اقتراحات بعد.')}</p>`;
    $13('mkCampaigns').innerHTML = (data.campaigns || []).length
      ? data.campaigns.map(c => `<div class="line"><div>
          <b>${esc13(c.title)} — ${esc13(c.status_ar)}</b>
          <small>${esc13(c.channel_ar)} · ${esc13(c.audience_ar)}${c.city ? ' · ' + esc13(c.city) : ''}${c.branch_name ? ' · ' + esc13(c.branch_name) : ''}${c.product_name ? ' · ' + esc13(c.product_name) : ''}</small>
          <small>ميزانية ${c.budget_sar ?? 'غير مدخلة'} ر.س · مصروف ${c.spent_sar || 0} ر.س · حد رسائل ${c.max_messages} · مرسل رسمياً ${c.sent_count || 0}${c.scheduled_at ? ' · موعد ' + esc13(c.scheduled_at.replace('T', ' ').slice(0, 16)) : ''}</small>
          ${c.coupon_code ? `<small>كوبون ${esc13(c.coupon_code)}${c.status === 'draft' ? ' (لا يعمل قبل اعتماد الحملة)' : ' (مفعل باعتماد الحملة)'}</small>` : ''}
          <small style="white-space:pre-wrap">${esc13(c.copy_text)}</small>
          ${c.content_pack ? `<small>حزمة محتوى: إنستقرام وواتساب جاهزان للنسخ · رابط QR: ${esc13(c.content_pack.qr_target_url)}</small>` : ''}
          <small id="mkResults-${c.id}"></small></div>
          <span>
          ${c.status === 'draft' && me.role === 'owner' ? `<button type="button" data-mk-camp="approve" data-id="${c.id}">اعتماد الإدارة</button>` : ''}
          ${['approved', 'scheduled', 'running'].includes(c.status) ? `<button type="button" data-mk-dispatch="${c.id}">تجهيز الجمهور / إرسال بقناة مفعلة</button>` : ''}
          ${['approved', 'scheduled', 'running'].includes(c.status) ? `<button type="button" data-mk-camp="pause" data-id="${c.id}">إيقاف مؤقت</button>` : ''}
          ${c.status === 'paused' && me.role === 'owner' ? `<button type="button" data-mk-camp="approve" data-id="${c.id}">استئناف باعتماد</button>` : ''}
          ${me.role === 'owner' && !['completed', 'cancelled'].includes(c.status) ? `<button type="button" data-mk-camp="complete" data-id="${c.id}">إكمال</button><button type="button" data-mk-camp="cancel" data-id="${c.id}">إلغاء</button>` : ''}
          <button type="button" data-mk-copy="${c.id}">نسخ واتساب</button>
          <button type="button" data-mk-copy-ig="${c.id}">نسخ إنستقرام</button>
          <button type="button" data-mk-copy-qr="${c.id}">نسخ رابط QR</button>
          <a class="button" target="_blank" rel="noopener" href="${esc13(c.whatsapp_share_link)}">مشاركة واتساب يدوياً</a>
          <button type="button" data-mk-results="${c.id}">النتائج قبل/بعد</button>
          ${me.role === 'owner' ? `<button type="button" data-mk-spend="${c.id}">تسجيل مصروف فعلي</button>` : ''}
          </span></div>`).join('')
      : '<p class="hint">لا حملات بعد. أنشئ مسودة ثم اعتمدها من الإدارة العليا.</p>';
    $13('mkAutomations').innerHTML = (data.automations || []).length
      ? data.automations.map(a => `<div class="line"><div>
          <b>${esc13(a.title)} — ${a.status === 'active' ? 'مفعلة باعتماد' : a.status === 'paused' ? 'موقوفة' : 'مسودة'}</b>
          <small>${esc13(a.trigger_ar)} · ${esc13(a.channel_ar)} · ${esc13(a.audience_ar)}</small>
          <small>تأخير ${a.delay_days} يوم · عدم طلب ${a.inactivity_days} يوم · حد العميل ${a.max_per_customer} · تهدئة ${a.cooldown_days} يوم · شهري ${a.used_this_month}/${a.monthly_limit}</small>
          <small style="white-space:pre-wrap">${esc13(a.message_preview)}</small></div>
          <span>${a.status !== 'active' && me.role === 'owner'
            ? `<button type="button" data-mk-auto="approve" data-id="${a.id}">اعتماد وتفعيل</button>` : ''}
          ${a.status === 'active' ? `<button type="button" data-mk-auto="pause" data-id="${a.id}">إيقاف</button>` : ''}</span></div>`).join('')
      : '<p class="hint">لا أتمتات بعد. اختر قالباً واحفظه مسودة ثم اعتمده.</p>';
    $13('mkOptouts').innerHTML = (optouts.rows || []).length
      ? '<p class="hint">إلغاءات اشتراك: ' + optouts.rows.slice(0, 10)
          .map(o => `${esc13(o.phone)} (${esc13(o.channel)})`).join('، ') + '</p>' : '';
    const pending = (data.campaigns || []).filter(c => c.status === 'draft').length
      + (data.automations || []).filter(a => a.status === 'draft').length;
    for (const id of ['badge-marketing', 'navbadge-marketing']) {
      const el = document.getElementById(id);
      if (el) { el.hidden = !pending; el.textContent = pending || ''; }
    }
  } catch (e) { if ($13('mkOut')) $13('mkOut').textContent = e.message; }
}
window.loadMarketing = loadMarketing;

document.addEventListener('DOMContentLoaded', () => {
  const on = (id, fn) => { if ($13(id)) $13(id).onclick = async () => {
    try { await fn(); } catch (e) { toast(e.message); } }; };
  document.querySelectorAll('#tabs button').forEach(b =>
    b.addEventListener('click', () => { if (b.dataset.tab === 'marketing') loadMarketing(); }));
  on('mkLoad', loadMarketing);
  on('mkPreview', async () => {
    const r = await api('/api/marketing/audience/preview', { method: 'POST', body: JSON.stringify({
      audience: $13('mkAudience').value, channel: $13('mkChannel').value,
      branch_id: $13('mkBranch').value ? Number($13('mkBranch').value) : null,
      city: $13('mkCity').value || null }) });
    $13('mkPreviewOut').textContent = `الجمهور المؤهل: ${r.count} عميلاً. ${r.note}`;
  });
  on('mkCreate', async () => {
    const c = await api('/api/marketing/campaigns', { method: 'POST', body: JSON.stringify({
      title: $13('mkTitle').value, channel: $13('mkChannel').value,
      audience: $13('mkAudience').value,
      branch_id: $13('mkBranch').value ? Number($13('mkBranch').value) : null,
      city: $13('mkCity').value || null,
      product_id: $13('mkProduct').value ? Number($13('mkProduct').value) : null,
      goal: $13('mkGoal').value,
      budget_sar: $13('mkBudget').value === '' ? null : Number($13('mkBudget').value),
      max_messages: Number($13('mkMaxMsgs').value || 100),
      scheduled_at: $13('mkScheduled').value || null,
      ends_at: $13('mkEnds').value || null,
      coupon_code: $13('mkCoupon').value || null,
      coupon_kind: $13('mkCouponKind').value,
      coupon_value: Number($13('mkCouponValue').value || 0),
      coupon_min_subtotal: Number($13('mkCouponMin').value || 0),
      coupon_max_uses: Number($13('mkCouponUses').value || 50),
      message: $13('mkMessage').value || null }) });
    toast(`حُفظت الحملة مسودة: ${c.title}. الاعتماد للإدارة العليا قبل الكوبون أو الإرسال.`);
    loadMarketing();
  });
  on('mkIncentiveSave', async () => {
    await api('/api/settings', { method: 'PUT', body: JSON.stringify({
      store_incentives_enabled: $13('incEnabled').value,
      incentive_free_delivery: $13('incFree').value,
      incentive_quick_reorder: $13('incReorder').value,
      incentive_boxes: $13('incBoxes').value,
      incentive_loyalty: $13('incLoyalty').value,
      incentive_tracking_push: $13('incPush').value,
      incentive_card_enabled: $13('incCard').value,
      incentive_card_cooldown_days: $13('incCooldown').value,
      incentive_first_order_enabled: $13('incFirst').value,
      incentive_first_order_coupon_code: $13('incFirstCode').value.trim().toUpperCase(),
      marketing_max_discount_pct: $13('incMaxDiscount').value }) });
    toast('حُفظت حوافز المتجر.'); loadMarketing();
  });
  on('mkFirstCouponApprove', async () => {
    const r = await api('/api/marketing/first-order-coupon', { method: 'POST', body: JSON.stringify({
      code: $13('incFirstCode').value.trim().toUpperCase(),
      kind: $13('incFirstKind').value,
      value: Number($13('incFirstValue').value || 0),
      days: Number($13('incFirstDays').value || 0),
      max_uses: Number($13('incFirstUses').value || 0),
      min_subtotal: Number($13('incFirstMin').value || 0),
      enabled: $13('incFirst').value === '1' }) });
    toast(r.note); loadMarketing();
  });
  on('mkAutoCreate', async () => {
    await api('/api/marketing/automations', { method: 'POST', body: JSON.stringify({
      trigger_key: $13('mkTrigger').value, channel: $13('mkAutoChannel').value,
      branch_id: $13('mkAutoBranch').value ? Number($13('mkAutoBranch').value) : null,
      delay_days: Number($13('mkAutoDelay').value || 0),
      inactivity_days: Number($13('mkAutoInactive').value || 30),
      max_per_customer: Number($13('mkAutoMaxCust').value || 3),
      cooldown_days: Number($13('mkAutoCooldown').value || 14),
      monthly_limit: Number($13('mkAutoMonthly').value || 200),
      coupon_code: $13('mkAutoCoupon').value || null }) });
    toast('حُفظت الأتمتة مسودة؛ اعتماد الإدارة العليا يفعّلها.');
    loadMarketing();
  });
  on('mkRunAutos', async () => {
    const r = await api('/api/marketing/automations/run', { method: 'POST', body: '{}' });
    const sent = r.results.reduce((s, x) => s + x.sent, 0);
    const queued = r.results.reduce((s, x) => s + x.queued_manual, 0);
    $13('mkOut').textContent = `شُغّلت ${r.ran} أتمتة معتمدة: مرسل رسمياً ${sent}، مجهز يدوياً ${queued}. ${r.note}`;
    loadMarketing();
  });
  on('mkOptout', async () => {
    const r = await api('/api/marketing/optouts', { method: 'POST',
      body: JSON.stringify({ phone: $13('mkOptPhone').value, channel: 'all' }) });
    toast(r.note); loadMarketing();
  });
  on('mkOccSave', async () => {
    await api('/api/marketing/customer-occasion', { method: 'POST', body: JSON.stringify({
      phone: $13('mkOccPhone').value, birthday_md: $13('mkBirthday').value || null,
      occasion_date: $13('mkOccDate').value || null, occasion_label: $13('mkOccLabel').value,
      consent: $13('mkOccConsent').value === '1' }) });
    toast('حُفظت بيانات المناسبة بموافقة العميل.');
  });
  document.addEventListener('click', async e => {
    const suggest = e.target.closest('[data-mk-suggest]');
    const camp = e.target.closest('[data-mk-camp]');
    const dispatch = e.target.closest('[data-mk-dispatch]');
    const copy = e.target.closest('[data-mk-copy]');
    const copyIg = e.target.closest('[data-mk-copy-ig]');
    const copyQr = e.target.closest('[data-mk-copy-qr]');
    const results = e.target.closest('[data-mk-results]');
    const spend = e.target.closest('[data-mk-spend]');
    const auto = e.target.closest('[data-mk-auto]');
    try {
      if (suggest) {
        const r = await api('/api/marketing/suggestions/approve', { method: 'POST',
          body: JSON.stringify({ key: suggest.dataset.mkSuggest }) });
        toast(r.note); loadMarketing();
      } else if (camp) {
        await api(`/api/marketing/campaigns/${camp.dataset.id}/${camp.dataset.mkCamp}`,
          { method: 'POST', body: '{}' });
        toast('تم تحديث الحملة.'); loadMarketing();
      } else if (dispatch) {
        const confirmSend = me.role === 'owner' && mkData?.official_whatsapp_configured
          && mkData?.marketing_enabled
          ? confirm('واتساب الرسمي والتسويق مفعلان. إرسال فعلي الآن ضمن الحد والموافقات؟ إلغاء = تجهيز روابط يدوية فقط.')
          : false;
        const r = await api(`/api/marketing/campaigns/${dispatch.dataset.mkDispatch}/dispatch`,
          { method: 'POST', body: JSON.stringify({ confirm_send: confirmSend }) });
        $13('mkOut').textContent = r.note + (r.audience_count !== undefined
          ? ` الجمهور ${r.audience_count}، مرسل ${r.sent || 0}، يدوي ${r.queued_manual || 0}.` : '');
        if (r.recipients?.length) $13('mkOut').innerHTML += '<br>' + r.recipients.slice(0, 20)
          .map(x => x.whatsapp_link
            ? `<a target="_blank" rel="noopener" href="${esc13(x.whatsapp_link)}">واتساب ${esc13(x.name || x.phone)} (يدوي)</a>`
            : esc13(x.phone)).join(' · ');
        loadMarketing();
      } else if (copy || copyIg || copyQr) {
        const el = copy || copyIg || copyQr;
        const c = (mkData?.campaigns || []).find(x => x.id === Number(el.dataset.mkCopy || el.dataset.mkCopyIg || el.dataset.mkCopyQr));
        if (c) { await navigator.clipboard.writeText(copyIg ? c.content_pack.instagram_caption
          : copyQr ? c.content_pack.qr_target_url : c.copy_text); toast('نُسخ المحتوى.'); }
      } else if (results) {
        const r = await api(`/api/marketing/campaigns/${results.dataset.mkResults}/results`);
        const el = $13('mkResults-' + results.dataset.mkResults);
        if (el) el.textContent = `طلبات الكوبون ${r.orders} · مبيعات ${r.sales_sar} ر.س · خصومات ${r.discount_sar} ر.س`
          + ` · متوسط سلة ${r.avg_basket_sar ?? '—'} ر.س · تكلفة الطلب ${r.cost_per_order_sar ?? 'غير محسوبة'}`
          + ` · قبل: ${r.before ? r.before.orders_per_day + ' طلب/يوم' : '—'} · بعد: ${r.after.orders_per_day} طلب/يوم. ${r.cost_note}`;
      } else if (spend) {
        const v = prompt('المصروف الفعلي للحملة ر.س:');
        if (v === null || v === '') return;
        await api(`/api/marketing/campaigns/${spend.dataset.mkSpend}/spend`,
          { method: 'POST', body: JSON.stringify({ spent_sar: Number(v) }) });
        toast('سُجل المصروف الفعلي.'); loadMarketing();
      } else if (auto) {
        await api(`/api/marketing/automations/${auto.dataset.id}/${auto.dataset.mkAuto}`,
          { method: 'POST', body: '{}' });
        toast('تم تحديث الأتمتة.'); loadMarketing();
      }
    } catch (err) { toast(err.message); }
  });
});
