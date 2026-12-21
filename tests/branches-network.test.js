'use strict';
const test=require('node:test'); const assert=require('node:assert');
const { openDb }=require('../src/db'); const { seed, DURAT_BRANCHES, DURAT_LABS }=require('../src/seed');
const { login, changePassword, hashPassword }=require('../src/auth');
const ops=require('../src/ops'); const apps=require('../src/apps'); const mv=require('../src/movement');

async function fixture(){
  const db=openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  return { db, owner, branches:owner.branches };
}

test('network: 9 open branches + Hafr coming soon, labs routing, catalog excludes soon',async()=>{
  const {db,owner,branches}=await fixture();
  assert.equal(branches.length,10);
  assert.equal(DURAT_LABS.length,3);
  const cat=await ops.storeCatalog(db);
  assert.equal(cat.branches.length,9);
  assert.equal(cat.coming_soon_branches.length,1);
  assert.equal(cat.coming_soon_branches[0].city,'حفر الباطن');
  const bySlug=Object.fromEntries(cat.branches.map(b=>[b.slug,b]));
  assert.equal(bySlug['buraidah-basatin'].phone,'0536192835');
  assert.equal(bySlug['buraidah-basatin'].lab_name,'معمل عنيزة');
  assert.equal(bySlug['rass'].lab_name,'معمل عنيزة');
  assert.equal(bySlug['hail-wadi'].lab_name,'معمل حائل');
  assert.equal(bySlug['hail-sadyan'].lat,null); // no invented coordinates
  assert.equal(bySlug['riyadh'].lab_name,'معمل الرياض داخل المحل');
  assert.equal(bySlug['hail-naqrah'].username,'hail.naqrah');
  const hafr=branches.find(b=>b.slug==='hafr-albatin');
  const products=await mv.listProducts(db,owner);
  await assert.rejects(()=>ops.createOrder(db,{branch_id:hafr.id,customer_name:'عميل',
    customer_phone:'0500000011',items:[{product_id:products[0].id,qty:1}]}),/قريباً/);
  await db.close();
});

test('branch login username city.branch + forced change at first login, isolation',async()=>{
  const {db,owner,branches}=await fixture();
  const hail=branches.find(b=>b.slug==='hail-wadi');
  // Owner sets a temporary password inside the system (test fixture only).
  const uid=Number((await db.prepare("INSERT INTO users(org_id,email,name,role,password_hash,created_at,must_change_password) VALUES(?,?,?,'branch_manager',?,?,1)")
    .run(owner.org_id,'hail.wadi@durat.local','مدير حائل — الوادي',hashPassword('temporary-test-pass-1'),new Date().toISOString())).lastInsertRowid);
  await db.prepare('INSERT INTO user_branches(user_id,branch_id) VALUES(?,?)').run(uid,hail.id);
  const r=await login(db,'hail.wadi','temporary-test-pass-1');
  assert.ok(r); assert.equal(r.user.must_change_password,true);
  assert.equal(r.user.branches.length,1); assert.equal(r.user.branches[0].slug,'hail-wadi');
  await changePassword(db,r.user,'temporary-test-pass-1','new-branch-pass-123');
  const r2=await login(db,'hail.wadi','new-branch-pass-123');
  assert.equal(r2.user.must_change_password,false);
  assert.equal(await login(db,'hail.wadi','temporary-test-pass-1'),null);
  await db.close();
});

test('factory order carries its lab routing',async()=>{
  const {db,owner,branches}=await fixture();
  const products=await mv.listProducts(db,owner);
  const rass=branches.find(b=>b.slug==='rass');
  const o=await apps.createFactoryOrder(db,owner,{branch_id:rass.id,
    items:[{product_id:products[0].id,qty:10}]});
  assert.equal(o.lab_name,'معمل عنيزة');
  const hail=branches.find(b=>b.slug==='hail-naqrah');
  const o2=await apps.createFactoryOrder(db,owner,{branch_id:hail.id,
    items:[{product_id:products[0].id,qty:10}]});
  assert.equal(o2.lab_name,'معمل حائل');
  await db.close();
});
