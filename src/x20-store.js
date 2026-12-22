'use strict';
/** X20 store track (2026-12-22): honest payment-method status, per-branch
 * live availability with alternatives, consent-only cart/inactive recovery,
 * and a Hungerstation/Keeta channel model.
 *
 * Honesty rules (owner decisions, do not soften):
 *  - mada/Apple Pay are «مجهز غير مفعّل» until a provider is approved AND
 *    server keys exist AND payment_enabled=1 (platform.paymentStatus is the
 *    single source of truth). No fake checkout URL is ever produced here.
 *  - Availability comes only from real day/stock data (ops.branchAvailability:
 *    carryover+received+transfers-waste-reserved-pos). No day data for a
 *    product => status 'unknown', never a claimed stockout.
 *  - Recovery requires explicit consent; sending stays blocked
 *    («موقوف: واتساب رسمي غير مفعّل») — this module never sends anything.
 *  - Channels are «غير مكتمل» (no live sync claimed); channel orders are
 *    imported into channel_orders only, isolated from store `orders`. */
const { now } = require('./db');
const ops = require('./ops');
const platform = require('./platform');
const growth = require('./growth');
const mv = require('./movement');
const { audit } = require('./audit');

const err = (m, code = 'VALIDATION') => { const e = new Error(m); e.code = code; return e; };
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;

const RECOVERY_SEND_STATUS = 'blocked_whatsapp_not_enabled';
const RECOVERY_SEND_LABEL = 'موقوف: واتساب رسمي غير مفعّل';
const CHANNELS = {
  hungerstation: { key: 'hungerstation', name_ar: 'هنقرستيشن' },
  keeta: { key: 'keeta', name_ar: 'كيتا' },
};

/* ---------------- new tables (idempotent, both engines) ---------------- */
async function ensureX20StoreTables(db) {
  const id = db.engine === 'postgres' ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY';
  const stmts = [
    `CREATE TABLE IF NOT EXISTS recovery_consents(id ${id},org_id INTEGER NOT NULL,
      phone TEXT NOT NULL,name TEXT,consent INTEGER NOT NULL DEFAULT 0,source TEXT,
      consented_at TEXT,revoked_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
      UNIQUE(org_id,phone))`,
    `CREATE TABLE IF NOT EXISTS recovery_events(id ${id},org_id INTEGER NOT NULL,
      phone TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('cart','inactive')),
      branch_id INTEGER,cart_json TEXT NOT NULL DEFAULT '[]',total_sar REAL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','returned','ordered','dismissed','expired')),
      send_status TEXT NOT NULL DEFAULT '${RECOVERY_SEND_STATUS}',
      consent_source TEXT,return_order_id INTEGER,return_order_code TEXT,return_total_sar REAL,
      outcome_note TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,outcome_at TEXT)`,
    `CREATE TABLE IF NOT EXISTS channel_listings(id ${id},org_id INTEGER NOT NULL,
      channel TEXT NOT NULL,branch_id INTEGER,product_id INTEGER NOT NULL,
      external_id TEXT,title TEXT,price_sar REAL,available INTEGER,
      commission_pct REAL,source TEXT NOT NULL DEFAULT 'manual',
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
      UNIQUE(org_id,channel,branch_id,product_id))`,
    `CREATE TABLE IF NOT EXISTS channel_orders(id ${id},org_id INTEGER NOT NULL,
      channel TEXT NOT NULL,branch_id INTEGER,external_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'imported',total_sar REAL NOT NULL,
      commission_pct REAL,commission_sar REAL,net_sar REAL,
      customer_name TEXT,customer_phone TEXT,items_json TEXT NOT NULL DEFAULT '[]',
      source TEXT NOT NULL DEFAULT 'manual_import',order_id INTEGER,
      ordered_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
      UNIQUE(org_id,channel,external_id))`,
  ];
  for (const s of stmts) await db.prepare(s).run();
  return { ok: true, tables: ['recovery_consents', 'recovery_events', 'channel_listings', 'channel_orders'] };
}

/* ---------------- 6) payment methods status ---------------- */
/** Store-facing payment status. COD always enabled; mada/Apple Pay only
 * 'enabled' when platform.paymentStatus says active (approved provider +
 * server keys + payment_enabled=1), otherwise 'prepared_not_enabled' with
 * the exact blockers. Never returns a checkout URL. */
async function paymentMethodsStatus(db, orgId, env = process.env) {
  const settings = await ops.getSettings(db, orgId);
  const st = platform.paymentStatus(settings, env);
  const blockers = [];
  if (!st.provider) blockers.push('لا مزود دفع معتمد مضبوط (payment_provider)');
  if (!st.has_secret) blockers.push('لا مفاتيح مزود في متغيرات بيئة الخادم');
  if (settings.payment_enabled !== '1') blockers.push('الدفع الإلكتروني غير مفعّل من الإعدادات باعتماد المالك');
  const electronic = (key, name_ar) => ({
    key, name_ar,
    status: st.active ? 'enabled' : 'prepared_not_enabled',
    label_ar: st.active ? `${name_ar} مفعّل` : `${name_ar} مجهز غير مفعّل`,
    checkout_url: null, // never fabricated; real checkout lives in platform.createPayment
  });
  const attempts = await db.prepare(
    'SELECT COUNT(*) c FROM payment_attempts WHERE org_id=?').get(orgId).catch(() => ({ c: 0 }));
  return {
    methods: [
      { key: 'cash_on_delivery', name_ar: 'الدفع عند الاستلام/التسليم',
        status: 'enabled', label_ar: 'الدفع عند الاستلام مفعّل', checkout_url: null },
      electronic('mada', 'مدى'),
      electronic('apple_pay', 'Apple Pay'),
    ],
    electronic_enabled: Boolean(st.active),
    electronic_status: st.active ? 'enabled' : 'prepared_not_enabled',
    provider: st.provider || null,
    provider_approved: Boolean(st.provider),
    keys_configured: Boolean(st.has_secret),
    blockers: st.active ? [] : blockers,
    payment_attempts_total: Number(attempts?.c || 0),
    note: st.active
      ? 'الدفع الإلكتروني مفعّل ببيانات اعتماد الخادم؛ الدفع عند الاستلام يبقى متاحاً.'
      : 'مدى وApple Pay مجهزان غير مفعّلين: لا مزود معتمد ولا مفاتيح مكتملة؛ الدفع عند الاستلام هو المتاح الآن، ولا رابط دفع وهمي.',
  };
}

/* ---------------- 7) per-branch live availability ---------------- */
/** Live availability for every active product in one branch.
 * status: 'available' (known remaining > 0) | 'sold_out' (known remaining
 * = 0 from a real day line; this branch only) | 'unknown' (no day/stock
 * data — never claimed sold out). Sold-out items carry an alternative from
 * the same category available in this branch and the nearest other branch
 * where the product is known-available (haversine when coordinates exist in
 * branch settings, else same-city first; distance_km null without coords). */
async function branchAvailability(db, orgId, branchId, opts = {}) {
  const date = opts.date || mv.today();
  const branch = await db.prepare('SELECT id,name_ar,city,slug FROM branches WHERE id=? AND org_id=?')
    .get(Number(branchId), orgId);
  if (!branch) throw err('فرع غير موجود في هذه المنظمة', 'NOT_FOUND');
  const [settings, products, branches] = await Promise.all([
    ops.getSettings(db, orgId),
    db.prepare(`SELECT id,name,unit,category,reference_price,min_qty FROM products
      WHERE org_id=? AND active=1 ORDER BY sort_order,id`).all(orgId),
    db.prepare('SELECT id,name_ar,city,slug FROM branches WHERE org_id=? ORDER BY id').all(orgId),
  ]);
  const open = branches.filter(b => !ops.branchHours(settings, b.id).coming_soon);
  const availByBranch = {};
  await Promise.all(open.map(async b => {
    availByBranch[b.id] = await ops.branchAvailability(db, orgId, b.id, date);
  }));
  const lineOf = (bid, pid) => {
    const a = availByBranch[bid];
    if (!a || !a.known) return null;
    return a.by_product[pid] || null; // day started but no line => no data for this product
  };
  const statusOf = (bid, pid) => {
    const line = lineOf(bid, pid);
    if (!line) return { status: 'unknown', remaining_est: null };
    return line.remaining_est > 0
      ? { status: 'available', remaining_est: r2(line.remaining_est) }
      : { status: 'sold_out', remaining_est: 0 };
  };
  const here = ops.branchHours(settings, branch.id);
  const nearestOther = pid => {
    const cands = open.filter(b => b.id !== branch.id)
      .map(b => {
        const s = statusOf(b.id, pid);
        if (s.status !== 'available') return null;
        const h = ops.branchHours(settings, b.id);
        const dist = (here.lat != null && h.lat != null)
          ? r2(growth.haversineKm(here.lat, here.lng, h.lat, h.lng)) : null;
        return { branch_id: b.id, name_ar: b.name_ar, city: b.city, slug: b.slug,
          remaining_est: s.remaining_est, distance_km: dist,
          same_city: b.city === branch.city,
          basis: dist != null ? 'coordinates' : (b.city === branch.city ? 'same_city' : 'branch_order') };
      }).filter(Boolean);
    cands.sort((a, b) => {
      if (a.distance_km != null && b.distance_km != null) return a.distance_km - b.distance_km;
      if (a.distance_km != null) return -1;
      if (b.distance_km != null) return 1;
      if (a.same_city !== b.same_city) return a.same_city ? -1 : 1;
      return a.branch_id - b.branch_id;
    });
    return cands[0] || null;
  };
  const items = products.map(p => {
    const s = statusOf(branch.id, p.id);
    const item = { product_id: p.id, name: p.name, category: p.category, unit: p.unit,
      price_sar: p.reference_price, min_qty: p.min_qty ?? 1,
      status: s.status, remaining_est: s.remaining_est,
      label_ar: s.status === 'available' ? 'متوفر في هذا الفرع'
        : s.status === 'sold_out' ? 'نفد في هذا الفرع'
        : 'التوفر غير مؤكد بعد في هذا الفرع',
      alternative: null, nearest_branch: null };
    if (s.status === 'sold_out') {
      const alts = products.filter(q => q.id !== p.id && q.category === p.category)
        .map(q => ({ q, s: statusOf(branch.id, q.id) }))
        .filter(x => x.s.status === 'available')
        .sort((a, b) => Math.abs((a.q.reference_price ?? 0) - (p.reference_price ?? 0))
          - Math.abs((b.q.reference_price ?? 0) - (p.reference_price ?? 0)));
      if (alts[0]) item.alternative = { product_id: alts[0].q.id, name: alts[0].q.name,
        category: alts[0].q.category, price_sar: alts[0].q.reference_price,
        remaining_est: alts[0].s.remaining_est };
      item.nearest_branch = nearestOther(p.id);
    }
    return item;
  });
  const mine = availByBranch[branch.id] || { known: false, status: 'not_started' };
  return { branch: { id: branch.id, name_ar: branch.name_ar, city: branch.city, slug: branch.slug },
    date, day_status: mine.status, known: Boolean(mine.known),
    summary: { available: items.filter(i => i.status === 'available').length,
      sold_out: items.filter(i => i.status === 'sold_out').length,
      unknown: items.filter(i => i.status === 'unknown').length },
    items,
    note: mine.known
      ? 'التوفر من بيانات يوم الفرع الحقيقية (مستلم/متبقٍ/محجوز)؛ النفاد يخص هذا الفرع فقط.'
      : 'لم تبدأ بيانات يوم هذا الفرع بعد؛ التوفر موسوم غير مؤكد ولا يُدّعى نفاد أي منتج.' };
}

/* ---------------- 9) consent-only recovery ---------------- */
const validPhone = p => {
  const d = growth.normalizePhone(p);
  return /^9665\d{8}$/.test(d) ? d : null;
};
async function isOptedOut(db, orgId, phone) {
  const row = await db.prepare(
    `SELECT id FROM marketing_optouts WHERE org_id=? AND phone LIKE ? AND channel IN ('all','whatsapp') LIMIT 1`)
    .get(orgId, '%' + phone.slice(-9)).catch(() => null);
  return Boolean(row);
}

/** Register explicit recovery consent (+ optional pending recovery event).
 * consent must be exactly true; anything else is rejected and nothing is
 * stored. Opted-out numbers are rejected. Sending stays blocked. */
async function registerRecoveryConsent(db, orgId, p = {}) {
  await ensureX20StoreTables(db);
  const phone = validPhone(p.phone);
  if (!phone) throw err('رقم جوال سعودي غير صالح');
  if (p.consent !== true) throw err('الاسترداد بموافقة صريحة فقط؛ لم تُسجل أي موافقة', 'CONSENT_REQUIRED');
  if (await isOptedOut(db, orgId, phone))
    throw err('هذا الرقم ألغى الاشتراك؛ لا يُسجل للاسترداد', 'OPTED_OUT');
  const source = String(p.source || 'store').slice(0, 40);
  const kind = ['cart', 'inactive'].includes(p.kind) ? p.kind : null;
  const ts = now();
  const existing = await db.prepare('SELECT * FROM recovery_consents WHERE org_id=? AND phone=?')
    .get(orgId, phone);
  if (existing) {
    await db.prepare(`UPDATE recovery_consents SET consent=1,name=COALESCE(?,name),source=?,
      consented_at=?,revoked_at=NULL,updated_at=? WHERE id=?`)
      .run(p.name ? String(p.name).slice(0, 80) : null, source, ts, ts, existing.id);
  } else {
    await db.prepare(`INSERT INTO recovery_consents(org_id,phone,name,consent,source,consented_at,created_at,updated_at)
      VALUES(?,?,?,1,?,?,?,?)`)
      .run(orgId, phone, p.name ? String(p.name).slice(0, 80) : null, source, ts, ts, ts);
  }
  // Mirror onto the customer record (consent is explicit here, never invented).
  const cust = await db.prepare('SELECT id FROM customers WHERE org_id=? AND phone LIKE ?')
    .get(orgId, '%' + phone.slice(-9)).catch(() => null);
  if (cust) {
    await db.prepare(`UPDATE customers SET marketing_consent=1,whatsapp_consent=1,
      consent_source=?,consent_at=?,updated_at=? WHERE id=?`).run(source, ts, ts, cust.id).catch(() => {});
  } else {
    await db.prepare(`INSERT INTO customers(org_id,phone,name,created_at,updated_at,source,consent_source,consent_at,marketing_consent,whatsapp_consent)
      VALUES(?,?,?,?,?,?,?,?,1,1)`)
      .run(orgId, phone, p.name ? String(p.name).slice(0, 80) : null, ts, ts, source, source, ts)
      .catch(() => {});
  }
  let event = null;
  if (kind) {
    const cart = Array.isArray(p.cart) ? p.cart.slice(0, 50) : [];
    const total = Number(p.total_sar);
    const id = Number((await db.prepare(`INSERT INTO recovery_events
      (org_id,phone,kind,branch_id,cart_json,total_sar,status,send_status,consent_source,created_at,updated_at)
      VALUES(?,?,?,?,?,?,'pending',?,?,?,?)`)
      .run(orgId, phone, kind, p.branch_id ? Number(p.branch_id) : null,
        JSON.stringify(cart), Number.isFinite(total) && total >= 0 ? r2(total) : null,
        RECOVERY_SEND_STATUS, source, ts, ts)).lastInsertRowid);
    event = await db.prepare('SELECT * FROM recovery_events WHERE id=?').get(id);
  }
  await audit(db, { orgId, userId: null, action: 'recovery.consent.register',
    entity: `phone:${phone.slice(-4)}`, details: { source, kind } }).catch(() => {});
  return { ok: true, phone, consent: true, source, consented_at: ts,
    event: event ? { id: event.id, kind: event.kind, status: event.status } : null,
    send_status: RECOVERY_SEND_STATUS, send_label_ar: RECOVERY_SEND_LABEL,
    note: 'سُجلت الموافقة الصريحة؛ الإرسال موقوف حتى تفعيل واتساب الرسمي، ولا رسالة تُرسل الآن.' };
}

/** Recovery candidates: pending consented events + consented open abandoned
 * carts + consented inactive customers (last delivered order older than
 * inactive_days, none since). Opt-outs and non-consented are always
 * excluded. Return is measured from real later orders, never assumed. */
async function recoveryCandidates(db, orgId, opts = {}) {
  await ensureX20StoreTables(db);
  const inactiveDays = Math.min(365, Math.max(1, Number(opts.inactive_days || 30) || 30));
  const limit = Math.min(200, Math.max(1, Number(opts.limit || 100) || 100));
  const byPhone = new Map();
  const add = c => { if (!byPhone.has(c.phone)) byPhone.set(c.phone, c); };

  const events = await db.prepare(
    `SELECT * FROM recovery_events WHERE org_id=? AND status='pending' ORDER BY created_at DESC LIMIT ?`)
    .all(orgId, limit);
  for (const e of events) add({ phone: e.phone, kind: e.kind, source: 'recovery_event',
    event_id: e.id, branch_id: e.branch_id, total_sar: e.total_sar, since: e.created_at });

  const carts = await db.prepare(
    `SELECT * FROM abandoned_carts WHERE org_id=? AND status='open' AND consent=1
     ORDER BY created_at DESC LIMIT ?`).all(orgId, limit).catch(() => []);
  for (const c of carts) {
    const phone = validPhone(c.phone); if (!phone) continue;
    add({ phone, kind: 'cart', source: 'abandoned_cart', event_id: null,
      branch_id: c.branch_id, total_sar: c.total_sar, since: c.created_at });
  }

  const cutoff = new Date(Date.now() - inactiveDays * 864e5).toISOString();
  // Portable across SQLite/Postgres: match delivered orders by phone suffix in JS.
  const consentedCust = await db.prepare(
    `SELECT phone,name,home_branch_id FROM customers
     WHERE org_id=? AND marketing_consent=1 AND whatsapp_consent=1 LIMIT 500`)
    .all(orgId).catch(() => []);
  const delivered = await db.prepare(
    `SELECT customer_phone,created_at FROM orders
     WHERE org_id=? AND status='delivered' ORDER BY created_at DESC LIMIT 2000`)
    .all(orgId).catch(() => []);
  const lastBySuffix = new Map();
  for (const o of delivered) {
    const suf = growth.normalizePhone(o.customer_phone).slice(-9);
    const cur = lastBySuffix.get(suf);
    if (!cur) lastBySuffix.set(suf, { last_order_at: o.created_at, orders: 1 });
    else cur.orders++;
  }
  const inactive = consentedCust.map(c => {
    const m = lastBySuffix.get(growth.normalizePhone(c.phone).slice(-9));
    return m && m.last_order_at < cutoff
      ? { ...c, last_order_at: m.last_order_at, orders: m.orders } : null;
  }).filter(Boolean).sort((a, b) => a.last_order_at.localeCompare(b.last_order_at)).slice(0, limit);
  for (const c of inactive) {
    const phone = validPhone(c.phone); if (!phone) continue;
    add({ phone, kind: 'inactive', source: 'inactive_customer', event_id: null,
      branch_id: c.home_branch_id, total_sar: null, since: c.last_order_at,
      last_order_at: c.last_order_at, delivered_orders: Number(c.orders) });
  }

  const out = [];
  for (const c of byPhone.values()) {
    if (await isOptedOut(db, orgId, c.phone)) continue;
    const consent = await db.prepare(
      'SELECT consent FROM recovery_consents WHERE org_id=? AND phone=?').get(orgId, c.phone);
    const cust = await db.prepare(
      `SELECT marketing_consent,whatsapp_consent FROM customers WHERE org_id=? AND phone LIKE ?`)
      .get(orgId, '%' + c.phone.slice(-9)).catch(() => null);
    const consented = Boolean(consent?.consent) || Boolean(cust?.marketing_consent && cust?.whatsapp_consent)
      || c.source === 'abandoned_cart'; // cart row itself carries consent=1
    if (!consented) continue;
    const back = await db.prepare(
      `SELECT code,total_sar,created_at FROM orders WHERE org_id=? AND customer_phone LIKE ?
       AND status!='cancelled' AND created_at>? ORDER BY created_at ASC LIMIT 1`)
      .get(orgId, '%' + c.phone.slice(-9), c.since || '1970-01-01');
    out.push({ ...c, consent: true,
      returned: Boolean(back),
      return_order: back ? { code: back.code, total_sar: back.total_sar, created_at: back.created_at } : null,
      send_status: RECOVERY_SEND_STATUS, send_label_ar: RECOVERY_SEND_LABEL });
    if (out.length >= limit) break;
  }
  return { candidates: out, inactive_days: inactiveDays,
    send_status: RECOVERY_SEND_STATUS, send_label_ar: RECOVERY_SEND_LABEL,
    note: 'مرشحون بموافقة صريحة فقط ودون إلغاء اشتراك؛ العودة مقاسة من طلبات لاحقة حقيقية، والإرسال موقوف: واتساب رسمي غير مفعّل.' };
}

/** Record a recovery outcome. 'send_attempted' never sends: it returns the
 * blocked status and leaves the event pending. 'ordered'/'returned' require
 * a real later order for that phone (verified, optionally by code). */
async function markRecoveryOutcome(db, orgId, p = {}) {
  await ensureX20StoreTables(db);
  const outcome = String(p.outcome || '').trim();
  if (!['returned', 'ordered', 'dismissed', 'expired', 'send_attempted'].includes(outcome))
    throw err('نتيجة استرداد غير معروفة');
  let event = null;
  if (p.event_id) event = await db.prepare(
    'SELECT * FROM recovery_events WHERE id=? AND org_id=?').get(Number(p.event_id), orgId);
  else if (p.phone) {
    const phone = validPhone(p.phone);
    if (phone) event = await db.prepare(
      `SELECT * FROM recovery_events WHERE org_id=? AND phone=? AND status='pending'
       ORDER BY created_at DESC LIMIT 1`).get(orgId, phone);
  }
  if (!event) throw err('حدث استرداد معلق غير موجود', 'NOT_FOUND');
  if (outcome === 'send_attempted') {
    return { ok: false, sent: false, event_id: event.id, status: event.status,
      send_status: RECOVERY_SEND_STATUS, send_label_ar: RECOVERY_SEND_LABEL,
      note: 'لم تُرسل أي رسالة: واتساب رسمي غير مفعّل.' };
  }
  const ts = now();
  let order = null;
  if (outcome === 'returned' || outcome === 'ordered') {
    order = p.order_code
      ? await db.prepare(`SELECT id,code,total_sar,created_at FROM orders
          WHERE org_id=? AND code=? AND customer_phone LIKE ?`)
          .get(orgId, String(p.order_code).trim().toUpperCase(), '%' + event.phone.slice(-9))
      : await db.prepare(`SELECT id,code,total_sar,created_at FROM orders
          WHERE org_id=? AND customer_phone LIKE ? AND status!='cancelled' AND created_at>?
          ORDER BY created_at ASC LIMIT 1`)
          .get(orgId, '%' + event.phone.slice(-9), event.created_at);
    if (!order) throw err('لا طلب لاحق حقيقي لهذا الرقم بعد حدث الاسترداد؛ لا تُسجل عودة وهمية', 'NO_RETURN_ORDER');
  }
  await db.prepare(`UPDATE recovery_events SET status=?,return_order_id=?,return_order_code=?,
    return_total_sar=?,outcome_note=?,outcome_at=?,updated_at=? WHERE id=?`)
    .run(outcome, order?.id ?? null, order?.code ?? null,
      order?.total_sar != null ? r2(order.total_sar) : null,
      p.note ? String(p.note).slice(0, 200) : null, ts, ts, event.id);
  await audit(db, { orgId, userId: p.user_id || null, action: 'recovery.outcome',
    entity: `recovery_event:${event.id}`, details: { outcome, order_code: order?.code || null } })
    .catch(() => {});
  return { ok: true, event_id: event.id, status: outcome,
    return_order: order ? { id: order.id, code: order.code, total_sar: order.total_sar } : null,
    send_status: RECOVERY_SEND_STATUS, send_label_ar: RECOVERY_SEND_LABEL };
}

/* ---------------- 10) Hungerstation / Keeta channel model ---------------- */
function channelKey(v) {
  const k = String(v || '').trim().toLowerCase();
  if (!CHANNELS[k]) throw err('قناة غير معروفة: hungerstation أو keeta');
  return k;
}
async function upsertChannelListing(db, orgId, p = {}) {
  await ensureX20StoreTables(db);
  const channel = channelKey(p.channel);
  const product = await db.prepare('SELECT id,name,reference_price FROM products WHERE id=? AND org_id=?')
    .get(Number(p.product_id), orgId);
  if (!product) throw err('منتج غير موجود في هذه المنظمة', 'NOT_FOUND');
  let branchId = p.branch_id ? Number(p.branch_id) : null;
  if (branchId && !await db.prepare('SELECT id FROM branches WHERE id=? AND org_id=?').get(branchId, orgId))
    throw err('فرع غير موجود في هذه المنظمة', 'NOT_FOUND');
  const price = p.price_sar == null ? product.reference_price : Number(p.price_sar);
  if (price != null && (!Number.isFinite(price) || price < 0)) throw err('سعر قناة غير صالح');
  const commission = p.commission_pct == null ? null : Number(p.commission_pct);
  if (commission != null && (!Number.isFinite(commission) || commission < 0 || commission > 100))
    throw err('نسبة عمولة بين 0 و100');
  const ts = now();
  const existing = await db.prepare(
    `SELECT id FROM channel_listings WHERE org_id=? AND channel=? AND product_id=?
     AND (branch_id=? OR (branch_id IS NULL AND ? IS NULL))`)
    .get(orgId, channel, product.id, branchId, branchId);
  const vals = [p.external_id ? String(p.external_id).slice(0, 80) : null,
    p.title ? String(p.title).slice(0, 120) : product.name,
    price, p.available == null ? null : (p.available ? 1 : 0), commission, ts];
  if (existing) {
    await db.prepare(`UPDATE channel_listings SET external_id=?,title=?,price_sar=?,
      available=?,commission_pct=?,updated_at=? WHERE id=?`).run(...vals, existing.id);
    return { ok: true, id: existing.id, channel, product_id: product.id, branch_id: branchId, updated: true };
  }
  const id = Number((await db.prepare(`INSERT INTO channel_listings
    (org_id,channel,branch_id,product_id,external_id,title,price_sar,available,commission_pct,source,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,'manual',?,?)`)
    .run(orgId, channel, branchId, product.id, vals[0], vals[1], vals[2], vals[3], vals[4], ts, ts))
    .lastInsertRowid);
  return { ok: true, id, channel, product_id: product.id, branch_id: branchId, updated: false };
}

/** Import one channel order (manual today, API later). Source-isolated:
 * writes channel_orders only — never a store `orders` row — and dedupes on
 * (org, channel, external_id). Commission comes from the payload or the
 * channel_<key>_commission_pct setting; absent both it stays null (unknown,
 * never invented). */
async function importChannelOrder(db, orgId, p = {}) {
  await ensureX20StoreTables(db);
  const channel = channelKey(p.channel);
  const externalId = String(p.external_id || '').trim();
  if (!externalId) throw err('رقم طلب القناة الخارجي مطلوب لمنع التكرار');
  const total = Number(p.total_sar);
  if (!Number.isFinite(total) || total < 0) throw err('إجمالي طلب القناة غير صالح');
  let branchId = p.branch_id ? Number(p.branch_id) : null;
  if (branchId && !await db.prepare('SELECT id FROM branches WHERE id=? AND org_id=?').get(branchId, orgId))
    throw err('فرع غير موجود في هذه المنظمة', 'NOT_FOUND');
  const dup = await db.prepare(
    'SELECT * FROM channel_orders WHERE org_id=? AND channel=? AND external_id=?')
    .get(orgId, channel, externalId);
  if (dup) return { ok: true, duplicate: true, id: dup.id, channel, external_id: externalId,
    total_sar: dup.total_sar, commission_sar: dup.commission_sar, net_sar: dup.net_sar,
    source: dup.source, note: 'طلب قناة مستورد سابقاً بنفس الرقم؛ لم يُكرر.' };
  let commissionPct = p.commission_pct == null ? null : Number(p.commission_pct);
  if (commissionPct == null) {
    const settings = await ops.getSettings(db, orgId);
    const v = settings[`channel_${channel}_commission_pct`];
    commissionPct = v === '' || v == null ? null : Number(v);
  }
  if (commissionPct != null && (!Number.isFinite(commissionPct) || commissionPct < 0 || commissionPct > 100))
    throw err('نسبة عمولة بين 0 و100');
  const commissionSar = commissionPct == null ? null : r2(total * commissionPct / 100);
  const netSar = commissionSar == null ? null : r2(total - commissionSar);
  const ts = now();
  const id = Number((await db.prepare(`INSERT INTO channel_orders
    (org_id,channel,branch_id,external_id,status,total_sar,commission_pct,commission_sar,net_sar,
     customer_name,customer_phone,items_json,source,ordered_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(orgId, channel, branchId, externalId,
      String(p.status || 'imported').slice(0, 40), r2(total), commissionPct, commissionSar, netSar,
      p.customer_name ? String(p.customer_name).slice(0, 80) : null,
      p.customer_phone ? growth.normalizePhone(p.customer_phone) : null,
      JSON.stringify(Array.isArray(p.items) ? p.items.slice(0, 100) : []),
      String(p.source || 'manual_import').slice(0, 40),
      p.ordered_at ? String(p.ordered_at).slice(0, 40) : null, ts, ts)).lastInsertRowid);
  await audit(db, { orgId, userId: p.user_id || null, action: 'channel.order.import',
    entity: `channel_order:${id}`, details: { channel, external_id: externalId, total_sar: r2(total) } })
    .catch(() => {});
  return { ok: true, duplicate: false, id, channel, external_id: externalId, branch_id: branchId,
    total_sar: r2(total), commission_pct: commissionPct, commission_sar: commissionSar,
    net_sar: netSar, source: String(p.source || 'manual_import'),
    note: commissionPct == null
      ? 'استُورد الطلب بمصدره المعزول؛ العمولة غير معروفة (لا نسبة مدخلة ولا إعداد قناة) فلم تُخترع.'
      : 'استُورد الطلب بمصدره المعزول مع عمولته وصافيه؛ لا يختلط بطلبات المتجر.' };
}

/** Owner channel model: per channel, connection honestly 'incomplete'
 * (no live sync), listings (real channel_listings rows; catalog products
 * shown as not-yet-listed proposals when a channel has none), and imported
 * orders with source + commission totals. */
async function channelsModel(db, orgId) {
  await ensureX20StoreTables(db);
  const settings = await ops.getSettings(db, orgId);
  const products = await db.prepare(
    `SELECT id,name,category,reference_price FROM products WHERE org_id=? AND active=1
     ORDER BY sort_order,id`).all(orgId);
  const channels = [];
  for (const ch of Object.values(CHANNELS)) {
    const listings = await db.prepare(
      `SELECT l.*,p.name product_name,p.category FROM channel_listings l
       JOIN products p ON p.id=l.product_id WHERE l.org_id=? AND l.channel=?
       ORDER BY l.branch_id,l.id`).all(orgId, ch.key);
    const orders = await db.prepare(
      `SELECT * FROM channel_orders WHERE org_id=? AND channel=? ORDER BY created_at DESC LIMIT 50`)
      .all(orgId, ch.key);
    const agg = await db.prepare(
      `SELECT COUNT(*) n,COALESCE(SUM(total_sar),0) sales,
        COALESCE(SUM(commission_sar),0) commission,COALESCE(SUM(net_sar),0) net,
        SUM(CASE WHEN commission_sar IS NULL THEN 1 ELSE 0 END) unknown_commission
       FROM channel_orders WHERE org_id=? AND channel=?`).get(orgId, ch.key);
    const settingPct = settings[`channel_${ch.key}_commission_pct`];
    channels.push({
      key: ch.key, name_ar: ch.name_ar,
      connection_status: 'incomplete',
      connection_label_ar: 'الربط غير مكتمل — لا مزامنة حية',
      live_sync: false,
      commission_pct_setting: settingPct === '' || settingPct == null ? null : Number(settingPct),
      listings: listings.length ? listings.map(l => ({
        id: l.id, branch_id: l.branch_id, product_id: l.product_id,
        name: l.title || l.product_name, category: l.category,
        price_sar: l.price_sar, available: l.available == null ? null : Boolean(l.available),
        commission_pct: l.commission_pct, external_id: l.external_id, source: l.source,
        listed: true }))
        : products.map(p => ({ id: null, branch_id: null, product_id: p.id, name: p.name,
          category: p.category, price_sar: p.reference_price, available: null,
          commission_pct: null, external_id: null, source: 'catalog_not_listed', listed: false })),
      listings_source: listings.length ? 'channel_listings' : 'catalog_not_listed',
      orders_summary: { count: Number(agg.n), sales_sar: r2(agg.sales),
        commission_sar: r2(agg.commission), net_sar: r2(agg.net),
        orders_unknown_commission: Number(agg.unknown_commission || 0) },
      recent_orders: orders.map(o => ({ id: o.id, external_id: o.external_id,
        branch_id: o.branch_id, status: o.status, total_sar: o.total_sar,
        commission_pct: o.commission_pct, commission_sar: o.commission_sar,
        net_sar: o.net_sar, source: o.source, ordered_at: o.ordered_at,
        created_at: o.created_at })),
    });
  }
  return { channels,
    note: 'نموذج قنوات هنقرستيشن/كيتا: القائمة والأسعار والتوفر لكل قناة وطلبات بمصدر وعمولة؛ الربط غير مكتمل ولا مزامنة حية مدعاة، والاستيراد يدوي/مستقبلي معزول المصدر عن طلبات المتجر.' };
}

module.exports = { ensureX20StoreTables, paymentMethodsStatus, branchAvailability,
  registerRecoveryConsent, recoveryCandidates, markRecoveryOutcome,
  channelsModel, importChannelOrder, upsertChannelListing,
  CHANNELS, RECOVERY_SEND_STATUS, RECOVERY_SEND_LABEL };
