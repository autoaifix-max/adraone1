'use strict';
const test = require('node:test'); const assert = require('node:assert');
const fs = require('node:fs'); const path = require('node:path');
const http = require('node:http'); const crypto = require('node:crypto');
const { openDb } = require('../src/db'); const { seed } = require('../src/seed');
const { login } = require('../src/auth'); const mv = require('../src/movement');
const ops = require('../src/ops'); const push = require('../src/push');
const { createHandler } = require('../src/server');

function fakeSub(endpoint) {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  return { endpoint, keys: { p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: crypto.randomBytes(16).toString('base64url') } };
}
async function fixture() {
  const db = openDb(':memory:'); await seed(db, process.env, { enforceWorkHours: false });
  const owner = (await login(db, 'admin@durat.local', 'adra-admin-change-me')).user;
  const products = await mv.listProducts(db, owner);
  const branch = owner.branches[0];
  await mv.saveReceiving(db, owner, branch.id, mv.today(),
    [{ product_id: products.find(p => p.name === 'كبة').id, received: 100 }]);
  const order = await ops.createOrder(db, { branch_id: branch.id,
    customer_name: 'عميل إشعارات', customer_phone: '0500000099',
    customer_address: 'حي اختبار', fulfillment: 'delivery', channel: 'store',
    items: [{ product_id: products.find(p => p.name === 'كبة').id, qty: 5 }] });
  return { db, owner, branch, order };
}

test('store push: proof-bound subscribe, status-only send, unsubscribe', async () => {
  const { db, owner, order } = await fixture();
  const cfg = await push.storePushConfig(db, owner.org_id, {});
  assert.equal(cfg.scope, 'order_status_only');
  assert.ok(cfg.public_key.length > 80);
  assert.ok(!JSON.stringify(cfg).includes('private'));
  const sub = fakeSub('https://fcm.googleapis.com/fcm/send/store/1');
  await assert.rejects(() => push.subscribeStore(db, owner.org_id,
    { phone: '0500000099', subscription: sub }), e => e.code === 'VALIDATION');
  await assert.rejects(() => push.subscribeStore(db, owner.org_id,
    { phone: '0500000099', order_code: order.code, tracking_token: 'wrong', subscription: sub }),
    e => e.code === 'NOT_FOUND');
  await assert.rejects(() => push.subscribeStore(db, owner.org_id,
    { phone: '0500000011', order_code: order.code, tracking_token: order.tracking_token, subscription: sub }),
    e => e.code === 'FORBIDDEN');
  const r = await push.subscribeStore(db, owner.org_id,
    { phone: '0500000099', order_code: order.code,
      tracking_token: order.tracking_token, subscription: sub });
  assert.equal(r.subscribed, true);
  assert.equal(r.consent_marketing, false, 'no marketing consent by default');
  const row = await db.prepare('SELECT * FROM store_push_subscriptions WHERE org_id=?').get(owner.org_id);
  assert.equal(row.consent_order_status, 1);
  assert.equal(row.consent_marketing, 0);

  let seen = null;
  const sent = await push.sendStoreOrderStatus(db,
    { org_id: owner.org_id, code: order.code, customer_phone: '0500000099', status: 'ready' },
    {}, async (url, opts) => { seen = { url, opts }; return { status: 201, ok: true }; });
  assert.equal(sent.sent, 1);
  assert.match(seen.opts.headers.Authorization, /^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);
  assert.ok(Buffer.isBuffer(seen.opts.body) && seen.opts.body.length > 90);
  const skipped = await push.sendStoreOrderStatus(db,
    { org_id: owner.org_id, code: order.code, customer_phone: '0500000099', status: 'new' },
    {}, async () => ({ status: 201, ok: true }));
  assert.equal(skipped.sent, 0);

  const testSent = await push.testStorePush(db, owner.org_id,
    { phone: '0500000099', order_code: order.code, tracking_token: order.tracking_token },
    {}, async () => ({ status: 201, ok: true }));
  assert.equal(testSent.sent, 1);
  const removed = await push.unsubscribeStore(db, owner.org_id,
    { phone: '0500000099', order_code: order.code,
      tracking_token: order.tracking_token, endpoint: sub.endpoint });
  assert.equal(removed.removed, true);
  await assert.rejects(() => push.testStorePush(db, owner.org_id,
    { phone: '0500000099', order_code: order.code, tracking_token: order.tracking_token }),
    /لا اشتراك/);
  await db.close();
});

test('order transition notifies subscribed customer device', async () => {
  const { db, owner, order } = await fixture();
  await push.subscribeStore(db, owner.org_id,
    { phone: '0500000099', order_code: order.code,
      tracking_token: order.tracking_token, subscription: fakeSub('https://fcm.googleapis.com/fcm/send/store/2') });
  // Real fetch would hit the fake endpoint and fail soft; transition must
  // still succeed and report customer_push honestly.
  const updated = await ops.transitionOrder(db, owner, order.id, { status: 'confirmed' });
  assert.equal(updated.status, 'confirmed');
  assert.ok(updated.customer_push && updated.customer_push.subscriptions === 1);
  await db.close();
});

test('store push HTTP + permission UI in store and courier', async () => {
  const { db, order } = await fixture();
  const srv = http.createServer(createHandler({ db, env: {} }));
  await new Promise(r => srv.listen(0, r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  try {
    let r = await fetch(base + '/api/store/push/config');
    assert.equal(r.status, 200);
    const cfg = await r.json();
    assert.equal(cfg.scope, 'order_status_only');
    r = await fetch(base + '/api/store/push/subscribe', { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: '0500000099', order_code: order.code,
        tracking_token: order.tracking_token,
        subscription: fakeSub('https://fcm.googleapis.com/fcm/send/store/3') }) });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).subscribed, true);
    const storeHtml = await (await fetch(base + '/store')).text();
    assert.match(storeHtml, /pushEnableBtn/);
    assert.match(storeHtml, /تفعيل إشعارات الجوال/);
    const courierHtml = await (await fetch(base + '/courier')).text();
    assert.match(courierHtml, /pushEnable/);
    assert.match(courierHtml, /pushDisable/);
  } finally { srv.close(); }

  const pub = path.join(__dirname, '..', 'public');
  const storeJs = fs.readFileSync(path.join(pub, 'store.js'), 'utf8');
  assert.match(storeJs, /Notification\.requestPermission\(\)/);
  assert.match(storeJs, /pushManager\.subscribe/);
  assert.match(storeJs, /consent_marketing:false/);
  assert.match(storeJs, /مرفوضة\/محظورة/);
  assert.match(storeJs, /لا يدعم إشعارات Web Push/);
  assert.match(storeJs, /disableStorePush/);
  const courierJs = fs.readFileSync(path.join(pub, 'courier.js'), 'utf8');
  assert.match(courierJs, /Notification\.requestPermission\(\)/);
  assert.match(courierJs, /disablePush/);
  assert.match(courierJs, /courier-app\/push\/test/);
  const sw = fs.readFileSync(path.join(pub, 'sw.js'), 'utf8');
  assert.match(sw, /addEventListener\('push'/);
  assert.match(sw, /notificationclick/);
  await db.close();
});

test('postgres translation: push_vapid_keys has no id column (no RETURNING id)', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'db.js'), 'utf8');
  assert.match(src, /NO_ID_TABLES[^;]*push_vapid_keys/,
    'live 500 column id does not exist regression');
});
