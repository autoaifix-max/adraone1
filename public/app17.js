'use strict';
/* إدارة العملاء: ملف موحد وشرائح واستيراد قوائم فروع بمعاينة
   وقياس عودة الاستعادة. لا حفظ استيراد قبل تأكيد المالك،
   والموافقة غير المذكورة لا تُسوّق. */
const $17 = id => document.getElementById(id);
const esc17 = s => String(s ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let crmImportPayload = null;

async function loadCrm() {
  if (!$17('crmList') || !me) return;
  const q = new URLSearchParams({
    segment: $17('crmSegment').value || 'all',
    inactivity_days: $17('crmInactive').value || 30,
    ...( $17('crmCity').value ? { city: $17('crmCity').value } : {}),
    ...( $17('crmBranch').value ? { branch_id: $17('crmBranch').value } : {}),
    ...( $17('crmQ').value.trim() ? { q: $17('crmQ').value.trim() } : {}) });
  const data = await api('/api/crm/customers?' + q);
  if (!$17('crmSegment').dataset.filled) {
    $17('crmSegment').innerHTML = Object.entries(data.segments)
      .map(([k, v]) => `<option value="${k}">${esc17(v)}</option>`).join('');
    $17('crmCity').innerHTML = '<option value="">كل المدن</option>'
      + data.cities.map(c => `<option value="${esc17(c)}">${esc17(c)}</option>`).join('');
    const branchOpts = '<option value="">كل الفروع</option>' + data.branches
      .map(b => `<option value="${b.id}">${esc17(b.city)} — ${esc17(b.name_ar)}</option>`).join('');
    $17('crmBranch').innerHTML = branchOpts;
    $17('crmImpBranch').innerHTML = '<option value="">حسب عمود الفرع/المدينة</option>'
      + data.branches.map(b => `<option value="${b.id}">${esc17(b.city)} — ${esc17(b.name_ar)}</option>`).join('');
    $17('crmSegment').dataset.filled = '1';
  }
  $17('crmSummary').innerHTML = `<div class="line"><div>
    <b>العملاء ${data.summary.all} · جدد ${data.summary.new} · مرة ${data.summary.once} ·
    متكررون ${data.summary.repeat} · غائبون ${data.summary.inactive} ·
    أعلى إنفاقاً ${data.summary.high_value} · سلال متروكة ${data.summary.abandoned_cart}</b>
    <small>موافقون على التسويق ${data.summary.consented} · ألغوا الاشتراك ${data.summary.opted_out} ·
    المعروض الآن ${data.total}</small>
    <small>${esc17(data.note)}</small></div></div>`;
  $17('crmList').innerHTML = data.rows.length ? data.rows.map(r => `<div class="line"><div>
    <b>${esc17(r.name || 'عميل')} — <span dir="ltr">${esc17(r.phone)}</span></b>
    <small>${esc17(r.city || 'مدينة غير محددة')}${r.branch_names.length ? ' · ' + esc17(r.branch_names.join('، ')) : ''}
    · طلبات ${r.order_count} (مسلّم ${r.delivered_count}) · إنفاق ${r.total_spent_sar} ر.س
    · متوسط سلة ${r.avg_basket_sar ?? '—'} ر.س · آخر طلب ${r.last_at ? esc17(r.last_at.slice(0, 10)) : 'لا طلب بعد'}${r.days_since_last !== null ? ' (قبل ' + r.days_since_last + ' يوم)' : ''}
    · ولاء ${r.points_balance} نقطة</small>
    <small>تسويق: ${r.opted_out ? 'ألغى الاشتراك — ممنوع' : r.marketing_consent ? 'موافق' + (r.whatsapp_consent ? ' وواتساب موافق' : '') : 'غير موافق — لا يُسوّق له'}
    ${r.source ? ' · المصدر: ' + esc17(r.source) : ''}</small></div>
    <span><button type="button" data-crm-detail="${esc17(r.phone)}">الملف</button>
    ${r.marketing_consent && !r.opted_out
      ? `<a class="button" target="_blank" rel="noopener" href="https://wa.me/${esc17(r.phone)}">واتساب يدوي</a>` : ''}
    </span></div>`).join('')
    : '<p class="hint">لا عملاء في هذه الشريحة بعد. استورد قائمة فرع بالمعاينة أدناه أو شغّل المتجر.</p>';
}
window.loadCrm = loadCrm;

async function crmImportPayloadFromForm() {
  const payload = {
    branch_id: $17('crmImpBranch').value ? Number($17('crmImpBranch').value) : null,
    consent_default: $17('crmImpConsent').value || null };
  const file = $17('crmImpFile').files?.[0];
  if (file) {
    const buf = await file.arrayBuffer();
    let bin = '';
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i += 0x8000)
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    payload.filename = file.name;
    payload.content_base64 = btoa(bin);
  } else payload.text = $17('crmImpText').value;
  return payload;
}

document.addEventListener('DOMContentLoaded', () => {
  const on = (id, fn) => { if ($17(id)) $17(id).onclick = async () => {
    try { await fn(); } catch (e) { toast(e.message); } }; };
  document.querySelectorAll('#tabs button').forEach(b =>
    b.addEventListener('click', () => { if (b.dataset.tab === 'marketing') loadCrm().catch(() => {}); }));
  on('crmLoad', loadCrm);
  on('crmRecoveryBtn', async () => {
    const r = await api('/api/crm/recovery?window_days=30');
    const line = x => `${esc17(x.title)}: مستهدف ${x.targeted} · عاد ${x.returned_customers}`
      + ` (${x.return_rate_pct ?? '—'}%) · طلبات عودة ${x.return_orders} · مبيعات ${x.return_sales_sar} ر.س`;
    $17('crmRecovery').innerHTML = `<div class="line"><div>
      <b>قياس عودة الاستعادة خلال ${r.window_days} يوماً</b>
      <small>أتمتات استعادة: ${r.recovery_automations.length
        ? r.recovery_automations.map(line).join(' | ') : 'لا أتمتات استعادة بعد'}</small>
      <small>حملات: ${r.campaigns.length ? r.campaigns.slice(0, 10).map(line).join(' | ') : 'لا حملات بعد'}</small>
      <small>${esc17(r.note)}</small></div></div>`;
  });
  on('crmImpPreview', async () => {
    crmImportPayload = await crmImportPayloadFromForm();
    const r = await api('/api/crm/import/preview',
      { method: 'POST', body: JSON.stringify(crmImportPayload) });
    $17('crmImpOut').innerHTML = `<div class="line"><div>
      <b>معاينة: ${r.total} صفاً — جديد ${r.counts.new || 0} · تحديث موجود ${r.counts.update_existing || 0}
      · مكرر بالقائمة ${r.counts.duplicate_file || 0} · غير صالح ${r.counts.invalid || 0}</b>
      <small>${esc17(r.note)}</small>
      ${r.rows.slice(0, 30).map(x => `<small>${x.row}. ${esc17(x.name || 'بلا اسم')} —
        <span dir="ltr">${esc17(x.phone)}</span> · ${esc17(x.branch_name || x.city || 'بلا فرع')} ·
        ${esc17(x.consent_label)}${x.opted_out ? ' · ألغى الاشتراك' : ''} · ${esc17(x.status)}${x.error ? ' — ' + esc17(x.error) : ''}</small>`).join('')}
      ${r.truncated ? '<small>…المعاينة تعرض أول 500 صف، والحفظ يشمل القائمة كاملة بعد إعادة فحص خادمية.</small>' : ''}
      </div></div>`;
    $17('crmImpCommit').hidden = me.role !== 'owner';
    if (me.role !== 'owner') toast('المعاينة جاهزة؛ حفظ القائمة للمالك فقط.');
  });
  on('crmImpCommit', async () => {
    if (!crmImportPayload) { toast('عاين القائمة أولاً.'); return; }
    if (!confirm('حفظ قائمة العملاء بعد المعاينة؟ الموافقة غير المذكورة تبقى غير موافق.')) return;
    const r = await api('/api/crm/import/commit',
      { method: 'POST', body: JSON.stringify({ ...crmImportPayload, confirm: true }) });
    toast(`حُفظت القائمة: جديد ${r.created} · تحديث ${r.updated} · تخطي ${r.skipped}.`);
    $17('crmImpCommit').hidden = true;
    loadCrm();
  });
  document.addEventListener('click', async e => {
    const detail = e.target.closest('[data-crm-detail]');
    const consentBtn = e.target.closest('[data-crm-consent]');
    try {
      if (detail) {
        const r = await api('/api/crm/customers/detail?phone='
          + encodeURIComponent(detail.dataset.crmDetail));
        const c = r.customer;
        $17('crmDetail').innerHTML = `<div class="line"><div>
          <b>ملف ${esc17(c.name || 'عميل')} — <span dir="ltr">${esc17(c.phone)}</span></b>
          <small>${esc17(c.city || '')} · طلبات ${c.order_count} · إنفاق ${c.total_spent_sar} ر.س ·
          متوسط سلة ${c.avg_basket_sar ?? '—'} · ولاء ${c.points_balance} نقطة ·
          تسويق ${c.opted_out ? 'ألغى الاشتراك' : c.marketing_consent ? 'موافق' : 'غير موافق'}</small>
          <small>آخر الطلبات: ${r.orders.length ? r.orders.slice(0, 8)
            .map(o => esc17(o.code) + ' ' + esc17(o.status) + ' ' + o.total_sar + ' ر.س').join(' · ') : 'لا طلبات بعد'}</small>
          <small>العناوين: ${r.addresses.length ? r.addresses.map(a => esc17(a.address)).join(' · ') : 'لا عنوان محفوظ'}</small>
          </div><span>
          ${c.marketing_consent && !c.opted_out
            ? `<button type="button" data-crm-consent="off" data-phone="${esc17(c.phone)}">إلغاء موافقة التسويق</button>`
            : `<button type="button" data-crm-consent="on" data-phone="${esc17(c.phone)}">تسجيل موافقة صريحة</button>`}
          </span></div>`;
      } else if (consentBtn) {
        const onConsent = consentBtn.dataset.crmConsent === 'on';
        const source = onConsent
          ? prompt('مصدر الموافقة الصريحة (مثال: وافق في المتجر / واتساب الفرع):') : 'إلغاء من إدارة العملاء';
        if (onConsent && !source) return;
        await api('/api/crm/customers/consent', { method: 'POST', body: JSON.stringify({
          phone: consentBtn.dataset.phone, marketing_consent: onConsent,
          whatsapp_consent: onConsent, consent_source: source }) });
        toast(onConsent ? 'سُجلت الموافقة بمصدرها.' : 'أُلغيت موافقة التسويق وسُجل إلغاء الاشتراك.');
        loadCrm();
      }
    } catch (err) { toast(err.message); }
  });
});
