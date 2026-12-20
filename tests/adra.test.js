'use strict';
const { test, before } = require('node:test');
const assert = require('node:assert');
process.env.ADRA_DB = ':memory:';
for (const k of ['DATABASE_URL','POSTGRES_URL','NEON_DATABASE_URL','POSTGRES_PRISMA_URL','VERCEL','NODE_ENV']) delete process.env[k];
const { openDb } = require('../src/db');
const { seed } = require('../src/seed');
const { login } = require('../src/auth');
const { importSalesCsv } = require('../src/importer');
const { runAgent, detectIntent } = require('../src/agents');
const tools = require('../src/tools');

let db, owner, mgrF;
before(async () => {
  db = openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  owner = (await login(db, 'admin@durat.local', 'adra-admin-change-me')).user;
  mgrF = (await login(db, 'fakhriyah@durat.local', 'adra-fakhriyah-change-me')).user;
});
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' });
// TEST FIXTURE ONLY — synthetic rows for automated tests, never shown as real data.
const csv = `external_id,branch_slug,order_at,total_sar,items,status,ready_at,courier_assigned_at
T1,al-fakhriyah,${today}T10:00:00Z,100,"ورق عنب:2;كبة:1",completed,${today}T10:20:00Z,${today}T10:30:00Z
T2,al-fakhriyah,${today}T11:00:00Z,50,"ورق عنب:1",completed,,
T3,al-qadisiyah,${today}T10:30:00Z,80,"ملفوف:3",completed,,
T4,al-qadisiyah,2020-01-01T10:00:00Z,60,"فتة:1",preparing,,`;

test('auth: wrong password rejected, owner sees both branches', async () => {
  assert.equal(await login(db, 'admin@durat.local', 'wrong'), null);
  assert.equal(owner.branches.length, 2);
  assert.equal(mgrF.branches.length, 1);
});
test('import: inserts, dedupes on re-import, records source', async () => {
  const r1 = await importSalesCsv(db, owner, csv, { source: 'TEST FIXTURE' });
  assert.equal(r1.inserted, 4); assert.equal(r1.rejected, 0);
  const r2 = await importSalesCsv(db, owner, csv, { source: 'TEST FIXTURE' });
  assert.equal(r2.inserted, 0); assert.equal(r2.duplicate, 4);
});
test('RBAC: branch manager cannot read other branch, import scoped', async () => {
  const qadisiyah = owner.branches.find(b => b.slug === 'al-qadisiyah');
  await assert.rejects(tools.salesSummary(db, mgrF, { branchId: qadisiyah.id }), /لا صلاحية/);
  const rows = (await tools.salesSummary(db, mgrF, {})).rows;
  assert.equal(rows.length, 1); assert.equal(rows[0].branch, 'الفاخرية');
  assert.equal(rows[0].revenue_sar, 150); assert.equal(rows[0].avg_ticket_sar, 75);
});
test('arabic intents + agent answers quantities from data with source', async () => {
  // Owner decision: assistant answers quantity movement only, no money/POS data.
  const mv = require('../src/movement');
  const grape = (await mv.listProducts(db, owner)).find(p => p.name === 'ورق عنب كلاسيك');
  await mv.saveReceiving(db, mgrF, owner.branches[0].id, today, [{ product_id: grape.id, received: 30, source: 'TEST FIXTURE' }]);
  const lines = (await mv.dayView(db, mgrF, owner.branches[0].id, today)).lines.map(l => ({
    product_id: l.product_id, closing_remaining: l.product_id === grape.id ? 4 : 0 }));
  await mv.saveClosingDraft(db, mgrF, owner.branches[0].id, today, lines);
  assert.equal(detectIntent('قارن حركة المنتجات بين الفرعين'), 'compare_branches');
  assert.equal(detectIntent('ما أكثر المنتجات حركة؟'), 'top_products');
  const r = await runAgent(db, owner, 'قارن حركة المنتجات بين الفرعين');
  assert.equal(r.agent, 'Executive'); assert.match(r.answer_ar, /الفاخرية/);
  assert.match(r.answer_ar, /مباع محسوب 26/); assert.ok(!/ريال/.test(r.answer_ar));
  const top = await runAgent(db, owner, 'ما أكثر المنتجات حركة؟');
  assert.equal(top.result.rows[0].product, 'ورق عنب كلاسيك');
  const rem = await runAgent(db, owner, 'كم بقي من ورق العنب كلاسيك؟');
  assert.match(rem.answer_ar, /متبقٍ 4/);
});
test('approval: draft message creates pending approval, sends nothing', async () => {
  const r = await runAgent(db, owner, 'جهز رسالة لمدير الفاخرية');
  assert.equal(r.result.status, 'pending');
  const row = await db.prepare('SELECT * FROM approvals WHERE id=?').get(r.result.approval_id);
  assert.equal(row.status, 'pending'); assert.equal(row.kind, 'send_message');
});
test('audit + cost + tasks recorded', async () => {
  assert.ok((await db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action='import.sales'").get()).c >= 1);
  assert.ok((await db.prepare('SELECT COUNT(*) c FROM tasks').get()).c >= 3);
  assert.ok((await db.prepare('SELECT COUNT(*) c FROM cost_events').get()).c >= 3);
});
test('MCP: initialize, tools/list, tools/call read-only', async () => {
  process.env.ADRA_DB = ':memory:';
for (const k of ['DATABASE_URL','POSTGRES_URL','NEON_DATABASE_URL','POSTGRES_PRISMA_URL','VERCEL','NODE_ENV']) delete process.env[k];
  const mcp = require('../mcp/server');
  assert.equal((await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize' })).result.serverInfo.name, 'adra-mcp');
  const list = (await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).result.tools;
  assert.ok(list.length >= 4); assert.ok(list.every(t => !/write|send|delete|update/.test(t.name)));
  const call = await mcp.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'adra_compare_branches', arguments: {} } });
  assert.ok(call.result.structuredContent.rows.length >= 1);
});
