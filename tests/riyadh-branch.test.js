'use strict';
const test=require('node:test'); const assert=require('node:assert');
const { openDb }=require('../src/db'); const { seed, ensureRiyadhBranch }=require('../src/seed');
const { login }=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const growth=require('../src/growth'); const launch=require('../src/launch'); const delivery=require('../src/delivery');

async function fixture(){
  const db=openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgrF=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  const products=await mv.listProducts(db,owner);
  return { db,owner,mgrF,branches:owner.branches,byName:n=>products.find(p=>p.name===n) };
}

test('Riyadh branch: seeded once, owner linked, Unaizah manager isolated, owner location/contact/manager',async()=>{
  const {db,owner,mgrF,branches}=await fixture();
  assert.equal(branches.length,10);
  const riyadh=branches.find(b=>b.slug==='riyadh');
  assert.ok(riyadh); assert.equal(riyadh.name_ar,'الرياض'); assert.equal(riyadh.city,'الرياض');
  assert.equal(mgrF.branches.length,1);
  assert.ok(!mgrF.branches.some(b=>b.slug==='riyadh'));
  const again=await ensureRiyadhBranch(db,owner.org_id);
  assert.equal(again.created,false); assert.equal(again.branch.id,riyadh.id);
  const cat=await ops.storeCatalog(db);
  const rb=cat.branches.find(b=>b.slug==='riyadh');
  assert.ok(rb); assert.equal(rb.city,'الرياض');
  assert.equal(rb.lat,24.812827); assert.equal(rb.lng,46.799237);
  assert.equal(rb.maps_url,'https://maps.app.goo.gl/K6NxK68H7zPsdbrP7?g_st=AC');
  assert.equal(rb.phone,'0531914993'); assert.equal(rb.whatsapp_number,'966531914993');
  assert.equal(rb.manager_name,'أبو مانع');
  assert.equal(cat.whatsapp_number,''); // Unaizah/global number unchanged by Riyadh branch contact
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
  for(const b of branches.filter(x=>x.slug!=='hafr-albatin')){
    await mv.saveReceiving(db,owner,b.id,mv.today(),[{product_id:kubba.id,received:30}]);
    const o=await ops.createOrder(db,{branch_id:b.id,customer_name:'عميل تجريبي',
      customer_phone:'0500000099',customer_address:'حي تجريبي',fulfillment:'delivery',
      delivery_near:false,items:[{product_id:kubba.id,qty:25}],channel:'store'}); // 50 SAR
    assert.equal(o.delivery_fee,0,b.name_ar);
    assert.match(o.delivery_fee_reason,new RegExp('داخل '+b.city));
    if(b.slug==='riyadh') assert.match(o.whatsapp_link,/wa\.me\/966531914993/);
    const tracked=await ops.trackOrder(db,o.code,o.tracking_token);
    if(b.slug==='riyadh') assert.match(tracked.whatsapp_link,/wa\.me\/966531914993/);
    assert.equal(tracked.courier_whatsapp_link,null); // courier number hidden by default
    const view=await mv.dayView(db,owner,b.id,mv.today());
    assert.equal(view.day.branch,b.name_ar);
  }
  const first=await launch.firstDay(db,owner,{branch_id:branches.find(b=>b.slug==='riyadh').id,env:{}});
  assert.equal(first.branch.city,'الرياض');
  assert.equal(first.branches.length,10);
  assert.match(first.items.find(i=>i.key==='delivery_fees').detail,/داخل الرياض/);
  assert.equal(first.items.find(i=>i.key==='branch_coordinates').done,true);
  await db.close();
});

test('Riyadh courier profile: branch-scoped, no login, hidden from customer by default',async()=>{
  const {db,owner,branches,byName}=await fixture();
  const riyadh=branches.find(b=>b.slug==='riyadh');
  const prof=await delivery.createCourierProfile(db,owner,{name:'مندوب تجريبي',phone:'966500000001',branch_ids:[riyadh.id]});
  assert.equal(prof.has_login,false); assert.deepEqual(prof.branch_ids,[riyadh.id]);
  const kubba=byName('كبة');
  await mv.saveReceiving(db,owner,riyadh.id,mv.today(),[{product_id:kubba.id,received:30}]);
  const o=await ops.createOrder(db,{branch_id:riyadh.id,customer_name:'عميل تجريبي',customer_phone:'0500000099',
    customer_address:'حي تجريبي',fulfillment:'delivery',delivery_near:true,items:[{product_id:kubba.id,qty:5}],channel:'store'});
  const assigned=await delivery.assignCourier(db,owner,o.id,{courier_profile_id:prof.id});
  assert.equal(assigned.courier_profile_id,prof.id);
  const tracked=await ops.trackOrder(db,o.code,o.tracking_token);
  assert.equal(tracked.courier_whatsapp_link,null);
  await db.close();
});
