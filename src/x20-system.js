'use strict';
/** x20 «النظام» track: owner exceptions, mixed-box component deduction,
 * tomorrow forecast draft, manual-cost profitability, audit trail and dual
 * approval. Standalone module: the coordinator wires server routes/pages.
 *
 * Honesty rules (owner decisions already in the codebase):
 *  - No invented numbers: missing cost/data => null + `missing`, never a
 *    fabricated margin/forecast. Absence of data => no exception.
 *  - Labs produce/dispatch only ورق عنب/ملفوف/محاشي; boxes are packed at the
 *    branch, fatta is branch production, kubba is branch refrigerated stock
 *    (product-source.js). Every component line carries its source tag.
 *  - A mixed box itself is never deducted as a component (no double count):
 *    only its expanded components move stock.
 *  - Forecasts/proposals are drafts requiring approval; nothing here sends,
 *    discounts, pays, closes a day or approves itself.
 */
const { now } = require('./db');
const { audit } = require('./audit');
const productSource = require('./product-source');

const err = (m, c = 'VALIDATION') => { const e = new Error(m); e.code = c; return e; };
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const parse = (s, d = null) => { try { return JSON.parse(s); } catch (e) { return d; } };
const riyadhDate = iso => iso ? new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' }) : null;
const addDays = (date, n) => { const d = new Date(date + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const weekday = date => new Date(date + 'T12:00:00Z').getUTCDay();
const WASTE_FIELDS = ['waste_damaged', 'waste_broken', 'waste_burnt', 'waste_unfit', 'waste_internal', 'waste_adjustment'];
const wasteOf = l => WASTE_FIELDS.reduce((s, f) => s + (Number(l[f]) || 0), 0);
const OPEN_ORDER_STATUSES = ['new', 'confirmed', 'preparing', 'ready', 'out_for_delivery'];

/** Raw entered settings only (no DEFAULT_SETTINGS): an absent key means the
 * owner never entered it, so callers can label it missing instead of
 * silently using a generic default. */
async function rawSettings(db, orgId) {
  const rows = await db.prepare('SELECT key,value FROM settings WHERE org_id=?').all(orgId);
  return Object.fromEntries(rows.map(r => [r.key, r.value]));
}
const enteredNum = (settings, key) => {
  const v = settings ? settings[key] : undefined;
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = Number(v); return Number.isFinite(n) ? n : null;
};

/* ================= mixed boxes (owner-approved 2026-12-22, seed.js) ================= */
const LAB = { source_type: 'lab', source_ar: 'من المعمل', lab_allowed: true };
const BRANCH_PROD = { source_type: 'branch_production', source_ar: 'إنتاج بالفرع', lab_allowed: false };
const BRANCH_FRIDGE = { source_type: 'branch_refrigerated', source_ar: 'مخزون مبرد بالفرع', lab_allowed: false };
const splitComp = (classic, spicy, qty) => ({ product_name: classic.replace(/ كلاسيك$/, ''), qty, split: [classic, spicy], ...LAB });
const comp = (product_name, qty, src) => ({ product_name, qty, ...src });

const BOX_COMPONENTS = {
  'بوكس اللمة المشكل': { price_sar: 50, components: [
    splitComp('ورق عنب كلاسيك', 'ورق عنب سبايسي', 10),
    splitComp('ملفوف كلاسيك', 'ملفوف سبايسي', 10),
    comp('محاشي مشكلة', 5, LAB), comp('كبة', 5, BRANCH_FRIDGE),
    comp('فتة درة العنب صغير', 1, BRANCH_PROD)] },
  'بوكس العائلة المشكل': { price_sar: 80, components: [
    splitComp('ورق عنب كلاسيك', 'ورق عنب سبايسي', 20),
    splitComp('ملفوف كلاسيك', 'ملفوف سبايسي', 10),
    comp('محاشي مشكلة', 10, LAB), comp('كبة', 10, BRANCH_FRIDGE),
    comp('فتة درة العنب صغير', 1, BRANCH_PROD)] },
  'بوكس الجمعات المشكل': { price_sar: 150, components: [
    splitComp('ورق عنب كلاسيك', 'ورق عنب سبايسي', 40),
    splitComp('ملفوف كلاسيك', 'ملفوف سبايسي', 20),
    comp('محاشي مشكلة', 20, LAB), comp('كبة', 20, BRANCH_FRIDGE),
    comp('فتة درة العنب صغير', 1, BRANCH_PROD)] },
  'بوكس المناسبات المشكل': { price_sar: 200, components: [
    splitComp('ورق عنب كلاسيك', 'ورق عنب سبايسي', 50),
    splitComp('ملفوف كلاسيك', 'ملفوف سبايسي', 30),
    comp('محاشي مشكلة', 25, LAB), comp('كبة', 20, BRANCH_FRIDGE),
    comp('فتة درة العنب كبير', 2, BRANCH_PROD)] },
};
const isMixedBox = name => Object.prototype.hasOwnProperty.call(BOX_COMPONENTS, String(name || '').trim());

/** Flavor from the order note: default half classic / half spicy; the note
 * can switch the whole box to classic or spicy. If both phrases appear the
 * later one wins (last instruction in the note). */
function flavorMode(note) {
  const s = String(note || '');
  const classicAt = Math.max(s.lastIndexOf('كلها كلاسيك'), s.lastIndexOf('كله كلاسيك'),
    s.lastIndexOf('كلاسيك فقط'), s.lastIndexOf('بدون سبايسي'), s.lastIndexOf('من غير سبايسي'));
  const spicyAt = Math.max(s.lastIndexOf('كلها سبايسي'), s.lastIndexOf('كله سبايسي'),
    s.lastIndexOf('سبايسي فقط'), s.lastIndexOf('بدون كلاسيك'));
  if (classicAt < 0 && spicyAt < 0) return 'half_half';
  return classicAt > spicyAt ? 'all_classic' : 'all_spicy';
}

/** Pure expansion: order items -> component lines. Mixed boxes are replaced
 * by their components (the box itself never appears, so no double count);
 * direct items pass through once. Lines aggregate by product name.
 * `products` (optional catalog rows) resolves product_id/unit/category; a
 * component absent from the catalog keeps product_id=null + missing=true. */
function expandOrderItems(items, products = [], note = '') {
  const byName = new Map((products || []).map(p => [String(p.name).trim(), p]));
  const byId = new Map((products || []).map(p => [Number(p.id), p]));
  const mode = flavorMode(note);
  const agg = new Map(); const boxes = [];
  const add = (name, qty, src, viaBox) => {
    if (!(qty > 0)) return;
    const p = byName.get(name) || null;
    const key = name;
    const cur = agg.get(key) || { product_id: p ? Number(p.id) : null, product_name: name,
      unit: p ? p.unit : null, category: p ? p.category : null, qty: 0, box_qty: 0, direct_qty: 0,
      source_type: src.source_type, source_ar: src.source_ar, lab_allowed: !!src.lab_allowed,
      from_box: false, via_boxes: [], missing: !p && (products || []).length > 0 };
    cur.qty = r2(cur.qty + qty);
    // box_qty/direct_qty stay separate: deduction uses box_qty only, so a
    // direct item of the same product is never deducted twice.
    if (viaBox) { cur.from_box = true; cur.box_qty = r2(cur.box_qty + qty);
      if (!cur.via_boxes.includes(viaBox)) cur.via_boxes.push(viaBox); }
    else cur.direct_qty = r2(cur.direct_qty + qty);
    agg.set(key, cur);
  };
  for (const it of items || []) {
    const qty = Number(it.qty) || 0; if (!(qty > 0)) continue;
    const name = String(it.product_name || it.name || (byId.get(Number(it.product_id)) || {}).name || '').trim();
    const box = BOX_COMPONENTS[name];
    if (!box) {
      const p = byId.get(Number(it.product_id)) || byName.get(name) || null;
      const src = productSource.productSource(p || { category: it.category || '' });
      add(name || `منتج ${it.product_id}`, qty, src, null);
      continue;
    }
    boxes.push({ box: name, qty, price_sar: box.price_sar, flavor_mode: mode });
    for (const c of box.components) {
      const total = c.qty * qty;
      if (c.split) {
        const [classic, spicy] = c.split;
        if (mode === 'all_classic') add(classic, total, c, name);
        else if (mode === 'all_spicy') add(spicy, total, c, name);
        else { const half = Math.ceil(total / 2); add(classic, half, c, name); add(spicy, total - half, c, name); }
      } else add(c.product_name, total, c, name);
    }
  }
  const lines = [...agg.values()].sort((a, b) => a.product_name.localeCompare(b.product_name, 'ar'));
  return { flavor_mode: mode, boxes, lines,
    box_lines: lines.filter(l => l.from_box), direct_lines: lines.filter(l => !l.from_box) };
}

/* ================= tables ================= */
/** Idempotent. stock_movements is the branch stock ledger for box-component
 * deduction (no branch product-stock table existed; day_lines is the daily
 * quantity sheet, ingredient_stock is ingredients only). dedupe_key makes
 * deduction idempotent per order+product. Engine-aware DDL for SQLite/Neon. */
async function ensureX20SystemTables(db) {
  const pg = db.engine === 'postgres';
  const id = pg ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY';
  const int = pg ? 'BIGINT' : 'INTEGER';
  const real = pg ? 'DOUBLE PRECISION' : 'REAL';
  await db.prepare(`CREATE TABLE IF NOT EXISTS stock_movements(
    id ${id}, org_id ${int} NOT NULL, branch_id ${int} NOT NULL, order_id ${int},
    product_id ${int}, product_name TEXT NOT NULL, qty_delta ${real} NOT NULL,
    kind TEXT NOT NULL, source_type TEXT, dedupe_key TEXT UNIQUE NOT NULL,
    note TEXT, created_at TEXT NOT NULL)`).run();
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_stock_movements_branch ON stock_movements(org_id,branch_id,product_id)').run();
  await db.prepare('CREATE INDEX IF NOT EXISTS idx_stock_movements_order ON stock_movements(order_id)').run();
  return { tables: ['stock_movements'] };
}

/** Deduct mixed-box components of one order from branch stock, once.
 * Direct (non-box) items are NOT deducted here — the existing order/stock
 * flow owns them, and deducting them again would double-count. Re-running
 * inserts nothing (dedupe_key = order+product). */
async function deductBoxComponents(db, orderId) {
  await ensureX20SystemTables(db);
  const order = await db.prepare('SELECT * FROM orders WHERE id=?').get(Number(orderId));
  if (!order) throw err('طلب غير موجود', 'NOT_FOUND');
  const items = await db.prepare('SELECT * FROM order_items WHERE order_id=? ORDER BY id').all(order.id);
  const products = await db.prepare('SELECT * FROM products WHERE org_id=?').all(order.org_id);
  const expanded = expandOrderItems(items, products, order.note || '');
  const movements = []; let inserted = 0, duplicates = 0; const skipped = [];
  for (const l of expanded.box_lines) {
    if (!l.product_id) { skipped.push({ product_name: l.product_name, qty: l.box_qty, reason: 'مكوّن غير موجود في كتالوج المنتجات؛ لم يُخصم ولم يُخترع معرف' }); continue; }
    const dedupe = `x20:box-deduct:order:${order.id}:product:${l.product_id}`;
    const r = await db.prepare(`INSERT INTO stock_movements(org_id,branch_id,order_id,product_id,product_name,qty_delta,kind,source_type,dedupe_key,note,created_at)
      VALUES(?,?,?,?,?,?,'box_component_deduct',?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(order.org_id, order.branch_id, order.id, l.product_id, l.product_name, -l.box_qty,
        l.source_type, dedupe, `خصم مكوّنات ${l.via_boxes.join('، ')} — ${l.source_ar}`, now());
    const wasInserted = Number(r.changes) > 0;
    if (wasInserted) inserted++; else duplicates++;
    movements.push({ product_id: l.product_id, product_name: l.product_name, qty: l.box_qty,
      qty_delta: -l.box_qty, source_type: l.source_type, source_ar: l.source_ar,
      lab_allowed: l.lab_allowed, via_boxes: l.via_boxes, inserted: wasInserted, dedupe_key: dedupe });
  }
  return { order_id: Number(order.id), order_code: order.code, branch_id: Number(order.branch_id),
    flavor_mode: expanded.flavor_mode, boxes: expanded.boxes, movements,
    inserted_count: inserted, duplicate_count: duplicates, skipped_missing: skipped,
    note: expanded.boxes.length
      ? 'خُصمت مكوّنات البوكسات المشكلة فقط؛ البوكس نفسه لا يُخصم (لا عدّ مزدوج)، وإعادة التشغيل لا تكرر الخصم'
      : 'لا بوكسات مشكلة في هذا الطلب؛ لا خصم مكوّنات' };
}

/* ================= 1) owner exceptions ================= */
async function recordedSalesTotal(db, branchId, date) {
  const orders = await db.prepare(`SELECT total_sar,delivered_at,created_at FROM orders
    WHERE branch_id=? AND status='delivered'`).all(branchId);
  let total = 0, count = 0;
  for (const o of orders) if (riyadhDate(o.delivered_at || o.created_at) === date) { total += Number(o.total_sar) || 0; count++; }
  const pos = await db.prepare('SELECT COALESCE(SUM(total_sar),0) total,COUNT(*) c FROM pos_sales WHERE branch_id=? AND sale_date=?')
    .get(branchId, date).catch(() => ({ total: 0, c: 0 }));
  return { total: r2(total + Number(pos.total || 0)), orders_count: count, pos_count: Number(pos.c || 0) };
}

/** Exception centre from real rows only, ranked by impact score. Thresholds
 * come from entered settings where present; the two fallbacks are the
 * system's existing labelled-temporary defaults (waste 5%, cash variance
 * 20 SAR, late order 60 min) and are named as such in each reason. */
async function ownerExceptions(db, orgId, nowIso = now()) {
  const at = new Date(nowIso); const date = riyadhDate(nowIso);
  const settings = await rawSettings(db, orgId);
  const branches = await db.prepare('SELECT * FROM branches WHERE org_id=? ORDER BY id').all(orgId);
  const branchCfg = parse(settings.branch_settings_json || '{}', {}) || {};
  const exceptions = [];
  const push = e => exceptions.push({ score: Math.round(e.score), ...e });

  // Branch not opened today (owner work hours start 09:00 unless entered).
  const openTime = settings.open_time || '09:00';
  const [oh, om] = String(openTime).split(':').map(Number);
  const riyadhNow = new Date(at.toLocaleString('en-US', { timeZone: 'Asia/Riyadh' }));
  const minutesNow = riyadhNow.getHours() * 60 + riyadhNow.getMinutes();
  const openMinutes = (oh || 0) * 60 + (om || 0);
  if (minutesNow >= openMinutes) {
    for (const b of branches) {
      if ((branchCfg[b.id] || branchCfg[String(b.id)] || {}).coming_soon) continue;
      const day = await db.prepare('SELECT * FROM branch_days WHERE branch_id=? AND date=?').get(b.id, date);
      if (!day || day.status === 'not_started') {
        const lateMin = minutesNow - openMinutes;
        push({ kind: 'branch_not_opened', score: 60 + Math.min(30, lateMin / 10),
          branch_id: Number(b.id), branch: b.name_ar, city: b.city, date,
          title: `فرع لم يفتح اليوم: ${b.name_ar}`,
          reason: day ? `حالة يوم ${date} ما زالت «لم يبدأ» بعد وقت الفتح ${openTime}` : `لا سجل يوم ${date} لهذا الفرع بعد وقت الفتح ${openTime}`,
          value: lateMin, unit: 'دقيقة تأخر عن الفتح',
          action: 'تواصل مع الفرع وابدأ يومه بإدخال كميات بداية اليوم',
          evidence: { day_status: day ? day.status : null, open_time: openTime } });
      }
    }
  }

  // Closing differences + quantity closing errors + waste, last 7 days.
  const from7 = addDays(date, -6);
  const cashThreshold = enteredNum(settings, 'cash_variance_alert_sar') ?? 20;
  const wasteLimitDefault = enteredNum(settings, 'waste_limit_pct') ?? 5;
  const closedDays = await db.prepare(`SELECT d.*,b.name_ar branch,b.city FROM branch_days d
    JOIN branches b ON b.id=d.branch_id WHERE d.org_id=? AND d.date>=? AND d.date<=? AND d.status='closed'
    ORDER BY d.date DESC`).all(orgId, from7, date);
  for (const day of closedDays) {
    const fin = await db.prepare('SELECT * FROM day_financials WHERE day_id=?').get(day.id).catch(() => null);
    if (fin) {
      const entered = r2(Number(fin.cash_sales || 0) + Number(fin.card_sales || 0) + Number(fin.other_sales || 0));
      const recorded = await recordedSalesTotal(db, day.branch_id, day.date);
      const variance = r2(entered - recorded.total);
      if (Math.abs(variance) > cashThreshold) push({ kind: 'closing_variance',
        score: 50 + Math.min(40, Math.abs(variance) / 10),
        branch_id: Number(day.branch_id), branch: day.branch, city: day.city, date: day.date,
        title: `فرق إغلاق ${day.branch} ${day.date}: ${variance} ر.س`,
        reason: `المدخل عند الإغلاق ${entered} ر.س والمسجل بالنظام ${recorded.total} ر.س (طلبات مسلّمة ${recorded.orders_count} + كاشير ${recorded.pos_count})؛ الحد ${cashThreshold} ر.س${enteredNum(settings, 'cash_variance_alert_sar') === null ? ' (حد مؤقت قائم)' : ''}`,
        value: variance, unit: 'ر.س', action: 'راجع كاش/شبكة اليوم مع الفرع ووثّق سبب الفرق قبل الاعتماد النهائي',
        evidence: { entered_sar: entered, recorded_sar: recorded.total, threshold_sar: cashThreshold } });
    }
    const lines = await db.prepare(`SELECT l.*,p.name product_name,p.unit,p.waste_limit_pct FROM day_lines l
      JOIN products p ON p.id=l.product_id WHERE l.day_id=?`).all(day.id);
    for (const l of lines) {
      const available = Number(l.carryover || 0) + Number(l.received || 0);
      const waste = wasteOf(l);
      if (l.closing_remaining === null && (available > 0 || waste > 0)) {
        push({ kind: 'closing_incomplete', score: 70, branch_id: Number(day.branch_id),
          branch: day.branch, city: day.city, date: day.date,
          title: `إغلاق ناقص: ${l.product_name} في ${day.branch}`,
          reason: `اليوم مغلق والمتبقي الفعلي غير مدخل رغم متاح ${r2(available)} وهدر ${r2(waste)} ${l.unit}`,
          value: r2(available), unit: l.unit, action: 'أعد فتح الإغلاق بتصحيح معتمد وأدخل المتبقي الفعلي',
          evidence: { product_id: Number(l.product_id), available: r2(available), waste: r2(waste) } });
      } else if (l.closing_remaining !== null) {
        const sold = available - Number(l.closing_remaining) - waste;
        if (sold < 0 || Number(l.closing_remaining) > available) push({ kind: 'closing_quantity_error',
          score: 75 + Math.min(20, Math.abs(sold)), branch_id: Number(day.branch_id),
          branch: day.branch, city: day.city, date: day.date,
          title: `فرق كميات إغلاق: ${l.product_name} في ${day.branch}`,
          reason: `متاح ${r2(available)} ومتبقٍ ${r2(l.closing_remaining)} وهدر ${r2(waste)} فيكون المباع المحسوب ${r2(sold)} ${l.unit}`,
          value: r2(sold), unit: l.unit, action: 'راجع الاستلام والمتبقي والهدر وصحّح بتصحيح معتمد موثق',
          evidence: { product_id: Number(l.product_id), available: r2(available), remaining: r2(l.closing_remaining), waste: r2(waste), sold_computed: r2(sold) } });
      }
      const limit = l.waste_limit_pct !== null && l.waste_limit_pct !== undefined ? Number(l.waste_limit_pct) : wasteLimitDefault;
      if (available > 0 && waste > 0) {
        const pct = waste / available * 100;
        if (pct > limit) push({ kind: 'waste_anomaly', score: 40 + Math.min(40, pct),
          branch_id: Number(day.branch_id), branch: day.branch, city: day.city, date: day.date,
          title: `هدر شاذ: ${l.product_name} في ${day.branch} ${day.date}`,
          reason: `هدر ${r2(waste)} من متاح ${r2(available)} ${l.unit} = ${r2(pct)}% فوق حد ${limit}%${l.waste_limit_pct == null && enteredNum(settings, 'waste_limit_pct') === null ? ' (حد مؤقت قائم)' : ''}`,
          value: r2(pct), unit: '% هدر', action: 'اسأل الفرع عن سبب الهدر (تالف/مكسور/محروق) وراجع كمية بداية اليوم التالي',
          evidence: { product_id: Number(l.product_id), waste: r2(waste), available: r2(available), waste_pct: r2(pct), limit_pct: limit } });
      }
    }
  }

  // Stuck open orders.
  const lateMinutes = enteredNum(settings, 'order_late_minutes') ?? 60;
  const openOrders = await db.prepare(`SELECT o.*,b.name_ar branch,b.city FROM orders o
    JOIN branches b ON b.id=o.branch_id WHERE o.org_id=? AND o.status IN (${OPEN_ORDER_STATUSES.map(() => '?').join(',')})
    ORDER BY o.created_at`).all(orgId, ...OPEN_ORDER_STATUSES);
  for (const o of openOrders) {
    if (o.scheduled_slot && String(o.scheduled_slot) > nowIso.slice(0, 16)) continue; // future slot, not stuck
    const ageMin = Math.floor((at - new Date(o.updated_at || o.created_at)) / 60000);
    if (ageMin > lateMinutes) push({ kind: 'stuck_order', score: 55 + Math.min(35, ageMin / 10),
      branch_id: Number(o.branch_id), branch: o.branch, city: o.city, date: riyadhDate(o.created_at),
      title: `طلب عالق ${o.code} في ${o.branch}`,
      reason: `الحالة «${o.status}» منذ ${ageMin} دقيقة دون تحديث (حد التأخر ${lateMinutes} دقيقة${enteredNum(settings, 'order_late_minutes') === null ? '، حد مؤقت قائم' : ''})`,
      value: ageMin, unit: 'دقيقة', action: 'تابع حالة الطلب مع الفرع/المندوب وحدّث حالته أو أعد إسناده',
      evidence: { order_id: Number(o.id), code: o.code, status: o.status, updated_at: o.updated_at } });
  }

  // Stock shortage today: expanded demand (boxes -> components) vs today's
  // available. Only when today's day/lines exist; absence is not a shortage.
  const products = await db.prepare('SELECT * FROM products WHERE org_id=?').all(orgId);
  const todayOrders = openOrders.concat(await db.prepare(`SELECT o.*,b.name_ar branch,b.city FROM orders o
    JOIN branches b ON b.id=o.branch_id WHERE o.org_id=? AND o.status='delivered'`).all(orgId)
    .then(rows => rows.filter(o => riyadhDate(o.delivered_at || o.created_at) === date)));
  const demandByBranchProduct = new Map();
  for (const o of todayOrders) {
    if (riyadhDate(o.created_at) !== date && !(o.scheduled_slot && String(o.scheduled_slot).slice(0, 10) === date)
      && riyadhDate(o.delivered_at || o.created_at) !== date) continue;
    const items = await db.prepare('SELECT * FROM order_items WHERE order_id=?').all(o.id);
    for (const l of expandOrderItems(items, products, o.note || '').lines) {
      if (!l.product_id) continue;
      const k = `${o.branch_id}:${l.product_id}`;
      demandByBranchProduct.set(k, r2((demandByBranchProduct.get(k) || 0) + l.qty));
    }
  }
  const todayLines = await db.prepare(`SELECT l.*,d.branch_id,b.name_ar branch,b.city,p.name product_name,p.unit,p.min_qty
    FROM day_lines l JOIN branch_days d ON d.id=l.day_id JOIN branches b ON b.id=d.branch_id
    JOIN products p ON p.id=l.product_id WHERE d.org_id=? AND d.date=?`).all(orgId, date);
  for (const l of todayLines) {
    const available = Number(l.carryover || 0) + Number(l.received || 0);
    const demand = demandByBranchProduct.get(`${l.branch_id}:${l.product_id}`) || 0;
    const shortage = r2(demand - available);
    const belowMin = l.min_qty !== null && l.min_qty !== undefined && available - demand < Number(l.min_qty) && demand > 0;
    if (demand > 0 && (shortage > 0 || belowMin)) push({ kind: 'stock_shortage',
      score: 65 + Math.min(30, Math.max(shortage, 0)),
      branch_id: Number(l.branch_id), branch: l.branch, city: l.city, date,
      title: `نقص مخزون محتمل: ${l.product_name} في ${l.branch}`,
      reason: `طلب اليوم المسجل (بعد تفكيك البوكسات لمكوّناتها) ${demand} ومتاح بداية اليوم ${r2(available)} ${l.unit}${belowMin && shortage <= 0 ? ` والمتبقي بعد الطلب دون حد أدنى مدخل ${l.min_qty}` : ''}`,
      value: Math.max(shortage, 0), unit: l.unit,
      action: 'حوّل كمية من فرع/معمل أو عدّل توفر الصنف في المتجر قبل قبول طلبات جديدة',
      evidence: { product_id: Number(l.product_id), demand_today: demand, available: r2(available), shortage: Math.max(shortage, 0), min_qty: l.min_qty ?? null } });
  }

  exceptions.sort((a, b) => b.score - a.score);
  return { generated_at: nowIso, date, count: exceptions.length, exceptions,
    note: exceptions.length ? 'استثناءات من بيانات حقيقية مرتبة بالأثر؛ كل بند بسبب وقيمة وخطوة مقترحة'
      : 'لا استثناءات مرصودة من البيانات الحالية؛ غياب البيانات لا يُحوَّل إلى استثناء' };
}

/* ================= 3) forecast tomorrow (draft, approval required) ================= */
async function soldHistory(db, orgId, targetDate) {
  const from = addDays(targetDate, -28);
  const days = await db.prepare(`SELECT * FROM branch_days WHERE org_id=? AND status='closed'
    AND date>=? AND date<? ORDER BY date`).all(orgId, from, targetDate);
  const out = new Map(); // branch:product -> [{date,sold,remaining}]
  for (const day of days) {
    const lines = await db.prepare('SELECT * FROM day_lines WHERE day_id=?').all(day.id);
    const transferOut = await db.prepare(`SELECT product_id,COALESCE(SUM(qty_sent),0) q FROM transfers
      WHERE from_branch_id=? AND sent_date=? AND status IN ('pending','confirmed') GROUP BY product_id`)
      .all(day.branch_id, day.date).catch(() => []);
    const tOut = Object.fromEntries(transferOut.map(t => [t.product_id, Number(t.q)]));
    for (const l of lines) {
      if (l.closing_remaining === null) continue;
      const available = Number(l.carryover || 0) + Number(l.received || 0);
      const sold = available - Number(l.closing_remaining) - wasteOf(l) - (tOut[l.product_id] || 0);
      const k = `${day.branch_id}:${l.product_id}`;
      if (!out.has(k)) out.set(k, []);
      out.get(k).push({ date: day.date, sold: r2(Math.max(0, sold)), remaining: Number(l.closing_remaining) });
    }
  }
  return out;
}

/** Per-branch draft: same-weekday sold average when available, else recent
 * average; confirmed scheduled orders for the target date raise (never
 * double-count) the suggestion. Lab out = ورق/ملفوف/محاشي only. No history
 * and no scheduled orders => suggested null, labelled no-data. */
async function forecastTomorrow(db, orgId, date) {
  const target = date || addDays(riyadhDate(now()), 1);
  const branches = await db.prepare('SELECT * FROM branches WHERE org_id=? ORDER BY id').all(orgId);
  const products = await db.prepare('SELECT * FROM products WHERE org_id=? AND active=1 ORDER BY sort_order,id').all(orgId);
  const history = await soldHistory(db, orgId, target);

  const scheduled = new Map(); // branch:product -> qty (expanded)
  const schedOrders = await db.prepare(`SELECT * FROM orders WHERE org_id=? AND scheduled_slot LIKE ?
    AND status NOT IN ('cancelled','delivered')`).all(orgId, target + '%').catch(() => []);
  for (const o of schedOrders) {
    const items = await db.prepare('SELECT * FROM order_items WHERE order_id=?').all(o.id);
    for (const l of expandOrderItems(items, products, o.note || '').lines) {
      if (!l.product_id) continue;
      const k = `${o.branch_id}:${l.product_id}`;
      scheduled.set(k, r2((scheduled.get(k) || 0) + l.qty));
    }
  }

  const branchRows = branches.map(b => {
    const lines = []; let dataDays = 0;
    for (const p of products) {
      if (isMixedBox(p.name)) continue; // boxes are packed at branch from components
      const hist = history.get(`${b.id}:${p.id}`) || [];
      dataDays = Math.max(dataDays, new Set(hist.map(h => h.date)).size);
      const sameWeekday = hist.filter(h => weekday(h.date) === weekday(target));
      const recent = hist.filter(h => h.date >= addDays(target, -14));
      const avg = rows => rows.length ? r2(rows.reduce((s, h) => s + h.sold, 0) / rows.length) : null;
      const forecast = sameWeekday.length ? avg(sameWeekday) : avg(recent);
      const basisKind = sameWeekday.length ? 'same_weekday' : (recent.length ? 'recent_average' : 'no_data');
      const sampleDays = sameWeekday.length ? sameWeekday.length : recent.length;
      const schedQty = scheduled.get(`${b.id}:${p.id}`) || 0;
      const remaining = hist.length ? hist[hist.length - 1].remaining : null;
      let suggestedStart = null;
      if (forecast !== null) suggestedStart = Math.max(Math.ceil(forecast), Math.ceil(schedQty));
      else if (schedQty > 0) suggestedStart = Math.ceil(schedQty);
      const src = productSource.productSource(p);
      const suggestedReceived = suggestedStart === null ? null
        : Math.max(0, suggestedStart - Math.floor(remaining || 0));
      if (suggestedStart === null && !hist.length) continue; // no signal at all
      lines.push({ product_id: Number(p.id), product: p.name, unit: p.unit, category: p.category,
        source_type: src.source_type, source_ar: src.source_ar, lab_allowed: src.lab_allowed,
        forecast_sold: forecast, scheduled_qty: schedQty, remaining_last_close: remaining,
        suggested_start_qty: suggestedStart, suggested_received_qty: suggestedReceived,
        basis: { kind: basisKind, sample_days: sampleDays,
          same_weekday_avg: avg(sameWeekday), recent_avg: avg(recent),
          note: basisKind === 'no_data'
            ? (schedQty > 0 ? 'لا تاريخ مبيعات؛ الاقتراح من طلبات مجدولة مؤكدة فقط' : 'لا بيانات كافية؛ لا اقتراح')
            : `متوسط مباع ${sampleDays} يوم ${basisKind === 'same_weekday' ? 'من نفس يوم الأسبوع' : 'حديث'}؛ المقترح الأكبر بين المتوقع والمجدول المؤكد حتى لا يُعدّ المجدول مرتين، ناقص متبقي آخر إغلاق للوارد` } });
    }
    return { branch_id: Number(b.id), branch: b.name_ar, city: b.city, data_days: dataDays,
      lines, lab_out: lines.filter(l => l.lab_allowed),
      branch_production: lines.filter(l => !l.lab_allowed) };
  });
  const anyData = branchRows.some(b => b.data_days > 0 || b.lines.some(l => l.scheduled_qty > 0));
  return { target_date: target, status: 'draft', requires_approval: true, branches: branchRows,
    note: anyData
      ? 'مسودة بداية يوم وخرج معمل (ورق/ملفوف/محاشي فقط للمعمل؛ الفتة والكبة والبوكسات تشغيل فرع) باعتماد الإدارة؛ توقع موسوم بأساسه وعدد أيام بياناته، ليس رقماً فعلياً'
      : 'لا تاريخ إغلاقات ولا طلبات مجدولة لهذا التاريخ؛ لا توقع ولا أرقام مقترحة' };
}

/* ================= 4) profitability (manual costs only) ================= */
function componentCost(productName, productsByName, costsByProductId, depth = 0) {
  // Returns {cost|null, missing:[names]} for one unit of a sold product.
  const p = productsByName.get(productName);
  const direct = p ? costsByProductId[p.id] : null;
  if (direct) return { cost: Number(direct.unit_cost) + Number(direct.packaging_cost || 0), missing: [] };
  const box = BOX_COMPONENTS[productName];
  if (box && depth === 0) {
    let total = 0; const missing = [];
    for (const c of box.components) {
      const names = c.split || [c.product_name];
      // Half/half default: average the two flavor costs when both known.
      const parts = names.map(n => componentCost(n, productsByName, costsByProductId, depth + 1));
      if (parts.some(x => x.cost === null)) { missing.push(...parts.flatMap(x => x.missing)); continue; }
      const unit = parts.reduce((s, x) => s + x.cost, 0) / parts.length;
      total += unit * c.qty;
    }
    return missing.length ? { cost: null, missing: [...new Set(missing)] } : { cost: r2(total), missing: [] };
  }
  return { cost: null, missing: [productName] };
}

async function profitability(db, orgId, from, to) {
  const end = to || riyadhDate(now()); const start = from || addDays(end, -6);
  const days = Math.max(1, Math.round((new Date(end) - new Date(start)) / 864e5) + 1);
  const settings = await rawSettings(db, orgId);
  const products = await db.prepare('SELECT * FROM products WHERE org_id=?').all(orgId);
  const productsByName = new Map(products.map(p => [String(p.name).trim(), p]));
  const costs = Object.fromEntries((await db.prepare('SELECT * FROM product_costs WHERE org_id=?').all(orgId))
    .map(c => [c.product_id, c]));
  const courierCost = enteredNum(settings, 'courier_cost_per_order');
  const fixedDaily = enteredNum(settings, 'branch_daily_fixed_cost');
  const laborDailySetting = enteredNum(settings, 'labor_daily_cost')
    ?? enteredNum(settings, 'branch_labor_daily_cost') ?? enteredNum(settings, 'labor_cost_per_day');
  const laborHourlyDefault = enteredNum(settings, 'labor_default_hourly_cost');

  const branches = await db.prepare('SELECT * FROM branches WHERE org_id=? ORDER BY id').all(orgId);
  const orders = (await db.prepare(`SELECT o.*,b.name_ar branch FROM orders o JOIN branches b ON b.id=o.branch_id
    WHERE o.org_id=? AND o.status='delivered' ORDER BY o.id`).all(orgId))
    .filter(o => { const d = riyadhDate(o.delivered_at || o.created_at); return d >= start && d <= end; });

  const missing = new Set(); const byBranch = {}; const byProduct = {};
  const branchOf = o => byBranch[o.branch_id] ??= { branch_id: Number(o.branch_id), branch: o.branch,
    orders: 0, delivery_orders: 0, revenue: 0, revenue_known: true, item_cost: 0,
    delivery_cost: 0, waste_cost: 0, complete: true, missing: [] };
  for (const o of orders) {
    const b = branchOf(o); b.orders++;
    if (o.total_sar === null || o.total_sar === undefined) { b.revenue_known = false; b.complete = false; missing.add('إجمالي طلب مسلّم غير مسجل'); }
    else b.revenue = r2(b.revenue + Number(o.total_sar));
    const items = await db.prepare('SELECT * FROM order_items WHERE order_id=?').all(o.id);
    for (const it of items) {
      const unit = componentCost(String(it.product_name).trim(), productsByName, costs);
      const p = byProduct[it.product_id] ??= { product_id: Number(it.product_id), product: it.product_name,
        unit: it.unit, qty: 0, revenue: 0, revenue_known: true, item_cost: 0, waste_qty: 0, waste_cost: 0,
        cost_known: true, missing: [] };
      p.qty = r2(p.qty + Number(it.qty));
      if (it.unit_price === null || it.unit_price === undefined) { p.revenue_known = false; }
      else p.revenue = r2(p.revenue + Number(it.unit_price) * Number(it.qty));
      if (unit.cost === null) {
        p.cost_known = false; b.complete = false;
        for (const m of unit.missing) { missing.add(`تكلفة ${m}`); if (!p.missing.includes(m)) p.missing.push(m); if (!b.missing.includes(`تكلفة ${m}`)) b.missing.push(`تكلفة ${m}`); }
      } else { p.item_cost = r2(p.item_cost + unit.cost * Number(it.qty)); b.item_cost = r2(b.item_cost + unit.cost * Number(it.qty)); }
    }
    if (o.fulfillment === 'delivery') {
      b.delivery_orders++;
      if (courierCost === null) { b.complete = false; missing.add('تكلفة المندوب للطلب'); if (!b.missing.includes('تكلفة المندوب للطلب')) b.missing.push('تكلفة المندوب للطلب'); }
      else b.delivery_cost = r2(b.delivery_cost + courierCost);
    }
  }

  // Waste cost from closed days in range.
  const closedDays = await db.prepare(`SELECT d.*,b.name_ar branch FROM branch_days d JOIN branches b ON b.id=d.branch_id
    WHERE d.org_id=? AND d.status='closed' AND d.date>=? AND d.date<=?`).all(orgId, start, end);
  for (const day of closedDays) {
    const lines = await db.prepare(`SELECT l.*,p.name product_name,p.unit FROM day_lines l
      JOIN products p ON p.id=l.product_id WHERE l.day_id=?`).all(day.id);
    for (const l of lines) {
      const waste = wasteOf(l); if (!(waste > 0)) continue;
      const unit = componentCost(String(l.product_name).trim(), productsByName, costs);
      const b = byBranch[day.branch_id] ??= { branch_id: Number(day.branch_id), branch: day.branch,
        orders: 0, delivery_orders: 0, revenue: 0, revenue_known: true, item_cost: 0,
        delivery_cost: 0, waste_cost: 0, complete: true, missing: [] };
      const p = byProduct[l.product_id] ??= { product_id: Number(l.product_id), product: l.product_name,
        unit: l.unit, qty: 0, revenue: 0, revenue_known: true, item_cost: 0, waste_qty: 0, waste_cost: 0,
        cost_known: true, missing: [] };
      p.waste_qty = r2(p.waste_qty + waste);
      if (unit.cost === null) {
        p.cost_known = false; b.complete = false;
        for (const m of unit.missing) { missing.add(`تكلفة ${m}`); if (!b.missing.includes(`تكلفة ${m}`)) b.missing.push(`تكلفة ${m}`); }
      } else { p.waste_cost = r2(p.waste_cost + unit.cost * waste); b.waste_cost = r2(b.waste_cost + unit.cost * waste); }
    }
  }

  // Labor: costed shifts in range, else entered daily setting, else missing.
  const shifts = await db.prepare(`SELECT * FROM labor_shifts WHERE org_id=? AND shift_date>=? AND shift_date<=?`)
    .all(orgId, start, end).catch(() => []);
  const laborByBranch = {};
  for (const s of shifts) {
    const hours = (new Date(`${s.shift_date}T${s.end_time}`) - new Date(`${s.shift_date}T${s.start_time}`)) / 36e5;
    const hourly = s.hourly_cost !== null && s.hourly_cost !== undefined ? Number(s.hourly_cost) : laborHourlyDefault;
    const entry = laborByBranch[s.branch_id] ??= { cost: 0, known: true, shifts: 0 };
    entry.shifts++;
    if (hourly === null || !Number.isFinite(hours) || hours <= 0) entry.known = false;
    else entry.cost = r2(entry.cost + hours * hourly);
  }

  const branchRows = branches.filter(b => byBranch[b.id]).map(br => {
    const b = byBranch[br.id];
    const labor = laborByBranch[br.id];
    let laborCost = null, laborSource = null;
    if (labor && labor.known) { laborCost = labor.cost; laborSource = `ورديات مسجلة (${labor.shifts}) بتكلفة ساعة مدخلة`; }
    else if (labor && !labor.known) { b.complete = false; missing.add('تكلفة ساعة العمالة للورديات المسجلة'); b.missing.push('تكلفة ساعة العمالة'); }
    else if (laborDailySetting !== null) { laborCost = r2(laborDailySetting * days); laborSource = 'تكلفة عمالة يومية مدخلة في الإعدادات'; }
    else { b.complete = false; missing.add('تكلفة العمالة'); if (!b.missing.includes('تكلفة العمالة')) b.missing.push('تكلفة العمالة'); }
    const fixedCost = fixedDaily === null ? null : r2(fixedDaily * days);
    if (fixedDaily === null) { b.complete = false; missing.add('التكلفة الثابتة اليومية للفرع'); if (!b.missing.includes('التكلفة الثابتة اليومية للفرع')) b.missing.push('التكلفة الثابتة اليومية للفرع'); }
    const complete = b.complete && b.revenue_known && laborCost !== null && fixedCost !== null;
    const profit = complete ? r2(b.revenue - b.item_cost - b.delivery_cost - b.waste_cost - laborCost - fixedCost) : null;
    const contribution = complete && b.orders > 0
      ? r2((b.revenue - b.item_cost - b.delivery_cost - b.waste_cost) / b.orders) : null;
    const fixedPerDay = complete ? r2(fixedDaily + laborCost / days) : null;
    return { ...b, revenue: b.revenue_known ? b.revenue : null, labor_cost: laborCost, labor_source: laborSource,
      fixed_cost: fixedCost, complete, missing: [...new Set(b.missing)], profit,
      margin_pct: complete && b.revenue > 0 ? r2(profit / b.revenue * 100) : null,
      contribution_per_order: contribution,
      break_even_orders_per_day: contribution !== null && contribution > 0 && fixedPerDay !== null
        ? Math.ceil(fixedPerDay / contribution) : null,
      break_even_note: !complete ? 'نقطة التعادل عند اكتمال التكاليف المدخلة فقط'
        : contribution === null ? 'لا طلبات مسلّمة في الفترة'
        : contribution <= 0 ? 'مساهمة الطلب غير موجبة بالتكاليف المدخلة؛ لا تعادل بزيادة الطلبات'
        : 'طلبات/يوم لتغطية الثابت والعمالة اليوميين بمساهمة الفترة الفعلية' };
  });

  const productRows = Object.values(byProduct).map(p => {
    const complete = p.cost_known && p.revenue_known;
    const profit = complete ? r2(p.revenue - p.item_cost - p.waste_cost) : null;
    return { ...p, revenue: p.revenue_known ? p.revenue : null, complete,
      missing: p.missing.map(m => `تكلفة ${m}`), profit,
      margin_pct: complete && p.revenue > 0 ? r2(profit / p.revenue * 100) : null };
  }).sort((a, b) => (b.profit ?? -1e18) - (a.profit ?? -1e18));

  const allComplete = branchRows.length > 0 && branchRows.every(b => b.complete);
  return { from: start, to: end, days, complete: allComplete, missing_costs: [...missing],
    branches: branchRows, products: productRows,
    totals: { orders: branchRows.reduce((s, b) => s + b.orders, 0),
      revenue: branchRows.every(b => b.revenue !== null) ? r2(branchRows.reduce((s, b) => s + b.revenue, 0)) : null,
      profit: allComplete ? r2(branchRows.reduce((s, b) => s + b.profit, 0)) : null },
    costs_entered: { courier_cost_per_order: courierCost, branch_daily_fixed_cost: fixedDaily,
      labor_daily_cost: laborDailySetting, labor_default_hourly_cost: laborHourlyDefault,
      product_costs_entered: Object.keys(costs).length },
    note: allComplete
      ? 'ربحية من طلبات مسلّمة وإغلاقات فعلية وتكاليف مدخلة يدوياً فقط؛ تكلفة البوكس من مكوّناته إن لم تُدخل له تكلفة مباشرة'
      : 'ربحية غير مكتملة: الغائب موسوم missing ولا هامش أو ربح مخترع؛ أكمل التكاليف المذكورة' };
}

/* ================= 5) audit trail + dual approval ================= */
async function auditTrail(db, orgId, filters = {}) {
  const where = ['a.org_id=?']; const params = [orgId];
  if (filters.action) { where.push('a.action=?'); params.push(String(filters.action)); }
  if (filters.user_id) { where.push('a.user_id=?'); params.push(Number(filters.user_id)); }
  if (filters.entity) { where.push('a.entity=?'); params.push(String(filters.entity)); }
  if (filters.from) { where.push('a.created_at>=?'); params.push(String(filters.from)); }
  if (filters.to) { where.push('a.created_at<=?'); params.push(String(filters.to)); }
  const limit = Math.max(1, Math.min(200, Number(filters.limit) || 50));
  const offset = Math.max(0, Number(filters.offset) || 0);
  const rows = await db.prepare(`SELECT a.*,u.name user_name,u.role user_role FROM audit_log a
    LEFT JOIN users u ON u.id=a.user_id WHERE ${where.join(' AND ')}
    ORDER BY a.id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  return { rows: rows.map(r => ({ id: Number(r.id), org_id: r.org_id === null ? null : Number(r.org_id),
      user_id: r.user_id === null ? null : Number(r.user_id), user_name: r.user_name || null,
      user_role: r.user_role || null, action: r.action, entity: r.entity,
      details: parse(r.details, r.details), created_at: r.created_at })),
    limit, offset };
}

const DUAL_PREFIX = 'dual_approval:';
/** Sensitive action needing a second approver. Reason is mandatory and is
 * stored in payload_json with the request payload; nothing executes here. */
async function requestDualApproval(db, orgId, { requested_by, kind, title, payload = {}, reason, branch_id = null } = {}) {
  if (!requested_by) throw err('طالب الاعتماد مطلوب');
  if (!String(kind || '').trim()) throw err('نوع الإجراء الحساس مطلوب');
  if (!String(title || '').trim()) throw err('عنوان طلب الاعتماد مطلوب');
  if (!String(reason || '').trim()) throw err('سبب طلب الاعتماد الثنائي إلزامي');
  const id = Number((await db.prepare(`INSERT INTO approvals(org_id,branch_id,kind,title,payload_json,status,requested_by,created_at)
    VALUES(?,?,?,?,?,'pending',?,?)`).run(orgId, branch_id, DUAL_PREFIX + String(kind).trim(),
    String(title).trim(), JSON.stringify({ dual: true, reason: String(reason).trim(), payload }),
    Number(requested_by), now())).lastInsertRowid);
  await audit(db, { orgId, userId: Number(requested_by), action: 'dual_approval.request',
    entity: `approval:${id}`, details: { kind: String(kind).trim(), title: String(title).trim(), reason: String(reason).trim() } });
  return getDualApproval(db, orgId, id);
}
async function getDualApproval(db, orgId, id) {
  const r = await db.prepare('SELECT * FROM approvals WHERE id=? AND org_id=?').get(Number(id), orgId);
  if (!r) return null;
  const payload = parse(r.payload_json, {});
  return { id: Number(r.id), org_id: Number(r.org_id), branch_id: r.branch_id === null ? null : Number(r.branch_id),
    kind: String(r.kind).startsWith(DUAL_PREFIX) ? String(r.kind).slice(DUAL_PREFIX.length) : r.kind,
    dual: String(r.kind).startsWith(DUAL_PREFIX), title: r.title, status: r.status,
    reason: payload.reason || null, payload: payload.payload ?? payload,
    requested_by: r.requested_by === null ? null : Number(r.requested_by),
    decided_by: r.decided_by === null ? null : Number(r.decided_by),
    decision_reason: payload.decision_reason || null,
    created_at: r.created_at, decided_at: r.decided_at };
}
async function listDualApprovals(db, orgId, { status = 'pending', limit = 50 } = {}) {
  const rows = await db.prepare(`SELECT id FROM approvals WHERE org_id=? AND kind LIKE ? AND status=?
    ORDER BY id DESC LIMIT ?`).all(orgId, DUAL_PREFIX + '%', status,
    Math.max(1, Math.min(200, Number(limit) || 50)));
  const out = [];
  for (const r of rows) out.push(await getDualApproval(db, orgId, r.id));
  return { rows: out };
}
/** Decide: approver must differ from requester, reason mandatory, pending
 * only. Records the decision + audit; executing the sensitive action stays
 * with the caller after an approved result. */
async function decideDualApproval(db, orgId, approvalId, { decided_by, approve, reason } = {}) {
  if (!decided_by) throw err('المعتمد الثاني مطلوب');
  if (!String(reason || '').trim()) throw err('سبب قرار الاعتماد الثنائي إلزامي');
  const row = await db.prepare('SELECT * FROM approvals WHERE id=? AND org_id=?').get(Number(approvalId), orgId);
  if (!row) throw err('طلب اعتماد غير موجود', 'NOT_FOUND');
  if (!String(row.kind).startsWith(DUAL_PREFIX)) throw err('هذا الطلب ليس اعتماداً ثنائياً');
  if (row.status !== 'pending') throw err('حُسم طلب الاعتماد هذا سابقاً');
  if (Number(row.requested_by) === Number(decided_by))
    throw err('الاعتماد الثنائي يحتاج معتمداً ثانياً مختلفاً عن الطالب', 'FORBIDDEN');
  const status = approve ? 'approved' : 'rejected';
  const payload = parse(row.payload_json, {});
  payload.decision_reason = String(reason).trim();
  const r = await db.prepare(`UPDATE approvals SET status=?,decided_by=?,decided_at=?,payload_json=?
    WHERE id=? AND org_id=? AND status='pending'`)
    .run(status, Number(decided_by), now(), JSON.stringify(payload), row.id, orgId);
  if (!Number(r.changes)) throw err('حُسم طلب الاعتماد هذا سابقاً');
  await audit(db, { orgId, userId: Number(decided_by), action: `dual_approval.${status}`,
    entity: `approval:${row.id}`, details: { kind: row.kind, requested_by: row.requested_by, reason: String(reason).trim() } });
  return getDualApproval(db, orgId, row.id);
}

module.exports = { BOX_COMPONENTS, isMixedBox, flavorMode, expandOrderItems,
  ensureX20SystemTables, deductBoxComponents, ownerExceptions, forecastTomorrow,
  profitability, auditTrail, requestDualApproval, decideDualApproval,
  getDualApproval, listDualApprovals };
