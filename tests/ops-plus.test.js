'use strict';
const test=require('node:test'); const assert=require('node:assert/strict');
const fs=require('node:fs'); const path=require('node:path');
const {openDb}=require('../src/db'); const {seed}=require('../src/seed');
const {login}=require('../src/auth'); const http=require('node:http'); const mv=require('../src/movement');
const opsPlus=require('../src/ops-plus'); const apps=require('../src/apps');
const growth=require('../src/growth'); const modern=require('../src/modern');
const {createHandler}=require('../src/server');

async function fixture(){
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgr=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  const branches=owner.branches;
  const products=await mv.listProducts(db,owner);
  return {db,owner,mgr,branches,products,date:mv.today()};
}
const byCat=(products,cat)=>products.find(p=>p.category===cat);

test('closing money: cash/card variance, expenses, owner report and notification',async()=>{
  const {db,owner,mgr,branches,products,date}=await fixture();
  const b=mgr.branches[0];
  const grape=byCat(products,'ورق عنب'),malfouf=byCat(products,'ملفوف'),
    mahashi=byCat(products,'محاشي'),kubba=byCat(products,'كبة');
  await mv.saveReceiving(db,mgr,b.id,date,[
    {product_id:grape.id,received:100},{product_id:malfouf.id,received:50},
    {product_id:mahashi.id,received:20},{product_id:kubba.id,received:20}]);
  await mv.markReady(db,mgr,b.id,date);
  const nowIso=new Date().toISOString();
  await db.prepare(`INSERT INTO orders(org_id,branch_id,code,status,customer_name,customer_phone,tracking_token,delivery_code,total_sar,payment_method,created_at,updated_at,delivered_at)
    VALUES(?,?,?,'delivered','اختبار','0500000000','tok-cash','1111',60,'cash_on_delivery',?,?,?)`).run(owner.org_id,b.id,'T-CASH',nowIso,nowIso,nowIso);
  await db.prepare(`INSERT INTO orders(org_id,branch_id,code,status,customer_name,customer_phone,tracking_token,delivery_code,total_sar,payment_method,created_at,updated_at,delivered_at)
    VALUES(?,?,?,'delivered','اختبار','0500000000','tok-card','2222',40,'mada',?,?,?)`).run(owner.org_id,b.id,'T-CARD',nowIso,nowIso,nowIso);
  await mv.saveClosingDraft(db,mgr,b.id,date,[
    {product_id:grape.id,closing_remaining:20,waste_broken:3,waste_damaged:2},
    {product_id:malfouf.id,closing_remaining:10,waste_broken:1},
    {product_id:mahashi.id,closing_remaining:5},
    {product_id:kubba.id,closing_remaining:5,waste_unfit:1}]);
  await assert.rejects(()=>opsPlus.approveClosing(db,mgr,b.id,date,{}),/الكاش والشبكة/);
  await opsPlus.addDayExpense(db,mgr,b.id,date,{category:'ثلج',amount:10,reason:'تبريد',payment_method:'cash'});
  await opsPlus.addDayExpense(db,mgr,b.id,date,{category:'وقود',amount:5,reason:'توصيل',payment_method:'card'});
  const saved=await opsPlus.saveClosingFinancials(db,mgr,b.id,date,{cash_sales:55,card_sales:40,variance_note:'خصم كاش موثق'});
  assert.equal(saved.recorded_sales.cash,60); assert.equal(saved.recorded_sales.card,40);
  assert.equal(saved.variance,-5); assert.equal(saved.cash_variance,-5); assert.equal(saved.card_variance,0);
  assert.equal(saved.expenses_total,15); assert.equal(saved.net,80); assert.equal(saved.cash_net,45);
  assert.match(saved.report_text,/ورق عنب \(من المعمل\) = متاح \(100\) \| مباع \(75\) \| هدر شامل المكسور \(5\) \| مكسور \(3\) \| متبقٍ \(20\)/);
  assert.match(saved.report_text,/ملفوف \(من المعمل\) =/); assert.match(saved.report_text,/محاشي \(من المعمل\) =/); assert.match(saved.report_text,/كبة \(مخزون مبرد بالفرع\) =/);
  assert.match(saved.report_text,/كاش 55.*شبكة 40/); assert.match(saved.report_text,/الصافي بعد المصروفات: 80/);
  const closed=await opsPlus.approveClosing(db,mgr,b.id,date,{});
  assert.equal(closed.view.day.status,'closed'); assert.equal(closed.owner_notified,1);
  const note=await db.prepare("SELECT * FROM notifications WHERE user_id=? AND kind='day_closing_owner'").get(owner.id);
  assert.ok(note); assert.match(note.body,/إغلاق/); assert.match(note.body,/مكسور/);
  const again=await opsPlus.notifyOwnerClosing(db,mgr,b.id,date,process.env,{});
  assert.equal(again.owner_notified,0,'dedupe: no duplicate owner closing notification');
  await assert.rejects(()=>opsPlus.addDayExpense(db,mgr,b.id,date,{category:'x',amount:1,reason:'y'}),/معتمد/);
});

test('lab app: isolation, production, dispatch, branch confirm difference once',async()=>{
  const {db,owner,branches,products,date}=await fixture();
  const unaizah=branches.find(b=>b.city==='عنيزة');
  const hail=branches.find(b=>b.city==='حائل');
  const labUser=await growth.createStaff(db,owner,{name:'مدير معمل عنيزة',email:'lab-unaizah@test.local',
    password:'lab-pass-123456',role:'lab_manager',branch_ids:[],lab_keys:['unaizah-lab']});
  const lab={id:labUser.id,org_id:owner.org_id,name:labUser.name,role:'lab_manager',branches:[],lab_keys:['unaizah-lab']};
  const grape=byCat(products,'ورق عنب');
  const board=await opsPlus.labBoard(db,lab,{date});
  assert.deepEqual(board.labs.map(x=>x.lab.lab_key),['unaizah-lab']);
  await assert.rejects(()=>opsPlus.labBoard(db,lab,{date,lab_key:'hail-lab'}),/صلاحية/);
  await opsPlus.saveLabProduction(db,lab,{lab_key:'unaizah-lab',date,lines:[{product_id:grape.id,qty_produced:120}]});
  await assert.rejects(()=>opsPlus.createLabDispatch(db,lab,{lab_key:'unaizah-lab',branch_id:hail.id,date,
    items:[{product_id:grape.id,qty_dispatched:10}]}),/لا يخدمه/);
  const dispatched=await opsPlus.createLabDispatch(db,lab,{lab_key:'unaizah-lab',branch_id:unaizah.id,date,
    driver_name:'سائق اختبار',receiver_name:'مستلم اختبار',items:[{product_id:grape.id,qty_dispatched:100}]});
  const order=dispatched.labs[0].orders[0];
  assert.equal(order.status,'dispatched'); assert.equal(order.driver_name,'سائق اختبار');
  assert.equal(dispatched.labs[0].totals.produced,120); assert.equal(dispatched.labs[0].totals.dispatched,100);
  await assert.rejects(()=>apps.transitionFactoryOrder(db,lab,order.id,{status:'received',
    items:[{product_id:grape.id,qty_received:97}],date}),/تأكيد الاستلام من الفرع/);
  const mgr={...owner,role:'branch_manager',branches:[unaizah]};
  const received=await apps.transitionFactoryOrder(db,mgr,order.id,{status:'received',
    items:[{product_id:grape.id,qty_received:97}],date});
  assert.equal(received.items[0].difference,3);
  const day=await mv.dayView(db,mgr,unaizah.id,date);
  assert.equal(day.lines.find(l=>l.product_id===grape.id).received,97);
  await assert.rejects(()=>apps.transitionFactoryOrder(db,mgr,order.id,{status:'received',
    items:[{product_id:grape.id,qty_received:97}],date}),/لا يمكن نقل|تم الاستلام/);
  const day2=await mv.dayView(db,mgr,unaizah.id,date);
  assert.equal(day2.lines.find(l=>l.product_id===grape.id).received,97,'no double add');
});

test('purchasing: owner approval only, receive invoice stock and paid expense, isolation',async()=>{
  const {db,owner,mgr,branches,date}=await fixture();
  const b=mgr.branches[0];
  const purUser=await growth.createStaff(db,owner,{name:'مشتريات عنيزة',email:'pur@test.local',
    password:'pur-pass-123456',role:'purchasing_manager',branch_ids:[b.id],lab_keys:[]});
  const pur={id:purUser.id,org_id:owner.org_id,name:purUser.name,role:'purchasing_manager',branches:[b],lab_keys:[]};
  const po=await opsPlus.createPurchase(db,pur,{supplier:'مورد اختبار',destination_type:'branch',branch_id:b.id,
    needed_date:date,items:[{ingredient_name:'أرز اختبار',qty_ordered:10,unit:'كجم',unit_price:5}]});
  assert.equal(po.status,'pending_approval'); assert.equal(po.total_sar,50); assert.equal(po.payment_status,'unpaid');
  await assert.rejects(()=>opsPlus.decidePurchaseOwner(db,pur,{id:po.id,approve:true}),/للمالك فقط/);
  await assert.rejects(()=>modern.decidePurchase(db,mgr,{id:po.id,approve:true}),/للمالك فقط/);
  await assert.rejects(()=>opsPlus.receivePurchase(db,pur,po.id,{items:[{purchase_order_item_id:po.items[0].id,qty_received:10}]}),/اعتماد المالك/);
  const approved=await opsPlus.decidePurchaseOwner(db,owner,{id:po.id,approve:true});
  assert.equal(approved.status,'approved');
  await opsPlus.markPurchaseOrdered(db,pur,po.id);
  const partial=await opsPlus.receivePurchase(db,pur,po.id,{items:[{purchase_order_item_id:po.items[0].id,qty_received:6}],
    invoice_no:'INV-TEST-1',invoice_total:30,payment_status:'paid',paid_method:'cash',date});
  assert.equal(partial.status,'partially_received'); assert.equal(partial.payment_status,'paid');
  let board=await opsPlus.purchaseBoard(db,pur);
  assert.equal(board.material_stock.find(s=>s.ingredient==='أرز اختبار').qty,6);
  assert.equal(board.supplier_invoices[0].invoice_no,'INV-TEST-1');
  const fin=await opsPlus.getClosingFinancials(db,mgr,b.id,date);
  assert.equal(fin.expenses_total,30); assert.match(fin.expenses[0].reason,/طلب شراء/);
  const full=await opsPlus.receivePurchase(db,pur,po.id,{items:[{purchase_order_item_id:po.items[0].id,qty_received:4}],
    invoice_no:'INV-TEST-2',invoice_total:20});
  assert.equal(full.status,'received');
  board=await opsPlus.purchaseBoard(db,pur);
  assert.equal(board.material_stock.find(s=>s.ingredient==='أرز اختبار').qty,10);
  await assert.rejects(()=>opsPlus.receivePurchase(db,pur,po.id,{items:[{purchase_order_item_id:po.items[0].id,qty_received:1}]}),/لا استلام/);
  const otherBranch=branches.find(x=>x.id!==b.id);
  await assert.rejects(()=>opsPlus.createPurchase(db,pur,{supplier:'مورد آخر',destination_type:'branch',
    branch_id:otherBranch.id,items:[{ingredient_name:'زيت',qty_ordered:1,unit_price:1}]}),/صلاحية/);
});

test('ops-plus HTTP + UI assets: lab/purchases icons, closing money fields',async()=>{
  const {db,owner}=await fixture();
  const server=http.createServer(createHandler({db}));
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const base=`http://127.0.0.1:${server.address().port}`;
  try{
    const login=await fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({email:'admin@durat.local',password:'adra-admin-change-me'})}).then(r=>r.json());
    const H={Authorization:'Bearer '+login.token,'Content-Type':'application/json'};
    const lab=await fetch(base+'/api/lab/board',{headers:H}).then(r=>r.json());
    assert.deepEqual(lab.labs.map(x=>x.lab.lab_key).sort(),['hail-lab','riyadh-lab','unaizah-lab']);
    const pur=await fetch(base+'/api/purchases/board',{headers:H}).then(r=>r.json());
    assert.ok(Array.isArray(pur.orders)); assert.match(pur.note,/لا دفع تلقائي/);
    const html=fs.readFileSync(path.join(__dirname,'..','public','index.html'),'utf8');
    const js=fs.readFileSync(path.join(__dirname,'..','public','app15.js'),'utf8');
    for(const s of ['تطبيق المعمل','المشتريات','مبيعات كاش','مبيعات شبكة','مصروفات اليوم','ملخص الإغلاق للمالك','مدير معمل','مسؤول مشتريات'])
      assert.ok(html.includes(s),s);
    assert.ok(html.includes('app15.js')); assert.match(js,/ownerClosingText/); assert.match(js,/اعتماد المالك/);
  }finally{ await new Promise(r=>server.close(r)); }
});
