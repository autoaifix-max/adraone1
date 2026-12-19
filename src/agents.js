'use strict';
/** ADRA Brain: Arabic quantity-movement questions answered from the actual DB.
 * Owner decision: independent of POS/accounting — quantities only, no money.
 * The assistant never changes quantities, approves closing, or executes transfers. */
const { now } = require('./db');
const { audit, recordCost } = require('./audit');
const tools = require('./tools');
const mv = require('./movement');

const normalize = s => String(s || '').replace(/[ً-ٰٟ]/g, '').replace(/إ|أ|آ/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').toLowerCase();

function detectIntent(text) {
  const t = normalize(text);
  if (/جهز رساله|اكتب رساله|رساله لمدير/.test(t)) return 'draft_message';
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
const AGENT_FOR = { compare_branches:'Executive', day_report:'Executive', closing_status:'Executive',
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
      default:
        result = { note: 'أجيب عن حركة الكميات فقط. جرّب: «كم استلمت الفاخرية اليوم؟» أو «كم بقي من ورق العنب؟» أو «قارن حركة المنتجات بين الفرعين» أو «هل اعتمد الفرعان الإغلاق؟»' };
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
    received:'cards', sold:'cards', waste:'cards', draft_message:'approval' }[intent] || 'text';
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
  if (intent==='forecast')
    return r.rows.length ? 'اقتراح كمية الغد (توقع، ليس رقماً فعلياً): ' + r.rows.map(x=>
      `${x.branch} — ${x.product}: يُقترح استلام ${x.suggested_received_tomorrow??'—'} ${x.unit} (متوسط مباع فعلي ${x.forecast_avg_sold??'لا سجل'}، متبقٍ فعلي ${x.actual_remaining})`).join(' | ') + `. ${src}`
      : `لا سجل إغلاقات كافٍ للتوقع بعد. ${src}`;
  return r.note || 'تم.';
}
module.exports = { detectIntent, runAgent, normalize };
