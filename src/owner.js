'use strict';
/** Owner additions (2026-12-21): morning summary, instant owner alerts,
 * branch/city comparison, goals, one-tap approvals, live owner map,
 * profitability + break-even, decision log with before/after, unified
 * emergency stop, voice owner assistant. Owner only. Actuals only;
 * forecasts labelled; proposals/campaigns execute only after owner
 * approval; no auto send/discount/payment; missing costs never invented. */
const { now } = require('./db');
const { audit } = require('./audit');
const mv = require('./movement');
const ops = require('./ops');
const smart = require('./smart');
const delivery = require('./delivery');
const authority = require('./authority');

const err=(m,c='VALIDATION')=>{const e=new Error(m);e.code=c;return e;};
const r2=n=>Math.round((Number(n)||0)*100)/100;
const parse=(s,d=null)=>{try{return JSON.parse(s);}catch(e){return d;}};
function assertOwner(user){ if(user.role!=='owner') throw err('إضافات المالك للإدارة العليا فقط','FORBIDDEN'); }
async function branches(db,user){
  return db.prepare('SELECT * FROM branches WHERE org_id=? ORDER BY id').all(user.org_id);
}
async function setSetting(db,orgId,key,value){
  await db.prepare('INSERT INTO settings(org_id,key,value) VALUES(?,?,?) ON CONFLICT(org_id,key) DO UPDATE SET value=excluded.value')
    .run(orgId,key,String(value));
}

/* ---------- shared actuals ---------- */
async function periodActuals(db,user,{from,to}){
  const bs=await branches(db,user); const ids=bs.map(b=>b.id);
  const orders=(await db.prepare(`SELECT o.*,b.name_ar branch,b.city FROM orders o JOIN branches b ON b.id=o.branch_id
    WHERE o.org_id=? ORDER BY o.id`).all(user.org_id))
    .filter(o=>{const d=mv.riyadhDate(o.delivered_at||o.created_at);return d>=from&&d<=to;});
  const delivered=orders.filter(o=>o.status==='delivered');
  const hist=(await mv.historyRows(db,user,{from,to})).filter(r=>r.status==='closed');
  const rows=bs.map(b=>{
    const bo=orders.filter(o=>o.branch_id===b.id), bd=delivered.filter(o=>o.branch_id===b.id);
    const bh=hist.filter(r=>r.branch_id===b.id);
    const available=bh.reduce((s,r)=>s+r.available,0), waste=bh.reduce((s,r)=>s+r.waste_total,0);
    const sales=r2(bd.reduce((s,o)=>s+(o.total_sar||0),0));
    const durations=bd.filter(o=>o.picked_up_at&&o.delivered_at)
      .map(o=>(new Date(o.delivered_at)-new Date(o.picked_up_at))/60000).filter(x=>x>=0&&x<1440);
    return {branch_id:b.id,branch:b.name_ar,city:b.city,orders:bo.length,delivered:bd.length,
      sales_sar:sales,avg_order_sar:bd.length?r2(sales/bd.length):null,
      sold:bh.reduce((s,r)=>s+(r.sold||0),0),waste,available,
      waste_pct:available?r2(waste/available*100):null,
      closed_days:new Set(bh.map(r=>r.date)).size,
      avg_delivery_minutes:durations.length?r2(durations.reduce((a,x)=>a+x,0)/durations.length):null,
      delivery_sample:durations.length};
  });
  const cities={};
  for(const r of rows){ const c=cities[r.city]??={city:r.city,branches:0,orders:0,delivered:0,sales_sar:0,sold:0,waste:0,available:0};
    c.branches++;c.orders+=r.orders;c.delivered+=r.delivered;c.sales_sar=r2(c.sales_sar+r.sales_sar);
    c.sold+=r.sold;c.waste+=r.waste;c.available+=r.available; }
  for(const c of Object.values(cities)){
    c.avg_order_sar=c.delivered?r2(c.sales_sar/c.delivered):null;
    c.waste_pct=c.available?r2(c.waste/c.available*100):null;
  }
  return {from,to,branches:rows,cities:Object.values(cities).sort((a,b)=>b.sales_sar-a.sales_sar),
    totals:{orders:orders.length,delivered:delivered.length,
      sales_sar:r2(delivered.reduce((s,o)=>s+(o.total_sar||0),0)),
      sold:rows.reduce((s,r)=>s+r.sold,0),waste:rows.reduce((s,r)=>s+r.waste,0)}};
}

/* ---------- 3) comparison ---------- */
async function comparison(db,user,{days=7}={}){
  assertOwner(user);
  const to=mv.today(), from=ops.addDays(to,-(Math.max(1,Math.min(90,Number(days)||7))-1));
  const cur=await periodActuals(db,user,{from,to});
  const prevTo=ops.addDays(from,-1), prevFrom=ops.addDays(prevTo,-(Math.max(1,Math.min(90,Number(days)||7))-1));
  const prev=await periodActuals(db,user,{from:prevFrom,to:prevTo});
  const prevBy=Object.fromEntries(prev.branches.map(b=>[b.branch_id,b]));
  for(const b of cur.branches){ const p=prevBy[b.branch_id];
    b.sales_change_pct=p&&p.sales_sar>0?r2((b.sales_sar-p.sales_sar)/p.sales_sar*100):null;
    b.prev_sales_sar=p?p.sales_sar:null; }
  const ranked=[...cur.branches].sort((a,b)=>b.sales_sar-a.sales_sar);
  return {...cur,branches:ranked,weakest:ranked.length?ranked[ranked.length-1]:null,
    strongest:ranked[0]||null,prev_period:{from:prevFrom,to:prevTo},
    note:'مقارنة فعلية: مبيعات مسلّمة بتوقيت الرياض ومباع وهدر من إغلاقات معتمدة؛ لا أرقام مخترعة',
    source:'طلبات وإغلاقات أدرى الفعلية'};
}

/* ---------- 2) instant owner alerts ---------- */
async function ownerAlertsCheck(db,user,{at=new Date()}={}){
  assertOwner(user);
  const board=await smart.ownerBoard(db,user,{at});
  const settings=await ops.getSettings(db,user.org_id);
  const kinds=['branch_not_started','branch_not_closed','waste_high','unassigned_ready','courier_late','order_late','courier_stuck','branch_opening_soon','closing_reminder','cash_variance','anomaly'];
  let created=0;
  for(const p of board.problems.filter(x=>kinds.includes(x.kind))){
    const dedupe=`owner_alert:${p.kind}:${p.branch||'all'}:${board.date}:${p.title}`.slice(0,240);
    if(await ops.raiseAlert(db,{orgId:user.org_id,kind:'owner_'+p.kind,level:p.severity,
      title:'تنبيه مالك: '+p.title,details:p,dedupe})){
      created++;
      await delivery.notify(db,{orgId:user.org_id,userId:user.id,kind:'owner_alert',
        title:'تنبيه مالك: '+p.title,body:p.reason+' — '+p.action,dedupe:dedupe+':n'}).catch(()=>{});
    }
  }
  // goal deviation alerts
  const goals=await listGoals(db,user,{at}).catch(()=>({rows:[]}));
  for(const g of goals.rows.filter(g=>g.deviation)){
    const dedupe=`owner_goal_dev:${g.id}:${board.date}`;
    if(await ops.raiseAlert(db,{orgId:user.org_id,branchId:g.branch_id,kind:'owner_goal_deviation',level:2,
      title:`انحراف هدف ${g.branch}: ${g.metric_ar} ${g.actual} من هدف ${g.target} (${g.progress_pct}%)`,
      details:g,dedupe})){ created++;
      await delivery.notify(db,{orgId:user.org_id,userId:user.id,kind:'owner_alert',
        title:`انحراف هدف ${g.branch}`,body:`${g.metric_ar} ${g.actual} من ${g.target}`,dedupe:dedupe+':n'}).catch(()=>{}); }
  }
  // Cash/card variance from entered closing financials vs recorded sales.
  const opsPlus=require('./ops-plus');
  const varThreshold=Number(settings.cash_variance_alert_sar||20);
  for(const b of await branches(db,user)){
    if(ops.branchHours(settings,b.id).coming_soon) continue;
    for(const d of [board.date,ops.addDays(board.date,-1)]){
      const fin=await opsPlus.getClosingFinancials(db,user,b.id,d).catch(()=>null);
      if(!fin||!fin.financials) continue;
      const worst=Math.max(Math.abs(fin.cash_variance||0),Math.abs(fin.card_variance||0),Math.abs(fin.variance||0));
      if(worst<varThreshold) continue;
      const prob={kind:'cash_variance',severity:2,branch:b.name_ar,
        title:`فرق كاش/شبكة ${b.name_ar} ${d}: إجمالي ${fin.variance} ر.س (كاش ${fin.cash_variance} · شبكة ${fin.card_variance})`,
        reason:`تجاوز حد التنبيه المؤقت ${varThreshold} ر.س (يُغيّر من إعدادات النظام cash_variance_alert_sar)`,
        evidence:`مدخل ${fin.entered_sales} · مسجل ${fin.recorded_sales.total}`,action:'راجع إغلاق الفرع وملاحظة الفرق قبل الاعتماد'};
      board.problems.push(prob);
      const dedupe=`owner_alert:cash_variance:${b.id}:${d}:${fin.variance}:${fin.cash_variance}:${fin.card_variance}`;
      if(await ops.raiseAlert(db,{orgId:user.org_id,branchId:b.id,kind:'owner_cash_variance',level:2,
        title:'تنبيه مالك: '+prob.title,details:prob,dedupe})){created++;
        await delivery.notify(db,{orgId:user.org_id,userId:user.id,kind:'owner_alert',title:'تنبيه مالك: '+prob.title,body:prob.reason+' — '+prob.action,dedupe:dedupe+':n'}).catch(()=>{});}
    }
  }
  return {date:board.date,created,problems:board.problems.filter(x=>kinds.includes(x.kind)),
    thresholds:{cash_variance_alert_sar:varThreshold,order_late_minutes:Number(settings.order_late_minutes||60),
      courier_stuck_minutes:Number(settings.courier_stuck_minutes||45),
      note:'حدود مؤقتة من فرح تُغيّر من إعدادات النظام'},
    waste_limit_pct:Number(settings.waste_limit_pct||5),
    note:'تنبيهات داخل النظام وإشعار للمالك؛ لا إرسال خارجي تلقائي'};
}

/* ---------- 1) morning summary (written + voice text, scheduled) ---------- */
async function morningSummary(db,user,{at=new Date(),force=false}={}){
  assertOwner(user);
  const settings=await ops.getSettings(db,user.org_id);
  const date=mv.today(), yesterday=ops.addDays(date,-1);
  const y=await periodActuals(db,user,{from:yesterday,to:yesterday});
  const board=await smart.ownerBoard(db,user,{at});
  const unclosed=[];
  for(const b of await branches(db,user)){
    if(ops.branchHours(settings,b.id).coming_soon) continue;
    const d=await db.prepare('SELECT status FROM branch_days WHERE branch_id=? AND date=?').get(b.id,yesterday);
    if(!d||d.status!=='closed') unclosed.push({branch:b.name_ar,city:b.city,status:d?d.status:'not_started'});
  }
  const decision=board.decisions_today[0]||null;
  const body=`ملخص مالك درة العنب صباح ${date}: أمس ${yesterday} مبيعات مسلّمة ${y.totals.sales_sar} ريال، `+
    `طلبات مسلّمة ${y.totals.delivered}، مباع ${y.totals.sold}، هدر ${y.totals.waste}. `+
    (unclosed.length?`فروع لم تغلق أمس: ${unclosed.map(u=>u.branch).join('، ')}. `:'كل الفروع أغلقت أمس. ')+
    `مشاكل الآن ${board.problems.length}، مقترحات بانتظار اعتمادك ${board.kpis.pending_proposals}. `+
    (decision?`قرار واحد أول: ${decision.title} — ${decision.action}.`:'لا قرار معلق الآن.');
  const riyadh=new Date(at.toLocaleString('en-US',{timeZone:'Asia/Riyadh'}));
  const mins=riyadh.getHours()*60+riyadh.getMinutes();
  const [th,tm]=String(settings.owner_report_time||'07:00').split(':').map(Number);
  const due=force||(settings.owner_report_enabled==='1'&&mins>=(th*60+(tm||0)));
  let generated=false;
  if(due){
    await db.prepare(`INSERT INTO owner_reports(org_id,report_date,body,metrics_json,created_by,created_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(org_id,report_date) DO UPDATE SET body=excluded.body,metrics_json=excluded.metrics_json,created_by=excluded.created_by,created_at=excluded.created_at`)
      .run(user.org_id,date,body,JSON.stringify({yesterday:y.totals,unclosed,problems:board.problems.length,
        pending_proposals:board.kpis.pending_proposals,decision}),user.id,now());
    await delivery.notify(db,{orgId:user.org_id,userId:user.id,kind:'owner_morning',
      title:'ملخص المالك الصباحي '+date,body,dedupe:`owner_morning:${date}`}).catch(()=>{});
    generated=true;
    await audit(db,{orgId:user.org_id,userId:user.id,action:'owner.morning.generate',details:{date,force}});
  }
  return {date,yesterday,body,voice_text:body,yesterday_totals:y.totals,unclosed_yesterday:unclosed,
    problems:board.problems.slice(0,10),decision_one:decision,generated,
    schedule:{enabled:settings.owner_report_enabled==='1',time:settings.owner_report_time||'07:00',
      before_open:'09:00',due,
      note:'يُولّد داخل النظام عند فتح لوحة المالك/التنبيهات بعد الوقت المضبوط إن فعّلته؛ قراءة صوتية بصوت المتصفح، لا إرسال خارجي تلقائي'},
    source:'بيانات أمس واليوم الفعلية'};
}

/* ---------- 4) goals ---------- */
const GOAL_METRICS={sales_sar:'مبيعات ر.س',orders:'طلبات',delivered:'طلبات مسلّمة',
  sold:'مباع',waste_pct:'هدر % (الأقل أفضل)'};
async function setGoal(db,user,{branch_id,period='daily',metric='sales_sar',target}={}){
  assertOwner(user);
  if(!['daily','weekly'].includes(period)) throw err('فترة الهدف: daily أو weekly');
  if(!GOAL_METRICS[metric]) throw err('مقياس هدف غير معروف');
  const t=Number(target); if(!Number.isFinite(t)||t<=0) throw err('هدف موجب مطلوب');
  const b=await db.prepare('SELECT * FROM branches WHERE id=? AND org_id=?').get(Number(branch_id),user.org_id);
  if(!b) throw err('فرع غير موجود','NOT_FOUND');
  const id=Number((await db.prepare(`INSERT INTO owner_goals(org_id,branch_id,period,metric,target,created_by,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(org_id,branch_id,period,metric)
    DO UPDATE SET target=excluded.target,updated_at=excluded.updated_at`)
    .run(user.org_id,b.id,period,metric,t,user.id,now(),now())).lastInsertRowid);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'owner.goal.set',
    entity:`goal:${id}`,details:{branch:b.name_ar,period,metric,target:t}});
  return listGoals(db,user);
}
async function listGoals(db,user,{at=new Date()}={}){
  assertOwner(user);
  const rows=await db.prepare(`SELECT g.*,b.name_ar branch,b.city FROM owner_goals g
    JOIN branches b ON b.id=g.branch_id WHERE g.org_id=? ORDER BY b.id,g.period,g.metric`).all(user.org_id);
  const today=mv.today();
  const out=[];
  for(const g of rows){
    const from=g.period==='weekly'?ops.addDays(today,-6):today;
    const actuals=await periodActuals(db,user,{from,to:today});
    const br=actuals.branches.find(x=>x.branch_id===g.branch_id)||{};
    let actual=g.metric==='waste_pct'?br.waste_pct:br[g.metric];
    if(actual===undefined) actual=null;
    const progress=actual===null?null:r2(actual/g.target*100);
    const deviation=actual!==null&&(g.metric==='waste_pct'?actual>g.target:progress<50);
    out.push({id:g.id,branch_id:g.branch_id,branch:g.branch,city:g.city,period:g.period,
      period_ar:g.period==='weekly'?'أسبوعي (آخر 7 أيام)':'يومي',metric:g.metric,
      metric_ar:GOAL_METRICS[g.metric],target:g.target,actual,progress_pct:progress,
      deviation,from,to:today,
      note:actual===null?'لا بيانات فعلية كافية بعد (هدر % يحتاج إغلاقاً معتمداً)':'تقدم فعلي من طلبات وإغلاقات'});
  }
  return {rows:out,metrics:GOAL_METRICS,note:'أهداف يضبطها المالك فقط؛ انحرافها ينبه المالك ولا يغيّر شيئاً تلقائياً'};
}
async function deleteGoal(db,user,id){
  assertOwner(user);
  const r=await db.prepare('DELETE FROM owner_goals WHERE id=? AND org_id=?').run(Number(id),user.org_id);
  if(!Number(r.changes)) throw err('هدف غير موجود','NOT_FOUND');
  await audit(db,{orgId:user.org_id,userId:user.id,action:'owner.goal.delete',entity:`goal:${id}`});
  return {ok:true};
}

/* ---------- 5) one-tap approvals + 8) decision log ---------- */
async function snapshot(db,user){
  const today=mv.today();
  const a=await periodActuals(db,user,{from:ops.addDays(today,-6),to:today});
  return {at:now(),sales_7d:a.totals.sales_sar,orders_7d:a.totals.orders,
    delivered_7d:a.totals.delivered,sold_7d:a.totals.sold,waste_7d:a.totals.waste};
}
async function recordDecision(db,user,{kind,ref_id=null,title,decision,result=null,before=null}){
  const id=Number((await db.prepare(`INSERT INTO owner_decisions(org_id,kind,ref_id,title,decision,result_json,before_json,decided_by,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(user.org_id,kind,ref_id,title,decision,
    result?JSON.stringify(result):null,before?JSON.stringify(before):null,user.id,now())).lastInsertRowid);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'owner.decision',
    entity:`decision:${id}`,details:{kind,ref_id,title,decision}});
  return id;
}
async function approvals(db,user){
  assertOwner(user);
  const proposals=await smart.listProposals(db,user,{status:'pending'});
  const prep=await smart.getPrepOrder(db,user,ops.addDays(mv.today(),1)).catch(()=>null);
  const campaigns=await db.prepare(`SELECT id,title,status,channel,coupon_code,coupon_value,budget_sar,branch_id
    FROM marketing_campaigns WHERE org_id=? AND status='draft' ORDER BY id DESC LIMIT 20`).all(user.org_id);
  const purchases=await db.prepare(`SELECT id,code,supplier,destination_label,total_sar,status FROM purchase_orders
    WHERE org_id=? AND status IN ('pending_approval','proposed','draft') ORDER BY id DESC LIMIT 20`).all(user.org_id).catch(()=>[]);
  const transfers=await db.prepare(`SELECT t.id,t.code,t.qty_sent,t.sent_date,p.name product,fb.name_ar from_branch,tb.name_ar to_branch
    FROM transfers t JOIN products p ON p.id=t.product_id JOIN branches fb ON fb.id=t.from_branch_id
    JOIN branches tb ON tb.id=t.to_branch_id WHERE t.org_id=? AND t.status='pending' ORDER BY t.id DESC LIMIT 20`).all(user.org_id).catch(()=>[]);
  const settings=await ops.getSettings(db,user.org_id);
  const couponPending=settings.incentive_first_order_coupon_code&&settings.incentive_first_order_enabled!=='1';
  const items=[
    ...purchases.map(x=>({key:`purchase:${x.id}`,kind:'purchase',ref_id:x.id,
      title:`طلب شراء ${x.code||x.id} — ${x.supplier}`,detail:`${x.destination_label||''} · ${x.total_sar??'—'} ر.س · بلا دفع تلقائي`,approve_label:'اعتماد الشراء'})),
    ...transfers.map(x=>({key:`transfer:${x.id}`,kind:'transfer',ref_id:x.id,
      title:`تحويل ${x.code} — ${x.product} ×${x.qty_sent}`,detail:`${x.from_branch} ← ${x.to_branch} · ${x.sent_date} · الاعتماد يؤكد الاستلام بالكمية المرسلة صراحة`,approve_label:'تأكيد استلام بالكمية المرسلة'})),
    ...(couponPending?[{key:'coupon:first-order',kind:'coupon',ref_id:null,
      title:`كوبون أول طلب ${settings.incentive_first_order_coupon_code}`,detail:'موقوف حتى اعتمادك بقيمه المضبوطة؛ مرة لكل جوال',approve_label:'اعتماد وتفعيل الكوبون'}]:[]),
    ...proposals.map(p=>({key:`proposal:${p.id}`,kind:'proposal',ref_id:p.id,title:p.title,
      detail:p.kind,approve_label:'اعتماد وتنفيذ'})),
    ...(prep&&prep.status!=='approved'?[{key:'prep:'+prep.target_date,kind:'prep',ref_id:prep.id,
      title:`أمر تجهيز غد ${prep.target_date}`,detail:'مسودة تجهيز',approve_label:'اعتماد التجهيز'}]:[]),
    ...campaigns.map(c=>({key:`campaign:${c.id}`,kind:'campaign',ref_id:c.id,title:c.title,
      detail:`حملة ${c.channel}${c.coupon_code?' · كوبون '+c.coupon_code+' '+c.coupon_value:''}`,
      approve_label:'اعتماد الحملة (بلا إرسال تلقائي)'})),
  ];
  return {rows:items,note:'اعتماد بضغطة من الجوال؛ لا إرسال أو خصم قبل اعتمادك، والحملة المعتمدة لا تُرسل إلا بقناة مفعلة وحدودها'};
}
async function decideApproval(db,user,{key,approve=true}={}){
  assertOwner(user);
  const [kind,ref]=String(key||'').split(':');
  const before=await snapshot(db,user);
  let title=key,result=null;
  if(kind==='proposal'){
    const p=await smart.getProposal(db,user,Number(ref));
    if(!p) throw err('مقترح غير موجود','NOT_FOUND');
    title=p.title; result=await smart.decideProposal(db,user,Number(ref),approve);
  } else if(kind==='prep'){
    title='أمر تجهيز '+ref;
    if(!approve) result={rejected:true,note:'بقيت المسودة بلا اعتماد؛ لم يتغير شيء'};
    else result=await smart.approvePrepOrder(db,user,ref);
  } else if(kind==='campaign'){
    const marketing=require('./marketing');
    const c=await db.prepare('SELECT * FROM marketing_campaigns WHERE id=? AND org_id=?').get(Number(ref),user.org_id);
    if(!c) throw err('حملة غير موجودة','NOT_FOUND');
    title=c.title;
    result=approve?await marketing.approveCampaign(db,user,Number(ref),await ops.getSettings(db,user.org_id))
      :await marketing.campaignAction(db,user,Number(ref),'cancel',{},await ops.getSettings(db,user.org_id));
  } else if(kind==='purchase'){
    const opsPlus=require('./ops-plus');
    const row=await db.prepare('SELECT code,supplier FROM purchase_orders WHERE id=? AND org_id=?').get(Number(ref),user.org_id);
    if(!row) throw err('طلب شراء غير موجود','NOT_FOUND');
    title=`طلب شراء ${row.code||ref} — ${row.supplier}`;
    result=await opsPlus.decidePurchaseOwner(db,user,{id:Number(ref),approve});
  } else if(kind==='transfer'){
    const t=await db.prepare('SELECT * FROM transfers WHERE id=? AND org_id=?').get(Number(ref),user.org_id);
    if(!t) throw err('تحويل غير موجود','NOT_FOUND');
    title='تحويل '+t.code;
    if(approve) result=await mv.confirmTransfer(db,user,Number(ref),{qty_received:t.qty_sent});
    else { await db.prepare("UPDATE transfers SET status='cancelled' WHERE id=? AND status='pending'").run(Number(ref));
      result={cancelled:true,note:'أُلغي التحويل المعلّق باعتماد المالك'}; }
  } else if(kind==='coupon'){
    const storePlus=require('./store-plus');
    title='كوبون أول طلب';
    if(approve){const st=await ops.getSettings(db,user.org_id);
      result=await storePlus.approveFirstOrderCoupon(db,user,{code:st.incentive_first_order_coupon_code,
        kind:st.incentive_first_order_kind,value:st.incentive_first_order_value,
        days:st.incentive_first_order_days,max_uses:st.incentive_first_order_max_uses,
        min_subtotal:st.incentive_first_order_min_subtotal,enabled:true},st);}
    else { await setSetting(db,user.org_id,'incentive_first_order_enabled','0');
      result={rejected:true,note:'بقي كوبون أول طلب موقوفاً'}; }
  } else throw err('نوع اعتماد غير معروف');
  const decision_id=await recordDecision(db,user,{kind,ref_id:Number(ref)||null,title,
    decision:approve?'approved':'rejected',result:{status:result?.status||null,
      executed:result?.result?.executed||null,note:result?.note||result?.result?.note||null},before});
  return {ok:true,decision_id,kind,title,approve,result,
    note:'سُجل القرار ولقطة قبل؛ الأثر بعد يُقاس في سجل القرارات من بيانات فعلية'};
}
async function decisionLog(db,user){
  assertOwner(user);
  const rows=await db.prepare('SELECT * FROM owner_decisions WHERE org_id=? ORDER BY id DESC LIMIT 50').all(user.org_id);
  const after=await snapshot(db,user);
  return {rows:rows.map(r=>{const before=parse(r.before_json,null);
    return {id:r.id,kind:r.kind,ref_id:r.ref_id,title:r.title,decision:r.decision,
      result:parse(r.result_json,null),before,after_now:after,
      effect:before?{sales_7d_change:r2(after.sales_7d-before.sales_7d),
        orders_7d_change:after.orders_7d-before.orders_7d,
        waste_7d_change:after.waste_7d-before.waste_7d,
        note:'فرق آخر 7 أيام بين لقطة القرار والآن؛ ارتباط لا إثبات سببية'}:null,
      created_at:r.created_at};}),
    note:'سجل قرارات مالك بأثر قبل وبعد من بيانات فعلية'};
}

/* ---------- 6) live owner map ---------- */
async function ownerMap(db,user,{at=new Date()}={}){
  assertOwner(user);
  const settings=await ops.getSettings(db,user.org_id);
  const board=await smart.ownerBoard(db,user,{at});
  const bs=await branches(db,user);
  const branchRows=bs.map(b=>{const cfg=ops.branchHours(settings,b.id);
    const row=board.branches.find(x=>x.branch_id===b.id)||{};
    return {branch_id:b.id,branch:b.name_ar,city:b.city,lat:cfg.lat,lng:cfg.lng,
      maps_url:cfg.maps_url,district:cfg.district,coming_soon:cfg.coming_soon,
      status_ar:row.status_ar||null,orders:row.orders??0,open_orders:row.open_orders??0,
      sales_sar:row.sales_sar??0,
      problems:board.problems.filter(p=>p.branch===b.name_ar).length};});
  const couriers=await db.prepare(`SELECT u.id,u.name,u.location_lat,u.location_lng,u.location_accuracy,
      u.location_updated_at,u.location_order_id
    FROM users u WHERE u.org_id=? AND u.role='courier' AND u.location_sharing=1
      AND u.location_lat IS NOT NULL`).all(user.org_id);
  const profiles=await delivery.profileRows(db,user).catch(()=>({rows:[]}));
  const lateMin=Number(settings.order_late_minutes||60);
  const late=(await db.prepare(`SELECT o.id,o.code,o.status,o.branch_id,b.name_ar branch,b.city,
      o.courier_id,o.courier_profile_id,o.assigned_at,o.picked_up_at,o.updated_at,
      o.customer_lat,o.customer_lng,o.customer_neighborhood
    FROM orders o JOIN branches b ON b.id=o.branch_id
    WHERE o.org_id=? AND o.status IN ('ready','out_for_delivery') ORDER BY o.id`).all(user.org_id))
    .filter(o=>(Date.now()-new Date(o.assigned_at||o.picked_up_at||o.updated_at).getTime())>lateMin*60000)
    .map(o=>({...o,late_minutes:Math.round((Date.now()-new Date(o.assigned_at||o.picked_up_at||o.updated_at).getTime())/60000)}));
  return {branches:branchRows,
    couriers_live:couriers.map(c=>({courier_id:c.id,name:c.name,lat:Number(c.location_lat),
      lng:Number(c.location_lng),accuracy:c.location_accuracy,updated_at:c.location_updated_at,
      order_id:c.location_order_id,
      stale_minutes:c.location_updated_at?Math.round((Date.now()-new Date(c.location_updated_at).getTime())/60000):null})),
    couriers:profiles.rows||profiles,late_orders:late,
    note:'خريطة مالك: فروع بإحداثيات مضبوطة فقط، مناديب بموقع بإذنهم أثناء الوردية فقط، وطلبات متأخرة فعلية؛ بلا موقع مخترع',
    source:'إعدادات فروع وموقع مناديب وطلبات حية'};
}

/* ---------- 7) profitability + break-even ---------- */
async function ownerProfit(db,user,{days=7}={}){
  assertOwner(user);
  const to=mv.today(), from=ops.addDays(to,-(Math.max(1,Math.min(90,Number(days)||7))-1));
  const profit=await smart.profitability(db,user,{from,to});
  const settings=await ops.getSettings(db,user.org_id);
  const fixedDaily=settings.branch_daily_fixed_cost===''?null:Number(settings.branch_daily_fixed_cost);
  const courierCost=settings.courier_cost_per_order===''?null:Number(settings.courier_cost_per_order);
  const breakEven=profit.branches.map(b=>{
    const contribution=b.orders?r2((b.revenue-b.item_cost-b.delivery_cost-b.waste_cost)/b.orders):null;
    const fixedPerDay=fixedDaily;
    return {branch_id:b.branch_id,branch:b.branch,orders:b.orders,revenue:b.revenue,
      profit:b.profit,complete:b.complete,contribution_per_order:contribution,
      fixed_daily_cost:fixedPerDay,
      break_even_orders_per_day:(contribution&&contribution>0&&fixedPerDay!==null)
        ?Math.ceil(fixedPerDay/contribution):null,
      note:contribution===null?'لا طلبات مسلّمة في الفترة لحساب مساهمة الطلب'
        :fixedPerDay===null?'أدخل التكلفة الثابتة اليومية من الإعدادات لنقطة التعادل'
        :contribution<=0?'مساهمة الطلب غير موجبة بالتكاليف المدخلة؛ لا نقطة تعادل بزيادة الطلبات':'طلبات/يوم لازمة لتغطية الثابت اليومي بمساهمة الفترة الفعلية'};
  });
  const missing=[...profit.missing_costs];
  if(fixedDaily===null&&!missing.includes('التكلفة الثابتة اليومية للفرع')) missing.push('التكلفة الثابتة اليومية للفرع');
  if(courierCost===null&&!missing.includes('تكلفة المندوب للطلب')) missing.push('تكلفة المندوب للطلب');
  const complete=profit.complete&&missing.length===0;
  return {...profit,complete,missing_costs:missing,break_even:breakEven,
    costs_entered:{courier_cost_per_order:courierCost,branch_daily_fixed_cost:fixedDaily},
    note:complete?'ربحية ونقطة تعادل من تكاليف مدخلة فقط وطلبات مسلّمة فعلية'
      :'غير مكتملة: '+missing.join('، ')+' — لا أرقام مخترعة'};
}

/* ---------- 9) unified emergency stop ---------- */
async function emergencyState(db,user){
  assertOwner(user);
  const s=await ops.getSettings(db,user.org_id);
  const campaigns=await db.prepare(`SELECT COUNT(*) c FROM marketing_campaigns WHERE org_id=?
    AND status IN ('approved','scheduled','running')`).get(user.org_id);
  const automations=await db.prepare(`SELECT COUNT(*) c FROM marketing_automations WHERE org_id=? AND status='active'`).get(user.org_id);
  const profiles=await db.prepare('SELECT COUNT(*) c FROM courier_profiles WHERE org_id=? AND active=1').get(user.org_id);
  return {ai_emergency_stop:s.ai_emergency_stop==='1',
    owner_branch_stop:parse(s.owner_branch_stop_json||'[]',[]),
    campaigns_running:Number(campaigns.c),automations_active:Number(automations.c),
    couriers_active:Number(profiles.c),
    note:'إيقاف طارئ مالك: ذكاء أو حملات أو فرع أو مندوب من شاشة واحدة، بتدقيق وقابل للرجوع'};
}
async function emergencyStop(db,user,{target,ref_id=null,stop=true}={}){
  assertOwner(user);
  let result={target,stop:stop!==false};
  if(target==='ai'){
    result.state=await authority.emergencyStop(db,user,stop!==false);
  } else if(target==='campaigns'){
    if(stop!==false){
      const r=await db.prepare(`UPDATE marketing_campaigns SET status='paused',updated_at=?
        WHERE org_id=? AND status IN ('approved','scheduled','running')`).run(now(),user.org_id);
      const a=await db.prepare(`UPDATE marketing_automations SET status='paused',updated_at=?
        WHERE org_id=? AND status='active'`).run(now(),user.org_id);
      result.paused_campaigns=Number(r.changes); result.paused_automations=Number(a.changes);
      result.note='أُوقفت الحملات والأتمتة؛ إعادة تشغيلها باعتماد مالك لكل حملة، لا تلقائياً';
    } else result.note='لا إعادة تشغيل جماعية تلقائية؛ اعتمد كل حملة من التسويق';
  } else if(target==='branch'){
    const b=await db.prepare('SELECT * FROM branches WHERE id=? AND org_id=?').get(Number(ref_id),user.org_id);
    if(!b) throw err('فرع غير موجود','NOT_FOUND');
    const s=await ops.getSettings(db,user.org_id);
    const cfg=parse(s.branch_settings_json||'{}',{});
    cfg[b.id]={...(cfg[b.id]||cfg[String(b.id)]||{}),coming_soon:stop!==false};
    await setSetting(db,user.org_id,'branch_settings_json',JSON.stringify(cfg));
    const stopped=parse(s.owner_branch_stop_json||'[]',[]).filter(x=>x!==b.id);
    if(stop!==false) stopped.push(b.id);
    await setSetting(db,user.org_id,'owner_branch_stop_json',JSON.stringify(stopped));
    result.branch=b.name_ar;
    result.note=stop!==false?'أُوقف قبول طلبات الفرع في المتجر (قريباً)؛ طلباته القائمة وإغلاقه باقيان'
      :'أعيد فتح الفرع لطلبات المتجر';
  } else if(target==='courier'){
    const p=await db.prepare('SELECT * FROM courier_profiles WHERE id=? AND org_id=?').get(Number(ref_id),user.org_id);
    if(!p) throw err('مندوب غير موجود','NOT_FOUND');
    await db.prepare('UPDATE courier_profiles SET active=?,status=?,updated_at=? WHERE id=?')
      .run(stop!==false?0:1,stop!==false?'unavailable':'available',now(),p.id);
    if(p.user_id&&stop!==false)
      await db.prepare('UPDATE users SET location_sharing=0,location_lat=NULL,location_lng=NULL WHERE id=?').run(p.user_id);
    result.courier=p.name;
    result.note=stop!==false?'أُوقف المندوب عن الإسناد وموقعه؛ تاريخه باقٍ':'أعيد تفعيل المندوب';
  } else throw err('هدف إيقاف غير معروف: ai أو campaigns أو branch أو courier');
  await audit(db,{orgId:user.org_id,userId:user.id,action:'owner.emergency_stop',
    entity:`${target}:${ref_id||''}`,details:result});
  await delivery.notify(db,{orgId:user.org_id,userId:user.id,kind:'owner_emergency',
    title:`إيقاف طارئ مالك: ${target} ${stop!==false?'إيقاف':'إعادة'}`,body:result.note||'',
    dedupe:`owner_emergency:${target}:${ref_id||''}:${Date.now()}`}).catch(()=>{});
  return {...result,state:await emergencyState(db,user)};
}

/* ---------- 10) voice owner assistant (actuals, deterministic) ---------- */
async function ownerAssistant(db,user,{question=''}={}){
  assertOwner(user);
  const q=String(question||'').trim();
  const [board,comp,profit,approvalsList]=await Promise.all([
    smart.ownerBoard(db,user),comparison(db,user,{days:7}),
    ownerProfit(db,user,{days:7}),approvals(db,user)]);
  let answer,decision=null;
  if(/أضعف|اضعف|أقل|اقل/.test(q)){
    const w=comp.weakest;
    answer=w?`أضعف فرع آخر 7 أيام ${w.branch} في ${w.city}: مبيعات مسلّمة ${w.sales_sar} ريال، طلبات ${w.orders}، هدر ${w.waste_pct??'غير محسوب'}%. `+
      (board.problems.find(p=>p.branch===w.branch)?'أهم مشكلة عنده: '+board.problems.find(p=>p.branch===w.branch).title+'.':'لا مشكلة مرصودة له الآن.')
      :'لا فروع بعد.';
    decision=board.decisions_today[0]||null;
  } else if(/ربح|تعادل|خسارة/.test(q)){
    answer=profit.complete?`ربح آخر 7 أيام ${r2(profit.branches.reduce((s,b)=>s+(b.profit||0),0))} ريال من تكاليف مدخلة. `+
      profit.break_even.map(b=>`${b.branch}: تعادل ${b.break_even_orders_per_day??'غير محسوب'} طلب/يوم`).join('، ')+'.'
      :'الربحية غير محسوبة بعد؛ تكاليف ناقصة: '+profit.missing_costs.join('، ')+'. لا أخترع رقماً.';
  } else if(/مشكلة|مشاكل|إصلاح|اصلاح|قرار/.test(q)){
    answer=board.problems.length?`عندك ${board.problems.length} مشكلة مرتبة. أولها: ${board.problems[0].title}. ${board.problems[0].reason} الخطوة: ${board.problems[0].action}`
      :'لا مشاكل مرصودة الآن من بيانات فعلية.';
    decision=board.decisions_today[0]||null;
  } else if(/اعتماد|مقترح|حملة/.test(q)){
    answer=approvalsList.rows.length?`بانتظار اعتمادك ${approvalsList.rows.length}: ${approvalsList.rows.slice(0,5).map(x=>x.title).join('؛ ')}. الاعتماد بضغطة من لوحة المالك.`
      :'لا مقترحات أو حملات بانتظار اعتمادك الآن.';
  } else {
    answer=`اليوم مبيعات مسلّمة ${board.kpis.sales_sar_today} ريال، طلبات ${board.kpis.orders_today}، هدر ${board.kpis.waste}، `+
      `طلبات متأخرة ${board.kpis.late_orders}، مشاكل ${board.problems.length}، مقترحات بانتظارك ${board.kpis.pending_proposals}. `+
      (comp.strongest?`أقوى فرع آخر 7 أيام ${comp.strongest.branch} بمبيعات ${comp.strongest.sales_sar} ريال.`:'');
    decision=board.decisions_today[0]||null;
  }
  if(decision) answer+=` القرار المقترح: ${decision.title} — ${decision.action}`;
  return {question:q,answer,voice_text:answer,decision,
    kpis:board.kpis,problems:board.problems.slice(0,5),
    note:'مساعد مالك صوتي/كتابي من بيانات فعلية؛ صوت المتصفح اختياري وغير معتمد للهجة السعودية، والمقترحات باعتمادك فقط',
    source:'لوحة مالك ومقارنة وربحية أدرى الفعلية'};
}

/* ---------- unified owner hub ---------- */
async function ownerHub(db,user,{at=new Date()}={}){
  assertOwner(user);
  await ownerAlertsCheck(db,user,{at}).catch(()=>null);
  const [board,morning,comp,goals,approvalsList,map,profit,decisions,emergency]=await Promise.all([
    smart.ownerBoard(db,user,{at}),morningSummary(db,user,{at}),
    comparison(db,user,{days:7}),listGoals(db,user,{at}),approvals(db,user),
    ownerMap(db,user,{at}),ownerProfit(db,user,{days:7}),decisionLog(db,user),
    emergencyState(db,user)]);
  return {date:board.date,board,morning,comparison:comp,goals,approvals:approvalsList,
    map,profit,decisions,emergency,
    note:'إضافات مالك: كلها مالك فقط، أرقام فعلية، مقترحات باعتماد، لا إرسال أو خصم أو دفع تلقائي'};
}


/* ---------- owner overview: one quick glance (2026-12-21) ---------- */
async function ownerOverview(db,user,{at=new Date()}={}){
  assertOwner(user);
  const opsPlus=require('./ops-plus');
  const board=await smart.ownerBoard(db,user,{at});
  const date=board.date;
  const [fin,exp,readiness,lab,purchases,approvalsList]=await Promise.all([
    db.prepare('SELECT branch_id,cash_sales,card_sales,other_sales FROM day_financials WHERE org_id=? AND date=?').all(user.org_id,date),
    db.prepare('SELECT branch_id,COALESCE(SUM(amount),0) total FROM day_expenses WHERE org_id=? AND date=? GROUP BY branch_id').all(user.org_id,date),
    delivery.courierReadiness(db,user).catch(()=>null),
    opsPlus.labBoard(db,user,{date}).catch(()=>null),
    opsPlus.purchaseBoard(db,user).catch(()=>null),
    approvals(db,user).catch(()=>({rows:[]})),
  ]);
  const finBy=Object.fromEntries(fin.map(r=>[r.branch_id,r]));
  const expBy=Object.fromEntries(exp.map(r=>[r.branch_id,Number(r.total||0)]));
  const branches=board.branches.map(b=>{const f=finBy[b.branch_id];
    return {...b,cash_sar:f?r2(f.cash_sales):null,card_sar:f?r2(f.card_sales):null,
      other_sar:f?r2(f.other_sales):null,expenses_sar:r2(expBy[b.branch_id]||0),
      financials_entered:!!f,
      net_sar:f?r2(f.cash_sales+f.card_sales+f.other_sales-(expBy[b.branch_id]||0)):null};});
  const cash=r2(fin.reduce((s,r)=>s+Number(r.cash_sales||0),0));
  const card=r2(fin.reduce((s,r)=>s+Number(r.card_sales||0),0));
  const expenses=r2(exp.reduce((s,r)=>s+Number(r.total||0),0));
  const notStarted=branches.filter(b=>b.status==='not_started');
  const notClosedYesterday=board.problems.filter(p=>p.kind==='branch_not_closed');
  const closedToday=branches.filter(b=>b.status==='closed').length;
  const labTotals=(lab?.labs||[]).reduce((a,l)=>({produced:a.produced+(l.totals?.produced||0),
    dispatched:a.dispatched+(l.totals?.dispatched||0),received:a.received+(l.totals?.received||0)}),
    {produced:0,dispatched:0,received:0});
  const decision=board.decisions_today[0]||(board.problems[0]
    ?{kind:board.problems[0].kind,title:board.problems[0].title,action:board.problems[0].action}:null);
  const cards=[
    {key:'sales',label:'مبيعات مسلّمة اليوم',value:board.kpis.sales_sar_today,unit:'ر.س',target:'orders',severity:0},
    {key:'orders',label:'طلبات اليوم',value:board.kpis.orders_today,sub:`مسلّم ${board.kpis.delivered_today} · متأخر ${board.kpis.late_orders}`,target:'pos',severity:board.kpis.late_orders?3:0},
    {key:'cash',label:'كاش مدخل',value:cash,unit:'ر.س',sub:`شبكة ${card} ر.س`,target:'day',severity:0},
    {key:'expenses',label:'مصروفات اليوم',value:expenses,unit:'ر.س',target:'day',severity:0},
    {key:'closings',label:'إغلاقات اليوم',value:`${closedToday}/${branches.length}`,sub:notClosedYesterday.length?`إغلاق أمس معلق: ${notClosedYesterday.length}`:'لا إغلاق أمس معلق',target:'day',severity:notClosedYesterday.length?3:0},
    {key:'not_started',label:'فروع لم تبدأ',value:notStarted.length,sub:notStarted.map(b=>b.branch).join('، ')||'كل الفروع بدأت',target:'day',severity:notStarted.length?2:0},
    {key:'waste',label:'هدر اليوم',value:board.kpis.waste,sub:`مباع مسجل ${board.kpis.sold_recorded}`,target:'warehouse',severity:board.problems.some(p=>p.kind==='waste_high')?2:0},
    {key:'couriers',label:'مناديب جاهزون',value:readiness?`${readiness.totals.added}/${readiness.totals.required}`:'—',sub:readiness?`بقي ${readiness.totals.remaining} · بلا فرع ${readiness.unassigned.length}`:'',target:'couriers',severity:readiness&&readiness.totals.remaining?2:0},
    {key:'labs',label:'خرج المعامل اليوم',value:labTotals.dispatched,sub:`إنتاج ${labTotals.produced} · استلمت الفروع ${labTotals.received}`,target:'labapp',severity:0},
    {key:'purchases',label:'مشتريات بانتظار اعتمادك',value:purchases?.summary?.pending_approval??0,sub:purchases?`غير مدفوع ${purchases.summary.unpaid_total} ر.س · مخزون منخفض ${purchases.summary.low_stock}`:'',target:'purchases',severity:purchases?.summary?.pending_approval?2:0},
    {key:'alerts',label:'تنبيهات مفتوحة',value:board.kpis.open_alerts,sub:`مشاكل مرتبة ${board.problems.length}`,target:'alerts',severity:board.kpis.open_alerts?2:0},
    {key:'approvals',label:'اعتمادات بانتظارك',value:approvalsList.rows.length,sub:'مقترحات وتجهيز وحملات',target:'smart',severity:approvalsList.rows.length?1:0},
  ];
  return {date,generated_at:now(),cards,branches,problems:board.problems.slice(0,8),
    decision_one:decision,kpis:board.kpis,
    money:{cash_sar:cash,card_sar:card,expenses_sar:expenses,
      entered_branches:fin.length,total_branches:branches.length,
      note:'الكاش والشبكة والمصروفات مما أُدخل في إغلاق اليوم فقط؛ فرع بلا إدخال يظهر غير مدخل لا صفراً مخترعاً'},
    couriers:readiness,labs:lab?{totals:labTotals,labs:lab.labs.map(l=>({lab:l.lab.name_ar,...l.totals}))}:null,
    purchases:purchases?.summary||null,
    note:'نظرة عامة للمالك: أرقام فعلية اليوم، بضغطة لكل تفصيل، ولا تنفيذ أو إرسال تلقائي',
    source:'طلبات وإغلاقات ومناديب ومعامل ومشتريات وتنبيهات أدرى الفعلية'};
}

module.exports={assertOwner,ownerOverview,morningSummary,ownerAlertsCheck,comparison,
  setGoal,listGoals,deleteGoal,approvals,decideApproval,decisionLog,
  ownerMap,ownerProfit,emergencyState,emergencyStop,ownerAssistant,ownerHub};
