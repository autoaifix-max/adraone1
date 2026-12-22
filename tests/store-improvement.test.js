'use strict';
const test=require('node:test'); const assert=require('node:assert');
const fs=require('node:fs'); const path=require('node:path'); const http=require('node:http');
const { openDb }=require('../src/db'); const { seed }=require('../src/seed');
const { login }=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const { createHandler }=require('../src/server');
const pub=f=>fs.readFileSync(path.join(__dirname,'..','public',f),'utf8');

test('store improvement: catalog featured boxes, loyalty, payment honesty',async()=>{
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const cat=await ops.storeCatalog(db);
  const featured=cat.products.filter(p=>p.featured);
  assert.ok(featured.length>=2,'family/gathering boxes featured');
  assert.ok(featured.every(p=>/بوكس/.test(p.category)&&p.price>=50&&p.price_known),
    'featured only owner-priced boxes, no invented offer');
  assert.ok(cat.products.find(p=>p.name==='بوكس العائلة المشكل').featured);
  assert.ok(!cat.products.find(p=>p.name==='كبة').featured);
  assert.equal(cat.loyalty.enabled,false,'loyalty off until owner approves values (2026-12-22)');
  assert.equal(cat.loyalty.max_discount_pct,null,'no invented loyalty values');
  assert.equal(cat.payment_methods.cash_on_delivery,true);
  assert.equal(cat.payment_methods.electronic_enabled,false,
    'electronic payment stays honestly disabled until owner enables it');
  assert.match(cat.payment,/لا دفع إلكتروني مفعّل/);
  await db.close();
});

test('store improvement: full order flow, free-delivery rule, live tracking ETA',async()=>{
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const products=await mv.listProducts(db,owner);
  const byName=n=>products.find(p=>p.name===n);
  // 40 SAR far delivery pays 10; completing to >=50 makes it free.
  const small=await ops.createOrder(db,{branch_id:owner.branches[0].id,
    customer_name:'عميل اختبار متجر',customer_phone:'0500000001',
    customer_address:'حي بعيد',fulfillment:'delivery',delivery_near:false,
    items:[{product_id:byName('بوكس ورق عنب 40 حبة').id,qty:1}]});
  assert.equal(small.delivery_fee,10); assert.equal(small.total_sar,50);
  const big=await ops.createOrder(db,{branch_id:owner.branches[0].id,
    customer_name:'عميل اختبار متجر',customer_phone:'0500000001',
    customer_address:'حي بعيد',fulfillment:'delivery',delivery_near:false,
    items:[{product_id:byName('بوكس ورق عنب 40 حبة').id,qty:1},
           {product_id:byName('فتة درة العنب صغير').id,qty:1}]});
  assert.equal(big.delivery_fee,0,'>=50 SAR free delivery in Unaizah');
  assert.match(big.delivery_fee_reason,/مجاني/);
  const tracked=await ops.trackOrder(db,big.code,big.tracking_token);
  assert.match(tracked.eta_label,/تقديرياً|المجدول/,'ETA labelled an estimate');
  assert.ok(tracked.created_at&&tracked.updated_at);
  assert.ok(tracked.whatsapp_link===null||tracked.whatsapp_link.startsWith('https://wa.me/'));
  await db.close();
});

test('store improvement UI: visual cards, sticky cart, folded options, tracking timeline, PWA',()=>{
  const html=pub('store.html'), js=pub('store.js'), css=pub('store.css'), sw=pub('sw.js');
  for(const id of ['featured','catChips','stSort','stOnlyAvail','stickyBar','stickyGo',
    'freeProgress','summaryBox','installBtn','waBtn','heroInfo','trackSection'])
    assert.ok(html.includes(`id="${id}"`),'store has #'+id);
  assert.ok(html.includes('store.css')&&html.includes('store-manifest.webmanifest'));
  assert.ok(html.includes('<details class="optional-box"'),'optional fields folded');
  assert.ok(!html.includes('vendor/leaflet'),'leaflet stays lazy');
  assert.ok(js.includes('رسم توضيحي'),'art labelled illustrative, not a photo claim');
  assert.ok(js.includes('freeDeliverySuggestion')&&js.includes('applySuggestion'),
    'free-delivery completion suggestion');
  assert.ok(js.includes('timeline')&&js.includes("r.status==='out_for_delivery'?15000:30000"),
    'live tracking timeline auto-refresh');
  assert.ok(js.includes('beforeinstallprompt'),'PWA install prompt');
  assert.ok(!js.includes('أضف للسلة'),'duplicate add button removed');
  assert.ok(css.includes('.sticky-bar')&&css.includes('.p-card')&&css.includes('prefers-reduced-motion'));
  assert.ok(sw.includes('store.css')&&sw.includes('store-manifest.webmanifest'),'PWA caches store assets');
  const manifest=JSON.parse(pub('store-manifest.webmanifest'));
  assert.equal(manifest.start_url,'/store'); assert.equal(manifest.display,'standalone');
});

test('store improvement HTTP: catalog cache header + order + track end to end',async()=>{
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const server=http.createServer(createHandler({db}));
  await new Promise(r=>server.listen(0,r));
  const base=`http://127.0.0.1:${server.address().port}`;
  try{
    const catRes=await fetch(base+'/api/store/catalog');
    assert.equal(catRes.status,200);
    assert.match(catRes.headers.get('cache-control')||'',/max-age=30/);
    const cat=await catRes.json();
    assert.equal(cat.products.length,22); assert.equal(cat.branches.length,9);
    const box=cat.products.find(p=>p.name==='بوكس العائلة المشكل');
    const created=await fetch(base+'/api/store/orders',{method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({branch_id:cat.branches[1].id,customer_name:'عميل اختبار متجر',
        customer_phone:'0500000002',customer_address:'حي القادسية',fulfillment:'delivery',
        delivery_near:false,items:[{product_id:box.id,qty:1}]})});
    assert.equal(created.status,201);
    const order=await created.json();
    assert.equal(order.delivery_fee,0,'80 SAR box ships free');
    const tracked=await fetch(`${base}/api/store/orders/${order.code}?token=${order.tracking_token}`)
      .then(r=>r.json());
    assert.equal(tracked.status,'new'); assert.ok(tracked.eta_label);
    assert.equal(tracked.delivery_code,order.delivery_code);
    const page=await fetch(base+'/store').then(r=>r.text());
    assert.ok(page.includes('stickyBar')&&page.includes('store.css'));
  } finally { server.close(); await db.close(); }
});
