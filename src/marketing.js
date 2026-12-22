'use strict';
/** ADRA electronic marketing (2026-12-21): campaigns, automations and
 * sales-growth suggestions.
 *
 * Hard limits (owner decision, enforced here, not just in the UI):
 *  - A campaign/automation is a DRAFT until the OWNER approves it.
 *    Approval is what creates its coupon (no discount before approval)
 *    and what allows any dispatch.
 *  - No external send without an activated channel: WhatsApp sends only
 *    through the official API when credentials exist AND the owner has
 *    enabled customer marketing in settings. Otherwise recipients get
 *    labelled manual wa.me links — never a fake "sent".
 *  - Recipients must have marketing consent (WhatsApp channel also needs
 *    WhatsApp consent), opt-outs are always excluded, and per-campaign /
 *    per-automation / monthly message caps and cooldowns are enforced.
 *  - Suggestions are computed from real orders/quantities only, each with
 *    its source number; empty data yields an honest "not enough data".
 *  - Durat Alenab stays independent of Sahl/external accounting: this
 *    module reads ADRA orders only and writes no accounting records. */
const { now } = require('./db');
const { assertCan, assertBranchAccess, allowedBranchIds } = require('./auth');
const { audit } = require('./audit');
const growth = require('./growth');
const storePlus = require('./store-plus');

const err = (m, code = 'VALIDATION') => { const e = new Error(m); e.code = code; return e; };
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const clean = (v, max = 200) => String(v ?? '').trim().slice(0, max);
const num = (v, name, { min = 0, max = 1e9, int = false } = {}) => {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw err(`قيمة غير صالحة: ${name}`);
  return int ? Math.floor(n) : n;
};
const CHANNELS = { whatsapp: 'واتساب', instagram: 'إنستقرام', store: 'المتجر', sms: 'رسائل نصية' };
const AUDIENCES = {
  all_consented: 'كل العملاء الموافقين على التسويق',
  new_customers: 'عملاء جدد (أول طلب خلال 30 يوماً)',
  second_order: 'طلبوا مرة واحدة — دعوة للطلب الثاني',
  repeat: 'عملاء متكررون (طلبان فأكثر)',
  inactive: 'لم يطلبوا منذ مدة',
  high_value: 'أعلى العملاء إنفاقاً',
  branch_customers: 'عملاء الفرع المختار',
  abandoned_cart: 'سلال متروكة بموافقة',
};
const TRIGGERS = {
  new_customer: { title: 'ترحيب بعميل جديد', audience: 'new_customers', delay_days: 1,
    message: 'أهلاً بك في {business} 🌿 شكراً لطلبك الأول. طلبك الثاني علينا توصيله مجاناً داخل المدينة لطلب {free_over} ر.س فأكثر. اطلب من المتجر: {store_url}' },
  abandoned_cart: { title: 'تذكير سلة متروكة', audience: 'abandoned_cart', delay_days: 0,
    message: 'سلتك في {business} بانتظارك 🌿 أكمل طلبك من المتجر: {store_url}' },
  inactive: { title: 'استرجاع عميل لم يطلب منذ مدة', audience: 'inactive', delay_days: 0, inactivity_days: 30,
    message: 'اشتقنا لك في {business} 🌿 اطلب اليوم من المتجر: {store_url}' },
  birthday: { title: 'عيد ميلاد العميل', audience: 'all_consented', delay_days: 0,
    message: 'كل عام وأنت بخير 🎂 من {business}: احتفل معنا واطلب من المتجر: {store_url}' },
  occasion: { title: 'مناسبة العميل', audience: 'all_consented', delay_days: 0,
    message: 'مناسبتك أجمل مع {business} 🌿 بوكسات جاهزة للجمعات من المتجر: {store_url}' },
  second_order: { title: 'دعوة للطلب الثاني', audience: 'second_order', delay_days: 3,
    message: 'أعجبك طلبك الأول من {business}؟ 🌿 جرّب بوكس العائلة في طلبك الثاني: {store_url}' },
  rating_after_delivery: { title: 'تقييم بعد التسليم', audience: 'repeat', delay_days: 1,
    message: 'بالعافية 🌿 كيف كان طلبك من {business}؟ قيّمنا من رابط تتبع طلبك في المتجر: {store_url}' },
  weekend_box: { title: 'بوكس نهاية الأسبوع', audience: 'repeat', delay_days: 0,
    message: 'جمعة نهاية الأسبوع ألذ مع بوكسات {business} 🌿 اطلب قبل الزحمة: {store_url}' },
};
const CAMPAIGN_STATUS_AR = { draft: 'مسودة', approved: 'معتمدة', scheduled: 'مجدولة',
  running: 'جارية', paused: 'موقوفة مؤقتاً', completed: 'مكتملة', cancelled: 'ملغاة' };

function storeUrl(settings = {}, org = null) {
  const custom = clean(settings.marketing_store_url, 300);
  if (custom) return custom;
  const base = (process.env.ADRA_PUBLIC_URL || 'https://adraone.vercel.app').replace(/\/$/, '');
  return org && org.slug && org.slug !== 'durat-alenab' ? `${base}/store/${org.slug}` : `${base}/store`;
}
function renderMessage(template, ctx = {}) {
  return String(template || '')
    .replaceAll('{business}', ctx.business || 'درة العنب')
    .replaceAll('{branch}', ctx.branch || '')
    .replaceAll('{product}', ctx.product || '')
    .replaceAll('{coupon}', ctx.coupon || '')
    .replaceAll('{free_over}', ctx.free_over ?? 50)
    .replaceAll('{store_url}', ctx.store_url || '')
    .replace(/\s{2,}/g, ' ').trim();
}
function defaultCampaignMessage({ business, branch, product, coupon, freeOver, url }) {
  const lines = [`${business} 🌿${branch ? ' — فرع ' + branch : ''}`];
  if (product) lines.push(`جرّب ${product} طازجاً اليوم.`);
  if (coupon) lines.push(`استخدم كوبون ${coupon} عند الطلب من المتجر.`);
  lines.push(`التوصيل مجاني لطلب ${freeOver} ر.س فأكثر داخل المدينة، وللقريب من الفرع ضمن 5 دقائق.`);
  lines.push(`اطلب من المتجر: ${url}`);
  return lines.join('\n');
}
async function orgOf(db, user) {
  return db.prepare('SELECT id,name,slug FROM organizations WHERE id=?').get(user.org_id);
}
function assertOwner(user, what = 'اعتماد الحملات والأتمتة') {
  if (user.role !== 'owner') throw err(`${what} للإدارة العليا فقط`, 'FORBIDDEN');
}

/* ---------------- audiences (consent + opt-out always enforced) -------- */
async function customerStats(db, orgId) {
  const customers = await db.prepare('SELECT * FROM customers WHERE org_id=?').all(orgId);
  const orders = await db.prepare(
    `SELECT id,customer_id,customer_phone,branch_id,status,total_sar,subtotal_sar,created_at,delivered_at
     FROM orders WHERE org_id=? AND status!='cancelled' ORDER BY created_at`).all(orgId);
  const byPhone = new Map();
  for (const c of customers) byPhone.set(growth.normalizePhone(c.phone), { customer: c, orders: [] });
  for (const o of orders) {
    const key = growth.normalizePhone(o.customer_phone);
    if (!byPhone.has(key)) byPhone.set(key, { customer: null, orders: [] });
    byPhone.get(key).orders.push(o);
  }
  return [...byPhone.entries()].map(([phone, v]) => {
    const delivered = v.orders.filter(o => o.status === 'delivered');
    const last = v.orders[v.orders.length - 1] || null;
    return { phone, customer: v.customer, orders: v.orders, delivered,
      order_count: v.orders.length, delivered_count: delivered.length,
      total_spent: r2(v.orders.reduce((s, o) => s + (o.total_sar || 0), 0)),
      first_at: v.orders[0]?.created_at || v.customer?.created_at || null,
      last_at: last?.delivered_at || last?.created_at || null,
      branch_ids: [...new Set(v.orders.map(o => o.branch_id))] };
  });
}
async function optoutSet(db, orgId, channel) {
  const rows = await db.prepare(
    'SELECT phone,channel FROM marketing_optouts WHERE org_id=?').all(orgId);
  return new Set(rows.filter(r => r.channel === 'all' || r.channel === channel)
    .map(r => growth.normalizePhone(r.phone)));
}
function consented(row, channel) {
  if (!row.customer || !row.customer.marketing_consent) return false;
  if (channel === 'whatsapp' && !row.customer.whatsapp_consent) return false;
  return true;
}
async function resolveAudience(db, user, { audience = 'all_consented', channel = 'whatsapp',
  branch_id = null, city = null, inactivity_days = 30, at = new Date() } = {}) {
  const branchRows = await db.prepare('SELECT id,name_ar,city,slug FROM branches WHERE org_id=?').all(user.org_id);
  const branchById = new Map(branchRows.map(b => [Number(b.id), b]));
  const cityBranchIds = city ? branchRows.filter(b => b.city === city).map(b => Number(b.id)) : null;
  if (city && !cityBranchIds.length) throw err(`مدينة غير معروفة في فروع النشاط: ${city}`);
  const inCity = r => !city || r.customer?.city === city
    || (r.customer?.home_branch_id && cityBranchIds.includes(Number(r.customer.home_branch_id)))
    || r.branch_ids.some(id => cityBranchIds.includes(Number(id)));
  if (!AUDIENCES[audience]) throw err('جمهور غير معروف');
  if (!CHANNELS[channel]) throw err('قناة غير معروفة');
  const optouts = await optoutSet(db, user.org_id, channel);
  const dayMs = 864e5;
  if (audience === 'abandoned_cart') {
    const carts = await db.prepare(
      `SELECT * FROM abandoned_carts WHERE org_id=? AND status='open' AND consent=1
       ${branch_id ? 'AND (branch_id=? OR branch_id IS NULL)' : ''} ORDER BY id DESC`)
      .all(...(branch_id ? [user.org_id, branch_id] : [user.org_id]));
    const seen = new Set(); const out = [];
    const stats = await customerStats(db, user.org_id);
    const byPhone = new Map(stats.map(s => [s.phone, s]));
    for (const cart of carts) {
      const phone = growth.normalizePhone(cart.phone);
      if (seen.has(phone) || optouts.has(phone)) continue;
      seen.add(phone);
      const row = byPhone.get(phone) || { phone, customer: null, orders: [], delivered: [], branch_ids: [] };
      if (!consented(row, channel)) continue;
      if (city && !(inCity(row) || cityBranchIds.includes(Number(cart.branch_id)))) continue;
      out.push({ ...row, cart_id: cart.id, cart_total: cart.total_sar });
    }
    return out;
  }
  let rows = (await customerStats(db, user.org_id))
    .filter(r => consented(r, channel) && !optouts.has(r.phone));
  if (branch_id) rows = rows.filter(r => r.branch_ids.includes(Number(branch_id))
    || Number(r.customer?.home_branch_id) === Number(branch_id));
  if (city) rows = rows.filter(inCity);
  const ageDays = iso => iso ? (at.getTime() - new Date(iso).getTime()) / dayMs : Infinity;
  switch (audience) {
    case 'new_customers':
      rows = rows.filter(r => r.order_count >= 1 && ageDays(r.first_at) <= 30); break;
    case 'second_order':
      rows = rows.filter(r => r.delivered_count === 1); break;
    case 'repeat':
      rows = rows.filter(r => r.delivered_count >= 2); break;
    case 'inactive':
      rows = rows.filter(r => r.delivered_count >= 1 && ageDays(r.last_at) >= Number(inactivity_days || 30)); break;
    case 'high_value': {
      rows = rows.filter(r => r.total_spent > 0).sort((a, b) => b.total_spent - a.total_spent);
      rows = rows.slice(0, Math.max(1, Math.ceil(rows.length * 0.2))); break;
    }
    case 'branch_customers':
      rows = rows.filter(r => r.order_count >= 1 || r.customer?.home_branch_id || r.customer?.city); break;
    default: break;
  }
  return rows.sort((a, b) => b.total_spent - a.total_spent);
}
async function audiencePreview(db, user, p = {}) {
  assertCan(user, 'marketing.read');
  if (p.branch_id) await assertBranchAccess(db, user, Number(p.branch_id));
  const rows = await resolveAudience(db, user, p);
  return { audience: p.audience || 'all_consented', channel: p.channel || 'whatsapp',
    branch_id: p.branch_id || null, city: p.city || null,
    count: rows.length,
    note: 'العدد بعد موافقة التسويق' + ((p.channel || 'whatsapp') === 'whatsapp' ? ' وموافقة واتساب' : '')
      + ' واستبعاد إلغاء الاشتراك؛ لا يُرسل شيء من المعاينة.' };
}

/* ---------------- campaigns ---------------- */
async function campaignRow(db, user, id) {
  const c = await db.prepare('SELECT * FROM marketing_campaigns WHERE id=? AND org_id=?')
    .get(Number(id), user.org_id);
  if (!c) throw err('حملة غير موجودة', 'NOT_FOUND');
  if (c.branch_id) await assertBranchAccess(db, user, c.branch_id);
  return c;
}
async function decorateCampaign(db, user, c, settings = {}) {
  const [branch, product, org] = await Promise.all([
    c.branch_id ? db.prepare('SELECT id,name_ar,city FROM branches WHERE id=?').get(c.branch_id) : null,
    c.product_id ? db.prepare('SELECT id,name,reference_price,category FROM products WHERE id=?').get(c.product_id) : null,
    orgOf(db, user)]);
  const url = storeUrl(settings, org);
  const message = c.message || defaultCampaignMessage({
    business: settings.business_name || org?.name || 'درة العنب', branch: branch?.name_ar,
    product: product?.name, coupon: c.coupon_code,
    freeOver: Number(settings.delivery_free_over || 50), url });
  const qrTarget = url + (c.coupon_code ? (url.includes('?') ? '&' : '?')
    + 'coupon=' + encodeURIComponent(c.coupon_code) : '');
  const contentPack = {
    whatsapp_text: message,
    instagram_caption: message + '\n#درة_العنب #ورق_عنب #ملفوف' + (c.city ? ' #' + String(c.city).replace(/\s+/g, '_') : ''),
    store_url: url, qr_target_url: qrTarget,
    qr_note: 'امسح/اطبع رمز QR من ملصق المتجر الجاهز أو أي مولّد QR على رابط qr_target_url؛ الرابط يحمل كوبون الحملة إن وجد.',
    coupon_code: c.coupon_code || null };
  return { ...c, status_ar: CAMPAIGN_STATUS_AR[c.status] || c.status,
    content_pack: contentPack,
    channel_ar: CHANNELS[c.channel] || c.channel, audience_ar: AUDIENCES[c.audience] || c.audience,
    branch_name: branch?.name_ar || null, product_name: product?.name || null,
    store_url: url, message,
    baseline: c.baseline_json ? JSON.parse(c.baseline_json) : null,
    copy_text: message,
    whatsapp_share_link: `https://wa.me/?text=${encodeURIComponent(message)}` };
}
async function baselineSnapshot(db, user, branchId = null, days = 14) {
  const since = new Date(Date.now() - days * 864e5).toISOString();
  const rows = await db.prepare(
    `SELECT * FROM orders WHERE org_id=? AND status!='cancelled' AND created_at>=?
     ${branchId ? 'AND branch_id=?' : ''}`)
    .all(...(branchId ? [user.org_id, since, branchId] : [user.org_id, since]));
  const sales = r2(rows.reduce((s, o) => s + (o.total_sar || 0), 0));
  return { days, orders: rows.length, sales_sar: sales,
    avg_basket_sar: rows.length ? r2(sales / rows.length) : null,
    orders_per_day: r2(rows.length / days), sales_per_day_sar: r2(sales / days),
    source: `طلبات فعلية آخر ${days} يوماً قبل الاعتماد` };
}
async function createCampaign(db, user, p = {}, settings = {}) {
  assertCan(user, 'marketing.write');
  const title = clean(p.title, 120);
  if (!title) throw err('عنوان الحملة مطلوب');
  const channel = p.channel || 'whatsapp';
  if (!CHANNELS[channel]) throw err('قناة غير معروفة: واتساب/إنستقرام/متجر/رسائل');
  const audience = p.audience || 'all_consented';
  if (!AUDIENCES[audience]) throw err('جمهور غير معروف');
  const branchId = p.branch_id ? Number(p.branch_id) : null;
  if (branchId) await assertBranchAccess(db, user, branchId);
  const city = clean(p.city, 60) || null;
  if (city) {
    const cities = (await db.prepare('SELECT DISTINCT city FROM branches WHERE org_id=?').all(user.org_id))
      .map(r => r.city);
    if (!cities.includes(city)) throw err(`مدينة الحملة غير موجودة في فروع النشاط: ${city}`);
    if (branchId) {
      const b = await db.prepare('SELECT city FROM branches WHERE id=?').get(branchId);
      if (b && b.city !== city) throw err('فرع الحملة لا يتبع مدينة الحملة المختارة');
    }
    if (user.role !== 'owner') {
      const allowed = await allowedBranchIds(db, user);
      const cityBranches = (await db.prepare('SELECT id FROM branches WHERE org_id=? AND city=?')
        .all(user.org_id, city)).map(r => Number(r.id));
      if (!cityBranches.some(id => allowed.includes(id)))
        throw err('لا صلاحية لحملة في هذه المدينة', 'FORBIDDEN');
    }
  }
  let product = null;
  if (p.product_id) {
    product = await db.prepare('SELECT * FROM products WHERE id=? AND org_id=? AND active=1')
      .get(Number(p.product_id), user.org_id);
    if (!product) throw err('منتج غير موجود', 'NOT_FOUND');
  }
  const couponCode = p.coupon_code ? clean(p.coupon_code, 24).toUpperCase() : null;
  if (couponCode && !/^[A-Z0-9_-]{3,24}$/.test(couponCode)) throw err('رمز الكوبون 3-24 حرفاً/رقماً لاتينياً');
  const couponKind = p.coupon_kind || 'percent';
  if (couponCode && !['percent', 'fixed', 'free_delivery'].includes(couponKind)) throw err('نوع كوبون غير معروف');
  const couponValue = num(p.coupon_value ?? 0, 'قيمة الكوبون', { max: 1000 }) ?? 0;
  const maxDiscount = Number(settings.marketing_max_discount_pct || 20);
  if (couponKind === 'percent' && couponValue > maxDiscount)
    throw err(`خصم الحملة ${couponValue}% يتجاوز الحد المضبوط ${maxDiscount}%؛ يغيّره أبو مانع من الإعدادات`);
  const budget = num(p.budget_sar, 'ميزانية الحملة');
  const maxMessages = num(p.max_messages ?? 100, 'حد الرسائل', { min: 1, max: 5000, int: true });
  const scheduledAt = p.scheduled_at ? new Date(p.scheduled_at).toISOString() : null;
  if (p.scheduled_at && Number.isNaN(Date.parse(p.scheduled_at))) throw err('موعد الحملة غير صالح');
  const id = Number((await db.prepare(
    `INSERT INTO marketing_campaigns(org_id,branch_id,city,product_id,title,channel,audience,goal,
     budget_sar,spent_sar,message,coupon_code,coupon_kind,coupon_value,coupon_min_subtotal,
     coupon_max_uses,max_messages,scheduled_at,ends_at,status,baseline_json,created_by,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?, 'draft',?,?,?,?)`)
    .run(user.org_id, branchId, city, product?.id || null, title, channel, audience,
      clean(p.goal, 200) || null, budget, clean(p.message, 1000) || null,
      couponCode, couponCode ? couponKind : null, couponCode ? couponValue : null,
      num(p.coupon_min_subtotal ?? 0, 'حد الكوبون الأدنى') ?? 0,
      num(p.coupon_max_uses, 'حد استخدام الكوبون', { min: 1, int: true }),
      maxMessages, scheduledAt,
      p.ends_at ? new Date(p.ends_at).toISOString() : null,
      p.baseline ? JSON.stringify(p.baseline) : null, user.id, now(), now())).lastInsertRowid);
  await audit(db, { orgId: user.org_id, userId: user.id, action: 'marketing.campaign.create',
    entity: `campaign:${id}`, details: { title, channel, audience, branch_id: branchId, city } });
  return decorateCampaign(db, user, await campaignRow(db, user, id), settings);
}
async function listCampaigns(db, user, settings = {}) {
  assertCan(user, 'marketing.read');
  const allowed = await allowedBranchIds(db, user);
  const rows = await db.prepare(
    'SELECT * FROM marketing_campaigns WHERE org_id=? ORDER BY id DESC LIMIT 100').all(user.org_id);
  const cityBranches = {};
  for (const b of await db.prepare('SELECT id,city FROM branches WHERE org_id=?').all(user.org_id))
    (cityBranches[b.city] = cityBranches[b.city] || []).push(Number(b.id));
  const visible = rows.filter(c => user.role === 'owner' || (c.branch_id
    ? allowed.includes(c.branch_id)
    : (!c.city || (cityBranches[c.city] || []).some(id => allowed.includes(id)))));
  return { rows: await Promise.all(visible.map(c => decorateCampaign(db, user, c, settings))),
    channels: CHANNELS, audiences: AUDIENCES };
}
async function approveCampaign(db, user, id, settings = {}) {
  assertOwner(user, 'اعتماد الحملة ونشر خصمها');
  const c = await campaignRow(db, user, id);
  if (!['draft', 'paused'].includes(c.status))
    throw err(`لا تُعتمد حملة بحالة ${CAMPAIGN_STATUS_AR[c.status] || c.status}`);
  let coupon = null;
  if (c.coupon_code) {
    const existing = await db.prepare('SELECT * FROM coupons WHERE org_id=? AND code=?')
      .get(user.org_id, c.coupon_code);
    coupon = existing || await growth.createCoupon(db, user, {
      code: c.coupon_code, name: c.title, kind: c.coupon_kind || 'percent',
      value: c.coupon_value || 0, min_subtotal: c.coupon_min_subtotal || 0,
      max_uses: c.coupon_max_uses || c.max_messages, per_phone_limit: 1,
      expires_at: c.ends_at || null });
    if (existing && (existing.kind !== (c.coupon_kind || 'percent')
        || Number(existing.value) !== Number(c.coupon_value || 0)))
      throw err(`الكوبون ${c.coupon_code} موجود بقيمة مختلفة عن الحملة؛ غيّر رمز كوبون الحملة`);
    if (existing && !existing.active)
      await db.prepare('UPDATE coupons SET active=1 WHERE id=?').run(existing.id);
  }
  const baseline = c.baseline_json || JSON.stringify(await baselineSnapshot(db, user, c.branch_id));
  const status = c.scheduled_at && new Date(c.scheduled_at) > new Date() ? 'scheduled' : 'approved';
  await db.prepare(
    `UPDATE marketing_campaigns SET status=?,approved_by=?,approved_at=?,baseline_json=?,updated_at=?
     WHERE id=?`).run(status, user.id, now(), baseline, now(), c.id);
  await audit(db, { orgId: user.org_id, userId: user.id, action: 'marketing.campaign.approve',
    entity: `campaign:${c.id}`, details: { coupon: c.coupon_code, status } });
  return { ...(await decorateCampaign(db, user, await campaignRow(db, user, id), settings)),
    coupon_created: !!coupon,
    note: 'اعتُمدت الحملة؛ الإرسال الخارجي لا يحدث إلا بقناة مفعلة وضمن حد الرسائل والميزانية.' };
}
async function campaignAction(db, user, id, action, p = {}, settings = {}) {
  const c = await campaignRow(db, user, id);
  if (action === 'approve') return approveCampaign(db, user, id, settings);
  const transitions = { pause: ['approved', 'scheduled', 'running'],
    resume: ['paused'], complete: ['approved', 'scheduled', 'running', 'paused'],
    cancel: ['draft', 'approved', 'scheduled', 'running', 'paused'] };
  if (!transitions[action]) throw err('إجراء حملة غير معروف');
  if (action !== 'pause') assertOwner(user, 'إيقاف/إكمال/إلغاء الحملة');
  else assertCan(user, 'marketing.write');
  if (!transitions[action].includes(c.status))
    throw err(`لا يمكن ${action} لحملة بحالة ${CAMPAIGN_STATUS_AR[c.status] || c.status}`);
  const status = { pause: 'paused', resume: c.scheduled_at && new Date(c.scheduled_at) > new Date()
    ? 'scheduled' : 'approved', complete: 'completed', cancel: 'cancelled' }[action];
  await db.prepare('UPDATE marketing_campaigns SET status=?,updated_at=? WHERE id=?')
    .run(status, now(), c.id);
  if (status === 'cancelled' && c.coupon_code)
    await db.prepare('UPDATE coupons SET active=0 WHERE org_id=? AND code=?').run(user.org_id, c.coupon_code);
  await audit(db, { orgId: user.org_id, userId: user.id, action: `marketing.campaign.${action}`,
    entity: `campaign:${c.id}`, details: { status } });
  return decorateCampaign(db, user, await campaignRow(db, user, id), settings);
}
async function recordCampaignSpend(db, user, id, p = {}, settings = {}) {
  assertOwner(user, 'تسجيل مصروف الحملة');
  const c = await campaignRow(db, user, id);
  const spent = num(p.spent_sar, 'المصروف الفعلي');
  if (spent === null) throw err('أدخل المصروف الفعلي ر.س');
  if (c.budget_sar !== null && spent > c.budget_sar)
    throw err(`المصروف ${spent} يتجاوز ميزانية الحملة ${c.budget_sar} ر.س؛ عدّل الميزانية باعتماد أولاً`);
  await db.prepare('UPDATE marketing_campaigns SET spent_sar=?,updated_at=? WHERE id=?')
    .run(spent, now(), c.id);
  await audit(db, { orgId: user.org_id, userId: user.id, action: 'marketing.campaign.spend',
    entity: `campaign:${c.id}`, details: { spent_sar: spent } });
  return decorateCampaign(db, user, await campaignRow(db, user, id), settings);
}

/* Queue/dispatch: approved campaigns only. Official WhatsApp send needs
 * credentials + owner-enabled customer marketing + explicit confirm_send
 * from the owner; anything else is a labelled manual queue. */
async function dispatchCampaign(db, user, id, p = {}, { settings = {}, env = process.env, whatsappSend, whatsappStatus } = {}) {
  assertCan(user, 'marketing.write');
  const c = await campaignRow(db, user, id);
  if (!c.branch_id && !c.city && user.role !== 'owner')
    throw err('تجهيز حملة عامة لكل الفروع وأرقام مستلميها للإدارة العليا فقط', 'FORBIDDEN');
  if (!['approved', 'scheduled', 'running'].includes(c.status))
    throw err('لا إرسال ولا تجهيز جمهور قبل اعتماد الإدارة العليا للحملة');
  if (c.ends_at && new Date(c.ends_at) < new Date())
    throw err('انتهت الحملة؛ لا إرسال بعد تاريخ انتهائها');
  if (c.scheduled_at && new Date(c.scheduled_at) > new Date()
      && !(p.force && user.role === 'owner'))
    return { dispatched: false, reason: 'scheduled_future', scheduled_at: c.scheduled_at,
      note: 'الحملة مجدولة؛ تُجهّز عند موعدها أو بتشغيل الجدولة الداخلية.' };
  const decorated = await decorateCampaign(db, user, c, settings);
  if (['instagram', 'store'].includes(c.channel)) {
    await db.prepare("UPDATE marketing_campaigns SET status='running',updated_at=? WHERE id=?").run(now(), c.id);
    return { dispatched: false, published_manual: true, channel: c.channel,
      copy_text: decorated.copy_text, store_url: decorated.store_url,
      note: c.channel === 'instagram'
        ? 'محتوى إنستقرام جاهز للنسخ والنشر بيد الإدارة؛ لا نشر تلقائي دون ربط حساب معتمد.'
        : 'محتوى المتجر جاهز؛ الكوبون المعتمد يعمل في المتجر، ولا إرسال خارجي.' };
  }
  const already = Number((await db.prepare(
    'SELECT COUNT(*) n FROM marketing_messages WHERE campaign_id=?').get(c.id)).n);
  const remaining = Math.max(0, Number(c.max_messages || 0) - already);
  if (!remaining) throw err('اكتمل حد رسائل الحملة');
  const costPer = settings.marketing_cost_per_message_sar === '' || settings.marketing_cost_per_message_sar == null
    ? null : Number(settings.marketing_cost_per_message_sar);
  if (c.budget_sar !== null && costPer !== null
      && (Number(c.spent_sar || 0) + remaining * costPer) > c.budget_sar && costPer > 0) {
    // Cap the queue to what the remaining budget can pay for.
  }
  const budgetCap = c.budget_sar !== null && costPer
    ? Math.max(0, Math.floor((c.budget_sar - Number(c.spent_sar || 0)) / costPer)) : remaining;
  const cap = Math.min(remaining, budgetCap);
  if (!cap) throw err('ميزانية الحملة لا تكفي رسائل إضافية بتكلفة الرسالة المدخلة');
  const audience = await resolveAudience(db, user, { audience: c.audience, channel: c.channel,
    branch_id: c.branch_id, city: c.city || null, inactivity_days: p.inactivity_days || 30 });
  const official = whatsappStatus ? whatsappStatus(env).official_api_configured : false;
  const canAutoSend = c.channel === 'whatsapp' && official
    && settings.customer_marketing_enabled === '1' && p.confirm_send === true && user.role === 'owner';
  const recipients = []; let sent = 0, queued = 0, skipped = 0;
  for (const r of audience.slice(0, cap)) {
    const body = decorated.message + '\nلإيقاف رسائل التسويق رد بـ: إيقاف';
    const dedupe = `campaign:${c.id}:${r.phone}`;
    const ins = await db.prepare(
      `INSERT INTO marketing_messages(org_id,campaign_id,customer_id,phone,channel,body,status,
       dedupe_key,cost_sar,created_at) VALUES(?,?,?,?,?,?, 'queued',?,?,?)
       ON CONFLICT(dedupe_key) DO NOTHING`)
      .run(user.org_id, c.id, r.customer?.id || null, r.phone, c.channel, body, dedupe, costPer, now());
    if (!Number(ins.changes)) { skipped++; continue; }
    const msgId = Number(ins.lastInsertRowid);
    let status = 'manual_ready';
    if (canAutoSend && whatsappSend) {
      const res = await whatsappSend(db, { orgId: user.org_id, phone: r.phone, text: body }, env)
        .catch(e => ({ sent: false, error: e.message }));
      status = res.sent ? 'sent' : 'failed';
      if (res.sent) sent++;
      await db.prepare('UPDATE marketing_messages SET status=?,sent_at=? WHERE id=?')
        .run(status, res.sent ? now() : null, msgId);
    } else queued++;
    recipients.push({ phone: r.phone, name: r.customer?.name || null, status,
      whatsapp_link: c.channel === 'whatsapp'
        ? `https://wa.me/${r.phone}?text=${encodeURIComponent(body)}` : null });
  }
  await db.prepare(
    `UPDATE marketing_campaigns SET status='running',
     sent_count=sent_count+?,updated_at=? WHERE id=?`).run(sent, now(), c.id);
  await audit(db, { orgId: user.org_id, userId: user.id, action: 'marketing.campaign.dispatch',
    entity: `campaign:${c.id}`, details: { sent, queued, skipped, audience: audience.length } });
  return { dispatched: true, sent, queued_manual: queued, skipped_duplicates: skipped,
    audience_count: audience.length, recipients: recipients.slice(0, 100),
    official_whatsapp_configured: official,
    note: canAutoSend ? 'أُرسل عبر واتساب الرسمي ضمن الحد والموافقات.'
      : 'لا إرسال تلقائي: القناة غير مفعلة أو التسويق غير مفعل أو بلا تأكيد إرسال من الإدارة؛ الروابط يدوية موسومة.' };
}
async function campaignResults(db, user, id, settings = {}) {
  assertCan(user, 'marketing.read');
  const c = await campaignRow(db, user, id);
  const since = c.approved_at || c.created_at;
  const orders = c.coupon_code ? await db.prepare(
    `SELECT * FROM orders WHERE org_id=? AND coupon_code=? AND status!='cancelled' AND created_at>=?
     ${c.branch_id ? 'AND branch_id=?' : ''} ORDER BY created_at`)
    .all(...(c.branch_id ? [user.org_id, c.coupon_code, since, c.branch_id]
      : [user.org_id, c.coupon_code, since])) : [];
  const sales = r2(orders.reduce((s, o) => s + (o.total_sar || 0), 0));
  const discount = r2(orders.reduce((s, o) => s + (o.discount_sar || 0), 0));
  const msgs = await db.prepare(
    `SELECT status,COUNT(*) n FROM marketing_messages WHERE campaign_id=? GROUP BY status`).all(c.id);
  const msgCounts = Object.fromEntries(msgs.map(m => [m.status, Number(m.n)]));
  const costPer = settings.marketing_cost_per_message_sar === '' || settings.marketing_cost_per_message_sar == null
    ? null : Number(settings.marketing_cost_per_message_sar);
  const knownCost = Number(c.spent_sar || 0) > 0 ? Number(c.spent_sar)
    : (costPer !== null && msgCounts.sent ? r2(msgCounts.sent * costPer) : null);
  const baseline = c.baseline_json ? JSON.parse(c.baseline_json) : null;
  const daysAfter = Math.max(1, (Date.now() - new Date(since).getTime()) / 864e5);
  const after = { days: r2(daysAfter), orders_per_day: r2(orders.length / daysAfter),
    sales_per_day_sar: r2(sales / daysAfter) };
  return { campaign: await decorateCampaign(db, user, c, settings),
    orders: orders.length, sales_sar: sales, discount_sar: discount,
    avg_basket_sar: orders.length ? r2(sales / orders.length) : null,
    messages: msgCounts, budget_sar: c.budget_sar, spent_sar: c.spent_sar,
    cost_sar: knownCost,
    cost_per_order_sar: knownCost !== null && orders.length ? r2(knownCost / orders.length) : null,
    cost_note: knownCost === null
      ? 'تكلفة الطلب غير محسوبة: أدخل مصروف الحملة الفعلي أو تكلفة الرسالة في الإعدادات.'
      : 'التكلفة من مصروف مدخل أو تكلفة رسالة مدخلة فقط.',
    before: baseline, after,
    measurement_note: c.coupon_code
      ? 'الطلبات والمبيعات من طلبات فعلية استخدمت كوبون الحملة بعد الاعتماد؛ المقارنة قبل/بعد على معدل اليوم.'
      : 'بلا كوبون لا تُنسب طلبات للحملة؛ قارن معدل اليوم قبل/بعد بحذر.' };
}

/* ---------------- automations ---------------- */
async function createAutomation(db, user, p = {}, settings = {}) {
  assertCan(user, 'marketing.write');
  const trigger = p.trigger_key;
  if (!TRIGGERS[trigger]) throw err('مشغّل أتمتة غير معروف');
  const tpl = TRIGGERS[trigger];
  const channel = p.channel || 'whatsapp';
  if (!CHANNELS[channel]) throw err('قناة غير معروفة');
  const branchId = p.branch_id ? Number(p.branch_id) : null;
  if (branchId) await assertBranchAccess(db, user, branchId);
  const id = Number((await db.prepare(
    `INSERT INTO marketing_automations(org_id,branch_id,trigger_key,title,channel,audience,message,
     coupon_code,delay_days,inactivity_days,max_per_customer,cooldown_days,monthly_limit,
     cost_per_message_sar,status,created_by,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'draft',?,?,?)`)
    .run(user.org_id, branchId, trigger, clean(p.title, 120) || tpl.title, channel,
      p.audience || tpl.audience, clean(p.message, 1000) || tpl.message,
      p.coupon_code ? clean(p.coupon_code, 24).toUpperCase() : null,
      num(p.delay_days ?? tpl.delay_days ?? 0, 'تأخير الأتمتة', { int: true, max: 90 }) ?? 0,
      num(p.inactivity_days ?? tpl.inactivity_days ?? 30, 'أيام عدم الطلب', { int: true, min: 1, max: 365 }) ?? 30,
      num(p.max_per_customer ?? 3, 'حد رسائل العميل', { int: true, min: 1, max: 50 }) ?? 3,
      num(p.cooldown_days ?? 14, 'فترة التهدئة', { int: true, min: 0, max: 365 }) ?? 14,
      num(p.monthly_limit ?? 200, 'حد الرسائل الشهري', { int: true, min: 1, max: 10000 }) ?? 200,
      num(p.cost_per_message_sar, 'تكلفة الرسالة'),
      user.id, now(), now())).lastInsertRowid);
  await audit(db, { orgId: user.org_id, userId: user.id, action: 'marketing.automation.create',
    entity: `automation:${id}`, details: { trigger, channel } });
  return automationRow(db, user, id, settings);
}
async function automationRow(db, user, id, settings = {}) {
  const a = await db.prepare('SELECT * FROM marketing_automations WHERE id=? AND org_id=?')
    .get(Number(id), user.org_id);
  if (!a) throw err('أتمتة غير موجودة', 'NOT_FOUND');
  if (a.branch_id) await assertBranchAccess(db, user, a.branch_id);
  const org = await orgOf(db, user);
  const monthStart = new Date(); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0);
  const used = Number((await db.prepare(
    `SELECT COUNT(*) n FROM marketing_messages WHERE automation_id=? AND created_at>=?
     AND status IN ('sent','manual_ready','queued')`).get(a.id, monthStart.toISOString())).n);
  return { ...a, trigger_ar: TRIGGERS[a.trigger_key]?.title || a.trigger_key,
    channel_ar: CHANNELS[a.channel] || a.channel, audience_ar: AUDIENCES[a.audience] || a.audience,
    used_this_month: used,
    message_preview: renderMessage(a.message, { business: settings.business_name || org?.name,
      coupon: a.coupon_code || '', free_over: Number(settings.delivery_free_over || 50),
      store_url: storeUrl(settings, org) }) };
}
async function listAutomations(db, user, settings = {}) {
  assertCan(user, 'marketing.read');
  const allowed = await allowedBranchIds(db, user);
  const rows = await db.prepare(
    'SELECT * FROM marketing_automations WHERE org_id=? ORDER BY id DESC').all(user.org_id);
  return { rows: await Promise.all(rows.filter(a => !a.branch_id || allowed.includes(a.branch_id))
      .map(a => automationRow(db, user, a.id, settings))),
    templates: Object.entries(TRIGGERS).map(([key, t]) => ({ key, ...t })) };
}
async function automationAction(db, user, id, action, settings = {}) {
  const a = await db.prepare('SELECT * FROM marketing_automations WHERE id=? AND org_id=?')
    .get(Number(id), user.org_id);
  if (!a) throw err('أتمتة غير موجودة', 'NOT_FOUND');
  if (a.branch_id) await assertBranchAccess(db, user, a.branch_id);
  if (action === 'approve') {
    assertOwner(user, 'اعتماد وتفعيل الأتمتة');
    if (!['draft', 'paused'].includes(a.status)) throw err('الأتمتة ليست مسودة أو موقوفة');
    if (a.coupon_code) {
      const cp = await db.prepare('SELECT * FROM coupons WHERE org_id=? AND code=? AND active=1')
        .get(user.org_id, a.coupon_code);
      if (!cp) throw err(`كوبون الأتمتة ${a.coupon_code} غير موجود أو موقوف؛ أنشئه وفعّله أولاً`);
    }
    await db.prepare(
      `UPDATE marketing_automations SET status='active',approved_by=?,approved_at=?,updated_at=? WHERE id=?`)
      .run(user.id, now(), now(), a.id);
  } else if (action === 'pause') {
    assertCan(user, 'marketing.write');
    await db.prepare("UPDATE marketing_automations SET status='paused',updated_at=? WHERE id=?")
      .run(now(), a.id);
  } else throw err('إجراء أتمتة غير معروف');
  await audit(db, { orgId: user.org_id, userId: user.id, action: `marketing.automation.${action}`,
    entity: `automation:${a.id}`, details: { trigger: a.trigger_key } });
  return automationRow(db, user, a.id, settings);
}
function riyadhParts(at = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh',
    year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short' }).formatToParts(at);
  const get = t => parts.find(p => p.type === t)?.value;
  return { date: `${get('year')}-${get('month')}-${get('day')}`,
    monthDay: `${get('month')}-${get('day')}`, weekday: get('weekday') };
}
async function automationCandidates(db, user, a, at = new Date()) {
  const dayMs = 864e5;
  const ageDays = iso => iso ? (at.getTime() - new Date(iso).getTime()) / dayMs : Infinity;
  if (a.trigger_key === 'weekend_box' && !['Thu', 'Fri'].includes(riyadhParts(at).weekday))
    return { rows: [], skipped_reason: 'بوكس نهاية الأسبوع يُجهّز الخميس والجمعة فقط' };
  let rows = await resolveAudience(db, user, { audience: a.audience, channel: a.channel,
    branch_id: a.branch_id, inactivity_days: a.inactivity_days, at });
  const statsByPhone = new Map((await customerStats(db, user.org_id)).map(s => [s.phone, s]));
  rows = rows.map(r => ({ ...statsByPhone.get(r.phone), ...r }));
  switch (a.trigger_key) {
    case 'new_customer':
      rows = rows.filter(r => ageDays(r.first_at) >= (a.delay_days || 0) && ageDays(r.first_at) <= 7); break;
    case 'abandoned_cart':
      rows = rows.filter(r => r.cart_id); break;
    case 'inactive':
      rows = rows.filter(r => ageDays(r.last_at) >= a.inactivity_days); break;
    case 'birthday': {
      const md = riyadhParts(at).monthDay;
      rows = rows.filter(r => r.customer?.birthday_md === md); break;
    }
    case 'occasion': {
      const today = riyadhParts(at).date;
      rows = rows.filter(r => r.customer?.occasion_date === today); break;
    }
    case 'second_order':
      rows = rows.filter(r => r.delivered_count === 1 && ageDays(r.last_at) >= (a.delay_days || 0)); break;
    case 'rating_after_delivery': {
      const feedback = await db.prepare(
        'SELECT order_id FROM order_feedback WHERE org_id=?').all(user.org_id);
      const rated = new Set(feedback.map(f => f.order_id));
      rows = rows.filter(r => {
        const lastDelivered = r.delivered[r.delivered.length - 1];
        return lastDelivered && !rated.has(lastDelivered.id)
          && ageDays(lastDelivered.delivered_at || lastDelivered.created_at) >= (a.delay_days || 0)
          && ageDays(lastDelivered.delivered_at || lastDelivered.created_at) <= 7;
      }); break;
    }
    default: break;
  }
  return { rows };
}
async function runAutomations(db, user, p = {}, { settings = {}, env = process.env, whatsappSend, whatsappStatus } = {}) {
  assertCan(user, 'marketing.write');
  const at = p.at ? new Date(p.at) : new Date();
  if (at.getTime() > Date.now() + 60000 && user.role !== 'owner')
    throw err('تشغيل الأتمتة بوقت مستقبلي للإدارة العليا فقط');
  const allowed = await allowedBranchIds(db, user);
  const autos = (await db.prepare(
    `SELECT * FROM marketing_automations WHERE org_id=? AND status='active'
     ${p.automation_id ? 'AND id=?' : ''} ORDER BY id`)
    .all(...(p.automation_id ? [user.org_id, Number(p.automation_id)] : [user.org_id])))
    .filter(a => !a.branch_id || allowed.includes(a.branch_id));
  const org = await orgOf(db, user);
  const official = whatsappStatus ? whatsappStatus(env).official_api_configured : false;
  const results = [];
  for (const a of autos) {
    const monthStart = new Date(at); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0);
    const usedMonth = Number((await db.prepare(
      `SELECT COUNT(*) n FROM marketing_messages WHERE automation_id=? AND created_at>=?
       AND status IN ('sent','manual_ready','queued')`).get(a.id, monthStart.toISOString())).n);
    const monthlyLeft = Math.max(0, Number(a.monthly_limit || 0) - usedMonth);
    if (a.coupon_code) {
      const cp = await db.prepare('SELECT id FROM coupons WHERE org_id=? AND code=? AND active=1')
        .get(user.org_id, a.coupon_code);
      if (!cp) { results.push({ automation_id: a.id, trigger_key: a.trigger_key, title: a.title,
        candidates: 0, sent: 0, queued_manual: 0, skipped: 0, monthly_limit: a.monthly_limit,
        used_this_month: usedMonth, skipped_reason: `كوبون ${a.coupon_code} غير موجود أو موقوف`,
        recipients: [] }); continue; }
    }
    const { rows, skipped_reason } = await automationCandidates(db, user, a, at);
    let sent = 0, queued = 0, skipped = 0; const recipients = [];
    for (const r of rows) {
      if (sent + queued >= monthlyLeft) { skipped++; continue; }
      const prior = await db.prepare(
        `SELECT created_at FROM marketing_messages WHERE automation_id=? AND phone=?
         AND status IN ('sent','manual_ready','queued') ORDER BY id DESC`).all(a.id, r.phone);
      if (prior.length >= Number(a.max_per_customer || 3)) { skipped++; continue; }
      if (prior.length && a.cooldown_days > 0
          && (at.getTime() - new Date(prior[0].created_at).getTime()) < a.cooldown_days * 864e5) {
        skipped++; continue;
      }
      const body = renderMessage(a.message, { business: settings.business_name || org?.name,
        coupon: a.coupon_code || '', free_over: Number(settings.delivery_free_over || 50),
        store_url: storeUrl(settings, org) }) + '\nلإيقاف رسائل التسويق رد بـ: إيقاف';
      const dedupe = `automation:${a.id}:${r.phone}:${riyadhParts(at).date}`;
      const ins = await db.prepare(
        `INSERT INTO marketing_messages(org_id,automation_id,customer_id,phone,channel,body,status,
         dedupe_key,cost_sar,created_at) VALUES(?,?,?,?,?,?, 'queued',?,?,?)
         ON CONFLICT(dedupe_key) DO NOTHING`)
        .run(user.org_id, a.id, r.customer?.id || null, r.phone, a.channel, body, dedupe,
          a.cost_per_message_sar, now());
      if (!Number(ins.changes)) { skipped++; continue; }
      const msgId = Number(ins.lastInsertRowid);
      const canAutoSend = a.channel === 'whatsapp' && official
        && settings.customer_marketing_enabled === '1'
        && p.confirm_send === true && user.role === 'owner';
      let status = 'manual_ready';
      if (canAutoSend && whatsappSend) {
        const res = await whatsappSend(db, { orgId: user.org_id, phone: r.phone, text: body }, env)
          .catch(e => ({ sent: false, error: e.message }));
        status = res.sent ? 'sent' : 'failed';
        if (res.sent) sent++; else queued++;
        await db.prepare('UPDATE marketing_messages SET status=?,sent_at=? WHERE id=?')
          .run(status, res.sent ? now() : null, msgId);
      } else {
        queued++;
        await db.prepare("UPDATE marketing_messages SET status='manual_ready' WHERE id=?").run(msgId);
      }
      if (a.trigger_key === 'abandoned_cart' && r.cart_id && status === 'sent')
        await db.prepare("UPDATE abandoned_carts SET status='reminded',reminded_at=?,updated_at=? WHERE id=?")
          .run(now(), now(), r.cart_id);
      recipients.push({ phone: r.phone, name: r.customer?.name || null, status,
        whatsapp_link: a.channel === 'whatsapp'
          ? `https://wa.me/${r.phone}?text=${encodeURIComponent(body)}` : null });
    }
    await db.prepare('UPDATE marketing_automations SET last_run_at=?,updated_at=? WHERE id=?')
      .run(now(), now(), a.id);
    results.push({ automation_id: a.id, trigger_key: a.trigger_key, title: a.title,
      candidates: rows.length, sent, queued_manual: queued, skipped,
      monthly_limit: a.monthly_limit, used_this_month: usedMonth + sent + queued,
      skipped_reason: skipped_reason || null, recipients: recipients.slice(0, 50) });
  }
  await audit(db, { orgId: user.org_id, userId: user.id, action: 'marketing.automations.run',
    details: { automations: results.length,
      sent: results.reduce((s, r) => s + r.sent, 0),
      queued: results.reduce((s, r) => s + r.queued_manual, 0) } });
  return { ran: results.length, results, official_whatsapp_configured: official,
    note: official && settings.customer_marketing_enabled === '1'
      ? 'الأتمتات المعتمدة ترسل عبر واتساب الرسمي ضمن الحدود والموافقات وإلغاء الاشتراك.'
      : 'لا إرسال تلقائي: واتساب الرسمي أو تفعيل التسويق غير مكتمل؛ الرسائل مجهزة بروابط يدوية موسومة.' };
}

/* ---------------- opt-out + customer occasion data ---------------- */
async function recordOptout(db, user, p = {}) {
  assertCan(user, 'marketing.write');
  const phone = growth.normalizePhone(p.phone);
  if (phone.length < 9) throw err('رقم جوال غير صالح');
  const channel = p.channel || 'all';
  if (!['all', ...Object.keys(CHANNELS)].includes(channel)) throw err('قناة غير معروفة');
  await db.prepare(
    `INSERT INTO marketing_optouts(org_id,phone,channel,reason,created_at) VALUES(?,?,?,?,?)
     ON CONFLICT(org_id,phone,channel) DO NOTHING`)
    .run(user.org_id, phone, channel, clean(p.reason, 200) || null, now());
  if (channel === 'all' || channel === 'whatsapp')
    await db.prepare(
      'UPDATE customers SET marketing_consent=0,whatsapp_consent=0,updated_at=? WHERE org_id=? AND phone LIKE ?')
      .run(now(), user.org_id, '%' + phone.slice(-9));
  await audit(db, { orgId: user.org_id, userId: user.id, action: 'marketing.optout',
    details: { channel } });
  return { ok: true, phone, channel, note: 'لن تصله رسائل تسويق من أدرى على هذه القناة.' };
}
async function listOptouts(db, user) {
  assertCan(user, 'marketing.read');
  return { rows: await db.prepare(
    'SELECT id,phone,channel,reason,created_at FROM marketing_optouts WHERE org_id=? ORDER BY id DESC LIMIT 100')
    .all(user.org_id) };
}
/** Inbound WhatsApp "إيقاف" handling: records opt-out, sends nothing. */
async function handleInboundOptouts(db, payload) {
  let recorded = 0;
  const org = await db.prepare('SELECT id FROM organizations ORDER BY id LIMIT 1').get();
  if (!org) return { recorded };
  for (const entry of payload?.entry || []) for (const change of entry.changes || [])
    for (const m of change.value?.messages || []) {
      const text = clean(m.text?.body, 50);
      if (/^(إيقاف|ايقاف|stop|unsubscribe)$/i.test(text) && m.from) {
        const phone = growth.normalizePhone(m.from);
        const r = await db.prepare(
          `INSERT INTO marketing_optouts(org_id,phone,channel,reason,created_at) VALUES(?,?, 'all',?,?)
           ON CONFLICT(org_id,phone,channel) DO NOTHING`)
          .run(org.id, phone, 'رد العميل بإيقاف', now());
        await db.prepare(
          'UPDATE customers SET marketing_consent=0,whatsapp_consent=0,updated_at=? WHERE org_id=? AND phone LIKE ?')
          .run(now(), org.id, '%' + phone.slice(-9));
        if (Number(r.changes)) recorded++;
      }
    }
  return { recorded };
}
async function setCustomerOccasion(db, user, p = {}) {
  assertCan(user, 'marketing.write');
  const phone = growth.normalizePhone(p.phone);
  const customer = await db.prepare('SELECT * FROM customers WHERE org_id=? AND phone LIKE ?')
    .get(user.org_id, '%' + phone.slice(-9));
  if (!customer) throw err('عميل غير موجود؛ يُسجل من طلب سابق أولاً', 'NOT_FOUND');
  const birthday = p.birthday_md ? clean(p.birthday_md, 5) : null;
  if (birthday && !/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(birthday))
    throw err('عيد الميلاد بصيغة MM-DD');
  const occasion = p.occasion_date ? clean(p.occasion_date, 10) : null;
  if (occasion && !/^\d{4}-\d{2}-\d{2}$/.test(occasion)) throw err('تاريخ المناسبة بصيغة YYYY-MM-DD');
  if (!p.consent) throw err('لا تُحفظ بيانات عيد ميلاد/مناسبة دون موافقة العميل');
  await db.prepare(
    `UPDATE customers SET birthday_md=?,occasion_date=?,occasion_label=?,updated_at=?
     WHERE id=?`).run(birthday, occasion, clean(p.occasion_label, 80) || null, now(), customer.id);
  return { ok: true, customer_id: customer.id, birthday_md: birthday, occasion_date: occasion };
}

/* ---------------- sales-growth suggestions (real data only) ------------- */
async function suggestions(db, user, settings = {}) {
  assertCan(user, 'marketing.read');
  const allowed = await allowedBranchIds(db, user);
  const branches = (await db.prepare('SELECT * FROM branches WHERE org_id=? ORDER BY id').all(user.org_id))
    .filter(b => allowed.includes(b.id));
  const since28 = new Date(Date.now() - 28 * 864e5).toISOString();
  const since14 = new Date(Date.now() - 14 * 864e5).toISOString();
  const orders = (await db.prepare(
    `SELECT * FROM orders WHERE org_id=? AND status!='cancelled' AND created_at>=? ORDER BY created_at`)
    .all(user.org_id, since28)).filter(o => allowed.includes(o.branch_id));
  const items = await db.prepare(
    `SELECT oi.product_id,oi.product_name,oi.qty,oi.unit_price,o.branch_id,o.created_at
     FROM order_items oi JOIN orders o ON o.id=oi.order_id
     WHERE o.org_id=? AND o.status!='cancelled' AND o.created_at>=?`).all(user.org_id, since28);
  const products = await db.prepare(
    'SELECT * FROM products WHERE org_id=? AND active=1 ORDER BY sort_order,id').all(user.org_id);
  const baseline = await baselineSnapshot(db, user, null);
  const out = [];
  const push = s => out.push({ baseline, measurement: 'قارن طلبات ومبيعات الكوبون ومعدل اليوم قبل الاعتماد وبعده في نتائج الحملة.', ...s });
  if (orders.length < 5) {
    return { suggestions: [], data: { orders_28d: orders.length },
      note: 'بيانات طلبات فعلية غير كافية بعد لاقتراحات موثوقة؛ شغّل المتجر والكاشير ثم ارجع هنا. لا أرقام مخترعة.',
      source: 'طلبات أدرى الفعلية آخر 28 يوماً' };
  }
  // Product velocity
  const byProduct = new Map(products.map(p => [p.id,
    { product: p, qty: 0, revenue: 0, orders: new Set() }]));
  for (const i of items) {
    const row = byProduct.get(i.product_id); if (!row) continue;
    row.qty += Number(i.qty || 0);
    row.revenue += Number(i.qty || 0) * Number(i.unit_price || 0);
  }
  const sold = [...byProduct.values()].filter(r => r.qty > 0).sort((a, b) => b.qty - a.qty);
  const fast = sold[0];
  if (fast) push({ key: `fast:${fast.product.id}`, kind: 'fast_product',
    title: `ادفع الأكثر مبيعاً: ${fast.product.name}`,
    reason: `باع ${r2(fast.qty)} ${fast.product.unit} آخر 28 يوماً بإيراد أصناف ${r2(fast.revenue)} ر.س، وهو الأعلى كمية.`,
    source_metric: { label: 'كمية مباعة 28 يوماً', value: r2(fast.qty), period: '28 يوماً' },
    step: 'حملة واتساب/إنستقرام بصورة المنتج الحقيقية وبوكس أكبر منه، دون خصم أو بكوبون صغير باعتماد.',
    channel: 'instagram', audience: 'repeat', product_id: fast.product.id,
    coupon: { code: 'TOP' + fast.product.id, kind: 'percent', value: 5, min_subtotal: 50, max_uses: 50 } });
  const slowCandidates = [...byProduct.values()]
    .filter(r => r.product.reference_price)
    .sort((a, b) => a.qty - b.qty);
  const slow = slowCandidates.find(r => fast && r.qty <= fast.qty * 0.15);
  if (slow) push({ key: `slow:${slow.product.id}`, kind: 'slow_product',
    title: `حرّك بطيء الحركة: ${slow.product.name}`,
    reason: `باع ${r2(slow.qty)} ${slow.product.unit} فقط آخر 28 يوماً مقابل ${r2(fast.qty)} للأكثر مبيعاً.`,
    source_metric: { label: 'كمية مباعة 28 يوماً', value: r2(slow.qty), period: '28 يوماً' },
    step: 'كوبون محدود باعتماد الإدارة مع بوكس تجربة، وقِس طلبات الكوبون قبل تكرار الخصم.',
    channel: 'whatsapp', audience: 'all_consented', product_id: slow.product.id,
    coupon: { code: 'TRY' + slow.product.id, kind: 'percent', value: 10, min_subtotal: 30, max_uses: 50 } });
  // Peak hour (Riyadh)
  const hours = new Map();
  for (const o of orders) {
    const h = (new Date(o.created_at).getUTCHours() + 3) % 24;
    hours.set(h, (hours.get(h) || 0) + 1);
  }
  const [peakHour, peakCount] = [...hours.entries()].sort((a, b) => b[1] - a[1])[0] || [];
  if (peakHour !== undefined && peakCount >= 3) push({ key: `peak:${peakHour}`, kind: 'peak_hour',
    title: `انشر قبل ذروة ${peakHour}:00 بتوقيت الرياض`,
    reason: `${peakCount} من ${orders.length} طلباً آخر 28 يوماً جاءت في ساعة ${peakHour}:00، وهي الأعلى.`,
    source_metric: { label: 'طلبات ساعة الذروة', value: peakCount, period: '28 يوماً' },
    step: `جدول حملة قبل الذروة بساعة (${(peakHour + 23) % 24}:00) وفعّل أتمتة بوكس نهاية الأسبوع.`,
    channel: 'whatsapp', audience: 'repeat', coupon: null });
  // Branch gap
  if (branches.length > 1) {
    const recent = orders.filter(o => o.created_at >= since14);
    const perBranch = branches.map(b => ({ branch: b,
      count: recent.filter(o => o.branch_id === b.id).length,
      sales: r2(recent.filter(o => o.branch_id === b.id)
        .reduce((s, o) => s + (o.total_sar || 0), 0)) })).sort((a, b) => a.count - b.count);
    const low = perBranch[0], high = perBranch[perBranch.length - 1];
    if (high.count >= 5 && low.count <= high.count * 0.6) push({
      key: `branch:${low.branch.id}`, kind: 'low_branch',
      title: `ارفع طلبات فرع ${low.branch.name_ar}`,
      reason: `${low.count} طلباً آخر 14 يوماً مقابل ${high.count} في ${high.branch.name_ar}.`,
      source_metric: { label: 'طلبات الفرع 14 يوماً', value: low.count, period: '14 يوماً' },
      step: 'حملة موجهة لعملاء الفرع وكوبون توصيل مجاني باعتماد، مع ملصق QR في الفرع.',
      channel: 'whatsapp', audience: 'branch_customers', branch_id: low.branch.id,
      coupon: { code: 'BRANCH' + low.branch.id, kind: 'free_delivery', value: 0, min_subtotal: 30, max_uses: 50 } });
  }
  // Average basket vs free-delivery threshold
  const freeOver = Number(settings.delivery_free_over || 50);
  const baskets = orders.map(o => Number(o.subtotal_sar ?? o.total_sar ?? 0)).filter(v => v > 0);
  const avgBasket = baskets.length ? r2(baskets.reduce((s, v) => s + v, 0) / baskets.length) : null;
  const justBelow = baskets.filter(v => v < freeOver && v >= freeOver * 0.6).length;
  if (avgBasket !== null && justBelow >= 3) push({ key: 'basket:free-delivery', kind: 'avg_basket',
    title: `أكمل السلة إلى توصيل مجاني ${freeOver} ر.س`,
    reason: `متوسط السلة ${avgBasket} ر.س، و${justBelow} طلباً توقفت بين ${r2(freeOver * 0.6)} و${freeOver} ر.س قبل حد التوصيل المجاني.`,
    source_metric: { label: 'متوسط السلة ر.س', value: avgBasket, period: '28 يوماً' },
    step: 'رسالة «أكمل طلبك إلى 50 ر.س والتوصيل مجاني» مع اقتراح بوكس صغير في المتجر والحملة.',
    channel: 'store', audience: 'all_consented',
    coupon: { code: 'FREEDEL', kind: 'free_delivery', value: 0, min_subtotal: freeOver, max_uses: 100 } });
  // Repeat / reorder
  const stats = await customerStats(db, user.org_id);
  const buyers = stats.filter(s => s.delivered_count >= 1);
  const repeaters = stats.filter(s => s.delivered_count >= 2);
  const onceOnly = stats.filter(s => s.delivered_count === 1);
  if (buyers.length >= 5) push({ key: 'repeat:second-order', kind: 'reorder',
    title: 'حوّل الطلب الواحد إلى طلب ثانٍ',
    reason: `${onceOnly.length} عميلاً طلبوا مرة واحدة من ${buyers.length} مشترياً، ونسبة التكرار ${r2(repeaters.length / buyers.length * 100)}%.`,
    source_metric: { label: 'نسبة إعادة الطلب %', value: r2(repeaters.length / buyers.length * 100), period: 'كل الطلبات المسلمة' },
    step: 'فعّل أتمتة الطلب الثاني بعد 3 أيام بموافقة العميل، وقِس طلبات الكوبون.',
    channel: 'whatsapp', audience: 'second_order',
    coupon: { code: 'SECOND10', kind: 'percent', value: 10, min_subtotal: 40, max_uses: 100 } });
  // Boxes + weekend
  const boxItems = items.filter(i => /بوكس/.test(i.product_name));
  const boxQty = boxItems.reduce((s, i) => s + Number(i.qty || 0), 0);
  const weekendOrders = orders.filter(o => [5, 6].includes(
    new Date(new Date(o.created_at).getTime() + 3 * 3600e3).getUTCDay())).length;
  if (boxQty > 0 || weekendOrders >= 3) push({ key: 'box:weekend', kind: 'boxes',
    title: 'بوكسات نهاية الأسبوع للجمعات',
    reason: `بيعت ${r2(boxQty)} بوكسات آخر 28 يوماً، و${weekendOrders} طلباً جاءت الجمعة/السبت من ${orders.length}.`,
    source_metric: { label: 'بوكسات مباعة 28 يوماً', value: r2(boxQty), period: '28 يوماً' },
    step: 'فعّل أتمتة بوكس نهاية الأسبوع الخميس/الجمعة لعملاء متكررين، واعرض بوكس العائلة والجمعات أول المتجر.',
    channel: 'whatsapp', audience: 'repeat',
    coupon: { code: 'WEEKEND', kind: 'percent', value: 5, min_subtotal: 80, max_uses: 50 } });
  return { suggestions: out,
    data: { orders_28d: orders.length, avg_basket_sar: avgBasket,
      repeat_rate_pct: buyers.length ? r2(repeaters.length / buyers.length * 100) : null,
      peak_hour_riyadh: peakHour ?? null },
    note: 'اقتراحات من بيانات فعلية فقط؛ اعتماد الاقتراح ينشئ مسودة حملة، والكوبون والإرسال لا يعملان إلا باعتماد الحملة من الإدارة العليا.',
    source: 'طلبات وأصناف أدرى الفعلية آخر 28 يوماً' };
}
async function approveSuggestion(db, user, key, settings = {}) {
  assertOwner(user, 'اعتماد اقتراح رفع المبيعات');
  const { suggestions: list } = await suggestions(db, user, settings);
  const s = list.find(x => x.key === key);
  if (!s) throw err('اقتراح غير موجود في البيانات الحالية؛ حدّث الاقتراحات', 'NOT_FOUND');
  const campaign = await createCampaign(db, user, {
    title: s.title, channel: s.channel, audience: s.audience,
    branch_id: s.branch_id || null, product_id: s.product_id || null,
    goal: s.step, coupon_code: s.coupon?.code || null, coupon_kind: s.coupon?.kind,
    coupon_value: s.coupon?.value, coupon_min_subtotal: s.coupon?.min_subtotal,
    coupon_max_uses: s.coupon?.max_uses, max_messages: 100, baseline: s.baseline }, settings);
  await audit(db, { orgId: user.org_id, userId: user.id, action: 'marketing.suggestion.approve',
    entity: `campaign:${campaign.id}`, details: { key, source_metric: s.source_metric } });
  return { suggestion: s, campaign,
    note: 'أُنشئت مسودة حملة بخط الأساس؛ اعتمد الحملة لتفعيل الكوبون ثم جهّز الجمهور أو أرسل بقناة مفعلة.' };
}


/* ---------------- store incentives (encourage ordering, no invented offer) */
const INCENTIVE_KEYS = ['free_delivery','quick_reorder','boxes','loyalty',
  'first_order_coupon','tracking_push','encouragement_card'];
async function storeIncentives(db, orgId, settings = {}) {
  const on = k => settings[k] !== '0';
  const enabled = on('store_incentives_enabled');
  let firstCoupon = null;
  if (enabled && settings.incentive_first_order_enabled === '1'
      && settings.incentive_first_order_coupon_code) {
    const code = String(settings.incentive_first_order_coupon_code).trim().toUpperCase();
    const c = await db.prepare('SELECT * FROM coupons WHERE org_id=? AND code=? AND active=1')
      .get(orgId, code);
    const valid = c && (!c.expires_at || c.expires_at > now())
      && (c.max_uses === null || c.used_count < c.max_uses)
      && (c.kind !== 'percent' || c.value <= Number(settings.marketing_max_discount_pct || 20));
    if (valid) firstCoupon = { code: c.code, kind: c.kind, value: c.value,
      min_subtotal: c.min_subtotal || 0, expires_at: c.expires_at || null,
      max_uses: c.max_uses ?? null, used_count: c.used_count || 0,
      per_phone_limit: c.per_phone_limit ?? 1, first_order_only: true,
      label: c.kind === 'free_delivery' ? 'توصيل مجاني لأول طلب'
        : `كوبون أول طلب ${c.code}: خصم ${c.value}${c.kind === 'percent' ? '%' : ' ر.س'} لطلب ${c.min_subtotal || 0} ر.س فأكثر` };
  }
  return { enabled,
    free_delivery: enabled && on('incentive_free_delivery'),
    free_over_sar: Number(settings.delivery_free_over || 50),
    quick_reorder: enabled && on('incentive_quick_reorder'),
    boxes: enabled && on('incentive_boxes'),
    loyalty: enabled && on('incentive_loyalty') && settings.loyalty_owner_approved==='1',
    loyalty_note: settings.loyalty_owner_approved==='1'?'قواعد ولاء معتمدة من المالك':'الولاء موقوف حتى يعتمد المالك قيمه؛ الرصيد محفوظ',
    tracking_push: enabled && on('incentive_tracking_push'),
    card: { enabled: enabled && on('incentive_card_enabled'),
      cooldown_days: Number(settings.incentive_card_cooldown_days ?? 7) },
    first_order_coupon: firstCoupon,
    cart_recovery: await (async()=>{
      if(!enabled||settings.cart_recovery_enabled!=='1'||!settings.cart_recovery_coupon_code) return null;
      const code=String(settings.cart_recovery_coupon_code).trim().toUpperCase();
      const c=await db.prepare('SELECT * FROM coupons WHERE org_id=? AND code=? AND active=1').get(orgId,code);
      if(!c||(c.expires_at&&c.expires_at<=now())) return null;
      return {code:c.code,kind:c.kind,value:c.value,
        max_discount_sar:settings.cart_recovery_max_discount_sar===''?null:Number(settings.cart_recovery_max_discount_sar),
        label:`استرجاع سلة بكوبون ${c.code} باعتماد المالك وحد خصم مضبوط`};
    })(),
    note: 'حوافز بلا خصم مخترع: التوصيل المجاني بقاعدة معتمدة، وكوبون أول طلب لا يظهر إلا إن فعّلته الإدارة وكان كوبوناً حقيقياً معتمداً ضمن حد الخصم.' };
}
async function recordIncentiveEvent(db, orgId, p = {}) {
  const key = clean(p.incentive_key, 40);
  const kind = clean(p.kind, 20);
  if (!INCENTIVE_KEYS.includes(key)) throw err('حافز غير معروف');
  if (!['view','click','dismiss','order','coupon'].includes(kind)) throw err('حدث حافز غير معروف');
  await db.prepare(
    `INSERT INTO store_incentive_events(org_id,incentive_key,kind,order_code,coupon_code,created_at)
     VALUES(?,?,?,?,?,?)`).run(orgId, key, kind,
      clean(p.order_code, 40) || null, clean(p.coupon_code, 40) || null, now());
  return { ok: true };
}
async function incentiveStats(db, user, settings = {}) {
  assertCan(user, 'marketing.read');
  const rows = await db.prepare(
    `SELECT incentive_key,kind,COUNT(*) n FROM store_incentive_events
     WHERE org_id=? GROUP BY incentive_key,kind`).all(user.org_id);
  const byKey = {};
  for (const r of rows) {
    byKey[r.incentive_key] = byKey[r.incentive_key] || { views:0, clicks:0, dismissals:0, orders:0, coupons:0 };
    byKey[r.incentive_key][{view:'views',click:'clicks',dismiss:'dismissals',order:'orders',coupon:'coupons'}[r.kind]] = Number(r.n);
  }
  return { config: await storeIncentives(db, user.org_id, settings), stats: byKey,
    settings: { store_incentives_enabled: settings.store_incentives_enabled ?? '1',
      incentive_free_delivery: settings.incentive_free_delivery ?? '1',
      incentive_quick_reorder: settings.incentive_quick_reorder ?? '1',
      incentive_boxes: settings.incentive_boxes ?? '1',
      incentive_loyalty: settings.incentive_loyalty ?? '1',
      incentive_tracking_push: settings.incentive_tracking_push ?? '1',
      incentive_card_enabled: settings.incentive_card_enabled ?? '1',
      incentive_card_cooldown_days: settings.incentive_card_cooldown_days ?? '7',
      incentive_first_order_enabled: settings.incentive_first_order_enabled ?? '0',
      incentive_first_order_coupon_code: settings.incentive_first_order_coupon_code ?? '',
      incentive_first_order_kind: settings.incentive_first_order_kind ?? 'percent',
      incentive_first_order_value: settings.incentive_first_order_value ?? '',
      incentive_first_order_days: settings.incentive_first_order_days ?? '',
      incentive_first_order_max_uses: settings.incentive_first_order_max_uses ?? '',
      incentive_first_order_min_subtotal: settings.incentive_first_order_min_subtotal ?? '',
      marketing_max_discount_pct: settings.marketing_max_discount_pct ?? '20' },
    note: 'القياس: مشاهدات ونقر وإغلاق وطلبات وكوبونات من أحداث المتجر؛ لا يُنسب طلب لحافز إلا بحدث طلب مسجل من المتجر.' };
}

async function overview(db, user, settings = {}, env = process.env) {
  assertCan(user, 'marketing.read');
  const [campaigns, automations, sugg] = await Promise.all([
    listCampaigns(db, user, settings), listAutomations(db, user, settings),
    suggestions(db, user, settings)]);
  const monthStart = new Date(); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0);
  const monthMsgs = await db.prepare(
    `SELECT status,COUNT(*) n FROM marketing_messages WHERE org_id=? AND created_at>=? GROUP BY status`)
    .all(user.org_id, monthStart.toISOString());
  const optouts = Number((await db.prepare(
    'SELECT COUNT(*) n FROM marketing_optouts WHERE org_id=?').get(user.org_id)).n);
  const consentedCount = (await resolveAudience(db, user,
    { audience: 'all_consented', channel: 'whatsapp' })).length;
  return { campaigns: campaigns.rows, automations: automations.rows,
    templates: automations.templates, suggestions: sugg.suggestions,
    suggestion_data: sugg.data, suggestion_note: sugg.note,
    channels: CHANNELS, audiences: AUDIENCES,
    consented_whatsapp_customers: consentedCount, optouts,
    messages_this_month: Object.fromEntries(monthMsgs.map(m => [m.status, Number(m.n)])),
    marketing_enabled: settings.customer_marketing_enabled === '1',
    official_whatsapp_configured: Boolean(env.TELNYX_API_KEY
      || (env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID)),
    whatsapp_provider: env.TELNYX_API_KEY ? 'telnyx'
      : (env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID ? 'meta' : null),
    telnyx_ready_unactivated: !env.TELNYX_API_KEY,
    whatsapp_note: env.TELNYX_API_KEY
      ? 'واتساب الرسمي مهيأ عبر Telnyx ببيانات خادم؛ الإرسال التسويقي يبقى باعتماد مالك وموافقة وحدود.'
      : 'محوّل Telnyx جاهز في أدرى وغير مفعّل: لا حساب ولا مفاتيح ولا إرسال؛ روابط wa.me يدوية موسومة حتى الربط.',
    limits: { max_discount_pct: Number(settings.marketing_max_discount_pct || 20),
      cost_per_message_sar: settings.marketing_cost_per_message_sar === ''
        || settings.marketing_cost_per_message_sar == null
        ? null : Number(settings.marketing_cost_per_message_sar) },
    incentives: await incentiveStats(db, user, settings),
    store_funnel: user.role==='owner'
      ? await storePlus.funnelReport(db, user, 7).catch(()=>null) : null,
    note: 'لا حملة جماعية ولا خصم ولا إرسال إلا باعتماد الإدارة العليا وضمن حد الرسائل والميزانية وموافقة العميل؛ واتساب الرسمي غير مفعل حتى ربطه.' };
}

module.exports = { CHANNELS, AUDIENCES, TRIGGERS, storeUrl, renderMessage, customerStats, optoutSet,
  resolveAudience, audiencePreview, createCampaign, listCampaigns, approveCampaign,
  campaignAction, recordCampaignSpend, dispatchCampaign, campaignResults,
  createAutomation, listAutomations, automationAction, runAutomations,
  recordOptout, listOptouts, handleInboundOptouts, setCustomerOccasion,
  suggestions, approveSuggestion, overview, baselineSnapshot,
  INCENTIVE_KEYS, storeIncentives, recordIncentiveEvent, incentiveStats };
