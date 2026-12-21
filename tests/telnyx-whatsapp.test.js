'use strict';
/* Telnyx WhatsApp coexistence adapter: signature, inbound conversation,
 * manual echo, dedupe, outbound text/template, provider failure, monthly
 * cap, kill switch, and honest wa.me fallback. Mock fetch only — no real
 * Telnyx account, keys, or messages. */
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');
const { openDb } = require('../src/db');
const { seed } = require('../src/seed');
const { login } = require('../src/auth');
const ops = require('../src/ops');
const modern = require('../src/modern');
const platform = require('../src/platform');
const { createHandler } = require('../src/server');

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const PUB_B64 = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
const ENV = { TELNYX_API_KEY: 'test-key', TELNYX_PUBLIC_KEY: PUB_B64,
  TELNYX_MESSAGING_PROFILE_ID: 'prof-1',
  TELNYX_WEBHOOK_URL: 'https://example.test/api/whatsapp/telnyx/webhook' };
function sign(rawBody, tsSec = Math.floor(Date.now() / 1000)) {
  const sig = crypto.sign(null, Buffer.from(`${tsSec}|${rawBody}`, 'utf8'), privateKey);
  return { 'telnyx-signature-ed25519': sig.toString('base64'), 'telnyx-timestamp': String(tsSec) };
}
const inbound = (id, text, from = '+966500000099') => ({ data: { event_type: 'message.received',
  payload: { id, direction: 'inbound', type: 'WHATSAPP',
    from: { phone_number: from }, to: [{ phone_number: '+966500000001' }],
    body: { type: 'text', text: { body: text } } } } });

let db, owner, calls, mockFetch, failNext = false;
test.before(async () => {
  db = openDb(':memory:');
  await seed(db, process.env, { enforceWorkHours: false });
  owner = (await login(db, 'admin@durat.local', 'adra-admin-change-me')).user;
  await ops.setSettings(db, owner, { whatsapp_number: '966500000001',
    whatsapp_order_enabled: '1', whatsapp_monthly_limit: '100' });
  calls = [];
  mockFetch = async (url, opts) => {
    calls.push({ url, opts, body: JSON.parse(opts.body) });
    if (failNext) { failNext = false;
      return { ok: false, status: 422,
        json: async () => ({ errors: [{ title: 'Invalid', detail: 'template not usable' }] }) }; }
    return { ok: true, status: 200,
      json: async () => ({ data: { id: `tx-out-${calls.length}` } }) };
  };
});

test('telnyx signature: valid, tampered, stale, unconfigured', () => {
  const raw = JSON.stringify(inbound('tx-in-sig', 'منيو'));
  assert.equal(ops.telnyxVerifyWebhook(raw, sign(raw), ENV).ok, true);
  assert.equal(ops.telnyxVerifyWebhook(raw + 'x', sign(raw), ENV).reason, 'bad_signature');
  const stale = Math.floor(Date.now() / 1000) - 3600;
  assert.equal(ops.telnyxVerifyWebhook(raw, sign(raw, stale), ENV).reason, 'stale_timestamp');
  assert.equal(ops.telnyxVerifyWebhook(raw, sign(raw), {}).reason, 'not_configured');
  assert.equal(ops.telnyxVerifyWebhook(raw, {}, ENV).reason, 'missing_signature');
});

test('telnyx inbound builds a conversation reply sent via Telnyx', async () => {
  const r = await modern.telnyxWhatsappWebhook(db, inbound('tx-in-1', 'منيو'),
    { env: ENV, fetchImpl: mockFetch });
  assert.equal(r.stored, 1);
  assert.match(r.turns[0].reply, /منيو/);
  assert.equal(r.turns[0].delivery.sent, true);
  assert.equal(r.turns[0].delivery.mode, 'telnyx');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.telnyx.com/v2/messages/whatsapp');
  assert.equal(calls[0].opts.headers.Authorization, 'Bearer test-key');
  assert.equal(calls[0].body.from, '+966500000001');
  assert.equal(calls[0].body.to, '+966500000099');
  assert.equal(calls[0].body.whatsapp_message.type, 'text');
  assert.equal(calls[0].body.messaging_profile_id, 'prof-1');
  assert.equal(calls[0].body.webhook_url, ENV.TELNYX_WEBHOOK_URL);
  const row = await db.prepare(
    "SELECT * FROM whatsapp_messages WHERE provider_id='tx-in-1'").get();
  assert.equal(row.direction, 'in');
});

test('telnyx duplicate webhook does not repeat reply or order', async () => {
  const before = calls.length;
  const r = await modern.telnyxWhatsappWebhook(db, inbound('tx-in-1', 'منيو'),
    { env: ENV, fetchImpl: mockFetch });
  assert.equal(r.duplicate, true);
  assert.equal(calls.length, before);
});

test('telnyx manual echo is logged with no auto reply', async () => {
  const before = calls.length;
  const r = await modern.telnyxWhatsappWebhook(db, { data: { event_type: 'message.echo',
    payload: { id: 'tx-echo-1', direction: 'outbound', origin: 'whatsapp_business_app',
      from: { phone_number: '+966500000001' }, to: [{ phone_number: '+966500000099' }],
      body: { type: 'text', text: { body: 'رد يدوي من الفرع' },
        foreign_id: 'wamid.echo1' } } } }, { env: ENV, fetchImpl: mockFetch });
  assert.equal(r.auto_reply, false);
  assert.equal(calls.length, before);
  const row = await db.prepare(
    "SELECT * FROM whatsapp_messages WHERE provider_id='tx-echo-1'").get();
  assert.equal(row.status, 'echo_manual');
  assert.equal(row.direction, 'out');
});

test('telnyx delivery and failure events update the logged message', async () => {
  let r = await modern.telnyxWhatsappWebhook(db, { data: { event_type: 'message.finalized',
    payload: { id: 'tx-out-1', to: [{ phone_number: '+966500000099', status: 'delivered' }] } } },
    { env: ENV, fetchImpl: mockFetch });
  assert.equal(r.status, 'delivered');
  assert.equal((await db.prepare(
    "SELECT status FROM whatsapp_messages WHERE provider_id='tx-out-1'").get()).status, 'delivered');
  const sent = await ops.whatsappSend(db,
    { orgId: owner.org_id, phone: '0500000099', text: 'تنبيه' }, ENV, mockFetch);
  assert.equal(sent.sent, true);
  r = await modern.telnyxWhatsappWebhook(db, { data: { event_type: 'message.finalized',
    payload: { id: sent.provider_id,
      to: [{ phone_number: '+966500000099', status: 'delivery_failed' }] } } },
    { env: ENV, fetchImpl: mockFetch });
  assert.equal(r.status, 'failed');
});

test('telnyx template send and provider failure with wa.me fallback', async () => {
  await platform.upsertWhatsappTemplate(db, owner, { template_key: 'order_confirmed',
    name: 'تأكيد طلب', category: 'utility', body: 'طلبك {{1}} مؤكد',
    status: 'approved', monthly_limit: 100 });
  const r = await platform.sendWhatsappTemplate(db, owner,
    { template_key: 'order_confirmed', phone: '0500000099', vars: ['A-1'] }, ENV, mockFetch);
  assert.equal(r.sent, true);
  assert.equal(r.provider, 'telnyx');
  const call = calls[calls.length - 1];
  assert.equal(call.body.whatsapp_message.type, 'template');
  assert.equal(call.body.whatsapp_message.template.name, 'order_confirmed');
  assert.equal(call.body.whatsapp_message.template.language.code, 'ar');
  assert.equal(call.body.whatsapp_message.template.components[0].parameters[0].text, 'A-1');
  failNext = true;
  const failed = await ops.whatsappSend(db,
    { orgId: owner.org_id, phone: '0500000099', text: 'سيفشل' }, ENV, mockFetch);
  assert.equal(failed.sent, false);
  assert.match(String(failed.error), /template not usable/);
  assert.ok(failed.wa_me_link.startsWith('https://wa.me/966500000099'));
});

test('telnyx monthly cap and conversation kill switch', async () => {
  await ops.setSettings(db, owner, { whatsapp_monthly_limit: '0' });
  const before = calls.length;
  const capped = await ops.whatsappSend(db,
    { orgId: owner.org_id, phone: '0500000099', text: 'فوق الحد' }, ENV, mockFetch);
  assert.equal(capped.sent, false);
  assert.equal(capped.reason, 'monthly_limit');
  assert.ok(capped.wa_me_link);
  assert.equal(calls.length, before);
  await ops.setSettings(db, owner,
    { whatsapp_monthly_limit: '100', whatsapp_order_enabled: '0' });
  const r = await modern.telnyxWhatsappWebhook(db, inbound('tx-in-off', 'منيو'),
    { env: ENV, fetchImpl: mockFetch });
  assert.equal(r.turns[0].delivery.sent, false);
  assert.ok(r.turns[0].delivery.wa_me_link);
  assert.equal(calls.length, before);
  await ops.setSettings(db, owner, { whatsapp_order_enabled: '1' });
});

test('without Telnyx/Meta vars: honest wa.me only', async () => {
  const st = ops.whatsappStatus({});
  assert.equal(st.official_api_configured, false);
  assert.equal(st.provider, null);
  assert.equal(st.mode, 'wa_me_links_only');
  const r = await ops.whatsappSend(db,
    { orgId: owner.org_id, phone: '0500000099', text: 'يدوي' }, {}, mockFetch);
  assert.equal(r.sent, false);
  assert.equal(r.reason, 'whatsapp_not_configured');
  assert.ok(r.wa_me_link.startsWith('https://wa.me/'));
});

test('server route: 501 unconfigured, 403 bad signature, 200 signed echo', async () => {
  const raw = JSON.stringify({ data: { event_type: 'message.echo',
    payload: { id: 'tx-echo-http', direction: 'outbound',
      from: { phone_number: '+966500000001' }, to: [{ phone_number: '+966500000099' }],
      body: { type: 'text', text: { body: 'يدوي' } } } } });
  const run = async (env, headers) => {
    const server = http.createServer(createHandler({ db, env }));
    await new Promise(res => server.listen(0, res));
    try {
      const res = await fetch(
        `http://127.0.0.1:${server.address().port}/api/whatsapp/telnyx/webhook`,
        { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
          body: raw });
      return { status: res.status, body: await res.json() };
    } finally { server.close(); }
  };
  assert.equal((await run({}, sign(raw))).status, 501);
  assert.equal((await run(ENV, { 'telnyx-signature-ed25519': 'AAAA',
    'telnyx-timestamp': String(Math.floor(Date.now() / 1000)) })).status, 403);
  const ok = await run(ENV, sign(raw));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.auto_reply, false);
});
