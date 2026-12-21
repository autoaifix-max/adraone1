'use strict';
/* دفعة السرعة والوضوح 2026-12-21: طلب عميل أسرع، كاشير بضغطة، مندوب أخف. */
const test=require('node:test'); const assert=require('node:assert');
const fs=require('node:fs'); const path=require('node:path');
const { openDb }=require('../src/db');
const { seed }=require('../src/seed');
const { login }=require('../src/auth');
const mv=require('../src/movement'); const ops=require('../src/ops');
const growth=require('../src/growth');
const pub=f=>fs.readFileSync(path.join(__dirname,'..','public',f),'utf8');

test('speed-ux: Arabic-Indic phone digits accepted and normalized',async()=>{
  assert.equal(growth.normalizePhone('٠٥٠١٢٣٤٥٦٧'),'966501234567');
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const kubba=(await mv.listProducts(db,owner)).find(p=>p.name==='كبة');
  const o=await ops.createOrder(db,{branch_id:owner.branches[0].id,
    customer_name:'عميل أرقام عربية',customer_phone:'٠٥٠١٢٣٤٥٦٧',
    customer_address:'حي القادسية',fulfillment:'delivery',
    items:[{product_id:kubba.id,qty:5}]});
  assert.equal(o.status,'new');
  const row=await db.prepare('SELECT customer_phone FROM orders WHERE id=?').get(o.id);
  assert.equal(row.customer_phone,'0501234567');
  await db.close();
});

test('speed-ux: catalog availability stays correct after day start (grouped queries)',async()=>{
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const b=owner.branches[0];
  const kubba=(await mv.listProducts(db,owner)).find(p=>p.name==='كبة');
  await mv.saveReceiving(db,owner,b.id,mv.today(),[{product_id:kubba.id,received:100}]);
  const o=await ops.createOrder(db,{branch_id:b.id,customer_name:'عميل توفر',
    customer_phone:'0500000001',customer_address:'حي',fulfillment:'delivery',
    items:[{product_id:kubba.id,qty:15}]});
  assert.equal(o.status,'new');
  const cat=await ops.storeCatalog(db);
  const p=cat.products.find(x=>x.id===kubba.id);
  assert.equal(p.availability[b.id].known,true);
  assert.equal(p.availability[b.id].remaining_est,85,'100 received - 15 reserved');
  assert.ok(!JSON.stringify(cat).includes('المتاح يُؤكد عند تأكيد الطلب'),
    'no repeated availability note bloating the catalog payload');
  await db.close();
});

test('speed-ux: store tap updates one card, branch remembered, parallel load',()=>{
  const js=pub('store.js'), html=pub('store.html');
  assert.match(js,/function refreshCard/);
  assert.ok(!/stepQty[\s\S]{0,400}renderCatalog\(\)/.test(js),
    'qty tap must not re-render the whole catalog');
  assert.match(js,/adra_store_branch/,'returning customer branch remembered');
  assert.match(js,/Promise\.all\(\[\s*\n?\s*api\('\/api\/store\/catalog'/,
    'catalog and slots load in parallel');
  assert.match(js,/normDigits/);
  assert.match(html,/عنيزة والرياض/);
  assert.ok(html.includes('store.js?v=store10'));
});

test('speed-ux: lean service-worker precache (no admin/leaflet for store customers)',()=>{
  const sw=pub('sw.js');
  assert.match(sw,/adra-v26/);
  const assets=sw.slice(sw.indexOf('const ASSETS'),sw.indexOf('];',sw.indexOf('const ASSETS')));
  assert.ok(!assets.includes('app12.js')&&!assets.includes('leaflet'),
    'store first visit must not precache admin scripts or Leaflet');
  const csw=pub('courier-sw.js');
  assert.match(csw,/adra-courier-v6/);
  assert.ok(!csw.slice(0,csw.indexOf('];')).includes('leaflet'));
});

test('speed-ux: cashier accept+assign one tap, selection survives poll, debounced search',()=>{
  const js=pub('app12.js');
  assert.match(js,/data-dc-accept-assign/);
  assert.match(js,/قبول وإسناد للمندوب المختار/);
  assert.match(js,/const chosen=\{\}/,'courier selection preserved across 15s poll');
  assert.match(js,/dcQTimer/,'search debounced, not 3 API calls per keystroke');
});

test('speed-ux: courier direct pickup action and throttled location',()=>{
  const js=pub('courier.js');
  assert.match(js,/data-pickup/,'ready order picked up from the card, no detail detour');
  assert.match(js,/lastLocSent/,'GPS sends throttled');
  assert.ok(!js.includes('الفرعان'),'no stale two-branch fallback');
});

test('back-nav: internal back button + phone back via History API in all three apps',()=>{
  const admin=pub('app5.js'), index=pub('index.html');
  assert.match(index,/id="backBtn"/);
  assert.match(admin,/history\.pushState\(\{adraTab:name/);
  assert.match(admin,/addEventListener\('popstate'/);
  assert.match(admin,/navDepth>0\) history\.back\(\)/);
  const store=pub('store.js'), storeHtml=pub('store.html');
  assert.match(storeHtml,/id="storeBackBtn"/);
  assert.match(store,/history\.pushState\(\{adraSection:key/);
  assert.match(store,/addEventListener\('popstate'/);
  assert.match(store,/storeNavDepth>0\) history\.back\(\)/);
  const courier=pub('courier.js'), courierHtml=pub('courier.html');
  assert.match(courierHtml,/id="courierBackBtn"/);
  assert.match(courier,/pushCourierHistory\(\{courierTab,courierModal:id\}\)/,
    'order detail is a history step: phone back closes it, not the app');
  assert.match(courier,/addEventListener\('popstate'/);
  assert.match(courier,/courierNavDepth>0\) history\.back\(\)/);
});
