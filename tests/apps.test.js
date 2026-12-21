'use strict';
const test=require('node:test'); const assert=require('node:assert');
const fs=require('node:fs'); const path=require('node:path');
const { openDb }=require('../src/db'); const { seed }=require('../src/seed');
const { login }=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const apps=require('../src/apps');
const { createHandler }=require('../src/server'); const http=require('node:http');

async function fixture(){
  const db=openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgrF=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  const mgrQ=(await login(db,'qadisiyah@durat.local','adra-qadisiyah-change-me')).user;
  const products=await mv.listProducts(db,owner);
  return { db,owner,mgrF,mgrQ,branches:owner.branches,products,
    byName:n=>products.find(p=>p.name===n) };
}

test('apps home: icon sections in HTML with inline SVG, badges endpoint counts',async()=>{
  const html=fs.readFileSync(path.join(__dirname,'..','public','index.html'),'utf8');
  for(const label of ['الكاشير','المناديب','المتجر','المستودع','طلبات المعمل','الإعدادات',
    'اليوم','التحويلات','الطلبات','لوحة الإدارة','الذكاء والقرار','التقارير','المنتجات','المساعد'])
    assert.ok(html.includes(label),'icon section '+label);
  assert.ok((html.match(/<svg viewBox/g)||[]).length>=17,'inline SVG icons, no external images');
  assert.ok(html.includes('id="bottomNav"')&&html.includes('id="appSearch"')&&html.includes('id="themeBtn"'));
  const {db,owner,branches,byName}=await fixture();
  await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل اختبار',
    customer_phone:'0500000000',items:[{product_id:byName('كبة').id,qty:5}]});
  const home=await apps.homeSummary(db,owner);
  assert.equal(home.badges.orders,1); assert.equal(home.branches.length,10);
  await db.close();
});

test('cashier: sale with confirmed prices, change, receipt, closing equation link',async()=>{
  const {db,owner,mgrF,mgrQ,branches,byName}=await fixture();
  const b=branches[0], today=mv.today(), kubba=byName('كبة'), grape=byName('ورق عنب كلاسيك');
  await mv.saveReceiving(db,owner,b.id,today,[{product_id:kubba.id,received:100},
    {product_id:grape.id,received:50}]);
  const sale=await apps.createPosSale(db,mgrF,{branch_id:b.id,payment_method:'cash',tendered_sar:50,
    items:[{product_id:kubba.id,qty:10},{product_id:grape.id,qty:10}]});
  assert.equal(sale.total_sar,30,'10 kubba x2 + 10 grape x1');
  assert.equal(sale.change_sar,20); assert.match(sale.receipt.text,/إيصال كاشير أدرى/);
  assert.match(sale.receipt.html,/طباعة/); assert.ok(sale.receipt.whatsapp_link===null
    || sale.receipt.whatsapp_link.startsWith('https://wa.me/'));
  // min qty, stock, tendered, branch isolation
  await assert.rejects(()=>apps.createPosSale(db,mgrF,{branch_id:b.id,
    items:[{product_id:kubba.id,qty:3}]}),/الحد الأدنى 5/);
  await assert.rejects(()=>apps.createPosSale(db,mgrF,{branch_id:b.id,
    items:[{product_id:grape.id,qty:100}]}),/أكبر من المتاح/);
  await assert.rejects(()=>apps.createPosSale(db,mgrF,{branch_id:b.id,payment_method:'cash',
    tendered_sar:5,items:[{product_id:kubba.id,qty:10}]}),/أقل من الإجمالي/);
  await assert.rejects(()=>apps.createPosSale(db,mgrQ,{branch_id:b.id,
    items:[{product_id:kubba.id,qty:10}]}),/لا صلاحية/);
  const list=await apps.listPosSales(db,mgrF,{date:today});
  assert.equal(list.totals.count,1); assert.equal(list.totals.by_payment.cash,30);
  assert.equal((await apps.listPosSales(db,mgrQ,{date:today})).totals.count,0,'branch isolation');
  // closing: sold must cover cashier qty
  let view=await mv.saveClosingDraft(db,mgrF,b.id,today,[{product_id:kubba.id,closing_remaining:95},
    {product_id:grape.id,closing_remaining:40}]);
  assert.ok(view.errors.some(e=>/كاشير 10/.test(e)),'sold 5 < cashier 10 blocked: '+view.errors);
  view=await mv.saveClosingDraft(db,mgrF,b.id,today,[{product_id:kubba.id,closing_remaining:90},
    {product_id:grape.id,closing_remaining:40}]);
  assert.equal(view.errors.length,0);
  const closed=await mv.approveClose(db,mgrF,b.id,today);
  assert.equal(closed.lines.find(l=>l.product_id===kubba.id).sold,10);
  await assert.rejects(()=>apps.createPosSale(db,mgrF,{branch_id:b.id,
    items:[{product_id:kubba.id,qty:10}]}),/مغلق/);
  const audit=await db.prepare("SELECT * FROM audit_log WHERE action='pos.sale.create'").all();
  assert.equal(audit.length,1,'cashier sale audited');
  await db.close();
});

test('warehouse: carryover/received/available/recorded per branch, isolated',async()=>{
  const {db,owner,mgrQ,branches,byName}=await fixture(); const today=mv.today();
  await mv.saveReceiving(db,owner,branches[0].id,today,[{product_id:byName('كبة').id,received:80}]);
  await apps.createPosSale(db,owner,{branch_id:branches[0].id,payment_method:'card',
    items:[{product_id:byName('كبة').id,qty:10}]});
  const wh=await apps.warehouse(db,owner,{date:today});
  assert.equal(wh.branches.length,10);
  const line=wh.branches[0].lines.find(l=>l.product==='كبة');
  assert.equal(line.received,80); assert.equal(line.available,80);
  assert.equal(line.pos_qty,10); assert.equal(line.available_now,70);
  const whQ=await apps.warehouse(db,mgrQ,{date:today});
  assert.equal(whQ.branches.length,1); assert.equal(whQ.branches[0].branch,'القادسية');
  await db.close();
});

test('factory orders: lifecycle, receipt adds to received once, difference kept',async()=>{
  const {db,owner,mgrF,mgrQ,branches,byName}=await fixture(); const today=mv.today();
  const kubba=byName('ورق عنب كلاسيك'); // lab-scope product
  const o=await apps.createFactoryOrder(db,mgrF,{branch_id:branches[0].id,needed_date:today,
    items:[{product_id:kubba.id,qty:60}]});
  assert.equal(o.status,'requested'); assert.match(o.code,/^FAC-/);
  await assert.rejects(()=>apps.createFactoryOrder(db,mgrQ,{branch_id:branches[0].id,
    items:[{product_id:kubba.id,qty:10}]}),/لا صلاحية/);
  await assert.rejects(()=>apps.transitionFactoryOrder(db,mgrF,o.id,{status:'received'}),
    /لا يمكن نقل/,'no receipt before dispatch');
  await apps.transitionFactoryOrder(db,mgrF,o.id,{status:'preparing'});
  await apps.transitionFactoryOrder(db,mgrF,o.id,{status:'dispatched'});
  const received=await apps.transitionFactoryOrder(db,mgrF,o.id,{status:'received',
    items:[{product_id:kubba.id,qty_received:55}]});
  assert.equal(received.status,'received');
  assert.equal(received.items[0].qty_received,55,'actual kept, difference visible');
  const view=await mv.dayView(db,mgrF,branches[0].id,today);
  assert.equal(view.lines.find(l=>l.product_id===kubba.id).received,55,'added to daily received');
  await assert.rejects(()=>apps.transitionFactoryOrder(db,mgrF,o.id,{status:'received'}),
    /لا يمكن نقل/,'receipt cannot double-add');
  const view2=await mv.dayView(db,mgrF,branches[0].id,today);
  assert.equal(view2.lines.find(l=>l.product_id===kubba.id).received,55);
  assert.equal((await apps.listFactoryOrders(db,mgrQ,{})).rows.length,0,'branch isolation');
  await db.close();
});

test('expanded settings: business/branch/print/theme validated, defaults labelled',async()=>{
  const {db,owner,mgrF}=await fixture();
  const s=await ops.getSettings(db,owner.org_id);
  assert.equal(s.business_name,'درة العنب'); assert.equal(s.receipt_paper_size,'80mm');
  const saved=await ops.setSettings(db,owner,{business_phone:'0500000000',
    branch_settings_json:'{"1":{"open":"12:00","close":"23:00"}}',
    receipt_footer:'شكراً لزيارتكم',theme_default:'light',alerts_enabled:'1'});
  assert.equal(saved.theme_default,'light'); assert.equal(saved.receipt_footer,'شكراً لزيارتكم');
  await assert.rejects(()=>ops.setSettings(db,owner,{branch_settings_json:'[1]'}),/JSON/);
  await assert.rejects(()=>ops.setSettings(db,owner,{receipt_paper_size:'a5'}),/ورق/);
  await assert.rejects(()=>ops.setSettings(db,mgrF,{business_name:'x'}),/العليا/);
  await db.close();
});

test('apps HTTP: home/pos/warehouse/factory routes + courier blocked',async()=>{
  const {db,owner,branches,byName}=await fixture();
  const courier=await ops.createCourier(db,owner,{name:'مندوب اختبار',email:'c2@test.local',
    password:'courier-pass-123',branch_ids:[branches[0].id]});
  const srv=http.createServer(createHandler({db}));
  await new Promise(r=>srv.listen(0,r));
  const base='http://127.0.0.1:'+srv.address().port;
  const loginAs=async(email,password)=>(await (await fetch(base+'/api/login',{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({email,password})})).json()).token;
  try{
    const admin=await loginAs('admin@durat.local','adra-admin-change-me');
    const H={Authorization:'Bearer '+admin,'Content-Type':'application/json'};
    await mv.saveReceiving(db,owner,branches[0].id,mv.today(),
      [{product_id:byName('كبة').id,received:50}]);
    let r=await fetch(base+'/api/home',{headers:H}); assert.equal(r.status,200);
    assert.ok('badges' in await r.json());
    r=await fetch(base+'/api/pos/sales',{method:'POST',headers:H,body:JSON.stringify({
      branch_id:branches[0].id,payment_method:'card',
      items:[{product_id:byName('كبة').id,qty:10}]})});
    assert.equal(r.status,410,'delivery cashier only: walk-in sale blocked');
    assert.match((await r.json()).error,/طلبات التوصيل فقط/);
    r=await fetch(base+'/api/pos/sales',{headers:H});
    assert.equal(r.status,200,'POS archive preserved');
    r=await fetch(base+'/api/warehouse',{headers:H}); assert.equal(r.status,200);
    assert.equal((await r.json()).branches.length,10);
    r=await fetch(base+'/api/factory-orders',{method:'POST',headers:H,body:JSON.stringify({
      branch_id:branches[1].id,items:[{product_id:byName('ورق عنب كلاسيك').id,qty:30}]})});
    assert.equal(r.status,201);
    const fac=await r.json();
    r=await fetch(`${base}/api/factory-orders/${fac.id}/transition`,{method:'POST',headers:H,
      body:JSON.stringify({status:'dispatched'})});
    assert.equal(r.status,200);
    const ctok=await loginAs('c2@test.local','courier-pass-123');
    r=await fetch(base+'/api/pos/sales',{headers:{Authorization:'Bearer '+ctok}});
    assert.equal(r.status,403,'courier cannot reach cashier');
    r=await fetch(base+'/api/warehouse',{headers:{Authorization:'Bearer '+ctok}});
    assert.equal(r.status,403,'courier cannot reach warehouse');
    const page=await (await fetch(base+'/')).text();
    assert.match(page,/appsGrid/); assert.match(page,/الكاشير/); assert.match(page,/app5\.js/);
  }finally{ srv.close(); await db.close(); }
});
