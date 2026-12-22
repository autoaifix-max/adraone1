'use strict';
/* Store plus: funnel privacy/rates/suggestion, best sellers, clearer
 * tracking, owner-approved first-order coupon with limits. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { openDb } = require('../src/db');
const { seed } = require('../src/seed');
const ops = require('../src/ops');
const growth = require('../src/growth');
const marketing = require('../src/marketing');
const storePlus = require('../src/store-plus');

async function fresh() {
  const db = await openDb(':memory:');
  await seed(db);
  const owner = await db.prepare("SELECT * FROM users WHERE role='owner'").get();
  const branch = await db.prepare('SELECT * FROM branches WHERE org_id=? ORDER BY id').get(owner.org_id);
  return { db, owner, branch };
}

test('funnel: client events hashed, order events server-only, owner rates + numbered suggestion', async () => {
  const { db, owner, branch } = await fresh();
  for (let i = 0; i < 10; i++)
    await storePlus.recordFunnelEvent(db, owner.org_id,
      { event: 'visit', session_key: 'sess-' + i, branch_id: branch.id, from_client: true });
  for (let i = 0; i < 4; i++)
    await storePlus.recordFunnelEvent(db, owner.org_id,
      { event: 'cart', session_key: 'sess-' + i, cart_value: 40, items_count: 2, from_client: true });
  for (let i = 0; i < 3; i++)
    await storePlus.recordFunnelEvent(db, owner.org_id,
      { event: 'checkout_start', session_key: 'sess-' + i, cart_value: 40, from_client: true });
  await storePlus.recordFunnelEvent(db, owner.org_id,
    { event: 'cart_abandoned', session_key: 'sess-3', reason: 'delivery_fee', cart_value: 40, from_client: true });
  await assert.rejects(() => storePlus.recordFunnelEvent(db, owner.org_id,
    { event: 'order', from_client: true }), /يُسجل من النظام/);
  const row = await db.prepare('SELECT * FROM store_funnel_events LIMIT 1').get();
  assert.ok(row.session_hash && !String(row.session_hash).includes('sess-'), 'session hashed');
  assert.equal(row.phone, undefined, 'no phone column stored');
  const mgr = await db.prepare("SELECT * FROM users WHERE role='branch_manager'").get();
  await assert.rejects(() => storePlus.funnelReport(db, mgr), e => e.code === 'FORBIDDEN');
  const rep = await storePlus.funnelReport(db, owner, 7);
  assert.equal(rep.counts.visit, 10);
  assert.equal(rep.rates.visit_to_cart_pct, 40);
  assert.equal(rep.reasons[0].reason, 'delivery_fee');
  assert.ok(rep.suggestion && rep.suggestion.text.includes('40%'), 'numbered suggestion');
});

test('best sellers from real orders + clearer tracking fields', async () => {
  const { db, owner, branch } = await fresh();
  const prod = await db.prepare(
    "SELECT * FROM products WHERE org_id=? AND reference_price IS NOT NULL ORDER BY id").get(owner.org_id);
  const order = await ops.createOrder(db, { branch_id: branch.id, customer_name: 'عميل',
    customer_phone: '0500000001', fulfillment: 'pickup', channel: 'store',
    at: new Date().toISOString().slice(0,10)+'T09:00:00Z',
    items: [{ product_id: prod.id, qty: Math.max(5, prod.min_qty || 1) }] });
  const catalog = await ops.storeCatalog(db);
  const p = catalog.products.find(x => x.id === prod.id);
  assert.equal(p.best_seller_rank, null, 'below trust threshold 5 orders');
  assert.equal(p.best_seller_orders_28d, 1);
  assert.ok(p.best_seller_qty_28d >= 5);
  const track = await ops.trackOrder(db, order.code, order.tracking_token);
  assert.ok(Array.isArray(track.tracking_steps) && track.tracking_steps.length === 6);
  assert.ok(track.next_step_ar && track.map_note && track.refresh_seconds === 30);
  const rep = await storePlus.funnelReport(db, owner, 7);
  assert.equal(rep.counts.order, 1, 'store order counted server-side');
});

test('first-order coupon: owner approval with cap/duration/uses, new phone only, hidden when off', async () => {
  const { db, owner, branch } = await fresh();
  const mgr = await db.prepare("SELECT * FROM users WHERE role='branch_manager'").get();
  await assert.rejects(() => storePlus.approveFirstOrderCoupon(db, mgr,
    { code: 'FIRST10', kind: 'percent', value: 10, days: 30, max_uses: 50 }),
    e => e.code === 'FORBIDDEN');
  const st0 = await ops.getSettings(db, owner.org_id);
  await assert.rejects(() => storePlus.approveFirstOrderCoupon(db, owner,
    { code: 'FIRST10', kind: 'percent', value: 99, days: 30, max_uses: 50 }, st0),
    /حد التسويق/);
  const r = await storePlus.approveFirstOrderCoupon(db, owner,
    { code: 'FIRST10', kind: 'percent', value: 10, days: 30, max_uses: 50,
      min_subtotal: 30, enabled: true }, await ops.getSettings(db, owner.org_id));
  assert.equal(r.enabled, true);
  assert.ok(r.expires_at > new Date().toISOString());
  const settings = await ops.getSettings(db, owner.org_id);
  const inc = await marketing.storeIncentives(db, owner.org_id, settings);
  assert.equal(inc.first_order_coupon.code, 'FIRST10');
  assert.equal(inc.first_order_coupon.max_uses, 50);
  assert.equal(inc.first_order_coupon.first_order_only, true);
  // New phone validates; after a real order the same phone is rejected.
  const v = await growth.validateCoupon(db, owner.org_id, 'FIRST10', 100, '0500000002');
  assert.equal(v.discount, 10);
  const prod = await db.prepare(
    "SELECT * FROM products WHERE org_id=? AND reference_price>=30 ORDER BY reference_price").get(owner.org_id);
  await ops.createOrder(db, { branch_id: branch.id, customer_name: 'عميل',
    customer_phone: '0500000002', fulfillment: 'pickup', channel: 'store',
    at: new Date().toISOString().slice(0,10)+'T09:00:00Z', items: [{ product_id: prod.id, qty: 1 }] });
  await assert.rejects(() => growth.validateCoupon(db, owner.org_id, 'FIRST10', 100, '0500000002'),
    /الجدد فقط/);
  // Owner disables: hidden + coupon inactive.
  await storePlus.approveFirstOrderCoupon(db, owner,
    { code: 'FIRST10', kind: 'percent', value: 10, days: 30, max_uses: 50, enabled: false },
    await ops.getSettings(db, owner.org_id));
  const inc2 = await marketing.storeIncentives(db, owner.org_id,
    await ops.getSettings(db, owner.org_id));
  assert.equal(inc2.first_order_coupon, null);
});

test('store UI: occasion boxes, best-seller chip, funnel + abandon reason, 2-col kept', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'store.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'store.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'store.css'), 'utf8');
  assert.match(js, /funnel-events/);
  assert.match(js, /cart_abandoned/);
  assert.match(js, /الأكثر مبيعاً|best_seller/);
  assert.match(html + js, /مناسبات|ضيوف/);
  assert.match(css, /grid-template-columns:\s*repeat\(2/);
  assert.match(html, /storeBottomNav/);
  assert.match(html, /storeBackBtn/);
});
