'use strict';
const test=require('node:test'); const assert=require('node:assert/strict');
const {openDb}=require('../src/db'); const {seed,ensureCatalog}=require('../src/seed');
const ops=require('../src/ops'); const {productSource}=require('../src/product-source');

// Owner-approved mixed boxes 2026-12-22: verbatim names/descriptions/prices.
const BOXES=[
  ['بوكس اللمة المشكل',50,'10 حبات ورق عنب، و10 حبات ملفوف، و5 حبات محاشي مشكلة، و5 حبات كبة'],
  ['بوكس العائلة المشكل',80,'20 حبة ورق عنب، و10 حبات ملفوف، و10 حبات محاشي مشكلة، و10 حبات كبة'],
  ['بوكس الجمعات المشكل',150,'40 حبة ورق عنب، و20 حبة ملفوف، و20 حبة محاشي مشكلة، و20 حبة كبة'],
  ['بوكس المناسبات المشكل',200,'50 حبة ورق عنب، و30 حبة ملفوف، و25 حبة محاشي مشكلة، و20 حبة كبة'],
];

test('mixed boxes: catalog 22, approved names/prices/descriptions, branch packing',async()=>{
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

test('mixed boxes: live pre-rename catalog renamed in place, no duplicates',async()=>{
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  // Simulate production before the rename batch: old names, short notes.
  const oldNames={'بوكس اللمة المشكل':'بوكس اللمة 30 حبة','بوكس العائلة المشكل':'بوكس العائلة 50 حبة',
    'بوكس الجمعات المشكل':'بوكس الجمعات 100 حبة','بوكس المناسبات المشكل':'بوكس المناسبات 125 حبة'};
  const ids={};
  for(const [newName,oldName] of Object.entries(oldNames)){
    const row=await db.prepare('SELECT id FROM products WHERE name=?').get(newName);
    ids[newName]=row.id;
    await db.prepare('UPDATE products SET name=?, notes=? WHERE id=?').run(oldName,'وصف قصير',row.id);
  }
  await ensureCatalog(db);
  const cat=await ops.storeCatalog(db);
  assert.equal(cat.products.length,22);
  for(const [name,,contents] of BOXES){
    const p=cat.products.find(x=>x.name===name);
    assert.ok(p,name+' renamed');
    assert.equal(p.id,ids[name],name+' same product id');
    assert.ok(p.notes.includes(contents),name+' full description');
  }
  await db.close();
});
