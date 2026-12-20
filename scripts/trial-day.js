'use strict';
/* Isolated ADRA trial-day runner. Refuses production DB env; all data is
 * explicitly TEST/TRIAL in a fresh local SQLite archive. */
const fs=require('fs'); const path=require('path'); const assert=require('assert');
for(const k of ['DATABASE_URL','POSTGRES_URL','NEON_DATABASE_URL','POSTGRES_PRISMA_URL','VERCEL']) {
  if(process.env[k]) throw new Error(`رفض تشغيل اليوم التجريبي مع ${k} حتى لا تتلوث بيانات حقيقية`);
}
process.env.NODE_ENV='test';
const outDir=process.env.ADRA_TRIAL_OUT || path.join(__dirname,'..','..','goals','adra','hidden_files','trial-day-2026-12-20');
fs.mkdirSync(outDir,{recursive:true});
const dbPath=path.join(outDir,'trial-day.db');
for(const suffix of ['','-wal','-shm']) fs.rmSync(dbPath+suffix,{force:true});
const {openDb}=require('../src/db'); const {seed}=require('../src/seed');
const {login}=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const apps=require('../src/apps');
const delivery=require('../src/delivery'); const {runAgent}=require('../src/agents');

const flows=[]; let operations=0;
async function flow(name,clicks,fn){
  const t=performance.now(); operations++;
  try{ const result=await fn(); flows.push({name,clicks_estimate:clicks,ms:Math.round((performance.now()-t)*10)/10,status:'ok'}); return result; }
  catch(e){ flows.push({name,clicks_estimate:clicks,ms:Math.round((performance.now()-t)*10)/10,status:'error',error:e.message}); throw e; }
}
async function probe(name,clicks,fn){
  const t=performance.now(); operations++;
  try{ await fn(); flows.push({name,clicks_estimate:clicks,ms:Math.round((performance.now()-t)*10)/10,status:'unexpected_ok'}); }
  catch(e){ flows.push({name,clicks_estimate:clicks,ms:Math.round((performance.now()-t)*10)/10,status:'rejected_as_expected',error:e.message}); }
}

(async()=>{
  const started=new Date(); const db=openDb(dbPath); await seed(db, process.env, { enforceWorkHours:false }); // isolated trial at any hour
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgrF=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  const mgrQ=(await login(db,'qadisiyah@durat.local','adra-qadisiyah-change-me')).user;
  const F=owner.branches.find(b=>b.slug==='al-fakhriyah');
  const Q=owner.branches.find(b=>b.slug==='al-qadisiyah');
  const products=await mv.listProducts(db,owner); const P=n=>products.find(p=>p.name===n);
  const grape=P('ورق عنب كلاسيك'), cabbage=P('ملفوف كلاسيك'), kubba=P('كبة'),
    mahashi=P('محاشي مشكلة'), fatta=P('فتة درة العنب صغير');
  const today=mv.today(); const prev=ops.addDays(today,-1);
  const trial='يوم تجريبي موسوم — ليست مبيعات حقيقية';

  // Previous closed day in isolated DB creates labelled carryover.
  await flow('تهيئة مرحّل الفاخرية من يوم سابق تجريبي مغلق',6,async()=>{
    await mv.saveReceiving(db,mgrF,F.id,prev,[
      {product_id:grape.id,received:20,source:trial},{product_id:cabbage.id,received:10,source:trial},
      {product_id:kubba.id,received:10,source:trial},{product_id:fatta.id,received:5,source:trial}]);
    const lines=(await mv.dayView(db,mgrF,F.id,prev)).lines.map(l=>({product_id:l.product_id,
      closing_remaining:[grape.id,cabbage.id,kubba.id,fatta.id].includes(l.product_id)?l.received:0}));
    await mv.saveClosingDraft(db,mgrF,F.id,prev,lines,trial); await mv.approveClose(db,mgrF,F.id,prev);
  });
  await flow('تهيئة مرحّل القادسية من يوم سابق تجريبي مغلق',6,async()=>{
    await mv.saveReceiving(db,mgrQ,Q.id,prev,[
      {product_id:grape.id,received:10,source:trial},{product_id:cabbage.id,received:10,source:trial},
      {product_id:mahashi.id,received:10,source:trial},{product_id:kubba.id,received:5,source:trial}]);
    const lines=(await mv.dayView(db,mgrQ,Q.id,prev)).lines.map(l=>({product_id:l.product_id,
      closing_remaining:[grape.id,cabbage.id,mahashi.id,kubba.id].includes(l.product_id)?l.received:0}));
    await mv.saveClosingDraft(db,mgrQ,Q.id,prev,lines,trial); await mv.approveClose(db,mgrQ,Q.id,prev);
  });

  const factoryF=await flow('طلب معمل الفاخرية حتى الاستلام الفعلي مع فرق',11,async()=>{
    const o=await apps.createFactoryOrder(db,mgrF,{branch_id:F.id,needed_date:today,note:trial,items:[
      {product_id:grape.id,qty:100},{product_id:cabbage.id,qty:60},
      {product_id:kubba.id,qty:40},{product_id:fatta.id,qty:10}]});
    await apps.transitionFactoryOrder(db,mgrF,o.id,{status:'preparing',note:trial});
    await apps.transitionFactoryOrder(db,mgrF,o.id,{status:'dispatched',note:trial});
    return apps.transitionFactoryOrder(db,mgrF,o.id,{status:'received',date:today,note:trial,items:[
      {product_id:grape.id,qty_received:95},{product_id:cabbage.id,qty_received:60},
      {product_id:kubba.id,qty_received:40},{product_id:fatta.id,qty_received:10}]});
  });
  const factoryQ=await flow('طلب معمل القادسية حتى الاستلام الفعلي',11,async()=>{
    const o=await apps.createFactoryOrder(db,mgrQ,{branch_id:Q.id,needed_date:today,note:trial,items:[
      {product_id:grape.id,qty:80},{product_id:cabbage.id,qty:50},
      {product_id:mahashi.id,qty:30},{product_id:kubba.id,qty:20}]});
    await apps.transitionFactoryOrder(db,mgrQ,o.id,{status:'preparing',note:trial});
    await apps.transitionFactoryOrder(db,mgrQ,o.id,{status:'dispatched',note:trial});
    return apps.transitionFactoryOrder(db,mgrQ,o.id,{status:'received',date:today,note:trial});
  });
  await flow('جاهزية بيع الفرعين',2,async()=>{
    await mv.markReady(db,mgrF,F.id,today); await mv.markReady(db,mgrQ,Q.id,today);
  });

  const transferFQ=await flow('تحويل ملفوف الفاخرية إلى القادسية وتأكيده',6,async()=>{
    const t=await mv.createTransfer(db,mgrF,{from_branch_id:F.id,to_branch_id:Q.id,
      product_id:cabbage.id,qty:10,date:today,note:trial,idempotency_key:'trial-2026-12-20-fq-cabbage'});
    const dup=await mv.createTransfer(db,mgrF,{from_branch_id:F.id,to_branch_id:Q.id,
      product_id:cabbage.id,qty:10,date:today,note:trial,idempotency_key:'trial-2026-12-20-fq-cabbage'});
    assert.equal(dup.id,t.id); assert.equal(dup.duplicate,true);
    await mv.confirmTransfer(db,mgrQ,t.id,{qty_received:10,date:today}); return t;
  });
  const transferQF=await flow('تحويل ورق عنب القادسية إلى الفاخرية وتأكيده',6,async()=>{
    const t=await mv.createTransfer(db,mgrQ,{from_branch_id:Q.id,to_branch_id:F.id,
      product_id:grape.id,qty:5,date:today,note:trial,idempotency_key:'trial-2026-12-20-qf-grape'});
    await mv.confirmTransfer(db,mgrF,t.id,{qty_received:5,date:today}); return t;
  });

  await probe('احتكاك مقصود: كاشير كبة دون الحد الأدنى',3,()=>apps.createPosSale(db,mgrF,{
    branch_id:F.id,date:today,payment_method:'cash',note:trial,items:[{product_id:kubba.id,qty:3}]}));

  const pos=[];
  pos.push(await flow('كاشير الفاخرية نقدي 3 أصناف',5,()=>apps.createPosSale(db,mgrF,{
    branch_id:F.id,date:today,payment_method:'cash',tendered_sar:100,note:trial,
    customer_name:'عميل تجريبي موسوم',items:[
      {product_id:grape.id,qty:30},{product_id:kubba.id,qty:10},{product_id:fatta.id,qty:2}]})));
  pos.push(await flow('كاشير الفاخرية شبكة صنفان',5,()=>apps.createPosSale(db,mgrF,{
    branch_id:F.id,date:today,payment_method:'card',note:trial,items:[
      {product_id:cabbage.id,qty:20},{product_id:kubba.id,qty:5}]})));
  pos.push(await flow('كاشير القادسية نقدي 3 أصناف',5,()=>apps.createPosSale(db,mgrQ,{
    branch_id:Q.id,date:today,payment_method:'cash',tendered_sar:100,note:trial,
    customer_name:'عميل تجريبي موسوم',items:[
      {product_id:grape.id,qty:25},{product_id:mahashi.id,qty:10},{product_id:kubba.id,qty:10}]})));
  pos.push(await flow('كاشير القادسية شبكة صنف واحد',3,()=>apps.createPosSale(db,mgrQ,{
    branch_id:Q.id,date:today,payment_method:'card',note:trial,
    items:[{product_id:cabbage.id,qty:15}]})));

  const courierF=await flow('إنشاء مندوب تجريبي للفاخرية',5,()=>ops.createCourier(db,owner,{
    name:'مندوب تجريبي موسوم — الفاخرية',email:'trial-courier-f@test.local',
    password:'trial-courier-pass-123',branch_ids:[F.id],courier_zone:'الفاخرية'}));
  const courierQ=await flow('إنشاء مندوب تجريبي للقادسية',5,()=>ops.createCourier(db,owner,{
    name:'مندوب تجريبي موسوم — القادسية',email:'trial-courier-q@test.local',
    password:'trial-courier-pass-123',branch_ids:[Q.id],courier_zone:'القادسية'}));
  const courierFUser=(await login(db,'trial-courier-f@test.local','trial-courier-pass-123')).user;
  const courierQUser=(await login(db,'trial-courier-q@test.local','trial-courier-pass-123')).user;

  async function storeDelivery(name,branch,manager,courier,courierUser,items,zone){
    return flow(name,12,async()=>{
      const o=await ops.createOrder(db,{branch_id:branch.id,customer_name:'عميل تجريبي موسوم',
        customer_phone:'0500000000',customer_address:'عنوان تجريبي موسوم',customer_neighborhood:zone,
        fulfillment:'delivery',delivery_zone:'inside',note:trial,items});
      for(const s of ['confirmed','preparing','ready']) await ops.transitionOrder(db,manager,o.id,{status:s,note:trial});
      await delivery.assignCourier(db,manager,o.id,courier.id,{note:trial});
      await ops.transitionOrder(db,courierUser,o.id,{status:'out_for_delivery',note:trial});
      await ops.transitionOrder(db,courierUser,o.id,{status:'delivered',delivery_code:o.delivery_code,note:trial});
      return {...await ops.getOrder(db,o.id),delivery_fee:o.delivery_fee,subtotal_sar:o.subtotal_sar};
    });
  }
  async function storePickup(name,branch,manager,items){
    return flow(name,10,async()=>{
      const o=await ops.createOrder(db,{branch_id:branch.id,customer_name:'عميل تجريبي موسوم',
        customer_phone:'0500000001',fulfillment:'pickup',note:trial,items});
      for(const s of ['confirmed','preparing','ready','delivered'])
        await ops.transitionOrder(db,manager,o.id,{status:s,note:trial});
      return {...await ops.getOrder(db,o.id),delivery_fee:o.delivery_fee,subtotal_sar:o.subtotal_sar};
    });
  }
  const orders=[];
  orders.push(await storeDelivery('طلب متجر توصيل الفاخرية حتى التسليم برمز',F,mgrF,courierF,courierFUser,
    [{product_id:grape.id,qty:20},{product_id:kubba.id,qty:10}],'الفاخرية'));
  orders.push(await storePickup('طلب متجر استلام الفاخرية حتى التسليم',F,mgrF,
    [{product_id:cabbage.id,qty:10},{product_id:fatta.id,qty:1}]));
  orders.push(await storeDelivery('طلب متجر توصيل القادسية حتى التسليم برمز',Q,mgrQ,courierQ,courierQUser,
    [{product_id:grape.id,qty:20},{product_id:cabbage.id,qty:10},{product_id:mahashi.id,qty:5}],'القادسية'));
  orders.push(await storePickup('طلب متجر استلام القادسية حتى التسليم',Q,mgrQ,
    [{product_id:grape.id,qty:10},{product_id:kubba.id,qty:5}]));

  const closingSpecs={
    [F.id]:{user:mgrF,remaining:{[grape.id]:67,[cabbage.id]:28,[kubba.id]:24,[fatta.id]:12},
      waste:{[grape.id]:{waste_damaged:2,waste_internal:1},[cabbage.id]:{waste_unfit:2},
        [kubba.id]:{waste_burnt:1}}},
    [Q.id]:{user:mgrQ,remaining:{[grape.id]:29,[cabbage.id]:43,[mahashi.id]:24,[kubba.id]:9},
      waste:{[grape.id]:{waste_broken:1},[cabbage.id]:{waste_damaged:1,waste_internal:1},
        [mahashi.id]:{waste_unfit:1},[kubba.id]:{waste_adjustment:1,
          adjustment_reason:'تسوية عدّ تجريبية موسومة'}}}
  };
  const closed={};
  for(const branch of [F,Q]){
    closed[branch.id]=await flow(`إغلاق ${branch.name_ar} الذكي واعتماده`,5,async()=>{
      const spec=closingSpecs[branch.id];
      const lines=(await mv.dayView(db,spec.user,branch.id,today)).lines.map(l=>({
        product_id:l.product_id,closing_remaining:spec.remaining[l.product_id]||0,
        ...(spec.waste[l.product_id]||{})}));
      const draft=await mv.saveClosingDraft(db,spec.user,branch.id,today,lines,trial);
      assert.deepEqual(draft.errors,[],draft.errors.join('؛ '));
      return mv.approveClose(db,spec.user,branch.id,today);
    });
  }

  const dashboard=await flow('لوحة إدارة اليوم التجريبي',2,()=>mv.dashboard(db,owner,{from:today,to:today}));
  const todayNow=await flow('لوحة اليوم الآن',2,()=>ops.todayNow(db,owner));
  const reports={};
  for(const branch of [F,Q]) reports[branch.id]=await flow(`تقرير إغلاق ${branch.name_ar}`,2,
    ()=>ops.dayReport(db,owner,branch.id,today));
  const assistant=[];
  for(const q of ['كم بلغ الهدر اليوم؟','هل اعتمد الفرعان الإغلاق؟','قارن حركة المنتجات بين الفرعين'])
    assistant.push({question:q,answer:(await flow('مساعد: '+q,2,()=>runAgent(db,owner,q))).answer_ar});

  const branchSummary=[F,Q].map(branch=>{
    const v=closed[branch.id];
    const lines=v.lines.filter(l=>l.available||l.sold||l.waste_total).map(l=>({
      product:l.product_name,unit:l.unit,carryover:l.carryover,received:l.received,
      transfer_in:l.transfer_in,available:l.available,pos_qty:l.pos_qty,orders_qty:l.orders_qty,
      recorded_sold:(l.pos_qty||0)+(l.orders_qty||0),computed_sold:l.sold,waste:l.waste_total,
      transfer_out:l.transfer_out,remaining:l.closing_remaining}));
    for(const l of lines) assert.equal(l.computed_sold,l.recorded_sold,`${branch.name_ar} ${l.product}`);
    return {branch:branch.name_ar,branch_id:branch.id,status:v.day.status,totals:v.totals,lines,
      report_text:reports[branch.id].text};
  });
  const posTotal=pos.reduce((s,x)=>s+x.total_sar,0);
  const storeSubtotal=orders.reduce((s,x)=>s+(x.subtotal_sar||0),0);
  const deliveryFees=orders.reduce((s,x)=>s+(x.delivery_fee||0),0);
  const storeTotal=orders.reduce((s,x)=>s+(x.total_sar||0),0);
  const auditCount=(await db.prepare('SELECT COUNT(*) c FROM audit_log').get()).c;
  const result={
    trial:true,label:trial,date:today,started_at:started.toISOString(),finished_at:new Date().toISOString(),
    isolation:'قاعدة SQLite محلية منفصلة تماماً؛ لم تُستخدم قاعدة الإنتاج ولا كلمات مرور أبو مانع ولا عملاء حقيقيون ولا واتساب فعلي',
    baseline_exclusion:'بيانات اليوم في قاعدة الأرشيف فقط، فلا تدخل توقعات أو ربحية الإنتاج الحقيقية',
    operations,flows,
    factory_orders:[factoryF,factoryQ].map(o=>({code:o.code,branch:o.branch,status:o.status,
      items:o.items.map(i=>({product:i.product_name,requested:i.qty_requested,received:i.qty_received,
        difference:i.qty_requested-i.qty_received}))})),
    transfers:[{code:transferFQ.code,from:'الفاخرية',to:'القادسية',product:'ملفوف كلاسيك',qty:10},
      {code:transferQF.code,from:'القادسية',to:'الفاخرية',product:'ورق عنب كلاسيك',qty:5}],
    pos_sales:pos.map(x=>({code:x.code,branch_id:x.branch_id,total_sar:x.total_sar,
      payment_method:x.payment_method,items:x.items.map(i=>({product:i.product_name,qty:i.qty,unit_price:i.unit_price}))})),
    store_orders:orders.map(x=>({code:x.code,branch:x.branch,fulfillment:x.fulfillment,status:x.status,
      subtotal_sar:x.subtotal_sar,delivery_fee:x.delivery_fee,total_sar:x.total_sar,
      items:x.items.map(i=>({product:i.product_name,qty:i.qty,unit_price:i.unit_price}))})),
    branches:branchSummary,
    totals:{pos_count:pos.length,pos_sar:posTotal,store_order_count:orders.length,
      store_subtotal_sar:storeSubtotal,delivery_fees_sar:deliveryFees,store_total_sar:storeTotal,
      recorded_revenue_sar:posTotal+storeTotal,
      computed_sold_units:branchSummary.reduce((s,b)=>s+b.totals.sold,0),
      waste_units:branchSummary.reduce((s,b)=>s+b.totals.waste,0),
      remaining_units:branchSummary.reduce((s,b)=>s+b.totals.remaining,0),audit_records:auditCount},
    dashboard,dashboard_today_now:todayNow,assistant,
    archive:{db:dbPath,json:path.join(outDir,'trial-day.json'),report:path.join(outDir,'تقرير-اليوم-التجريبي.md')}
  };
  fs.writeFileSync(result.archive.json,JSON.stringify(result,null,2));
  const md=[
    '# تقرير حركة بيع يوم تجريبي في أدرى','',
    `> ${trial}. التاريخ: ${today}. نُفذ في قاعدة محلية منفصلة تماماً؛ لم تلمس بيانات الإنتاج أو خط أساس التوقعات أو الربحية الحقيقية.`,'',
    '## النتيجة',
    `- العمليات المنفذة: ${operations} تدفقاً رئيسياً، و${auditCount} سجل تدقيق داخل قاعدة التجربة.`,
    `- مبيعات كاشير تجريبية: ${pos.length} عمليات بقيمة ${posTotal} ر.س.`,
    `- طلبات متجر تجريبية: ${orders.length} طلبات، أصناف ${storeSubtotal} ر.س + رسوم توصيل افتراضية ${deliveryFees} ر.س = ${storeTotal} ر.س.`,
    `- إجمالي إيراد مسجل تجريبي: ${posTotal+storeTotal} ر.س.`,
    `- مباع محسوب: ${result.totals.computed_sold_units} وحدة، يطابق الكاشير + طلبات المتجر المسلّمة صنفاً بصنف.`,
    `- هدر: ${result.totals.waste_units} وحدات. متبقٍ: ${result.totals.remaining_units} وحدة.`,'',
    '## الفرعان',
    ...branchSummary.flatMap(b=>[
      `### ${b.branch} — ${b.status}`,
      `- مرحّل ${b.totals.carryover}، مستلم ${b.totals.received}، وارد ${b.totals.transfer_in}، متاح ${b.totals.available}، مباع ${b.totals.sold}، هدر ${b.totals.waste}، صادر ${b.totals.transfer_out}، متبقٍ ${b.totals.remaining}.`,
      ...b.lines.map(l=>`- ${l.product}: متاح ${l.available} = مباع مسجل ${l.recorded_sold} (كاشير ${l.pos_qty} + متجر ${l.orders_qty}) + هدر ${l.waste} + صادر ${l.transfer_out} + متبقٍ ${l.remaining}.`),'']),
    '## التدفقات والزمن والنقرات التقديرية',
    '| التدفق | نقرات تقديرية | زمن آلي ms | الحالة |','|---|---:|---:|---|',
    ...flows.map(f=>`| ${f.name} | ${f.clicks_estimate} | ${f.ms} | ${f.status}${f.error?' — '+f.error:''} |`),'',
    'النقرات تقدير واجهة من مسارات الاستخدام الحالية، لا قياس بشري. الزمن زمن تنفيذ آلي محلي، لا زمن موظف أو مندوب.','',
    '## ما نجح',
    '- طلبا معمل باستلام فعلي، أحدهما بفرق 5 حبات ورق عنب ظهر ولم يُخفَ.',
    '- تحويلان متقابلان مؤكدان، وتكرار التحويل نفسه لم يُحتسب مرتين.',
    '- 4 مبيعات كاشير و4 طلبات متجر، منها توصيلان أُسندا لمندوبين تجريبيين وسُلّما برمز، واستلامان من الفرع.',
    '- هدر تالف ومكسور ومحروق وغير صالح وداخلي وتسوية بسبب.',
    '- إغلاق الفرعين واعتمادهما، والمباع المحسوب طابق المسجل تماماً.',
    '- لوحة الإدارة وتقارير الإغلاق والمساعد أجابت من بيانات قاعدة التجربة.','',
    '## احتكاك ظهر',
    '- كبة 3 حبات رُفضت لحد أدنى 5، وهو رفض صحيح لكنه يوضح ضرورة تنبيه الحد قبل إتمام البيع في الواجهة.',
    '- رسوم التوصيل المستخدمة افتراضية غير معتمدة، فإيراد التوصيل تجريبي لا قرار تسعير.',
    '- لم تُختبر تجربة جوال بشرية أو GPS أو واتساب فعلي في هذا اليوم الآلي.','',
    '## الأرشفة والعزل',
    '- قاعدة التجربة وJSON وهذا التقرير محفوظة في مجلد الأرشيف نفسه.',
    '- لا شيء من هذه الحركة في قاعدة الإنتاج، فلا تظهر كمبيعات حقيقية ولا تدخل التوقعات أو الربحية.','',
    '## أول يوم حقيقي',
    'اعتماد رسوم التوصيل وأوقات العمل، إنشاء حسابي أبو عادل وعرفات وتحديد فرعيهما، تفعيل Groq واختبار اتصاله، إدخال تكاليف المنتجات، ثم تشغيل فرع واحد يوماً حقيقياً ومراجعة إغلاقه قبل تعميم الفرعين.'
  ].join('\n');
  fs.writeFileSync(result.archive.report,md);
  await db.close();
  console.log(JSON.stringify({date:today,operations,totals:result.totals,
    branches:branchSummary.map(b=>({branch:b.branch,status:b.status,totals:b.totals})),
    flows,archive:result.archive},null,2));
})().catch(e=>{console.error(e);process.exit(1);});
