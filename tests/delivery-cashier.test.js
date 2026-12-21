'use strict';
const test=require('node:test'); const assert=require('node:assert');
const fs=require('node:fs'); const path=require('node:path'); const http=require('node:http');
const crypto=require('node:crypto');
const {openDb}=require('../src/db'); const {seed}=require('../src/seed');
const {login}=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const delivery=require('../src/delivery');
const capp=require('../src/courier-app'); const push=require('../src/push');
const {createHandler}=require('../src/server');

async function fixture(){
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgr=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  const products=await mv.listProducts(db,owner);
  return {db,owner,mgr,branches:owner.branches,byName:n=>products.find(p=>p.name===n)};
}
async function courier(db,owner,branch,email){
  const c=await ops.createCourier(db,owner,{name:'مندوب كاشير '+email,email,
    password:'courier-pass-123',branch_ids:[branch.id],phone:'0500000011'});
  return {c,user:(await login(db,email,'courier-pass-123')).user};
}

test('flow: store order -> cashier accept -> dropdown assign -> notify -> pickup -> deliver, no duplicates',async()=>{
  const {db,owner,branches,byName}=await fixture(); const b=branches[0];
  await mv.saveReceiving(db,owner,b.id,mv.today(),[{product_id:byName('كبة').id,received:100}]);
  const a=await courier(db,owner,b,'dc-a@test.local');
  const o=await ops.createOrder(db,{branch_id:b.id,customer_name:'عميل متجر اختبار',
    customer_phone:'0500000007',customer_address:'حي اختبار',customer_neighborhood:'القادسية',
    fulfillment:'delivery',channel:'store',items:[{product_id:byName('كبة').id,qty:10}]});
  assert.equal(o.status,'new');
  const staff=await delivery.listNotifications(db,owner,{});
  assert.ok(staff.rows.some(n=>n.kind==='order_new'&&n.order_id===o.id),'cashier/staff notified of store order');
  const accepted=await ops.transitionOrder(db,owner,o.id,{status:'confirmed'});
  assert.equal(accepted.status,'confirmed');
  assert.equal(accepted.customer_whatsapp.sent,false,'official whatsapp not faked');
  assert.match(accepted.customer_whatsapp.manual_link,/wa\.me/);
  const dupAccept=await ops.transitionOrder(db,owner,o.id,{status:'confirmed'});
  assert.equal(dupAccept.duplicate,true,'duplicate accept is a no-op');
  const suggestion=await delivery.assignmentSuggestion(db,owner,o.id);
  assert.ok(suggestion.candidates.some(c=>c.key==='u:'+a.c.id&&c.eligible),
    'dropdown candidate: branch courier eligible with status/load fields');
  const cand=suggestion.candidates.find(c=>c.key==='u:'+a.c.id);
  assert.ok('status' in cand&&'active_orders' in cand);
  const assigned=await delivery.assignCourier(db,owner,o.id,a.c.id);
  assert.equal(assigned.has_login,true);
  const dupAssign=await delivery.assignCourier(db,owner,o.id,a.c.id);
  assert.equal(dupAssign.duplicate,true,'duplicate assign is a no-op');
  const mine=await capp.today(db,a.user,{});
  assert.deepEqual(mine.orders.map(x=>x.id),[o.id]);
  assert.ok(mine.notifications.some(n=>n.kind==='order_assigned'),'courier in-app notification');
  assert.equal(mine.push.enabled,true,'push config present for courier app');
  for(const s of ['preparing','ready']) await ops.transitionOrder(db,owner,o.id,{status:s});
  const pickup=await capp.action(db,a.user,{client_key:'dc-pickup',kind:'pickup',order_id:o.id});
  assert.equal(pickup.status,'out_for_delivery');
  const code=(await db.prepare('SELECT delivery_code FROM orders WHERE id=?').get(o.id)).delivery_code;
  const delivered=await capp.action(db,a.user,{client_key:'dc-deliver',kind:'deliver',order_id:o.id,delivery_code:code});
  assert.equal(delivered.status,'delivered');
  const dupDeliver=await capp.action(db,a.user,{client_key:'dc-deliver',kind:'deliver',order_id:o.id,delivery_code:code});
  assert.equal(dupDeliver.duplicate,true,'duplicate delivery prevented');
  const events=await db.prepare("SELECT COUNT(*) n FROM order_events WHERE order_id=? AND to_status='delivered'").get(o.id);
  assert.equal(Number(events.n),1);
  await db.close();
});

test('reject requires reason; cross-branch assign: manager blocked, owner allowed',async()=>{
  const {db,owner,mgr,branches,byName}=await fixture();
  const other=await courier(db,owner,branches[1],'dc-other@test.local');
  const o=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل رفض',
    customer_phone:'0500000008',customer_address:'حي',fulfillment:'delivery',channel:'store',
    items:[{product_id:byName('كبة').id,qty:5}]});
  await assert.rejects(()=>ops.transitionOrder(db,owner,o.id,{status:'cancelled'}),/سبب/);
  await assert.rejects(()=>delivery.assignCourier(db,mgr,o.id,other.c.id),/فرع|الإدارة العليا/);
  const byOwner=await delivery.assignCourier(db,owner,o.id,other.c.id);
  assert.equal(byOwner.ok,true,'owner may assign across branches explicitly');
  const rejected=await ops.transitionOrder(db,owner,o.id,{status:'cancelled',note:'الصنف غير متوفر اليوم'});
  assert.equal(rejected.status,'cancelled');
  await db.close();
});

test('web push: vapid keys, subscription, encrypted send, gone cleanup',async()=>{
  const {db,owner,branches}=await fixture();
  const a=await courier(db,owner,branches[0],'dc-push@test.local');
  const cfg=await push.pushConfig(db,a.user,{});
  assert.equal(cfg.enabled,true); assert.ok(cfg.public_key.length>80);
  assert.ok(!JSON.stringify(cfg).includes('private'),'private key never exposed');
  const ecdh=crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const sub={endpoint:'https://fcm.googleapis.com/fcm/send/sub/1',
    keys:{p256dh:ecdh.getPublicKey().toString('base64url'),
      auth:crypto.randomBytes(16).toString('base64url')}};
  await push.subscribe(db,a.user,sub);
  assert.equal((await push.pushConfig(db,a.user,{})).subscriptions,1);
  let seen=null;
  const sent=await push.sendToUser(db,{orgId:owner.org_id,userId:a.user.id,
    title:'طلب جديد',body:'اختبار',kind:'order_assigned'},{},
    async(url,opts)=>{seen={url,opts};return {status:201,ok:true};});
  assert.equal(sent.sent,1);
  assert.match(seen.opts.headers.Authorization,/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=/);
  assert.equal(seen.opts.headers['Content-Encoding'],'aes128gcm');
  assert.ok(Buffer.isBuffer(seen.opts.body)&&seen.opts.body.length>90,'encrypted payload');
  const gone=await push.sendToUser(db,{orgId:owner.org_id,userId:a.user.id,title:'x'},{},
    async()=>({status:410,ok:false}));
  assert.equal(gone.removed,1,'gone subscription removed');
  assert.equal((await push.pushConfig(db,a.user,{})).subscriptions,0);
  await assert.rejects(()=>push.subscribe(db,owner,sub),/مندوب فقط/);
  await db.close();
});

test('delivery cashier HTTP: pos sale blocked 410, archive kept, push routes courier-only',async()=>{
  const {db,owner,branches,byName}=await fixture();
  await courier(db,owner,branches[0],'dc-http@test.local');
  const srv=http.createServer(createHandler({db}));
  await new Promise(r=>srv.listen(0,r));
  const base='http://127.0.0.1:'+srv.address().port;
  const loginAs=async(email,password)=>(await (await fetch(base+'/api/login',{method:'POST',
    headers:{'Content-Type':'application/json'},body:JSON.stringify({email,password})})).json()).token;
  try{
    const admin=await loginAs('admin@durat.local','adra-admin-change-me');
    const H={Authorization:'Bearer '+admin,'Content-Type':'application/json'};
    let r=await fetch(base+'/api/pos/sales',{method:'POST',headers:H,body:JSON.stringify({
      branch_id:branches[0].id,payment_method:'cash',items:[{product_id:byName('كبة').id,qty:5}]})});
    assert.equal(r.status,410,'walk-in POS sale blocked: delivery cashier only');
    assert.match((await r.json()).error,/طلبات التوصيل فقط/);
    r=await fetch(base+'/api/pos/sales',{headers:H});
    assert.equal(r.status,200,'previous POS archive still readable');
    r=await fetch(base+'/api/orders',{method:'POST',headers:H,body:JSON.stringify({
      branch_id:branches[0].id,customer_name:'طلب إدارة',customer_phone:'0500000009',
      customer_address:'حي',fulfillment:'delivery',channel:'admin',
      items:[{product_id:byName('كبة').id,qty:5}]})});
    assert.equal(r.status,201,'shared order creation kept for admin orders section');
    const page=await (await fetch(base+'/')).text();
    assert.match(page,/كاشير التوصيل/); assert.match(page,/app12\.js/);
    assert.match(page,/قبول الطلب|طلبات التوصيل/);
    const ctok=await loginAs('dc-http@test.local','courier-pass-123');
    r=await fetch(base+'/api/courier-app/push/config',{headers:{Authorization:'Bearer '+ctok}});
    assert.equal(r.status,200); assert.equal((await r.json()).enabled,true);
    r=await fetch(base+'/api/courier-app/push/config',{headers:H});
    assert.equal(r.status,403,'push config is courier-scoped');
  }finally{ srv.close(); await db.close(); }
});

test('frontend assets: delivery cashier dropdown + courier push handlers',()=>{
  const pub=path.join(__dirname,'..','public');
  const app12=fs.readFileSync(path.join(pub,'app12.js'),'utf8');
  assert.match(app12,/data-dc-courier/); assert.match(app12,/قبول وإسناد/);
  assert.doesNotMatch(app12,/dcCreateManual|إنشاء طلب توصيل يدوي/,'no manual order creation in cashier');
  const index=fs.readFileSync(path.join(pub,'index.html'),'utf8');
  assert.doesNotMatch(index,/إنشاء طلب توصيل يدوي|id="posSell"|id="dcName"/,'manual order UI removed from cashier tab');
  assert.match(index,/أرشيف مبيعات كاشير سابقة/,'previous sales archive kept');
  assert.match(app12,/رفض بسبب/); assert.match(app12,/assignment-suggestion/);
  const sw=fs.readFileSync(path.join(pub,'courier-sw.js'),'utf8');
  assert.match(sw,/addEventListener\('push'/); assert.match(sw,/notificationclick/);
  const cjs=fs.readFileSync(path.join(pub,'courier.js'),'utf8');
  assert.match(cjs,/pushManager\.subscribe/); assert.match(cjs,/Notification\.requestPermission/);
  assert.match(cjs,/vibrate/);
});

test('day-1 guard: courier account requires explicit branch, UI never assigns all branches',async()=>{
  const {db,owner,branches}=await fixture();
  await assert.rejects(()=>ops.createCourier(db,owner,{name:'بلا فرع',email:'nobranch@test.local',
    password:'courier-pass-123',branch_ids:[]}),/اختر فرع المندوب/);
  const c=await ops.createCourier(db,owner,{name:'فرع واحد',email:'onebranch@test.local',
    password:'courier-pass-123',branch_ids:[branches[0].id]});
  const user=(await login(db,'onebranch@test.local','courier-pass-123')).user;
  assert.deepEqual(user.branches.map(b=>b.id),[branches[0].id]);
  const pub=path.join(__dirname,'..','public');
  for(const f of ['app2.js','app5.js','app7.js']){
    const s=fs.readFileSync(path.join(pub,f),'utf8');
    assert.doesNotMatch(s,/branch_ids:me\.branches\.map/,f+' must not assign every branch');
  }
  assert.match(fs.readFileSync(path.join(pub,'app7.js'),'utf8'),/saveProfileBranch7/);
  await db.close();
});
