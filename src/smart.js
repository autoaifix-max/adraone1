'use strict';
/** ADRA smart decision layer (2026-12-19): deterministic analytics over the
 * actual quantity/order data. Forecasts are labelled forecasts, causes are
 * labelled possibilities, and NOTHING here executes a change on its own:
 * actions become proposals that an authorized owner approves (recorded),
 * only then are they executed. No POS/Sahl, no invented costs or prices. */
const { now } = require('./db');
const { allowedBranchIds, assertBranchAccess, assertCan, can } = require('./auth');
const { audit } = require('./audit');
const mv = require('./movement');
const ops = require('./ops');
const growth = require('./growth');
const productSource = require('./product-source');

const err = (m, code='VALIDATION') => { const e=new Error(m); e.code=code; return e; };
const r2 = n => Math.round((Number(n)||0)*100)/100;
const median = a => { if(!a.length) return null; const s=[...a].sort((x,y)=>x-y);
  return s.length%2 ? s[(s.length-1)/2] : (s[s.length/2-1]+s[s.length/2])/2; };
const avg = a => a.length ? a.reduce((x,y)=>x+y,0)/a.length : null;
const addDays = ops.addDays;
const parseJson = (s,d=null) => { try { return JSON.parse(s); } catch(e){ return d; } };

/* ---------- proposals: the only path from suggestion to execution ---------- */
async function createProposal(db,user,{kind,title,payload={},branch_id=null}={}){
  assertCan(user,'smart.write');
  if(!kind||!title) throw err('نوع المقترح وعنوانه مطلوبان');
  if(kind==='factory_order' && payload.product_id){
    const p=await db.prepare('SELECT * FROM products WHERE id=? AND org_id=?').get(Number(payload.product_id),user.org_id);
    if(!p) throw err('منتج غير معروف في مقترح طلب المعمل');
    productSource.assertLabProduct(p,'مقترح طلب المعمل');
  }
  const id=Number((await db.prepare(`INSERT INTO smart_proposals(org_id,branch_id,kind,title,payload_json,created_by,created_at)
    VALUES(?,?,?,?,?,?,?)`).run(user.org_id,branch_id,kind,title,JSON.stringify(payload),user.id,now())).lastInsertRowid);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'smart.proposal.create',entity:`proposal:${id}`,details:{kind,title}});
  return getProposal(db,user,id);
}
async function getProposal(db,user,id){
  const p=await db.prepare('SELECT * FROM smart_proposals WHERE id=? AND org_id=?').get(id,user.org_id);
  if(!p) return null;
  return {...p,payload:parseJson(p.payload_json,{}),result:parseJson(p.result_json,null)};
}
async function listProposals(db,user,{status=null}={}){
  assertCan(user,'smart.read');
  const ids=await allowedBranchIds(db,user);
  const rows=await db.prepare(`SELECT * FROM smart_proposals WHERE org_id=?
    AND (branch_id IS NULL OR branch_id IN (${ids.map(()=>'?').join(',')}))
    ${status?'AND status=?':''} ORDER BY id DESC LIMIT 100`).all(user.org_id,...ids,...(status?[status]:[]));
  return rows.map(p=>({...p,payload:parseJson(p.payload_json,{}),result:parseJson(p.result_json,null)}));
}
/** Owner-only decision. Approval executes the recorded action; rejection
 * executes nothing. Every decision is audited with decider + time. */
async function decideProposal(db,user,id,approve){
  if(user.role!=='owner') throw err('اعتماد المقترحات الذكية للإدارة العليا فقط','FORBIDDEN');
  const p=await getProposal(db,user,id);
  if(!p) throw err('مقترح غير موجود','NOT_FOUND');
  if(p.status!=='pending') throw err('المقترح محسوم سابقاً؛ لا يُنفذ مرتين');
  let result=null, status=approve?'approved':'rejected';
  if(approve){
    const x=p.payload||{};
    if(p.kind==='offer'){
      const coupon=await growth.createCoupon(db,user,{code:x.coupon_code,kind:x.coupon_kind||'percent',
        value:x.value??10,min_subtotal:x.min_subtotal??0,max_uses:x.max_uses??null,
        expires_at:x.expires_at||null,name:x.name||p.title});
      result={executed:'coupon_created',coupon_code:coupon.code,note:'أُنشئ الكوبون بعد اعتماد الإدارة؛ لم يُنشر قبلها'};
      status='executed';
    } else if(p.kind==='churn_message'){
      result={executed:'message_ready_not_sent',whatsapp_link:ops.waLink(x.customer_phone,x.message),
        note:'جهزنا رابط واتساب فقط؛ الإرسال بيد الإدارة، لا إرسال تلقائي'};
    } else if(p.kind==='transfer'){
      const t=await mv.createTransfer(db,user,{from_branch_id:x.from_branch_id,to_branch_id:x.to_branch_id,
        product_id:x.product_id,qty:x.qty,note:'من مقترح ذكي معتمد #'+id});
      result={executed:'transfer_created',transfer_code:t.code,note:'التحويل بانتظار تأكيد الفرع المستلم كالمعتاد'};
      status='executed';
    } else if(p.kind==='prep_order'){
      result={executed:'prep_approved',prep:await approvePrepOrder(db,user,x.target_date)};
      status='executed';
    } else if(p.kind==='order_assignment'){
      const o=await db.prepare('SELECT * FROM orders WHERE id=? AND org_id=?').get(x.order_id,user.org_id);
      if(!o) throw err('طلب غير موجود','NOT_FOUND');
      if(!['new','confirmed'].includes(o.status)) throw err('لا يُنقل طلب بدأ تجهيزه؛ القرار للمشرف يدوياً');
      await assertBranchAccess(db,user,x.to_branch_id);
      await db.prepare('UPDATE orders SET branch_id=?,updated_at=? WHERE id=?').run(x.to_branch_id,now(),o.id);
      await db.prepare('INSERT INTO order_events(order_id,actor_id,actor_label,from_status,to_status,note,created_at) VALUES(?,?,?,?,?,?,?)')
        .run(o.id,user.id,user.name,o.status,o.status,`نُقل تنفيذ الطلب إلى فرع ${x.to_branch_id} بمقترح معتمد`,now());
      result={executed:'order_reassigned',order_code:o.code,to_branch_id:x.to_branch_id};
      status='executed';
    } else if(p.kind==='factory_order'){
      const apps=require('./apps'); // lazy: apps does not import smart
      const fo=await apps.createFactoryOrder(db,user,{branch_id:x.branch_id,
        note:'من مقترح ذكاء معتمد #'+id,
        items:[{product_id:x.product_id,qty:x.qty}]});
      result={executed:'factory_order_created',factory_order_code:fo.code,
        note:'أُنشئ طلب المعمل بعد اعتماد الإدارة؛ الاستلام يؤكد بالكمية الفعلية كالمعتاد'};
      status='executed';
    } else if(p.kind==='day_report'){
      result={executed:'report_ready',note:'تقرير اليوم يجهز من قسم التقارير/تقرير الإغلاق؛ لم يُرسل شيء تلقائياً'};
    } else {
      result={executed:'approved_only',note:'اعتماد مسجل؛ التنفيذ اليدوي بيد الإدارة'};
    }
  }
  await db.prepare('UPDATE smart_proposals SET status=?,result_json=?,decided_by=?,decided_at=? WHERE id=?')
    .run(status,result?JSON.stringify(result):null,user.id,now(),id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:approve?'smart.proposal.approve':'smart.proposal.reject',
    entity:`proposal:${id}`,details:{kind:p.kind,status,result}});
  return getProposal(db,user,id);
}

/* ---------- 3) anomaly detection ---------- */
const METRICS=[['sold','المباع'],['waste_total','الهدر'],['remaining','المتبقي']];
async function anomalies(db,user,{days=14,raise=true}={}){
  assertCan(user,'smart.read');
  const settings=await ops.getSettings(db,user.org_id);
  const threshold=Number(settings.anomaly_threshold_pct||50);
  const to=mv.today(), from=addDays(to,-(days-1));
  const rows=(await mv.historyRows(db,user,{from,to})).filter(r=>r.status==='closed');
  const groups={};
  for(const r of rows){ const k=`${r.branch_id}|${r.product_id}`;
    (groups[k]??={branch:r.branch,branch_id:r.branch_id,product:r.product,product_id:r.product_id,unit:r.unit,days:[]}).days.push(r); }
  const latestByProduct={};
  for(const g of Object.values(groups)){ const last=g.days[g.days.length-1];
    (latestByProduct[g.product_id]??=[]).push({branch:g.branch,sold:last.sold,waste:last.waste_total,remaining:last.remaining}); }
  const out=[];
  for(const g of Object.values(groups)){
    if(g.days.length<3) continue;
    const last=g.days[g.days.length-1], prev=g.days.slice(0,-1);
    for(const [field,label] of METRICS){
      const base=median(prev.map(d=>d[field]??0)); const value=last[field]??0;
      const diffPct=base>0?((value-base)/base)*100:(value>0?100:0);
      if(Math.abs(diffPct)<threshold||Math.abs(value-base)<3) continue;
      const direction=diffPct>0?'أعلى':'أقل';
      const cause=field==='waste_total'?'احتمال: تلف أو خطأ إدخال هدر أو جودة دفعة'
        :field==='sold'?(diffPct>0?'احتمال: طلب مرتفع أو مناسبة أو عرض':'احتمال: طلب منخفض أو نفاد مبكر أو خطأ متبقٍ')
        :'احتمال: استلام زائد/ناقص أو مباع غير معتاد';
      const a={branch:g.branch,branch_id:g.branch_id,product:g.product,product_id:g.product_id,unit:g.unit,
        metric:field,metric_ar:label,date:last.date,value,baseline_median:r2(base),diff_pct:r2(diffPct),
        direction,possible_cause:cause+' (احتمال، ليس حكماً)',
        other_branches:(latestByProduct[g.product_id]||[]).filter(b=>b.branch!==g.branch),
        kind:'فعلي من إغلاقات معتمدة مقارنة بوسيط نمط الفرع'};
      out.push(a);
      if(raise) await ops.raiseAlert?.(db,{orgId:user.org_id,branchId:g.branch_id,kind:'anomaly',level:1,
        title:`شذوذ ${label} — ${g.branch}: ${g.product} ${value} مقابل وسيط ${r2(base)} (${diffPct>0?'+':''}${r2(diffPct)}%)`,
        details:a,dedupe:`anomaly:${g.branch_id}:${last.date}:${g.product_id}:${field}`}).catch(()=>{});
    }
  }
  return {from,to,threshold_pct:threshold,closed_days:rows.length?new Set(rows.map(r=>r.date)).size:0,
    anomalies:out.sort((a,b)=>Math.abs(b.diff_pct)-Math.abs(a.diff_pct)),
    note:rows.length?'':'لا إغلاقات معتمدة كافية بعد (يلزم 3 أيام مغلقة على الأقل لكل فرع ومنتج)',
    source:'إغلاقات أدرى المعتمدة الفعلية'};
}

/* ---------- 2) smart prep order for central kitchen ---------- */
async function generatePrepOrder(db,user,{target_date=null}={}){
  assertCan(user,'smart.write');
  const target=target_date||addDays(mv.today(),1);
  const existing=await db.prepare('SELECT * FROM prep_orders WHERE org_id=? AND target_date=?').get(user.org_id,target);
  if(existing&&existing.status==='approved') throw err('أمر تجهيز هذا التاريخ معتمد؛ لا يُعاد توليده فوق الاعتماد');
  let prepId=existing?.id;
  if(!prepId) prepId=Number((await db.prepare(`INSERT INTO prep_orders(org_id,target_date,status,created_by,created_at)
    VALUES(?,?,'draft',?,?)`).run(user.org_id,target,user.id,now())).lastInsertRowid);
  const lines=[];
  for(const branchId of await allowedBranchIds(db,user)){
    const fc=await ops.forecastV2(db,user,branchId);
    const hist=(await mv.historyRows(db,user,{from:addDays(mv.today(),-14),to:mv.today(),branchId}))
      .filter(r=>r.status==='closed');
    for(const row of fc.rows.filter(r=>productSource.isLabCategory(r.category))){
      const ph=hist.filter(r=>r.product_id===row.product_id);
      const wasteRate=avg(ph.map(r=>r.available>0?r.waste_total/r.available:0))||0;
      const suggested=row.forecast_sold===null?null
        :Math.max(0,Math.ceil(row.forecast_sold*(1+wasteRate)-row.actual_remaining));
      const basis={forecast_sold:row.forecast_sold,same_weekday_avg:row.same_weekday_avg,avg_7d:row.avg_7d,
        actual_remaining:row.actual_remaining,waste_rate_pct:r2(wasteRate*100),closed_days:ph.length,
        kind:'توقع: مباع متوقع + نسبة هدر فعلية − متبقٍ فعلي'};
      await db.prepare(`INSERT INTO prep_order_lines(prep_order_id,branch_id,product_id,suggested_qty,approved_qty,basis_json)
        VALUES(?,?,?,?,?,?) ON CONFLICT(prep_order_id,branch_id,product_id)
        DO UPDATE SET suggested_qty=excluded.suggested_qty,basis_json=excluded.basis_json`)
        .run(prepId,branchId,row.product_id,suggested,suggested,JSON.stringify(basis));
      lines.push({branch:fc.branch,branch_id:branchId,product_id:row.product_id,product:row.product,unit:row.unit,
        suggested_qty:suggested,approved_qty:suggested,basis});
    }
  }
  await audit(db,{orgId:user.org_id,userId:user.id,action:'smart.prep.generate',entity:`prep:${prepId}`,details:{target_date:target,lines:lines.length}});
  return {id:prepId,target_date:target,status:'draft',lines,
    note:'مسودة أمر تجهيز معمل لورق العنب والملفوف والمحاشي فقط؛ البوكسات والفتة والكبة تشغيل فرع. لا تُعتمد إلا باعتماد الإدارة العليا',
    source:'توقع مبني على مبيعات وهدر ومتبقي فعليين ويوم الأسبوع'};
}
async function getPrepOrder(db,user,targetDate){
  assertCan(user,'smart.read');
  const prep=await db.prepare('SELECT * FROM prep_orders WHERE org_id=? AND target_date=?').get(user.org_id,targetDate);
  if(!prep) return null;
  const ids=await allowedBranchIds(db,user);
  const lines=await db.prepare(`SELECT l.*,b.name_ar branch,p.name product,p.unit,p.category FROM prep_order_lines l
    JOIN branches b ON b.id=l.branch_id JOIN products p ON p.id=l.product_id
    WHERE l.prep_order_id=? AND l.branch_id IN (${ids.map(()=>'?').join(',')}) AND p.category IN ('ورق عنب','ملفوف','محاشي') ORDER BY b.id,p.sort_order,p.id`)
    .all(prep.id,...ids);
  return {...prep,lines:lines.map(l=>({...l,basis:parseJson(l.basis_json,{})}))};
}
async function approvePrepOrder(db,user,targetDate){
  if(user.role!=='owner') throw err('اعتماد أمر التجهيز للإدارة العليا فقط','FORBIDDEN');
  const prep=await getPrepOrder(db,user,targetDate||addDays(mv.today(),1));
  if(!prep) throw err('لا أمر تجهيز لهذا التاريخ؛ ولّده أولاً','NOT_FOUND');
  if(prep.status==='approved') return prep;
  await db.prepare("UPDATE prep_orders SET status='approved',approved_by=?,approved_at=? WHERE id=?").run(user.id,now(),prep.id);
  for(const l of prep.lines) if(l.approved_qty!==null)
    await ops.saveForecastDecision(db,user,{branch_id:l.branch_id,product_id:l.product_id,
      target_date:prep.target_date,suggested_qty:l.suggested_qty,approved_qty:l.approved_qty}).catch(()=>{});
  await audit(db,{orgId:user.org_id,userId:user.id,action:'smart.prep.approve',entity:`prep:${prep.id}`,details:{target_date:prep.target_date}});
  return getPrepOrder(db,user,prep.target_date);
}
async function prepOrderCsv(db,user,targetDate){
  const prep=await getPrepOrder(db,user,targetDate);
  if(!prep) throw err('لا أمر تجهيز لهذا التاريخ','NOT_FOUND');
  const head='الفرع,المنتج,الوحدة,الكمية المقترحة,الكمية المعتمدة,مباع متوقع,متبقٍ فعلي,نسبة هدر %\n';
  return head+prep.lines.map(l=>[l.branch,l.product,l.unit,l.suggested_qty??'',l.approved_qty??'',
    l.basis.forecast_sold??'',l.basis.actual_remaining??'',l.basis.waste_rate_pct??''].join(',')).join('\n');
}

/* ---------- 4) slow-product offer suggestion + impact ---------- */
async function offerSuggestions(db,user,{createProposals=false}={}){
  assertCan(user,'smart.read');
  const to=mv.today(), from=addDays(to,-6), prevFrom=addDays(to,-13), prevTo=addDays(to,-7);
  const rows=(await mv.historyRows(db,user,{from,to})).filter(r=>r.status==='closed');
  const prev=(await mv.historyRows(db,user,{from:prevFrom,to:prevTo})).filter(r=>r.status==='closed');
  const by={};
  for(const r of rows){ const p=by[r.product_id]??={product_id:r.product_id,product:r.product,unit:r.unit,sold:0,available:0,remaining:0,waste:0};
    p.sold+=r.sold??0;p.available+=r.available;p.remaining+=r.remaining??0;p.waste+=r.waste_total; }
  const prevSold={}; for(const r of prev) prevSold[r.product_id]=(prevSold[r.product_id]||0)+(r.sold??0);
  const suggestions=Object.values(by).filter(p=>p.available>0).map(p=>{
    const sellThrough=p.sold/p.available, change=prevSold[p.product_id]>0?((p.sold-prevSold[p.product_id])/prevSold[p.product_id])*100:null;
    const slow=sellThrough<0.6||(change!==null&&change<-25);
    return {...p,sell_through_pct:r2(sellThrough*100),sold_change_pct:change===null?null:r2(change),slow,
      suggested_discount_pct:sellThrough<0.4?15:10,
      reason:slow?`نسبة تصريف ${r2(sellThrough*100)}% من المتاح آخر 7 أيام مغلقة${change!==null?` وتغيّر مباع ${r2(change)}% عن الأسبوع السابق`:''}`:null};
  }).filter(p=>p.slow).sort((a,b)=>a.sell_through_pct-b.sell_through_pct);
  const proposals=[];
  if(createProposals){
    assertCan(user,'smart.write');
    for(const s of suggestions.slice(0,3)){
      const code=('SLOW'+s.product_id+'-'+to.replaceAll('-','').slice(4)).toUpperCase();
      proposals.push(await createProposal(db,user,{kind:'offer',
        title:`عرض مقترح: خصم ${s.suggested_discount_pct}% على ${s.product} (كوبون ${code})`,
        payload:{product_id:s.product_id,product:s.product,coupon_code:code,coupon_kind:'percent',
          value:s.suggested_discount_pct,min_subtotal:30,max_uses:100,
          expires_at:addDays(to,7)+'T23:59:59.000Z',reason:s.reason,baseline_sold_7d:s.sold}}));
    }
  }
  return {from,to,suggestions,proposals,
    note:rows.length?'اقتراحات فقط؛ لا يُنشر أي عرض إلا باعتماد الإدارة العليا للمقترح':'لا إغلاقات معتمدة كافية بعد',
    source:'حركة كميات فعلية آخر 7 أيام مغلقة'};
}
async function offerImpact(db,user,couponCode){
  assertCan(user,'smart.read');
  const coupons=await growth.listCoupons(db,user).catch(()=>[]);
  const c=coupons.find(x=>x.code===String(couponCode||'').toUpperCase());
  if(!c) throw err('كوبون غير موجود','NOT_FOUND');
  const orders=await db.prepare(`SELECT o.id,o.code,o.created_at,o.status,o.subtotal_sar,o.discount_sar,o.total_sar
    FROM orders o WHERE o.org_id=? AND o.coupon_code=? AND o.status!='cancelled' ORDER BY o.id`).all(user.org_id,c.code);
  return {coupon:c.code,uses:c.used_count,orders:orders.length,
    revenue:r2(orders.reduce((s,o)=>s+(o.total_sar||0),0)),
    discounts:r2(orders.reduce((s,o)=>s+(o.discount_sar||0),0)),
    delivered:orders.filter(o=>o.status==='delivered').length,
    verdict:orders.length?'قِس التكرار بمقارنة إيراد طلبات الكوبون بخصوماته وحركة المنتج في لوحة الإدارة':'لا استخدام بعد؛ لا أثر قابل للقياس',
    source:'طلبات فعلية استخدمت الكوبون'};
}

/* ---------- 5) churn risk ---------- */
async function churnRisk(db,user,{createProposals=false}={}){
  assertCan(user,'smart.read');
  const settings=await ops.getSettings(db,user.org_id);
  const threshold=Number(settings.churn_days||30);
  const customers=await db.prepare('SELECT * FROM customers WHERE org_id=?').all(user.org_id);
  const out=[];
  for(const c of customers){
    const orders=await db.prepare(`SELECT id,code,created_at,delivered_at,total_sar,status FROM orders
      WHERE org_id=? AND customer_id=? AND status='delivered' ORDER BY created_at`).all(user.org_id,c.id);
    if(!orders.length) continue;
    const last=orders[orders.length-1];
    const lastAt=new Date(last.delivered_at||last.created_at);
    const daysSince=Math.floor((Date.now()-lastAt.getTime())/864e5);
    const gaps=[]; for(let i=1;i<orders.length;i++)
      gaps.push((new Date(orders[i].created_at)-new Date(orders[i-1].created_at))/864e5);
    const typical=avg(gaps);
    const atRisk=daysSince>=threshold||(typical&&daysSince>typical*2&&daysSince>=7);
    if(!atRisk) continue;
    const message=`أهلاً ${c.name||'بك'}، اشتقنا لك في درة العنب. طلبك الأخير كان قبل ${daysSince} يوماً. يسعدنا خدمتك اليوم من فرعي الفاخرية والقادسية، والطلب من المتجر: https://adraone.vercel.app/store`;
    out.push({customer_id:c.id,name:c.name,phone:c.phone,orders:orders.length,
      last_order:last.code,days_since:daysSince,typical_gap_days:typical?r2(typical):null,
      total_spent:r2(orders.reduce((s,o)=>s+(o.total_sar||0),0)),points_balance:c.points_balance,
      suggested_message:message,whatsapp_link:ops.waLink(c.phone,message),
      kind:'فعلي من سجل طلبات مسلّمة'});
  }
  out.sort((a,b)=>b.days_since-a.days_since);
  const proposals=[];
  if(createProposals){
    assertCan(user,'smart.write');
    for(const c of out.slice(0,5)) proposals.push(await createProposal(db,user,{kind:'churn_message',
      title:`رسالة استرجاع مقترحة: ${c.name||c.phone} (آخر طلب قبل ${c.days_since} يوماً)`,
      payload:{customer_id:c.customer_id,customer_phone:c.phone,message:c.suggested_message}}));
  }
  return {threshold_days:threshold,at_risk:out,proposals,
    note:'لا إرسال تلقائي؛ الرسالة مقترح لاعتماد الإدارة ثم الإرسال بيدها عبر رابط واتساب',
    source:'طلبات عملاء مسلّمة فعلية'};
}

/* ---------- 6) order assignment suggestion ---------- */
async function assignmentSuggestion(db,user,{items=[],scheduled_slot=null,order_id=null}={}){
  assertCan(user,'smart.read');
  let orderItems=items, slot=scheduled_slot, currentBranch=null;
  if(order_id){
    const o=await db.prepare('SELECT * FROM orders WHERE id=? AND org_id=?').get(order_id,user.org_id);
    if(!o) throw err('طلب غير موجود','NOT_FOUND');
    currentBranch=o.branch_id; slot=slot||o.scheduled_slot;
    orderItems=await db.prepare('SELECT product_id,qty FROM order_items WHERE order_id=?').all(order_id);
  }
  const settings=await ops.getSettings(db,user.org_id);
  const capacity=Number(settings.slot_capacity_per_branch||10);
  const scored=[];
  for(const branchId of await allowedBranchIds(db,user)){
    const branch=await db.prepare('SELECT name_ar FROM branches WHERE id=?').get(branchId);
    const view=await mv.dayView(db,user,branchId,mv.today());
    let coverage=1, shortages=[];
    if(orderItems.length){
      let covered=0,total=0;
      for(const it of orderItems){
        const line=view.lines.find(l=>l.product_id===Number(it.product_id));
        const pending=(await db.prepare(`SELECT COALESCE(SUM(oi.qty),0) s FROM order_items oi JOIN orders o ON o.id=oi.order_id
          WHERE o.branch_id=? AND oi.product_id=? AND o.status IN ('new','confirmed','preparing','ready')`)
          .get(branchId,Number(it.product_id))).s;
        const free=Math.max(0,(line?line.available:0)-pending);
        covered+=Math.min(free,Number(it.qty)); total+=Number(it.qty);
        if(free<Number(it.qty)) shortages.push({product:line?line.product_name:String(it.product_id),needed:Number(it.qty),free:r2(free)});
      }
      coverage=total?covered/total:1;
    }
    const open=(await db.prepare(`SELECT COUNT(*) c FROM orders WHERE branch_id=? AND status IN ('new','confirmed','preparing','ready','out_for_delivery')`).get(branchId)).c;
    const slotBooked=slot?Number((await db.prepare(`SELECT COUNT(*) c FROM orders WHERE branch_id=? AND scheduled_slot=? AND status!='cancelled'`).get(branchId,slot)).c):0;
    const score=r2(coverage*60+Math.max(0,25-open*2)+Math.max(0,15-(slotBooked/capacity)*15));
    scored.push({branch_id:branchId,branch:branch.name_ar,score,coverage_pct:r2(coverage*100),shortages,
      open_orders:Number(open),slot_booked:slotBooked,slot_capacity:capacity,
      reasons:[`تغطية أصناف الطلب من متاح اليوم ${r2(coverage*100)}%`,`طلبات مفتوحة ${open}`,
        slot?`فتحة الاستلام ${slotBooked}/${capacity}`:'بلا فتحة مجدولة']});
  }
  scored.sort((a,b)=>b.score-a.score);
  return {suggested_branch_id:scored[0]?.branch_id??null,current_branch_id:currentBranch,ranked:scored,
    note:'اقتراح فقط حسب المتبقي والطاقة ووقت الاستلام؛ القرار النهائي للمشرف، والنقل بمقترح معتمد',
    source:'متاح اليوم وطلبات قائمة فعلية (المسافة غير محسوبة: لا عناوين فروع/خرائط حية)'};
}

/* ---------- 7) courier route ---------- */
async function courierRoute(db,user,{courier_id=null}={}){
  if(user.role==='courier') courier_id=user.id;
  else assertCan(user,'smart.read');
  const rows=await db.prepare(`SELECT o.*,b.name_ar branch,u.name courier_name FROM orders o
    JOIN branches b ON b.id=o.branch_id LEFT JOIN users u ON u.id=o.courier_id
    WHERE o.org_id=? AND o.courier_id IS NOT NULL AND o.status IN ('ready','out_for_delivery')
    ${courier_id?'AND o.courier_id=?':''} ORDER BY o.courier_id,COALESCE(o.scheduled_slot,o.created_at),o.id`)
    .all(user.org_id,...(courier_id?[Number(courier_id)]:[]));
  const zoneOf=o=>o.delivery_zone||(String(o.customer_address||'').match(/حي\s+([^\s،,]+)/)?.[1]?'حي '+String(o.customer_address).match(/حي\s+([^\s،,]+)/)[1]:'عنوان غير مصنف');
  const byCourier={};
  for(const o of rows){
    const items=await db.prepare('SELECT product_name,unit,qty FROM order_items WHERE order_id=?').all(o.id);
    const g=byCourier[o.courier_id]??={courier_id:o.courier_id,courier:o.courier_name,stops:[]};
    g.stops.push({order_id:o.id,code:o.code,status:o.status,branch:o.branch,customer:o.customer_name,
      phone:o.customer_phone,address:o.customer_address,zone:zoneOf(o),slot:o.scheduled_slot,
      items,total_sar:o.total_sar,
      customer_whatsapp:ops.waLink(o.customer_phone,'طلب درة العنب '+o.code+' في الطريق إليك'),
      maps_link:o.customer_address?`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(o.customer_address+' عنيزة')}`:null});
  }
  for(const g of Object.values(byCourier)){
    // Group nearby (same zone) together, earlier slots first within a zone.
    g.stops.sort((a,b)=>String(a.slot||'9999').localeCompare(String(b.slot||'9999'))||a.zone.localeCompare(b.zone,'ar'));
    g.stops.forEach((s,i)=>s.sequence=i+1);
    g.zones=[...new Set(g.stops.map(s=>s.zone))];
    const delivered=await db.prepare(`SELECT o.id FROM orders o WHERE o.courier_id=? AND o.status='delivered' ORDER BY o.id DESC LIMIT 50`).all(g.courier_id);
    const durations=[];
    for(const d of delivered){
      const ev=await db.prepare('SELECT to_status,created_at FROM order_events WHERE order_id=? ORDER BY id').all(d.id);
      const out=ev.find(e=>e.to_status==='out_for_delivery'), done=ev.find(e=>e.to_status==='delivered');
      if(out&&done) durations.push((new Date(done.created_at)-new Date(out.created_at))/60000);
    }
    g.measured_deliveries=durations.length;
    g.avg_delivery_minutes=durations.length?r2(avg(durations)):null;
  }
  return {routes:Object.values(byCourier),
    note:'ترتيب بالفتحة ثم تجميع الحي/المنطقة من العنوان المكتوب؛ لا خرائط أو حركة مرور حية، ورابط الملاحة لكل عنوان',
    source:'طلبات مسندة فعلية وسجل أحداث التسليم'};
}

/* ---------- 8) occasion / box forecast ---------- */
async function occasionForecast(db,user,{days=7}={}){
  assertCan(user,'smart.read');
  const ids=await allowedBranchIds(db,user);
  const since=addDays(mv.today(),-56);
  const rows=await db.prepare(`SELECT o.created_at,o.branch_id,oi.product_id,oi.product_name,oi.qty
    FROM orders o JOIN order_items oi ON oi.order_id=o.id JOIN products p ON p.id=oi.product_id
    WHERE o.org_id=? AND o.branch_id IN (${ids.map(()=>'?').join(',')}) AND o.status!='cancelled'
    AND substr(o.created_at,1,10)>=? AND (p.name LIKE '%بوكس%' OR p.category LIKE '%بوكس%')`)
    .all(user.org_id,...ids,since);
  const byDow={}, byProduct={}; let weekendQty=0,weekdayQty=0,weekendDays=new Set(),weekdayDays=new Set();
  for(const r of rows){
    const date=String(r.created_at).slice(0,10), dow=new Date(date+'T12:00:00Z').getUTCDay();
    (byDow[dow]??={qty:0,orders:new Set()}).qty+=r.qty; byDow[dow].orders.add(date+'|'+r.created_at);
    const p=byProduct[r.product_id]??={product:r.product_name,qty:0}; p.qty+=r.qty;
    if(dow===5||dow===6){weekendQty+=r.qty;weekendDays.add(date);}else{weekdayQty+=r.qty;weekdayDays.add(date);}
  }
  const dowNames=['الأحد','الاثنين','الثلاثاء','الأربعاء','الخميس','الجمعة','السبت'];
  const upcoming=[];
  for(let i=1;i<=days;i++){
    const date=addDays(mv.today(),i), dow=new Date(date+'T12:00:00Z').getUTCDay();
    const hist=byDow[dow];
    const sampleDays=new Set(rows.filter(r=>new Date(String(r.created_at).slice(0,10)+'T12:00:00Z').getUTCDay()===dow)
      .map(r=>String(r.created_at).slice(0,10))).size;
    upcoming.push({date,day:dowNames[dow],weekend:dow===5||dow===6,
      forecast_box_qty:hist&&sampleDays?r2(hist.qty/Math.max(1,sampleDays)):null,
      sample_days:sampleDays,kind:'توقع من طلبات بوكسات سابقة لنفس يوم الأسبوع، ليس طلباً مؤكداً'});
  }
  return {based_on_days:56,box_order_lines:rows.length,
    top_boxes:Object.values(byProduct).sort((a,b)=>b.qty-a.qty),
    weekend_avg_qty:weekendDays.size?r2(weekendQty/weekendDays.size):null,
    weekday_avg_qty:weekdayDays.size?r2(weekdayQty/weekdayDays.size):null,
    upcoming,
    note:rows.length?'جهّز البوكسات الأعلى طلباً قبل أيام الذروة المتوقعة واعتمد الكمية يدوياً':'لا طلبات بوكسات سابقة كافية للتنبؤ بعد',
    source:'طلبات بوكسات فعلية آخر 56 يوماً'};
}

/* ---------- 9) photo quality checklist + human review (no fake vision) ---------- */
const PHOTO_CHECKS=['clear','quantity_visible','packaging_ok','label_visible'];
async function createPhotoReview(db,user,{kind='closing',attachment_id=null,delivery_proof_id=null,order_id=null,branch_id=null,checklist={}}={}){
  assertCan(user,'smart.write');
  if(kind==='closing'&&attachment_id){
    const att=await mv.getAttachment(db,user,Number(attachment_id));
    if(!att) throw err('صورة الإغلاق غير موجودة أو خارج صلاحيتك','NOT_FOUND');
  }
  if(kind==='delivery'&&delivery_proof_id){
    const proof=await db.prepare(`SELECT dp.id,o.branch_id FROM delivery_proofs dp JOIN orders o ON o.id=dp.order_id
      WHERE dp.id=? AND o.org_id=?`).get(Number(delivery_proof_id),user.org_id);
    if(!proof) throw err('صورة التسليم غير موجودة','NOT_FOUND');
    branch_id=branch_id||proof.branch_id; await assertBranchAccess(db,user,branch_id);
  }
  const clean=Object.fromEntries(PHOTO_CHECKS.map(k=>[k,checklist[k]===true]));
  const flags=PHOTO_CHECKS.filter(k=>!clean[k]).map(k=>({check:k,
    label:{clear:'الصورة غير واضحة',quantity_visible:'الكمية غير ظاهرة',packaging_ok:'التغليف غير سليم/غير ظاهر',label_visible:'الملصق/الرمز غير ظاهر'}[k]}));
  const status=flags.length?'needs_review':'pending';
  const id=Number((await db.prepare(`INSERT INTO photo_reviews(org_id,branch_id,kind,attachment_id,delivery_proof_id,order_id,checklist_json,auto_flags_json,status,created_by,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(user.org_id,branch_id,kind,attachment_id,delivery_proof_id,order_id,
    JSON.stringify(clean),JSON.stringify(flags),status,user.id,now())).lastInsertRowid);
  if(flags.length) await ops.raiseAlert?.(db,{orgId:user.org_id,branchId:branch_id,kind:'photo_review',level:1,
    title:`صورة ${kind==='closing'?'إغلاق':'تسليم'} تحتاج مراجعة بشرية: ${flags.map(f=>f.label).join('، ')}`,
    details:{photo_review_id:id,flags},dedupe:`photo:${id}`}).catch(()=>{});
  await audit(db,{orgId:user.org_id,userId:user.id,action:'smart.photo.create',entity:`photo_review:${id}`,details:{kind,status,flags}});
  return getPhotoReview(db,user,id);
}
async function getPhotoReview(db,user,id){
  const r=await db.prepare('SELECT * FROM photo_reviews WHERE id=? AND org_id=?').get(id,user.org_id);
  if(!r) return null;
  return {...r,checklist:parseJson(r.checklist_json,{}),auto_flags:parseJson(r.auto_flags_json,[]),
    vision_note:'لا رؤية آلية مدّعاة: قائمة فحص موثقة ومراجعة بشرية، والتنبيه عند نقص أي بند'};
}
async function listPhotoReviews(db,user,{status=null}={}){
  assertCan(user,'smart.read');
  const ids=await allowedBranchIds(db,user);
  const rows=await db.prepare(`SELECT * FROM photo_reviews WHERE org_id=?
    AND (branch_id IS NULL OR branch_id IN (${ids.map(()=>'?').join(',')}))
    ${status?'AND status=?':''} ORDER BY id DESC LIMIT 100`).all(user.org_id,...ids,...(status?[status]:[]));
  return rows.map(r=>({...r,checklist:parseJson(r.checklist_json,{}),auto_flags:parseJson(r.auto_flags_json,[])}));
}
async function reviewPhoto(db,user,id,{decision,note=null}={}){
  assertCan(user,'smart.write');
  if(!['approved','rejected'].includes(decision)) throw err('قرار المراجعة: approved أو rejected');
  const r=await getPhotoReview(db,user,id);
  if(!r) throw err('مراجعة صورة غير موجودة','NOT_FOUND');
  if(['approved','rejected'].includes(r.status)) throw err('الصورة محسومة سابقاً');
  await db.prepare('UPDATE photo_reviews SET status=?,reviewer_id=?,review_note=?,reviewed_at=? WHERE id=?')
    .run(decision,user.id,note,now(),id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'smart.photo.review',entity:`photo_review:${id}`,details:{decision,note}});
  return getPhotoReview(db,user,id);
}

/* ---------- 10) operational profitability from manual costs only ---------- */
async function setProductCost(db,user,{product_id,unit_cost,packaging_cost=0}={}){
  if(user.role!=='owner') throw err('إدخال التكاليف للإدارة العليا فقط','FORBIDDEN');
  const p=await db.prepare('SELECT * FROM products WHERE id=? AND org_id=?').get(Number(product_id),user.org_id);
  if(!p) throw err('منتج غير موجود','NOT_FOUND');
  const uc=Number(unit_cost), pc=Number(packaging_cost||0);
  if(!Number.isFinite(uc)||uc<0||!Number.isFinite(pc)||pc<0) throw err('تكلفة غير صالحة');
  await db.prepare(`INSERT INTO product_costs(org_id,product_id,unit_cost,packaging_cost,updated_by,updated_at)
    VALUES(?,?,?,?,?,?) ON CONFLICT(org_id,product_id) DO UPDATE SET unit_cost=excluded.unit_cost,
    packaging_cost=excluded.packaging_cost,updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
    .run(user.org_id,p.id,uc,pc,user.id,now());
  await audit(db,{orgId:user.org_id,userId:user.id,action:'smart.cost.set',entity:`product:${p.id}`,details:{unit_cost:uc,packaging_cost:pc}});
  return {product_id:p.id,product:p.name,unit_cost:uc,packaging_cost:pc};
}
async function listCosts(db,user){
  assertCan(user,'smart.read');
  const products=await mv.listProducts(db,user,{includeInactive:true});
  const costs=await db.prepare('SELECT * FROM product_costs WHERE org_id=?').all(user.org_id);
  const byId=Object.fromEntries(costs.map(c=>[c.product_id,c]));
  const settings=await ops.getSettings(db,user.org_id);
  return {rows:products.map(p=>({product_id:p.id,product:p.name,unit:p.unit,price:p.reference_price,
      unit_cost:byId[p.id]?.unit_cost??null,packaging_cost:byId[p.id]?.packaging_cost??null,
      cost_known:Boolean(byId[p.id])})),
    courier_cost_per_order:settings.courier_cost_per_order===''?null:Number(settings.courier_cost_per_order),
    branch_daily_fixed_cost:settings.branch_daily_fixed_cost===''?null:Number(settings.branch_daily_fixed_cost),
    note:'التكاليف إدخال يدوي من الإدارة؛ الغائب يظهر ناقصاً ولا يُخترع'};
}
async function profitability(db,user,{from=null,to=null}={}){
  assertCan(user,'smart.read');
  const end=to||mv.today(), start=from||addDays(end,-6);
  const ids=await allowedBranchIds(db,user);
  const costs=Object.fromEntries((await db.prepare('SELECT * FROM product_costs WHERE org_id=?').all(user.org_id))
    .map(c=>[c.product_id,c]));
  const settings=await ops.getSettings(db,user.org_id);
  const courierCost=settings.courier_cost_per_order===''?null:Number(settings.courier_cost_per_order);
  const fixedDaily=settings.branch_daily_fixed_cost===''?null:Number(settings.branch_daily_fixed_cost);
  const orders=(await db.prepare(`SELECT o.*,b.name_ar branch FROM orders o JOIN branches b ON b.id=o.branch_id
    WHERE o.org_id=? AND o.branch_id IN (${ids.map(()=>'?').join(',')}) AND o.status='delivered' ORDER BY o.id`)
    .all(user.org_id,...ids))
    .filter(o=>{ const d=mv.riyadhDate(o.delivered_at||o.created_at); return d>=start&&d<=end; });
  const movement=(await mv.historyRows(db,user,{from:start,to:end})).filter(r=>r.status==='closed');
  const missing=new Set(); const byProduct={}, byBranch={}, orderRows=[];
  for(const o of orders){
    const items=await db.prepare('SELECT * FROM order_items WHERE order_id=?').all(o.id);
    let itemCost=0, complete=o.total_sar!==null;
    for(const it of items){
      const c=costs[it.product_id];
      if(!c){ missing.add(it.product_name); complete=false; }
      const lineCost=c?it.qty*(c.unit_cost+c.packaging_cost):0; itemCost+=lineCost;
      const p=byProduct[it.product_id]??={product_id:it.product_id,product:it.product_name,unit:it.unit,
        qty:0,revenue:0,item_cost:0,waste_qty:0,waste_cost:0,cost_known:Boolean(c)};
      p.qty+=it.qty; p.revenue+=(it.unit_price||0)*it.qty; p.item_cost+=lineCost;
      if(it.unit_price===null) complete=false;
    }
    const deliveryCost=o.fulfillment==='delivery'?(courierCost??0):0;
    if(o.fulfillment==='delivery'&&courierCost===null){ missing.add('تكلفة المندوب للطلب'); complete=false; }
    const profit=complete?r2(o.total_sar-itemCost-deliveryCost):null;
    orderRows.push({order_id:o.id,code:o.code,branch:o.branch,revenue:o.total_sar,
      item_cost:complete?r2(itemCost):null,delivery_cost:o.fulfillment==='delivery'?courierCost:0,
      profit,complete});
    const b=byBranch[o.branch_id]??={branch_id:o.branch_id,branch:o.branch,orders:0,revenue:0,
      item_cost:0,delivery_cost:0,waste_cost:0,complete:true};
    b.orders++; b.revenue+=o.total_sar||0; b.item_cost+=itemCost; b.delivery_cost+=deliveryCost;
    if(!complete) b.complete=false;
  }
  for(const r of movement){
    const c=costs[r.product_id];
    if(r.waste_total>0&&!c) missing.add(r.product);
    const wasteCost=c?r.waste_total*c.unit_cost:0;
    const p=byProduct[r.product_id]??={product_id:r.product_id,product:r.product,unit:r.unit,
      qty:0,revenue:0,item_cost:0,waste_qty:0,waste_cost:0,cost_known:Boolean(c)};
    p.waste_qty+=r.waste_total; p.waste_cost+=wasteCost;
    const b=byBranch[r.branch_id]??={branch_id:r.branch_id,branch:r.branch,orders:0,revenue:0,
      item_cost:0,delivery_cost:0,waste_cost:0,complete:true};
    b.waste_cost+=wasteCost; if(r.waste_total>0&&!c) b.complete=false;
  }
  const days=Math.max(1,(new Date(end)-new Date(start))/864e5+1);
  const branchRows=Object.values(byBranch).map(b=>{
    const fixed=fixedDaily===null?null:r2(fixedDaily*days);
    const complete=b.complete&&fixedDaily!==null;
    if(fixedDaily===null) missing.add('التكلفة الثابتة اليومية للفرع');
    return {...b,revenue:r2(b.revenue),item_cost:r2(b.item_cost),delivery_cost:r2(b.delivery_cost),
      waste_cost:r2(b.waste_cost),fixed_cost:fixed,complete,
      profit:complete?r2(b.revenue-b.item_cost-b.delivery_cost-b.waste_cost-fixed):null};
  });
  const productRows=Object.values(byProduct).map(p=>({...p,revenue:r2(p.revenue),item_cost:r2(p.item_cost),
    waste_cost:r2(p.waste_cost),profit:p.cost_known?r2(p.revenue-p.item_cost-p.waste_cost):null}));
  return {from:start,to:end,complete:missing.size===0,missing_costs:[...missing],
    products:productRows.sort((a,b)=>(b.profit??-1e9)-(a.profit??-1e9)),
    branches:branchRows,orders:orderRows.slice(-100),
    note:missing.size?'الربحية ناقصة: أدخل التكاليف المذكورة يدوياً، ولم تُخترع أي تكلفة'
      :'ربح تشغيلي من إيراد طلبات مسلّمة فعلية ناقص تكاليف مدخلة يدوياً وهدر وتوصيل وثابت؛ بلا كاشير أو محاسبة',
    source:'طلبات مسلّمة وإغلاقات فعلية + تكاليف يدوية من الإدارة'};
}

/* ---------- 1) executive overview for assistant + UI ---------- */
async function overview(db,user){
  assertCan(user,'smart.read');
  const today=await ops.todayNow(db,user);
  const [anom,churn,proposals,occ] = await Promise.all([
    anomalies(db,user,{raise:false}).catch(()=>({anomalies:[]})),
    churnRisk(db,user).catch(()=>({at_risk:[]})),
    listProposals(db,user,{status:'pending'}).catch(()=>[]),
    occasionForecast(db,user).catch(()=>({upcoming:[]})),
  ]);
  const ordersToday=today.branches.reduce((s,b)=>s+Object.values(b.orders).reduce((x,y)=>x+y,0),0);
  const suggestions=[];
  if(today.open_alerts) suggestions.push(`راجع ${today.open_alerts} تنبيهاً مفتوحاً في تبويب التنبيهات`);
  if(anom.anomalies.length) suggestions.push(`افحص ${anom.anomalies.length} شذوذاً في «الذكاء والقرار»`);
  if(churn.at_risk.length) suggestions.push(`جهّز رسائل استرجاع لـ${churn.at_risk.length} عميلاً على وشك الفقد (لاعتمادك)`);
  if(proposals.length) suggestions.push(`احسم ${proposals.length} مقترحاً معلقاً بانتظار اعتماد الإدارة`);
  if(!suggestions.length) suggestions.push('ولّد أمر تجهيز الغد وراجعه قبل الاعتماد');
  return {date:today.date,branches:today.branches,open_alerts:today.open_alerts,orders_today:ordersToday,
    anomalies:anom.anomalies.slice(0,5),churn_at_risk:churn.at_risk.length,
    pending_proposals:proposals.length,occasion_upcoming:occ.upcoming,
    suggested_actions:suggestions,
    kind:'أرقام اليوم فعلية؛ التوقعات موسومة توقعاً في أقسامها',
    source:'بيانات أدرى الحية'};
}


/* ---------- owner AI board: one clear page (2026-12-21) ----------
 * Actuals only; forecasts labelled with period+sample; problems ranked by
 * severity with reason/evidence/next step; proposals need owner approval.
 * Nothing here executes, closes, discounts or sends anything. */
async function ownerBoard(db,user,{at=new Date()}={}){
  assertCan(user,'smart.read');
  if(user.role!=='owner') throw err('لوحة المالك AI للإدارة العليا فقط','FORBIDDEN');
  const settings=await ops.getSettings(db,user.org_id);
  await ops.checkAlerts(db,user,at).catch(()=>[]);
  const date=mv.today(), ids=await allowedBranchIds(db,user);
  const riyadh=new Date(at.toLocaleString('en-US',{timeZone:'Asia/Riyadh'}));
  const minutesNow=riyadh.getHours()*60+riyadh.getMinutes();
  const toMin=t=>{const[a,b]=String(t||'0:0').split(':').map(Number);return a*60+(b||0);};
  const openMin=toMin(settings.open_time||'09:00'), closeMin=toMin(settings.close_time||'01:00');
  const problems=[], decisions=[], branches=[];
  let salesSar=0, ordersToday=0, deliveredToday=0;
  const since2=new Date(Date.now()-3*864e5).toISOString();
  const allOrders=(await db.prepare(`SELECT o.*,b.name_ar branch,u.name courier_name FROM orders o
    JOIN branches b ON b.id=o.branch_id LEFT JOIN users u ON u.id=o.courier_id
    WHERE o.org_id=? AND o.branch_id IN (${ids.map(()=>'?').join(',')})
      AND (o.created_at>=? OR o.delivered_at>=?
        OR o.status IN ('new','accepted','preparing','ready','out_for_delivery'))
    ORDER BY o.id DESC`)
    .all(user.org_id,...ids,since2,since2));
  const todayOrders=allOrders.filter(o=>mv.riyadhDate(o.created_at)===date);
  const deliveredTodayOrders=allOrders.filter(o=>o.status==='delivered'
    &&mv.riyadhDate(o.delivered_at||o.created_at)===date);
  const lateMinutes=Number(settings.order_late_minutes||60);
  for(const branchId of ids){
    const view=await mv.dayView(db,user,branchId,date);
    const yDate=addDays(date,-1);
    const yDay=await db.prepare('SELECT status FROM branch_days WHERE branch_id=? AND date=?').get(branchId,yDate);
    const bOrders=todayOrders.filter(o=>o.branch_id===branchId);
    const delivered=deliveredTodayOrders.filter(o=>o.branch_id===branchId);
    const revenue=r2(delivered.reduce((s,o)=>s+(o.total_sar||0),0));
    salesSar+=revenue; ordersToday+=bOrders.length; deliveredToday+=delivered.length;
    const recorded=view.lines.reduce((s,l)=>s+(l.orders_qty||0)+(l.pos_qty||0),0);
    const remainingEst=r2(view.lines.reduce((s,l)=>s+Math.max(0,
      l.available-l.waste_total-l.transfer_out-(l.orders_qty||0)-(l.pos_qty||0)),0));
    const wastePct=view.totals.available>0?r2(view.totals.waste/view.totals.available*100):0;
    branches.push({branch_id:branchId,branch:view.day.branch,status:view.day.status,
      status_ar:view.day.status_ar,received:view.totals.received,carryover:view.totals.carryover,
      transfer_in:view.totals.transfer_in,available:view.totals.available,
      sold_computed:view.day.status==='closed'?view.totals.sold:null,sold_recorded:recorded,
      waste:view.totals.waste,waste_pct:wastePct,
      remaining_entered:view.day.status==='closed'?view.totals.remaining:null,
      remaining_est:remainingEst,orders:bOrders.length,delivered:delivered.length,
      open_orders:bOrders.filter(o=>!['delivered','cancelled'].includes(o.status)).length,
      sales_sar:revenue,yesterday_status:yDay?yDay.status:'not_started'});
    const B=view.day.branch;
    const comingSoon=ops.branchHours(settings,branchId).coming_soon;
    const openingBefore=Number(settings.opening_alert_minutes_before||30);
    if(!comingSoon&&view.day.status==='not_started'&&minutesNow<openMin&&minutesNow>=openMin-openingBefore)
      problems.push({severity:2,kind:'branch_opening_soon',branch:B,
        title:`${B}: لم يبدأ قبل الفتح`,reason:`بقي أقل من ${openingBefore} دقيقة للفتح (حد مؤقت من فرح يُغيّر من إعدادات النظام) ولا مستلم مدخل`,
        evidence:`الحالة لم يبدأ · الفتح ${settings.open_time||'09:00'}`,
        action:'إدخال مستلم اليوم أو تعبئة بضغطة ثم جاهز للبيع قبل الفتح'});
    const closingBefore=Number(settings.closing_reminder_minutes_before||30);
    const minsToClose=closeMin<=openMin?((closeMin+1440-minutesNow)%1440):(closeMin-minutesNow);
    if(!comingSoon&&view.day.status!=='closed'&&minsToClose>0&&minsToClose<=closingBefore&&minutesNow>=openMin)
      problems.push({severity:2,kind:'closing_reminder',branch:B,
        title:`${B}: تذكير إغلاق قبل ${closingBefore} دقيقة`,reason:'حد مؤقت من فرح يُغيّر من إعدادات النظام؛ لا إغلاق تلقائي صامت',
        evidence:`الإغلاق ${settings.close_time||'01:00'} · حالة اليوم ${view.day.status}`,
        action:'إغلاق موجه: متبقٍ وهدر ومكسور وكاش وشبكة ولو صفراً ثم اعتماد'});
    if(!comingSoon&&view.day.status==='not_started'&&minutesNow>=openMin)
      problems.push({severity:3,kind:'branch_not_started',branch:B,
        title:`${B}: لم يبدأ اليوم`,reason:'لا مستلم مدخل بعد وقت الفتح، فالمتاح غير معروف والطلبات بلا مخزون مؤكد',
        evidence:`الحالة لم يبدأ · الفتح ${settings.open_time||'09:00'}`,
        action:'إدخال منتجات أول اليوم من تبويب اليوم (تعبئة أمس أو أمر تجهيز معتمد) ثم جاهز للبيع'});
    if(!comingSoon&&closeMin<=openMin&&minutesNow>=closeMin&&yDay&&yDay.status!=='closed')
      problems.push({severity:3,kind:'branch_not_closed',branch:B,
        title:`${B}: إغلاق ${yDate} لم يُعتمد`,reason:'تجاوز وقت الإغلاق 1 فجراً دون اعتماد؛ لا إغلاق تلقائي بأرقام مخترعة',
        evidence:`حالة أمس ${yDay?yDay.status:'لم يبدأ'}`,
        action:'إغلاق موجه: متبقي فعلي + هدر بأنواعه، مراجعة أخطاء، ثم اعتماد'});
    if(wastePct>Number(settings.waste_limit_pct||5)&&view.totals.waste>0)
      problems.push({severity:2,kind:'waste_high',branch:B,
        title:`${B}: هدر ${wastePct}% فوق الحد`,reason:'الهدر يأكل الربحية ويشير غالباً لزيادة تجهيز أو تلف',
        evidence:`هدر ${view.totals.waste} من متاح ${view.totals.available} · الحد ${settings.waste_limit_pct||5}%`,
        action:'راجع أسباب الهدر بالمنتج وخفّض تجهيز الأعلى هدراً غداً'});
    const unassigned=bOrders.filter(o=>o.status==='ready'&&!o.courier_id&&o.fulfillment==='delivery');
    if(unassigned.length) problems.push({severity:2,kind:'unassigned_ready',branch:B,
      title:`${B}: ${unassigned.length} طلب جاهز بلا مندوب`,reason:'طلب جاهز لا يخرج فيتأخر على العميل',
      evidence:unassigned.map(o=>o.code).join('، '),
      action:'إسناد من كاشير التوصيل باختيار مندوب من القائمة المنسدلة'});
  }
  const late=allOrders.filter(o=>['ready','out_for_delivery'].includes(o.status)
    &&(Date.now()-new Date(o.assigned_at||o.picked_up_at||o.updated_at).getTime())>lateMinutes*60000);
  for(const o of late.slice(0,10)) problems.push({severity:3,kind:o.status==='out_for_delivery'?'courier_stuck':'order_late',branch:o.branch,
    title:`طلب متأخر ${o.code} — ${o.branch}`,reason:`تجاوز حد التأخر ${lateMinutes} دقيقة وهو ${o.status==='ready'?'جاهز':'مع المندوب'}`,
    evidence:`المندوب ${o.courier_name||'غير مسند'} · منذ ${o.assigned_at||o.picked_up_at||o.updated_at}`,
    action:'اتصل بالمندوب أو أعد الإسناد من كاشير التوصيل'});
  const stuckMin=Number(settings.courier_stuck_minutes||45);
  const stuck=allOrders.filter(o=>o.status==='out_for_delivery'
    &&(Date.now()-new Date(o.picked_up_at||o.assigned_at||o.updated_at).getTime())>stuckMin*60000);
  for(const o of stuck.slice(0,10)) if(!late.some(x=>x.id===o.id))
    problems.push({severity:3,kind:'courier_stuck',branch:o.branch,
      title:`مندوب متعثر؟ طلب ${o.code} — ${o.branch}`,reason:`خارج منذ أكثر من ${stuckMin} دقيقة (حد مؤقت من فرح يُغيّر من إعدادات النظام courier_stuck_minutes)`,
      evidence:`المندوب ${o.courier_name||'غير مسند'} · خرج ${o.picked_up_at||o.assigned_at||o.updated_at}`,
      action:'اتصل بالمندوب من الكاشير وتحقق؛ لا تتبع خفي خارج إذنه وورديته'});
  const [anom,churn,proposals,stock,profit,occ]=await Promise.all([
    anomalies(db,user,{raise:false}).catch(()=>({anomalies:[]})),
    churnRisk(db,user).catch(()=>({at_risk:[]})),
    listProposals(db,user,{status:'pending'}).catch(()=>[]),
    growth.stockoutForecast(db,user,settings,at).catch(()=>({branches:[]})),
    profitability(db,user,{}).catch(()=>null),
    occasionForecast(db,user).catch(()=>({upcoming:[]}))]);
  for(const a of anom.anomalies.slice(0,5)) problems.push({severity:2,kind:'anomaly',branch:a.branch,
    title:`شذوذ ${a.branch} — ${a.product}: ${a.metric_ar} ${a.value}`,
    reason:a.possible_cause,evidence:`${a.date} · وسيط النمط ${a.baseline_median} · فرق ${a.diff_pct}%`,
    action:'افحص الإدخال والهدر والمتبقي قبل اعتماد إغلاق اليوم'});
  for(const b of stock.branches||[]) for(const l of Object.values(b.lines||{}))
    if(l.at_risk) problems.push({severity:2,kind:'stockout_risk',branch:b.branch,
      title:`نفاد متوقع ${b.branch} — ${l.product}`,reason:'معدل البيع الحالي يستنفد المتبقي التقديري قريباً',
      evidence:`متبقٍ تقديري ${l.remaining_est} ${l.unit} · يكفي ~${l.hours_left} ساعة (تقدير)`,
      action:l.transfer_suggestion?`اقتراح تحويل ${l.transfer_suggestion.qty} من ${l.transfer_suggestion.from_branch} باعتمادك`
        :'طلب معمل إضافي أو تحويل باعتمادك'});
  if(churn.at_risk.length) problems.push({severity:1,kind:'churn',branch:null,
    title:`${churn.at_risk.length} عميل على وشك الفقد`,reason:'لم يطلبوا منذ مدة تتجاوز حد الاسترجاع المضبوط',
    evidence:'من سجل طلبات فعلي',action:'مقترحات رسائل استرجاع باعتمادك فقط، لا إرسال تلقائي'});
  if(proposals.length) decisions.push({kind:'proposals',title:`${proposals.length} مقترح ذكاء بانتظار اعتمادك`,
    action:'اعتماد أو رفض من المقترحات المعلقة؛ لا تنفيذ قبل اعتمادك'});
  const prepTomorrow=await getPrepOrder(db,user,addDays(date,1)).catch(()=>null);
  if(prepTomorrow&&prepTomorrow.status!=='approved')
    decisions.push({kind:'prep_draft',title:`أمر تجهيز غد ${prepTomorrow.target_date} مسودة`,
      action:'مراجعة واعتماد حتى تُعبّأ بداية يوم الغد بضغطة'});
  if(profit&&!profit.complete) decisions.push({kind:'missing_costs',
    title:'الربحية غير محسوبة: تكاليف ناقصة',action:'أدخل: '+profit.missing_costs.slice(0,6).join('، ')});
  for(const p of problems.filter(x=>x.severity===3))
    decisions.push({kind:p.kind,title:p.title,action:p.action});
  const forecast=[];
  for(const branchId of ids){
    const fc=await ops.forecastV2(db,user,branchId).catch(()=>null);
    if(!fc) continue;
    const rows=fc.rows.filter(r=>r.forecast_sold!==null);
    forecast.push({branch:fc.branch,branch_id:branchId,target_date:fc.target_date,
      based_on_closed_days:fc.based_on_closed_days,sample_days:fc.based_on_closed_days.length,
      period:'آخر 14 يوماً (نفس يوم الأسبوع + متوسط 7 أيام)',
      forecast_sold_total:rows.length?r2(rows.reduce((s,r)=>s+r.forecast_sold,0)):null,
      suggested_received_total:rows.length?rows.reduce((s,r)=>s+(r.suggested_received||0),0):null,
      top:rows.sort((a,b)=>b.forecast_sold-a.forecast_sold).slice(0,5)
        .map(r=>({product:r.product,forecast_sold:r.forecast_sold,suggested_received:r.suggested_received})),
      kind:'تنبؤ موسوم من مباع فعلي، ليس رقماً فعلياً ولا طلباً مؤكداً'});
  }
  const openAlerts=(await ops.listAlerts(db,user,{status:'open'}).catch(()=>[])).length;
  problems.sort((a,b)=>b.severity-a.severity);
  return {date,generated_at:now(),close_time:settings.close_time||'01:00',
    open_time:settings.open_time||'09:00',
    kpis:{sales_sar_today:r2(salesSar),orders_today:ordersToday,delivered_today:deliveredToday,
      sold_recorded:branches.reduce((s,b)=>s+b.sold_recorded,0),
      waste:branches.reduce((s,b)=>s+b.waste,0),
      remaining_est:r2(branches.reduce((s,b)=>s+b.remaining_est,0)),
      open_alerts:openAlerts,pending_proposals:proposals.length,
      churn_at_risk:churn.at_risk.length,late_orders:late.length,
      profit_7d:profit&&profit.complete?r2(profit.branches.reduce((s,b)=>s+(b.profit||0),0)):null,
      profit_note:profit?(profit.complete?'ربح تشغيلي آخر 7 أيام من تكاليف مدخلة'
        :'غير محسوبة — تكاليف ناقصة: '+profit.missing_costs.slice(0,6).join('، ')):'غير محسوبة'},
    branches,decisions_today:decisions,problems,
    forecast_tomorrow:forecast,occasion_upcoming:occ.upcoming,
    proposals_pending:proposals.map(p=>({id:p.id,kind:p.kind,title:p.title})),
    note:'لوحة مالك AI: أرقام فعلية، متبقٍ تقديري موسوم، تنبؤ موسوم بفترة وعينة، ومقترحات باعتمادك فقط — لا إغلاق أو تنفيذ أو إرسال تلقائي',
    source:'بيانات أدرى الحية (طلبات وإغلاقات وتنبيهات فعلية)'};
}

module.exports={createProposal,listProposals,getProposal,decideProposal,anomalies,
  generatePrepOrder,getPrepOrder,approvePrepOrder,prepOrderCsv,
  offerSuggestions,offerImpact,churnRisk,assignmentSuggestion,courierRoute,
  occasionForecast,createPhotoReview,listPhotoReviews,reviewPhoto,
  setProductCost,listCosts,profitability,overview,ownerBoard};
