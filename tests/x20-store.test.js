'use strict';
/* X20 store: honest payment status, per-branch availability + alternative +
 * nearest branch, consent-only recovery (send blocked), channel model with
 * commission + source isolation. No real order/payment/message is sent. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { seed } = require('../src/seed');
const mv = require('../src/movement');
const x20 = require('../src/x20-store');

async function fresh() {
  const db = await openDb(':memory:');
  await seed(db);
  const owner = await db.prepare("SELECT * FROM users WHERE role='owner'").get();
  const branches = await db.prepare(
    'SELECT * FROM branches WHERE org_id=? ORDER BY id').all(owner.org_id);
  return { db, owner, orgId: owner.org_id, branches };
}
async function startDay(db, orgId, branchId, lines) {
  const date = mv.today();
  const dayId = Number((await db.prepare(
    `INSERT INTO branch_days(org_id,branch_id,date,status,created_at)
     VALUES(?,?,?,'ready',?)`).run(orgId, branchId, date, new Date().toISOString()))
    .lastInsertRowid);
  for (const [productId, received] of lines)
    await db.prepare(
      `INSERT INTO day_lines(day_id,product_id,carryover,received,updated_at)
       VALUES(?,?,0,?,?)`).run(dayId, productId, received, new Date().toISOString());
  return date;
}

test('payment: mada/Apple Pay prepared-not-enabled without provider/keys, COD enabled, no fake checkout', async () => {
  const { db, orgId } = await fresh();
  const st = await x20.paymentMethodsStatus(db, orgId, {});
  const byKey = Object.fromEntries(st.methods.map(m => [m.key, m]));
  assert.equal(byKey.cash_on_delivery.status, 'enabled');
  assert.equal(byKey.mada.status, 'prepared_not_enabled');
  assert.match(byKey.mada.label_ar, /مجهز غير مفعّل/);
  assert.equal(byKey.apple_pay.status, 'prepared_not_enabled');
  assert.equal(st.electronic_enabled, false);
  assert.ok(st.blockers.length >= 2, 'blockers named honestly');
  for (const m of st.methods) assert.equal(m.checkout_url, null, 'no fake checkout');
});

test('availability: sold out in one branch only, alternative + nearest branch, unknown without day data', async () => {
  const { db, orgId, branches } = await fresh();
  const [a, b] = branches; // both Unaizah in seed order
  const products = await db.prepare(
    `SELECT * FROM products WHERE org_id=? AND active=1 AND reference_price IS NOT NULL
     ORDER BY sort_order,id`).all(orgId);
  const target = products[0];
  const alt = products.find(p => p.id !== target.id && p.category === target.category);
  assert.ok(alt, 'seed has a same-category alternative');
  const noData = products.find(p => p.id !== target.id && p.id !== alt.id);

  // Before any day data: everything unknown, nothing claimed sold out.
  const before = await x20.branchAvailability(db, orgId, a.id);
  assert.equal(before.known, false);
  assert.equal(before.summary.sold_out, 0);
  assert.ok(before.items.every(i => i.status === 'unknown' && i.remaining_est === null));

  // Branch A: target received 0 (real line => sold out here), alternative in stock.
  // Branch B: target in stock. noData product: no line anywhere => unknown.
  await startDay(db, orgId, a.id, [[target.id, 0], [alt.id, 25]]);
  await startDay(db, orgId, b.id, [[target.id, 40]]);

  const avA = await x20.branchAvailability(db, orgId, a.id);
  const itemA = avA.items.find(i => i.product_id === target.id);
  assert.equal(itemA.status, 'sold_out');
  assert.equal(itemA.remaining_est, 0);
  assert.ok(itemA.alternative, 'same-category alternative proposed');
  assert.equal(itemA.alternative.category, target.category);
  assert.ok(itemA.nearest_branch, 'nearest other branch proposed');
  assert.equal(itemA.nearest_branch.branch_id, b.id);
  assert.ok(itemA.nearest_branch.remaining_est > 0);
  const unknownItem = avA.items.find(i => i.product_id === noData.id);
  assert.equal(unknownItem.status, 'unknown', 'no stock data => unknown, not sold out');

  const avB = await x20.branchAvailability(db, orgId, b.id);
  assert.equal(avB.items.find(i => i.product_id === target.id).status, 'available',
    'sold out in A does not affect B');
  await assert.rejects(() => x20.branchAvailability(db, orgId, 999999),
    e => e.code === 'NOT_FOUND');
});

test('recovery: no consent rejected, consent registers, send blocked, return measured from real order', async () => {
  const { db, orgId, branches } = await fresh();
  await assert.rejects(
    () => x20.registerRecoveryConsent(db, orgId, { phone: '0501234567', consent: false, kind: 'cart' }),
    e => e.code === 'CONSENT_REQUIRED');
  await assert.rejects(
    () => x20.registerRecoveryConsent(db, orgId, { phone: '0501234567', kind: 'cart' }),
    e => e.code === 'CONSENT_REQUIRED');
  let cands = await x20.recoveryCandidates(db, orgId);
  assert.equal(cands.candidates.length, 0, 'nothing stored without consent');

  const reg = await x20.registerRecoveryConsent(db, orgId,
    { phone: '0501234567', name: 'عميل', consent: true, source: 'store', kind: 'cart',
      branch_id: branches[0].id, cart: [{ product_id: 1, qty: 5 }], total_sar: 25 });
  assert.equal(reg.consent, true);
  assert.equal(reg.send_status, 'blocked_whatsapp_not_enabled');
  assert.ok(reg.event.id);

  cands = await x20.recoveryCandidates(db, orgId);
  const cand = cands.candidates.find(c => c.phone === '966501234567');
  assert.ok(cand && cand.consent && cand.returned === false);
  assert.match(cand.send_label_ar, /واتساب رسمي غير مفعّل/);

  const send = await x20.markRecoveryOutcome(db, orgId,
    { event_id: reg.event.id, outcome: 'send_attempted' });
  assert.equal(send.sent, false, 'never actually sends');
  assert.equal(send.status, 'pending');

  await assert.rejects(
    () => x20.markRecoveryOutcome(db, orgId, { event_id: reg.event.id, outcome: 'ordered' }),
    e => e.code === 'NO_RETURN_ORDER', 'no fake return without a real later order');

  // A real later order for the same phone (direct row; no store order flow).
  const ts = new Date(Date.now() + 1000).toISOString();
  await db.prepare(`INSERT INTO orders(org_id,branch_id,code,channel,customer_name,
    customer_phone,status,total_sar,tracking_token,delivery_code,created_at,updated_at)
    VALUES(?,?,?,'store','عميل','0501234567','delivered',40,'tok-x20','1234',?,?)`)
    .run(orgId, branches[0].id, 'X20-TEST-1', ts, ts);
  cands = await x20.recoveryCandidates(db, orgId);
  assert.equal(cands.candidates.find(c => c.phone === '966501234567').returned, true);
  const done = await x20.markRecoveryOutcome(db, orgId,
    { event_id: reg.event.id, outcome: 'ordered', order_code: 'X20-TEST-1' });
  assert.equal(done.status, 'ordered');
  assert.equal(done.return_order.total_sar, 40);
});

test('channels: incomplete connection, import with commission + source isolation + dedupe', async () => {
  const { db, orgId, branches } = await fresh();
  const ordersBefore = Number((await db.prepare(
    'SELECT COUNT(*) c FROM orders WHERE org_id=?').get(orgId)).c);
  const imp = await x20.importChannelOrder(db, orgId,
    { channel: 'hungerstation', external_id: 'HS-100', branch_id: branches[0].id,
      total_sar: 100, commission_pct: 15, customer_name: 'عميل قناة',
      items: [{ name: 'ورق عنب', qty: 20 }] });
  assert.equal(imp.duplicate, false);
  assert.equal(imp.commission_sar, 15);
  assert.equal(imp.net_sar, 85);
  assert.equal(imp.source, 'manual_import');

  const dup = await x20.importChannelOrder(db, orgId,
    { channel: 'hungerstation', external_id: 'HS-100', total_sar: 100, commission_pct: 15 });
  assert.equal(dup.duplicate, true, 'same external id never duplicated');

  const noPct = await x20.importChannelOrder(db, orgId,
    { channel: 'keeta', external_id: 'KT-1', total_sar: 50 });
  assert.equal(noPct.commission_sar, null, 'unknown commission not invented');

  const ordersAfter = Number((await db.prepare(
    'SELECT COUNT(*) c FROM orders WHERE org_id=?').get(orgId)).c);
  assert.equal(ordersAfter, ordersBefore, 'channel orders isolated from store orders');

  const model = await x20.channelsModel(db, orgId);
  const hs = model.channels.find(c => c.key === 'hungerstation');
  const kt = model.channels.find(c => c.key === 'keeta');
  for (const ch of [hs, kt]) {
    assert.equal(ch.connection_status, 'incomplete');
    assert.equal(ch.live_sync, false);
    assert.ok(ch.listings.length > 0, 'menu model present per channel');
  }
  assert.equal(hs.orders_summary.count, 1);
  assert.equal(hs.orders_summary.sales_sar, 100);
  assert.equal(hs.orders_summary.commission_sar, 15);
  assert.equal(hs.orders_summary.net_sar, 85);
  assert.equal(hs.recent_orders[0].source, 'manual_import');
  assert.equal(kt.orders_summary.orders_unknown_commission, 1);
  assert.equal(kt.listings_source, 'catalog_not_listed',
    'unlisted channel honestly shows catalog as not-yet-listed');

  const prod = await db.prepare(
    'SELECT id FROM products WHERE org_id=? AND active=1 ORDER BY id').get(orgId);
  await x20.upsertChannelListing(db, orgId,
    { channel: 'keeta', product_id: prod.id, branch_id: branches[0].id,
      price_sar: 12, available: true, commission_pct: 10 });
  const model2 = await x20.channelsModel(db, orgId);
  const kt2 = model2.channels.find(c => c.key === 'keeta');
  assert.equal(kt2.listings_source, 'channel_listings');
  assert.equal(kt2.listings[0].price_sar, 12);
  assert.equal(kt2.listings[0].available, true);
});
