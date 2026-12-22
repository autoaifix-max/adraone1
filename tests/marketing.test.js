'use strict';
const test = require('node:test'); const assert = require('node:assert');
const fs = require('node:fs'); const path = require('node:path'); const http = require('node:http');
const { openDb } = require('../src/db'); const { seed } = require('../src/seed');
const { login } = require('../src/auth'); const mv = require('../src/movement');
const ops = require('../src/ops'); const marketing = require('../src/marketing');
const { createHandler } = require('../src/server');

let seq = 0;
async function fixture() {
  const db = openDb(':memory:'); await seed(db, process.env, { enforceWorkHours: false });
  const owner = (await login(db, 'admin@durat.local', 'adra-admin-change-me')).user;
  const mgr = (await login(db, 'fakhriyah@durat.local', 'adra-fakhriyah-change-me')).user;
  const products = await mv.listProducts(db, owner);
  const settings = await ops.getSettings(db, owner.org_id);
  return { db, owner, mgr, branches: owner.branches, settings,
    byName: n => products.find(p => p.name === n) };
}
async function addCustomer(db, orgId, phone, { marketingConsent = 1, whatsappConsent = 1 } = {}) {
  const id = Number((await db.prepare(
    `INSERT INTO customers(org_id,phone,name,points_balance,created_at,updated_at,marketing_consent,whatsapp_consent)
     VALUES(?,?,?,0,?,?,?,?,?)`.replace(',?,?,?,?,?)', ',?,?,?,?)'))
    .run(orgId, phone, 'عميل ' + phone.slice(-4), new Date().toISOString(),
      new Date().toISOString(), marketingConsent, whatsappConsent)).lastInsertRowid);
  return db.prepare('SELECT * FROM customers WHERE id=?').get(id);
}
async function addOrder(db, owner, { customer, branch, daysAgo = 1, total = 60,
  items = [], status = 'delivered', coupon = null, discount = 0 }) {
  seq++;
  const at = new Date(Date.now() - daysAgo * 864e5).toISOString();
  const id = Number((await db.prepare(
    `INSERT INTO orders(org_id,branch_id,code,channel,customer_name,customer_phone,status,
     total_sar,total_complete,tracking_token,delivery_code,created_at,updated_at,delivered_at,
     subtotal_sar,discount_sar,coupon_code,customer_id,fulfillment)
     VALUES(?,?,?,'store',?,?,?,?,1,?,?,?,?,?,?,?,?,?,'delivery')`)
    .run(owner.org_id, branch.id, 'MK-' + seq, customer.name, customer.phone, status,
      total, 'tok' + seq, '1234', at, at, status === 'delivered' ? at : null,
      total + discount, discount, coupon, customer.id)).lastInsertRowid);
  for (const [product, qty] of items)
    await db.prepare(
      'INSERT INTO order_items(order_id,product_id,product_name,unit,qty,unit_price) VALUES(?,?,?,?,?,?)')
      .run(id, product.id, product.name, product.unit, qty, product.reference_price);
  return id;
}

test('campaign: draft has no coupon, owner approval creates it, dispatch is consent/opt-out/cap bound', async () => {
  const { db, owner, mgr, branches, settings, byName } = await fixture();
  const c1 = await addCustomer(db, owner.org_id, '966500000101');
  const c2 = await addCustomer(db, owner.org_id, '966500000102');
  await addCustomer(db, owner.org_id, '966500000103', { marketingConsent: 0, whatsappConsent: 0 });
  await addOrder(db, owner, { customer: c1, branch: branches[0], total: 80,
    items: [[byName('بوكس العائلة المشكل'), 1]] });
  await marketing.recordOptout(db, owner, { phone: c2.phone, channel: 'all' });

  const preview = await marketing.audiencePreview(db, owner,
    { audience: 'all_consented', channel: 'whatsapp' });
  assert.equal(preview.count, 1, 'only consented, non-opted-out customer');

  const camp = await marketing.createCampaign(db, mgr, {
    title: 'بوكس نهاية الأسبوع', channel: 'whatsapp', audience: 'all_consented',
    branch_id: branches[0].id, product_id: byName('بوكس العائلة المشكل').id,
    goal: 'رفع طلبات الجمعة', budget_sar: 50, max_messages: 10,
    coupon_code: 'WEEKEND10', coupon_kind: 'percent', coupon_value: 10,
    coupon_min_subtotal: 50, coupon_max_uses: 20 }, settings);
  assert.equal(camp.status, 'draft');
  assert.match(camp.copy_text, /WEEKEND10/);
  assert.match(camp.copy_text, /adraone\.vercel\.app\/store/);
  assert.equal(await db.prepare("SELECT id FROM coupons WHERE code='WEEKEND10'").get(),
    undefined, 'no discount exists before owner approval');
  await assert.rejects(() => marketing.dispatchCampaign(db, owner, camp.id, {},
    { settings, whatsappStatus: ops.whatsappStatus }), /اعتماد الإدارة/);
  await assert.rejects(() => marketing.approveCampaign(db, mgr, camp.id, settings), e => e.code === 'FORBIDDEN');
  await assert.rejects(() => marketing.createCampaign(db, owner, {
    title: 'خصم مفرط', coupon_code: 'BIG50', coupon_kind: 'percent', coupon_value: 50 }, settings),
    /يتجاوز الحد/);

  const approved = await marketing.approveCampaign(db, owner, camp.id, settings);
  assert.equal(approved.status, 'approved');
  assert.ok(await db.prepare("SELECT id FROM coupons WHERE code='WEEKEND10' AND active=1").get(),
    'coupon created only on approval');
  assert.ok(approved.baseline && approved.baseline.source.includes('طلبات فعلية'));

  const dispatched = await marketing.dispatchCampaign(db, owner, camp.id,
    { confirm_send: true }, { settings, env: {}, whatsappSend: ops.whatsappSend,
      whatsappStatus: ops.whatsappStatus });
  assert.equal(dispatched.sent, 0, 'official WhatsApp not configured: nothing faked as sent');
  assert.equal(dispatched.queued_manual, 1);
  assert.match(dispatched.recipients[0].whatsapp_link, /wa\.me\/966500000101/);
  const again = await marketing.dispatchCampaign(db, owner, camp.id, {},
    { settings, env: {}, whatsappStatus: ops.whatsappStatus });
  assert.equal(again.queued_manual, 0, 'duplicate dispatch is deduped');
  assert.equal(again.skipped_duplicates, 1);

  await addOrder(db, owner, { customer: c1, branch: branches[0], daysAgo: 0,
    total: 72, coupon: 'WEEKEND10', discount: 8, items: [[byName('بوكس العائلة المشكل'), 1]] });
  await assert.rejects(() => marketing.recordCampaignSpend(db, owner, camp.id,
    { spent_sar: 60 }, settings), /يتجاوز ميزانية/);
  await marketing.recordCampaignSpend(db, owner, camp.id, { spent_sar: 20 }, settings);
  const results = await marketing.campaignResults(db, owner, camp.id, settings);
  assert.equal(results.orders, 1);
  assert.equal(results.sales_sar, 72);
  assert.equal(results.cost_per_order_sar, 20);
  assert.ok(results.before && results.after, 'before/after measurement present');
  await db.close();
});

test('automations: draft does not run, approved runs with consent/cooldown/monthly caps', async () => {
  const { db, owner, branches, settings, byName } = await fixture();
  const once = await addCustomer(db, owner.org_id, '966500000201');
  await addOrder(db, owner, { customer: once, branch: branches[0], daysAgo: 5, total: 40,
    items: [[byName('كبة'), 5]] });
  const auto = await marketing.createAutomation(db, owner,
    { trigger_key: 'second_order', channel: 'whatsapp', delay_days: 3,
      cooldown_days: 14, monthly_limit: 10, max_per_customer: 3 }, settings);
  assert.equal(auto.status, 'draft');
  let run = await marketing.runAutomations(db, owner, {},
    { settings, env: {}, whatsappStatus: ops.whatsappStatus });
  assert.equal(run.ran, 0, 'draft automation never runs');
  await marketing.automationAction(db, owner, auto.id, 'approve', settings);
  run = await marketing.runAutomations(db, owner, {},
    { settings, env: {}, whatsappSend: ops.whatsappSend, whatsappStatus: ops.whatsappStatus });
  assert.equal(run.results[0].sent, 0, 'no official WhatsApp: manual queue only');
  assert.equal(run.results[0].queued_manual, 1);
  run = await marketing.runAutomations(db, owner, {},
    { settings, env: {}, whatsappStatus: ops.whatsappStatus });
  assert.equal(run.results[0].queued_manual, 0, 'cooldown/dedupe blocks repeat');
  assert.ok(run.results[0].skipped >= 1);
  await marketing.automationAction(db, owner, auto.id, 'pause', settings);
  run = await marketing.runAutomations(db, owner, {},
    { settings, env: {}, whatsappStatus: ops.whatsappStatus });
  assert.equal(run.ran, 0, 'paused automation does not run');
  await db.close();
});

test('birthday/occasion + abandoned cart automations need consent data', async () => {
  const { db, owner, branches, settings, byName } = await fixture();
  const c = await addCustomer(db, owner.org_id, '966500000301');
  await addOrder(db, owner, { customer: c, branch: branches[0], daysAgo: 2, total: 55,
    items: [[byName('بوكس العائلة المشكل'), 1]] });
  await assert.rejects(() => marketing.setCustomerOccasion(db, owner,
    { phone: c.phone, birthday_md: '12-21', consent: false }), /موافقة/);
  await marketing.setCustomerOccasion(db, owner,
    { phone: c.phone, birthday_md: '12-21', consent: true });
  const bday = await marketing.createAutomation(db, owner,
    { trigger_key: 'birthday', channel: 'whatsapp' }, settings);
  await marketing.automationAction(db, owner, bday.id, 'approve', settings);
  // 2026-12-21 09:00 UTC = 12:00 Riyadh, month-day 12-21.
  const run = await marketing.runAutomations(db, owner,
    { at: '2026-12-21T09:00:00.000Z' },
    { settings, env: {}, whatsappStatus: ops.whatsappStatus });
  const row = run.results.find(r => r.automation_id === bday.id);
  assert.equal(row.candidates, 1);
  assert.equal(row.queued_manual, 1);

  await db.prepare(
    `INSERT INTO abandoned_carts(org_id,branch_id,phone,customer_name,source,items_json,total_sar,consent,status,created_at,updated_at)
     VALUES(?,?,?,?, 'store','[]',45,1,'open',?,?)`)
    .run(owner.org_id, branches[0].id, c.phone, c.name,
      new Date().toISOString(), new Date().toISOString());
  const cartAuto = await marketing.createAutomation(db, owner,
    { trigger_key: 'abandoned_cart', channel: 'whatsapp', cooldown_days: 0 }, settings);
  await marketing.automationAction(db, owner, cartAuto.id, 'approve', settings);
  const run2 = await marketing.runAutomations(db, owner, { automation_id: cartAuto.id },
    { settings, env: {}, whatsappStatus: ops.whatsappStatus });
  assert.equal(run2.results[0].queued_manual, 1);
  await db.close();
});

test('suggestions come from real orders; approval makes a draft campaign only', async () => {
  const { db, owner, mgr, branches, settings, byName } = await fixture();
  const empty = await marketing.suggestions(db, owner, settings);
  assert.equal(empty.suggestions.length, 0);
  assert.match(empty.note, /غير كافية/);
  const customers = [];
  for (let i = 0; i < 6; i++)
    customers.push(await addCustomer(db, owner.org_id, '96650000040' + i));
  // Fast product + baskets just below free-delivery 50 + branch gap + repeat.
  for (let i = 0; i < 6; i++)
    await addOrder(db, owner, { customer: customers[i], branch: branches[0],
      daysAgo: 1 + i, total: 45, items: [[byName('بوكس ورق عنب 40 حبة'), 1]] });
  await addOrder(db, owner, { customer: customers[0], branch: branches[0],
    daysAgo: 1, total: 45, items: [[byName('بوكس ورق عنب 40 حبة'), 1]] });
  const sugg = await marketing.suggestions(db, owner, settings);
  const kinds = sugg.suggestions.map(s => s.kind);
  assert.ok(kinds.includes('fast_product'), kinds.join(','));
  assert.ok(kinds.includes('slow_product'), kinds.join(','));
  assert.ok(kinds.includes('avg_basket'), kinds.join(','));
  assert.ok(kinds.includes('reorder'), kinds.join(','));
  for (const s of sugg.suggestions) {
    assert.ok(s.source_metric && s.source_metric.value !== undefined, s.key);
    assert.ok(s.step && s.measurement, s.key);
  }
  const target = sugg.suggestions.find(s => s.kind === 'avg_basket');
  await assert.rejects(() => marketing.approveSuggestion(db, mgr, target.key, settings),
    e => e.code === 'FORBIDDEN');
  const approved = await marketing.approveSuggestion(db, owner, target.key, settings);
  assert.equal(approved.campaign.status, 'draft');
  assert.equal(await db.prepare('SELECT id FROM coupons WHERE code=?')
    .get(target.coupon.code), undefined, 'suggested coupon inactive until campaign approval');
  await db.close();
});

test('inbound WhatsApp opt-out and HTTP surface (auth, UI tile/tab)', async () => {
  const { db, owner, settings } = await fixture();
  const c = await addCustomer(db, owner.org_id, '966500000501');
  const payload = { entry: [{ changes: [{ value: { messages: [
    { from: '966500000501', text: { body: 'إيقاف' } }] } }] }] };
  const r = await marketing.handleInboundOptouts(db, payload);
  assert.equal(r.recorded, 1);
  const preview = await marketing.audiencePreview(db, owner,
    { audience: 'all_consented', channel: 'whatsapp' });
  assert.equal(preview.count, 0, 'opted-out customer excluded everywhere');
  assert.ok(c.id);

  const handler = createHandler({ db, env: {} });
  const server = http.createServer(handler);
  await new Promise(res => server.listen(0, res));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const unauth = await fetch(base + '/api/marketing/overview');
    assert.equal(unauth.status, 401);
    const loginRes = await fetch(base + '/api/login', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@durat.local', password: 'adra-admin-change-me' }) })
      .then(x => x.json());
    const overview = await fetch(base + '/api/marketing/overview',
      { headers: { Authorization: 'Bearer ' + loginRes.token } }).then(x => x.json());
    assert.ok(Array.isArray(overview.campaigns));
    assert.ok(overview.templates.length >= 7, 'automation templates present');
    assert.equal(overview.official_whatsapp_configured, false);
    const html = await fetch(base + '/').then(x => x.text());
    assert.match(html, /data-tab="marketing"/);
    assert.match(html, /data-app="marketing"/);
    assert.match(html, /id="tab-marketing"/);
    assert.match(html, /app13\.js/);
    const js = await fetch(base + '/app13.js').then(x => x.text());
    assert.match(js, /loadMarketing/);
  } finally { server.close(); }
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.match(indexHtml, /التسويق الإلكتروني/);
  assert.ok(settings);
  await db.close();
});
