'use strict';
const test=require('node:test'); const assert=require('node:assert');
const fs=require('node:fs'); const path=require('node:path'); const http=require('node:http');
const { openDb }=require('../src/db'); const { seed }=require('../src/seed');
const { login }=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const apps=require('../src/apps');
const restaurant=require('../src/restaurant');
const { createHandler }=require('../src/server');

async function fixture(){
  const db=openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgrF=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  return { db,owner,mgrF };
}
const BURGER_BRIEF=`اسم المطعم: برجر الدار
النشاط: برجر ومشويات
المدينة: بريدة
الفروع: حي الريان، حي الصفراء
أوقات العمل من 12 ظهراً إلى 12 مساءً
رسوم التوصيل 12 ريال، حد أدنى 35، توصيل مجاني فوق 120
واتساب: 966511111111
البرجر:
برجر لحم كلاسيك - 28 ريال
برجر دجاج مقرمش - 24 ريال
المشويات:
مشكل مشويات - 65 ريال
سلطة اليوم - 15 ريال`;

test('restaurant wizard: deterministic draft from a non-grape brief, nothing invented',async()=>{
  const {db,owner,mgrF}=await fixture();
  const r=await restaurant.analyzeBrief(db,owner,BURGER_BRIEF,{env:{}});
  assert.equal(r.mode,'deterministic-no-llm');
  const d=r.draft;
  assert.equal(d.restaurant.name,'برجر الدار');
  assert.equal(d.restaurant.city,'بريدة');
  assert.equal(d.restaurant.whatsapp,'966511111111');
  assert.equal(d.branches.length,2);
  assert.equal(d.products.length,4);
  assert.equal(d.products.find(p=>p.name.includes('لحم')).price,28);
  assert.equal(d.products.find(p=>p.name.includes('لحم')).category,'البرجر');
  assert.equal(d.settings.delivery_fee,12);
  assert.equal(d.settings.delivery_min_order,35);
  assert.equal(d.settings.delivery_free_over,120);
  assert.ok(d.roles_proposed.length>=4 && d.templates.cashier && d.templates.couriers);
  // nothing created yet, manager cannot use the wizard
  assert.equal((await restaurant.listRestaurants(db,owner)).length,1);
  await assert.rejects(()=>restaurant.analyzeBrief(db,mgrF,BURGER_BRIEF,{env:{}}),/عليا/);
  // unpriced product stays unpriced + missing question
  const r2=await restaurant.analyzeBrief(db,owner,
    'اسم المطعم: بيتزا النور\nالنشاط: بيتزا\nالمدينة: الرس\nالمنتجات: بيتزا خضار، بيتزا دجاج',{env:{}});
  assert.equal(r2.draft.products.length,2);
  assert.ok(r2.draft.products.every(p=>p.price===null));
  assert.ok(r2.draft.missing.some(x=>x.includes('أسعار غير مذكورة')));
  assert.ok(r2.draft.missing.some(x=>x.includes('واتساب')));
  await db.close();
});

test('restaurant wizard: approve creates isolated restaurant, store, cashier; Durat untouched',async()=>{
  const {db,owner,mgrF}=await fixture();
  const duratProductsBefore=(await mv.listProducts(db,owner)).length;
  const r=await restaurant.analyzeBrief(db,owner,BURGER_BRIEF,{env:{}});
  const created=await restaurant.approveDraft(db,owner,r.id);
  assert.equal(created.branches,2); assert.equal(created.products,4);
  assert.match(created.store_path,/^\/store\//);
  await assert.rejects(()=>restaurant.approveDraft(db,owner,r.id),/أُنشئت بالفعل/);
  // isolated catalogs
  const duratCat=await ops.storeCatalog(db);
  assert.ok(duratCat.products.some(p=>p.name==='كبة'));
  assert.ok(!duratCat.products.some(p=>p.name.includes('برجر')));
  const burgerCat=await ops.storeCatalog(db,created.slug);
  assert.equal(burgerCat.restaurant.name,'برجر الدار');
  assert.equal(burgerCat.products.length,4);
  assert.equal(burgerCat.branches.length,2);
  assert.equal(burgerCat.whatsapp_number,'966511111111');
  // store order lands in the new org only
  const burger=burgerCat.products.find(p=>p.name.includes('لحم'));
  const order=await ops.createOrder(db,{org_id:created.org_id,branch_id:burgerCat.branches[0].id,
    customer_name:'عميل اختبار',customer_phone:'0500000001',items:[{product_id:burger.id,qty:2}]});
  assert.equal(order.total_sar,56);
  const orderRow=await db.prepare('SELECT org_id FROM orders WHERE id=?').get(order.id);
  assert.equal(orderRow.org_id,created.org_id);
  // owner switches; cashier + day work in the new restaurant
  const switched=await restaurant.switchRestaurant(db,owner,created.org_id);
  const owner2=switched.user;
  assert.equal(owner2.org_id,created.org_id);
  assert.equal(owner2.branches.length,2);
  const products2=await mv.listProducts(db,owner2);
  assert.equal(products2.length,4);
  const today=mv.today();
  await mv.saveReceiving(db,owner2,owner2.branches[0].id,today,[{product_id:burger.id,received:20}]);
  const sale=await apps.createPosSale(db,owner2,{branch_id:owner2.branches[0].id,
    payment_method:'cash',tendered_sar:100,items:[{product_id:burger.id,qty:3}]});
  assert.equal(sale.total_sar,84);
  // manager of Durat still sees only Durat; cannot switch
  assert.equal((await restaurant.listRestaurants(db,mgrF)).length,1);
  await assert.rejects(()=>restaurant.switchRestaurant(db,mgrF,created.org_id),/عليا/);
  // switch back: Durat intact
  const back=await restaurant.switchRestaurant(db,owner2,owner.home_org_id||owner.org_id);
  assert.equal((await mv.listProducts(db,back.user)).length,duratProductsBefore);
  assert.equal((await restaurant.listRestaurants(db,back.user)).length,2);
  await db.close();
});

test('restaurant wizard: LLM draft sanitized — invented price/phone stripped',async()=>{
  const {db,owner}=await fixture();
  // configure fake provider settings
  await ops.setSettings(db,owner,{ai_enabled:'1',ai_provider:'groq',ai_model:'qwen/qwen3.8-27b',
    ai_base_url:'https://api.groq.com/openai/v1',ai_monthly_budget_sar:'0',
    ai_price_in_per_1m_sar:'0',ai_price_out_per_1m_sar:'0',ai_daily_request_limit:'90'});
  const fetchImpl=async()=>({ ok:true, status:200,
    text:async()=>JSON.stringify({ choices:[{message:{content:JSON.stringify({
      restaurant:{name:'برجر الدار',city:'بريدة',activity:'برجر',whatsapp:'966599999999'},
      branches:[{name:'حي الريان',city:'بريدة'}],
      products:[{name:'برجر لحم كلاسيك',category:'البرجر',unit:'وجبة',price:28},
        {name:'منتج مخترع',category:'عام',unit:'وجبة',price:999}],
      settings:{open_time:'12:00',close_time:'23:00',delivery_fee:777} })}}],
      usage:{prompt_tokens:100,completion_tokens:50} }) });
  const r=await restaurant.analyzeBrief(db,owner,BURGER_BRIEF,
    {env:{ADRA_AI_API_KEY:'test-key'},fetchImpl});
  assert.equal(r.mode,'llm');
  assert.equal(r.draft.restaurant.whatsapp,''); // invented phone stripped
  assert.equal(r.draft.products.find(p=>p.name.includes('مخترع')).price,null);
  assert.equal(r.draft.settings.delivery_fee,null); // 777 not in brief
  await db.close();
});

test('restaurant wizard HTTP + UI: routes owner-only, tile and tab present',async()=>{
  const html=fs.readFileSync(path.join(__dirname,'..','public','index.html'),'utf8');
  assert.ok(html.includes('مطعم جديد بالذكاء')&&html.includes('id="tab-restaurants"'));
  assert.ok(html.includes('id="restaurantSwitch"')&&html.includes('app8.js'));
  const app8=fs.readFileSync(path.join(__dirname,'..','public','app8.js'),'utf8');
  assert.ok(app8.includes('/api/restaurants/analyze')&&app8.includes('/approve'));
  const {db,owner}=await fixture();
  const server=http.createServer(createHandler({db,env:{}}));
  await new Promise(r=>server.listen(0,r));
  const base=`http://127.0.0.1:${server.address().port}`;
  try{
    const loginRes=await fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({email:'admin@durat.local',password:'adra-admin-change-me'})}).then(r=>r.json());
    const H={Authorization:'Bearer '+loginRes.token,'Content-Type':'application/json'};
    const analyzed=await fetch(base+'/api/restaurants/analyze',{method:'POST',headers:H,
      body:JSON.stringify({brief:BURGER_BRIEF})}).then(r=>r.json());
    assert.equal(analyzed.draft.restaurant.name,'برجر الدار');
    const created=await fetch(`${base}/api/restaurants/drafts/${analyzed.id}/approve`,
      {method:'POST',headers:H,body:'{}'}).then(r=>r.json());
    assert.ok(created.store_path.startsWith('/store/'));
    const cat=await fetch(base+'/api/store/catalog?restaurant='+created.slug).then(r=>r.json());
    assert.equal(cat.products.length,4);
    const page=await fetch(base+created.store_path);
    assert.equal(page.status,200);
    const anon=await fetch(base+'/api/restaurants');
    assert.equal(anon.status,401);
  } finally { server.close(); await db.close(); }
});
