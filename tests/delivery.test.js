'use strict';
const test=require('node:test'); const assert=require('node:assert');
const { openDb }=require('../src/db'); const { seed }=require('../src/seed');
const { login }=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const delivery=require('../src/delivery');
const { createHandler }=require('../src/server'); const http=require('node:http');

async function fixture(){
  const db=openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgrF=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  const branches=owner.branches; const products=await mv.listProducts(db,owner);
  return {db,owner,mgrF,branches,products,byName:n=>products.find(p=>p.name===n)};
}
async function courier(db,owner,branch,email='courier7@test.local',extra={}){
  const c=await ops.createCourier(db,owner,{name:'مندوب تحسين',email,
    password:'courier-pass-123',phone:'0500000001',branch_ids:[branch.id],...extra});
  const user=(await login(db,email,'courier-pass-123')).user;
  return {c,user};
}
async function readyOrder(db,owner,branch,product,qty=10,extra={}){
  const o=await ops.createOrder(db,{branch_id:branch.id,customer_name:'عميل اختبار موسوم',
    customer_phone:'0500000002',customer_address:'حي القادسية، شارع اختبار',
    customer_neighborhood:'القادسية',fulfillment:'delivery',
    items:[{product_id:product.id,qty}],...extra});
  for(const s of ['confirmed','preparing','ready']) await ops.transitionOrder(db,owner,o.id,{status:s});
  return ops.getOrder(db,o.id).then(async full=>({...full,tracking_token:o.tracking_token,delivery_code:o.delivery_code}));
}

test('courier management: status, cap, zone, deactivate blocks login',async()=>{
  const {db,owner,branches}=await fixture();
  const {c}=await courier(db,owner,branches[0],'cap@test.local',{courier_zone:'القادسية',courier_max_active:1});
  let rows=await ops.listCouriers(db,owner);
  assert.equal(rows[0].courier_zone,'القادسية'); assert.equal(rows[0].capacity_left,1);
  const upd=await delivery.updateCourier(db,owner,c.id,{courier_status:'busy',courier_max_active:2,courier_zone:'الفاخرية'});
  assert.equal(upd.courier_status_ar,'مشغول'); assert.equal(upd.courier_max_active,2);
  await delivery.updateCourier(db,owner,c.id,{active:false});
  assert.equal(await login(db,'cap@test.local','courier-pass-123'),null,'inactive courier cannot login');
  await delivery.updateCourier(db,owner,c.id,{active:true,courier_status:'available'});
  assert.ok(await login(db,'cap@test.local','courier-pass-123'));
  await db.close();
});

test('assignment suggestion, supervisor assign/reassign, cap, fail delivery, notifications',async()=>{
  const {db,owner,branches,byName}=await fixture(); const b=branches[0];
  const a=await courier(db,owner,b,'a7@test.local',{courier_zone:'القادسية',courier_max_active:1});
  const c2=await courier(db,owner,b,'b7@test.local',{courier_max_active:3});
  const o1=await readyOrder(db,owner,b,byName('كبة'));
  const sug=await delivery.assignmentSuggestion(db,owner,o1.id);
  assert.equal(sug.suggested_courier_id,a.c.id,'same branch + neighborhood wins');
  const assigned=await delivery.assignCourier(db,owner,o1.id,a.c.id);
  assert.match(assigned.courier_whatsapp_link,/wa\.me/);
  const notifs=await delivery.listNotifications(db,a.user);
  assert.ok(notifs.rows.some(n=>n.kind==='order_assigned'),'courier notified in-system');
  const o2=await readyOrder(db,owner,b,byName('كبة'));
  await assert.rejects(()=>delivery.assignCourier(db,owner,o2.id,a.c.id),/حد الطلبات/);
  await delivery.assignCourier(db,owner,o1.id,c2.c.id);
  const failed=await delivery.failDelivery(db,c2.user,o1.id,'العميل لا يرد');
  assert.equal(failed.status,'ready');
  const after=await ops.getOrder(db,o1.id);
  assert.equal(after.courier_id,null); assert.equal(after.delivery_failure_reason,'العميل لا يرد');
  const ownerNotifs=await delivery.listNotifications(db,owner);
  assert.ok(ownerNotifs.rows.some(n=>n.kind==='delivery_failed'));
  await db.close();
});

test('order filters/search, print label, rejection reason, new-order notification',async()=>{
  const {db,owner,branches,byName}=await fixture();
  const o=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل بحث',
    customer_phone:'0555555555',customer_neighborhood:'القادسية',fulfillment:'pickup',
    items:[{product_id:byName('كبة').id,qty:5}]});
  assert.equal((await ops.listOrders(db,owner,{q:o.code})).length,1);
  assert.equal((await ops.listOrders(db,owner,{q:'0555555555'})).length,1);
  assert.equal((await ops.listOrders(db,owner,{branch_id:branches[1].id,q:o.code})).length,0);
  const printed=await delivery.printOrder(db,owner,o.id);
  assert.match(printed.html,/فاتورة \/ ملصق/); assert.match(printed.html,new RegExp(o.code));
  await ops.transitionOrder(db,owner,o.id,{status:'cancelled',note:'نفد الصنف'});
  assert.equal((await ops.getOrder(db,o.id)).rejection_reason,'نفد الصنف');
  const notifs=await delivery.listNotifications(db,owner);
  assert.ok(notifs.rows.some(n=>n.kind==='order_new'));
  await db.close();
});

test('store availability blocks above remaining; work hours only when configured',async()=>{
  const {db,owner,branches,byName}=await fixture(); const b=branches[0]; const today=mv.today();
  await mv.saveReceiving(db,owner,b.id,today,[{product_id:byName('كبة').id,received:12}]);
  await mv.markReady(db,owner,b.id,today);
  const cat=await ops.storeCatalog(db);
  assert.equal(cat.products.find(p=>p.name==='كبة').availability[b.id].remaining_est,12);
  await assert.rejects(()=>ops.createOrder(db,{branch_id:b.id,customer_name:'عميل',
    customer_phone:'0500000003',items:[{product_id:byName('كبة').id,qty:15}]}),/المتاح المتبقي/);
  const ok=await ops.createOrder(db,{branch_id:b.id,customer_name:'عميل',
    customer_phone:'0500000003',items:[{product_id:byName('كبة').id,qty:10}]});
  assert.ok(ok.code);
  await assert.rejects(()=>ops.createOrder(db,{branch_id:b.id,customer_name:'عميل',
    customer_phone:'0500000003',items:[{product_id:byName('كبة').id,qty:5}]}),/المتاح المتبقي/,
    'reserved active order reduces remaining');
  await ops.setSettings(db,owner,{work_hours_enforced:'1',open_time:'00:00',close_time_slots:'00:01'});
  await assert.rejects(()=>ops.createOrder(db,{branch_id:branches[1].id,customer_name:'عميل',
    customer_phone:'0500000003',items:[{product_id:byName('كبة').id,qty:5}]}),/خارج أوقات عمل/);
  await db.close();
});

test('courier performance and daily report',async()=>{
  const {db,owner,branches,byName}=await fixture(); const b=branches[0];
  const {c,user}=await courier(db,owner,b,'perf@test.local');
  const o=await readyOrder(db,owner,b,byName('كبة'));
  await delivery.assignCourier(db,owner,o.id,c.id);
  await ops.transitionOrder(db,user,o.id,{status:'out_for_delivery'});
  await ops.transitionOrder(db,user,o.id,{status:'delivered',delivery_code:o.delivery_code});
  const perf=await delivery.courierPerformance(db,owner);
  const row=perf.rows.find(r=>r.courier_id===c.id);
  assert.equal(row.delivered_today,1); assert.ok(row.avg_delivery_minutes_today!==null);
  assert.match(row.daily_report,/تقرير مندوب/); assert.match(row.whatsapp_link,/wa\.me/);
  const own=await delivery.courierPerformance(db,user);
  assert.equal(own.rows.length,1,'courier sees own performance only');
  await db.close();
});

test('location: explicit consent, shift only, stop deletes, map isolation, customer gate',async()=>{
  const {db,owner,branches,byName}=await fixture(); const b=branches[0];
  const {c,user}=await courier(db,owner,b,'loc@test.local');
  const other=await courier(db,owner,branches[1],'loc2@test.local');
  const o=await readyOrder(db,owner,b,byName('كبة'));
  await delivery.assignCourier(db,owner,o.id,c.id);
  await assert.rejects(()=>delivery.updateCourierLocation(db,user,{lat:26.09,lng:43.98}),/إذن صريح/);
  await delivery.setOwnCourierStatus(db,user,'unavailable');
  await assert.rejects(()=>delivery.updateCourierLocation(db,user,{sharing:true,lat:26.09,lng:43.98}),/أثناء الوردية/);
  await delivery.setOwnCourierStatus(db,user,'available');
  await ops.transitionOrder(db,user,o.id,{status:'out_for_delivery'});
  const saved=await delivery.updateCourierLocation(db,user,{sharing:true,lat:26.09,lng:43.98,accuracy:12});
  assert.equal(saved.order_id,o.id);
  const map=await delivery.courierMap(db,owner,await ops.getSettings(db,owner.org_id));
  assert.equal(map.couriers.find(x=>x.id===c.id).location.lat,26.09);
  assert.equal(map.couriers.find(x=>x.id===other.c.id).location,null);
  await assert.rejects(()=>delivery.courierMap(db,user,{}),/يرى موقعه/);
  let tracked=await ops.trackOrder(db,o.code,o.tracking_token);
  assert.equal(tracked.courier_location,null,'customer location off by default');
  await ops.setSettings(db,owner,{customer_location_tracking_enabled:'1'});
  tracked=await ops.trackOrder(db,o.code,o.tracking_token);
  assert.equal(tracked.courier_location.lat,26.09,'own order only, after admin enables');
  await assert.rejects(()=>ops.trackOrder(db,o.code,'wrong'),/غير صالح/);
  const stopped=await delivery.updateCourierLocation(db,user,{sharing:false});
  assert.match(stopped.note,/حُذفت/);
  const map2=await delivery.courierMap(db,owner,await ops.getSettings(db,owner.org_id));
  assert.equal(map2.couriers.find(x=>x.id===c.id).location,null,'stop deletes coordinates');
  tracked=await ops.trackOrder(db,o.code,o.tracking_token);
  assert.equal(tracked.courier_location,null);
  await db.close();
});

test('HTTP delivery routes + courier isolation + store neighborhood/location',async()=>{
  const db=openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  const ownerLogin=await login(db,'admin@durat.local','adra-admin-change-me');
  const owner=ownerLogin.user;
  const {user}=await courier(db,owner,owner.branches[0],'http7@test.local');
  const courierToken=(await login(db,'http7@test.local','courier-pass-123')).token;
  const server=http.createServer(createHandler({db}));
  await new Promise(r=>server.listen(0,r)); const base=`http://127.0.0.1:${server.address().port}`;
  const auth=t=>({Authorization:'Bearer '+t,'Content-Type':'application/json'});
  try{
    const cat=await fetch(base+'/api/store/catalog').then(r=>r.json());
    const kubba=cat.products.find(p=>p.name==='كبة');
    const created=await fetch(base+'/api/store/orders',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({branch_id:cat.branches[0].id,customer_name:'عميل HTTP',customer_phone:'0500000009',
        customer_address:'عنوان اختبار',customer_neighborhood:'القادسية',customer_lat:26.1,customer_lng:43.99,
        fulfillment:'delivery',items:[{product_id:kubba.id,qty:10}]})});
    assert.equal(created.status,201);
    const order=await created.json(); assert.equal(order.customer_neighborhood,'القادسية');
    const mapForbidden=await fetch(base+'/api/couriers/map',{headers:auth(courierToken)});
    assert.equal(mapForbidden.status,403,'courier cannot see other couriers map');
    const loc=await fetch(base+'/api/courier/location',{method:'POST',headers:auth(courierToken),
      body:JSON.stringify({sharing:true,lat:26.09,lng:43.98,accuracy:20})});
    assert.equal(loc.status,200);
    const map=await fetch(base+'/api/couriers/map',{headers:auth(ownerLogin.token)}).then(r=>r.json());
    assert.equal(map.couriers[0].location.lat,26.09);
    assert.equal(map.map.provider,'OpenStreetMap + Leaflet');
    const notifs=await fetch(base+'/api/notifications',{headers:auth(ownerLogin.token)}).then(r=>r.json());
    assert.ok(notifs.rows.some(n=>n.kind==='order_new'));
  } finally { server.close(); await db.close(); }
});

test('courier profile without login: assign, whatsapp privacy gate, performance',async()=>{
  const {db,owner,branches,byName}=await fixture(); const b=branches[0];
  const prof=await delivery.createCourierProfile(db,owner,{name:'مندوب ملف اختبار',phone:'+966500000777',branch_ids:[b.id]});
  assert.equal(prof.has_login,false);
  assert.equal((await db.prepare("SELECT COUNT(*) n FROM users WHERE phone='+966500000777'").get()).n,0,'no login account created');
  const o=await readyOrder(db,owner,b,byName('كبة'));
  const sug=await delivery.assignmentSuggestion(db,owner,o.id);
  assert.equal(sug.suggested_courier_profile_id,prof.id);
  const assigned=await delivery.assignCourier(db,owner,o.id,{courier_profile_id:prof.id});
  assert.match(assigned.courier_whatsapp_link,/wa\.me\/966500000777/);
  await ops.transitionOrder(db,owner,o.id,{status:'out_for_delivery'});
  let tracked=await ops.trackOrder(db,o.code,o.tracking_token);
  assert.equal(tracked.courier_whatsapp_link,null,'number hidden from customer by default');
  await ops.setSettings(db,owner,{expose_courier_whatsapp_to_customer:'1'});
  tracked=await ops.trackOrder(db,o.code,o.tracking_token);
  assert.match(tracked.courier_whatsapp_link,/wa\.me\/966500000777/,'only own out-for-delivery order after admin enables');
  await ops.transitionOrder(db,owner,o.id,{status:'delivered'});
  tracked=await ops.trackOrder(db,o.code,o.tracking_token);
  assert.equal(tracked.courier_whatsapp_link,null,'hidden again after delivery');
  const perf=await delivery.courierPerformance(db,owner);
  const row=perf.rows.find(r=>r.courier_profile_id===prof.id);
  assert.equal(row.delivered_today,1); assert.equal(row.has_login,false);
  await db.close();
});
