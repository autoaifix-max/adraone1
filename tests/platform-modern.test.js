'use strict';
const test=require('node:test');const assert=require('node:assert');
const fs=require('node:fs');const path=require('node:path');const http=require('node:http');
const {openDb}=require('../src/db');const {seed}=require('../src/seed');
const {login}=require('../src/auth');const mv=require('../src/movement');
const ops=require('../src/ops');const apps=require('../src/apps');
const restaurant=require('../src/restaurant');
const platform=require('../src/platform');const modern=require('../src/modern');
const {toXlsxRows}=require('../src/exporter');
const {createHandler}=require('../src/server');

async function fixture(){
  const db=openDb(':memory:');await seed(db, process.env, { enforceWorkHours:false });
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgr=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  return {db,owner,mgr};
}
const product=async(db,orgId,name)=>db.prepare('SELECT * FROM products WHERE org_id=? AND name=?').get(orgId,name);

test('platform: readiness, plans/trial, templates, menu import, payment, WhatsApp, owner/report/backup/export',async()=>{
  const {db,owner,mgr}=await fixture();
  const readiness=await platform.readiness(db,owner,{});
  assert.ok(readiness.items.some(i=>i.key==='delivery_approved'&&i.done)); // owner approved 2026-12-20
  assert.ok(readiness.items.some(i=>i.key==='courier_accounts'));
  assert.match(readiness.note,/لا تُعد اعتماداً/);
  await assert.rejects(()=>platform.readiness(db,mgr,{}),/عليا/);
  const plans=platform.publicPlans();
  assert.equal(plans.trial_days,14);assert.ok(plans.plans.every(p=>p.proposed));
  const ownerDash=await platform.ownerDashboard(db,owner);
  assert.equal(ownerDash.rows[0].subscription.status,'trial');
  assert.ok(ownerDash.rows[0].subscription.trial_days_left>=13);
  const invoice=await platform.createInvoice(db,owner,{});
  assert.equal(invoice.status,'proposed');
  const templates=platform.activityTemplates();
  assert.deepEqual(templates.rows.map(t=>t.code),['burger','coffee_dessert','traditional','juice','bakery']);
  assert.ok(templates.rows.every(t=>t.proposed&&/لا أسعار/.test(t.price_note)));
  const draft=await platform.createTemplateDraft(db,owner,{template_code:'burger',
    restaurant_name:'برجر الاختبار',city:'عنيزة',branches:'الرئيسي'});
  assert.ok(draft.draft.products.every(p=>p.price===null));
  assert.ok(draft.draft.missing.some(x=>x.includes('أسعار')));
  const csv=await platform.importMenu(db,owner,{filename:'menu.csv',
    content_base64:Buffer.from('المنتج,السعر,التصنيف\nصنف مستورد,17,عام\nصنف بلا سعر,,عام').toString('base64')});
  assert.equal(csv.rows.length,2);assert.equal(csv.rows[1].price,null);
  const applied=await platform.applyMenuImport(db,owner,{import_id:csv.id});
  assert.equal(applied.created,2);assert.equal(applied.unpriced,1);
  const xlsx=toXlsxRows(['المنتج','السعر'],[['صنف إكسل',23]]);
  const xl=await platform.importMenu(db,owner,{filename:'menu.xlsx',content_base64:xlsx.toString('base64')});
  assert.equal(xl.rows[0].price,23);
  const img=await platform.importMenu(db,owner,{filename:'menu.png',mime:'image/png',
    content_base64:Buffer.from([137,80,78,71]).toString('base64')},{env:{}});
  assert.equal(img.status,'needs_manual_ocr');assert.match(img.note,/لا OCR/);
  // payment inactive honestly, then Moyasar-shaped adapter with mock + webhook
  const branch=owner.branches[0];const p=await product(db,owner.org_id,'ورق عنب كلاسيك');
  const order=await ops.createOrder(db,{org_id:owner.org_id,branch_id:branch.id,customer_name:'عميل دفع',
    customer_phone:'0500000011',items:[{product_id:p.id,qty:20}]});
  const inactive=await platform.createPayment(db,{code:order.code,token:order.tracking_token,method:'mada'},
    await ops.getSettings(db,owner.org_id),{});
  assert.equal(inactive.created,false);assert.equal(inactive.fallback,'cash_on_delivery');
  await ops.setSettings(db,owner,{payment_enabled:'1',payment_provider:'moyasar'});
  const paid=await platform.createPayment(db,{code:order.code,token:order.tracking_token,method:'apple_pay'},
    await ops.getSettings(db,owner.org_id),
    {ADRA_PAYMENT_SECRET_KEY:'test-secret',ADRA_PAYMENT_WEBHOOK_SECRET:'wh-secret'},
    async()=>({ok:true,json:async()=>({id:'pay_1',status:'initiated',source:{transaction_url:'https://pay.example/1'}})}));
  assert.equal(paid.created,true);assert.equal(paid.provider_ref,'pay_1');
  const hook=await platform.paymentWebhook(db,{id:'pay_1',status:'paid'},'wh-secret',
    {ADRA_PAYMENT_WEBHOOK_SECRET:'wh-secret'});
  assert.equal(hook.status,'paid');
  assert.equal((await db.prepare('SELECT payment_status FROM orders WHERE id=?').get(order.id)).payment_status,'paid');
  // WhatsApp templates: limit/cost visible, official only when approved+configured
  const wa=await platform.whatsappTemplates(db,owner,{});
  assert.equal(wa.rows.length,3);assert.equal(wa.usage.monthly_limit,100);
  assert.equal(wa.usage.estimated_cost_sar,null);
  const notSent=await platform.sendWhatsappTemplate(db,owner,
    {template_key:'order_confirmed',phone:'0500000011',vars:['أحمد',order.code,'درة العنب','20']},{});
  assert.equal(notSent.sent,false);assert.ok(notSent.wa_me_link);
  await platform.upsertWhatsappTemplate(db,owner,{template_key:'order_confirmed',name:'تأكيد طلب',
    category:'utility',body:'طلبك {{1}} مؤكد',status:'approved',monthly_limit:100});
  const sent=await platform.sendWhatsappTemplate(db,owner,
    {template_key:'order_confirmed',phone:'0500000011',vars:[order.code]},
    {WHATSAPP_TOKEN:'t',WHATSAPP_PHONE_NUMBER_ID:'123'},
    async()=>({ok:true,json:async()=>({messages:[{id:'wamid.1'}]})}));
  assert.equal(sent.sent,true);
  const report=await platform.morningReport(db,owner,{});
  assert.match(report.body,/تقرير مالك/);assert.match(report.schedule.note,/Cron/);
  const backup=await platform.backupRun(db,owner);
  assert.ok(backup.checksum);assert.match(backup.note,/PITR|pg_dump/);
  const dl=await platform.jobDownload(db,owner,backup.job.id);
  const snapshot=JSON.parse(dl.body);
  assert.equal(platform.verifySnapshot(snapshot).ok,true);
  snapshot.products[0].name='عبث';
  assert.throws(()=>platform.verifySnapshot(snapshot),/بصمة/);
  const exp=await platform.scheduledExportRun(db,owner,{});
  assert.ok(exp.rows>=1);
  const monitor=await platform.monitorRun(db,owner,{});
  assert.equal(monitor.health.ok,true);assert.ok(monitor.health.catalog_ms>=0);
  const publicRows=await platform.publicRestaurants(db,{q:'ورق عنب'});
  assert.ok(publicRows.rows.some(r=>r.slug==='durat-alenab'));
  await db.close();
});

test('modern 1-3: WhatsApp/phone conversation builds cart/order, handoff, KDS ready notifies',async()=>{
  const {db,owner}=await fixture();
  let r=await modern.conversationTurn(db,{phone:'0500000022',text:'منيو',simulate:true},{env:{}});
  assert.match(r.reply,/ورق عنب/);assert.equal(r.delivery.mode,'wa_me_manual');
  r=await modern.conversationTurn(db,{phone:'0500000022',
    text:'أبي 20 ورق عنب كلاسيك و5 كبة، اسمي أحمد، توصيل، العنوان: القادسية شارع الأمير، تأكيد',simulate:true},{env:{}});
  assert.ok(r.order?.code);assert.match(r.reply,/تم تأكيد طلبك/);
  const row=await db.prepare('SELECT * FROM orders WHERE code=?').get(r.order.code);
  assert.equal(row.channel,'whatsapp');assert.equal(row.customer_name,'أحمد');
  const again=await modern.conversationTurn(db,{phone:'0500000022',text:'تأكيد',simulate:true},{env:{}});
  assert.match(again.reply,/مسجل أصلاً/);
  const phone=await modern.phoneSimulate(db,owner,{phone:'0500000033',
    transcript:'أبي 10 ملفوف كلاسيك اسمي سارة استلام تأكيد'},{env:{}});
  assert.ok(phone.order?.code);assert.equal(phone.phone_agent.active,false);
  const handoff=await modern.phoneSimulate(db,owner,{phone:'0500000044',
    transcript:'عندي شكوى وأبي مدير'},{env:{}});
  assert.equal(handoff.handoff,true);
  const board=await modern.kdsBoard(db,owner);
  const ticket=board.rows.find(t=>t.code===r.order.code);
  assert.ok(ticket);assert.ok(ticket.priority>0);assert.ok(ticket.station);
  const ready=await modern.kdsAction(db,owner,{ticket_id:ticket.id,action:'ready'},{env:{}});
  assert.equal(ready.order.status,'ready');
  assert.ok(ready.customer_notice.wa_me_link);
  assert.ok((await db.prepare("SELECT COUNT(*) c FROM notifications WHERE order_id=? AND kind='kds_ready'").get(row.id)).c>=1);
  await db.close();
});

test('modern 4: recipe inventory deducts once, low alert, purchase proposal, supplier invoice draft/apply',async()=>{
  const {db,owner}=await fixture();
  const branch=owner.branches[0];const kubba=await product(db,owner.org_id,'كبة');
  const ing=await modern.upsertIngredient(db,owner,{name:'لحم مفروم',unit:'كجم',unit_cost:40,supplier:'مورد اختبار'});
  await modern.adjustStock(db,owner,{branch_id:branch.id,ingredient_id:ing.id,qty_delta:2,reorder_point:1});
  await modern.setRecipe(db,owner,{product_id:kubba.id,lines:[{ingredient_id:ing.id,qty:0.1,waste_pct:10}]});
  const board=await modern.inventoryBoard(db,owner);
  const recipe=board.recipes.find(r=>r.product_id===kubba.id);
  assert.equal(recipe.cost,4.4);assert.equal(recipe.margin_sar,-2.4);
  const order=await ops.createOrder(db,{org_id:owner.org_id,branch_id:branch.id,customer_name:'عميل وصفة',
    customer_phone:'0500000055',items:[{product_id:kubba.id,qty:5}]});
  const d1=await modern.deductForOrder(db,order.id,owner.id);
  assert.equal(d1.lines[0].need,0.55);
  const d2=await modern.deductForOrder(db,order.id,owner.id);
  assert.equal(d2.lines[0].already,true);
  const stock=await db.prepare('SELECT qty FROM ingredient_stock WHERE branch_id=? AND ingredient_id=?').get(branch.id,ing.id);
  assert.equal(stock.qty,1.45);
  const invoice=await modern.importSupplierInvoice(db,owner,{branch_id:branch.id,supplier:'مورد اختبار',
    invoice_no:'INV-1',text:'لحم مفروم,3,42,كجم'});
  assert.equal(invoice.rows[0].qty,3);
  const applied=await modern.applySupplierInvoice(db,owner,{id:invoice.id,branch_id:branch.id});
  assert.equal(applied.applied,1);
  await modern.adjustStock(db,owner,{branch_id:branch.id,ingredient_id:ing.id,qty_delta:-4,reorder_point:2});
  const purchase=await modern.proposePurchase(db,owner,{branch_id:branch.id});
  assert.equal(purchase.status,'proposed');assert.ok(purchase.lines.length>=1);
  const decided=await modern.decidePurchase(db,owner,{id:purchase.id,approve:true});
  assert.equal(decided.status,'approved');
  await db.close();
});

test('modern 5+9: labor forecast/draft/approval/attendance and realtime deviations/profit honesty',async()=>{
  const {db,owner}=await fixture();
  const branch=owner.branches[0];const p=await product(db,owner.org_id,'ورق عنب كلاسيك');
  await ops.createOrder(db,{org_id:owner.org_id,branch_id:branch.id,customer_name:'عميل عمالة',
    customer_phone:'0500000066',items:[{product_id:p.id,qty:20}]});
  await ops.setSettings(db,owner,{labor_default_hourly_cost:'25',labor_target_pct:'25'});
  const forecast=await modern.laborForecast(db,owner,{branch_id:branch.id});
  assert.ok(forecast.sample_events>=1);assert.ok(forecast.hours.some(h=>h.recommended_staff>=1));
  const draft=await modern.generateLaborDraft(db,owner,{branch_id:branch.id});
  assert.ok(draft.shift_ids.length>=1);
  const board=await modern.laborBoard(db,owner,{});
  assert.ok(board.shifts.length>=1);assert.ok(board.labor_cost_sar>0);
  const approved=await modern.decideLaborShift(db,owner,{id:draft.shift_ids[0],approve:true});
  assert.equal(approved.status,'approved');
  const clockIn=await modern.attendanceClock(db,owner,{shift_id:draft.shift_ids[0],action:'in'});
  assert.ok(clockIn.clock_in_at);
  const clockOut=await modern.attendanceClock(db,owner,{shift_id:draft.shift_ids[0],action:'out'});
  assert.ok(clockOut.clock_out_at);
  const realtime=await modern.realtimeOps(db,owner,{});
  assert.ok(realtime.today.sales_sar>=20);
  assert.equal(realtime.expected_profit_sar,null);
  assert.match(realtime.profit_note,/غير محسوبة/);
  await db.close();
});

test('modern 6-7: agent API key/menu/idempotent order/isolation; dynamic offer approval keeps base price',async()=>{
  const {db,owner}=await fixture();
  await ops.setSettings(db,owner,{agent_api_enabled:'1',dynamic_pricing_enabled:'1'});
  const key=await modern.createApiKey(db,owner,{name:'وكيل اختبار'});
  assert.match(key.api_key,/^adra_/);
  const menu=await modern.agentMenu(db,key.api_key,'durat-alenab');
  assert.equal(menu.schema,'adra.agent-menu.v1');assert.ok(menu.products.length>=10);
  await assert.rejects(()=>modern.agentMenu(db,key.api_key,'other-restaurant'),/مطعم آخر/);
  const p=menu.products.find(x=>x.name==='ورق عنب كلاسيك');
  const payload={branch_id:menu.branches[0].id,customer_name:'عميل وكيل',customer_phone:'0500000077',
    external_ref:'agent-1',fulfillment:'pickup',items:[{product_id:p.id,qty:10}]};
  const o1=await modern.agentCreateOrder(db,key.api_key,payload);
  const o2=await modern.agentCreateOrder(db,key.api_key,payload);
  assert.equal(o1.code,o2.code);assert.equal(o2.idempotent,true);
  assert.equal(modern.agentOpenApi().openapi,'3.1.0');
  const proposed=await modern.proposeDynamicOffers(db,owner);
  assert.ok(proposed.rows.length>=1);
  const offer=proposed.rows.find(o=>o.status==='proposed');
  const before=await db.prepare('SELECT reference_price FROM products WHERE id=?').get(offer.product_id);
  const decided=await modern.decideDynamicOffer(db,owner,{id:offer.id,approve:true});
  assert.ok(decided.coupon_code);
  const after=await db.prepare('SELECT reference_price FROM products WHERE id=?').get(offer.product_id);
  assert.equal(after.reference_price,before.reference_price);
  await modern.revokeApiKey(db,owner,key.id);
  await assert.rejects(()=>modern.agentMenu(db,key.api_key),/غير صالح|ملغي/);
  await db.close();
});

test('modern 8: unified customer across store/POS, consent gates offers/cart reminder, reviews',async()=>{
  const {db,owner}=await fixture();
  await ops.setSettings(db,owner,{loyalty_owner_approved:'1',incentive_loyalty:'1',loyalty_points_per_10sar:'1',loyalty_point_value_sar:'1',loyalty_max_discount_pct:'20'});

  const branch=owner.branches[0];const p=await product(db,owner.org_id,'ورق عنب كلاسيك');
  const order=await ops.createOrder(db,{org_id:owner.org_id,branch_id:branch.id,customer_name:'عميل موحد',
    customer_phone:'0500000088',items:[{product_id:p.id,qty:20}]});
  for(const status of ['confirmed','preparing','ready','delivered'])
    await ops.transitionOrder(db,owner,order.id,{status});
  await growthFeedback(db,owner,order);
  const today=mv.today();
  await mv.saveReceiving(db,owner,branch.id,today,[{product_id:p.id,received:50,source:'اختبار'}]);
  const sale=await apps.createPosSale(db,owner,{branch_id:branch.id,payment_method:'cash',
    customer_name:'عميل موحد',customer_phone:'0500000088',items:[{product_id:p.id,qty:10}]});
  const linked=await modern.linkPosCustomer(db,sale.id);
  assert.equal(linked.linked,true);assert.ok(linked.points_earned>=1);
  let profile=await modern.unifiedCustomer(db,owner.org_id,'0500000088',order.tracking_token);
  assert.ok(profile.channels.orders.length>=1);assert.ok(profile.channels.pos.length>=1);
  assert.equal(profile.personalized_offers.length,0);
  await ops.setSettings(db,owner,{customer_marketing_enabled:'1',abandoned_cart_reminder_enabled:'1'});
  profile=await modern.updateCustomerConsent(db,owner.org_id,{phone:'0500000088',token:order.tracking_token,
    marketing:true,whatsapp:true,preferred_channel:'whatsapp'});
  assert.equal(profile.consents.marketing,true);
  const cart=await modern.saveAbandonedCart(db,owner.org_id,{branch_id:branch.id,phone:'0500000088',
    customer_name:'عميل موحد',consent:true,items:[{product_id:p.id,qty:10}]});
  const reminder=await modern.remindAbandonedCart(db,owner,cart.id,{env:{}});
  assert.equal(reminder.sent,false);assert.equal(reminder.reason,'whatsapp_not_configured');
  const reviews=await modern.publicReviews(db,owner.org_id);
  assert.equal(reviews.count,1);assert.equal(reviews.average,5);
  await db.close();
});
async function growthFeedback(db,owner,order){
  const growth=require('../src/growth');
  return growth.submitFeedback(db,owner.org_id,{code:order.code,token:order.rating_token,rating:5});
}

test('modern 10: integrations blocked for Durat, active only for new client with credentials',async()=>{
  const {db,owner}=await fixture();
  const board=await modern.integrationsBoard(db,owner,{});
  assert.equal(board.blocked_for_durat,true);
  await assert.rejects(()=>modern.configureIntegration(db,owner,
    {kind:'accounting',provider:'qoyod',status:'active'},{}),/عملاء أدرى الجدد/);
  await assert.rejects(()=>modern.accountingExport(db,owner,{}),/بلا ربط محاسبة/);
  const brief=`اسم المطعم: برجر التكامل\nالنشاط: برجر\nالمدينة: بريدة\nالفروع: الرئيسي\nواتساب: 966511111111\nبرجر لحم - 28 ريال`;
  const draft=await restaurant.analyzeBrief(db,owner,brief,{env:{}});
  const created=await restaurant.approveDraft(db,owner,draft.id);
  const switched=(await restaurant.switchRestaurant(db,owner,created.org_id)).user;
  await ops.setSettings(db,switched,{integrations_enabled:'1'});
  const env={ADRA_INTEGRATION_JAHEZ_WEBHOOK_SECRET:'jahez-secret'};
  const configured=await modern.configureIntegration(db,switched,
    {kind:'delivery',provider:'jahez',status:'active',config:{store_id:'s1',api_key:'must-not-store'}},env);
  const jahez=configured.rows.find(r=>r.provider==='jahez');
  assert.equal(jahez.status,'active');
  const stored=await db.prepare("SELECT config_json FROM integrations WHERE org_id=? AND provider='jahez'").get(created.org_id);
  assert.ok(!stored.config_json.includes('must-not-store'));
  const catalog=await ops.storeCatalog(db,created.slug);
  const imported=await modern.integrationOrderWebhook(db,{provider:'jahez',org_slug:created.slug,
    secret:'jahez-secret',payload:{external_id:'J-1',branch_id:catalog.branches[0].id,
      customer_name:'عميل جاهز',customer_phone:'0500000099',fulfillment:'pickup',
      items:[{name:'برجر لحم',qty:1}]}},env);
  assert.ok(imported.code);
  const again=await modern.integrationOrderWebhook(db,{provider:'jahez',org_slug:created.slug,
    secret:'jahez-secret',payload:{external_id:'J-1',branch_id:catalog.branches[0].id,
      customer_phone:'0500000099',items:[{name:'برجر لحم',qty:1}]}},env);
  assert.equal(again.idempotent,true);
  const accounting=await modern.accountingExport(db,switched,{provider:'qoyod'});
  assert.match(accounting.note,/لا إرسال/);
  await db.close();
});

test('platform/modern HTTP: landing/customer/plans/openapi public, owner routes guarded, UI assets',async()=>{
  const {db,owner}=await fixture();
  const handler=createHandler({db,env:{}});
  const server=http.createServer(handler);
  await new Promise(r=>server.listen(0,r));
  const base=`http://127.0.0.1:${server.address().port}`;
  try{
    for(const path of ['/landing','/customer']){
      const res=await fetch(base+path);assert.equal(res.status,200);
      assert.match(await res.text(),/أدرى/);
    }
    const plans=await fetch(base+'/api/platform/plans').then(r=>r.json());
    assert.equal(plans.plans.length,3);
    const docs=await fetch(base+'/api/agent/openapi.json').then(r=>r.json());
    assert.equal(docs.openapi,'3.1.0');
    const customers=await fetch(base+'/api/customer/restaurants').then(r=>r.json());
    assert.ok(customers.rows.some(r=>r.slug==='durat-alenab'));
    assert.equal((await fetch(base+'/api/platform/readiness')).status,401);
    const loginRes=await fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({email:'admin@durat.local',password:'adra-admin-change-me'})}).then(r=>r.json());
    const readiness=await fetch(base+'/api/platform/readiness',
      {headers:{Authorization:'Bearer '+loginRes.token}}).then(r=>r.json());
    assert.ok(readiness.score.total>=8);
    const kds=await fetch(base+'/api/modern/kds',
      {headers:{Authorization:'Bearer '+loginRes.token}}).then(r=>r.json());
    assert.ok(Array.isArray(kds.rows));
  }finally{await new Promise(r=>server.close(r));}
  const index=fs.readFileSync(path.join(__dirname,'..','public','index.html'),'utf8');
  assert.match(index,/tab-platform/);assert.match(index,/tab-modern/);
  assert.match(index,/app9\.js/);assert.match(index,/app10\.js/);
  const vercel=fs.readFileSync(path.join(__dirname,'..','vercel.json'),'utf8');
  assert.match(vercel,/\/landing/);assert.match(vercel,/\/customer/);
  await db.close();
});

test('whatsapp voice note: prepared path, honest inactive STT, nothing sent',async()=>{
  const {db}=await fixture();
  const r=await modern.whatsappWebhook(db,{entry:[{changes:[{value:{messages:[
    {from:'0500000099',type:'audio',audio:{id:'media1'},id:'wamid.voice1'}]}}]}]},{env:{}});
  assert.equal(r.stored,1);assert.equal(r.turns.length,1);
  assert.match(r.turns[0].reply,/تفريغها غير مفعّل/);
  assert.equal(r.turns[0].delivery.sent,false);
  assert.equal(r.turns[0].order,null);
  const t=await modern.telnyxWhatsappWebhook(db,{data:{event_type:'message.received',
    payload:{id:'tel-voice1',from:{phone_number:'+966500000098'},body:{type:'audio',audio:{}}}}},{env:{}});
  assert.match(t.turns[0].reply,/تفريغها غير مفعّل/);
  assert.equal(t.turns[0].delivery.sent,false);
});
