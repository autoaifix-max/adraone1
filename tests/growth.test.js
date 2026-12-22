'use strict';
const test=require('node:test'); const assert=require('node:assert');
const { openDb }=require('../src/db'); const { seed }=require('../src/seed');
const { login }=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const growth=require('../src/growth');
const { createHandler }=require('../src/server'); const http=require('node:http');

async function fixture(){
  const db=openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgrF=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  const products=await mv.listProducts(db,owner);
  return { db,owner,mgrF,branches:owner.branches,products,byName:n=>products.find(p=>p.name===n) };
}
const deliver=async(db,mgr,o,courierId=null)=>{
  for(const s of ['confirmed','preparing','ready']) await ops.transitionOrder(db,mgr,o.id,{status:s});
  if(courierId) await ops.transitionOrder(db,mgr,o.id,{status:'out_for_delivery',courier_id:courierId});
  return ops.transitionOrder(db,mgr,o.id,{status:'delivered'});
};

test('1 delivery: owner-approved policy (near free, >=50 free, far under 50 = 10, no minimum)',async()=>{
  const {db,owner,branches,byName}=await fixture();
  const cat=await ops.storeCatalog(db);
  assert.match(cat.delivery.policy_label,/معتمدة من أبو مانع/);
  assert.equal(cat.delivery.zones.length,2);
  // no delivery minimum: 5 kubba = 10 SAR far pays 10 fee, not rejected
  const small=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل',customer_phone:'0500000001',
    fulfillment:'delivery',delivery_near:false,customer_address:'حي بعيد',
    items:[{product_id:byName('كبة').id,qty:5}]});
  assert.equal(small.delivery_fee,10); assert.equal(small.total_sar,20);
  // far fee 10 on 40 SAR (legacy zone name still understood)
  const o=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل',customer_phone:'0500000001',
    fulfillment:'delivery',delivery_zone:'داخل عنيزة',customer_address:'حي القادسية',
    items:[{product_id:byName('بوكس ورق عنب 40 حبة').id,qty:1}]});
  assert.equal(o.subtotal_sar,40); assert.equal(o.delivery_fee,10); assert.equal(o.total_sar,50);
  // free at 50+ anywhere in Unaizah
  const free=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل',customer_phone:'0500000001',
    fulfillment:'delivery',delivery_zone:'داخل عنيزة',customer_address:'حي القادسية',
    items:[{product_id:byName('بوكس العائلة المشكل').id,qty:1}]});
  assert.equal(free.delivery_fee,0); assert.equal(free.total_sar,80);
  // pickup: no fee, no minimum (legacy behaviour intact)
  const pick=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل',customer_phone:'0500000001',
    items:[{product_id:byName('كبة').id,qty:5}]});
  assert.equal(pick.fulfillment,'pickup'); assert.equal(pick.total_sar,10);
  // admin can retune: fee 3, min 5, free-over 30
  await ops.setSettings(db,owner,{delivery_fee_default:'3',delivery_min_order:'5',delivery_free_over:'30',delivery_zones_json:'',delivery_near_free:'0'});
  const q=growth.quoteDelivery(await ops.getSettings(db,owner.org_id),{fulfillment:'delivery',subtotal:20});
  assert.equal(q.fee,3); assert.equal(q.min_order,5);
  await db.close();
});

test('2 slots: config, capacity, branch suggestion by load',async()=>{
  const {db,owner,branches,byName}=await fixture();
  await ops.setSettings(db,owner,{open_time:'12:00',close_time_slots:'15:00',slot_minutes:'60',slot_capacity_per_branch:'1'});
  const settings=await ops.getSettings(db,owner.org_id);
  const slots=await growth.listSlots(db,owner.org_id,settings,mv.today());
  assert.deepEqual(slots.branches[0].slots.map(s=>s.time),['12:00','13:00','14:00']);
  const tomorrow=new Date(Date.now()+864e5).toLocaleDateString('en-CA',{timeZone:'Asia/Riyadh'});
  const slot=`${tomorrow}T13:00`; const fixedNow=new Date(`${tomorrow}T09:00:00+03:00`).toISOString();
  await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل',customer_phone:'0500000002',
    scheduled_slot:slot,at:fixedNow,items:[{product_id:byName('كبة').id,qty:5}]});
  await assert.rejects(()=>ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل',customer_phone:'0500000002',
    scheduled_slot:slot,at:fixedNow,items:[{product_id:byName('كبة').id,qty:5}]}),/ممتلئة/);
  await assert.rejects(()=>ops.createOrder(db,{branch_id:branches[1].id,customer_name:'عميل',customer_phone:'0500000002',
    scheduled_slot:`${tomorrow}T09:00`,at:fixedNow,items:[{product_id:byName('كبة').id,qty:5}]}),/فتحة الاستلام غير صالحة/);
  const sug=await growth.suggestBranch(db,owner.org_id,settings,slot);
  assert.equal(sug.suggested_branch_id,branches[1].id,'emptier branch suggested');
  await db.close();
});

test('3 stockout: rate-based alert + transfer suggestion, no auto transfer',async()=>{
  const {db,owner,branches,byName}=await fixture(); const today=mv.today();
  const kubba=byName('كبة');
  // branch A: 20 received, 15 pending in orders -> remaining est 5, high rate
  await mv.saveReceiving(db,owner,branches[0].id,today,[{product_id:kubba.id,received:20}]);
  await mv.saveReceiving(db,owner,branches[1].id,today,[{product_id:kubba.id,received:200}]);
  await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل',customer_phone:'0500000003',
    items:[{product_id:kubba.id,qty:15}]});
  const settings=await ops.getSettings(db,owner.org_id);
  const at=new Date(); // elapsed clamped >=1h so rate >=15/h, hours_left <= 0.34
  const fc=await growth.stockoutForecast(db,owner,settings,at);
  const lineA=fc.branches.find(b=>b.branch_id===branches[0].id).lines.find(l=>l.product==='كبة');
  assert.equal(lineA.at_risk,true); assert.ok(lineA.hours_left<3);
  assert.equal(lineA.transfer_suggestion.from_branch_id,branches[1].id);
  assert.ok(lineA.transfer_suggestion.qty>0);
  const alerts=await ops.listAlerts(db,owner,{status:'open'});
  assert.ok(alerts.some(a=>a.kind==='stockout'),'in-system alert raised');
  const transfers=await mv.listTransfers(db,owner,{});
  assert.equal(transfers.length,0,'no automatic transfer created');
  await db.close();
});

test('4 feedback: rating/complaint linked to order+branch+courier, delivered only',async()=>{
  const {db,owner,mgrF,branches,byName}=await fixture();
  const courier=await ops.createCourier(db,owner,{name:'مندوب',email:'fb@test.local',password:'courier-pass-123',branch_ids:[branches[0].id]});
  const o=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل',customer_phone:'0500000004',
    items:[{product_id:byName('كبة').id,qty:10}]});
  await assert.rejects(()=>growth.submitFeedback(db,owner.org_id,{code:o.code,token:o.rating_token,rating:5}),/بعد التسليم/);
  await deliver(db,mgrF,o,courier.id);
  await assert.rejects(()=>growth.submitFeedback(db,owner.org_id,{code:o.code,token:'wrong',rating:5}),/غير صالح/);
  const fb=await growth.submitFeedback(db,owner.org_id,{code:o.code,token:o.rating_token,rating:2,complaint:'وصل بارداً'});
  assert.equal(fb.branch_id,branches[0].id); assert.equal(fb.courier_id,courier.id);
  await assert.rejects(()=>growth.submitFeedback(db,owner.org_id,{code:o.code,token:o.rating_token,rating:5}),/سابقاً/);
  const list=await growth.listFeedback(db,owner);
  assert.equal(list.summary.complaints,1); assert.equal(list.summary.avg_rating,2);
  assert.equal(list.rows[0].courier_name,'مندوب');
  await db.close();
});

test('5 coupons: percent/fixed/free-delivery, limits, expiry, impact',async()=>{
  const {db,owner,branches,byName}=await fixture();
  await growth.createCoupon(db,owner,{code:'WELCOME10',kind:'percent',value:10,max_uses:1});
  await growth.createCoupon(db,owner,{code:'OLD',kind:'fixed',value:5,expires_at:'2020-01-01T00:00:00.000Z'});
  await growth.createCoupon(db,owner,{code:'FREEDEL',kind:'free_delivery',value:0,min_subtotal:30});
  const o=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل',customer_phone:'0500000005',
    coupon_code:'welcome10',items:[{product_id:byName('بوكس ورق عنب 40 حبة').id,qty:1}]});
  assert.equal(o.discount_sar,4); assert.equal(o.total_sar,36);
  await assert.rejects(()=>ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل',customer_phone:'0500000006',
    coupon_code:'WELCOME10',items:[{product_id:byName('كبة').id,qty:10}]}),/اكتمل حد استخدام/);
  await assert.rejects(()=>growth.validateCoupon(db,owner.org_id,'OLD',50,'0500000005'),/منتهي/);
  const fd=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل',customer_phone:'0500000005',
    fulfillment:'delivery',delivery_zone:'داخل عنيزة',customer_address:'حي',coupon_code:'FREEDEL',
    items:[{product_id:byName('بوكس ورق عنب 40 حبة').id,qty:1}]});
  assert.equal(fd.delivery_fee,0); assert.equal(fd.total_sar,40);
  const list=await growth.listCoupons(db,owner);
  const w=list.find(c=>c.code==='WELCOME10');
  assert.equal(w.impact.uses,1); assert.equal(w.impact.revenue_sar,36); assert.equal(w.impact.discount_sar,4);
  await assert.rejects(()=>growth.createCoupon(db,mgrUser(db),{code:'X1Y',kind:'fixed',value:1}).catch(e=>{throw e}),/دارة العليا/);
  await db.close();
  function mgrUser(){ return {role:'branch_manager',org_id:owner.org_id,id:2,branches}; }
});

test('6 loyalty + addresses + profile/reorder identity (phone+token, no password)',async()=>{
  const {db,owner,mgrF,branches,byName}=await fixture();
  await ops.setSettings(db,owner,{loyalty_owner_approved:'1',incentive_loyalty:'1',loyalty_points_per_10sar:'1',loyalty_point_value_sar:'1',loyalty_max_discount_pct:'20'});
  const o=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل',customer_phone:'0500000007',
    fulfillment:'delivery',delivery_zone:'داخل الحي (قريب)',customer_address:'حي القادسية شارع 1',
    items:[{product_id:byName('بوكس العائلة المشكل').id,qty:1}]});
  assert.equal(o.total_sar,80); // free-over reached
  await deliver(db,mgrF,o);
  const profile=await growth.customerProfile(db,owner.org_id,'0500000007',o.tracking_token);
  assert.equal(profile.points_balance,8,'1 pt per 10 SAR on delivery');
  assert.equal(profile.addresses.length,1);
  assert.equal(profile.last_order.items[0].product_name,'بوكس العائلة المشكل');
  await assert.rejects(()=>growth.customerProfile(db,owner.org_id,'0500000007','bad-token'),/تحقق غير صالح/);
  // redeem 8 points (cap 20% of 40 = 8)
  const o2=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل',customer_phone:'0500000007',
    loyalty_redeem_points:8,items:[{product_id:byName('بوكس ورق عنب 40 حبة').id,qty:1}]});
  assert.equal(o2.discount_sar,8); assert.equal(o2.total_sar,32); assert.equal(o2.points_balance,0);
  // cancel refunds points
  await ops.transitionOrder(db,mgrF,o2.id,{status:'cancelled',note:'إلغاء اختبار استرداد النقاط'});
  const p2=await growth.customerProfile(db,owner.org_id,'0500000007',o.tracking_token);
  assert.equal(p2.points_balance,8,'points refunded on cancel');
  await db.close();
});

test('7 courier board: order, wa.me customer, maps link, photo proof delivery',async()=>{
  const {db,owner,mgrF,branches,byName}=await fixture();
  const courier=await ops.createCourier(db,owner,{name:'مندوب',email:'cb@test.local',password:'courier-pass-123',branch_ids:[branches[0].id]});
  const courierUser=(await login(db,'cb@test.local','courier-pass-123')).user;
  const o=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل',customer_phone:'0500000008',
    fulfillment:'delivery',delivery_zone:'داخل عنيزة',customer_address:'حي الفاخرية',
    items:[{product_id:byName('بوكس ورق عنب 40 حبة').id,qty:1}]});
  for(const s of ['confirmed','preparing','ready']) await ops.transitionOrder(db,mgrF,o.id,{status:s});
  await ops.transitionOrder(db,mgrF,o.id,{status:'out_for_delivery',courier_id:courier.id});
  const board=await growth.courierBoard(db,courierUser);
  assert.equal(board.orders.length,1);
  assert.match(board.orders[0].customer_whatsapp,/^https:\/\/wa\.me\/966500000008/);
  assert.match(board.orders[0].maps_link,/google\.com\/maps/);
  assert.equal(board.orders[0].delivery_code,undefined,'code not leaked to courier');
  const png=Buffer.from([0x89,0x50,0x4e,0x47]).toString('base64');
  const done=await ops.transitionOrder(db,courierUser,o.id,{status:'delivered',
    proof_photo:{filename:'proof.png',mime:'image/png',data_base64:png}});
  assert.equal(done.status,'delivered','photo proof substitutes code');
  const proof=await db.prepare('SELECT kind FROM delivery_proofs WHERE order_id=?').get(o.id);
  assert.equal(proof.kind,'photo');
  await db.close();
});

test('8 weekly export rows + honest schedule status',async()=>{
  const {db,owner,branches,byName}=await fixture();
  await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل',customer_phone:'0500000009',
    items:[{product_id:byName('كبة').id,qty:10}]});
  const data=await growth.weeklyExportRows(db,owner,{});
  assert.ok(data.orders.length>=1); assert.equal(data.orders[0].total_sar,20);
  const st=growth.exportStatus(await ops.getSettings(db,owner.org_id),null);
  assert.equal(st.schedule_enabled,false);
  assert.match(st.honest_note,/Google Sheets\/Drive غير مفعّلة/);
  await db.close();
});

test('9 fine roles: receiver/supervisor/accountant isolation + audit',async()=>{
  const {db,owner,branches,byName}=await fixture();
  await growth.createStaff(db,owner,{name:'مستلم',email:'recv@test.local',password:'receiver-pass-1',role:'order_receiver',branch_ids:[branches[0].id]});
  await growth.createStaff(db,owner,{name:'مشرف',email:'sup@test.local',password:'supervisor-pass',role:'branch_supervisor',branch_ids:[branches[0].id]});
  await growth.createStaff(db,owner,{name:'محاسب',email:'acc@test.local',password:'accountant-pass',role:'accountant_readonly',branch_ids:[]});
  const recv=(await login(db,'recv@test.local','receiver-pass-1')).user;
  const sup=(await login(db,'sup@test.local','supervisor-pass')).user;
  const acc=(await login(db,'acc@test.local','accountant-pass')).user;
  const o=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل',customer_phone:'0500000010',
    items:[{product_id:byName('كبة').id,qty:10}]});
  // receiver: orders yes (own branch), day-write no, other branch no
  await ops.transitionOrder(db,recv,o.id,{status:'confirmed'});
  await assert.rejects(()=>mv.saveReceiving(db,recv,branches[0].id,mv.today(),[]),/لا صلاحية/);
  const oB=await ops.createOrder(db,{branch_id:branches[1].id,customer_name:'عميل',customer_phone:'0500000010',
    items:[{product_id:byName('كبة').id,qty:10}]});
  await assert.rejects(()=>ops.transitionOrder(db,recv,oB.id,{status:'confirmed'}),/لا صلاحية للوصول إلى هذا الفرع/);
  assert.equal((await ops.listOrders(db,recv)).length,1,'branch isolation');
  // supervisor: day draft yes, approve close no, coupons no
  await mv.saveReceiving(db,sup,branches[0].id,mv.today(),[{product_id:byName('كبة').id,received:50}]);
  await mv.saveClosingDraft(db,sup,branches[0].id,mv.today(),[{product_id:byName('كبة').id,closing_remaining:40}]);
  await assert.rejects(()=>mv.approveClose(db,sup,branches[0].id,mv.today()),/لا صلاحية/);
  await assert.rejects(()=>growth.createCoupon(db,sup,{code:'SUP1',kind:'fixed',value:1}),/دارة العليا/);
  // accountant: reads all branches, writes nothing
  assert.ok((await ops.listOrders(db,acc)).length>=2);
  assert.ok((await growth.weeklyExportRows(db,acc,{})).orders.length>=2);
  await assert.rejects(()=>ops.transitionOrder(db,acc,o.id,{status:'preparing'}),/لا صلاحية/);
  await assert.rejects(()=>mv.saveReceiving(db,acc,branches[0].id,mv.today(),[]),/لا صلاحية/);
  // audit recorded staff creation
  const auditRows=await db.prepare("SELECT action FROM audit_log WHERE action='staff.create'").all();
  assert.equal(auditRows.length,3);
  await db.close();
});

test('10 whatsapp official: setup checklist only, not live, no secrets',async()=>{
  const {db,owner}=await fixture();
  const st=growth.whatsappSetup({},await ops.getSettings(db,owner.org_id));
  assert.equal(st.official_api_configured,false); assert.equal(st.live_activation,false);
  assert.ok(st.checklist.some(c=>c.key==='WHATSAPP_TOKEN'&&!c.done));
  assert.match(st.note,/لا تفعيل حي/);
  assert.ok(!JSON.stringify(st).match(/EAA[A-Za-z0-9]/),'no token material');
  await db.close();
});

test('HTTP growth: slots, coupon validate, feedback, profile, export download, role guards',async()=>{
  const db=openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const ownerToken=(await login(db,'admin@durat.local','adra-admin-change-me')).token;
  await growth.createStaff(db,owner,{name:'محاسب',email:'acc2@test.local',password:'accountant-pass',role:'accountant_readonly'});
  const accToken=(await login(db,'acc2@test.local','accountant-pass')).token;
  await growth.createCoupon(db,owner,{code:'HTTP10',kind:'percent',value:10});
  const server=http.createServer(createHandler({db}));
  await new Promise(r=>server.listen(0,r)); const base=`http://127.0.0.1:${server.address().port}`;
  const post=(path,body,token)=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',
    ...(token?{Authorization:'Bearer '+token}:{})},body:JSON.stringify(body)});
  try{
    const cat=await fetch(base+'/api/store/catalog').then(r=>r.json());
    assert.ok(cat.delivery.zones.length>=1); assert.ok(cat.slot_times.length>=1);
    const slots=await fetch(base+'/api/store/slots').then(r=>r.json());
    assert.equal(slots.branches.length,10); assert.ok(slots.suggestion.suggested_branch);
    const kubba=cat.products.find(p=>p.name==='كبة');
    const created=await post('/api/store/orders',{branch_id:cat.branches[0].id,customer_name:'عميل',
      customer_phone:'0500000011',coupon_code:'HTTP10',items:[{product_id:kubba.id,qty:20}]}).then(r=>r.json());
    assert.equal(created.discount_sar,4); assert.equal(created.total_sar,36);
    const val=await post('/api/store/coupon/validate',{code:'HTTP10',subtotal:100}).then(r=>r.json());
    assert.equal(val.discount,10);
    const profile=await post('/api/store/profile',{phone:'0500000011',token:created.tracking_token}).then(r=>r.json());
    assert.equal(profile.last_order.code,created.code);
    const badProfile=await post('/api/store/profile',{phone:'0500000011',token:'x'});
    assert.equal(badProfile.status,403);
    // accountant: export download ok, write blocked
    const exp=await fetch(base+'/api/export/weekly?format=csv',{headers:{Authorization:'Bearer '+accToken}});
    assert.equal(exp.status,200); assert.match(await exp.text(),/حركة كميات|طلب/);
    const expX=await fetch(base+'/api/export/weekly?format=xlsx',{headers:{Authorization:'Bearer '+ownerToken}});
    assert.equal(expX.status,200); assert.ok((await expX.arrayBuffer()).byteLength>1000);
    const write=await post('/api/coupons',{code:'ACC1',kind:'fixed',value:1},accToken);
    assert.equal(write.status,403,'accountant read-only at HTTP layer');
    const setup=await fetch(base+'/api/whatsapp/setup',{headers:{Authorization:'Bearer '+ownerToken}}).then(r=>r.json());
    assert.equal(setup.live_activation,false);
    const stock=await fetch(base+'/api/stockout',{headers:{Authorization:'Bearer '+ownerToken}}).then(r=>r.json());
    assert.equal(stock.branches.length,10);
  } finally { server.close(); await db.close(); }
});

test('migration: pre-growth SQLite DB gains roles, order columns, new tables',async()=>{
  const fs=require('node:fs'); const os=require('node:os'); const path=require('node:path');
  const { DatabaseSync }=require('node:sqlite');
  const file=path.join(os.tmpdir(),'adra-old-'+Date.now()+'.db');
  const raw=new DatabaseSync(file);
  raw.exec(`CREATE TABLE organizations(id INTEGER PRIMARY KEY,name TEXT,slug TEXT UNIQUE,created_at TEXT);
    CREATE TABLE branches(id INTEGER PRIMARY KEY,org_id INTEGER,name_ar TEXT,name_en TEXT,city TEXT,slug TEXT);
    CREATE TABLE users(id INTEGER PRIMARY KEY,org_id INTEGER,email TEXT UNIQUE,name TEXT,
      role TEXT CHECK(role IN ('owner','branch_manager','courier')),password_hash TEXT,created_at TEXT,phone TEXT);
    CREATE TABLE orders(id INTEGER PRIMARY KEY,org_id INTEGER,branch_id INTEGER,code TEXT UNIQUE,channel TEXT,
      customer_name TEXT,customer_phone TEXT,customer_address TEXT,note TEXT,status TEXT,courier_id INTEGER,
      total_sar REAL,total_complete INTEGER,payment_status TEXT,tracking_token TEXT,delivery_code TEXT,
      created_by INTEGER,created_at TEXT,updated_at TEXT,delivered_at TEXT);`);
  raw.close();
  const db=openDb(file);
  const cols=(await db.prepare("SELECT name FROM pragma_table_info('orders')").all()).map(r=>r.name);
  for(const c of ['fulfillment','delivery_fee','coupon_code','scheduled_slot','rating_token']) assert.ok(cols.includes(c),c);
  await db.prepare("INSERT INTO organizations(id,name,slug,created_at) VALUES(1,'x','durat-alenab','t')").run();
  await db.prepare("INSERT INTO users(org_id,email,name,role,password_hash,created_at) VALUES(1,'a@b.c','محاسب','accountant_readonly','x','t')").run();
  assert.ok(await db.prepare("SELECT id FROM coupons LIMIT 1").get()===undefined);
  await db.close(); fs.rmSync(file,{force:true});
});

test('voice synonym proposal: consent required, text-only sanitised, owner-pending, deduped',async()=>{
  const {db,owner}=await fixture();
  await assert.rejects(()=>growth.voiceSynonymProposal(db,owner.org_id,{phrase:'ابغى ورق عنب',consent:false}),/موافقة/);
  const r=await growth.voiceSynonymProposal(db,owner.org_id,
    {phrase:'ابغى حلا 0501234567 ورق عنب',consent:true});
  assert.equal(r.status,'pending_owner_approval');
  const row=await db.prepare("SELECT * FROM smart_proposals WHERE kind='voice_synonym'").get();
  assert.equal(row.status,'pending');
  assert.doesNotMatch(row.payload_json,/0501234567/);
  const dup=await growth.voiceSynonymProposal(db,owner.org_id,
    {phrase:'ابغى حلا ورق عنب',consent:true});
  assert.equal(dup.duplicate,true);
});
