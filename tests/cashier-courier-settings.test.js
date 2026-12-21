'use strict';
const test=require('node:test'); const assert=require('node:assert');
const fs=require('node:fs'); const path=require('node:path');
const {openDb}=require('../src/db'); const {seed}=require('../src/seed');
const {login}=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const growth=require('../src/growth'); const delivery=require('../src/delivery');

async function fixture(){
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgr=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  const byCity=c=>owner.branches.filter(b=>b.city===c);
  return {db,owner,mgr,byCity};
}

test('readiness: owner city targets 2/3/5/1/1, added/remaining, no double count linked profile',async()=>{
  const {db,owner,byCity}=await fixture();
  assert.deepEqual(delivery.COURIER_CITY_TARGETS,
    {'عنيزة':2,'بريدة':3,'حائل':5,'الرياض':1,'الرس':1});
  const unaizah=byCity('عنيزة')[0], hail=byCity('حائل')[0];
  await delivery.createCourierProfile(db,owner,{name:'مندوب عنيزة اختبار',phone:'0500000101',branch_ids:[unaizah.id]});
  const acct=await ops.createCourier(db,owner,{name:'حساب حائل اختبار',email:'hail-c@test.local',
    password:'courier-pass-123',phone:'0500000102',branch_ids:[hail.id]});
  const linked=await delivery.createCourierProfile(db,owner,{name:'حساب حائل اختبار',phone:'0500000103',branch_ids:[hail.id]});
  await db.prepare('UPDATE courier_profiles SET user_id=? WHERE id=?').run(acct.id,linked.id);
  const stopped=await delivery.createCourierProfile(db,owner,{name:'موقوف بريدة',phone:'0500000104',branch_ids:[byCity('بريدة')[0].id]});
  await delivery.updateCourierProfile(db,owner,stopped.id,{active:false});
  const r=await delivery.courierReadiness(db,owner);
  const city=c=>r.cities.find(x=>x.city===c);
  assert.equal(city('عنيزة').required,2); assert.equal(city('عنيزة').added,1);
  assert.equal(city('عنيزة').remaining,1);
  assert.equal(city('بريدة').required,3); assert.equal(city('بريدة').added,0);
  assert.equal(city('بريدة').inactive,1); assert.equal(city('بريدة').remaining,3);
  assert.equal(city('حائل').required,5); assert.equal(city('حائل').added,1,'linked profile+account counted once');
  assert.equal(city('الرياض').required,1); assert.equal(city('الرس').required,1);
  assert.equal(r.totals.required,12);
  assert.ok(r.branches.length>=9,'per-branch rows for the 9 open branches');
  assert.ok(r.branches.every(b=>b.city!=='حفر الباطن'),'coming-soon city excluded');
  await db.close();
});

test('cashier settings permissions: manager own branch only, supervisor cannot add/remove',async()=>{
  const {db,owner,mgr,byCity}=await fixture();
  const mine=mgr.branches[0];
  const other=byCity('حائل')[0];
  const own=await delivery.createCourierProfile(db,mgr,{name:'مندوب فرع المدير',phone:'0500000201',branch_ids:[mine.id]});
  assert.ok(own.id);
  await assert.rejects(()=>delivery.createCourierProfile(db,mgr,
    {name:'مندوب فرع آخر',phone:'0500000202',branch_ids:[other.id]}),/فرع|صلاحية|غير مصرح/);
  const foreign=await delivery.createCourierProfile(db,owner,{name:'مندوب حائل',phone:'0500000203',branch_ids:[other.id]});
  await assert.rejects(()=>delivery.updateCourierProfile(db,mgr,foreign.id,{active:false}),/ليس في فرعك/);
  await assert.rejects(()=>delivery.deleteCourierProfile(db,mgr,foreign.id),/ليس في فرعك/);
  const sup=(await growth.createStaff(db,owner,{name:'مشرف اختبار',email:'sup-c@test.local',
    password:'supervisor-pass',role:'branch_supervisor',branch_ids:[mine.id]}));
  const supUser=(await login(db,'sup-c@test.local','supervisor-pass')).user;
  await assert.rejects(()=>delivery.createCourierProfile(db,supUser,
    {name:'مندوب مشرف',phone:'0500000204',branch_ids:[mine.id]}),/مدير الفرع فقط/);
  await assert.rejects(()=>delivery.deleteCourierProfile(db,supUser,own.id),/مدير الفرع فقط/);
  const scoped=await delivery.courierReadiness(db,mgr);
  assert.equal(scoped.scope,'فروعك فقط');
  assert.ok(scoped.branches.every(b=>mgr.branches.some(x=>x.id===b.branch_id)));
  await db.close();
});

test('delete profile: no-history deleted with audit; history or linked account must stop instead',async()=>{
  const {db,owner,byCity}=await fixture();
  const b=byCity('الرياض')[0];
  const fresh=await delivery.createCourierProfile(db,owner,{name:'بلا تاريخ',phone:'0500000301',branch_ids:[b.id]});
  const del=await delivery.deleteCourierProfile(db,owner,fresh.id);
  assert.equal(del.deleted,true);
  assert.equal(await db.prepare('SELECT id FROM courier_profiles WHERE id=?').get(fresh.id),undefined);
  const aud=await db.prepare("SELECT * FROM audit_log WHERE action='courier_profile.delete' AND entity=?")
    .get('courier_profile:'+fresh.id);
  assert.ok(aud,'delete audited');
  const products=await mv.listProducts(db,owner);
  const withHist=await delivery.createCourierProfile(db,owner,{name:'له تاريخ',phone:'0500000302',branch_ids:[b.id]});
  const o=await ops.createOrder(db,{branch_id:b.id,customer_name:'عميل اختبار حذف',
    customer_phone:'0500000309',customer_address:'حي',fulfillment:'delivery',channel:'store',
    items:[{product_id:products[0].id,qty:5}]});
  await delivery.assignCourier(db,owner,o.id,{courier_profile_id:withHist.id});
  await assert.rejects(()=>delivery.deleteCourierProfile(db,owner,withHist.id),/تاريخ.*أوقفه بدل حذفه/);
  const stopped=await delivery.updateCourierProfile(db,owner,withHist.id,{active:false});
  assert.equal(stopped.active,false,'stop keeps history');
  const acct=await ops.createCourier(db,owner,{name:'مرتبط',email:'linked-c@test.local',
    password:'courier-pass-123',phone:'0500000303',branch_ids:[b.id]});
  const linked=await delivery.createCourierProfile(db,owner,{name:'مرتبط',phone:'0500000304',branch_ids:[b.id]});
  await db.prepare('UPDATE courier_profiles SET user_id=? WHERE id=?').run(acct.id,linked.id);
  await assert.rejects(()=>delivery.deleteCourierProfile(db,owner,linked.id),/مرتبط بحساب دخول/);
  await db.close();
});

test('dropdown candidates stay branch-only and cashier settings UI is wired',async()=>{
  const {db,owner,byCity}=await fixture();
  const b=byCity('بريدة')[0], other=byCity('حائل')[0];
  const here=await delivery.createCourierProfile(db,owner,{name:'مندوب بريدة',phone:'0500000401',branch_ids:[b.id]});
  await delivery.createCourierProfile(db,owner,{name:'مندوب حائل بعيد',phone:'0500000402',branch_ids:[other.id]});
  const products=await mv.listProducts(db,owner);
  const o=await ops.createOrder(db,{branch_id:b.id,customer_name:'عميل قائمة',
    customer_phone:'0500000409',customer_address:'حي',fulfillment:'delivery',channel:'store',
    items:[{product_id:products[0].id,qty:5}]});
  const sug=await delivery.assignmentSuggestion(db,owner,o.id);
  assert.ok(sug.candidates.some(c=>c.key==='p:'+here.id&&c.eligible));
  const cross=sug.candidates.find(c=>c.name==='مندوب حائل بعيد');
  assert.ok(cross.reasons.some(r=>/فرع آخر/.test(r)),
    'other-city courier flagged cross-branch; cashier dropdown filters it out');
  const pub=path.join(__dirname,'..','public');
  const index=fs.readFileSync(path.join(pub,'index.html'),'utf8');
  assert.match(index,/إعدادات الكاشير — إضافة وإزالة المناديب/);
  assert.match(index,/id="dcAddCourier"/); assert.match(index,/id="dcReadiness"/);
  const app12=fs.readFileSync(path.join(pub,'app12.js'),'utf8');
  assert.match(app12,/\/api\/couriers\/readiness/);
  assert.match(app12,/data-dc-profile-delete/);
  assert.match(app12,/method:'DELETE'/);
  assert.match(app12,/dcCandidates/); assert.match(app12,/\.filter\(c=>c\.branches\.includes\(branchId\)\)/,'dropdown branch-only filter');
  await db.close();
});
