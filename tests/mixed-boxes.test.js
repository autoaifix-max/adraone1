'use strict';
const test=require('node:test'); const assert=require('node:assert/strict');
const {openDb}=require('../src/db'); const {seed,ensureCatalog}=require('../src/seed');
const ops=require('../src/ops'); const {productSource}=require('../src/product-source');

// Owner-approved mixed boxes 2026-12-22: exact contents/prices, no duplicates.
const BOXES=[
  ['بوكس اللمة 30 حبة',50,'10 ورق عنب + 10 ملفوف + 5 محاشي مشكلة + 5 كبة + فتة صغير'],
  ['بوكس العائلة 50 حبة',80,'20 ورق عنب + 10 ملفوف + 10 محاشي مشكلة + 10 كبة + فتة صغير'],
  ['بوكس الجمعات 100 حبة',150,'40 ورق عنب + 20 ملفوف + 20 محاشي مشكلة + 20 كبة + فتة صغير'],
  ['بوكس المناسبات 125 حبة',200,'50 ورق عنب + 30 ملفوف + 25 محاشي مشكلة + 20 كبة + فتتان كبيرتان'],
];

test('mixed boxes: catalog 22, approved prices/contents, branch packing only',async()=>{
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const cat=await ops.storeCatalog(db);
  assert.equal(cat.products.length,22);
  for(const [name,price,contents] of BOXES){
    const matches=cat.products.filter(p=>p.name===name);
    assert.equal(matches.length,1,name+' not duplicated');
    assert.equal(matches[0].price,price,name+' price');
    assert.ok(matches[0].notes.includes(contents),name+' contents');
    assert.match(matches[0].notes,/نصف كلاسيك ونصف سبايسي/);
    assert.equal(matches[0].featured,true,name+' featured');
    const src=productSource(matches[0]);
    assert.equal(src.source_type,'branch_packing');
    assert.equal(src.lab_allowed,false);
  }
  await db.close();
});

test('mixed boxes: pre-existing 20-product catalog gains 2 boxes + contents once',async()=>{
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  // Simulate production before this batch: remove the two new boxes and
  // clear contents of the two pre-existing boxes, then run ensureCatalog.
  await db.prepare("DELETE FROM products WHERE name IN ('بوكس اللمة 30 حبة','بوكس المناسبات 125 حبة')").run();
  await db.prepare("UPDATE products SET notes=NULL WHERE name IN ('بوكس العائلة 50 حبة','بوكس الجمعات 100 حبة')").run();
  await ensureCatalog(db);
  const cat=await ops.storeCatalog(db);
  assert.equal(cat.products.length,22);
  for(const [name,,contents] of BOXES)
    assert.ok(cat.products.find(p=>p.name===name).notes.includes(contents),name);
  await db.close();
});
