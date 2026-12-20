'use strict';
const test=require('node:test'); const assert=require('node:assert');
const fs=require('node:fs'); const path=require('node:path'); const http=require('node:http');
const { openDb }=require('../src/db'); const { seed }=require('../src/seed');
const { login }=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const delivery=require('../src/delivery');
const capp=require('../src/courier-app');
const { createHandler }=require('../src/server');

async function fixture(){
  const db=openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const products=await mv.listProducts(db,owner);
  return {db,owner,branches:owner.branches,byName:n=>products.find(p=>p.name===n)};
}
async function courier(db,owner,branch,email){
  const c=await ops.createCourier(db,owner,{name:'مندوب تطبيق '+email,email,
    password:'courier-pass-123',branch_ids:[branch.id]});
  return {c,user:(await login(db,email,'courier-pass-123')).user};
}
async function readyOrder(db,owner,branch,product,extra={}){
  const o=await ops.createOrder(db,{branch_id:branch.id,customer_name:'عميل تطبيق اختبار',
    customer_phone:'0500000003',customer_address:'حي القادسية، شارع اختبار',
    customer_neighborhood:'القادسية',fulfillment:'delivery',
    items:[{product_id:product.id,qty:10}],...extra});
  for(const s of ['confirmed','preparing','ready'])
    await ops.transitionOrder(db,owner,o.id,{status:s});
  return o;
}

test('courier app today: own assigned orders only, profile, route, performance',async()=>{
  const {db,owner,branches,byName}=await fixture(); const b=branches[0];
  const a=await courier(db,owner,b,'app-a@test.local');
  const other=await courier(db,owner,b,'app-b@test.local');
  const mine=await readyOrder(db,owner,b,byName('كبة'));
  const theirs=await readyOrder(db,owner,b,byName('كبة'));
  await delivery.assignCourier(db,owner,mine.id,a.c.id);
  await delivery.assignCourier(db,owner,theirs.id,other.c.id);
  const t=await capp.today(db,a.user,{});
  assert.equal(t.app,'courier');
  assert.deepEqual(t.orders.map(o=>o.id),[mine.id],'isolation: only own orders');
  assert.equal(t.orders[0].items[0].qty,10);
  assert.match(t.orders[0].whatsapp_link,/wa\.me/);
  assert.match(t.orders[0].maps_link,/google\.com\/maps/);
  assert.equal(t.route[0].code,mine.code);
  assert.equal(t.courier.branches[0].id,b.id);
  assert.ok(t.notifications.some(n=>n.kind==='order_assigned'));
  assert.ok(!JSON.stringify(t).includes('tracking_token'),'no customer tokens leaked');
  await assert.rejects(()=>capp.today(db,owner,{}),/مندوب فقط/,'owner cannot use courier app API');
  await db.close();
});

test('shift lifecycle: start, location only on shift, end clears location',async()=>{
  const {db,owner,branches}=await fixture();
  const a=await courier(db,owner,branches[0],'shift@test.local');
  await delivery.setOwnCourierStatus(db,a.user,'unavailable');
  await assert.rejects(()=>delivery.updateCourierLocation(db,a.user,
    {sharing:true,lat:26.09,lng:43.98}),/أثناء الوردية/);
  const s1=await capp.startShift(db,a.user);
  const s2=await capp.startShift(db,a.user);
  assert.equal(s1.shift.id,s2.shift.id,'starting twice keeps one shift');
  const loc=await capp.action(db,a.user,{client_key:'loc-1',kind:'location',
    location:{sharing:true,lat:26.09,lng:43.98,accuracy:12}});
  assert.equal(loc.sharing,true);
  let t=await capp.today(db,a.user,{});
  assert.equal(t.location.lat,26.09); assert.equal(t.location.accuracy_m,12);
  const end=await capp.endShift(db,a.user);
  assert.equal(end.location_sharing,false); assert.equal(end.status,'unavailable');
  t=await capp.today(db,a.user,{});
  assert.equal(t.shift,null); assert.equal(t.location,null,'coordinates cleared at shift end');
  const raw=await db.prepare('SELECT location_lat FROM users WHERE id=?').get(a.user.id);
  assert.equal(raw.location_lat,null);
  await db.close();
});

test('offline replay: pickup/deliver/fail execute once per client_key',async()=>{
  const {db,owner,branches,byName}=await fixture(); const b=branches[0];
  const a=await courier(db,owner,b,'sync@test.local');
  const o=await readyOrder(db,owner,b,byName('كبة'));
  await delivery.assignCourier(db,owner,o.id,a.c.id);
  const p1=await capp.action(db,a.user,{client_key:'k-pickup',kind:'pickup',order_id:o.id});
  const p2=await capp.action(db,a.user,{client_key:'k-pickup',kind:'pickup',order_id:o.id});
  assert.equal(p1.status,'out_for_delivery'); assert.equal(p2.duplicate,true);
  const code=(await db.prepare('SELECT delivery_code FROM orders WHERE id=?').get(o.id)).delivery_code;
  const d1=await capp.action(db,a.user,{client_key:'k-deliver',kind:'deliver',order_id:o.id,delivery_code:code});
  const d2=await capp.action(db,a.user,{client_key:'k-deliver',kind:'deliver',order_id:o.id,delivery_code:code});
  assert.equal(d1.status,'delivered'); assert.equal(d2.duplicate,true,'no duplicate delivery');
  const events=await db.prepare("SELECT COUNT(*) n FROM order_events WHERE order_id=? AND to_status='delivered'").get(o.id);
  assert.equal(Number(events.n),1);
  const o2=await readyOrder(db,owner,b,byName('كبة'));
  await delivery.assignCourier(db,owner,o2.id,a.c.id);
  const f=await capp.action(db,a.user,{client_key:'k-fail',kind:'fail',order_id:o2.id,reason:'العميل لا يرد'});
  assert.equal(f.status,'ready','fail returns order to ready for reassignment');
  await assert.rejects(()=>capp.action(db,a.user,{kind:'pickup',order_id:o2.id}),/مفتاح مزامنة/);
  await db.close();
});

test('courier app HTTP: /courier page, manifest, sw, api isolation',async()=>{
  const {db,owner,branches,byName}=await fixture(); const b=branches[0];
  const a=await courier(db,owner,b,'http@test.local');
  const o=await readyOrder(db,owner,b,byName('كبة'));
  await delivery.assignCourier(db,owner,o.id,a.c.id);
  const server=http.createServer(createHandler({db}));
  await new Promise(r=>server.listen(0,r));
  const base='http://127.0.0.1:'+server.address().port;
  try{
    const page=await fetch(base+'/courier');
    assert.equal(page.status,200);
    const html=await page.text();
    assert.match(html,/مناديب درة العنب/);
    assert.match(html,/courier-manifest\.webmanifest/);
    assert.match(page.headers.get('permissions-policy')||'',/geolocation=\(self\)/);
    const man=await (await fetch(base+'/courier-manifest.webmanifest')).json();
    assert.equal(man.name,'مناديب درة العنب'); assert.equal(man.start_url,'/courier');
    assert.equal(man.display,'standalone'); assert.ok(man.icons.length);
    const sw=await fetch(base+'/courier-sw.js'); assert.equal(sw.status,200);
    assert.match(await sw.text(),/adra-courier/);
    assert.equal((await fetch(base+'/api/courier-app/today')).status,401,'api needs login');
    const loginRes=await fetch(base+'/api/login',{method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({email:'http@test.local',password:'courier-pass-123'})});
    const {token}=await loginRes.json();
    const today=await (await fetch(base+'/api/courier-app/today',
      {headers:{Authorization:'Bearer '+token}})).json();
    assert.deepEqual(today.orders.map(x=>x.id),[o.id]);
    const forbidden=await fetch(base+'/api/dashboard',{headers:{Authorization:'Bearer '+token}});
    assert.equal(forbidden.status,403,'courier cannot reach admin dashboard');
  } finally { server.close(); await db.close(); }
});

test('courier app frontend assets: offline queue, install, lazy map',()=>{
  const pub=path.join(__dirname,'..','public');
  const js=fs.readFileSync(path.join(pub,'courier.js'),'utf8');
  assert.match(js,/adraCourierQueue/); assert.match(js,/client_key/);
  assert.match(js,/beforeinstallprompt/); assert.match(js,/watchPosition/);
  assert.match(js,/vendor\/leaflet\/leaflet\.js/);
  const html=fs.readFileSync(path.join(pub,'courier.html'),'utf8');
  assert.match(html,/dir="rtl"/); assert.match(html,/apple-mobile-web-app-capable/);
  assert.ok(fs.existsSync(path.join(pub,'courier-icon.svg')));
});
