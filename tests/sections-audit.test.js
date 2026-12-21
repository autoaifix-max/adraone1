'use strict';
/* Sections/icons audit (2026-12-21): owner overview first, duplicate
 * icons merged into main sections (panels/data kept), badges per icon. */
const test = require('node:test'); const assert = require('node:assert');
const fs = require('node:fs'); const path = require('node:path');
const { openDb } = require('../src/db'); const { seed } = require('../src/seed');
const { login } = require('../src/auth'); const mv = require('../src/movement');
const opsPlus = require('../src/ops-plus'); const ownerMod = require('../src/owner');
const apps = require('../src/apps');

test('owner overview: cards, money only from entered financials, decision one, owner only', async () => {
  const db = openDb(':memory:'); await seed(db, process.env, { enforceWorkHours: false });
  const owner = (await login(db, 'admin@durat.local', 'adra-admin-change-me')).user;
  const mgr = (await login(db, 'fakhriyah@durat.local', 'adra-fakhriyah-change-me')).user;
  const b = owner.branches[0]; const today = mv.today();
  const products = await mv.listProducts(db, owner);
  await mv.saveReceiving(db, owner, b.id, today, [{ product_id: products[0].id, received: 50 }]);
  await opsPlus.saveClosingFinancials(db, owner, b.id, today, { cash_sales: 120, card_sales: 80 });
  await opsPlus.addDayExpense(db, owner, b.id, today, { category: 'وقود', amount: 25, reason: 'توصيل', payment_method: 'cash' });
  const ov = await ownerMod.ownerOverview(db, owner);
  assert.equal(ov.money.cash_sar, 120); assert.equal(ov.money.card_sar, 80);
  assert.equal(ov.money.expenses_sar, 25);
  const row = ov.branches.find(x => x.branch_id === b.id);
  assert.equal(row.net_sar, 175); assert.equal(row.financials_entered, true);
  assert.ok(ov.branches.some(x => x.cash_sar === null), 'branch without entry is null, not invented zero');
  for (const key of ['sales', 'orders', 'cash', 'expenses', 'closings', 'not_started', 'waste', 'couriers', 'labs', 'purchases', 'alerts', 'approvals'])
    assert.ok(ov.cards.some(c => c.key === key && c.target), 'card ' + key);
  assert.ok('decision_one' in ov);
  await assert.rejects(() => ownerMod.ownerOverview(db, mgr), /للمالك|للإدارة العليا/);
  const home = await apps.homeSummary(db, owner);
  for (const k of ['overview', 'pos', 'store', 'day', 'warehouse', 'labapp', 'purchases', 'marketing'])
    assert.equal(typeof home.badges[k], 'number', 'badge ' + k);
  await db.close();
});

test('icons audit: overview first, duplicates merged, panels kept reachable', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const tiles = [...html.matchAll(/data-app="([^"]+)"/g)].map(m => m[1]);
  assert.equal(tiles[0], 'overview', 'owner overview is first icon');
  assert.deepEqual(tiles.slice(1, 6), ['pos', 'orders', 'day', 'couriers', 'store']);
  for (const merged of ['factory', 'dash', 'todaynow', 'growth', 'restaurants', 'platform', 'modern', 'chat']) {
    assert.ok(!tiles.includes(merged), merged + ' icon merged away');
    assert.ok(html.includes(`id="tab-${merged}"`), merged + ' panel/data kept');
    assert.ok(html.includes(`data-goto="${merged}"`), merged + ' reachable from main section');
  }
  assert.match(html, /نظرة عامة للمالك/);
  assert.match(html, /id="tab-overview"/);
  const app16 = fs.readFileSync(path.join(__dirname, '..', 'public', 'app16.js'), 'utf8');
  assert.match(app16, /\/api\/owner\/overview/);
  assert.match(app16, /ROLE_SECTIONS/);
});
