'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const { openDb } = require('../src/db'); const { seed } = require('../src/seed');
const x20 = require('../src/x20-system');

async function fresh() {
  const db = openDb(':memory:');
  await seed(db, process.env, { enforceWorkHours: false });
  const org = await db.prepare('SELECT * FROM organizations ORDER BY id LIMIT 1').get();
  const branch = await db.prepare('SELECT * FROM branches WHERE org_id=? ORDER BY id LIMIT 1').get(org.id);
  const products = await db.prepare('SELECT * FROM products WHERE org_id=?').all(org.id);
  const byName = Object.fromEntries(products.map(p => [p.name, p]));
  const users = await db.prepare('SELECT * FROM users WHERE org_id=? ORDER BY id').all(org.id);
  return { db, org, branch, products, byName, users };
}
let orderSeq = 0;
async function makeOrder(db, org, branch, items, { note = '', status = 'new', created_at, total_sar = null, fulfillment = 'pickup', delivered_at = null, scheduled_slot = null, updated_at } = {}) {
  orderSeq++;
  const ts = created_at || new Date().toISOString();
  const id = Number((await db.prepare(`INSERT INTO orders(org_id,branch_id,code,customer_name,customer_phone,note,status,total_sar,tracking_token,delivery_code,created_at,updated_at,delivered_at,fulfillment,scheduled_slot)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(org.id, branch.id, 'X20-' + orderSeq, 'عميل اختبار', '0500000000',
    note, status, total_sar, 'tok' + orderSeq, '0000', ts, updated_at || ts, delivered_at, fulfillment, scheduled_slot)).lastInsertRowid);
  for (const [p, qty, price] of items)
    await db.prepare('INSERT INTO order_items(order_id,product_id,product_name,unit,qty,unit_price) VALUES(?,?,?,?,?,?)')
      .run(id, p.id, p.name, p.unit, qty, price ?? p.reference_price);
  return id;
}

test('box components: approved contents, half/half default, source tags, no box line', async () => {
  const { db, byName, products } = await fresh();
  const box = byName['بوكس اللمة المشكل'];
  const ex = x20.expandOrderItems([{ product_id: box.id, product_name: box.name, qty: 2 }], products, '');
  const qty = Object.fromEntries(ex.lines.map(l => [l.product_name, l.qty]));
  assert.equal(ex.flavor_mode, 'half_half');
  assert.deepEqual(qty, { 'ورق عنب كلاسيك': 10, 'ورق عنب سبايسي': 10, 'ملفوف كلاسيك': 10,
    'ملفوف سبايسي': 10, 'محاشي مشكلة': 10, 'كبة': 10, 'فتة درة العنب صغير': 2 });
  assert.ok(!ex.lines.some(l => l.product_name === box.name), 'box itself never a component');
  const src = Object.fromEntries(ex.lines.map(l => [l.product_name, l.source_type]));
  assert.equal(src['ورق عنب كلاسيك'], 'lab');
  assert.equal(src['محاشي مشكلة'], 'lab');
  assert.equal(src['كبة'], 'branch_refrigerated');
  assert.equal(src['فتة درة العنب صغير'], 'branch_production');
  assert.equal(x20.BOX_COMPONENTS['بوكس المناسبات المشكل'].price_sar, 200);
  await db.close();
});

test('box components: note switches all classic / all spicy; direct items pass once', async () => {
  const { db, byName, products } = await fresh();
  const box = byName['بوكس العائلة المشكل']; const kubba = byName['كبة'];
  const classic = x20.expandOrderItems(
    [{ product_id: box.id, product_name: box.name, qty: 1 },
     { product_id: kubba.id, product_name: kubba.name, qty: 3 }], products, 'البوكس كلها كلاسيك لو سمحت');
  const q1 = Object.fromEntries(classic.lines.map(l => [l.product_name, l.qty]));
  assert.equal(classic.flavor_mode, 'all_classic');
  assert.equal(q1['ورق عنب كلاسيك'], 20); assert.equal(q1['ورق عنب سبايسي'], undefined);
  assert.equal(q1['ملفوف كلاسيك'], 10); assert.equal(q1['كبة'], 13, 'box kubba 10 + direct 3, counted once each');
  const spicy = x20.expandOrderItems([{ product_id: box.id, product_name: box.name, qty: 1 }],
    products, 'كلها سبايسي');
  const q2 = Object.fromEntries(spicy.lines.map(l => [l.product_name, l.qty]));
  assert.equal(q2['ورق عنب سبايسي'], 20); assert.equal(q2['ورق عنب كلاسيك'], undefined);
  await db.close();
});

test('deductBoxComponents: idempotent stock movements, no double count', async () => {
  const { db, org, branch, byName } = await fresh();
  const orderId = await makeOrder(db, org, branch,
    [[byName['بوكس الجمعات المشكل'], 1], [byName['كبة'], 5]], { note: '' });
  const first = await x20.deductBoxComponents(db, orderId);
  assert.ok(first.inserted_count >= 7);
  assert.ok(!first.movements.some(m => m.product_name === 'بوكس الجمعات المشكل'));
  const kubbaMove = first.movements.find(m => m.product_name === 'كبة');
  assert.equal(kubbaMove.qty, 20, 'only box kubba deducted, direct 5 owned by existing flow');
  const rowsAfterFirst = await db.prepare('SELECT COUNT(*) c FROM stock_movements WHERE order_id=?').get(orderId);
  const second = await x20.deductBoxComponents(db, orderId);
  assert.equal(second.inserted_count, 0);
  assert.equal(second.duplicate_count, first.inserted_count);
  const rowsAfterSecond = await db.prepare('SELECT COUNT(*) c FROM stock_movements WHERE order_id=?').get(orderId);
  assert.equal(rowsAfterSecond.c, rowsAfterFirst.c, 're-run inserts nothing');
  const total = await db.prepare('SELECT COALESCE(SUM(qty_delta),0) s FROM stock_movements WHERE order_id=?').get(orderId);
  assert.equal(total.s, -(20 + 20 + 10 + 10 + 20 + 20 + 1));
  await db.close();
});

test('ownerExceptions: not opened, waste, closing variance, stuck order, shortage; sorted by score', async () => {
  const { db, org, branch, byName } = await fresh();
  // Yesterday closed with waste anomaly + cash variance; today not opened.
  const yDay = Number((await db.prepare(`INSERT INTO branch_days(org_id,branch_id,date,status,created_at)
    VALUES(?,?,?,'closed',?)`).run(org.id, branch.id, '2026-12-21', '2026-12-21T06:00:00Z')).lastInsertRowid);
  await db.prepare(`INSERT INTO day_lines(day_id,product_id,carryover,received,closing_remaining,waste_damaged,updated_at)
    VALUES(?,?,0,100,50,20,?)`).run(yDay, byName['ورق عنب كلاسيك'].id, '2026-12-21T20:00:00Z');
  await db.prepare(`INSERT INTO day_financials(org_id,branch_id,day_id,date,cash_sales,card_sales,other_sales,created_at,updated_at)
    VALUES(?,?,?,?,500,0,0,?,?)`).run(org.id, branch.id, yDay, '2026-12-21', '2026-12-21T20:00:00Z', '2026-12-21T20:00:00Z');
  // Stuck open order (updated 3h before "now").
  await makeOrder(db, org, branch, [[byName['كبة'], 5]],
    { created_at: '2026-12-22T04:00:00Z', updated_at: '2026-12-22T04:00:00Z' });
  const out = await x20.ownerExceptions(db, org.id, '2026-12-22T07:00:00Z'); // 10:00 Riyadh
  const kinds = out.exceptions.map(e => e.kind);
  for (const k of ['branch_not_opened', 'waste_anomaly', 'closing_variance', 'stuck_order'])
    assert.ok(kinds.includes(k), k + ' in ' + kinds.join(','));
  const scores = out.exceptions.map(e => e.score);
  assert.deepEqual(scores, [...scores].sort((a, b) => b - a), 'ranked by impact');
  for (const e of out.exceptions) { assert.ok(e.branch && e.reason && e.action); assert.ok('value' in e); }
  await db.close();
});

test('ownerExceptions: stock shortage from expanded box demand vs today available', async () => {
  const { db, org, branch, byName } = await fresh();
  const day = Number((await db.prepare(`INSERT INTO branch_days(org_id,branch_id,date,status,created_at)
    VALUES(?,?,?,'ready',?)`).run(org.id, branch.id, '2026-12-22', '2026-12-22T06:00:00Z')).lastInsertRowid);
  await db.prepare(`INSERT INTO day_lines(day_id,product_id,carryover,received,updated_at)
    VALUES(?,?,0,3,?)`).run(day, byName['كبة'].id, '2026-12-22T06:00:00Z');
  await makeOrder(db, org, branch, [[byName['بوكس اللمة المشكل'], 1]],
    { created_at: '2026-12-22T06:30:00Z', updated_at: '2026-12-22T06:30:00Z' });
  const out = await x20.ownerExceptions(db, org.id, '2026-12-22T07:00:00Z');
  const shortage = out.exceptions.find(e => e.kind === 'stock_shortage' && e.branch_id === branch.id);
  assert.ok(shortage, out.exceptions.map(e => e.kind).join(','));
  assert.equal(shortage.evidence.demand_today, 5, 'box kubba component demand');
  assert.equal(shortage.value, 2);
  await db.close();
});

test('ownerExceptions: empty data yields no invented exceptions before opening', async () => {
  const { db, org } = await fresh();
  const out = await x20.ownerExceptions(db, org.id, '2026-12-22T03:00:00Z'); // 06:00 Riyadh, before 09:00
  assert.equal(out.exceptions.filter(e => e.kind === 'branch_not_opened').length, 0);
  await db.close();
});

test('forecastTomorrow: same-weekday basis, scheduled raises, lab-only out, no-data honest', async () => {
  const { db, org, branch, byName } = await fresh();
  // Target 2026-12-29 is a Tuesday; seed closed Tuesdays 12-15 & 12-22 sold 80/100.
  for (const [date, received, remaining] of [['2026-12-15', 100, 20], ['2026-12-22', 120, 20]]) {
    const day = Number((await db.prepare(`INSERT INTO branch_days(org_id,branch_id,date,status,created_at)
      VALUES(?,?,?,'closed',?)`).run(org.id, branch.id, date, date + 'T06:00:00Z')).lastInsertRowid);
    await db.prepare(`INSERT INTO day_lines(day_id,product_id,carryover,received,closing_remaining,updated_at)
      VALUES(?,?,0,?,?,?)`).run(day, byName['ورق عنب كلاسيك'].id, received, remaining, date + 'T20:00:00Z');
  }
  await makeOrder(db, org, branch, [[byName['بوكس اللمة المشكل'], 1]],
    { scheduled_slot: '2026-12-29T12:00', status: 'confirmed' });
  const fc = await x20.forecastTomorrow(db, org.id, '2026-12-29');
  assert.equal(fc.status, 'draft'); assert.equal(fc.requires_approval, true);
  const b = fc.branches.find(x => x.branch_id === branch.id);
  const grape = b.lines.find(l => l.product === 'ورق عنب كلاسيك');
  assert.equal(grape.basis.kind, 'same_weekday'); assert.equal(grape.basis.sample_days, 2);
  assert.equal(grape.forecast_sold, 90);
  assert.equal(grape.scheduled_qty, 5, 'box expanded to classic half');
  assert.equal(grape.suggested_start_qty, 90, 'max(forecast, scheduled), not summed');
  assert.equal(grape.suggested_received_qty, 70, 'minus last closing remaining 20');
  assert.ok(b.lab_out.every(l => l.lab_allowed));
  assert.ok(!b.lab_out.some(l => l.product === 'كبة' || l.product.startsWith('فتة')));
  assert.ok(b.branch_production.some(l => l.product === 'كبة'), 'scheduled box kubba is branch stock');
  const empty = await x20.forecastTomorrow(db, org.id, '2027-06-01');
  assert.ok(empty.branches.every(x => x.lines.every(l => l.suggested_start_qty === null || l.scheduled_qty > 0)));
  await db.close();
});

test('profitability: missing costs labelled, no invented margin or break-even', async () => {
  const { db, org, branch, byName } = await fresh();
  await makeOrder(db, org, branch, [[byName['بوكس اللمة المشكل'], 1]],
    { status: 'delivered', total_sar: 50, fulfillment: 'delivery',
      created_at: '2026-12-22T08:00:00Z', delivered_at: '2026-12-22T09:00:00Z' });
  const p = await x20.profitability(db, org.id, '2026-12-22', '2026-12-22');
  assert.equal(p.complete, false);
  assert.equal(p.totals.profit, null);
  assert.ok(p.missing_costs.some(m => m.includes('كبة')), p.missing_costs.join(','));
  assert.ok(p.missing_costs.includes('تكلفة المندوب للطلب'));
  assert.ok(p.missing_costs.includes('تكلفة العمالة'));
  const boxRow = p.products.find(r => r.product === 'بوكس اللمة المشكل');
  assert.equal(boxRow.profit, null); assert.equal(boxRow.margin_pct, null);
  assert.equal(p.branches[0].break_even_orders_per_day, null);
  await db.close();
});

test('profitability: complete entered costs give profit, margin, break-even', async () => {
  const { db, org, branch, byName, products } = await fresh();
  for (const prod of products)
    await db.prepare(`INSERT INTO product_costs(org_id,product_id,unit_cost,packaging_cost,updated_at)
      VALUES(?,?,0.5,0,?) ON CONFLICT(org_id,product_id) DO UPDATE SET unit_cost=0.5`)
      .run(org.id, prod.id, new Date().toISOString());
  for (const [k, v] of [['courier_cost_per_order', '5'], ['branch_daily_fixed_cost', '100'], ['labor_daily_cost', '50']])
    await db.prepare('INSERT INTO settings(org_id,key,value) VALUES(?,?,?) ON CONFLICT(org_id,key) DO UPDATE SET value=excluded.value')
      .run(org.id, k, v);
  for (let i = 0; i < 10; i++)
    await makeOrder(db, org, branch, [[byName['ورق عنب كلاسيك'], 100, 1]],
      { status: 'delivered', total_sar: 100, fulfillment: 'delivery',
        created_at: '2026-12-22T08:00:00Z', delivered_at: '2026-12-22T09:00:00Z' });
  const p = await x20.profitability(db, org.id, '2026-12-22', '2026-12-22');
  assert.equal(p.complete, true, p.missing_costs.join(','));
  // revenue 1000 - items 500 - courier 50 - labor 50 - fixed 100 = 300
  assert.equal(p.branches[0].profit, 300);
  assert.equal(p.branches[0].margin_pct, 30);
  assert.ok(p.branches[0].break_even_orders_per_day >= 1);
  await db.close();
});

test('dual approval: reason mandatory, second approver must differ, audit trail', async () => {
  const { db, org, users } = await fresh();
  assert.ok(users.length >= 2);
  await assert.rejects(() => x20.requestDualApproval(db, org.id,
    { requested_by: users[0].id, kind: 'price_change', title: 'رفع سعر', reason: '' }), /إلزامي/);
  const req = await x20.requestDualApproval(db, org.id,
    { requested_by: users[0].id, kind: 'price_change', title: 'رفع سعر بوكس', reason: 'تكلفة تغليف جديدة', payload: { product: 'بوكس اللمة المشكل' } });
  assert.equal(req.status, 'pending'); assert.equal(req.dual, true);
  await assert.rejects(() => x20.decideDualApproval(db, org.id, req.id,
    { decided_by: users[0].id, approve: true, reason: 'أوافق' }), /مختلفاً عن الطالب/);
  await assert.rejects(() => x20.decideDualApproval(db, org.id, req.id,
    { decided_by: users[1].id, approve: true, reason: ' ' }), /إلزامي/);
  const decided = await x20.decideDualApproval(db, org.id, req.id,
    { decided_by: users[1].id, approve: true, reason: 'راجعت التكلفة' });
  assert.equal(decided.status, 'approved');
  assert.equal(decided.decided_by, users[1].id);
  await assert.rejects(() => x20.decideDualApproval(db, org.id, req.id,
    { decided_by: users[1].id, approve: false, reason: 'تراجع' }), /حُسم/);
  const trail = await x20.auditTrail(db, org.id, { action: 'dual_approval.approved' });
  assert.equal(trail.rows.length, 1);
  assert.equal(trail.rows[0].user_id, users[1].id);
  assert.equal(trail.rows[0].details.reason, 'راجعت التكلفة');
  await db.close();
});
