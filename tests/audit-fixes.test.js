'use strict';
/* تدقيق 2026-12-21 قبل تشغيل الغد: بطء دخول الفروع، توفر غير محدود،
   وأصناف مكررة تتجاوز المتاح. */
const test=require('node:test'); const assert=require('node:assert');
const fs=require('node:fs'); const path=require('node:path');
const {openDb}=require('../src/db'); const {seed}=require('../src/seed');
const {login}=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const growth=require('../src/growth');
const src=f=>fs.readFileSync(path.join(__dirname,'..','src',f),'utf8');

test('audit: login branches endpoint does not re-seed per request',()=>{
  const s=src('server.js');
  const block=s.slice(s.indexOf("'/api/login/branches'"),s.indexOf("'/api/login'"));
  assert.ok(!/await seed\(db\)/.test(block),'seed per login request cost ~5.7s live');
  assert.match(block,/Cache-Control/);
});

test('audit: duplicate order lines merge before availability check',async()=>{
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const b=owner.branches[0];
  const kubba=(await mv.listProducts(db,owner)).find(p=>p.name==='كبة');
  await mv.saveReceiving(db,owner,b.id,mv.today(),[{product_id:kubba.id,received:100}]);
  // 60+60=120 > 100 available: each line alone would pass.
  await assert.rejects(()=>ops.createOrder(db,{branch_id:b.id,
    customer_name:'عميل مكرر',customer_phone:'0500000009',customer_address:'حي',
    fulfillment:'delivery',
    items:[{product_id:kubba.id,qty:60},{product_id:kubba.id,qty:60}]}),
    /المتاح المتبقي/);
  // 30+30 merges into one line of 60 and succeeds.
  const o=await ops.createOrder(db,{branch_id:b.id,
    customer_name:'عميل مكرر',customer_phone:'0500000009',customer_address:'حي',
    fulfillment:'delivery',
    items:[{product_id:kubba.id,qty:30},{product_id:kubba.id,qty:30}]});
  const items=await db.prepare('SELECT qty FROM order_items WHERE order_id=?').all(o.id);
  assert.equal(items.length,1); assert.equal(items[0].qty,60);
  await db.close();
});

test('audit: availability ignores old delivered orders, counts today',async()=>{
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const b=owner.branches[0];
  const kubba=(await mv.listProducts(db,owner)).find(p=>p.name==='كبة');
  await mv.saveReceiving(db,owner,b.id,mv.today(),[{product_id:kubba.id,received:100}]);
  const old=await ops.createOrder(db,{branch_id:b.id,customer_name:'قديم',
    customer_phone:'0500000010',customer_address:'حي',fulfillment:'delivery',
    items:[{product_id:kubba.id,qty:40}]});
  // Backdate it to a delivered order from last week: must not reserve today.
  const past=new Date(Date.now()-7*864e5).toISOString();
  await db.prepare("UPDATE orders SET status='delivered',created_at=?,delivered_at=? WHERE id=?")
    .run(past,past,old.id);
  const cat=await ops.storeCatalog(db);
  const p=cat.products.find(x=>x.id===kubba.id);
  assert.equal(p.availability[b.id].remaining_est,100,'old delivered order must not reserve today');
  await db.close();
});

test('audit: far-away customer flagged for supervisor, not silent free delivery',()=>{
  const approved={delivery_approved:'1',delivery_near_free:'1',delivery_near_minutes:'5',
    delivery_fee_default:'10',delivery_min_order:'0',delivery_free_over:'50'};
  // Unaizah branch coords, customer in Jeddah (~850km).
  const q=growth.quoteDelivery(approved,{fulfillment:'delivery',subtotal:80,
    branch_lat:26.106,branch_lng:44.003,customer_lat:21.485,customer_lng:39.192,
    branch_city:'عنيزة'});
  assert.equal(q.needs_supervisor_confirmation,true);
  assert.match(q.reason,/يؤكد المشرف إمكان التوصيل/);
  const near=growth.quoteDelivery(approved,{fulfillment:'delivery',subtotal:80,
    branch_lat:26.106,branch_lng:44.003,customer_lat:26.11,customer_lng:44.0,
    branch_city:'عنيزة'});
  assert.equal(near.needs_supervisor_confirmation,false);
  const storeJs=fs.readFileSync(path.join(__dirname,'..','public','store.js'),'utf8');
  assert.match(storeJs,/km>60/,'store must not auto-switch city for far customers');
});

const delivery=require('../src/delivery');

test('audit: null coordinates are not 0,0; order stores NULL location',async()=>{
  assert.equal(delivery.validLatLng(null,null),false);
  assert.equal(delivery.validLatLng('',''),false);
  assert.equal(delivery.validLatLng(0,0),false);
  assert.equal(delivery.validLatLng(26.1,44.0),true);
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const kubba=(await mv.listProducts(db,owner)).find(p=>p.name==='كبة');
  const o=await ops.createOrder(db,{branch_id:owner.branches[0].id,
    customer_name:'بلا موقع',customer_phone:'0500000011',customer_address:'حي',
    fulfillment:'delivery',customer_lat:null,customer_lng:null,
    items:[{product_id:kubba.id,qty:5}]});
  const row=await db.prepare('SELECT customer_lat,customer_lng FROM orders WHERE id=?').get(o.id);
  assert.equal(row.customer_lat,null); assert.equal(row.customer_lng,null);
  await assert.rejects(()=>ops.createOrder(db,{branch_id:owner.branches[0].id,
    customer_name:'كسري',customer_phone:'0500000011',customer_address:'حي',
    fulfillment:'delivery',items:[{product_id:kubba.id,qty:5.5}]}),/عدداً صحيحاً/);
  await assert.rejects(()=>ops.createOrder(db,{branch_id:owner.branches[0].id,
    customer_name:'فتحة ماضية',customer_phone:'0500000011',
    scheduled_slot:'2020-01-01T12:00',items:[{product_id:kubba.id,qty:5}]}),/الماضي|غير صالحة/);
  await db.close();
});

test('audit: capacity counts assigned new orders; duplicate phone formats rejected',async()=>{
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const b=owner.branches[0];
  const prof=await delivery.createCourierProfile(db,owner,
    {name:'مندوب سعة',phone:'0500001006',branch_ids:[b.id],max_active:1});
  await assert.rejects(()=>delivery.createCourierProfile(db,owner,
    {name:'نفس الشخص',phone:'+966500001006',branch_ids:[b.id]}),/نفس رقم الواتساب/);
  const kubba=(await mv.listProducts(db,owner)).find(p=>p.name==='كبة');
  const mk=async n=>(await ops.createOrder(db,{branch_id:b.id,customer_name:'عميل '+n,
    customer_phone:'0500000012',customer_address:'حي',fulfillment:'delivery',
    items:[{product_id:kubba.id,qty:5}]}));
  const o1=await mk(1), o2=await mk(2);
  await delivery.assignCourier(db,owner,o1.id,{courier_profile_id:prof.id});
  const rows=await delivery.profileRows(db,owner);
  assert.equal(rows.find(r=>r.id===prof.id).active_orders,1,'new assigned order consumes capacity');
  await assert.rejects(()=>delivery.assignCourier(db,owner,o2.id,{courier_profile_id:prof.id}),
    /حد الطلبات المتزامنة/);
  await db.close();
});

test('audit: concurrent accept/deliver transitions run once',async()=>{
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const b=owner.branches[0];
  const kubba=(await mv.listProducts(db,owner)).find(p=>p.name==='كبة');
  const o=await ops.createOrder(db,{branch_id:b.id,customer_name:'متزامن',
    customer_phone:'0500000013',customer_address:'حي',fulfillment:'delivery',
    items:[{product_id:kubba.id,qty:5}]});
  const [r1,r2]=await Promise.all([
    ops.transitionOrder(db,owner,o.id,{status:'confirmed'}),
    ops.transitionOrder(db,owner,o.id,{status:'confirmed'})]);
  assert.ok(r1.duplicate||r2.duplicate,'one concurrent accept is a duplicate');
  const ev=await db.prepare("SELECT COUNT(*) n FROM order_events WHERE order_id=? AND to_status='confirmed'").get(o.id);
  assert.equal(Number(ev.n),1);
  await db.close();
});

test('audit: branch manager cannot see other-city courier accounts',async()=>{
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgr=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  const hail=owner.branches.find(x=>x.city==='حائل');
  await ops.createCourier(db,owner,{name:'مندوب حائل سري',email:'hail-secret@test.local',
    password:'hail-secret-pass',branch_ids:[hail.id]});
  const seen=await delivery.courierRows(db,mgr);
  assert.ok(!seen.some(c=>c.name==='مندوب حائل سري'),'other-city courier leaked to branch manager');
  await db.close();
});

const push=require('../src/push'); const marketing=require('../src/marketing');
const smart=require('../src/smart');

test('audit2: push endpoint allowlist blocks SSRF hosts',()=>{
  const keys={p256dh:'B'.repeat(87),auth:'A'.repeat(22)};
  assert.throws(()=>push.validateSubscription({endpoint:'https://169.254.169.254/latest',keys}),/غير معروفة/);
  assert.throws(()=>push.validateSubscription({endpoint:'https://evil.example.com/x',keys}),/غير معروفة/);
  assert.ok(push.validateSubscription({endpoint:'https://fcm.googleapis.com/fcm/send/x',keys}));
  assert.ok(push.validateSubscription({endpoint:'https://web.push.apple.com/x',keys}));
  const s=src('push.js');
  assert.match(s,/order_code=\?/,'store push must bind to subscribed order only');
});

test('audit2: coming-soon branch gets no close alerts; yesterday unclosed alerts after opening',async()=>{
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const settings=await ops.getSettings(db,owner.org_id);
  // 10:00 Riyadh today; yesterday started but not closed for first branch
  const y=new Date(Date.parse(mv.today())-864e5).toISOString().slice(0,10);
  const b=owner.branches[0];
  await mv.saveReceiving(db,owner,b.id,y,[{product_id:(await mv.listProducts(db,owner))[0].id,received:10}]);
  const at=new Date(mv.today()+'T07:00:00Z'); // 10:00 Riyadh
  await ops.checkAlerts(db,owner,at);
  const alerts=await db.prepare("SELECT * FROM alerts WHERE kind IN ('late_close','close_reminder')").all();
  const hafr=owner.branches.find(x=>/حفر/.test(x.name_ar||''));
  if(hafr) assert.ok(!alerts.some(a=>a.branch_id===hafr.id),'hafr coming soon must not alert');
  assert.ok(alerts.some(a=>a.branch_id===b.id&&a.kind==='late_close'),
    'yesterday unclosed must still alert at 10am');
  await db.close();
});

test('audit2: owner board counts delivered today by delivered_at, not created_at',async()=>{
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const b=owner.branches[0];
  const p=(await mv.listProducts(db,owner))[0];
  await mv.saveReceiving(db,owner,b.id,mv.today(),[{product_id:p.id,received:500}]);
  const o=await ops.createOrder(db,{branch_id:b.id,customer_name:'لوحة',customer_phone:'0500000011',
    customer_address:'حي',fulfillment:'delivery',items:[{product_id:p.id,qty:10}]});
  const yIso=new Date(Date.now()-864e5).toISOString();
  await db.prepare("UPDATE orders SET status='delivered',created_at=?,delivered_at=?,total_sar=1000 WHERE id=?")
    .run(yIso,new Date().toISOString(),o.id);
  const board=await smart.ownerBoard(db,owner,{});
  assert.equal(board.kpis.sales_sar_today,1000);
  assert.ok(!board.problems.some(x=>/حفر/.test(x.branch||'')),'hafr not a problem');
  await db.close();
});

test('audit2: marketing force/ends/coupon/consent guards',async()=>{
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgr=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  const settings=await ops.getSettings(db,owner.org_id);
  const future=new Date(Date.now()+864e5).toISOString();
  const c=await marketing.createCampaign(db,owner,{title:'مجدولة',channel:'whatsapp',
    audience:'all_consented',branch_id:mgr.branches[0].id,scheduled_at:future,coupon_code:'AUDIT10',coupon_kind:'percent',coupon_value:10},settings);
  await marketing.approveCampaign(db,owner,c.id,settings);
  const r=await marketing.dispatchCampaign(db,mgr,c.id,{force:true},{settings});
  assert.equal(r.dispatched,false,'branch manager force must not dispatch future campaign');
  await db.prepare('UPDATE marketing_campaigns SET scheduled_at=NULL,ends_at=? WHERE id=?')
    .run(new Date(Date.now()-3600e3).toISOString(),c.id);
  await assert.rejects(()=>marketing.dispatchCampaign(db,owner,c.id,{},{settings}),/انتهت الحملة/);
  // coupon mismatch on approve
  const c2=await marketing.createCampaign(db,owner,{title:'تعارض',channel:'store',
    coupon_code:'AUDIT10',coupon_kind:'percent',coupon_value:15},settings);
  await assert.rejects(()=>marketing.approveCampaign(db,owner,c2.id,settings),/قيمة مختلفة/);
  // occasion does not grant marketing consent
  const cust=await db.prepare('SELECT * FROM customers WHERE org_id=? LIMIT 1').get(owner.org_id);
  if(cust){
    await db.prepare('UPDATE customers SET marketing_consent=0 WHERE id=?').run(cust.id);
    await marketing.setCustomerOccasion(db,owner,{phone:cust.phone,consent:true,
      occasion_date:mv.today(),occasion_label:'زواج'});
    const after=await db.prepare('SELECT marketing_consent FROM customers WHERE id=?').get(cust.id);
    assert.equal(Number(after.marketing_consent),0);
  }
  // automation with fake coupon cannot be approved
  const a=await marketing.createAutomation(db,owner,{trigger_key:'inactive',coupon_code:'FAKE99'},settings);
  await assert.rejects(()=>marketing.automationAction(db,owner,a.id,'approve',settings),/غير موجود/);
  await db.close();
});

test('audit2: store back history state not wiped',()=>{
  const s=fs.readFileSync(path.join(__dirname,'..','public','store.js'),'utf8');
  assert.ok(!/replaceState\(null/.test(s),'replaceState(null) wiped adraSection');
});

test('audit2: owner board owner-only; general campaign dispatch owner-only',async()=>{
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgr=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  await assert.rejects(()=>smart.ownerBoard(db,mgr,{}),e=>e.code==='FORBIDDEN');
  const settings=await ops.getSettings(db,owner.org_id);
  const c=await marketing.createCampaign(db,owner,{title:'عامة',channel:'whatsapp',audience:'all_consented'},settings);
  await marketing.approveCampaign(db,owner,c.id,settings);
  await assert.rejects(()=>marketing.dispatchCampaign(db,mgr,c.id,{},{settings}),e=>e.code==='FORBIDDEN');
  await db.close();
});
