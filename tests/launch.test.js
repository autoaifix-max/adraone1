'use strict';
/* Launch batch backend: first-day, WhatsApp readiness, Haseem draft,
 * trial clients, product images, Moyasar readiness, weekly, Drive backup,
 * morning. No external sending: Drive is a mock fetch, payment is local. */
const test = require('node:test'); const assert = require('node:assert');
const http = require('node:http');
const { openDb, SQLITE_SCHEMA, POSTGRES_SCHEMA } = require('../src/db');
const { seed } = require('../src/seed');
const { login } = require('../src/auth');
const mv = require('../src/movement');
const ops = require('../src/ops');
const ai = require('../src/ai');
const smart = require('../src/smart');
const modern = require('../src/modern');
const restaurant = require('../src/restaurant');
const delivery = require('../src/delivery');
const launch = require('../src/launch');
const { createHandler } = require('../src/server');

async function fixture() {
  const db = openDb(':memory:'); await seed(db, process.env, { enforceWorkHours: false });
  const owner = (await login(db, 'admin@durat.local', 'adra-admin-change-me')).user;
  const mgr = (await login(db, 'fakhriyah@durat.local', 'adra-fakhriyah-change-me')).user;
  return { db, owner, mgr };
}
const product = (db, orgId, name) => db.prepare('SELECT * FROM products WHERE org_id=? AND name=?').get(orgId, name);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

test('launch schema: trial/product-image tables in SQLite + Postgres', () => {
  for (const schema of [SQLITE_SCHEMA, POSTGRES_SCHEMA]) {
    assert.match(schema, /CREATE TABLE IF NOT EXISTS trial_clients/);
    assert.match(schema, /CREATE TABLE IF NOT EXISTS trial_followups/);
    assert.match(schema, /CREATE TABLE IF NOT EXISTS product_images/);
    assert.match(schema, /UNIQUE\(org_id,product_id\)/);
  }
  assert.match(SQLITE_SCHEMA, /data BLOB NOT NULL/);
  assert.match(POSTGRES_SCHEMA, /data BYTEA NOT NULL/);
});

test('launch first-day: one branch checklist, courier link, Groq, costs x/y, owner confirm', async () => {
  const { db, owner, mgr } = await fixture();
  const branch = owner.branches[0];
  let view = await launch.firstDay(db, owner, { branch_id: branch.id, env: {} });
  assert.equal(view.branch.id, branch.id);
  assert.equal(view.score.total, 7);
  assert.equal(view.items.find(i => i.key === 'store_confirmed').done, false);
  assert.equal(view.items.find(i => i.key === 'delivery_fees').done, true); // approved 2026-12-20
  assert.equal(view.items.find(i => i.key === 'branch_coordinates').done, true);
  assert.match(view.items.find(i => i.key === 'product_costs').detail, /0 من 22/);
  assert.ok(view.links.store === '/store' && view.actual.active_products === 22);
  await assert.rejects(() => launch.firstDay(db, mgr, { branch_id: branch.id, env: {} }), /عليا/);
  await assert.rejects(() => launch.firstDay(db, owner, { branch_id: 99999, env: {} }), /فرع غير موجود/);

  // Courier profile without login/branch is honestly pending, then ready.
  const profile = await delivery.createCourierProfile(db, owner,
    { name: 'مندوب إطلاق', phone: '966500000777', branch_ids: [branch.id] });
  view = await launch.firstDay(db, owner, { branch_id: branch.id, env: {} });
  assert.equal(view.items.find(i => i.key === 'courier_accounts').done, false);
  assert.match(view.couriers[0].note, /بلا حساب دخول/);
  const account = await ops.createCourier(db, owner, { name: 'مندوب إطلاق',
    email: 'courier-launch@durat.local', password: 'courier-launch-pass-1',
    phone: '966500000777', branch_ids: [branch.id] });
  await db.prepare('UPDATE courier_profiles SET user_id=?,branch_ids_json=? WHERE id=?')
    .run(account.id, JSON.stringify([branch.id]), profile.id);
  view = await launch.firstDay(db, owner, { branch_id: branch.id, env: {} });
  assert.equal(view.items.find(i => i.key === 'courier_accounts').done, true);
  assert.equal(view.couriers[0].ready_for_branch, true);

  // Groq readiness from preset + env key presence only.
  await ai.applyGroqFreePreset(db, owner, {});
  view = await launch.firstDay(db, owner, { branch_id: branch.id, env: {} });
  assert.equal(view.items.find(i => i.key === 'groq').done, false);
  view = await launch.firstDay(db, owner, { branch_id: branch.id, env: { ADRA_AI_API_KEY: 'fake-groq-key' } });
  assert.equal(view.items.find(i => i.key === 'groq').done, true);
  assert.ok(!JSON.stringify(view).includes('fake-groq-key'));

  // Costs: one manual product cost + one complete recipe = 2 of 20.
  const kubba = await product(db, owner.org_id, 'كبة');
  const classic = await product(db, owner.org_id, 'ورق عنب كلاسيك');
  await smart.setProductCost(db, owner, { product_id: kubba.id, unit_cost: 0.8, packaging_cost: 0.1 });
  const ing = await modern.upsertIngredient(db, owner, { name: 'لحم إطلاق', unit: 'كجم', unit_cost: 40 });
  await modern.setRecipe(db, owner, { product_id: classic.id, lines: [{ ingredient_id: ing.id, qty: 0.01 }] });
  view = await launch.firstDay(db, owner, { branch_id: branch.id, env: {} });
  assert.equal(view.costs.complete, 2); assert.equal(view.costs.total, 22);
  assert.match(view.items.find(i => i.key === 'product_costs').detail, /2 من 22/);

  // Confirm: owner only, explicit true, per branch.
  await assert.rejects(() => launch.confirmFirstDayStore(db, mgr,
    { branch_id: branch.id, store_confirmed: true }, {}), /عليا/);
  await assert.rejects(() => launch.confirmFirstDayStore(db, owner,
    { branch_id: branch.id, store_confirmed: false }, {}), /store_confirmed/);
  const confirmed = await launch.confirmFirstDayStore(db, owner,
    { branch_id: branch.id, store_confirmed: true }, {});
  assert.equal(confirmed.items.find(i => i.key === 'store_confirmed').done, true);
  const other = await launch.firstDay(db, owner, { branch_id: owner.branches[1].id, env: {} });
  assert.equal(other.items.find(i => i.key === 'store_confirmed').done, false);
  const setting = await db.prepare("SELECT value FROM settings WHERE org_id=? AND key='first_day_store_confirmed_at'")
    .get(owner.org_id);
  assert.ok(JSON.parse(setting.value)[branch.id]);
  await db.close();
});

test('launch WhatsApp + payment + backup: readiness honest, no sending/charge, Drive mock only', async () => {
  const { db, owner } = await fixture();
  const wa = await launch.whatsappLaunch(db, owner, {});
  assert.equal(wa.official.configured, false);
  assert.equal(wa.official.sending_here, false);
  assert.equal(wa.official.live_activation, false);
  assert.equal(wa.templates.length, 3);
  assert.equal(wa.usage.monthly_limit, 100);
  assert.ok(wa.coexistence_steps.some(s => /Embedded Signup/.test(s) && /coexistence/.test(s)));
  assert.ok(wa.coexistence_steps.some(s => /WHATSAPP_TOKEN/.test(s)
    && /WHATSAPP_PHONE_NUMBER_ID/.test(s) && /WHATSAPP_VERIFY_TOKEN/.test(s)));
  const waConfigured = await launch.whatsappLaunch(db, owner,
    { WHATSAPP_TOKEN: 'tok', WHATSAPP_PHONE_NUMBER_ID: '123', WHATSAPP_VERIFY_TOKEN: 'verify' });
  assert.equal(waConfigured.official.configured, true);
  assert.equal(waConfigured.official.live_activation, false); // not verified live
  assert.ok(!JSON.stringify(waConfigured).includes('"tok"'));

  const pay0 = await launch.paymentReadiness(db, owner, {});
  assert.equal(pay0.ready, false); assert.equal(pay0.mode, null);
  assert.match(pay0.label, /غير مفعّل/);
  await ops.setSettings(db, owner, { payment_enabled: '1', payment_provider: 'moyasar' });
  const env = { ADRA_PAYMENT_SECRET_KEY: 'sk_test_topsecretvalue',
    ADRA_PAYMENT_PUBLIC_KEY: 'pk_test_publicvalue', ADRA_PAYMENT_WEBHOOK_SECRET: 'wh-secret-value' };
  const pay = await launch.paymentReadiness(db, owner, env);
  assert.equal(pay.ready, true); assert.equal(pay.mode, 'test');
  assert.equal(pay.has_webhook_secret, true);
  assert.ok(!JSON.stringify(pay).includes('topsecretvalue'));
  assert.ok(!JSON.stringify(pay).includes('wh-secret-value'));
  const mismatch = await launch.paymentReadiness(db, owner,
    { ...env, ADRA_PAYMENT_PUBLIC_KEY: 'pk_live_publicvalue' });
  assert.equal(mismatch.ready, false); assert.equal(mismatch.mode_mismatch, true);
  const tested = await launch.paymentTest(db, owner, env);
  assert.equal(tested.charged, false); assert.equal(tested.payment_created, false);
  assert.equal(tested.external_call, false);
  assert.equal(Number((await db.prepare('SELECT COUNT(*) c FROM payment_attempts').get()).c), 0);

  const status = await launch.backupExternalStatus(db, owner, {});
  assert.equal(status.configured, false);
  assert.ok(status.steps.some(s => /ADRA_DRIVE_ACCESS_TOKEN/.test(s)));
  const noDrive = await launch.backupExternalRun(db, owner, { env: {} });
  assert.equal(noDrive.uploaded, false); assert.equal(noDrive.reason, 'drive_not_configured');
  assert.ok(noDrive.backup_job_id && noDrive.download_path);
  let seen = null;
  const uploaded = await launch.backupExternalRun(db, owner, {
    env: { ADRA_DRIVE_ACCESS_TOKEN: 'drive-token-value', ADRA_DRIVE_FOLDER_ID: 'folder-123' },
    fetchImpl: async (url, opts) => { seen = { url, opts };
      return { ok: true, status: 200, json: async () => ({ id: 'drive-file-1', name: 'x.json' }) }; } });
  assert.equal(uploaded.uploaded, true); assert.equal(uploaded.drive_file_id, 'drive-file-1');
  assert.match(seen.url, /googleapis\.com\/upload\/drive\/v3\/files/);
  assert.equal(seen.opts.headers.Authorization, 'Bearer drive-token-value');
  assert.ok(seen.opts.body.toString().includes('folder-123'));
  assert.ok(!JSON.stringify(uploaded).includes('drive-token-value'));
  const failed = await launch.backupExternalRun(db, owner, {
    env: { ADRA_DRIVE_ACCESS_TOKEN: 'bad', ADRA_DRIVE_FOLDER_ID: 'folder-123' },
    fetchImpl: async () => ({ ok: false, status: 401,
      json: async () => ({ error: { message: 'invalid credentials' } }) }) });
  assert.equal(failed.uploaded, false); assert.match(failed.error, /401/);
  const after = await launch.backupExternalStatus(db, owner, {});
  assert.ok(after.last_backup_job && after.last_external_run);
  await db.close();
});

test('launch Haseem: Durat hard-blocked 403, new client draft invoices+journal balanced, no sending', async () => {
  const { db, owner } = await fixture();
  await assert.rejects(() => launch.haseemDraft(db, owner,
    { env: { ADRA_INTEGRATION_HASEEM_API_KEY: 'k' } }),
    e => e.code === 'FORBIDDEN' && /محظورة برمجياً/.test(e.message));
  assert.ok(modern.INTEGRATION_CATALOG.some(c => c.kind === 'accounting' && c.provider === 'haseem'));
  const duratBoard = await modern.integrationsBoard(db, owner, {});
  assert.equal(duratBoard.rows.find(r => r.provider === 'haseem').status, 'blocked_durat');

  const brief = 'اسم المطعم: برجر حسيم\nالنشاط: برجر\nالمدينة: بريدة\nالفروع: الرئيسي\nواتساب: 966511111111\nبرجر لحم - 28 ريال';
  const draft = await restaurant.analyzeBrief(db, owner, brief, { env: {} });
  const created = await restaurant.approveDraft(db, owner, draft.id);
  const switched = (await restaurant.switchRestaurant(db, owner, created.org_id)).user;
  const catalog = await ops.storeCatalog(db, created.slug);
  const burger = catalog.products.find(p => p.name.includes('لحم'));
  const order = await ops.createOrder(db, { org_id: created.org_id, branch_id: catalog.branches[0].id,
    customer_name: 'عميل حسيم', customer_phone: '0500000099', items: [{ product_id: burger.id, qty: 2 }] });
  for (const status of ['confirmed', 'preparing', 'ready', 'delivered'])
    await ops.transitionOrder(db, switched, order.id, { status });
  await db.prepare(`INSERT INTO pos_sales(org_id,branch_id,code,sale_date,payment_method,total_sar,created_by,created_at)
      VALUES(?,?,?,?,?,?,?,?)`)
    .run(created.org_id, catalog.branches[0].id, 'POS-HASEEM-1', mv.today(), 'card', 28, switched.id, new Date().toISOString());
  const sale = await db.prepare("SELECT id FROM pos_sales WHERE code='POS-HASEEM-1'").get();
  await db.prepare(`INSERT INTO pos_sale_items(sale_id,product_id,product_name,unit,qty,unit_price) VALUES(?,?,?,?,?,?)`)
    .run(sale.id, burger.id, burger.name, burger.unit, 1, 28);
  await ops.setSettings(db, switched, { haseem_enabled: '1', integrations_enabled: '1' });

  const result = await launch.haseemDraft(db, switched,
    { from: mv.today(), to: mv.today(), env: { ADRA_INTEGRATION_HASEEM_API_KEY: 'haseem-secret-value' } });
  assert.equal(result.connection.has_api_key, true);
  assert.equal(result.connection.enabled_setting, true);
  assert.equal(result.connection.active, false);
  assert.equal(result.connection.sending, false);
  assert.match(result.connection.label, /غير مفعّل/);
  assert.ok(!JSON.stringify(result).includes('haseem-secret-value'));
  assert.equal(result.totals.invoices, 2);
  assert.equal(result.totals.total_sar, 84);
  assert.equal(result.totals.journal_balanced, true);
  assert.equal(result.totals.journal_debit_sar, result.totals.journal_credit_sar);
  assert.ok(result.invoices.every(i => i.status === 'draft' && i.sent === false));
  await db.close();
});

test('launch trial clients: 14-day model, plans, blocker list, followups, owner + org isolation', async () => {
  const { db, owner, mgr } = await fixture();
  await assert.rejects(() => launch.createTrialClient(db, mgr, { restaurant_name: 'x' }), /عليا/);
  await assert.rejects(() => launch.createTrialClient(db, owner,
    { restaurant_name: 'x', stage: 'bogus' }), /مرحلة/);
  await assert.rejects(() => launch.createTrialClient(db, owner,
    { restaurant_name: 'x', payment_blocker: 'bogus' }), /عائق/);
  await assert.rejects(() => launch.createTrialClient(db, owner,
    { restaurant_name: 'x', contact_phone: '123' }), /رقم تواصل/);
  const client = await launch.createTrialClient(db, owner, {
    restaurant_name: 'مطعم التجربة', activity: 'برجر', city: 'عنيزة',
    contact_name: 'أبو فلان', contact_phone: '966500000111', plan_price_sar: 149,
    stage: 'trial_active', payment_blocker: 'price', note: 'يهتم بالمتجر',
    next_followup_at: mv.today() });
  assert.equal(client.plan_code, 'starter'); assert.equal(client.plan_price_sar, 149);
  assert.equal(client.trial_days, 14);
  assert.equal(client.trial_ends_at, ops.addDays(client.trial_start_date, 14));
  let list = await launch.listTrialClients(db, owner);
  assert.equal(list.rows.length, 1); assert.equal(list.summary.due_followups, 1);
  assert.deepEqual(list.plans.map(p => p.price_sar_monthly), [149, 299, 599]);
  assert.match(list.note, /لا تواصل خارجي/);
  const followed = await launch.followupTrialClient(db, owner, client.id, {
    note: 'طلب فاتورة قبل الدفع', stage: 'trial_ending', payment_blocker: 'needs_invoice',
    next_followup_at: ops.addDays(mv.today(), 2) });
  assert.equal(followed.stage, 'trial_ending');
  assert.equal(followed.payment_blocker, 'needs_invoice');
  assert.equal(followed.followups.length, 1);
  await assert.rejects(() => launch.followupTrialClient(db, owner, 99999, { note: 'x' }), /غير موجود/);
  // Org isolation: a switched new restaurant sees none of Durat's trial clients.
  const brief = 'اسم المطعم: عزل تجريبي\nالنشاط: قهوة\nالمدينة: الرس\nالفروع: الرئيسي\nواتساب: 966511111112\nقهوة - 10 ريال';
  const created = await restaurant.approveDraft(db, owner,
    (await restaurant.analyzeBrief(db, owner, brief, { env: {} })).id);
  const switched = (await restaurant.switchRestaurant(db, owner, created.org_id)).user;
  list = await launch.listTrialClients(db, switched);
  assert.equal(list.rows.length, 0);
  await db.close();
});

test('launch product images: owner upload, catalog flags without bytes, public bytes, validation, delete', async () => {
  const { db, owner, mgr } = await fixture();
  const kubba = await product(db, owner.org_id, 'كبة');
  await assert.rejects(() => launch.saveProductImage(db, mgr, kubba.id,
    { mime: 'image/png', filename: 'k.png', data_base64: PNG.toString('base64') }), /عليا/);
  await assert.rejects(() => launch.saveProductImage(db, owner, kubba.id,
    { mime: 'image/gif', filename: 'k.gif', data_base64: PNG.toString('base64') }), /PNG أو JPEG أو WebP/);
  await assert.rejects(() => launch.saveProductImage(db, owner, kubba.id,
    { mime: 'image/jpeg', filename: 'k.jpg', data_base64: PNG.toString('base64') }), /لا يطابق/);
  const big = Buffer.concat([PNG, Buffer.alloc(launch.IMAGE_MAX_BYTES)]);
  await assert.rejects(() => launch.saveProductImage(db, owner, kubba.id,
    { mime: 'image/png', filename: 'big.png', data_base64: big.toString('base64') }),
    e => e.code === 'TOO_LARGE');
  const saved = await launch.saveProductImage(db, owner, kubba.id,
    { mime: 'image/png', filename: 'kubba.png', data_base64: PNG.toString('base64') });
  assert.equal(saved.has_image, true); assert.match(saved.image_url, /\/api\/store\/products\/\d+\/image/);
  const catalog = await ops.storeCatalog(db);
  const row = catalog.products.find(p => p.id === kubba.id);
  assert.equal(row.has_image, true); assert.ok(row.image_url.includes('restaurant=durat-alenab'));
  assert.ok(!('data' in row) && !JSON.stringify(catalog).includes(PNG.toString('base64')));
  assert.equal(catalog.products.find(p => p.name === 'ملفوف كلاسيك').has_image, false);
  const pub = await launch.publicProductImage(db, kubba.id, 'durat-alenab');
  assert.equal(pub.mime, 'image/png'); assert.ok(pub.data.equals(PNG));
  assert.equal(await launch.publicProductImage(db, kubba.id, 'no-such-restaurant'), null);
  // Replace with WebP, then delete.
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([16, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
  await launch.saveProductImage(db, owner, kubba.id,
    { filename: 'kubba.webp', data_base64: 'data:image/webp;base64,' + webp.toString('base64') });
  assert.equal((await launch.publicProductImage(db, kubba.id)).mime, 'image/webp');
  assert.equal((await launch.deleteProductImage(db, owner, kubba.id)).has_image, false);
  assert.equal(await launch.publicProductImage(db, kubba.id), null);
  await assert.rejects(() => launch.deleteProductImage(db, owner, kubba.id), /لا صورة/);
  await db.close();
});

test('launch weekly + morning: actual sales/store/waste/delivery, profit honest, wa.me manual', async () => {
  const { db, owner } = await fixture();
  await ops.setSettings(db, owner, { whatsapp_number: '966502103190',
    weekly_report_enabled: '1', weekly_report_day: 'saturday', weekly_report_time: '09:00' });
  const branch = owner.branches[0];
  const kubba = await product(db, owner.org_id, 'كبة');
  const order = await ops.createOrder(db, { org_id: owner.org_id, branch_id: branch.id, channel: 'store',
    customer_name: 'عميل أسبوعي', customer_phone: '0500000123', customer_address: 'حي بعيد',
    fulfillment: 'delivery', delivery_near: false, items: [{ product_id: kubba.id, qty: 10 }] });
  const deliveredAt = new Date(); const pickedAt = new Date(deliveredAt.getTime() - 30 * 60000);
  await db.prepare(`UPDATE orders SET status='delivered',delivered_at=?,picked_up_at=?,delivery_fee=10 WHERE id=?`)
    .run(deliveredAt.toISOString(), pickedAt.toISOString(), order.id);
  await db.prepare(`INSERT INTO pos_sales(org_id,branch_id,code,sale_date,payment_method,total_sar,created_by,created_at)
      VALUES(?,?,?,?,?,?,?,?)`)
    .run(owner.org_id, branch.id, 'POS-WEEK-1', mv.today(), 'cash', 40, owner.id, new Date().toISOString());
  const dayId = Number((await db.prepare(`INSERT INTO branch_days(org_id,branch_id,date,status,created_at)
      VALUES(?,?,?,'closed',?)`).run(owner.org_id, branch.id, mv.today(), new Date().toISOString())).lastInsertRowid);
  await db.prepare(`INSERT INTO day_lines(day_id,product_id,waste_damaged,updated_at) VALUES(?,?,?,?)`)
    .run(dayId, kubba.id, 3, new Date().toISOString());

  const weekly = await launch.weeklyReport(db, owner, { to: mv.today() });
  assert.equal(weekly.from, ops.addDays(mv.today(), -6));
  assert.equal(weekly.sales.pos_sar, 40);
  assert.equal(weekly.sales.delivered_count, 1);
  assert.equal(weekly.store_orders.count, 1);
  assert.equal(weekly.waste.total, 3);
  assert.equal(weekly.delivery.delivered_count, 1);
  assert.equal(weekly.delivery.fees_sar, 10);
  assert.equal(weekly.delivery.avg_minutes, 30);
  assert.equal(weekly.profitability.calculated, false); // no manual costs entered
  assert.equal(weekly.profitability.profit_sar, null);
  assert.ok(weekly.profitability.missing_costs.length > 0);
  assert.match(weekly.text, /غير محسوبة/);
  assert.ok(weekly.whatsapp_link.startsWith('https://wa.me/966502103190?text='));
  assert.equal(weekly.schedule.enabled, true); assert.equal(weekly.schedule.day, 'saturday');

  const morning = await launch.morningLaunch(db, owner, {});
  assert.match(morning.body, /تقرير مالك/);
  assert.equal(morning.voice_text, morning.body);
  assert.equal(morning.links.owner_report, '/api/platform/owner-report');
  assert.ok(morning.schedule && 'time' in morning.schedule);
  await db.close();
});

test('launch HTTP: owner routes wired, manager/anon blocked, Haseem 403, public image bytes', async () => {
  const { db, owner } = await fixture();
  const server = http.createServer(createHandler({ db, env: {} }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, token) => {
    const res = await fetch(base + path, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, res, json: await res.clone().json().catch(() => null) };
  };
  try {
    assert.equal((await call('GET', '/api/launch/first-day')).status, 401);
    const loginOwner = await call('POST', '/api/login',
      { email: 'admin@durat.local', password: 'adra-admin-change-me' });
    const token = loginOwner.json.token;
    const loginMgr = await call('POST', '/api/login',
      { email: 'fakhriyah@durat.local', password: 'adra-fakhriyah-change-me' });
    const mgrToken = loginMgr.json.token;
    const branchId = owner.branches[0].id;
    assert.equal((await call('GET', `/api/launch/first-day?branch_id=${branchId}`, undefined, mgrToken)).status, 403);
    const first = await call('GET', `/api/launch/first-day?branch_id=${branchId}`, undefined, token);
    assert.equal(first.status, 200); assert.equal(first.json.score.total, 7);
    const confirm = await call('POST', '/api/launch/first-day/confirm',
      { branch_id: branchId, store_confirmed: true }, token);
    assert.equal(confirm.status, 200);
    assert.equal(confirm.json.items.find(i => i.key === 'store_confirmed').done, true);
    assert.equal((await call('GET', '/api/launch/whatsapp', undefined, token)).json.official.sending_here, false);
    assert.equal((await call('GET', '/api/launch/haseem', undefined, token)).status, 403);
    const trial = await call('POST', '/api/launch/trial-clients',
      { restaurant_name: 'تجربة HTTP', plan_price_sar: 599, stage: 'demo', payment_blocker: 'timing' }, token);
    assert.equal(trial.status, 201); assert.equal(trial.json.plan_code, 'pro');
    const follow = await call('POST', `/api/launch/trial-clients/${trial.json.id}/followup`,
      { note: 'متابعة HTTP', stage: 'trial_active' }, token);
    assert.equal(follow.status, 200); assert.equal(follow.json.followups.length, 1);
    assert.equal((await call('GET', '/api/launch/trial-clients', undefined, token)).json.rows.length, 1);

    const kubba = await product(db, owner.org_id, 'كبة');
    assert.equal((await fetch(`${base}/api/store/products/${kubba.id}/image`)).status, 404);
    const img = await call('POST', `/api/launch/products/${kubba.id}/image`,
      { mime: 'image/png', filename: 'k.png', data_base64: PNG.toString('base64') }, token);
    assert.equal(img.status, 200);
    const pub = await fetch(base + img.json.image_url);
    assert.equal(pub.status, 200); assert.equal(pub.headers.get('content-type'), 'image/png');
    assert.ok(Buffer.from(await pub.arrayBuffer()).equals(PNG));
    const catalog = await (await fetch(base + '/api/store/catalog')).json();
    assert.equal(catalog.products.find(p => p.id === kubba.id).has_image, true);
    assert.equal((await call('DELETE', `/api/launch/products/${kubba.id}/image`, undefined, token)).status, 200);
    assert.equal((await fetch(`${base}/api/store/products/${kubba.id}/image`)).status, 404);

    assert.equal((await call('GET', '/api/launch/payment/readiness', undefined, token)).json.ready, false);
    const payTest = await call('POST', '/api/launch/payment/test', {}, token);
    assert.equal(payTest.json.charged, false);
    assert.ok((await call('GET', '/api/launch/weekly', undefined, token)).json.text);
    assert.equal((await call('GET', '/api/launch/backup/external', undefined, token)).json.configured, false);
    assert.equal((await call('POST', '/api/launch/backup/external/run', {}, token)).json.uploaded, false);
    const morning = await call('GET', '/api/launch/morning', undefined, token);
    assert.equal(morning.status, 200); assert.ok(morning.json.voice_text);
  } finally { await new Promise(r => server.close(r)); }
  await db.close();
});
