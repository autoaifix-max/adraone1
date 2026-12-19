'use strict';
/** ADRA Brain: Arabic quantity-movement questions answered from the actual DB.
 * Owner decision: independent of POS/accounting — quantities only, no money.
 * The assistant never changes quantities, approves closing, or executes transfers. */
const { now } = require('./db');
const { audit, recordCost } = require('./audit');
const tools = require('./tools');
const mv = require('./movement');
const smart = require('./smart');
const ops = require('./ops');

const normalize = s => String(s || '').replace(/[ً-ٰٟ]/g, '').replace(/إ|أ|آ/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').toLowerCase();

function detectIntent(text) {
  const t = normalize(text);
  if (/جهز رساله|اكتب رساله|رساله لمدير/.test(t)) return 'draft_message';
  if (/حوّل|حول \d|انقل \d/.test(t) && /من|الى|إلى/.test(t)) return 'action_proposal';
  if (/شذوذ|غير طبيعي|خارج النمط/.test(t)) return 'anomaly';
  if (/عميل.*(فقد|غاب|لم يطلب)|على وشك الفقد|استرجاع عميل/.test(t)) return 'churn';
  if (/امر تجهيز|أمر تجهيز|تجهيز الغد|المطبخ المركزي/.test(t)) return 'prep';
  if (/ربح|ربحيه|ربحية|هامش/.test(t)) return 'profit';
  if (/مناسبات|بوكسات.*(غدا|قادم|ذروه)|ذروه/.test(t)) return 'occasions';
  if (/تنبيه|تنبيهات/.test(t)) return 'alerts';
  if (/طلبات اليوم|كم طلب|حاله الطلبات|حالة الطلبات/.test(t)) return 'orders';
  if (/ملخص|نظره عامه|نظرة عامة|كيف الوضع|اقترح اجراء|اقترح إجراء|ماذا افعل|ماذا أفعل/.test(t)) return 'overview';
  if (/اعتمد.*الاغلاق|هل اعتمد|اعتماد الاغلاق/.test(t)) return 'closing_status';
  if (/غدا|بكره|زياده.*كميه|كم نحتاج|اقترح.*كمي/.test(t)) return 'forecast';
  if (/قارن|مقارنه|اداء الفروع|كيف اداء|حركه المنتجات بين/.test(t)) return 'compare_branches';
  if (/اكثر.*(حركه|مبيعا)|الاكثر/.test(t)) return 'top_products';
  if (/اقل.*حركه|الاقل/.test(t)) return 'slow_products';
  if (/هدر|تالف|محروق/.test(t)) return 'waste';
  if (/متبقي.*كبير|بقي منها كميات|كميات كبيره/.test(t)) return 'big_remaining';
  if (/كم بقي|متبقي|باقي/.test(t)) return 'remaining';
  if (/استلم|وصل.*الفرع|الكميات المستلمه/.test(t)) return 'received';
  if (/تقرير.*(الاغلاق|نهايه اليوم|اليوم)|اعرض تقرير/.test(t)) return 'day_report';
  if (/كم.*(بيع|مباع|بعنا)|المباع|مبيعات/.test(t)) return 'sold';
  return 'unknown';
}
const AGENT_FOR = { overview:'Executive', alerts:'Executive', orders:'Executive', anomaly:'Executive', churn:'Executive', prep:'Executive', profit:'Executive', occasions:'Executive', action_proposal:'Executive', compare_branches:'Executive', day_report:'Executive', closing_status:'Executive',
  draft_message:'Executive', forecast:'Executive', sold:'Sales', top_products:'Sales', slow_products:'Sales',
  received:'BranchOperations', remaining:'BranchOperations', big_remaining:'BranchOperations', waste:'BranchOperations' };

async function productInMessage(db,user,text){
  const t=normalize(text);
  return (await mv.listProducts(db,user,{includeInactive:true})).find(p=>t.includes(normalize(p.name)))||null;
}
async function runAgent(db, user, message) {
  const intent = detectIntent(message);
  const agent = AGENT_FOR[intent] || 'Executive';
  const branch = await tools.branchBySlugOrName(db, user, message);
  const date = mv.today();
  const taskId = Number((await db.prepare('INSERT INTO tasks(org_id,branch_id,agent,intent,status,input,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)')
    .run(user.org_id, branch?.id || null, agent, intent, 'running', message, user.id, now())).lastInsertRowid);
  try {
    let result;
    const dash = () => mv.dashboard(db,user,{from:date,to:date,branchId:branch?.id||null}); // async, awaited below
    switch (intent) {
      case 'received': case 'sold': case 'waste': case 'compare_branches': case 'day_report':
        result = { ...(await dash()), date }; break;
      case 'top_products': { const d=await dash(); result={rows:d.top_products,date,source:d.source}; break; }
      case 'slow_products': { const d=await dash(); result={rows:d.slow_products,date,source:d.source}; break; }
      case 'remaining': case 'big_remaining': {
        const product = await productInMessage(db,user,message);
        const rows = (await mv.historyRows(db,user,{from:date,to:date,branchId:branch?.id||null,productId:product?.id||null}))
          .filter(r=>intent==='remaining' ? true : (r.remaining??0)>0)
          .sort((a,b)=>(b.remaining??0)-(a.remaining??0));
        result={rows,date,source:'إدخال يدوي في أدرى (حركة كميات)'}; break; }
      case 'closing_status': {
        const ids = branch?[branch.id]:user.branches.map(b=>b.id);
        const rows = [];
        for (const id of ids) { const v=await mv.dayView(db,user,id,date);
          rows.push({branch:v.day.branch,date,status:v.day.status,status_ar:v.day.status_ar,totals:v.totals}); }
        result={rows,date,source:'إدخال يدوي في أدرى'}; break; }
      case 'forecast': {
        const ids = branch?[branch.id]:user.branches.map(b=>b.id);
        const fcRows=[];
        for (const id of ids) { const f=await mv.forecastTomorrow(db,user,id);
          fcRows.push(...f.rows.map(r=>({branch:f.branch,...r}))); }
        result={rows:fcRows,
          date,source:'سجل إغلاقات أدرى الفعلي'}; break; }
      case 'draft_message': {
        const title = branch ? `رسالة إلى مدير ${branch.name_ar}` : 'رسالة إلى مدير فرع';
        const approvalId = Number((await db.prepare('INSERT INTO approvals(org_id,branch_id,kind,title,payload_json,requested_by,created_at) VALUES(?,?,?,?,?,?,?)')
          .run(user.org_id, branch?.id || null, 'send_message', title,
            JSON.stringify({ draft: 'مسودة رسالة جاهزة للمراجعة. الإرسال الفعلي يحتاج موافقة بشرية وربط قناة إرسال معتمدة.' }), user.id, now())).lastInsertRowid);
        result = { approval_id: approvalId, status: 'pending', note: 'جُهزت المسودة وحُفظت كطلب موافقة. لم تُرسل.' };
        break; }
      case 'overview': result = await smart.overview(db,user); break;
      case 'alerts': { const rows=await ops.listAlerts(db,user,{status:'open'});
        result={rows:rows.map(a=>({branch:a.branch,kind:a.kind,level:a.level,title:a.title,created_at:a.created_at})),
          date,source:'تنبيهات أدرى الفعلية',suggested_action:rows.length?'راجع التنبيهات وأكّد الاطلاع بعد المعالجة':'لا إجراء مطلوب'}; break; }
      case 'orders': { const rows=await ops.listOrders(db,user,{});
        const byStatus={}; for(const o of rows) byStatus[o.status_ar]=(byStatus[o.status_ar]||0)+1;
        result={rows:rows.slice(0,20).map(o=>({code:o.code,branch:o.branch,status_ar:o.status_ar,total_sar:o.total_sar,slot:o.scheduled_slot})),
          by_status:byStatus,date,source:'طلبات أدرى الفعلية',
          suggested_action:byStatus['جديد']?`أكّد ${byStatus['جديد']} طلباً جديداً أو وزّعها بمقترح التوزيع`:'لا طلبات جديدة بانتظار التأكيد'}; break; }
      case 'anomaly': result = await smart.anomalies(db,user); break;
      case 'churn': result = await smart.churnRisk(db,user); break;
      case 'prep': { const target=ops.addDays(date,1);
        result = (await smart.getPrepOrder(db,user,target)) || {target_date:target,status:'none',lines:[],
          note:'لا أمر تجهيز مولّد بعد؛ ولّده من تبويب الذكاء والقرار ثم اعتمده'}; break; }
      case 'profit': result = await smart.profitability(db,user,{}); break;
      case 'occasions': result = await smart.occasionForecast(db,user); break;
      case 'action_proposal': {
        const product=await productInMessage(db,user,message);
        const qtyMatch=String(message).replace(/[٠-٩]/g,d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d)).match(/\d+(?:\.\d+)?/);
        const branches=await db.prepare('SELECT * FROM branches WHERE org_id=? ORDER BY id').all(user.org_id);
        const mentioned=branches.filter(b=>message.includes(b.name_ar));
        if(!product||!qtyMatch||mentioned.length<2){
          result={note:'لإنشاء مقترح تحويل اذكر المنتج والكمية والفرعين، مثال: حوّل 10 كبة من الفاخرية إلى القادسية. لن أنفذ شيئاً دون اعتماد الإدارة.'};
        } else {
          const prop=await smart.createProposal(db,user,{kind:'transfer',branch_id:mentioned[0].id,
            title:`تحويل مقترح: ${qtyMatch[0]} ${product.unit} ${product.name} من ${mentioned[0].name_ar} إلى ${mentioned[1].name_ar}`,
            payload:{from_branch_id:mentioned[0].id,to_branch_id:mentioned[1].id,product_id:product.id,qty:Number(qtyMatch[0])}});
          result={proposal_id:prop.id,status:'pending',
            note:'أُنشئ مقترح تحويل بانتظار اعتماد الإدارة العليا في تبويب الذكاء والقرار. لم يُنفذ التحويل.'};
        }
        break; }
      default:
        result = { note: 'أجيب عن حركة الكميات والطلبات والتنبيهات والذكاء التشغيلي. جرّب: «كيف الوضع اليوم؟» أو «ما التنبيهات المفتوحة؟» أو «هل يوجد شذوذ؟» أو «كم بقي من ورق العنب؟»' };
    }
    await db.prepare('UPDATE tasks SET status=?,output=?,finished_at=? WHERE id=?').run('done', JSON.stringify(result), now(), taskId);
    await recordCost(db, { orgId: user.org_id, branchId: branch?.id, agent, taskId, kind: 'api_calls', quantity: 0, costSar: 0, provider: 'local-deterministic' });
    await audit(db, { orgId: user.org_id, userId: user.id, action: 'agent.run', entity: `task:${taskId}`, details: { agent, intent } });
    return { task_id: taskId, agent, intent, view: viewFor(intent), result, answer_ar: answerAr(intent, result, date) };
  } catch (e) {
    await db.prepare('UPDATE tasks SET status=?,error=?,finished_at=? WHERE id=?').run('failed', e.message, now(), taskId);
    await audit(db, { orgId: user.org_id, userId: user.id, action: 'agent.error', entity: `task:${taskId}`, details: { agent, intent, error: e.message } });
    throw e;
  }
}
function viewFor(intent) {
  return { compare_branches:'comparison', day_report:'report', top_products:'chart', slow_products:'chart',
    remaining:'table', big_remaining:'table', forecast:'table', closing_status:'cards',
    received:'cards', sold:'cards', waste:'cards', draft_message:'approval', overview:'cards', alerts:'table', orders:'table', anomaly:'table', churn:'table', prep:'table', profit:'table', occasions:'table', action_proposal:'approval' }[intent] || 'text';
}
function answerAr(intent, r, date) {
  const src = `المصدر: ${r.source||'إدخال يدوي في أدرى'}، التاريخ: ${date}.`;
  if (intent==='unknown') return r.note;
  if (intent==='draft_message') return r.note;
  if (['received','sold','waste','compare_branches','day_report'].includes(intent)) {
    if (!r.branches?.length) return `لا بيانات حركة كميات مسجلة لليوم بعد. ${src}`;
    const line = b => intent==='received' ? `${b.branch}: استلم ${b.received}`
      : intent==='waste' ? `${b.branch}: الهدر ${b.waste}`
      : `${b.branch}: مستلم ${b.received}، مباع محسوب ${b.sold}، متبقٍ ${b.remaining}، هدر ${b.waste}، تحويل وارد ${b.transfer_in} وصادر ${b.transfer_out}`;
    return r.branches.map(line).join(' | ') + `. ${src}`;
  }
  if (intent==='top_products'||intent==='slow_products')
    return r.rows.length ? (intent==='top_products'?'الأكثر حركة (مباع محسوب): ':'الأقل حركة: ')
      + r.rows.map(x=>`${x.product} (${x.sold} ${x.unit})`).join('، ') + `. ${src}` : `لا بيانات حركة بعد. ${src}`;
  if (intent==='remaining'||intent==='big_remaining')
    return r.rows.length ? r.rows.map(x=>`${x.branch} — ${x.product}: متبقٍ ${x.remaining??'لم يُدخل بعد'} ${x.unit} (متاح ${x.available}، مباع محسوب ${x.sold??'—'})`).join(' | ') + `. ${src}`
      : `لا متبقيات مسجلة اليوم. ${src}`;
  if (intent==='closing_status')
    return r.rows.map(x=>`${x.branch}: ${x.status_ar}`).join(' | ') + `. ${src}`;
  if (intent==='overview') return `اليوم ${r.date}: `+r.branches.map(b=>`${b.branch} (${b.status_ar}) مستلم ${b.totals.received}، مباع محسوب ${b.totals.sold}، هدر ${b.totals.waste}، متبقٍ ${b.totals.remaining}`).join(' | ')
    +`. طلبات اليوم ${r.orders_today}، تنبيهات مفتوحة ${r.open_alerts}، شذوذ ${r.anomalies.length}، عملاء على وشك الفقد ${r.churn_at_risk}، مقترحات معلقة ${r.pending_proposals}. إجراء مقترح: ${r.suggested_actions.join('؛ ')}. أرقام اليوم فعلية. المصدر: ${r.source}.`;
  if (intent==='alerts') return r.rows.length?('تنبيهات مفتوحة فعلية: '+r.rows.map(a=>a.title).join(' | ')+`. إجراء مقترح: ${r.suggested_action}. ${src}`):`لا تنبيهات مفتوحة. ${src}`;
  if (intent==='orders') return `حالة الطلبات الفعلية: ${Object.entries(r.by_status).map(([k,v])=>k+' '+v).join('، ')||'لا طلبات'}. إجراء مقترح: ${r.suggested_action}. ${src}`;
  if (intent==='anomaly') return r.anomalies.length?('شذوذ فعلي مقارنة بنمط الفرع: '+r.anomalies.slice(0,5).map(a=>`${a.branch} ${a.product} ${a.metric_ar} ${a.value} مقابل وسيط ${a.baseline_median} (${a.diff_pct}%)، ${a.possible_cause}`).join(' | ')+`. المصدر: ${r.source}.`):`لا شذوذ فوق حد ${r.threshold_pct}% أو لا إغلاقات كافية بعد. المصدر: ${r.source}.`;
  if (intent==='churn') return r.at_risk.length?('عملاء على وشك الفقد (فعلي): '+r.at_risk.slice(0,5).map(c=>`${c.name||c.phone} آخر طلب قبل ${c.days_since} يوماً`).join('، ')+'. الرسائل مقترحات لاعتمادك، لا إرسال تلقائي. المصدر: '+r.source+'.'):`لا عملاء تجاوزوا حد ${r.threshold_days} يوماً. المصدر: ${r.source}.`;
  if (intent==='prep') return r.lines&&r.lines.length?(`أمر تجهيز ${r.target_date} (${r.status==='approved'?'معتمد':'مسودة بانتظار اعتماد الإدارة'}): `+r.lines.filter(l=>l.suggested_qty>0).slice(0,12).map(l=>`${l.branch} ${l.product} ${l.approved_qty??l.suggested_qty} ${l.unit}`).join('، ')+'. الكميات توقع مبني على مباع وهدر ومتبقٍ فعليين.'):(r.note||'لا أمر تجهيز بعد.');
  if (intent==='profit') return r.complete?('ربحية تشغيلية فعلية '+r.from+' إلى '+r.to+': '+r.branches.map(b=>`${b.branch} ربح ${b.profit} ر.س من إيراد ${b.revenue}`).join(' | ')+'. '+r.note):(`الربحية ناقصة ولا أخترع أرقاماً: أدخل ${r.missing_costs.join('، ')} يدوياً من تبويب الذكاء والقرار.`);
  if (intent==='occasions') return r.upcoming.some(u=>u.forecast_box_qty!==null)?('توقع بوكسات المناسبات (توقع لا طلب مؤكد): '+r.upcoming.map(u=>`${u.day} ${u.date}: ${u.forecast_box_qty??'—'} بوكس`).join('، ')+'. '+r.note):'لا طلبات بوكسات سابقة كافية للتنبؤ بعد.';
  if (intent==='action_proposal') return r.note;
  if (intent==='forecast')
    return r.rows.length ? 'اقتراح كمية الغد (توقع، ليس رقماً فعلياً): ' + r.rows.map(x=>
      `${x.branch} — ${x.product}: يُقترح استلام ${x.suggested_received_tomorrow??'—'} ${x.unit} (متوسط مباع فعلي ${x.forecast_avg_sold??'لا سجل'}، متبقٍ فعلي ${x.actual_remaining})`).join(' | ') + `. ${src}`
      : `لا سجل إغلاقات كافٍ للتوقع بعد. ${src}`;
  return r.note || 'تم.';
}
module.exports = { detectIntent, runAgent, normalize };
