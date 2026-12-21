'use strict';
/** ADRA customer management + branch list import (2026-12-21).
 *
 * Unified customer file keyed by phone: branch/city, orders, average
 * basket, last order, loyalty, marketing/WhatsApp consent and opt-out.
 * Segments: new / once / repeat / inactive / high value / abandoned
 * cart / branch. Import of per-branch WhatsApp/Excel/CSV lists is
 * preview-first (dedupe, branch, consent) and commits only with owner
 * confirmation; consent is never invented — an imported number without
 * explicit consent stays non-consented and receives no marketing.
 * Recovery measurement counts real delivered orders after a campaign /
 * automation message. No external send happens here. */
const { now } = require('./db');
const { assertCan, assertBranchAccess, allowedBranchIds } = require('./auth');
const { audit } = require('./audit');
const growth = require('./growth');
const marketing = require('./marketing');
const { parseCsv } = require('./importer');

const err = (m, code = 'VALIDATION') => { const e = new Error(m); e.code = code; return e; };
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const clean = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const SEGMENTS = {
  all: 'كل العملاء', new: 'جدد (أول طلب/إضافة خلال 30 يوماً)',
  once: 'طلبوا مرة واحدة', repeat: 'متكررون (طلبان مسلّمان فأكثر)',
  inactive: 'غائبون (لم يطلبوا منذ مدة)', high_value: 'أعلى إنفاقاً (أعلى 20%)',
  abandoned_cart: 'سلال متروكة مفتوحة', branch: 'عملاء فرع/مدينة',
  consented: 'موافقون على التسويق', opted_out: 'ألغوا الاشتراك',
};
const TEMPLATE_CSV = 'الاسم,الجوال,الفرع,المدينة,موافقة التسويق,موافقة واتساب,وسوم\n'
  + 'مثال عميل,05xxxxxxxx,القادسية,عنيزة,نعم,نعم,واتساب الفرع\n';
const validSaudiMobile = phone => /^9665\d{8}$/.test(phone);

async function branchesOf(db, orgId) {
  return db.prepare('SELECT id,name_ar,city,slug FROM branches WHERE org_id=? ORDER BY id').all(orgId);
}

async function buildRows(db, user) {
  const [stats, branches, optouts, carts] = await Promise.all([
    marketing.customerStats(db, user.org_id), branchesOf(db, user.org_id),
    marketing.optoutSet(db, user.org_id, 'all'),
    db.prepare(`SELECT phone,branch_id,total_sar,consent,created_at FROM abandoned_carts
      WHERE org_id=? AND status='open' ORDER BY id DESC`).all(user.org_id)]);
  const branchById = new Map(branches.map(b => [Number(b.id), b]));
  const cartByPhone = new Map();
  for (const c of carts) {
    const ph = growth.normalizePhone(c.phone);
    if (!cartByPhone.has(ph)) cartByPhone.set(ph, c);
  }
  const spenders = stats.filter(s => s.total_spent > 0)
    .sort((a, b) => b.total_spent - a.total_spent);
  const highCut = spenders.length
    ? spenders[Math.max(0, Math.ceil(spenders.length * 0.2) - 1)].total_spent : Infinity;
  const dayMs = 864e5, at = Date.now();
  const ageDays = iso => iso ? Math.floor((at - new Date(iso).getTime()) / dayMs) : null;
  return stats.map(s => {
    const c = s.customer;
    const home = c?.home_branch_id ? branchById.get(Number(c.home_branch_id)) : null;
    const lastOrder = s.orders[s.orders.length - 1] || null;
    const lastBranch = lastOrder ? branchById.get(Number(lastOrder.branch_id)) : null;
    const city = c?.city || home?.city || lastBranch?.city || null;
    const branchIds = [...new Set([...s.branch_ids.map(Number),
      ...(home ? [Number(home.id)] : [])])];
    const daysSince = ageDays(s.last_at);
    const segments = [];
    if ((s.first_at && ageDays(s.first_at) <= 30)
      || (!s.order_count && c?.created_at && ageDays(c.created_at) <= 30)) segments.push('new');
    if (s.delivered_count === 1) segments.push('once');
    if (s.delivered_count >= 2) segments.push('repeat');
    if (s.delivered_count >= 1 && daysSince !== null && daysSince >= 30) segments.push('inactive');
    if (s.total_spent > 0 && s.total_spent >= highCut) segments.push('high_value');
    if (cartByPhone.has(s.phone)) segments.push('abandoned_cart');
    if (branchIds.length || city) segments.push('branch');
    if (c?.marketing_consent) segments.push('consented');
    const optedOut = optouts.has(s.phone);
    if (optedOut) segments.push('opted_out');
    return {
      phone: s.phone, name: c?.name || lastOrder?.customer_name || null,
      customer_id: c?.id || null, city,
      home_branch_id: home?.id || null, home_branch_name: home?.name_ar || null,
      branch_ids: branchIds,
      branch_names: branchIds.map(id => branchById.get(id)?.name_ar).filter(Boolean),
      order_count: s.order_count, delivered_count: s.delivered_count,
      total_spent_sar: s.total_spent,
      avg_basket_sar: s.delivered_count
        ? r2(s.delivered.reduce((sum, o) => sum + (o.subtotal_sar ?? o.total_sar ?? 0), 0)
          / s.delivered_count) : null,
      first_at: s.first_at, last_at: s.last_at, days_since_last: daysSince,
      points_balance: c?.points_balance || 0,
      marketing_consent: !!(c?.marketing_consent) && !optedOut,
      whatsapp_consent: !!(c?.whatsapp_consent) && !optedOut,
      opted_out: optedOut, source: c?.source || (s.order_count ? 'طلبات أدرى' : null),
      consent_source: c?.consent_source || null,
      abandoned_cart: cartByPhone.has(s.phone)
        ? { total_sar: cartByPhone.get(s.phone).total_sar,
            consent: !!cartByPhone.get(s.phone).consent } : null,
      segments };
  });
}

async function visibleRows(db, user) {
  const rows = await buildRows(db, user);
  if (user.role === 'owner') return rows;
  const allowed = await allowedBranchIds(db, user);
  return rows.filter(r => r.branch_ids.some(id => allowed.includes(id)));
}

async function listCustomers(db, user, p = {}) {
  assertCan(user, 'marketing.read');
  const segment = p.segment || 'all';
  if (!SEGMENTS[segment]) throw err('شريحة عملاء غير معروفة');
  if (p.branch_id) await assertBranchAccess(db, user, Number(p.branch_id));
  const inactivity = Math.min(365, Math.max(1, Number(p.inactivity_days || 30) || 30));
  let rows = await visibleRows(db, user);
  const summary = {};
  for (const key of Object.keys(SEGMENTS))
    summary[key] = key === 'all' ? rows.length
      : key === 'inactive'
        ? rows.filter(r => r.delivered_count >= 1 && r.days_since_last >= inactivity).length
        : rows.filter(r => r.segments.includes(key)).length;
  if (segment === 'inactive')
    rows = rows.filter(r => r.delivered_count >= 1 && r.days_since_last >= inactivity);
  else if (segment !== 'all') rows = rows.filter(r => r.segments.includes(segment));
  if (p.branch_id) rows = rows.filter(r => r.branch_ids.includes(Number(p.branch_id)));
  if (p.city) rows = rows.filter(r => r.city === clean(p.city, 60));
  if (p.q) {
    const q = clean(p.q, 80);
    const qPhone = growth.normalizePhone(q);
    rows = rows.filter(r => (r.name || '').includes(q) || r.phone.includes(qPhone.slice(-9)));
  }
  rows.sort((a, b) => b.total_spent_sar - a.total_spent_sar
    || String(b.last_at || '').localeCompare(String(a.last_at || '')));
  const branches = (await branchesOf(db, user.org_id))
    .filter(b => user.role === 'owner' || (user.branches || []).some(x => x.id === b.id));
  return { rows: rows.slice(0, Math.min(500, Math.max(1, Number(p.limit || 200) || 200))),
    total: rows.length, segments: SEGMENTS, summary,
    cities: [...new Set(branches.map(b => b.city))], branches,
    inactivity_days: inactivity,
    note: 'ملف موحد برقم الجوال من طلبات فعلية وقوائم مستوردة بمعاينة؛ الموافقة لا تُخترع وإلغاء الاشتراك يمنع التسويق دائماً.' };
}

async function customerDetail(db, user, phoneRaw) {
  assertCan(user, 'marketing.read');
  const phone = growth.normalizePhone(phoneRaw);
  const row = (await visibleRows(db, user)).find(r => r.phone === phone);
  if (!row) throw err('عميل غير موجود في نطاقك', 'NOT_FOUND');
  const allowed = await allowedBranchIds(db, user);
  const orders = (await db.prepare(
    `SELECT id,code,branch_id,status,total_sar,subtotal_sar,discount_sar,coupon_code,
     channel,created_at,delivered_at FROM orders
     WHERE org_id=? AND customer_phone LIKE ? ORDER BY id DESC LIMIT 50`)
    .all(user.org_id, '%' + phone.slice(-9)))
    .filter(o => user.role === 'owner' || allowed.includes(Number(o.branch_id)));
  const addresses = row.customer_id ? await db.prepare(
    'SELECT label,address,zone FROM customer_addresses WHERE customer_id=? ORDER BY id DESC')
    .all(row.customer_id) : [];
  const loyalty = row.customer_id ? await db.prepare(
    `SELECT kind,points,note,created_at FROM loyalty_ledger
     WHERE org_id=? AND customer_id=? ORDER BY id DESC LIMIT 20`)
    .all(user.org_id, row.customer_id) : [];
  const messages = await db.prepare(
    `SELECT channel,status,COUNT(*) n,MAX(created_at) last_at FROM marketing_messages
     WHERE org_id=? AND phone=? GROUP BY channel,status`).all(user.org_id, phone);
  return { customer: row, orders, addresses, loyalty, marketing_messages: messages };
}

async function updateConsent(db, user, p = {}) {
  assertCan(user, 'marketing.write');
  const phone = growth.normalizePhone(p.phone);
  if (!validSaudiMobile(phone)) throw err('رقم جوال سعودي غير صالح');
  const row = (await visibleRows(db, user)).find(r => r.phone === phone);
  if (!row) throw err('عميل غير موجود في نطاقك', 'NOT_FOUND');
  const marketingConsent = p.marketing_consent === true || p.marketing_consent === 1
    || p.marketing_consent === '1';
  const whatsappConsent = marketingConsent && (p.whatsapp_consent === true
    || p.whatsapp_consent === 1 || p.whatsapp_consent === '1');
  const source = clean(p.consent_source, 120);
  if (marketingConsent && !source)
    throw err('تفعيل موافقة التسويق يحتاج مصدر موافقة صريحاً (مثال: وافق في المتجر/واتساب الفرع)');
  let customer = await db.prepare('SELECT * FROM customers WHERE org_id=? AND phone=?')
    .get(user.org_id, phone);
  if (!customer) {
    const id = Number((await db.prepare(
      `INSERT INTO customers(org_id,phone,name,created_at,updated_at,source)
       VALUES(?,?,?,?,?,?)`).run(user.org_id, phone, row.name, now(), now(),
        'إدارة العملاء')).lastInsertRowid);
    customer = await db.prepare('SELECT * FROM customers WHERE id=?').get(id);
  }
  await db.prepare(
    `UPDATE customers SET marketing_consent=?,whatsapp_consent=?,consent_source=?,consent_at=?,updated_at=?
     WHERE id=?`).run(marketingConsent ? 1 : 0, whatsappConsent ? 1 : 0,
      marketingConsent ? source : (source || 'إلغاء من إدارة العملاء'),
      now(), now(), customer.id);
  if (!marketingConsent)
    await marketing.recordOptout(db, user, { phone, channel: 'all', reason: source || 'إلغاء من إدارة العملاء' });
  await audit(db, { orgId: user.org_id, userId: user.id, action: 'crm.consent.update',
    entity: `customer:${customer.id}`,
    details: { marketing_consent: marketingConsent, whatsapp_consent: whatsappConsent, source } });
  return customerDetail(db, user, phone);
}

/* ---------------- branch customer-list import (preview first) ---------- */
const HEADER_ALIASES = {
  name: ['الاسم', 'اسم العميل', 'العميل', 'name', 'customer', 'customer_name'],
  phone: ['الجوال', 'رقم الجوال', 'الهاتف', 'رقم الهاتف', 'واتساب', 'phone', 'mobile', 'whatsapp'],
  branch: ['الفرع', 'branch', 'branch_slug'],
  city: ['المدينة', 'city'],
  marketing_consent: ['موافقة التسويق', 'موافقة', 'marketing_consent', 'consent'],
  whatsapp_consent: ['موافقة واتساب', 'whatsapp_consent'],
  tags: ['وسوم', 'tags', 'ملاحظة', 'note'],
};
const yesValue = v => /^(نعم|yes|y|true|1|موافق|وافق)$/i.test(clean(v, 20));
const noValue = v => /^(لا|no|n|false|0|غير موافق|رفض)$/i.test(clean(v, 20));

function rowsFromText(text) {
  const lines = String(text || '').split(/\n/).map(l => l.trim()).filter(Boolean);
  const rows = [];
  for (const line of lines) {
    const m = line.match(/(\+?966[\s-]?5\d[\s-]?\d{3}[\s-]?\d{4}|05\d[\s-]?\d{3}[\s-]?\d{4}|5\d{8})/);
    if (!m) { rows.push({ name: line, phone: '' }); continue; }
    const name = clean(line.replace(m[0], '').replace(/[،,:;\-|]+/g, ' '), 80);
    rows.push({ name: name || null, phone: m[0] });
  }
  return rows;
}
function rowsFromTable(table) {
  if (!table.length) return [];
  const head = table[0].map(h => clean(h, 40).toLowerCase());
  const idx = {};
  let hasHeader = false;
  for (const [key, names] of Object.entries(HEADER_ALIASES)) {
    idx[key] = head.findIndex(h => names.includes(h));
    if (idx[key] >= 0) hasHeader = true;
  }
  if (!hasHeader) return table.map(r => ({ name: r[0], phone: r[1], branch: r[2], city: r[3],
    marketing_consent: r[4], whatsapp_consent: r[5], tags: r[6] }));
  return table.slice(1).map(r => Object.fromEntries(
    Object.entries(idx).map(([k, i]) => [k, i >= 0 ? r[i] : null])));
}
async function parseImportInput(p = {}) {
  if (p.text && clean(p.text, 10)) {
    const text = String(p.text);
    // Tabular paste (CSV/TSV with a header) vs free WhatsApp list text.
    if (/الجوال|phone|mobile/i.test(text.split('\n')[0]) && /[,;\t]/.test(text))
      return { raw: rowsFromTable(parseCsv(text)), sourceType: 'paste_table' };
    return { raw: rowsFromText(text), sourceType: p.source_type || 'whatsapp_text' };
  }
  const buf = Buffer.from(String(p.content_base64 || ''), 'base64');
  if (!buf.length) throw err('ألصق قائمة العملاء أو ارفع ملف CSV/Excel');
  if (buf.length > 5 * 1024 * 1024) throw err('ملف العملاء أكبر من 5MB');
  const ext = clean(p.filename, 160).toLowerCase().split('.').pop();
  if (ext === 'xlsx') {
    const { parseXlsxRows } = require('./platform');
    return { raw: rowsFromTable(parseXlsxRows(buf)), sourceType: 'excel' };
  }
  if (ext === 'csv' || ext === 'txt' || !ext)
    return { raw: rowsFromTable(parseCsv(buf.toString('utf8'))), sourceType: 'csv' };
  throw err('صيغة غير مدعومة: نص واتساب أو CSV أو Excel ‏(xlsx)');
}

async function importPreview(db, user, p = {}, { full = false } = {}) {
  assertCan(user, 'marketing.write');
  const branches = await branchesOf(db, user.org_id);
  const allowed = await allowedBranchIds(db, user);
  const defaultBranch = p.branch_id ? branches.find(b => Number(b.id) === Number(p.branch_id)) : null;
  if (p.branch_id && !defaultBranch) throw err('فرع القائمة غير موجود', 'NOT_FOUND');
  if (defaultBranch) await assertBranchAccess(db, user, defaultBranch.id);
  const defaultCity = clean(p.city, 60) || defaultBranch?.city || null;
  const consentDefault = p.consent_default === 'yes' ? true
    : p.consent_default === 'no' ? false : null;
  const { raw, sourceType } = await parseImportInput(p);
  if (!raw.length) throw err('لا صفوف عملاء في المدخل');
  if (raw.length > 5000) throw err('القائمة أكبر من 5000 صف؛ قسّمها لكل فرع');
  const existing = new Map((await db.prepare('SELECT * FROM customers WHERE org_id=?')
    .all(user.org_id)).map(c => [growth.normalizePhone(c.phone), c]));
  const optouts = await marketing.optoutSet(db, user.org_id, 'all');
  const resolveBranch = value => {
    const v = clean(value, 80);
    if (!v) return defaultBranch;
    return branches.find(b => b.slug === v || b.name_ar === v
      || b.name_ar.endsWith('— ' + v) || b.name_ar.includes(v)) || null;
  };
  const seen = new Set();
  const rows = raw.map((r, i) => {
    const phone = growth.normalizePhone(r.phone || '');
    const branch = resolveBranch(r.branch);
    const city = clean(r.city, 60) || branch?.city || defaultCity;
    const consentRaw = r.marketing_consent;
    const marketingConsent = yesValue(consentRaw) ? true
      : noValue(consentRaw) ? false : consentDefault;
    const whatsappConsent = yesValue(r.whatsapp_consent) ? true
      : noValue(r.whatsapp_consent) ? false
        : (marketingConsent === true && sourceType === 'whatsapp_text' ? null : marketingConsent);
    let status = 'new', error = null;
    if (!validSaudiMobile(phone)) { status = 'invalid'; error = 'رقم جوال سعودي غير صالح'; }
    else if (seen.has(phone)) { status = 'duplicate_file'; error = 'مكرر داخل القائمة'; }
    else if (r.branch && !branch) { status = 'invalid'; error = `فرع غير معروف: ${clean(r.branch, 60)}`; }
    else if (branch && user.role !== 'owner' && !allowed.includes(Number(branch.id))) {
      status = 'invalid'; error = 'فرع خارج صلاحيتك';
    } else if (existing.has(phone)) status = 'update_existing';
    if (validSaudiMobile(phone)) seen.add(phone);
    return { row: i + 1, name: clean(r.name, 80) || null, phone,
      branch_id: branch?.id || null, branch_name: branch?.name_ar || null, city,
      marketing_consent: marketingConsent, whatsapp_consent: whatsappConsent,
      consent_label: marketingConsent === true ? 'موافق صراحة'
        : marketingConsent === false ? 'غير موافق' : 'غير مذكورة — لن يُسوّق له',
      opted_out: optouts.has(phone), tags: clean(r.tags, 120) || null,
      status, error };
  });
  const counts = {};
  for (const r of rows) counts[r.status] = (counts[r.status] || 0) + 1;
  return { source_type: sourceType, total: rows.length, counts, rows: full ? rows : rows.slice(0, 500),
    truncated: !full && rows.length > 500, template_csv: TEMPLATE_CSV,
    note: 'معاينة فقط — لم يُحفظ شيء. الموافقة غير المذكورة تبقى غير موافق، ومن ألغى الاشتراك يبقى ممنوعاً من التسويق. الحفظ باعتماد المالك.' };
}

async function importCommit(db, user, p = {}) {
  if (user.role !== 'owner') throw err('حفظ قوائم عملاء الفروع للإدارة العليا فقط', 'FORBIDDEN');
  if (p.confirm !== true) throw err('راجع المعاينة ثم أكّد الحفظ صراحة');
  const preview = await importPreview(db, user, p, { full: true });
  const { sourceType } = preview;
  const allRows = preview.rows;
  let created = 0, updated = 0, skipped = 0;
  for (const r of allRows) {
    if (!['new', 'update_existing'].includes(r.status)) { skipped++; continue; }
    const existing = await db.prepare('SELECT * FROM customers WHERE org_id=? AND phone=?')
      .get(user.org_id, r.phone);
    const consent = r.opted_out ? 0 : (r.marketing_consent === true ? 1 : null);
    const waConsent = r.opted_out ? 0 : (r.whatsapp_consent === true ? 1 : null);
    if (!existing) {
      await db.prepare(
        `INSERT INTO customers(org_id,phone,name,created_at,updated_at,marketing_consent,
         whatsapp_consent,home_branch_id,city,source,consent_source,consent_at,tags_json)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(user.org_id, r.phone, r.name, now(), now(), consent ?? 0, waConsent ?? 0,
          r.branch_id, r.city, `استيراد ${sourceType}`,
          consent === 1 ? 'قائمة فرع بموافقة مذكورة' : null,
          consent === 1 ? now() : null,
          JSON.stringify(r.tags ? [r.tags] : []));
      created++;
    } else {
      await db.prepare(
        `UPDATE customers SET name=COALESCE(?,name),
         home_branch_id=COALESCE(?,home_branch_id), city=COALESCE(?,city),
         source=COALESCE(source,?),
         marketing_consent=CASE WHEN ? IS NULL THEN marketing_consent ELSE ? END,
         whatsapp_consent=CASE WHEN ? IS NULL THEN whatsapp_consent ELSE ? END,
         consent_source=CASE WHEN ?=1 THEN 'قائمة فرع بموافقة مذكورة' ELSE consent_source END,
         consent_at=CASE WHEN ?=1 THEN ? ELSE consent_at END,
         updated_at=? WHERE id=?`)
        .run(r.name, r.branch_id, r.city, `استيراد ${sourceType}`,
          consent, consent, waConsent, waConsent, consent, consent, now(), now(), existing.id);
      updated++;
    }
  }
  await audit(db, { orgId: user.org_id, userId: user.id, action: 'crm.import.commit',
    details: { source_type: sourceType, created, updated, skipped, total: preview.total } });
  return { created, updated, skipped, total: preview.total, counts: preview.counts,
    note: 'حُفظت القائمة بعد المعاينة؛ من لا موافقة صريحة له لن تصله رسائل تسويق، وإلغاء الاشتراك محفوظ.' };
}

/* ---------------- recovery measurement (real return orders) ------------ */
async function recoveryReport(db, user, p = {}) {
  assertCan(user, 'marketing.read');
  const windowDays = Math.min(90, Math.max(1, Number(p.window_days || 30) || 30));
  const allowed = await allowedBranchIds(db, user);
  const campaigns = (await db.prepare(
    'SELECT id,title,branch_id,city,status,coupon_code FROM marketing_campaigns WHERE org_id=? ORDER BY id DESC LIMIT 50')
    .all(user.org_id))
    .filter(c => user.role === 'owner' || !c.branch_id || allowed.includes(Number(c.branch_id)));
  const automations = (await db.prepare(
    'SELECT id,title,trigger_key,branch_id,status,coupon_code FROM marketing_automations WHERE org_id=? ORDER BY id DESC LIMIT 50')
    .all(user.org_id))
    .filter(a => user.role === 'owner' || !a.branch_id || allowed.includes(Number(a.branch_id)));
  const measure = async (kind, id) => {
    const msgs = await db.prepare(
      `SELECT phone,MIN(created_at) first_at FROM marketing_messages
       WHERE org_id=? AND ${kind === 'campaign' ? 'campaign_id' : 'automation_id'}=?
       AND status IN ('sent','manual_ready') GROUP BY phone`).all(user.org_id, id);
    let returned = 0, sales = 0, orders = 0;
    for (const m of msgs) {
      const until = new Date(new Date(m.first_at).getTime() + windowDays * 864e5).toISOString();
      const back = await db.prepare(
        `SELECT COUNT(*) n,COALESCE(SUM(total_sar),0) sales FROM orders
         WHERE org_id=? AND customer_phone LIKE ? AND status='delivered'
         AND COALESCE(delivered_at,created_at)>? AND COALESCE(delivered_at,created_at)<=?`)
        .get(user.org_id, '%' + growth.normalizePhone(m.phone).slice(-9), m.first_at, until);
      if (Number(back.n) > 0) { returned++; orders += Number(back.n); sales += Number(back.sales); }
    }
    return { targeted: msgs.length, returned_customers: returned,
      return_rate_pct: msgs.length ? r2(returned / msgs.length * 100) : null,
      return_orders: orders, return_sales_sar: r2(sales) };
  };
  const campaignRows = [];
  for (const c of campaigns) campaignRows.push({ ...c, ...(await measure('campaign', c.id)) });
  const automationRows = [];
  for (const a of automations) automationRows.push({ ...a, ...(await measure('automation', a.id)) });
  const recoveryAutos = automationRows.filter(a =>
    ['inactive', 'second_order', 'abandoned_cart', 'new_customer'].includes(a.trigger_key));
  return { window_days: windowDays, campaigns: campaignRows, automations: automationRows,
    recovery_automations: recoveryAutos,
    note: `العودة = طلب مسلّم فعلي من نفس الجوال خلال ${windowDays} يوماً بعد أول رسالة مجهزة/مرسلة؛ ارتباط زمني لا سببية مؤكدة، ولا أرقام دون رسائل وطلبات فعلية.` };
}

module.exports = { SEGMENTS, TEMPLATE_CSV, listCustomers, customerDetail,
  updateConsent, importPreview, importCommit, recoveryReport };
