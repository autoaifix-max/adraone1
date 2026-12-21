'use strict';
/* Owner overview icon + sections audit (2026-12-21): merged duplicate
 * icons into their main section (factory->lab, dash/todaynow->overview/
 * smart, growth->marketing/settings, chat->smart, restaurants/platform/
 * modern->settings). Panels, data and APIs are untouched and reachable
 * via in-section buttons; loaders below keep merged panels working. */
const $16 = id => document.getElementById(id);

async function loadOwnerOverview() {
  if (!$16('ovCards')) return;
  $16('ovOut').textContent = 'جارٍ تحديث النظرة العامة…';
  try {
    const d = await api('/api/owner/overview');
    $16('ovOut').textContent = `${d.date} · ${d.note} · الكاش والشبكة من ${d.money.entered_branches}/${d.money.total_branches} فرع أدخل مالياته`;
    $16('ovDecision').innerHTML = d.decision_one
      ? `<div class="line ov-decision"><div><b>قرار واحد الآن: ${esc(d.decision_one.title)}</b><small>${esc(d.decision_one.action || '')}</small></div><button type="button" data-goto="smart">اعتماد ومقترحات</button></div>`
      : '<p class="hint">لا قرار معلق الآن.</p>';
    $16('ovCards').innerHTML = d.cards.map(c => `
      <button type="button" class="ov-card sev-${c.severity || 0}" data-goto="${esc(c.target)}">
        <span class="ov-label">${esc(c.label)}</span>
        <b class="ov-value">${esc(c.value)}${c.unit ? ' ' + esc(c.unit) : ''}</b>
        ${c.sub ? `<small>${esc(c.sub)}</small>` : ''}
      </button>`).join('');
    $16('ovBranches').innerHTML = `<table><tr><th>الفرع</th><th>الحالة</th><th>طلبات</th><th>مبيعات مسلّمة</th><th>مباع مسجل</th><th>هدر</th><th>كاش</th><th>شبكة</th><th>مصروفات</th><th>صافي مدخل</th></tr>`
      + d.branches.map(b => `<tr><td><b>${esc(b.branch)}</b></td><td>${esc(b.status_ar || b.status)}</td>
        <td>${b.orders} (مسلّم ${b.delivered})</td><td>${money(b.sales_sar)} ر.س</td><td>${b.sold_recorded}</td>
        <td>${b.waste} (${b.waste_pct}%)</td>
        <td>${b.cash_sar === null ? 'غير مدخل' : money(b.cash_sar)}</td>
        <td>${b.card_sar === null ? 'غير مدخل' : money(b.card_sar)}</td>
        <td>${money(b.expenses_sar)}</td><td>${b.net_sar === null ? '—' : money(b.net_sar)}</td></tr>`).join('')
      + '</table>';
    $16('ovProblems').innerHTML = d.problems.length
      ? d.problems.map(p => `<div class="line"><div><b>${esc(p.title)}</b><small>${esc(p.reason)} · ${esc(p.evidence || '')}</small><small>الخطوة: ${esc(p.action)}</small></div></div>`).join('')
      : '<p>لا مشاكل مرصودة الآن من بيانات فعلية.</p>';
    bindOverviewGoto();
  } catch (e) { $16('ovOut').textContent = e.message; }
}
function bindOverviewGoto() {
  document.querySelectorAll('#tab-overview [data-goto]').forEach(b => {
    if (b.dataset.bound16) return; b.dataset.bound16 = '1';
    b.onclick = () => { showTab(b.dataset.goto); loadMergedSection(b.dataset.goto); };
  });
}
/* merged panels keep their loaders when opened from inside a main section */
function loadMergedSection(name) {
  const call = fn => { try { if (typeof window[fn] === 'function') window[fn](); } catch (e) {} };
  if (name === 'factory') { call('fillFactory'); call('loadFactory'); }
  if (name === 'dash') call('loadDash');
  if (name === 'todaynow') { call('loadTodayNow'); call('loadForecast'); call('loadWeekly'); }
  if (name === 'chat') call('loadAiStatus');
  if (name === 'platform') { call('loadPlatform'); call('loadLaunch'); }
  if (name === 'modern') call('loadModern');
  if (name === 'restaurants') call('loadRestaurants');
  if (name === 'overview') loadOwnerOverview();
}
document.querySelectorAll('[data-goto]').forEach(b =>
  b.addEventListener('click', () => setTimeout(() => loadMergedSection(b.dataset.goto), 60)));
document.querySelectorAll('#tabs button').forEach(b =>
  b.addEventListener('click', () => { if (b.dataset.tab === 'overview') loadOwnerOverview(); }));
if ($16('ovLoad')) $16('ovLoad').onclick = loadOwnerOverview;

/* role visibility: owner overview owner-only; lab/purchasing/courier see
 * their work only instead of every icon. Server permissions unchanged. */
const ROLE_SECTIONS = {
  lab_manager: ['home', 'labapp', 'factory', 'purchases', 'alerts'],
  purchasing_manager: ['home', 'purchases', 'warehouse', 'alerts'],
  courier: ['home', 'couriers', 'courier-app', 'alerts'],
};
function applyRoleSections() {
  if (typeof me === 'undefined' || !me) return false;
  const owner = me.role === 'owner';
  document.querySelectorAll('[data-owner-only]').forEach(el => { el.hidden = !owner; });
  const allowed = ROLE_SECTIONS[me.role];
  if (allowed) {
    document.querySelectorAll('.app-tile').forEach(t => { t.hidden = !allowed.includes(t.dataset.app); });
    document.querySelectorAll('#tabs button').forEach(t => { t.hidden = !allowed.includes(t.dataset.tab); });
    document.querySelectorAll('#bottomNav button').forEach(t => { t.hidden = !allowed.includes(t.dataset.nav); });
  }
  return true;
}
const roleIv = setInterval(() => { if (applyRoleSections()) clearInterval(roleIv); }, 600);
setTimeout(() => clearInterval(roleIv), 30000);

/* badges refresh without opening sections; alerts dedupe server-side */
setInterval(() => {
  if (typeof me !== 'undefined' && me && !document.hidden && typeof loadHome === 'function') loadHome();
}, 60000);
