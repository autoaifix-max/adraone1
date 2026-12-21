'use strict';
const test=require('node:test'); const assert=require('node:assert/strict');
const fs=require('node:fs'); const path=require('node:path');
const {openDb}=require('../src/db'); const {seed}=require('../src/seed');
const {login}=require('../src/auth'); const mv=require('../src/movement');
const opsPlus=require('../src/ops-plus'); const apps=require('../src/apps');
const smart=require('../src/smart'); const ops=require('../src/ops');

async function fixture(){
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgr=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  const products=await mv.listProducts(db,owner);
  return {db,owner,mgr,products,date:mv.today(),branch:mgr.branches[0]};
}
const byCat=(products,cat)=>products.find(p=>p.category===cat);

test('lab scope: only grape/malfouf/mahashi in lab board, production, dispatch and factory orders',async()=>{
  const {db,owner,mgr,products,date,branch}=await fixture();
  const board=await opsPlus.labBoard(db,owner,{date});
  assert.deepEqual([...new Set(board.products.map(p=>p.category))].sort(),['محاشي','ملفوف','ورق عنب'].sort());
  assert.equal(board.products.length,5);
  for(const cat of ['بوكسات','فتة','كبة']){
    const p=byCat(products,cat);
    await assert.rejects(()=>opsPlus.saveLabProduction(db,owner,{lab_key:'unaizah-lab',date,
      lines:[{product_id:p.id,qty_produced:1}]}),/لا يدخل إنتاج المعمل/);
    await assert.rejects(()=>opsPlus.createLabDispatch(db,owner,{lab_key:'unaizah-lab',branch_id:branch.id,date,
      items:[{product_id:p.id,qty_dispatched:1}]}),/لا يدخل خروج المعمل/);
    await assert.rejects(()=>apps.createFactoryOrder(db,mgr,{branch_id:branch.id,
      items:[{product_id:p.id,qty:1}]}),/لا يدخل طلب المعمل/);
    await assert.rejects(()=>smart.createProposal(db,owner,{kind:'factory_order',title:'طلب معمل',
      payload:{branch_id:branch.id,product_id:p.id,qty:1},branch_id:branch.id}),/لا يدخل مقترح طلب المعمل/);
  }
  // Legacy zero rows from an old client do not break saving lab production.
  const grape=byCat(products,'ورق عنب'), box=byCat(products,'بوكسات');
  const saved=await opsPlus.saveLabProduction(db,owner,{lab_key:'unaizah-lab',date,lines:[
    {product_id:grape.id,qty_produced:100},{product_id:box.id,qty_produced:0}]});
  assert.equal(saved.labs[0].production.length,1);
  assert.equal(saved.labs[0].totals.produced,100);
});

test('branch sources: boxes packed, fatta produced, kubba refrigerated; closing sold intact',async()=>{
  const {db,mgr,products,date,branch}=await fixture();
  const grape=byCat(products,'ورق عنب'), box=products.find(p=>p.name==='بوكس ورق عنب 10 حبات'),
    fatta=byCat(products,'فتة'), kubba=byCat(products,'كبة');
  // 100 grape pieces arrived from lab; 20 were packed into 2 boxes at branch,
  // so loose grape entered is 80 and boxes entered separately: no double count.
  const view=await mv.saveReceiving(db,mgr,branch.id,date,[
    {product_id:grape.id,received:80,source:'المطبخ المركزي'},
    {product_id:box.id,received:2,source:'المطبخ المركزي'},
    {product_id:fatta.id,received:10,source:'المعمل'},
    {product_id:kubba.id,received:30,source:'المعمل'}]);
  const line=id=>view.lines.find(l=>l.product_id===id);
  assert.equal(line(grape.id).source_ar,'من المعمل');
  assert.equal(line(box.id).source_ar,'تغليف بالفرع من الحبات المتاحة');
  assert.equal(line(fatta.id).source_ar,'إنتاج بالفرع');
  assert.equal(line(kubba.id).source_ar,'مخزون مبرد بالفرع');
  assert.equal(line(box.id).received_source,'تغليف بالفرع من الحبات المتاحة');
  assert.equal(line(fatta.id).received_source,'إنتاج بالفرع');
  assert.equal(line(kubba.id).received_source,'مخزون مبرد بالفرع');
  await mv.saveClosingDraft(db,mgr,branch.id,date,[
    {product_id:grape.id,closing_remaining:30,waste_broken:2},
    {product_id:box.id,closing_remaining:0},
    {product_id:fatta.id,closing_remaining:2,waste_damaged:1},
    {product_id:kubba.id,closing_remaining:10,waste_broken:3,waste_unfit:2}]);
  const closed=await mv.dayView(db,mgr,branch.id,date);
  const sold=id=>closed.lines.find(l=>l.product_id===id).sold;
  assert.equal(sold(grape.id),48); assert.equal(sold(box.id),2);
  assert.equal(sold(fatta.id),7); assert.equal(sold(kubba.id),15);
  const fin=await opsPlus.getClosingFinancials(db,mgr,branch.id,date);
  assert.match(fin.report_text,/بوكسات \(تغليف بالفرع من الحبات المتاحة\)/);
  assert.match(fin.report_text,/فتة \(إنتاج بالفرع\)/);
  assert.match(fin.report_text,/كبة \(مخزون مبرد بالفرع\)/);
});

test('prep order and store catalog: lab prep excludes branch items, store prices unchanged',async()=>{
  const {db,owner,products,branch}=await fixture();
  const prep=await smart.generatePrepOrder(db,owner,{});
  assert.ok(prep.lines.length>0);
  assert.ok(prep.lines.every(l=>['ورق عنب','ملفوف','محاشي'].includes(
    products.find(p=>p.id===l.product_id).category)));
  const catalog=await ops.storeCatalog(db);
  assert.equal(catalog.products.length,20);
  assert.equal(catalog.products.find(p=>p.category==='كبة').price,2);
  assert.equal(catalog.products.find(p=>p.category==='فتة').price,10);
  assert.equal(catalog.products.find(p=>p.name==='بوكس العائلة 50 حبة').price,80);
  const html=fs.readFileSync(path.join(__dirname,'..','public','index.html'),'utf8');
  const app5=fs.readFileSync(path.join(__dirname,'..','public','app5.js'),'utf8');
  const app15=fs.readFileSync(path.join(__dirname,'..','public','app15.js'),'utf8');
  assert.match(html,/البوكسات تُغلّف بالفروع، والفتة تُنتج بالفروع، والكبة مخزون مبرد بالفروع/);
  assert.match(app5,/\['ورق عنب','ملفوف','محاشي'\]\.includes\(p\.category\)/);
  assert.match(app15,/إنتاج اليوم — ورق عنب وملفوف ومحاشي فقط/);
});
