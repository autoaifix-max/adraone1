'use strict';
/* Store incentives: no invented discount; first-order coupon only when the
   owner enables a real approved coupon within the discount cap. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { openDb } = require('../src/db');
const { seed } = require('../src/seed');
const ops = require('../src/ops');
const marketing = require('../src/marketing');
const http = require('http');
const { createHandler } = require('../src/server');

async function fresh() {
  const db = await openDb(':memory:');
  await seed(db);
  const owner = await db.prepare("SELECT * FROM users WHERE role='owner'").get();
  return { db, owner };
}

test('incentives default: free-over-50/reorder/boxes/push on, loyalty off until owner approval, first coupon hidden', async () => {
  const { db, owner } = await fresh();
  const settings = await ops.getSettings(db, owner.org_id);
  const inc = await marketing.storeIncentives(db, owner.org_id, settings);
  assert.equal(inc.enabled, true);
  assert.equal(inc.free_delivery, true);
  assert.equal(inc.free_over_sar, 50);
  assert.equal(inc.quick_reorder, true);
  assert.equal(inc.boxes, true);
  assert.equal(inc.loyalty, false,'loyalty off until owner approves values');
  assert.equal(inc.tracking_push, true);
  assert.equal(inc.card.enabled, true);
  assert.equal(inc.card.cooldown_days, 7);
  assert.equal(inc.first_order_coupon, null, 'no invented first-order discount');
  const catalog = await ops.storeCatalog(db);
  assert.equal(catalog.incentives.free_over_sar, 50);
  assert.equal(catalog.incentives.first_order_coupon, null);
});

test('first-order coupon shows only owner-enabled real coupon within cap; events measured', async () => {
  const { db, owner } = await fresh();
  // Owner approves a campaign -> real coupon FIRST10 10%.
  const camp = await marketing.createCampaign(db, owner, {
    title: 'أول طلب', channel: 'store', audience: 'new_customers',
    coupon_code: 'FIRST10', coupon_kind: 'percent', coupon_value: 10,
    coupon_min_subtotal: 50, coupon_max_uses: 100 });
  await marketing.approveCampaign(db, owner, camp.id);
  let settings = await ops.getSettings(db, owner.org_id);
  assert.equal((await marketing.storeIncentives(db, owner.org_id, settings)).first_order_coupon,
    null, 'coupon exists but incentive not enabled yet');
  // Branch manager cannot change incentive settings.
  const mgr = await db.prepare("SELECT * FROM users WHERE role='branch_manager'").get();
  await assert.rejects(() => ops.setSettings(db, mgr, { incentive_first_order_enabled: '1' }),
    e => e.code === 'FORBIDDEN');
  await ops.setSettings(db, owner, { incentive_first_order_enabled: '1',
    incentive_first_order_coupon_code: 'FIRST10' });
  settings = await ops.getSettings(db, owner.org_id);
  const inc = await marketing.storeIncentives(db, owner.org_id, settings);
  assert.equal(inc.first_order_coupon.code, 'FIRST10');
  assert.match(inc.first_order_coupon.label, /10%/);
  // Over-cap coupon is hidden even if enabled.
  await db.prepare("UPDATE coupons SET value=90 WHERE code='FIRST10'").run();
  assert.equal((await marketing.storeIncentives(db, owner.org_id, settings)).first_order_coupon,
    null, 'over discount cap -> hidden');
  await db.prepare("UPDATE coupons SET value=10 WHERE code='FIRST10'").run();
  // Measurement events.
  await marketing.recordIncentiveEvent(db, owner.org_id,
    { incentive_key: 'first_order_coupon', kind: 'click' });
  await marketing.recordIncentiveEvent(db, owner.org_id,
    { incentive_key: 'first_order_coupon', kind: 'order', order_code: 'D-1', coupon_code: 'FIRST10' });
  await marketing.recordIncentiveEvent(db, owner.org_id,
    { incentive_key: 'encouragement_card', kind: 'dismiss' });
  await assert.rejects(() => marketing.recordIncentiveEvent(db, owner.org_id,
    { incentive_key: 'invented', kind: 'click' }));
  const stats = await marketing.incentiveStats(db, owner, settings);
  assert.equal(stats.stats.first_order_coupon.clicks, 1);
  assert.equal(stats.stats.first_order_coupon.orders, 1);
  assert.equal(stats.stats.encouragement_card.dismissals, 1);
  // Owner can switch everything off.
  await ops.setSettings(db, owner, { store_incentives_enabled: '0' });
  settings = await ops.getSettings(db, owner.org_id);
  assert.equal((await marketing.storeIncentives(db, owner.org_id, settings)).enabled, false);
});

test('incentive HTTP + store/admin UI (strip, dismissible card above bottom nav)', async () => {
  const { db, owner } = await fresh();
  const srv = http.createServer(createHandler({ db, env: {} }));
  await new Promise(r => srv.listen(0, r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const inc = await (await fetch(base + '/api/store/incentives')).json();
    assert.equal(inc.free_over_sar, 50);
    assert.equal(inc.first_order_coupon, null);
    const ev = await fetch(base + '/api/store/incentive-events', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ incentive_key: 'boxes', kind: 'click' }) });
    assert.equal(ev.status, 201);
    const bad = await fetch(base + '/api/store/incentive-events', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ incentive_key: 'nope', kind: 'click' }) });
    assert.ok(bad.status >= 400);
  } finally { srv.close(); }
  const root = path.join(__dirname, '..', 'public');
  const storeHtml = fs.readFileSync(path.join(root, 'store.html'), 'utf8');
  const storeJs = fs.readFileSync(path.join(root, 'store.js'), 'utf8');
  const storeCss = fs.readFileSync(path.join(root, 'store.css'), 'utf8');
  const adminHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
  assert.match(storeHtml, /incentiveStrip/);
  assert.match(storeHtml, /incentiveCard/);
  assert.match(storeJs, /توصيل مجاني لطلب/);
  assert.match(storeJs, /اطلب بثلاث نقرات/);
  assert.match(storeJs, /adra_incentive_dismissed_at/);
  assert.match(storeJs, /incentiveEvent\('encouragement_card','order'/);
  assert.match(storeCss, /\.incentive-card\{[^}]*bottom:calc\(var\(--nav-h\)/,
    'card sits above bottom nav, never covers it');
  assert.match(adminHtml, /حوافز تشجيع الطلب من المتجر/);
  assert.match(adminHtml, /incFirst/);
});
