'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const { openDb } = require('../src/db'); const { seed } = require('../src/seed');
const { login } = require('../src/auth'); const mv = require('../src/movement');
const x20 = require('../src/x20-lab');

async function fixture() {
  const db = openDb(':memory:'); await seed(db, process.env, { enforceWorkHours: false });
  const owner = (await login(db, 'admin@durat.local', 'adra-admin-change-me')).user;
  const products = await mv.listProducts(db, owner);
  const branches = await db.prepare('SELECT * FROM branches WHERE org_id=? ORDER BY id').all(owner.org_id);
  await x20.ensureX20LabTables(db);
  return { db, owner, orgId: owner.org_id, products, branches,
    grape: products.find(p => p.category === 'ورق عنب'),
    malfouf: products.find(p => p.category === 'ملفوف'),
    fatta: products.find(p => p.category === 'فتة'),
    box: products.find(p => p.category === 'بوكسات'),
    kubba: products.find(p => p.category === 'كبة'),
    fakhriyah: branches.find(b => b.slug === 'al-fakhriyah') };
}
const setSetting = (db, orgId, key, value) => db.prepare(
  'INSERT INTO settings(org_id,key,value) VALUES(?,?,?) ON CONFLICT(org_id,key) DO UPDATE SET value=excluded.value')
  .run(orgId, key, String(value));
const passQc = (db, orgId, batchId, extra = {}) => x20.recordQcCheck(db, orgId, {
  batch_id: batchId, checklist: [{ key: 'taste', label: 'الطعم والقوام', ok: true },
    { key: 'pack', label: 'التغليف', ok: true }],
  fridge_temp_c: 3, photo_filename: 'batch.jpg', checked_by_name: 'مشرف المعمل', ...extra });

test('16 plan: lab items only — fatta/box/kubba rejected, prep+factory merged without double count', async () => {
  const { db, orgId, grape, fatta, box, kubba, fakhriyah } = await fixture();
  const date = '2026-12-23';
  // Manual extra items: branch items rejected with a clear error.
  for (const p of [fatta, box, kubba])
    await assert.rejects(() => x20.dailyProductionPlan(db, orgId, 'unaizah-lab', date,
      { extra_items: [{ branch_id: fakhriyah.id, product_id: p.id, qty: 10 }] }),
      /لا يدخل خطة إنتاج المعمل|لا يدخل المعمل/);
  await assert.rejects(() => x20.createBatch(db, orgId,
    { lab_key: 'unaizah-lab', product_id: fatta.id, dest_branch_id: fakhriyah.id, qty: 10 }),
    /لا يدخل دفعات المعمل/);
  // Approved prep (100) + branch factory request (80) for same branch/product:
  // planned = 100 (higher priority), both sources shown, never 180.
  const prepId = Number((await db.prepare(
    "INSERT INTO prep_orders(org_id,target_date,status,created_at) VALUES(?,?,'approved',?)")
    .run(orgId, date, new Date().toISOString())).lastInsertRowid);
  await db.prepare('INSERT INTO prep_order_lines(prep_order_id,branch_id,product_id,suggested_qty,approved_qty) VALUES(?,?,?,?,?)')
    .run(prepId, fakhriyah.id, grape.id, 100, 100);
  const foId = Number((await db.prepare(`INSERT INTO factory_orders(org_id,branch_id,code,status,needed_date,created_at,updated_at,lab_key)
    VALUES(?,?,'LAB-T1','requested',?,?,?,'unaizah-lab')`)
    .run(orgId, fakhriyah.id, date, new Date().toISOString(), new Date().toISOString())).lastInsertRowid);
  await db.prepare('INSERT INTO factory_order_items(factory_order_id,product_id,product_name,unit,qty_requested) VALUES(?,?,?,?,?)')
    .run(foId, grape.id, grape.name, grape.unit, 80);
  const plan = await x20.dailyProductionPlan(db, orgId, 'unaizah-lab', date);
  const branch = plan.branches.find(b => b.branch_id === fakhriyah.id);
  assert.ok(branch);
  assert.equal(branch.lines.length, 1);
  assert.equal(branch.lines[0].planned_qty, 100);
  assert.equal(branch.lines[0].sources.length, 2);
  assert.equal(branch.suggested_dispatch_time, null); // not configured -> labelled, not invented
  assert.match(branch.dispatch_time_label, /غير مضبوط/);
  assert.equal(plan.totals_by_product[0].planned_qty, 100);
  // A fatta line sneaking into a prep order rejects the whole plan.
  await db.prepare('INSERT INTO prep_order_lines(prep_order_id,branch_id,product_id,suggested_qty,approved_qty) VALUES(?,?,?,?,?)')
    .run(prepId, fakhriyah.id, fatta.id, 5, 5);
  await assert.rejects(() => x20.dailyProductionPlan(db, orgId, 'unaizah-lab', date),
    /لا يدخل خطة إنتاج المعمل/);
});

test('17 FIFO: oldest batch first; expiry without configured shelf life is labelled, never invented', async () => {
  const { db, orgId, grape, fakhriyah } = await fixture();
  const older = await x20.createBatch(db, orgId, { lab_key: 'unaizah-lab', product_id: grape.id,
    dest_branch_id: fakhriyah.id, qty: 50, produced_at: '2026-12-22T04:00:00Z' });
  const newer = await x20.createBatch(db, orgId, { lab_key: 'unaizah-lab', product_id: grape.id,
    dest_branch_id: fakhriyah.id, qty: 50, produced_at: '2026-12-22T08:00:00Z' });
  // No shelf-life setting: labelled «مدة غير مضبوطة», no alert invented.
  const alerts0 = await x20.expiryAlerts(db, orgId, { lab_key: 'unaizah-lab', at: '2026-12-25T00:00:00Z' });
  assert.equal(alerts0.alerts.length, 0);
  assert.equal(alerts0.unknown_shelf_life.length, 2);
  assert.equal(alerts0.unknown_shelf_life[0].label, 'مدة غير مضبوطة');
  await passQc(db, orgId, older.id); await passQc(db, orgId, newer.id);
  const alloc = await x20.fifoAllocate(db, orgId, { lab_key: 'unaizah-lab', product_id: grape.id,
    dest_branch_id: fakhriyah.id, qty: 70 });
  assert.deepEqual(alloc.allocations.map(a => [a.batch_id, a.qty]),
    [[older.id, 50], [newer.id, 20]]); // oldest first
  const left = await x20.listBatches(db, orgId, { lab_key: 'unaizah-lab' });
  assert.equal(left.batches.length, 1);
  assert.equal(left.batches[0].qty_remaining, 30);
  // Owner sets shelf life 24h + warn 6h: the remaining batch (produced 08:00Z)
  // expires 2026-12-23T08:00Z; at 04:00Z it is expiring, at 09:00Z expired.
  await setSetting(db, orgId, 'lab_shelf_life_json', JSON.stringify({ [grape.id]: 24 }));
  await setSetting(db, orgId, 'lab_expiry_warn_hours', '6');
  const soon = await x20.expiryAlerts(db, orgId, { lab_key: 'unaizah-lab', at: '2026-12-23T04:00:00Z' });
  assert.equal(soon.alerts.length, 1);
  assert.equal(soon.alerts[0].status, 'expiring');
  assert.equal(soon.alerts[0].hours_left, 4);
  const expired = await x20.expiryAlerts(db, orgId, { lab_key: 'unaizah-lab', at: '2026-12-23T09:00:00Z' });
  assert.equal(expired.alerts[0].status, 'expired');
  // Expired batch cannot be allocated.
  await assert.rejects(() => x20.fifoAllocate(db, orgId, { lab_key: 'unaizah-lab',
    product_id: grape.id, dest_branch_id: fakhriyah.id, qty: 10, at: '2026-12-23T09:00:00Z' }),
    /أقل من المطلوب/);
});

test('19 QC gate: no dispatch without a passed check; temperature recorded-only without owner limits', async () => {
  const { db, orgId, malfouf, fakhriyah } = await fixture();
  const batch = await x20.createBatch(db, orgId, { lab_key: 'unaizah-lab', product_id: malfouf.id,
    dest_branch_id: fakhriyah.id, qty: 40, produced_at: '2026-12-22T05:00:00Z' });
  let gate = await x20.canDispatch(db, orgId, batch.id);
  assert.equal(gate.can_dispatch, false);
  assert.match(gate.reason, /لا فحص جودة/);
  await assert.rejects(() => x20.fifoAllocate(db, orgId, { lab_key: 'unaizah-lab',
    product_id: malfouf.id, dest_branch_id: fakhriyah.id, qty: 10 }), /بلا فحص جودة ناجح/);
  // Failed checklist keeps the gate closed.
  const failed = await x20.recordQcCheck(db, orgId, { batch_id: batch.id,
    checklist: [{ key: 'taste', label: 'الطعم', ok: false }], fridge_temp_c: 3, photo_filename: 'b.jpg' });
  assert.equal(failed.passed, false);
  assert.equal((await x20.canDispatch(db, batch.id)).can_dispatch, false); // (db, batchId) form
  // Passed check: no owner temp limits -> recorded only, no invented verdict.
  const passed = await passQc(db, orgId, batch.id);
  assert.equal(passed.passed, true);
  assert.equal(passed.temp_verdict, 'recorded_only_limits_not_configured');
  assert.equal(passed.can_dispatch, true);
  // With owner limits 0–5°C, a 9°C reading fails QC and closes the gate again.
  await setSetting(db, orgId, 'lab_fridge_temp_min_c', '0');
  await setSetting(db, orgId, 'lab_fridge_temp_max_c', '5');
  const hot = await passQc(db, orgId, batch.id, { fridge_temp_c: 9 });
  assert.equal(hot.passed, false);
  assert.equal(hot.temp_verdict, 'out_of_limits');
  gate = await x20.canDispatch(db, orgId, batch.id);
  assert.equal(gate.can_dispatch, false);
  assert.match(gate.reason, /غير ناجح/);
});

test('18 yield: pieces per kg and waste per worker/shift; anomaly only vs actual average with enough data', async () => {
  const { db, orgId, grape } = await fixture();
  const date = '2026-12-22';
  const ingId = Number((await db.prepare(`INSERT INTO ingredients(org_id,name,unit,created_at,updated_at)
    VALUES(?,'ورق عنب خام','كجم',?,?)`).run(orgId, new Date().toISOString(), new Date().toISOString())).lastInsertRowid);
  const log = (worker, raw, produced, waste) => x20.recordProductionLog(db, orgId, {
    lab_key: 'unaizah-lab', date, product_id: grape.id, ingredient_id: ingId,
    raw_qty: raw, produced_qty: produced, waste_qty: waste, worker_name: worker, shift_label: 'صباحية' });
  // One log only: anomaly must stay unjudged (insufficient data).
  await log('عامل أ', 10, 500, 25);
  let report = await x20.yieldReport(db, orgId, { date });
  assert.equal(report.by_product[0].yield_per_raw_unit, 50);
  assert.equal(report.by_product[0].waste_pct, 4.76);
  assert.equal(report.anomalies[0].sufficient_data, false);
  assert.equal(report.anomalies[0].anomaly, null);
  // Enough logs: worker ب yields 30/kg vs actual average; owner threshold 20%.
  await log('عامل أ', 10, 510, 20); await log('عامل أ', 10, 490, 30);
  await log('عامل ب', 10, 300, 60);
  await setSetting(db, orgId, 'lab_yield_anomaly_pct', '20');
  report = await x20.yieldReport(db, orgId, { date });
  const b = report.anomalies.find(a => a.worker_name === 'عامل ب');
  assert.equal(b.sufficient_data, true);
  assert.equal(b.actual_average_yield, 45); // (500+510+490+300)/40
  assert.equal(b.anomaly, true);
  assert.equal(report.by_shift[0].shift_label, 'صباحية');
  assert.equal(report.by_worker.find(w => w.worker_name === 'عامل ب').waste_pct, 16.67);
});

test('20 raw draft: recipe need minus stock, draft status, no payment, nothing sent; missing recipe labelled', async () => {
  const { db, orgId, grape, malfouf, fakhriyah } = await fixture();
  const date = '2026-12-24';
  const prepId = Number((await db.prepare(
    "INSERT INTO prep_orders(org_id,target_date,status,created_at) VALUES(?,?,'approved',?)")
    .run(orgId, date, new Date().toISOString())).lastInsertRowid);
  for (const [p, q] of [[grape, 1000], [malfouf, 200]])
    await db.prepare('INSERT INTO prep_order_lines(prep_order_id,branch_id,product_id,suggested_qty,approved_qty) VALUES(?,?,?,?,?)')
      .run(prepId, fakhriyah.id, p.id, q, q);
  // Recipe only for grape: 0.02 kg leaves per piece + 10% waste -> 22 kg.
  const ingId = Number((await db.prepare(`INSERT INTO ingredients(org_id,name,unit,unit_cost,created_at,updated_at)
    VALUES(?,'ورق عنب خام','كجم',30,?,?)`).run(orgId, new Date().toISOString(), new Date().toISOString())).lastInsertRowid);
  await db.prepare(`INSERT INTO recipe_lines(org_id,product_id,ingredient_id,qty,waste_pct,created_at,updated_at)
    VALUES(?,?,?,0.02,10,?,?)`).run(orgId, grape.id, ingId, new Date().toISOString(), new Date().toISOString());
  await db.prepare(`INSERT INTO material_stock(org_id,location_key,lab_key,ingredient_id,qty,updated_at)
    VALUES(?,'lab:unaizah-lab','unaizah-lab',?,7,?)`).run(orgId, ingId, new Date().toISOString());
  const draft = await x20.rawMaterialDraft(db, orgId, date);
  assert.equal(draft.status, 'draft');
  assert.equal(draft.requires_owner_approval, true);
  assert.equal(draft.payment, 'none');
  assert.equal(draft.sent_to_supplier, false);
  assert.equal(draft.lines.length, 1);
  assert.equal(draft.lines[0].need_qty, 22);
  assert.equal(draft.lines[0].current_stock, 7);
  assert.equal(draft.lines[0].suggested_qty, 15);
  assert.equal(draft.lines[0].estimated_cost_sar, 450);
  // Malfouf has no recipe and no yield log: labelled missing, not invented.
  assert.equal(draft.missing.length, 1);
  assert.match(draft.missing[0].label, /لا وصفة/);
  // Persisted as draft only; no purchase order / payment was created.
  const saved = await x20.getRawDraft(db, orgId, date);
  assert.equal(saved.status, 'draft');
  const purchases = await db.prepare('SELECT COUNT(*) c FROM purchase_orders WHERE org_id=?').get(orgId);
  assert.equal(Number(purchases.c), 0);
  // Re-running updates the same draft instead of duplicating it.
  const again = await x20.rawMaterialDraft(db, orgId, date);
  assert.equal(again.id, draft.id);
});
