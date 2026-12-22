'use strict';
/** x20 — Lab operations layer (16–20) for ADRA / Durat Alenab.
 *
 * Scope: the three labs (Unaizah serves Unaizah/Buraidah/Rass, Hail serves
 * Hail branches, Riyadh lab is inside the Riyadh store) produce/dispatch
 * ONLY grape leaves, malfouf and mahashi. Boxes are branch packing, fatta
 * is branch production, kubba is branch refrigerated stock — any of those
 * reaching a lab plan/batch is rejected with a clear Arabic error
 * (product-source.js is the single rule source).
 *
 * This module does NOT duplicate what already exists: lab production entry
 * + dispatch + receipt confirmation live in ops-plus.js (labBoard /
 * saveLabProduction / createLabDispatch), branch factory orders in apps.js,
 * prep-order generation/approval in smart.js, purchasing approval in
 * ops-plus.js/modern.js. x20 adds: daily batch plan, FIFO batches with
 * owner-configured shelf life, yield/waste from production logs, QC gate
 * before dispatch, and a raw-material draft (never paid, never sent).
 *
 * Nothing is invented: shelf-life hours, expiry warning lead, fridge
 * temperature limits, dispatch times and the yield-anomaly threshold are
 * owner settings (see SETTING_KEYS). When a setting is absent the result
 * is labelled («مدة غير مضبوطة» / «تسجيل فقط») instead of a made-up value.
 *
 * Coordinator wiring (not done here): call ensureX20LabTables(db) at boot
 * (every public function also calls it, idempotently) and expose routes:
 *   GET  /api/lab/plan       -> dailyProductionPlan(db, orgId, labKeyOrBranchId, date)
 *   GET  /api/lab/batches    -> listBatches + expiryAlerts
 *   POST /api/lab/batches    -> createBatch / fifoAllocate
 *   GET  /api/lab/yield      -> yieldReport
 *   POST /api/lab/production-log -> recordProductionLog
 *   GET/POST /api/lab/qc     -> listQcChecks / recordQcCheck (+ canDispatch)
 *   GET/POST /api/lab/raw-draft -> getRawDraft / rawMaterialDraft
 * Access control stays with lab-access.js (assertLabAccess) in the routes;
 * these functions take orgId explicitly and never widen scope themselves.
 */
const { now } = require('./db');
const { audit } = require('./audit');
const productSource = require('./product-source');
const labAccess = require('./lab-access');

const err = (m, code = 'VALIDATION') => { const e = new Error(m); e.code = code; return e; };
const r2 = n => Math.round(Number(n || 0) * 100) / 100;
const clean = (v, max = 300) => v == null ? null : (String(v).trim().slice(0, max) || null);
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' });
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function assertDate(date, label = 'التاريخ') {
  if (!DATE_RE.test(String(date || '')) || Number.isNaN(Date.parse(date + 'T12:00:00Z')))
    throw err(`${label} بصيغة YYYY-MM-DD`);
  return String(date);
}
function posQty(v, label) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw err(`كمية ${label} يجب أن تكون أكبر من صفر`);
  return n;
}
function nonNeg(v, label) {
  const n = Number(v ?? 0);
  if (!Number.isFinite(n) || n < 0) throw err(`قيمة غير صالحة: ${label}`);
  return n;
}
const parseJson = (v, fallback) => { try { const x = JSON.parse(v || ''); return x ?? fallback; } catch { return fallback; } };

/** Owner settings read by this module (settings table, per org):
 *  lab_shelf_life_json        {"<product_id>": hours, "ورق عنب": 48}  (or lab_shelf_life_hours_<product_id>)
 *  lab_expiry_warn_hours      warning lead before expiry, hours
 *  lab_fridge_temp_min_c / lab_fridge_temp_max_c   (or lab_fridge_temp_json {"min":..,"max":..})
 *  lab_dispatch_times_json    {"<lab_key>":"07:00","<branch_id>":"08:30"}
 *  lab_yield_anomaly_pct      deviation % from actual average that flags anomaly
 *  lab_yield_min_logs         min production logs before anomaly is judged (default 3, labelled)
 */
const SETTING_KEYS = ['lab_shelf_life_json', 'lab_expiry_warn_hours', 'lab_fridge_temp_min_c',
  'lab_fridge_temp_max_c', 'lab_fridge_temp_json', 'lab_dispatch_times_json',
  'lab_yield_anomaly_pct', 'lab_yield_min_logs', 'branch_settings_json'];

/* ---------------- schema ---------------- */
async function ensureX20LabTables(db) {
  const pg = db.engine === 'postgres';
  const ID = pg ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY';
  const INT = pg ? 'BIGINT' : 'INTEGER';
  const NUM = pg ? 'DOUBLE PRECISION' : 'REAL';
  await db.exec(`
  CREATE TABLE IF NOT EXISTS lab_batches(id ${ID},org_id ${INT} NOT NULL,lab_key TEXT,lab_branch_id ${INT},
    product_id ${INT} NOT NULL,dest_branch_id ${INT},qty ${NUM} NOT NULL,qty_remaining ${NUM} NOT NULL,
    produced_at TEXT NOT NULL,production_date TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'ready'
      CHECK(status IN ('ready','partial','depleted','cancelled')),
    worker_name TEXT,shift_label TEXT,note TEXT,created_by ${INT},created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS lab_batch_allocations(id ${ID},org_id ${INT} NOT NULL,batch_id ${INT} NOT NULL,
    dest_branch_id ${INT},product_id ${INT} NOT NULL,qty ${NUM} NOT NULL,purpose TEXT,ref TEXT,
    created_by ${INT},created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS lab_production_logs(id ${ID},org_id ${INT} NOT NULL,lab_key TEXT,date TEXT NOT NULL,
    product_id ${INT} NOT NULL,ingredient_id ${INT},ingredient_name TEXT,raw_qty ${NUM},raw_unit TEXT,
    produced_qty ${NUM} NOT NULL DEFAULT 0,waste_qty ${NUM} NOT NULL DEFAULT 0,
    worker_name TEXT,shift_label TEXT,batch_id ${INT},note TEXT,created_by ${INT},created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS lab_qc_checks(id ${ID},org_id ${INT} NOT NULL,batch_id ${INT} NOT NULL,lab_key TEXT,
    checklist_json TEXT NOT NULL,passed ${INT} NOT NULL DEFAULT 0,fridge_temp_c ${NUM},
    temp_min_c ${NUM},temp_max_c ${NUM},temp_verdict TEXT,attachment_id ${INT},photo_filename TEXT,
    checked_by ${INT},checked_by_name TEXT,note TEXT,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS lab_raw_drafts(id ${ID},org_id ${INT} NOT NULL,target_date TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','approved','rejected')),
    lines_json TEXT NOT NULL DEFAULT '[]',missing_json TEXT NOT NULL DEFAULT '[]',note TEXT,
    created_by ${INT},created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,target_date));
  CREATE INDEX IF NOT EXISTS idx_lab_batches_fifo ON lab_batches(org_id,product_id,produced_at,id);
  CREATE INDEX IF NOT EXISTS idx_lab_qc_batch ON lab_qc_checks(batch_id,id);
  CREATE INDEX IF NOT EXISTS idx_lab_prod_logs_date ON lab_production_logs(org_id,date,product_id);`);
  return true;
}

/* ---------------- settings / config ---------------- */
async function rawSettings(db, orgId) {
  const rows = await db.prepare('SELECT key,value FROM settings WHERE org_id=?').all(orgId).catch(() => []);
  return Object.fromEntries(rows.map(r => [r.key, r.value]));
}
async function getLabConfig(db, orgId) {
  const s = await rawSettings(db, orgId);
  const shelf = parseJson(s.lab_shelf_life_json, {});
  const tempJson = parseJson(s.lab_fridge_temp_json, {});
  const numOrNull = v => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v))) ? null : Number(v);
  return {
    settings: s,
    shelf_life_hours: (shelf && typeof shelf === 'object' && !Array.isArray(shelf)) ? shelf : {},
    expiry_warn_hours: numOrNull(s.lab_expiry_warn_hours),
    fridge_temp_min_c: numOrNull(s.lab_fridge_temp_min_c ?? tempJson.min),
    fridge_temp_max_c: numOrNull(s.lab_fridge_temp_max_c ?? tempJson.max),
    dispatch_times: (() => { const d = parseJson(s.lab_dispatch_times_json, {});
      return (d && typeof d === 'object' && !Array.isArray(d)) ? d : {}; })(),
    yield_anomaly_pct: numOrNull(s.lab_yield_anomaly_pct),
    yield_min_logs: numOrNull(s.lab_yield_min_logs),
    branch_settings: (() => { const b = parseJson(s.branch_settings_json, {});
      return (b && typeof b === 'object' && !Array.isArray(b)) ? b : {}; })(),
  };
}
/** Shelf-life hours for a product from owner settings, or null (never invented). */
function shelfLifeHours(cfg, product) {
  const byKey = cfg.shelf_life_hours[product.id] ?? cfg.shelf_life_hours[String(product.id)]
    ?? cfg.shelf_life_hours[product.category] ?? cfg.shelf_life_hours[product.name]
    ?? cfg.settings[`lab_shelf_life_hours_${product.id}`];
  const n = Number(byKey);
  return (byKey !== undefined && byKey !== null && byKey !== '' && Number.isFinite(n) && n > 0) ? n : null;
}

/* ---------------- shared lookups ---------------- */
async function productRow(db, orgId, productId) {
  const p = await db.prepare('SELECT * FROM products WHERE id=? AND org_id=?').get(Number(productId), orgId);
  if (!p) throw err('منتج غير معروف في المعمل', 'NOT_FOUND');
  return p;
}
async function branchRow(db, orgId, branchId) {
  const b = await db.prepare('SELECT * FROM branches WHERE id=? AND org_id=?').get(Number(branchId), orgId);
  if (!b) throw err('فرع غير معروف', 'NOT_FOUND');
  return b;
}
/** Validate manual lab items; rejects box/fatta/kubba with a clear error. */
async function validateLabItems(db, orgId, items = []) {
  if (!Array.isArray(items) || !items.length) throw err('أدخل صنف معمل واحداً على الأقل');
  const out = [];
  for (const it of items) {
    const p = await productRow(db, orgId, it.product_id);
    productSource.assertLabProduct(p, 'المعمل'); // بوكس/فتة/كبة تُرفض هنا بخطأ واضح
    out.push({ product: p, qty: posQty(it.qty ?? it.qty_requested ?? it.qty_produced, p.name) });
  }
  return out;
}
/** Resolve labBranchId: lab_key string, a branch id served by a lab, or null (all). */
async function resolveLab(db, orgId, labBranchId, cfg) {
  const branches = await db.prepare('SELECT * FROM branches WHERE org_id=? ORDER BY id').all(orgId);
  const labOf = b => cfg.branch_settings[b.id]?.lab_key || cfg.branch_settings[String(b.id)]?.lab_key || null;
  const comingSoon = b => cfg.branch_settings[b.id]?.coming_soon === true
    || cfg.branch_settings[String(b.id)]?.coming_soon === true;
  let labKey = null;
  if (typeof labBranchId === 'string' && labBranchId.trim()) labKey = labBranchId.trim();
  else if (labBranchId != null && labBranchId !== '') {
    const b = branches.find(x => x.id === Number(labBranchId));
    if (!b) throw err('فرع المعمل غير معروف', 'NOT_FOUND');
    labKey = labOf(b);
    if (!labKey) throw err(`الفرع ${b.name_ar} غير مربوط بمعمل في إعدادات الفروع`);
  }
  const served = branches.filter(b => !comingSoon(b) && (!labKey || labOf(b) === labKey));
  const lab = labKey ? (labAccess.DURAT_LABS.find(l => l.key === labKey)
    || await db.prepare('SELECT lab_key,name_ar FROM labs WHERE org_id=? AND lab_key=?').get(orgId, labKey).catch(() => null)) : null;
  return { lab_key: labKey, lab_name: lab?.name_ar || labKey, branches: served, all_branches: branches, labOf };
}

/* ---------------- 16) daily production plan ---------------- */
/**
 * dailyProductionPlan(db, orgId, labBranchId, date, opts?)
 * labBranchId: lab_key ('unaizah-lab') or a served branch id, or null for all labs.
 * Demand per branch+product, by priority (no double counting; every source
 * quantity is shown): approved prep order > branch factory request
 * (requested/preparing, needed/production date) > draft prep > approved
 * forecast decision. Non-lab lines in any source reject the whole plan.
 */
async function dailyProductionPlan(db, orgId, labBranchId = null, date = today(), opts = {}) {
  await ensureX20LabTables(db);
  assertDate(date, 'تاريخ خطة الإنتاج');
  const cfg = await getLabConfig(db, orgId);
  const lab = await resolveLab(db, orgId, labBranchId, cfg);
  const branchIds = lab.branches.map(b => b.id);
  const demand = new Map(); // `${branch_id}:${product_id}` -> entry
  const sourcesUsed = new Set();
  const add = (branchId, product, qty, source, sourceLabel, priority) => {
    if (!(qty > 0)) return;
    productSource.assertLabProduct(product, 'خطة إنتاج المعمل');
    const key = `${branchId}:${product.id}`;
    const e = demand.get(key) || { branch_id: Number(branchId), product, sources: [] };
    e.sources.push({ source, label: sourceLabel, qty: r2(qty), priority });
    demand.set(key, e); sourcesUsed.add(source);
  };
  if (branchIds.length) {
    const inIds = branchIds.map(() => '?').join(',');
    const prep = await db.prepare('SELECT * FROM prep_orders WHERE org_id=? AND target_date=?').get(orgId, date).catch(() => null);
    if (prep) {
      const lines = await db.prepare(`SELECT l.branch_id,l.approved_qty,l.suggested_qty,p.id,p.name,p.unit,p.category
        FROM prep_order_lines l JOIN products p ON p.id=l.product_id
        WHERE l.prep_order_id=? AND l.branch_id IN (${inIds})`).all(prep.id, ...branchIds);
      const approved = prep.status === 'approved';
      for (const l of lines) add(l.branch_id, l, Number(l.approved_qty ?? l.suggested_qty ?? 0),
        approved ? 'prep_approved' : 'prep_draft',
        approved ? 'أمر تجهيز معتمد' : 'أمر تجهيز مسودة (غير معتمد بعد)', approved ? 1 : 3);
    }
    const factory = await db.prepare(`SELECT f.branch_id,i.qty_requested,p.id,p.name,p.unit,p.category
      FROM factory_order_items i JOIN factory_orders f ON f.id=i.factory_order_id
      JOIN products p ON p.id=i.product_id
      WHERE f.org_id=? AND f.branch_id IN (${inIds}) AND f.status IN ('requested','preparing')
        AND (f.needed_date=? OR f.production_date=?)`).all(orgId, ...branchIds, date, date).catch(() => []);
    for (const l of factory) add(l.branch_id, l, Number(l.qty_requested || 0),
      'factory_request', 'طلب فرع للمعمل', 2);
    const forecast = await db.prepare(`SELECT fd.branch_id,fd.approved_qty,p.id,p.name,p.unit,p.category
      FROM forecast_decisions fd JOIN products p ON p.id=fd.product_id
      WHERE fd.org_id=? AND fd.target_date=? AND fd.branch_id IN (${inIds})`)
      .all(orgId, date, ...branchIds).catch(() => []);
    for (const l of forecast) add(l.branch_id, l, Number(l.approved_qty || 0),
      'forecast', 'توقع معتمد', 4);
  }
  for (const it of opts.extra_items || []) { // manual additions, same lab-only gate
    const [v] = await validateLabItems(db, orgId, [it]);
    if (!it.branch_id) throw err('صنف الخطة اليدوي يحتاج فرع وجهة');
    add(Number(it.branch_id), v.product, v.qty, 'manual', 'إدخال يدوي', 0);
  }
  const dispatchTime = branch => {
    const t = cfg.dispatch_times[branch.id] ?? cfg.dispatch_times[String(branch.id)]
      ?? (lab.lab_key ? cfg.dispatch_times[lab.lab_key] : null)
      ?? cfg.dispatch_times[lab.labOf(branch)] ?? null;
    return (typeof t === 'string' && /^\d{2}:\d{2}$/.test(t)) ? t : null;
  };
  const branches = lab.branches.map(b => {
    const lines = [...demand.values()].filter(e => e.branch_id === b.id).map(e => {
      const chosen = [...e.sources].sort((a, z) => a.priority - z.priority)[0];
      return { product_id: e.product.id, product: e.product.name, unit: e.product.unit,
        category: e.product.category, planned_qty: chosen.qty, basis: chosen.label,
        sources: e.sources.map(({ source, label, qty }) => ({ source, label, qty })) };
    }).sort((a, z) => a.product_id - z.product_id);
    const t = dispatchTime(b);
    return { branch_id: b.id, branch: b.name_ar, city: b.city, lab_key: lab.labOf(b),
      suggested_dispatch_time: t,
      dispatch_time_label: t ? `وقت خروج مقترح ${t} (من إعداد المالك)` : 'وقت الخروج غير مضبوط في الإعدادات',
      lines, total_qty: r2(lines.reduce((s, l) => s + l.planned_qty, 0)) };
  }).filter(b => b.lines.length || opts.include_empty_branches)
    .sort((a, z) => String(a.suggested_dispatch_time || '99:99').localeCompare(String(z.suggested_dispatch_time || '99:99'))
      || a.branch_id - z.branch_id);
  const totals = {};
  for (const b of branches) for (const l of b.lines) {
    const t = totals[l.product_id] ??= { product_id: l.product_id, product: l.product, unit: l.unit, planned_qty: 0 };
    t.planned_qty = r2(t.planned_qty + l.planned_qty);
  }
  return { date, lab_key: lab.lab_key, lab_name: lab.lab_name, branches,
    totals_by_product: Object.values(totals), sources_used: [...sourcesUsed],
    note: branches.length
      ? 'خطة دفعات لورق العنب والملفوف والمحاشي فقط؛ البوكسات تغليف فرع والفتة إنتاج فرع والكبة مخزون مبرد فرع. الكمية المخططة من أعلى مصدر أولوية دون جمع مكرر.'
      : 'لا طلبات فروع ولا أمر تجهيز ولا توقع معتمد لهذا التاريخ؛ الخطة فارغة ولا تُخترع كميات.' };
}

/* ---------------- 17) batches, FIFO, expiry ---------------- */
async function createBatch(db, orgId, p = {}) {
  await ensureX20LabTables(db);
  const product = await productRow(db, orgId, p.product_id);
  productSource.assertLabProduct(product, 'دفعات المعمل');
  const destId = p.dest_branch_id ?? p.branch_id ?? null;
  const dest = destId ? await branchRow(db, orgId, destId) : null;
  const qty = posQty(p.qty, product.name);
  const producedAt = p.produced_at ? new Date(p.produced_at) : new Date();
  if (Number.isNaN(producedAt.getTime())) throw err('تاريخ/ساعة إنتاج الدفعة غير صالحة');
  const cfg = await getLabConfig(db, orgId);
  const labKey = clean(p.lab_key, 60) || (dest ? cfg.branch_settings[dest.id]?.lab_key || null : null);
  const id = Number((await db.prepare(`INSERT INTO lab_batches(org_id,lab_key,lab_branch_id,product_id,
      dest_branch_id,qty,qty_remaining,produced_at,production_date,status,worker_name,shift_label,note,created_by,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,'ready',?,?,?,?,?,?)`).run(orgId, labKey, p.lab_branch_id ?? null, product.id,
    dest?.id ?? null, qty, qty, producedAt.toISOString(),
    producedAt.toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' }),
    clean(p.worker_name, 120), clean(p.shift_label, 60), clean(p.note), p.created_by ?? null, now(), now())).lastInsertRowid);
  if (p.raw_qty != null || p.ingredient_id || p.ingredient_name)
    await recordProductionLog(db, orgId, { ...p, batch_id: id, produced_qty: p.produced_qty ?? qty,
      date: producedAt.toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' }) });
  await audit(db, { orgId, userId: p.created_by ?? null, action: 'lab.batch.create',
    entity: `lab_batch:${id}`, details: { product_id: product.id, qty, dest_branch_id: dest?.id ?? null, lab_key: labKey } });
  return batchView(db, orgId, id);
}
async function batchRow(db, orgId, batchId) {
  const b = await db.prepare(`SELECT b.*,p.name product,p.unit,p.category,br.name_ar dest_branch
    FROM lab_batches b JOIN products p ON p.id=b.product_id
    LEFT JOIN branches br ON br.id=b.dest_branch_id WHERE b.id=? AND b.org_id=?`).get(Number(batchId), orgId);
  if (!b) throw err('دفعة غير موجودة', 'NOT_FOUND');
  return b;
}
function expiryOf(cfg, batch, at = new Date()) {
  const hours = shelfLifeHours(cfg, { id: batch.product_id, category: batch.category, name: batch.product });
  if (hours === null) return { shelf_life_hours: null, expires_at: null, hours_left: null,
    status: 'unknown', label: 'مدة غير مضبوطة' };
  const expires = new Date(new Date(batch.produced_at).getTime() + hours * 3600e3);
  const left = r2((expires - at) / 3600e3);
  const warn = cfg.expiry_warn_hours;
  const status = left <= 0 ? 'expired' : (warn !== null && left <= warn ? 'expiring' : 'ok');
  return { shelf_life_hours: hours, expires_at: expires.toISOString(), hours_left: left, status,
    label: status === 'expired' ? 'منتهية الصلاحية' : status === 'expiring' ? 'قريبة من الانتهاء' : 'ضمن الصلاحية' };
}
async function batchView(db, orgId, batchId, cfg = null, at = new Date()) {
  const b = await batchRow(db, orgId, batchId);
  const qc = await latestQc(db, b.id);
  return { ...b, expiry: expiryOf(cfg || await getLabConfig(db, orgId), b, at),
    qc_passed: qc ? !!Number(qc.passed) : false, latest_qc: qc };
}
async function listBatches(db, orgId, { lab_key = null, dest_branch_id = null, product_id = null,
  include_depleted = false, at = null } = {}) {
  await ensureX20LabTables(db);
  const cfg = await getLabConfig(db, orgId);
  const where = ['b.org_id=?'], args = [orgId];
  if (lab_key) { where.push('b.lab_key=?'); args.push(lab_key); }
  if (dest_branch_id) { where.push('b.dest_branch_id=?'); args.push(Number(dest_branch_id)); }
  if (product_id) { where.push('b.product_id=?'); args.push(Number(product_id)); }
  if (!include_depleted) where.push("b.status IN ('ready','partial') AND b.qty_remaining>0");
  const rows = await db.prepare(`SELECT b.*,p.name product,p.unit,p.category,br.name_ar dest_branch
    FROM lab_batches b JOIN products p ON p.id=b.product_id
    LEFT JOIN branches br ON br.id=b.dest_branch_id WHERE ${where.join(' AND ')}
    ORDER BY b.produced_at ASC,b.id ASC`).all(...args);
  const when = at ? new Date(at) : new Date();
  const batches = [];
  for (const b of rows) batches.push({ ...b, expiry: expiryOf(cfg, b, when),
    qc_passed: !!(await latestQc(db, b.id))?.passed });
  return { batches, fifo_order: 'الأقدم إنتاجاً أولاً',
    note: 'الدفعة بلا مدة صلاحية مضبوطة من المالك موسومة «مدة غير مضبوطة» ولا يُخترع لها انتهاء.' };
}
/** Expiry alerts: only batches with an owner-configured shelf life can alert. */
async function expiryAlerts(db, orgId, opts = {}) {
  if (typeof opts === 'string') opts = { lab_key: opts };
  const at = opts.at || opts.now ? new Date(opts.at || opts.now) : new Date();
  const { batches } = await listBatches(db, orgId, { lab_key: opts.lab_key || null, at });
  const cfg = await getLabConfig(db, orgId);
  const warn = opts.warn_hours != null ? Number(opts.warn_hours) : cfg.expiry_warn_hours;
  const alerts = [], unknown = [];
  for (const b of batches) {
    if (b.expiry.status === 'unknown') { unknown.push({ batch_id: b.id, product: b.product,
      dest_branch: b.dest_branch, qty_remaining: b.qty_remaining, produced_at: b.produced_at,
      label: 'مدة غير مضبوطة' }); continue; }
    const expiring = b.expiry.status === 'expired'
      || (warn !== null && warn !== undefined && Number.isFinite(warn) && b.expiry.hours_left <= warn);
    if (expiring) alerts.push({ batch_id: b.id, product: b.product, dest_branch: b.dest_branch,
      qty_remaining: b.qty_remaining, produced_at: b.produced_at, expires_at: b.expiry.expires_at,
      hours_left: b.expiry.hours_left, status: b.expiry.hours_left <= 0 ? 'expired' : 'expiring',
      label: b.expiry.hours_left <= 0 ? 'منتهية الصلاحية' : 'قريبة من الانتهاء' });
  }
  return { at: at.toISOString(), warn_hours: warn ?? null, warn_configured: warn != null,
    alerts, unknown_shelf_life: unknown,
    note: warn == null
      ? 'مدة التحذير قبل الانتهاء غير مضبوطة (lab_expiry_warn_hours)؛ التنبيه للمنتهية فقط، وبلا مدة صلاحية لا تنبيه مخترع.'
      : 'التنبيه قبل الانتهاء بمدة المالك المضبوطة؛ وبلا مدة صلاحية للصنف لا تنبيه مخترع.' };
}
/**
 * FIFO allocation (dispatch picking): oldest produced batch first.
 * A batch may only be picked after a passed QC check (19) and never when
 * expired under a configured shelf life. Insufficient eligible quantity
 * rejects the whole allocation — no partial mutation.
 */
async function fifoAllocate(db, orgId, p = {}) {
  await ensureX20LabTables(db);
  const product = await productRow(db, orgId, p.product_id);
  productSource.assertLabProduct(product, 'خروج المعمل');
  const qty = posQty(p.qty, product.name);
  const destId = p.dest_branch_id ?? p.branch_id ?? null;
  if (destId) await branchRow(db, orgId, destId);
  const cfg = await getLabConfig(db, orgId);
  const at = p.at ? new Date(p.at) : new Date();
  const where = ['b.org_id=?', 'b.product_id=?', "b.status IN ('ready','partial')", 'b.qty_remaining>0'];
  const args = [orgId, product.id];
  if (p.lab_key) { where.push('b.lab_key=?'); args.push(p.lab_key); }
  if (destId && !p.any_dest) { where.push('(b.dest_branch_id=? OR b.dest_branch_id IS NULL)'); args.push(Number(destId)); }
  const rows = await db.prepare(`SELECT b.*,p.name product,p.unit,p.category FROM lab_batches b
    JOIN products p ON p.id=b.product_id WHERE ${where.join(' AND ')}
    ORDER BY b.produced_at ASC,b.id ASC`).all(...args);
  const plan = [], skippedExpired = [];
  let need = qty;
  for (const b of rows) {
    if (need <= 0) break;
    const expiry = expiryOf(cfg, b, at);
    if (expiry.status === 'expired') { skippedExpired.push(b.id); continue; }
    const qc = await latestQc(db, b.id);
    if (!qc || !Number(qc.passed)) {
      if (p.skip_unchecked) continue;
      throw err(`لا خروج للدفعة ${b.id} (${b.product}، إنتاج ${b.produced_at}) بلا فحص جودة ناجح؛ ` +
        'أكمل الفحص أولاً حفاظاً على FIFO والأقدم أولاً', 'QC_REQUIRED');
    }
    const take = Math.min(need, Number(b.qty_remaining));
    plan.push({ batch: b, qty: r2(take), expiry });
    need = r2(need - take);
  }
  if (need > 0) throw err(`كمية ${product.name} المتاحة للخروج (فحص ناجح وضمن الصلاحية) أقل من المطلوب؛ النقص ${need}` +
    (skippedExpired.length ? `؛ دفعات منتهية مستبعدة: ${skippedExpired.join('، ')}` : ''));
  const allocations = [];
  for (const { batch, qty: take, expiry } of plan) {
    const remaining = r2(Number(batch.qty_remaining) - take);
    await db.prepare('UPDATE lab_batches SET qty_remaining=?,status=?,updated_at=? WHERE id=?')
      .run(remaining, remaining <= 0 ? 'depleted' : 'partial', now(), batch.id);
    const allocId = Number((await db.prepare(`INSERT INTO lab_batch_allocations(org_id,batch_id,dest_branch_id,
        product_id,qty,purpose,ref,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(orgId, batch.id, destId ? Number(destId) : batch.dest_branch_id, product.id, take,
        clean(p.purpose, 60) || 'dispatch', clean(p.ref, 120), p.created_by ?? null, now())).lastInsertRowid);
    allocations.push({ allocation_id: allocId, batch_id: batch.id, product: product.name,
      qty: take, produced_at: batch.produced_at, qty_remaining_after: remaining,
      shelf_life_configured: expiry.shelf_life_hours !== null, expires_at: expiry.expires_at });
  }
  await audit(db, { orgId, userId: p.created_by ?? null, action: 'lab.fifo.allocate',
    entity: `product:${product.id}`, details: { qty, dest_branch_id: destId, batches: allocations.map(a => a.batch_id) } });
  return { product_id: product.id, product: product.name, qty, dest_branch_id: destId ? Number(destId) : null,
    allocations, skipped_expired_batch_ids: skippedExpired,
    note: 'FIFO: الأقدم إنتاجاً أولاً، ولا خروج بلا فحص جودة ناجح ولا لدفعة منتهية بمدة مضبوطة.' };
}

/* ---------------- 18) production logs + yield ---------------- */
async function recordProductionLog(db, orgId, p = {}) {
  await ensureX20LabTables(db);
  const product = await productRow(db, orgId, p.product_id);
  productSource.assertLabProduct(product, 'سجل إنتاج المعمل');
  const date = assertDate(p.date || today(), 'تاريخ سجل الإنتاج');
  let ingredient = null;
  if (p.ingredient_id) {
    ingredient = await db.prepare('SELECT * FROM ingredients WHERE id=? AND org_id=?').get(Number(p.ingredient_id), orgId);
    if (!ingredient) throw err('خامة غير معروفة', 'NOT_FOUND');
  }
  const rawQty = p.raw_qty == null ? null : posQty(p.raw_qty, 'الخامة المدخلة');
  const produced = nonNeg(p.produced_qty ?? p.qty_produced, 'الكمية المنتجة');
  const waste = nonNeg(p.waste_qty, 'هدر الإنتاج');
  if (produced === 0 && waste === 0) throw err('سجل الإنتاج يحتاج كمية منتجة أو هدراً');
  const id = Number((await db.prepare(`INSERT INTO lab_production_logs(org_id,lab_key,date,product_id,
      ingredient_id,ingredient_name,raw_qty,raw_unit,produced_qty,waste_qty,worker_name,shift_label,batch_id,note,created_by,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(orgId, clean(p.lab_key, 60), date, product.id,
    ingredient?.id ?? null, ingredient?.name || clean(p.ingredient_name, 120), rawQty,
    ingredient?.unit || clean(p.raw_unit, 30) || (rawQty != null ? 'كجم' : null),
    produced, waste, clean(p.worker_name, 120), clean(p.shift_label, 60),
    p.batch_id ?? null, clean(p.note), p.created_by ?? null, now())).lastInsertRowid);
  return db.prepare('SELECT * FROM lab_production_logs WHERE id=?').get(id);
}
/**
 * Yield: produced pieces per raw unit entered, and production waste,
 * grouped by product+raw material, worker and shift. Anomaly is judged
 * only against the actual weighted average and only with enough logs;
 * the deviation threshold is the owner's setting (absent = no verdict).
 */
async function yieldReport(db, orgId, opts = {}) {
  await ensureX20LabTables(db);
  if (typeof opts === 'string') opts = { date: opts };
  const to = assertDate(opts.to || opts.date || today(), 'نهاية فترة العائد');
  const from = assertDate(opts.from || opts.date || to, 'بداية فترة العائد');
  const cfg = await getLabConfig(db, orgId);
  const where = ['l.org_id=?', 'l.date>=?', 'l.date<=?'], args = [orgId, from, to];
  if (opts.lab_key) { where.push('l.lab_key=?'); args.push(opts.lab_key); }
  const logs = await db.prepare(`SELECT l.*,p.name product,p.unit product_unit FROM lab_production_logs l
    JOIN products p ON p.id=l.product_id WHERE ${where.join(' AND ')} ORDER BY l.date,l.id`).all(...args);
  const minLogs = Math.max(2, Number(opts.min_logs ?? cfg.yield_min_logs ?? 3) || 3);
  const threshold = opts.anomaly_pct != null ? Number(opts.anomaly_pct) : cfg.yield_anomaly_pct;
  const agg = (rows) => {
    const raw = rows.reduce((s, r) => s + Number(r.raw_qty || 0), 0);
    const produced = rows.reduce((s, r) => s + Number(r.produced_qty || 0), 0);
    const waste = rows.reduce((s, r) => s + Number(r.waste_qty || 0), 0);
    return { logs: rows.length, raw_qty: r2(raw), produced_qty: r2(produced), waste_qty: r2(waste),
      yield_per_raw_unit: raw > 0 ? r2(produced / raw) : null,
      waste_pct: (produced + waste) > 0 ? r2(waste / (produced + waste) * 100) : null };
  };
  const groupBy = (keyFn, labelFn) => {
    const map = new Map();
    for (const r of logs) { const k = keyFn(r); if (k === null) continue;
      if (!map.has(k)) map.set(k, { ...labelFn(r), rows: [] }); map.get(k).rows.push(r); }
    return [...map.values()].map(({ rows, ...label }) => ({ ...label, ...agg(rows) }));
  };
  const byProduct = groupBy(r => `${r.product_id}:${r.ingredient_id ?? r.ingredient_name ?? ''}`,
    r => ({ product_id: r.product_id, product: r.product, unit: r.product_unit,
      ingredient_id: r.ingredient_id, ingredient: r.ingredient_name, raw_unit: r.raw_unit }));
  const byWorker = groupBy(r => r.worker_name ? `${r.product_id}:${r.worker_name}` : null,
    r => ({ product_id: r.product_id, product: r.product, worker_name: r.worker_name, raw_unit: r.raw_unit }));
  const byShift = groupBy(r => r.shift_label ? `${r.product_id}:${r.shift_label}` : null,
    r => ({ product_id: r.product_id, product: r.product, shift_label: r.shift_label, raw_unit: r.raw_unit }));
  const anomalies = [];
  for (const w of byWorker) {
    const peers = logs.filter(r => r.product_id === w.product_id && r.raw_qty > 0);
    const base = agg(peers);
    const enough = peers.length >= minLogs && base.yield_per_raw_unit > 0 && w.yield_per_raw_unit !== null;
    const deviation = enough ? r2((w.yield_per_raw_unit - base.yield_per_raw_unit) / base.yield_per_raw_unit * 100) : null;
    anomalies.push({ product_id: w.product_id, product: w.product, worker_name: w.worker_name,
      yield_per_raw_unit: w.yield_per_raw_unit, actual_average_yield: enough ? base.yield_per_raw_unit : null,
      deviation_pct: deviation, logs_compared: peers.length, min_logs: minLogs,
      sufficient_data: enough,
      anomaly: !enough ? null : (threshold === null || threshold === undefined ? null : Math.abs(deviation) >= threshold),
      label: !enough ? `بيانات غير كافية للحكم على الشذوذ (يلزم ${minLogs} سجلات إنتاج بخامة مدخلة على الأقل)`
        : (threshold === null || threshold === undefined)
          ? 'حد الشذوذ غير مضبوط من المالك (lab_yield_anomaly_pct)؛ الانحراف معروض بلا حكم'
          : (Math.abs(deviation) >= threshold ? 'شذوذ عائد مقارنة بالمتوسط الفعلي' : 'ضمن المتوسط الفعلي') });
  }
  return { from, to, lab_key: opts.lab_key || null, logs: logs.length, min_logs: minLogs,
    anomaly_threshold_pct: threshold ?? null, by_product: byProduct, by_worker: byWorker,
    by_shift: byShift, anomalies,
    note: logs.length
      ? 'العائد = حبات منتجة لكل وحدة خامة مدخلة من سجلات إنتاج فعلية؛ الشذوذ مقارنة بالمتوسط الفعلي فقط وببيانات كافية.'
      : 'لا سجلات إنتاج (lab_production_logs) في الفترة؛ لا عائد ولا هدر مخترع — سجّل الخامة المدخلة والمنتج والهدر لكل عامل/وردية.' };
}

/* ---------------- 19) QC gate ---------------- */
async function latestQc(db, batchId) {
  const row = await db.prepare('SELECT * FROM lab_qc_checks WHERE batch_id=? ORDER BY id DESC LIMIT 1')
    .get(Number(batchId)).catch(() => null);
  return row ? { ...row, passed: !!Number(row.passed), checklist: parseJson(row.checklist_json, []) } : null;
}
function normalizeChecklist(input) {
  if (Array.isArray(input)) return input.map((c, i) => typeof c === 'object'
    ? { key: clean(c.key, 60) || `item_${i + 1}`, label: clean(c.label, 160) || clean(c.key, 60) || `بند ${i + 1}`,
        ok: c.ok === true || c.passed === true || c.ok === 1 }
    : { key: `item_${i + 1}`, label: String(c), ok: false });
  if (input && typeof input === 'object')
    return Object.entries(input).map(([k, v]) => ({ key: k, label: k, ok: v === true || v === 1 || v === 'ok' }));
  return [];
}
/**
 * Record a QC check: checklist + fridge temperature + batch photo reference
 * (attachment_id from attachments, or photo_filename). Temperature limits
 * are the owner's setting; without them the reading is recorded only and
 * no pass/fail verdict is invented for temperature.
 */
async function recordQcCheck(db, orgId, p = {}) {
  await ensureX20LabTables(db);
  const batch = await batchRow(db, orgId, p.batch_id);
  const checklist = normalizeChecklist(p.checklist);
  if (!checklist.length) throw err('قائمة فحص الجودة مطلوبة (بنود بنتيجة ناجح/غير ناجح)');
  const cfg = await getLabConfig(db, orgId);
  const temp = p.fridge_temp_c == null || p.fridge_temp_c === '' ? null : Number(p.fridge_temp_c);
  if (temp !== null && !Number.isFinite(temp)) throw err('حرارة الثلاجة غير صالحة');
  const limitsSet = cfg.fridge_temp_min_c !== null || cfg.fridge_temp_max_c !== null;
  if (limitsSet && temp === null) throw err('حرارة الثلاجة مطلوبة لأن حدودها مضبوطة من المالك');
  let tempVerdict, tempOk = true;
  if (temp === null) { tempVerdict = 'not_recorded'; }
  else if (!limitsSet) { tempVerdict = 'recorded_only_limits_not_configured'; }
  else {
    tempOk = (cfg.fridge_temp_min_c === null || temp >= cfg.fridge_temp_min_c)
      && (cfg.fridge_temp_max_c === null || temp <= cfg.fridge_temp_max_c);
    tempVerdict = tempOk ? 'within_limits' : 'out_of_limits';
  }
  let attachmentId = p.attachment_id ?? null;
  if (attachmentId !== null) {
    const att = await db.prepare('SELECT id,filename FROM attachments WHERE id=?').get(Number(attachmentId)).catch(() => null);
    if (!att) throw err('مرجع صورة الدفعة (attachment) غير موجود', 'NOT_FOUND');
    if (!p.photo_filename) p = { ...p, photo_filename: att.filename };
  }
  const checklistOk = checklist.every(c => c.ok);
  const passed = checklistOk && tempOk;
  const id = Number((await db.prepare(`INSERT INTO lab_qc_checks(org_id,batch_id,lab_key,checklist_json,passed,
      fridge_temp_c,temp_min_c,temp_max_c,temp_verdict,attachment_id,photo_filename,checked_by,checked_by_name,note,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(orgId, batch.id, batch.lab_key, JSON.stringify(checklist),
    passed ? 1 : 0, temp, cfg.fridge_temp_min_c, cfg.fridge_temp_max_c, tempVerdict,
    attachmentId, clean(p.photo_filename, 200), p.checked_by ?? p.created_by ?? null,
    clean(p.checked_by_name, 120), clean(p.note), now())).lastInsertRowid);
  await audit(db, { orgId, userId: p.checked_by ?? p.created_by ?? null, action: 'lab.qc.record',
    entity: `lab_batch:${batch.id}`, details: { qc_id: id, passed, temp_verdict: tempVerdict } });
  const warnings = [];
  if (temp === null) warnings.push('حرارة الثلاجة غير مسجلة');
  if (!attachmentId && !p.photo_filename) warnings.push('صورة الدفعة غير مرفقة (مرجع attachment أو اسم ملف)');
  if (!limitsSet && temp !== null) warnings.push('حدود حرارة الثلاجة غير مضبوطة من المالك؛ الحرارة مسجلة فقط بلا حكم');
  return { ...(await latestQc(db, batch.id)), batch_id: batch.id, product: batch.product,
    checklist_ok: checklistOk, warnings,
    can_dispatch: (await canDispatch(db, orgId, batch.id)).can_dispatch };
}
async function listQcChecks(db, orgId, { batch_id = null, lab_key = null, limit = 50 } = {}) {
  await ensureX20LabTables(db);
  const where = ['q.org_id=?'], args = [orgId];
  if (batch_id) { where.push('q.batch_id=?'); args.push(Number(batch_id)); }
  if (lab_key) { where.push('q.lab_key=?'); args.push(lab_key); }
  const rows = await db.prepare(`SELECT q.*,p.name product,b.dest_branch_id FROM lab_qc_checks q
    JOIN lab_batches b ON b.id=q.batch_id JOIN products p ON p.id=b.product_id
    WHERE ${where.join(' AND ')} ORDER BY q.id DESC LIMIT ?`).all(...args, Math.min(200, Number(limit) || 50));
  const cfg = await getLabConfig(db, orgId);
  return { checks: rows.map(r => ({ ...r, passed: !!Number(r.passed), checklist: parseJson(r.checklist_json, []) })),
    fridge_limits: { min_c: cfg.fridge_temp_min_c, max_c: cfg.fridge_temp_max_c,
      configured: cfg.fridge_temp_min_c !== null || cfg.fridge_temp_max_c !== null },
    note: 'لا خروج لأي دفعة بلا فحص جودة ناجح أخير؛ حدود الحرارة من إعداد المالك وإن غابت فالتسجيل فقط.' };
}
/** canDispatch(db, orgId, batchId) — also accepts canDispatch(db, batchId). */
async function canDispatch(db, orgId, batchId) {
  await ensureX20LabTables(db);
  if (batchId === undefined) { batchId = orgId; orgId = null; }
  const b = orgId
    ? await batchRow(db, orgId, batchId)
    : await db.prepare(`SELECT b.*,p.name product,p.unit,p.category FROM lab_batches b
        JOIN products p ON p.id=b.product_id WHERE b.id=?`).get(Number(batchId));
  if (!b) throw err('دفعة غير موجودة', 'NOT_FOUND');
  const cfg = await getLabConfig(db, b.org_id);
  const expiry = expiryOf(cfg, b);
  const qc = await latestQc(db, b.id);
  const reasons = [];
  if (!(Number(b.qty_remaining) > 0)) reasons.push('الدفعة مستنفدة');
  if (b.status === 'cancelled') reasons.push('الدفعة ملغاة');
  if (!qc) reasons.push('لا فحص جودة مسجل لهذه الدفعة');
  else if (!qc.passed) reasons.push('آخر فحص جودة غير ناجح');
  if (expiry.status === 'expired') reasons.push('الدفعة منتهية الصلاحية بمدة المالك المضبوطة');
  return { batch_id: b.id, product: b.product, qty_remaining: b.qty_remaining,
    can_dispatch: reasons.length === 0, reasons,
    reason: reasons.length ? reasons.join('؛ ') : 'فحص جودة ناجح وضمن الصلاحية المضبوطة',
    latest_qc: qc, expiry };
}
async function assertCanDispatch(db, orgId, batchId) {
  const r = await canDispatch(db, orgId, batchId);
  if (!r.can_dispatch) throw err(`لا خروج للدفعة ${r.batch_id}: ${r.reason}`, 'QC_REQUIRED');
  return r;
}

/* ---------------- 20) raw-material draft ---------------- */
/**
 * rawMaterialDraft(db, orgId, date, opts?) — draft for the production plan
 * of `date` (typically tomorrow): recipe needs (recipe_lines, waste %)
 * or, without a recipe, an estimate from actual yield logs; minus current
 * ingredient stock (material_stock + ingredient_stock). Missing recipe /
 * missing stock are labelled, never invented. Status stays 'draft',
 * owner approval required, no payment and nothing sent to any supplier.
 */
async function rawMaterialDraft(db, orgId, date, opts = {}) {
  await ensureX20LabTables(db);
  assertDate(date, 'تاريخ مسودة الخامات');
  const plan = await dailyProductionPlan(db, orgId, opts.lab_key ?? opts.labBranchId ?? null, date);
  const needs = new Map(); // ingredient_id -> line
  const missing = [];
  const addNeed = (ing, qty, basis) => {
    const e = needs.get(ing.id) ?? { ingredient_id: ing.id, ingredient: ing.name, unit: ing.unit,
      supplier: ing.supplier || null, unit_cost: ing.unit_cost ?? null, need_qty: 0, basis: [] };
    e.need_qty = r2(e.need_qty + qty);
    if (!e.basis.includes(basis)) e.basis.push(basis);
    needs.set(ing.id, e);
  };
  for (const t of plan.totals_by_product) {
    const recipe = await db.prepare(`SELECT r.qty,r.waste_pct,i.id,i.name,i.unit,i.unit_cost,i.supplier
      FROM recipe_lines r JOIN ingredients i ON i.id=r.ingredient_id
      WHERE r.org_id=? AND r.product_id=?`).all(orgId, t.product_id).catch(() => []);
    if (recipe.length) {
      for (const r of recipe) addNeed(r, t.planned_qty * Number(r.qty) * (1 + Number(r.waste_pct || 0) / 100),
        `وصفة ${t.product} × ${t.planned_qty}`);
      continue;
    }
    // No recipe: estimate from actual yield logs only, labelled as estimate.
    const logs = await db.prepare(`SELECT ingredient_id,ingredient_name,raw_unit,
        SUM(raw_qty) raw,SUM(produced_qty) produced FROM lab_production_logs
      WHERE org_id=? AND product_id=? AND raw_qty>0 AND ingredient_id IS NOT NULL
      GROUP BY ingredient_id,ingredient_name,raw_unit`).all(orgId, t.product_id);
    const usable = logs.filter(l => Number(l.raw) > 0 && Number(l.produced) > 0);
    if (!usable.length) {
      missing.push({ product_id: t.product_id, product: t.product, planned_qty: t.planned_qty,
        label: 'لا وصفة ولا سجل عائد فعلي؛ كمية الخامة غير محسوبة ولا مخترعة' });
      continue;
    }
    for (const l of usable) {
      const ing = await db.prepare('SELECT * FROM ingredients WHERE id=? AND org_id=?').get(l.ingredient_id, orgId);
      if (!ing) continue;
      const yieldPerUnit = Number(l.produced) / Number(l.raw);
      addNeed(ing, t.planned_qty / yieldPerUnit,
        `تقدير من عائد فعلي ${r2(yieldPerUnit)} حبة/${l.raw_unit || ing.unit} لمنتج ${t.product} (لا وصفة مدخلة)`);
    }
  }
  const lines = [];
  for (const e of needs.values()) {
    const mat = await db.prepare(`SELECT COALESCE(SUM(qty),0) q,COUNT(*) c FROM material_stock
      WHERE org_id=? AND ingredient_id=?`).get(orgId, e.ingredient_id).catch(() => ({ q: 0, c: 0 }));
    const ingStock = await db.prepare(`SELECT COALESCE(SUM(qty),0) q,COUNT(*) c FROM ingredient_stock
      WHERE org_id=? AND ingredient_id=?`).get(orgId, e.ingredient_id).catch(() => ({ q: 0, c: 0 }));
    const stockKnown = Number(mat.c) + Number(ingStock.c) > 0;
    const stock = stockKnown ? r2(Number(mat.q) + Number(ingStock.q)) : null;
    const suggested = stockKnown ? r2(Math.max(0, e.need_qty - stock)) : e.need_qty;
    lines.push({ ...e, need_qty: r2(e.need_qty), current_stock: stock,
      stock_label: stockKnown ? 'مخزون حالي مدخل (مواد المعامل/الفروع)' : 'مخزون غير مدخل؛ المقترح إجمالي الحاجة',
      suggested_qty: suggested,
      estimated_cost_sar: e.unit_cost == null ? null : r2(suggested * Number(e.unit_cost)) });
  }
  lines.sort((a, z) => a.ingredient.localeCompare(z.ingredient, 'ar'));
  const totalCost = lines.length && lines.every(l => l.estimated_cost_sar !== null)
    ? r2(lines.reduce((s, l) => s + l.estimated_cost_sar, 0)) : null;
  const existing = await db.prepare('SELECT * FROM lab_raw_drafts WHERE org_id=? AND target_date=?').get(orgId, date);
  if (existing && existing.status !== 'draft')
    throw err(`مسودة خامات ${date} ليست مسودة (حالتها ${existing.status})؛ لا تُكتب فوق قرار مالك`);
  const note = 'مسودة طلب خامات باعتماد المالك؛ لا دفع ولا إرسال لمورد من هذه المسودة.';
  let id;
  if (existing) {
    await db.prepare(`UPDATE lab_raw_drafts SET lines_json=?,missing_json=?,note=?,updated_at=? WHERE id=?`)
      .run(JSON.stringify(lines), JSON.stringify(missing), note, now(), existing.id);
    id = existing.id;
  } else {
    id = Number((await db.prepare(`INSERT INTO lab_raw_drafts(org_id,target_date,status,lines_json,missing_json,note,created_by,created_at,updated_at)
      VALUES(?,?,'draft',?,?,?,?,?,?)`).run(orgId, date, JSON.stringify(lines), JSON.stringify(missing),
      note, opts.created_by ?? null, now(), now())).lastInsertRowid);
  }
  await audit(db, { orgId, userId: opts.created_by ?? null, action: 'lab.raw_draft.save',
    entity: `lab_raw_draft:${id}`, details: { target_date: date, lines: lines.length, missing: missing.length } });
  return { id, org_id: orgId, target_date: date, status: 'draft', requires_owner_approval: true,
    payment: 'none', sent_to_supplier: false, lines, missing,
    plan_totals: plan.totals_by_product, estimated_total_sar: totalCost, note };
}
async function getRawDraft(db, orgId, date) {
  await ensureX20LabTables(db);
  const row = date
    ? await db.prepare('SELECT * FROM lab_raw_drafts WHERE org_id=? AND target_date=?').get(orgId, assertDate(date))
    : await db.prepare('SELECT * FROM lab_raw_drafts WHERE org_id=? ORDER BY target_date DESC LIMIT 1').get(orgId);
  if (!row) return null;
  return { ...row, lines: parseJson(row.lines_json, []), missing: parseJson(row.missing_json, []),
    requires_owner_approval: row.status === 'draft', payment: 'none', sent_to_supplier: false };
}

module.exports = {
  ensureX20LabTables, SETTING_KEYS, getLabConfig, shelfLifeHours, validateLabItems,
  dailyProductionPlan, // 16
  createBatch, listBatches, fifoAllocate, expiryAlerts, // 17
  recordProductionLog, yieldReport, // 18
  recordQcCheck, listQcChecks, canDispatch, assertCanDispatch, // 19
  rawMaterialDraft, getRawDraft, // 20
};
