'use strict';
const test=require('node:test'); const assert=require('node:assert');
const { openDb }=require('../src/db'); const { seed, ensureRiyadhBranch }=require('../src/seed');
const { login }=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const growth=require('../src/growth'); const launch=require('../src/launch');

async function fixture(){
  const db=openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgrF=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  const products=await mv.listProducts(db,owner);
  return { db,owner,mgrF,branches:owner.branches,byName:n=>products.find(p=>p.name===n) };
}

test('Riyadh branch: seeded once, owner linked, Unaizah manager isolated, no invented location',async()=>{
  const {db,owner,mgrF,branches}=await fixture();
  assert.equal(branches.length,3);
  const riyadh=branches.find(b=>b.slug==='riyadh');
  assert.ok(riyadh); assert.equal(riyadh.name_ar,'الرياض'); assert.equal(riyadh.city,'الرياض');
  assert.equal(mgrF.branches.length,1);
  assert.ok(!mgrF.branches.some(b=>b.slug==='riyadh'));
  const again=await ensureRiyadhBranch(db,owner.org_id);
  assert.equal(again.created,false); assert.equal(again.branch.id,riyadh.id);
  const cat=await ops.storeCatalog(db);
  const rb=cat.branches.find(b=>b.slug==='riyadh');
  assert.ok(rb); assert.equal(rb.city,'الرياض');
  assert.equal(rb.lat??null,null); assert.equal(rb.lng??null,null); // no invented location
  assert.match(cat.delivery_by_branch[riyadh.id].policy_label,/داخل الرياض/);
  assert.match(cat.delivery_by_branch[branches[0].id].policy_label,/داخل عنيزة/);
  assert.equal(cat.products.length,20);
  await db.close();
});

test('Riyadh delivery scope: 50+ free inside Riyadh, far under 50 = 10, near free',async()=>{
  const {db,owner}=await fixture();
  const s=await ops.getSettings(db,owner.org_id);
  const free=growth.quoteDelivery(s,{fulfillment:'delivery',subtotal:50,near:false,branch_city:'الرياض'});
  assert.equal(free.fee,0); assert.match(free.reason,/داخل الرياض/);
  const far=growth.quoteDelivery(s,{fulfillment:'delivery',subtotal:49,near:false,branch_city:'الرياض'});
  assert.equal(far.fee,10); assert.match(far.zone,/داخل الرياض/);
  const near=growth.quoteDelivery(s,{fulfillment:'delivery',subtotal:10,near:true,branch_city:'الرياض'});
  assert.equal(near.fee,0);
  await db.close();
});

test('acceptance order per branch in isolated test data + closing isolation',async()=>{
  const {db,owner,branches,byName}=await fixture();
  const kubba=byName('كبة');
  for(const b of branches){
    await mv.saveReceiving(db,owner,b.id,mv.today(),[{product_id:kubba.id,received:30}]);
    const o=await ops.createOrder(db,{branch_id:b.id,customer_name:'عميل تجريبي',
      customer_phone:'0500000099',customer_address:'حي تجريبي',fulfillment:'delivery',
      delivery_near:false,items:[{product_id:kubba.id,qty:25}],channel:'store'}); // 50 SAR
    assert.equal(o.delivery_fee,0,b.name_ar);
    assert.match(o.delivery_fee_reason,new RegExp('داخل '+b.city));
    const view=await mv.dayView(db,owner,b.id,mv.today());
    assert.equal(view.day.branch,b.name_ar);
  }
  const first=await launch.firstDay(db,owner,{branch_id:branches.find(b=>b.slug==='riyadh').id,env:{}});
  assert.equal(first.branch.city,'الرياض');
  assert.equal(first.branches.length,3);
  assert.match(first.items.find(i=>i.key==='delivery_fees').detail,/داخل الرياض/);
  assert.equal(first.items.find(i=>i.key==='branch_coordinates').done,false);
  await db.close();
});
