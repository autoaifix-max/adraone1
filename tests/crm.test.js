'use strict';
/* CRM + marketing city/content pack: unified customer file, segments,
 * branch-list import preview/commit with consent never invented,
 * recovery measurement from real return orders. */
const test = require('node:test'); const assert = require('node:assert');
const { openDb } = require('../src/db'); const { seed } = require('../src/seed');
const { login } = require('../src/auth');
const ops = require('../src/ops'); const marketing = require('../src/marketing');
const crm = require('../src/crm');
const { toXlsxRows } = require('../src/exporter');

let seq = 0;
async function fixture() {
  const db = openDb(':memory:'); await seed(db, process.env, { enforceWorkHours: false });
  const owner = (await login(db, 'admin@durat.local', 'adra-admin-change-me')).user;
  const mgr = (await login(db, 'fakhriyah@durat.local', 'adra-fakhriyah-change-me')).user;
  const settings = await ops.getSettings(db, owner.org_id);
  return { db, owner, mgr, branches: owner.branches, settings };
}
async function addCustomer(db, orgId, phone, opts = {}) {
  const at = new Date(Date.now() - (opts.daysAgo || 0) * 864e5).toISOString();
  const id = Number((await db.prepare(
    `INSERT INTO customers(org_id,phone,name,points_balance,created_at,updated_at,
     marketing_consent,whatsapp_consent,home_branch_id,city,source)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .run(orgId, phone, opts.name || 'عميل ' + phone.slice(-4), opts.points || 0, at, at,
      opts.consent === false ? 0 : 1, opts.consent === false ? 0 : 1,
      opts.branch?.id || null, opts.branch?.city || null, opts.source || null)).lastInsertRowid);
  return db.prepare('SELECT * FROM customers WHERE id=?').get(id);
}
async function addOrder(db, owner, { customer, branch, daysAgo = 1, total = 60 }) {
  seq++;
  const at = new Date(Date.now() - daysAgo * 864e5).toISOString();
  const id = Number((await db.prepare(
    `INSERT INTO orders(org_id,branch_id,code,channel,customer_name,customer_phone,status,
     total_sar,total_complete,tracking_token,delivery_code,created_at,updated_at,delivered_at,
     subtotal_sar,discount_sar,customer_id,fulfillment)
     VALUES(?,?,?,'store',?,?, 'delivered',?,1,?,?,?,?,?,?,0,?,'delivery')`)
    .run(owner.org_id, branch.id, 'CRM-' + seq, customer.name, customer.phone,
      total, 'tok' + seq, '1234', at, at, at, total, customer.id)).lastInsertRowid);
  return id;
}

test('crm segments: unified file with city/branch/basket/loyalty/consent', async () => {
  const { db, owner, mgr, branches } = await fixture();
  const unaizah = branches.find(b => b.city === 'عنيزة');
  const riyadh = branches.find(b => b.city === 'الرياض') || branches[branches.length - 1];
  const repeat = await addCustomer(db, owner.org_id, '966500000201',
    { branch: unaizah, points: 12 });
  const once = await addCustomer(db, owner.org_id, '966500000202', { branch: unaizah });
  const absent = await addCustomer(db, owner.org_id, '966500000203', { branch: riyadh });
  await addOrder(db, owner, { customer: repeat, branch: unaizah, daysAgo: 2, total: 80 });
  await addOrder(db, owner, { customer: repeat, branch: unaizah, daysAgo: 1, total: 40 });
  await addOrder(db, owner, { customer: once, branch: unaizah, daysAgo: 1, total: 30 });
  await addOrder(db, owner, { customer: absent, branch: riyadh, daysAgo: 60, total: 200 });
  await db.prepare(
    `INSERT INTO abandoned_carts(org_id,branch_id,phone,items_json,total_sar,consent,status,created_at,updated_at)
     VALUES(?,?,?,'[]',45,1,'open',?,?)`)
    .run(owner.org_id, unaizah.id, once.phone, new Date().toISOString(), new Date().toISOString());
  await marketing.recordOptout(db, owner, { phone: absent.phone, channel: 'all' });

  const all = await crm.listCustomers(db, owner, {});
  const row = all.rows.find(r => r.phone === repeat.phone);
  assert.equal(row.city, 'عنيزة'); assert.equal(row.delivered_count, 2);
  assert.equal(row.avg_basket_sar, 60); assert.equal(row.points_balance, 12);
  assert.ok(row.segments.includes('repeat') && row.segments.includes('consented'));
  assert.equal(all.summary.once, 2); assert.equal(all.summary.abandoned_cart, 1);
  assert.equal(all.summary.opted_out, 1);
  const inactive = await crm.listCustomers(db, owner, { segment: 'inactive', inactivity_days: 30 });
  assert.deepEqual(inactive.rows.map(r => r.phone), [absent.phone]);
  assert.equal(inactive.rows[0].marketing_consent, false, 'opt-out wins over consent flag');
  const cityRows = await crm.listCustomers(db, owner, { city: 'الرياض' });
  assert.ok(cityRows.rows.every(r => r.city === 'الرياض'));
  // Branch manager sees only own-branch customers.
  const mgrRows = await crm.listCustomers(db, mgr, {});
  assert.ok(mgrRows.rows.every(r => r.branch_ids.some(id =>
    mgr.branches.some(b => b.id === id))));
  const detail = await crm.customerDetail(db, owner, repeat.phone);
  assert.equal(detail.orders.length, 2);
});

test('crm import: whatsapp text + csv + excel preview, dedupe, consent, owner commit', async () => {
  const { db, owner, mgr, branches } = await fixture();
  const branch = branches.find(b => b.city === 'عنيزة');
  const existing = await addCustomer(db, owner.org_id, '966500000301',
    { branch, consent: false });
  await marketing.recordOptout(db, owner, { phone: '966500000302', channel: 'all' });

  const text = ['أبو فهد 0500000303', 'أم سارة +966500000304',
    'مكرر 0500000303', 'رقم خاطئ 12345', 'موجود 0500000301'].join('\n');
  const preview = await crm.importPreview(db, owner,
    { text, branch_id: branch.id });
  assert.equal(preview.total, 5);
  assert.equal(preview.counts.new, 2);
  assert.equal(preview.counts.duplicate_file, 1);
  assert.equal(preview.counts.invalid, 1);
  assert.equal(preview.counts.update_existing, 1);
  assert.ok(preview.rows.every(r => r.marketing_consent === null),
    'consent not mentioned in a WhatsApp list is never invented');
  assert.equal(Number((await db.prepare('SELECT COUNT(*) n FROM customers WHERE org_id=?')
    .get(owner.org_id)).n), 1, 'preview saves nothing');

  await assert.rejects(() => crm.importCommit(db, mgr, { text, branch_id: branch.id, confirm: true }),
    /للإدارة العليا/);
  await assert.rejects(() => crm.importCommit(db, owner, { text, branch_id: branch.id }),
    /أكّد الحفظ/);
  const committed = await crm.importCommit(db, owner,
    { text, branch_id: branch.id, confirm: true });
  assert.equal(committed.created, 2); assert.equal(committed.updated, 1);
  const imported = await db.prepare('SELECT * FROM customers WHERE org_id=? AND phone=?')
    .get(owner.org_id, '966500000303');
  assert.equal(imported.home_branch_id, branch.id);
  assert.equal(imported.city, 'عنيزة');
  assert.equal(imported.marketing_consent, 0, 'no consent mentioned = no marketing');
  // Idempotent re-commit updates instead of duplicating.
  const again = await crm.importCommit(db, owner, { text, branch_id: branch.id, confirm: true });
  assert.equal(again.created, 0);

  // CSV with explicit consent + opted-out number stays blocked.
  const csv = 'الاسم,الجوال,الفرع,المدينة,موافقة التسويق,موافقة واتساب\n'
    + `موافق,0500000305,${branch.name_ar},عنيزة,نعم,نعم\n`
    + `ملغي,0500000302,${branch.name_ar},عنيزة,نعم,نعم\n`;
  const csvCommit = await crm.importCommit(db, owner, { text: csv, confirm: true });
  assert.equal(csvCommit.created, 2);
  const consented = await db.prepare('SELECT * FROM customers WHERE phone=?').get('966500000305');
  assert.equal(consented.marketing_consent, 1);
  assert.equal(consented.whatsapp_consent, 1);
  const opted = await db.prepare('SELECT * FROM customers WHERE phone=?').get('966500000302');
  assert.equal(opted.marketing_consent, 0, 'opt-out is never overridden by import');

  // Excel (xlsx) list for a branch.
  const xlsx = toXlsxRows(['الاسم', 'الجوال', 'المدينة', 'موافقة التسويق'],
    [['عميل إكسل', '0500000306', 'عنيزة', 'نعم']]);
  const xlPreview = await crm.importPreview(db, owner, {
    filename: 'customers.xlsx', content_base64: xlsx.toString('base64'),
    branch_id: branch.id });
  assert.equal(xlPreview.source_type, 'excel');
  assert.equal(xlPreview.counts.new, 1);
  assert.equal(xlPreview.rows[0].marketing_consent, true);
  assert.ok(crm.TEMPLATE_CSV.includes('موافقة التسويق'));
  void existing;
});

test('crm consent update needs explicit source; recovery measures real returns', async () => {
  const { db, owner, branches, settings } = await fixture();
  const branch = branches[0];
  const c = await addCustomer(db, owner.org_id, '966500000401',
    { branch, consent: false });
  await assert.rejects(() => crm.updateConsent(db, owner,
    { phone: c.phone, marketing_consent: true }), /مصدر موافقة/);
  const updated = await crm.updateConsent(db, owner, { phone: c.phone,
    marketing_consent: true, whatsapp_consent: true, consent_source: 'وافق في المتجر' });
  assert.equal(updated.customer.marketing_consent, true);

  // Inactive-recovery automation: message prepared, then a real return order.
  await addOrder(db, owner, { customer: c, branch, daysAgo: 60, total: 50 });
  const auto = await marketing.createAutomation(db, owner,
    { trigger_key: 'inactive', branch_id: branch.id, inactivity_days: 30 }, settings);
  await marketing.automationAction(db, owner, auto.id, 'approve', settings);
  const run = await marketing.runAutomations(db, owner, {}, { settings, env: {} });
  assert.equal(run.results[0].queued_manual, 1, 'no official WhatsApp = manual queue, no send');
  let report = await crm.recoveryReport(db, owner, { window_days: 30 });
  let rec = report.recovery_automations.find(a => a.id === auto.id);
  assert.equal(rec.targeted, 1); assert.equal(rec.returned_customers, 0);
  await addOrder(db, owner, { customer: c, branch, daysAgo: 0, total: 90 });
  report = await crm.recoveryReport(db, owner, { window_days: 30 });
  rec = report.recovery_automations.find(a => a.id === auto.id);
  assert.equal(rec.returned_customers, 1);
  assert.equal(rec.return_rate_pct, 100);
  assert.equal(rec.return_sales_sar, 90);
});

test('campaign city targeting + content pack; telnyx ready unactivated', async () => {
  const { db, owner, branches, settings } = await fixture();
  const unaizah = branches.find(b => b.city === 'عنيزة');
  const riyadh = branches.find(b => b.city === 'الرياض');
  const a = await addCustomer(db, owner.org_id, '966500000501', { branch: unaizah });
  const b = await addCustomer(db, owner.org_id, '966500000502', { branch: riyadh });
  await addOrder(db, owner, { customer: a, branch: unaizah, total: 70 });
  await addOrder(db, owner, { customer: b, branch: riyadh, total: 70 });
  const preview = await marketing.audiencePreview(db, owner,
    { audience: 'all_consented', channel: 'whatsapp', city: 'الرياض' });
  assert.equal(preview.count, 1, 'city audience only');
  await assert.rejects(() => marketing.createCampaign(db, owner,
    { title: 'مدينة خطأ', city: 'جدة' }, settings), /غير موجودة/);
  await assert.rejects(() => marketing.createCampaign(db, owner,
    { title: 'تعارض', city: 'الرياض', branch_id: unaizah.id }, settings), /لا يتبع مدينة/);
  const camp = await marketing.createCampaign(db, owner, {
    title: 'بوكس الرياض', city: 'الرياض', channel: 'instagram',
    audience: 'all_consented', coupon_code: 'RIYADH10', coupon_kind: 'percent',
    coupon_value: 10, coupon_min_subtotal: 50, budget_sar: 200 }, settings);
  assert.equal(camp.city, 'الرياض');
  assert.ok(camp.content_pack.instagram_caption.includes('#الرياض'));
  assert.ok(camp.content_pack.qr_target_url.includes('coupon=RIYADH10'));
  assert.ok(camp.content_pack.whatsapp_text.includes('RIYADH10'));
  const overview = await marketing.overview(db, owner, settings, {});
  assert.equal(overview.whatsapp_provider, null);
  assert.equal(overview.telnyx_ready_unactivated, true);
  assert.match(overview.whatsapp_note, /Telnyx جاهز.*غير مفعّل/);
});
