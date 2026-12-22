'use strict';
const test=require('node:test'); const assert=require('node:assert/strict');
const {openDb}=require('../src/db'); const {seed}=require('../src/seed');
const {login}=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const fb=require('../src/field-best');
const x20lab=require('../src/x20-lab');
async function fixture(){
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const products=await mv.listProducts(db,owner);
  const branches=await db.prepare('SELECT * FROM branches WHERE org_id=? ORDER BY id').all(owner.org_id);
  return {db,owner,orgId:owner.org_id,products,branches,
    byName:n=>products.find(p=>p.name===n),
    grape:products.find(p=>p.category==='ورق عنب')};
}
test('1 partial: warn default allows, block rejects with reason, owner override',async()=>{
  const {db,owner,branches,byName}=await fixture();
  const gate=await fb.branchGate(db,owner.org_id,branches[0].id);
  assert.equal(gate.mode,'warn'); assert.equal(gate.allowed,true);
  assert.ok(gate.reasons.length>=1);
  await fb.setConfig(db,owner,{partial_mode:'block'});
  await assert.rejects(()=>ops.createOrder(db,{branch_id:branches[0].id,customer_name:'ع',
    customer_phone:'0500000009',fulfillment:'delivery',customer_address:'حي',
    items:[{product_id:byName('كبة').id,qty:5}]}),/غير متاح الآن/);
  const ok=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'ع',
    customer_phone:'0500000009',items:[{product_id:byName('كبة').id,qty:5}],owner_override:true});
  assert.ok(ok.code); await db.close();
});
test('2+8 catalog: dedup display, coords flag, best threshold, QR source',async()=>{
  const {db,owner,branches,byName}=await fixture();
  const o=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'ع',
    customer_phone:'0500000009',source_ref:'qr-test',
    items:[{product_id:byName('كبة').id,qty:5}]});
  const cat=await ops.storeCatalog(db);
  assert.ok(cat.branches.every(b=>!/^(.+) — \1 —/.test(b.display_name)));
  assert.ok(cat.branches.some(b=>b.coords_missing===true));
  const kubba=cat.products.find(p=>p.name==='كبة');
  assert.equal(kubba.best_seller_rank,null,'one order below threshold 5');
  assert.equal(kubba.best_seller_min_orders,5);
  const qr=await fb.branchQr(db,owner.org_id);
  assert.ok(qr.branches[0].store_path.includes('src=qr-'));
  assert.ok(qr.branches.flatMap(b=>b.sources).some(s=>s.source==='qr-test'&&s.orders===1));
  await db.close();
});
test('3 invoice photo: original saved, manual rows, owner approve updates cost + price alert',async()=>{
  const {db,owner}=await fixture();
  await db.prepare(`INSERT INTO ingredients(org_id,name,unit,unit_cost,created_at,updated_at)
    VALUES(?,'ورق عنب خام','كجم',20,?,?)`).run(owner.org_id,new Date().toISOString(),new Date().toISOString());
  const inv=await fb.createInvoiceDraft(db,owner,{supplier:'مورد',invoice_no:'F1',
    filename:'inv.jpg',mime:'image/jpeg',
    content_base64:Buffer.from('fake-image').toString('base64'),
    rows:[{ingredient:'ورق عنب خام',qty:10,unit:'كجم',unit_cost:25}]});
  assert.equal(inv.has_file,true); assert.equal(inv.vision_activated,false);
  const row=await db.prepare('SELECT data FROM supplier_invoices WHERE id=?').get(inv.id);
  assert.ok(row.data);
  const r=await fb.approveInvoice(db,owner,inv.id);
  assert.equal(r.price_changes[0].old_cost,20); assert.equal(r.price_changes[0].new_cost,25);
  const ing=await db.prepare("SELECT unit_cost FROM ingredients WHERE name='ورق عنب خام'").get();
  assert.equal(Number(ing.unit_cost),25);
  const dup=await fb.approveInvoice(db,owner,inv.id); assert.equal(dup.duplicate,true);
  await db.close();
});
test('4 labor: insufficient labelled, peak from real orders',async()=>{
  const {db,owner,branches,byName}=await fixture();
  let plan=await fb.laborPlan(db,owner.org_id,{branch_id:branches[0].id});
  assert.equal(plan.branches[0].sufficient,false);
  for(let i=0;i<6;i++)await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'ع',
    customer_phone:'0500000009',items:[{product_id:byName('كبة').id,qty:5}]});
  plan=await fb.laborPlan(db,owner.org_id,{branch_id:branches[0].id});
  assert.equal(plan.branches[0].sufficient,true);
  assert.ok(plan.branches[0].peak_hours.length>=1);
  assert.equal(plan.branches[0].labor_cost_28d_sar,null);
  const draft=await fb.createLaborDraft(db,owner,{branch_id:branches[0].id});
  assert.ok(draft.created_shift_ids.length>=1);
  await db.close();
});
test('5 route promise order + proof threshold off by default',async()=>{
  const {db,owner}=await fixture();
  const cfg=await fb.getConfig(db,owner.org_id);
  assert.equal(cfg.proof_photo_threshold_sar,null);
  assert.equal(fb.proofRequired(cfg,{total_sar:9999}),false);
  await fb.setConfig(db,owner,{proof_photo_threshold_sar:100});
  const cfg2=await fb.getConfig(db,owner.org_id);
  assert.equal(fb.proofRequired(cfg2,{total_sar:150}),true);
  assert.equal(fb.proofRequired(cfg2,{total_sar:50}),false);
  const route=await fb.promiseRoute(db,owner,{});
  assert.ok(Array.isArray(route.stops)); assert.equal(route.warn_minutes,15);
  await db.close();
});
test('6 batch QR FEFO recall trace',async()=>{
  const {db,owner,orgId,grape,branches}=await fixture();
  await x20lab.ensureX20LabTables(db);
  const b1=await x20lab.createBatch(db,orgId,{lab_key:'unaizah-lab',product_id:grape.id,
    dest_branch_id:branches[0].id,qty:50});
  const b2=await x20lab.createBatch(db,orgId,{lab_key:'unaizah-lab',product_id:grape.id,
    dest_branch_id:branches[0].id,qty:30});
  await fb.batchMeta(db,orgId,{id:b1.id,qty:50},{expires_at:'2026-12-25',cost_sar:100,waste_qty:2,yield_qty:48});
  await fb.batchMeta(db,orgId,{id:b2.id,qty:30},{expires_at:'2026-12-24'});
  const fefo=await fb.labFefo(db,orgId);
  assert.equal(fefo.batches[0].id,b2.id,'earliest expiry first');
  assert.ok(fefo.batches[0].meta.batch_code.startsWith('ADRA-B'));
  const rec=await fb.recallBatch(db,owner,b2.id,{reason:'شكوى جودة'});
  assert.ok(rec.branches_affected.includes(branches[0].id));
  const trace=await fb.batchTrace(db,orgId,rec.batch_code);
  assert.equal(trace.meta.recalled,1);
  await db.close();
});
test('7 logical backup + health actuals',async()=>{
  const {db,owner}=await fixture();
  const bk=await fb.logicalBackup(db,owner);
  assert.ok(bk.checksum); assert.ok(bk.counts.branches>=2);
  await fb.recordHealth(db,owner.org_id,'client_error','test');
  const h=await fb.health(db,owner.org_id);
  assert.ok(h.events.some(e=>e.kind==='client_error'));
  assert.ok(h.last_backups.length>=1);
  await db.close();
});
