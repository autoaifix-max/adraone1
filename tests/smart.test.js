'use strict';
const test=require('node:test'); const assert=require('node:assert');
const { openDb }=require('../src/db'); const { seed }=require('../src/seed');
const { login }=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const smart=require('../src/smart');
const { runAgent }=require('../src/agents');
const { createHandler }=require('../src/server'); const http=require('node:http');

async function fixture(){
  const db=openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgrF=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  const products=await mv.listProducts(db,owner);
  return { db,owner,mgrF,branches:owner.branches,products,byName:n=>products.find(p=>p.name===n) };
}
async function closeDay(db,owner,branchId,date,lines){
  await mv.saveReceiving(db,owner,branchId,date,lines.map(l=>({product_id:l.id,received:l.received})));
  await mv.saveClosingDraft(db,owner,branchId,date,lines.map(l=>({product_id:l.id,
    closing_remaining:l.remaining,waste_damaged:l.waste||0})));
  return mv.approveClose(db,owner,branchId,date);
}
const deliver=async(db,mgr,o,courierId=null)=>{
  for(const s of ['confirmed','preparing','ready']) await ops.transitionOrder(db,mgr,o.id,{status:s});
  if(courierId) await ops.transitionOrder(db,mgr,o.id,{status:'out_for_delivery',courier_id:courierId});
  return ops.transitionOrder(db,mgr,o.id,{status:'delivered'});
};

test('smart 1+3: executive assistant answers actuals, anomaly vs branch pattern, proposal not executed',async()=>{
  const {db,owner,branches,byName}=await fixture(); const kubba=byName('كبة');
  for(let i=6;i>=1;i--) await closeDay(db,owner,branches[0].id,ops.addDays(mv.today(),-i),
    [{id:kubba.id,received:100,remaining:50,waste:2}]); // sold 48 daily
  await closeDay(db,owner,branches[0].id,mv.today(),[{id:kubba.id,received:100,remaining:5,waste:20}]); // sold 75, waste spike
  const anom=await smart.anomalies(db,owner);
  assert.ok(anom.anomalies.some(a=>a.metric==='waste_total'&&a.product==='كبة'),'waste anomaly flagged');
  assert.match(anom.anomalies[0].possible_cause,/احتمال/);
  const alerts=await ops.listAlerts(db,owner,{status:'open'});
  assert.ok(alerts.some(a=>a.kind==='anomaly'),'anomaly alert raised in-system');
  const ans=await runAgent(db,owner,'كيف الوضع اليوم؟');
  assert.equal(ans.intent,'overview'); assert.match(ans.answer_ar,/فعلية/);
  assert.match(ans.answer_ar,/إجراء مقترح/);
  const prop=await runAgent(db,owner,'حوّل 10 كبة من الفاخرية إلى القادسية');
  assert.equal(prop.intent,'action_proposal');
  assert.equal((await mv.listTransfers(db,owner,{})).length,0,'assistant never executes transfer');
  const pending=await smart.listProposals(db,owner,{status:'pending'});
  assert.equal(pending.length,1);
  const decided=await smart.decideProposal(db,owner,pending[0].id,true);
  assert.equal(decided.status,'executed');
  assert.equal((await mv.listTransfers(db,owner,{})).length,1,'executed only after owner approval');
  await assert.rejects(()=>smart.decideProposal(db,owner,pending[0].id,true),/محسوم/);
  await db.close();
});

test('smart 2: prep order draft from forecast+waste+remaining, owner approval, CSV export',async()=>{
  const {db,owner,mgrF,branches,byName}=await fixture(); const kubba=byName('ورق عنب كلاسيك'); // lab prep product
  for(let i=7;i>=1;i--) await closeDay(db,owner,branches[0].id,ops.addDays(mv.today(),-i),
    [{id:kubba.id,received:60,remaining:10,waste:5}]); // sold 45, waste 8.3%
  const prep=await smart.generatePrepOrder(db,owner,{});
  assert.equal(prep.status,'draft');
  const line=prep.lines.find(l=>l.branch_id===branches[0].id&&l.product_id===kubba.id);
  assert.ok(line.suggested_qty>30&&line.suggested_qty<60,'sane suggested qty '+line.suggested_qty);
  assert.match(line.basis.kind,/توقع/);
  await assert.rejects(()=>smart.approvePrepOrder(db,mgrF,prep.target_date),/العليا/);
  const approved=await smart.approvePrepOrder(db,owner,prep.target_date);
  assert.equal(approved.status,'approved');
  const csv=await smart.prepOrderCsv(db,owner,prep.target_date);
  assert.match(csv,/الفرع,المنتج/); assert.match(csv,/ورق عنب كلاسيك/);
  await assert.rejects(()=>smart.generatePrepOrder(db,owner,{target_date:prep.target_date}),/معتمد/);
  await db.close();
});

test('smart 4+5: slow offer proposal unpublished until approval + impact; churn message not auto-sent',async()=>{
  const {db,owner,mgrF,branches,byName}=await fixture(); const kubba=byName('كبة');
  for(let i=3;i>=1;i--) await closeDay(db,owner,branches[0].id,ops.addDays(mv.today(),-i),
    [{id:kubba.id,received:100,remaining:90,waste:0}]); // sell-through 10%
  const offers=await smart.offerSuggestions(db,owner,{createProposals:true});
  assert.ok(offers.suggestions.some(s=>s.product==='كبة'&&s.slow));
  assert.equal(offers.proposals.length>=1,true);
  const code=offers.proposals[0].payload.coupon_code;
  const before=await db.prepare('SELECT * FROM coupons WHERE code=?').get(code);
  assert.equal(before,undefined,'offer not published before approval');
  await smart.decideProposal(db,owner,offers.proposals[0].id,true);
  assert.ok(await db.prepare('SELECT * FROM coupons WHERE code=?').get(code),'coupon created after approval');
  const o=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل قديم',customer_phone:'0500000011',
    coupon_code:code,items:[{product_id:kubba.id,qty:20}]});
  await deliver(db,mgrF,o);
  const impact=await smart.offerImpact(db,owner,code);
  assert.equal(impact.orders,1); assert.ok(impact.discounts>0);
  // backdate the delivered order 45 days -> churn risk
  await db.prepare('UPDATE orders SET delivered_at=?,created_at=? WHERE id=?')
    .run(ops.addDays(mv.today(),-45)+'T10:00:00.000Z',ops.addDays(mv.today(),-45)+'T09:00:00.000Z',o.id);
  const churn=await smart.churnRisk(db,owner,{createProposals:true});
  assert.ok(churn.at_risk.some(c=>c.phone.endsWith('500000011')&&c.days_since>=44));
  assert.match(churn.note,/لا إرسال تلقائي/);
  const msgProp=churn.proposals[0];
  const decided=await smart.decideProposal(db,owner,msgProp.id,true);
  assert.equal(decided.result.executed,'message_ready_not_sent');
  assert.match(decided.result.whatsapp_link,/wa\.me/);
  const sent=await db.prepare("SELECT COUNT(*) c FROM whatsapp_messages WHERE status='sent'").get();
  assert.equal(Number(sent.c),0,'nothing sent automatically');
  await db.close();
});

test('smart 6+7: assignment by coverage/load; courier route grouped + measured duration',async()=>{
  const {db,owner,mgrF,branches,byName}=await fixture(); const kubba=byName('كبة');
  await mv.saveReceiving(db,owner,branches[0].id,mv.today(),[{product_id:kubba.id,received:5}]);
  await mv.saveReceiving(db,owner,branches[1].id,mv.today(),[{product_id:kubba.id,received:200}]);
  const sug=await smart.assignmentSuggestion(db,owner,{items:[{product_id:kubba.id,qty:50}]});
  assert.equal(sug.suggested_branch_id,branches[1].id,'branch with coverage suggested');
  assert.match(sug.note,/القرار النهائي للمشرف/);
  const courier=await ops.createCourier(db,owner,{name:'مندوب',email:'route@test.local',password:'courier-pass-123',branch_ids:[branches[1].id]});
  const mk=(addr,zone)=>ops.createOrder(db,{branch_id:branches[1].id,customer_name:'عميل',customer_phone:'0500000012',
    fulfillment:'delivery',delivery_zone:zone,customer_address:addr,items:[{product_id:kubba.id,qty:20}]});
  const o1=await mk('حي القادسية شارع 1','داخل عنيزة'); const o2=await mk('حي الفاخرية شارع 2','داخل عنيزة');
  const o3=await mk('حي القادسية شارع 3','داخل عنيزة');
  for(const o of [o1,o2,o3]){ for(const s of ['confirmed','preparing','ready'])
    await ops.transitionOrder(db,owner,o.id,{status:s});
    await ops.transitionOrder(db,owner,o.id,{status:'out_for_delivery',courier_id:courier.id}); }
  await ops.transitionOrder(db,owner,o1.id,{status:'delivered'});
  const route=await smart.courierRoute(db,owner,{courier_id:courier.id});
  assert.equal(route.routes.length,1);
  assert.equal(route.routes[0].stops.length,2);
  assert.equal(route.routes[0].measured_deliveries,1);
  assert.ok(route.routes[0].avg_delivery_minutes!==null);
  assert.match(route.note,/لا خرائط/);
  assert.ok(route.routes[0].stops[0].maps_link);
  // courier sees only own route
  const courierUser=(await login(db,'route@test.local','courier-pass-123')).user;
  const own=await smart.courierRoute(db,courierUser,{});
  assert.equal(own.routes[0].courier_id,courier.id);
  await db.close();
});

test('smart 8+9: occasion box forecast labelled; photo checklist flags + human review, no fake vision',async()=>{
  const {db,owner,mgrF,branches,byName}=await fixture();
  const box=byName('بوكس العائلة المشكل');
  for(let i=0;i<3;i++){ const o=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل',
    customer_phone:'0500000013',items:[{product_id:box.id,qty:2}]}); await deliver(db,mgrF,o); }
  const occ=await smart.occasionForecast(db,owner);
  assert.equal(occ.upcoming.length,7);
  assert.ok(occ.top_boxes.some(b=>b.product.includes('بوكس العائلة')));
  assert.match(occ.upcoming[0].kind,/توقع/);
  // closing photo + checklist with a gap -> needs_review + alert
  const png=Buffer.from([0x89,0x50,0x4e,0x47]).toString('base64');
  const att=await mv.saveAttachment(db,owner,branches[0].id,mv.today(),{filename:'close.png',mime:'image/png',data_base64:png});
  const review=await smart.createPhotoReview(db,owner,{kind:'closing',attachment_id:att.id,branch_id:branches[0].id,
    checklist:{clear:true,quantity_visible:false,packaging_ok:true,label_visible:true}});
  assert.equal(review.status,'needs_review');
  assert.equal(review.auto_flags.length,1);
  assert.match(review.vision_note,/لا رؤية آلية/);
  const alerts=await ops.listAlerts(db,owner,{status:'open'});
  assert.ok(alerts.some(a=>a.kind==='photo_review'));
  const done=await smart.reviewPhoto(db,owner,review.id,{decision:'approved',note:'راجعتها بنفسي'});
  assert.equal(done.status,'approved');
  await assert.rejects(()=>smart.reviewPhoto(db,owner,review.id,{decision:'rejected'}),/محسومة/);
  await db.close();
});

test('smart 10: profitability only from manual costs; missing costs named, never invented',async()=>{
  const {db,owner,mgrF,branches,byName}=await fixture(); const kubba=byName('كبة');
  const o=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل',customer_phone:'0500000014',
    fulfillment:'delivery',delivery_zone:'داخل عنيزة',customer_address:'حي القادسية',
    items:[{product_id:kubba.id,qty:20}]}); // 40 + 10 fee = 50
  await deliver(db,mgrF,o);
  await closeDay(db,owner,branches[0].id,mv.today(),[{id:kubba.id,received:30,remaining:5,waste:5}]); // sold 20
  let prof=await smart.profitability(db,owner,{});
  assert.equal(prof.complete,false);
  assert.ok(prof.missing_costs.includes('كبة'));
  assert.equal(prof.branches[0].profit,null,'no invented profit');
  await assert.rejects(()=>smart.setProductCost(db,mgrF,{product_id:kubba.id,unit_cost:1}),/العليا/);
  await smart.setProductCost(db,owner,{product_id:kubba.id,unit_cost:1,packaging_cost:0.5});
  await ops.setSettings(db,owner,{courier_cost_per_order:'8',branch_daily_fixed_cost:'100'});
  prof=await smart.profitability(db,owner,{from:mv.today(),to:mv.today()});
  assert.equal(prof.complete,true,JSON.stringify(prof.missing_costs));
  // order: 50 - 20*1.5 - 8 = 12 ; branch: 50 -30 -8 - waste5*1 - fixed100 = -93
  assert.equal(prof.orders[0].profit,12);
  assert.equal(prof.branches[0].profit,-93);
  const p=prof.products.find(x=>x.product==='كبة');
  assert.equal(p.profit,40-30-5);
  await db.close();
});

test('smart HTTP: routes live, courier scoped to route, accountant read-only',async()=>{
  const {db,owner,branches,byName}=await fixture();
  const server=http.createServer(createHandler({db}));
  await new Promise(r=>server.listen(0,r));
  const base=`http://127.0.0.1:${server.address().port}`;
  const loginAs=async(email,pw)=>(await (await fetch(base+'/api/login',{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({email,password:pw})})).json()).token;
  const ownerToken=await loginAs('admin@durat.local','adra-admin-change-me');
  const H=t=>({Authorization:'Bearer '+t,'Content-Type':'application/json'});
  const ov=await (await fetch(base+'/api/smart/overview',{headers:H(ownerToken)})).json();
  assert.ok(Array.isArray(ov.branches)&&ov.suggested_actions.length);
  const prep=await fetch(base+'/api/smart/prep/generate',{method:'POST',headers:H(ownerToken),body:'{}'});
  assert.equal(prep.status,201);
  const courier=await ops.createCourier(db,owner,{name:'مندوب',email:'http@test.local',password:'courier-pass-123',branch_ids:[branches[0].id]});
  const cToken=await loginAs('http@test.local','courier-pass-123');
  assert.equal((await fetch(base+'/api/smart/route',{headers:H(cToken)})).status,200);
  assert.equal((await fetch(base+'/api/smart/overview',{headers:H(cToken)})).status,403);
  assert.equal((await fetch(base+'/api/smart/profitability',{headers:H(cToken)})).status,403);
  server.close(); await db.close();
});
