'use strict';
const test=require('node:test'); const assert=require('node:assert');
const fs=require('node:fs'); const path=require('node:path');
const { openDb }=require('../src/db');
const { seed, ensureCatalog, CATALOG }=require('../src/seed');
const { login }=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const delivery=require('../src/delivery');
const pub=f=>fs.readFileSync(path.join(__dirname,'..','public',f),'utf8');

test('speed: catalog seeding runs once per process, not per catalog request',async()=>{
  const db=openDb(':memory:');
  const orgId=await ensureCatalog(db);
  const count=async()=>Number((await db.prepare(
    'SELECT COUNT(*) AS c FROM products WHERE org_id=?').get(orgId)).c);
  assert.equal(await count(),CATALOG.length);
  // second call is process-memory only: delete a row and confirm no reseed
  await db.prepare('DELETE FROM products WHERE org_id=? AND name=?')
    .run(orgId,'كبة');
  await ensureCatalog(db);
  assert.equal(await count(),CATALOG.length-1,'no per-request reseed');
  const server=fs.readFileSync(path.join(__dirname,'..','src','server.js'),'utf8');
  assert.ok(server.includes('ensureCatalog(db)'),'catalog endpoint uses ensureCatalog');
  assert.ok(!/store\/catalog[\s\S]{0,120}await seed\(db\)/.test(server),
    'catalog endpoint must not run full seed');
  await db.close();
});

test('speed: courier can be assigned to a brand-new delivery order',async()=>{
  const db=openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const products=await mv.listProducts(db,owner);
  const kubba=products.find(p=>p.name==='كبة');
  const prof=await delivery.createCourierProfile(db,owner,
    {name:'مندوب اختبار سرعة',phone:'966500000001',branch_ids:[]});
  const o=await ops.createOrder(db,{branch_id:owner.branches[0].id,
    customer_name:'عميل اختبار',customer_phone:'0500000000',
    customer_address:'حي القادسية',fulfillment:'delivery',
    items:[{product_id:kubba.id,qty:15}]});
  assert.equal(o.status,'new');
  const r=await delivery.assignCourier(db,owner,o.id,{courier_profile_id:prof.id});
  assert.equal(r.courier_profile_id,prof.id);
  assert.ok(r.courier_whatsapp_link.startsWith('https://wa.me/'));
  await db.close();
});

test('speed UI: lazy leaflet, day bottom-nav, sticky POS, quick qty, toasts, persistence, smart closing',()=>{
  const html=pub('index.html'), store=pub('store.html');
  assert.ok(!html.includes('vendor/leaflet'),'index must not preload leaflet');
  assert.ok(!store.includes('vendor/leaflet'),'store must not preload leaflet');
  assert.ok(html.includes('data-nav="day"'),'bottom nav has اليوم');
  assert.ok(!html.includes('data-nav="settings"'),'bottom nav drops rare settings');
  assert.ok(html.includes('id="posSticky"')&&html.includes('id="posStickySell"'),'sticky POS bar');
  assert.ok(html.includes('id="closeZeroBtn"')&&html.includes('id="closeSuggestBtn"'),'smart closing buttons');
  const ui=pub('ui.js');
  assert.ok(ui.includes('window.toast')&&ui.includes('ensureLeaflet')&&ui.includes('window.persist'));
  const app=pub('app.js');
  assert.ok(app.includes('saveReceiving(false)'),'receiving autosave keeps focus');
  assert.ok(app.includes("e.key==='Enter'"),'Enter moves to next receiving field');
  assert.ok(app.includes('sticky-col')&&app.indexOf('متبقي فعلي')<app.indexOf('مباع محسوب'),
    'remaining column right after sticky product');
  assert.ok(app.includes('smartCloseFill'));
  const app5=pub('app5.js');
  assert.ok(app5.includes('[5,10,20]'),'quick qty +5/+10/+20');
  assert.ok(app5.includes('posSetQty'),'qty field on card');
  assert.ok(app5.includes("persist.set('adra_pos_cart'")||app5.includes('adra_pos_cart'));
  assert.ok(app5.includes('adra_factory_qty'),'factory qty persistence');
  const storeJs=pub('store.js');
  assert.ok(storeJs.includes('adra_store_cart')&&storeJs.includes('adra_store_customer'));
  assert.ok(storeJs.includes('ensureLeaflet'),'store map lazy-loads leaflet');
  const app7=pub('app7.js');
  assert.ok(app7.includes('ensureLeaflet'),'courier map lazy-loads leaflet');
  assert.ok(app7.includes('المقترح مختار مسبقاً'),'suggested courier preselected');
  assert.ok(app7.includes('savedAssign'),'poll preserves courier selection');
  const sw=pub('sw.js');
  /* Lean precache (2026-12-21): store customers must not download admin
     scripts + Leaflet; those runtime-cache when actually opened. */
  for(const a of ['ui.js','store.js?v=store7','store.html'])
    assert.ok(sw.includes(a),'PWA precache includes '+a);
  assert.ok(!sw.slice(0,sw.indexOf('];')).includes('app6.js'),
    'admin scripts are not precached for store customers');
  assert.ok(sw.includes('caches.open(C).then(c => c.put(e.request, cp))'),
    'runtime caching still covers admin/leaflet after first open');
  assert.ok(sw.includes('caches.delete'),'old PWA caches cleaned');
});
