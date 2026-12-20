'use strict';
/* ADRA restaurant onboarding wizard + owner restaurant switcher. */
const $8 = id => document.getElementById(id);
let restDraftId = null, restExample = '';

async function loadRestaurants() {
  try {
    const d = await api('/api/restaurants');
    restExample = d.example_brief || '';
    const rows = d.rows || [];
    if ($8('restaurantList')) $8('restaurantList').innerHTML =
      '<h4>مطاعمك في أدرى</h4>' + rows.map(r =>
        `<div class="row wrap"><b>${esc(r.name)}</b><span>${r.branches_count} فرع · ${r.products_count} منتج</span>
         ${r.active ? '<span class="badge">المطعم الحالي</span>'
           : `<button type="button" onclick="switchRestaurant(${r.id})">التبديل إليه</button>`}
         <a href="${esc(r.store_path)}" target="_blank" rel="noopener">متجره ${esc(r.store_path)}</a></div>`).join('');
    const wrap = $8('restaurantSwitchWrap'), sel = $8('restaurantSwitch');
    if (wrap && sel && me?.role === 'owner') {
      wrap.hidden = rows.length < 2;
      sel.innerHTML = rows.map(r => `<option value="${r.id}" ${r.active ? 'selected' : ''}>${esc(r.name)}</option>`).join('');
      const active = rows.find(r => r.active);
      if (active && $8('storeLink')) $8('storeLink').href = active.store_path;
    }
    const drafts = await api('/api/restaurants/drafts').catch(() => ({ rows: [] }));
    if ($8('restDraftList')) $8('restDraftList').innerHTML = (drafts.rows || []).map(x =>
      `<div class="row wrap"><span>#${x.id} ${esc(x.name || 'بلا اسم')} — ${x.status === 'created' ? 'أُنشئ' : 'مسودة'}</span>
       <button type="button" onclick="openRestDraft(${x.id})">فتح</button></div>`).join('') || '<p class="hint">لا مسودات بعد.</p>';
  } catch (e) { if ($8('restOut')) $8('restOut').textContent = e.message; }
}
window.switchRestaurant = async orgId => {
  try {
    const r = await api('/api/restaurants/switch', { method: 'POST', body: JSON.stringify({ org_id: orgId }) });
    toast('أنت الآن تدير: ' + r.restaurant.name + ' — تُحدّث الواجهة');
    setTimeout(() => location.reload(), 600);
  } catch (e) { toast(e.message); }
};
if ($8('restaurantSwitch')) $8('restaurantSwitch').onchange = e => switchRestaurant(Number(e.target.value));

function renderRestDraft(draft, modeAr) {
  if ($8('restMode')) $8('restMode').textContent = modeAr || '';
  if ($8('restDraftJson')) $8('restDraftJson').value = JSON.stringify(draft, null, 2);
  const r = draft.restaurant || {}, s = draft.settings || {};
  if ($8('restDraftSummary')) $8('restDraftSummary').innerHTML = `
    <h4>ملخص المسودة للمراجعة</h4>
    <p><b>${esc(r.name || '—')}</b> · ${esc(r.activity || 'نشاط غير مذكور')} · ${esc(r.city || 'مدينة غير مذكورة')}
       · واتساب ${esc(r.whatsapp || 'غير مذكور')} · رابط المتجر بعد الاعتماد: /store/${esc(r.slug || '')}</p>
    <p>الفروع: ${(draft.branches || []).map(b => esc(b.name)).join('، ') || '—'}</p>
    <p>التصنيفات: ${(draft.categories || []).map(esc).join('، ') || '—'}</p>
    <div class="scroll"><table><tr><th>المنتج</th><th>التصنيف</th><th>الوحدة</th><th>السعر</th></tr>
    ${(draft.products || []).map(p => `<tr><td>${esc(p.name)}</td><td>${esc(p.category)}</td><td>${esc(p.unit)}</td>
      <td>${p.price == null ? 'غير مذكور — يُكمل أو يُؤكد عند الطلب' : p.price + ' ر.س'}</td></tr>`).join('')}</table></div>
    <p>أوقات العمل: ${esc(s.open_time || 'غير مذكورة')}–${esc(s.close_time || '')} ·
       توصيل: ${s.delivery_fee ?? 'افتراضي موسوم'} · حد أدنى: ${s.delivery_min_order ?? 'افتراضي موسوم'} ·
       مجاني فوق: ${s.delivery_free_over ?? 'افتراضي موسوم'} · حد هدر مقترح: ${s.waste_limit_pct_proposed ?? 5}%</p>
    <p>أدوار مقترحة بلا كلمات مرور: ${(draft.roles_proposed || []).map(x => esc(x.label)).join('، ')}</p>
    <p>قوالب جاهزة: كاشير ومستودع ومعمل وطلبات ومناديب وتنبيهات (تفاصيلها في JSON).</p>
    ${(draft.missing || []).length ? `<p class="error">ناقص يحتاج إكمالك: ${draft.missing.map(esc).join('؛ ')}</p>` : '<p>لا نواقص ظاهرة.</p>'}
    <p class="hint">${(draft.proposed_notes || []).map(esc).join(' ')}</p>`;
}
window.openRestDraft = async id => {
  try {
    const d = await api('/api/restaurants/drafts/' + id);
    restDraftId = d.id;
    if ($8('restBrief')) $8('restBrief').value = d.brief;
    renderRestDraft(d.draft, d.status === 'created' ? 'هذه المسودة أُنشئت بالفعل.' : 'مسودة محفوظة للمراجعة.');
  } catch (e) { toast(e.message); }
};
if ($8('restExampleBtn')) $8('restExampleBtn').onclick = async () => {
  if (!restExample) await loadRestaurants();
  $8('restBrief').value = restExample;
  toast('مثال تجريبي فقط — عدّل الاسم والمنتجات والرقم قبل أي اعتماد حقيقي');
};
if ($8('restAnalyzeBtn')) $8('restAnalyzeBtn').onclick = async () => {
  try {
    $8('restOut').textContent = 'جارٍ تحليل النبذة وتجهيز المسودة…';
    const d = await api('/api/restaurants/analyze', { method: 'POST',
      body: JSON.stringify({ brief: $8('restBrief').value }) });
    restDraftId = d.id;
    renderRestDraft(d.draft, d.mode_ar);
    $8('restOut').textContent = 'المسودة جاهزة للمراجعة والتعديل. لا شيء أُنشئ بعد.';
    loadRestaurants();
  } catch (e) { $8('restOut').textContent = e.message; }
};
function editedDraft() {
  try { return JSON.parse($8('restDraftJson').value); }
  catch (e) { throw new Error('JSON المسودة غير صالح؛ صحّحه قبل الحفظ أو الاعتماد'); }
}
if ($8('restSaveDraftBtn')) $8('restSaveDraftBtn').onclick = async () => {
  if (!restDraftId) return toast('حلّل نبذة أولاً');
  try {
    const d = await api('/api/restaurants/drafts/' + restDraftId,
      { method: 'PUT', body: JSON.stringify({ draft: editedDraft() }) });
    renderRestDraft(d.draft, 'حُفظ تعديل المسودة بعد تنقيته من أي سعر أو رقم غير مذكور في النبذة.');
    toast('حُفظت المسودة');
  } catch (e) { toast(e.message); }
};
if ($8('restApproveBtn')) $8('restApproveBtn').onclick = async () => {
  if (!restDraftId) return toast('حلّل نبذة أولاً');
  if (!confirm('اعتماد إنشاء المطعم كاملاً معزولاً عن درة العنب؟ راجع المسودة والنواقص أولاً.')) return;
  try {
    const d = await api('/api/restaurants/drafts/' + restDraftId + '/approve',
      { method: 'POST', body: JSON.stringify({ draft: editedDraft() }) });
    $8('restOut').innerHTML = `أُنشئ <b>${esc(d.name)}</b>: ${d.branches} فرع و${d.products} منتج. ` +
      `متجره: <a href="${esc(d.store_path)}" target="_blank" rel="noopener">${esc(d.store_path)}</a>. ${esc(d.note)}`;
    toast('أُنشئ المطعم كاملاً');
    loadRestaurants();
  } catch (e) { $8('restOut').textContent = e.message; }
};
document.querySelectorAll('#tabs button').forEach(b => b.addEventListener('click', () => {
  if (b.dataset.tab === 'restaurants') loadRestaurants();
}));
/* populate switcher once the app is in (owner only; harmless otherwise) */
const restBoot = setInterval(() => {
  if (typeof me !== 'undefined' && me) { clearInterval(restBoot); if (me.role === 'owner') loadRestaurants(); }
}, 800);
setTimeout(() => clearInterval(restBoot), 30000);
