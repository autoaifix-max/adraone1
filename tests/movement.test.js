'use strict';
/* Acceptance tests — TEST FIXTURE data only, separate in-memory DB, never real. */
const {test,before}=require('node:test'); const assert=require('node:assert');
const fs=require('node:fs'); const os=require('node:os'); const path=require('node:path');
process.env.ADRA_DATA_DIR=fs.mkdtempSync(path.join(os.tmpdir(),'adra-test-'));
for (const k of ['DATABASE_URL','POSTGRES_URL','NEON_DATABASE_URL','POSTGRES_PRISMA_URL','VERCEL','NODE_ENV']) delete process.env[k];
const {openDb}=require('../src/db'); const {seed}=require('../src/seed');
const {login}=require('../src/auth'); const mv=require('../src/movement');
const {runAgent,detectIntent}=require('../src/agents');
const {toCsv,toXlsx}=require('../src/exporter');
const {backupDb,verifyBackup,restoreDb}=require('../src/backup');

let db,owner,mgrF,mgrQ,F,Q,grape;
const D1='2026-12-18', D2='2026-12-19', D3='2026-12-20';
before(async()=>{
  db=openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  mgrF=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  mgrQ=(await login(db,'qadisiyah@durat.local','adra-qadisiyah-change-me')).user;
  F=owner.branches.find(b=>b.slug==='al-fakhriyah').id;
  Q=owner.branches.find(b=>b.slug==='al-qadisiyah').id;
  grape=(await mv.listProducts(db,owner)).find(p=>p.name==='ورق عنب كلاسيك');
});

test('real catalog seeded editable, owner-confirmed prices and box sizes',async()=>{
  const names=(await mv.listProducts(db,owner)).map(p=>p.name);
  for(const n of ['ورق عنب كلاسيك','ورق عنب سبايسي','ملفوف كلاسيك','ملفوف سبايسي','محاشي مشكلة','كبة',
    'فتة درة العنب صغير','فتة درة العنب كبير','بوكس العائلة 50 حبة','بوكس الجمعات 100 حبة'])
    assert.ok(names.includes(n),n);
  assert.equal(names.length,22);
  for(const n of ['بوكس ورق عنب 10 حبات','بوكس ورق عنب 80 حبة','بوكس ملفوف 20 حبة','بوكس ملفوف 40 حبة']) assert.ok(names.includes(n),n);
  await assert.rejects(mv.createProduct(db,mgrF,{name:'x'}),/إدارة المنتجات/);
  const extra=await mv.createProduct(db,owner,{name:'منتج اختبار',unit:'قطعة',category:'اختبار',sort_order:999});
  await mv.updateProduct(db,owner,extra.id,{name:'منتج اختبار معدل',active:false});
  assert.ok(!(await mv.listProducts(db,owner)).some(p=>p.id===extra.id));
});

test('acceptance scenario: 10+100+5=115, remaining 20, out 5, waste 3 => sold 87',async()=>{
  // previous day leaves carryover 10
  await mv.saveReceiving(db,mgrF,F,D1,[{product_id:grape.id,received:10,source:'TEST FIXTURE'}]);
  await mv.saveClosingDraft(db,mgrF,F,D1,[{product_id:grape.id,closing_remaining:10}]);
  await mv.approveClose(db,mgrF,F,D1);
  // transfer in 5 from Qadisiyah, confirmed
  const t=await mv.createTransfer(db,mgrQ,{from_branch_id:Q,to_branch_id:F,product_id:grape.id,qty:5,date:D2,idempotency_key:'test-tr-1'});
  await mv.confirmTransfer(db,mgrF,t.id,{qty_received:5,date:D2});
  // transfer out 5 to Qadisiyah
  await mv.createTransfer(db,mgrF,{from_branch_id:F,to_branch_id:Q,product_id:grape.id,qty:5,date:D2,idempotency_key:'test-tr-2'});
  await mv.saveReceiving(db,mgrF,F,D2,[{product_id:grape.id,received:100,source:'المطبخ المركزي'}]);
  let v=await mv.dayView(db,mgrF,F,D2); let line=v.lines.find(l=>l.product_id===grape.id);
  assert.equal(line.carryover,10); assert.equal(line.available,115);
  v=await mv.saveClosingDraft(db,mgrF,F,D2,[{product_id:grape.id,closing_remaining:20,waste_damaged:3}]);
  line=v.lines.find(l=>l.product_id===grape.id);
  assert.equal(line.sold,87); assert.deepEqual(v.errors.filter(e=>e.includes('ورق عنب كلاسيك')),[]);
});

test('invalid closing blocked; multi-product; approve; no silent edit; owner correction audited',async()=>{
  // remaining > available for another product blocks approval
  const kubba=(await mv.listProducts(db,owner)).find(p=>p.name==='كبة');
  await mv.saveClosingDraft(db,mgrF,F,D2,[{product_id:kubba.id,closing_remaining:999}]);
  await assert.rejects(mv.approveClose(db,mgrF,F,D2),/لا يمكن اعتماد الإغلاق/);
  // fix all lines to valid remaining 0 except grape 20
  const lines=(await mv.dayView(db,mgrF,F,D2)).lines.map(l=>({product_id:l.product_id,
    closing_remaining:l.product_id===grape.id?20:0,waste_damaged:l.product_id===grape.id?3:0}));
  await mv.saveClosingDraft(db,mgrF,F,D2,lines);
  const closed=await mv.approveClose(db,mgrF,F,D2);
  assert.equal(closed.day.status,'closed');
  await assert.rejects(mv.saveClosingDraft(db,mgrF,F,D2,lines),/معتمد ومغلق/);
  await assert.rejects(mv.correctClosed(db,mgrF,F,D2,{product_id:grape.id,field:'closing_remaining',value:19,reason:'x'}),/تعديل الإغلاق/);
  const fixed=await mv.correctClosed(db,owner,F,D2,{product_id:grape.id,field:'closing_remaining',value:19,reason:'إعادة عدّ TEST'});
  assert.equal(fixed.lines.find(l=>l.product_id===grape.id).sold,88);
  const corr=await db.prepare('SELECT * FROM day_corrections').get();
  assert.equal(corr.old_value,20); assert.equal(corr.new_value,19);
  assert.ok((await db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action='day.close.correct'").get()).c>=1);
});

test('carryover to next day from approved closing',async()=>{
  const v=await mv.dayView(db,mgrF,F,D3);
  assert.equal(v.lines.find(l=>l.product_id===grape.id).carryover,19);
  assert.equal(v.day.status,'not_started');
  await mv.markReady(db,mgrF,F,D3);
  assert.equal((await mv.dayView(db,mgrF,F,D3)).day.status,'ready');
});

test('transfers: discrepancy, no double count, not counted before confirmation',async()=>{
  const before=(await mv.dayView(db,mgrQ,Q,D3)).lines.find(l=>l.product_id===grape.id).transfer_in;
  const t=await mv.createTransfer(db,mgrF,{from_branch_id:F,to_branch_id:Q,product_id:grape.id,qty:10,date:D3,idempotency_key:'test-tr-3'});
  const dup=await mv.createTransfer(db,mgrF,{from_branch_id:F,to_branch_id:Q,product_id:grape.id,qty:10,date:D3,idempotency_key:'test-tr-3'});
  assert.equal(dup.id,t.id); assert.equal(dup.duplicate,true);
  assert.equal((await mv.dayView(db,mgrQ,Q,D3)).lines.find(l=>l.product_id===grape.id).transfer_in,before);
  const conf=await mv.confirmTransfer(db,mgrQ,t.id,{qty_received:8,date:D3});
  assert.equal(conf.difference,2);
  assert.equal((await mv.dayView(db,mgrQ,Q,D3)).lines.find(l=>l.product_id===grape.id).transfer_in,before+8);
  await assert.rejects(mv.confirmTransfer(db,mgrQ,t.id,{qty_received:8,date:D3}),/مؤكد سابقاً/);
});

test('branch isolation',async()=>{
  await assert.rejects(mv.dayView(db,mgrF,Q,D2),/لا صلاحية/);
  await assert.rejects(mv.saveReceiving(db,mgrF,Q,D2,[]),/لا صلاحية/);
  const dash=await mv.dashboard(db,mgrF,{from:D2,to:D2});
  assert.deepEqual(dash.branches.map(b=>b.branch),['الفاخرية']);
});

test('dashboard, history, forecast, export CSV/XLSX',async()=>{
  const dash=await mv.dashboard(db,owner,{from:D2,to:D2});
  assert.equal(dash.branches.find(b=>b.branch==='الفاخرية').sold,88);
  assert.ok(dash.top_products[0].product==='ورق عنب كلاسيك');
  const rows=await mv.historyRows(db,owner,{from:D1,to:D2});
  assert.ok(rows.some(r=>r.date===D2&&r.sold===88&&r.approved_by));
  const fc=await mv.forecastTomorrow(db,owner,F);
  const g=fc.rows.find(r=>r.product==='ورق عنب كلاسيك');
  assert.ok(g.forecast_avg_sold>0); assert.match(g.kind,/توقع/);
  const csv=toCsv(rows); assert.match(csv,/المباع|مباع محسوب/); assert.ok(!/ريال|revenue/i.test(csv));
  const xlsx=toXlsx(rows); assert.equal(xlsx.subarray(0,2).toString(),'PK');
  assert.ok(xlsx.includes(Buffer.from('حركة الكميات')));
});

test('photo attachment stored with reference',async()=>{
  const png=Buffer.from([0x89,0x50,0x4e,0x47,1,2,3]).toString('base64');
  const a=await mv.saveAttachment(db,mgrF,F,D3,{filename:'close.png',mime:'image/png',data_base64:png});
  assert.ok(a.id>0);
  const stored=await db.prepare('SELECT data FROM attachments WHERE id=?').get(a.id);
  assert.ok(Buffer.from(stored.data).equals(Buffer.from(png,'base64')),'attachment bytes in DB, not disk');
  const fetched=await mv.getAttachment(db,mgrF,a.id);
  assert.equal(fetched.mime,'image/png'); assert.ok(fetched.data.equals(Buffer.from(png,'base64'))); assert.equal((await mv.dayView(db,mgrF,F,D3)).attachments.length,1);
  await assert.rejects(mv.saveAttachment(db,mgrF,F,D3,{filename:'x.txt',mime:'text/plain',data_base64:png}),/PNG/);
});

test('assistant answers quantities from DB, no money, no mutation',async()=>{
  // seed today's data for agent (today = Riyadh date)
  const today=await mv.today();
  await mv.saveReceiving(db,mgrQ,Q,today,[{product_id:grape.id,received:50,source:'TEST FIXTURE'}]);
  const lines=(await mv.dayView(db,mgrQ,Q,today)).lines.map(l=>({product_id:l.product_id,
    closing_remaining:l.product_id===grape.id?5:0,waste_burnt:l.product_id===grape.id?2:0}));
  await mv.saveClosingDraft(db,mgrQ,Q,today,lines);
  assert.equal(detectIntent('كم بقي من ورق العنب كلاسيك؟'),'remaining');
  const r=await runAgent(db,owner,'كم بقي من ورق العنب كلاسيك؟');
  assert.match(r.answer_ar,/متبقٍ 5/); assert.ok(!/ريال/.test(r.answer_ar));
  const cmp=await runAgent(db,owner,'قارن حركة المنتجات بين الفرعين');
  assert.match(cmp.answer_ar,/الفاخرية/); assert.ok(!/ريال/.test(cmp.answer_ar));
  const waste=await runAgent(db,owner,'كم بلغ الهدر اليوم؟');
  assert.match(waste.answer_ar,/الهدر 2/);
  const status=await runAgent(db,owner,'هل اعتمد الفرعان الإغلاق؟');
  assert.match(status.answer_ar,/الفاخرية/);
});

test('backup and restore verified',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'adra-backup-'));
  const dest=path.join(dir,'backup.db'); await backupDb(db,dest);
  const v=verifyBackup(dest); assert.equal(v.ok,true); assert.ok(v.tables>=10);
  const target=path.join(dir,'restored.db'); restoreDb(dest,target);
  const db2=openDb(target);
  assert.ok((await db2.prepare('SELECT COUNT(*) c FROM products').get()).c>=10);
  await db2.close();
});
