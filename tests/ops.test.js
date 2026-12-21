'use strict';
const test=require('node:test'); const assert=require('node:assert');
const { openDb }=require('../src/db'); const { seed }=require('../src/seed');
const { login }=require('../src/auth'); const mv=require('../src/movement'); const ops=require('../src/ops');
const { createHandler }=require('../src/server'); const http=require('node:http');
const { parseVoiceEntry }=require('../public/voice-parse.js');

async function fixture(){
  const db=openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgrF=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  const branches=owner.branches; const products=await mv.listProducts(db,owner);
  return { db,owner,mgrF,branches,products,
    byName:n=>products.find(p=>p.name===n) };
}
test('alerts: late close + escalation + waste limit, deduped and ackable',async()=>{
  const {db,owner,branches,byName}=await fixture();
  const b=branches[0], today=mv.today();
  await mv.saveReceiving(db,owner,b.id,today,[{product_id:byName('كبة').id,received:100}]);
  await mv.saveClosingDraft(db,owner,b.id,today,[{product_id:byName('كبة').id,closing_remaining:80,waste_damaged:20}]);
  await ops.setSettings(db,owner,{open_time:'00:00',close_time:'00:01',close_time_slots:'00:01',escalation_minutes:'1',waste_limit_pct:'5'});
  const rows=await ops.listAlerts(db,owner,{status:'open'});
  assert.ok(rows.some(a=>a.kind==='late_close'&&a.level===2),'escalated late close');
  assert.ok(rows.some(a=>a.kind==='waste_limit'),'waste 20% > 5% limit');
  const again=await ops.listAlerts(db,owner,{status:'open'});
  assert.equal(again.length,rows.length,'dedupe: no duplicates on recheck');
  await ops.ackAlert(db,owner,rows[0].id);
  assert.ok(!(await ops.listAlerts(db,owner,{status:'open'})).some(a=>a.id===rows[0].id));
  await db.close();
});
test('forecast v2 + owner decision + weekly comparison',async()=>{
  const {db,owner,branches,byName}=await fixture(); const b=branches[0];
  for(let i=1;i<=8;i++){ const date=ops.addDays(mv.today(),-i);
    await mv.saveReceiving(db,owner,b.id,date,[{product_id:byName('كبة').id,received:100}]);
    await mv.saveClosingDraft(db,owner,b.id,date,[{product_id:byName('كبة').id,closing_remaining:20}]);
    await mv.approveClose(db,owner,b.id,date); }
  const f=await ops.forecastV2(db,owner,b.id);
  const kubba=f.rows.find(r=>r.product==='كبة');
  assert.equal(kubba.avg_7d,80); assert.ok(kubba.suggested_received>=0);
  assert.match(kubba.kind,/توقع/);
  await ops.saveForecastDecision(db,owner,{branch_id:b.id,product_id:byName('كبة').id,
    target_date:f.target_date,suggested_qty:kubba.suggested_received,approved_qty:90});
  const f2=await ops.forecastV2(db,owner,b.id);
  assert.equal(f2.rows.find(r=>r.product==='كبة').approved_qty,90);
  const w=await ops.weeklyComparison(db,owner);
  assert.equal(w.branches.length,3); assert.ok(w.biggest_differences.length>=1);
  const now=await ops.todayNow(db,owner); assert.equal(now.branches.length,3);
  await db.close();
});
test('store catalog: only approved prices, min qty, order + tracking',async()=>{
  const {db,branches,byName}=await fixture();
  const cat=await ops.storeCatalog(db);
  assert.equal(cat.products.find(p=>p.name==='كبة').price,2);
  assert.equal(cat.products.find(p=>p.name==='ورق عنب كلاسيك').price,1,'owner-confirmed piece price');
  assert.equal(cat.products.find(p=>p.name==='بوكس ملفوف 30 حبة').price,30,'box pieces equal price');
  await assert.rejects(()=>ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل اختبار',
    customer_phone:'0500000000',items:[{product_id:byName('كبة').id,qty:3}]}),/الحد الأدنى 5/);
  const o=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل اختبار موسوم',
    customer_phone:'0500000000',items:[{product_id:byName('كبة').id,qty:10},{product_id:byName('فتة درة العنب صغير').id,qty:1}]});
  assert.equal(o.total_sar,30); assert.equal(o.total_complete,1); assert.equal(o.status,'new');
  const tracked=await ops.trackOrder(db,o.code,o.tracking_token);
  assert.equal(tracked.status_ar,'جديد'); assert.equal(tracked.delivery_code,o.delivery_code);
  await assert.rejects(()=>ops.trackOrder(db,o.code,'wrong'),/غير صالح/);
  await db.close();
});
test('courier lifecycle, isolation, delivery code, closing equation link',async()=>{
  const {db,owner,mgrF,branches,byName}=await fixture(); const b=branches[0];
  const courier=await ops.createCourier(db,owner,{name:'مندوب اختبار',email:'courier@test.local',
    password:'courier-pass-123',branch_ids:[b.id]});
  const courierUser=(await login(db,'courier@test.local','courier-pass-123')).user;
  assert.equal(courierUser.role,'courier');
  const o=await ops.createOrder(db,{branch_id:b.id,customer_name:'عميل اختبار',customer_phone:'0500000000',
    items:[{product_id:byName('كبة').id,qty:10}]});
  assert.equal((await ops.listOrders(db,courierUser)).length,0,'unassigned courier sees nothing');
  for(const s of ['confirmed','preparing','ready'])
    await ops.transitionOrder(db,mgrF,o.id,{status:s});
  await assert.rejects(()=>ops.transitionOrder(db,mgrF,o.id,{status:'out_for_delivery'}),/أسند/);
  await ops.transitionOrder(db,mgrF,o.id,{status:'out_for_delivery',courier_id:courier.id});
  assert.equal((await ops.listOrders(db,courierUser)).length,1);
  await assert.rejects(()=>ops.transitionOrder(db,courierUser,o.id,{status:'delivered',delivery_code:'0000'}),/رمز/);
  const done=await ops.transitionOrder(db,courierUser,o.id,{status:'delivered',delivery_code:o.delivery_code});
  assert.equal(done.status,'delivered'); assert.ok(done.events.length>=5);
  // closing equation: delivered 10 must fit inside computed sold
  const today=mv.today();
  await mv.saveReceiving(db,mgrF,b.id,today,[{product_id:byName('كبة').id,received:100}]);
  let view=await mv.saveClosingDraft(db,mgrF,b.id,today,[{product_id:byName('كبة').id,closing_remaining:95}]);
  assert.ok(view.errors.some(e=>e.includes('طلبات العملاء')),'sold 5 < delivered 10 blocked');
  view=await mv.saveClosingDraft(db,mgrF,b.id,today,[{product_id:byName('كبة').id,closing_remaining:85}]);
  assert.equal(view.errors.length,0);
  assert.equal(view.lines.find(l=>l.product_name==='كبة').orders_qty,10);
  await db.close();
});
test('whatsapp: wa.me links, official API honestly not configured',async()=>{
  const {db,owner,branches,byName}=await fixture();
  assert.equal(ops.whatsappStatus({}).official_api_configured,false);
  const link=ops.waLink('966500000000','طلب اختبار');
  assert.match(link,/^https:\/\/wa\.me\/966500000000\?text=/);
  const sent=await ops.whatsappSend(db,{orgId:owner.org_id,phone:'0500000000',text:'اختبار'},{});
  assert.equal(sent.sent,false); assert.equal(sent.reason,'whatsapp_not_configured');
  assert.equal((await ops.whatsappWebhookVerify({'hub.mode':'subscribe','hub.verify_token':'x','hub.challenge':'1'},{})).ok,false);
  const ok=await ops.whatsappWebhookVerify({'hub.mode':'subscribe','hub.verify_token':'secret','hub.challenge':'42'},
    {WHATSAPP_VERIFY_TOKEN:'secret'});
  assert.equal(ok.challenge,'42');
  const stored=await ops.whatsappWebhookReceive(db,{entry:[{changes:[{value:{messages:[
    {from:'966500000000',id:'wamid.test',text:{body:'أريد طلباً'}}]}}]}]});
  assert.equal(stored.stored,1);
  const report=await ops.dayReport(db,owner,branches[0].id);
  assert.match(report.html,/حفظ PDF/); assert.match(report.svg,/<svg/); assert.match(report.text,/تقرير إغلاق/);
  await db.close();
});
test('voice parser fills for review; scan lookup product/transfer/order',async()=>{
  const {db,owner,branches,byName}=await fixture();
  const parsed=parseVoiceEntry('استلمت ورق عنب كلاسيك مية وكبة ٢٠',
    [{id:1,name:'ورق عنب كلاسيك'},{id:6,name:'كبة'}]);
  assert.equal(parsed.needs_review,true);
  assert.deepEqual(parsed.fills.map(f=>[f.product_id,f.qty]),[[1,100],[6,20]]);
  await mv.updateProduct(db,owner,byName('كبة').id,{barcode:'628000000001',waste_limit_pct:8});
  const hit=await ops.scanLookup(db,owner,'628000000001');
  assert.equal(hit.kind,'product'); assert.equal(hit.product.name,'كبة');
  await assert.rejects(()=>ops.scanLookup(db,owner,'unknown-code'),/غير معروف/);
  await db.close();
});
test('HTTP: public store + courier isolation guard',async()=>{
  const db=openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  await ops.createCourier(db,owner,{name:'مندوب',email:'c2@test.local',password:'courier-pass-123',branch_ids:[owner.branches[0].id]});
  const courierToken=(await login(db,'c2@test.local','courier-pass-123')).token;
  const server=http.createServer(createHandler({db}));
  await new Promise(r=>server.listen(0,r)); const base=`http://127.0.0.1:${server.address().port}`;
  try{
    const cat=await fetch(base+'/api/store/catalog').then(r=>r.json());
    assert.ok(cat.products.length>=10); assert.equal(cat.branches.length,3);
    const kubba=cat.products.find(p=>p.name==='كبة');
    const created=await fetch(base+'/api/store/orders',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({branch_id:cat.branches[0].id,customer_name:'عميل اختبار',customer_phone:'0500000000',
        items:[{product_id:kubba.id,qty:5}]})});
    assert.equal(created.status,201);
    const forbidden=await fetch(base+'/api/dashboard',{headers:{Authorization:'Bearer '+courierToken}});
    assert.equal(forbidden.status,403,'courier cannot reach dashboard');
    const mine=await fetch(base+'/api/orders',{headers:{Authorization:'Bearer '+courierToken}});
    assert.equal(mine.status,200);
    const wa=await fetch(base+'/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=x&hub.challenge=1');
    assert.equal(wa.status,501,'official whatsapp not configured, honestly');
  } finally { server.close(); await db.close(); }
});
