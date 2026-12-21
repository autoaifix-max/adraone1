'use strict';
/** Owner-priority operations (2026-12-21): start-of-day quantities are in
 * movement.js; this module adds end-of-day money (cash/card/expenses),
 * owner closing report + notification, the lab app (production + dispatch
 * to branches) and the purchasing app (suppliers, purchase orders, owner
 * approval, receiving, supplier invoice, material stock, paid expense).
 * No automatic payment and no external accounting/POS link. */
const crypto = require('node:crypto');
const { now } = require('./db');
const { allowedBranchIds, assertBranchAccess, assertCan } = require('./auth');
const { audit } = require('./audit');
const mv = require('./movement');
const delivery = require('./delivery');
const labAccess = require('./lab-access');
const productSource = require('./product-source');

const err=(m,code='VALIDATION')=>{const e=new Error(m);e.code=code;return e;};
const r2=n=>Math.round((Number(n)||0)*100)/100;
const num=(v,name)=>{const n=Number(v??0);if(!Number.isFinite(n)||n<0)throw err(`قيمة غير صالحة: ${name}`);return r2(n);};
const clean=(v,max=200)=>String(v??'').trim().slice(0,max);
const jsonParse=(v,f)=>{try{return JSON.parse(v||'');}catch(e){return f;}};
const today=()=>mv.today();
const MAX_RECEIPT=5*1024*1024;

function receiptFrom(p={}) {
  if (!p.receipt_data_base64 && !p.data_base64) return {filename:null,mime:null,data:null};
  const mime=p.receipt_mime||p.mime||'';
  if (!/^(image\/(png|jpeg|webp)|application\/pdf)$/.test(mime)) throw err('إيصال/فاتورة: صورة PNG/JPEG/WebP أو PDF فقط');
  const data=Buffer.from(String(p.receipt_data_base64||p.data_base64),'base64');
  if (!data.length||data.length>MAX_RECEIPT) throw err('حجم الإيصال/الفاتورة غير صالح (الحد 5MB)');
  return {filename:clean(p.receipt_filename||p.filename||'receipt',120),mime,data};
}

/* ---------------- closing money + owner report ---------------- */
async function recordedSales(db, branchId, date) {
  const orders=await db.prepare(`SELECT total_sar,payment_method,payment_status,delivered_at
    FROM orders WHERE branch_id=? AND status='delivered'`).all(branchId);
  let orderCash=0,orderCard=0,orderOther=0,orderCount=0;
  for (const o of orders) {
    if (mv.riyadhDate(o.delivered_at)!==date) continue;
    const total=r2(o.total_sar||0); orderCount++;
    const m=String(o.payment_method||'').toLowerCase();
    if (['card','mada','apple_pay','visa','mastercard'].includes(m)) orderCard=r2(orderCard+total);
    else if (['cash','cash_on_delivery','cod',''].includes(m)) orderCash=r2(orderCash+total);
    else orderOther=r2(orderOther+total);
  }
  const pos=await db.prepare(`SELECT payment_method,COALESCE(SUM(total_sar),0) total,COUNT(*) c
    FROM pos_sales WHERE branch_id=? AND sale_date=? GROUP BY payment_method`).all(branchId,date);
  let posCash=0,posCard=0,posOther=0,posCount=0;
  for (const s of pos) { posCount+=Number(s.c||0);
    if (s.payment_method==='cash') posCash=r2(posCash+Number(s.total||0));
    else if (s.payment_method==='card') posCard=r2(posCard+Number(s.total||0));
    else posOther=r2(posOther+Number(s.total||0)); }
  const cash=r2(orderCash+posCash), card=r2(orderCard+posCard), other=r2(orderOther+posOther);
  return { cash, card, other, total:r2(cash+card+other), orders_count:orderCount, pos_count:posCount,
    orders:{cash:orderCash,card:orderCard,other:orderOther}, pos:{cash:posCash,card:posCard,other:posOther},
    note:'طلبات مسلّمة بلا وسيلة دفع مسجلة تُحسب كاش متوقعاً (دفع عند الاستلام) حتى يُسجل غير ذلك.' };
}
async function financialRow(db, dayId) {
  return db.prepare('SELECT * FROM day_financials WHERE day_id=?').get(dayId);
}
async function expenseRows(db, dayId) {
  return db.prepare(`SELECT id,org_id,branch_id,day_id,date,category,amount,reason,payment_method,
    source_type,source_id,receipt_filename,receipt_mime,created_by,created_at,
    CASE WHEN receipt_data IS NULL THEN 0 ELSE 1 END has_receipt
    FROM day_expenses WHERE day_id=? ORDER BY id`).all(dayId);
}
function categoryTotals(lines) {
  const wanted=['ورق عنب','ملفوف','محاشي','كبة','فتة','بوكسات'];
  const out={};
  for (const l of lines) {
    const key=wanted.includes(l.category)?l.category:(l.category||'أخرى');
    out[key]??={category:key,...productSource.productSource(key),available:0,sold:0,waste:0,broken:0,remaining:0,received:0,carryover:0};
    const a=out[key]; a.available=r2(a.available+l.available); a.sold=r2(a.sold+(l.sold||0));
    a.waste=r2(a.waste+l.waste_total); a.broken=r2(a.broken+(l.waste_broken||0));
    a.remaining=r2(a.remaining+(l.closing_remaining||0)); a.received=r2(a.received+l.received);
    a.carryover=r2(a.carryover+l.carryover);
  }
  return wanted.filter(k=>out[k]).map(k=>out[k]).concat(Object.values(out).filter(a=>!wanted.includes(a.category)));
}
function closingReportText(view, fin, expenses, recorded) {
  const cats=categoryTotals(view.lines);
  const money=fin||{cash_sales:0,card_sales:0,other_sales:0};
  const expensesTotal=r2(expenses.reduce((s,e)=>s+Number(e.amount||0),0));
  const cashExpenses=r2(expenses.filter(e=>e.payment_method==='cash').reduce((s,e)=>s+Number(e.amount||0),0));
  const entered=r2(Number(money.cash_sales||0)+Number(money.card_sales||0)+Number(money.other_sales||0));
  const lines=[
    `إغلاق درة العنب — ${view.day.branch} — ${view.date} (${view.day.status_ar})`,
    'كميات اليوم:',
    ...cats.map(c=>`${c.category} (${c.source_ar}) = متاح (${c.available}) | مباع (${c.sold}) | هدر شامل المكسور (${c.waste}) | مكسور (${c.broken}) | متبقٍ (${c.remaining})`),
    'تفصيل المنتجات:',
    ...view.lines.filter(l=>l.available||l.received||l.waste_total||l.closing_remaining)
      .map(l=>`- ${l.product_name}: متاح ${l.available}، مباع ${l.sold??'—'}، هدر ${l.waste_total}، مكسور ${l.waste_broken||0}، متبقٍ ${l.closing_remaining??'—'} ${l.unit}`),
    `المبيعات المدخلة: كاش ${r2(money.cash_sales)} ر.س | شبكة ${r2(money.card_sales)} ر.س${Number(money.other_sales)?` | أخرى ${r2(money.other_sales)} ر.س`:''} | الإجمالي ${entered} ر.س`,
    `المبيعات المسجلة بالنظام: كاش متوقع ${recorded.cash} | شبكة ${recorded.card}${recorded.other?` | أخرى ${recorded.other}`:''} | الإجمالي ${recorded.total} ر.س (طلبات مسلّمة ${recorded.orders_count} + كاشير ${recorded.pos_count})`,
    `فرق المبيعات (مدخل − مسجل): ${r2(entered-recorded.total)} ر.س | فرق الكاش ${r2(Number(money.cash_sales||0)-recorded.cash)} | فرق الشبكة ${r2(Number(money.card_sales||0)-recorded.card)}`,
    `المصروفات: ${expensesTotal} ر.س${expenses.length?' — '+expenses.map(e=>`${e.category}: ${r2(e.amount)} (${e.reason})`).join('؛ '):' — لا مصروفات مدخلة'}`,
    `الصافي بعد المصروفات: ${r2(entered-expensesTotal)} ر.س | صافي الكاش: ${r2(Number(money.cash_sales||0)-cashExpenses)} ر.س`,
  ];
  if (money.variance_note) lines.push(`ملاحظة الفرق: ${money.variance_note}`);
  if (view.day.note) lines.push(`ملاحظة الإغلاق: ${view.day.note}`);
  return lines.join('\n');
}
async function ownerWhatsapp(db, orgId) {
  const rows=await db.prepare(`SELECT key,value FROM settings WHERE org_id=? AND key IN
    ('owner_whatsapp_number','owner_phone','business_phone','whatsapp_number')`).all(orgId);
  const s=Object.fromEntries(rows.map(r=>[r.key,r.value]));
  return s.owner_whatsapp_number||s.owner_phone||s.business_phone||s.whatsapp_number||null;
}
const waLink=(phone,text)=>phone?`https://wa.me/${String(phone).replace(/\D/g,'').replace(/^0/,'966')}?text=${encodeURIComponent(text)}`:null;

async function getClosingFinancials(db,user,branchId,date=today()) {
  assertCan(user,'day.read');
  const view=await mv.dayView(db,user,branchId,date);
  const [fin,expenses,recorded,phone]=await Promise.all([
    financialRow(db,view.day.id),expenseRows(db,view.day.id),recordedSales(db,branchId,date),ownerWhatsapp(db,user.org_id)]);
  const expensesTotal=r2(expenses.reduce((s,e)=>s+Number(e.amount||0),0));
  const cashExpenses=r2(expenses.filter(e=>e.payment_method==='cash').reduce((s,e)=>s+Number(e.amount||0),0));
  const entered=fin?r2(fin.cash_sales+fin.card_sales+fin.other_sales):0;
  const report=closingReportText(view,fin,expenses,recorded);
  return { view, financials:fin, expenses, expenses_total:expensesTotal, cash_expenses:cashExpenses,
    recorded_sales:recorded, entered_sales:entered,
    variance:fin?r2(entered-recorded.total):null,
    cash_variance:fin?r2(fin.cash_sales-recorded.cash):null,
    card_variance:fin?r2(fin.card_sales-recorded.card):null,
    net:fin?r2(entered-expensesTotal):null,
    cash_net:fin?r2(fin.cash_sales-cashExpenses):null,
    categories:categoryTotals(view.lines), report_text:report,
    owner_whatsapp_link:waLink(phone,report),
    owner_whatsapp_configured:Boolean(phone) };
}
async function saveClosingFinancials(db,user,branchId,date,p={}) {
  assertCan(user,'day.write');
  const view=await mv.dayView(db,user,branchId,date);
  if (view.day.status==='closed' && user.role!=='owner') throw err('الإغلاق معتمد؛ تعديل الماليات للإدارة العليا فقط','CLOSED');
  const cash=num(p.cash_sales,'مبيعات الكاش'),card=num(p.card_sales,'مبيعات الشبكة'),other=num(p.other_sales||0,'مبيعات أخرى');
  const existing=await financialRow(db,view.day.id);
  if (existing) await db.prepare(`UPDATE day_financials SET cash_sales=?,card_sales=?,other_sales=?,variance_note=?,entered_by=?,updated_at=? WHERE id=?`)
    .run(cash,card,other,clean(p.variance_note,500)||null,user.id,now(),existing.id);
  else await db.prepare(`INSERT INTO day_financials(org_id,branch_id,day_id,date,cash_sales,card_sales,other_sales,variance_note,entered_by,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(user.org_id,Number(branchId),view.day.id,date,cash,card,other,clean(p.variance_note,500)||null,user.id,now(),now());
  await audit(db,{orgId:user.org_id,userId:user.id,action:'day.financials.save',entity:`day:${view.day.id}`,
    details:{branch_id:Number(branchId),date,cash,card,other}});
  return getClosingFinancials(db,user,branchId,date);
}
async function addDayExpense(db,user,branchId,date,p={}) {
  assertCan(user,'day.write');
  const view=await mv.dayView(db,user,branchId,date);
  if (view.day.status==='closed' && user.role!=='owner') throw err('الإغلاق معتمد؛ إضافة مصروف للإدارة العليا فقط','CLOSED');
  const amount=num(p.amount,'المصروف'); if(amount<=0)throw err('المصروف أكبر من صفر');
  const category=clean(p.category,80),reason=clean(p.reason,300);
  if(!category||!reason)throw err('بند المصروف وسببه مطلوبان');
  const method=['cash','card','bank'].includes(p.payment_method)?p.payment_method:'cash';
  const receipt=receiptFrom(p);
  const id=Number((await db.prepare(`INSERT INTO day_expenses(org_id,branch_id,day_id,date,category,amount,reason,payment_method,receipt_filename,receipt_mime,receipt_data,created_by,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(user.org_id,Number(branchId),view.day.id,date,category,amount,reason,method,
    receipt.filename,receipt.mime,receipt.data,user.id,now())).lastInsertRowid);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'day.expense.add',entity:`day_expense:${id}`,
    details:{branch_id:Number(branchId),date,category,amount,method}});
  return getClosingFinancials(db,user,branchId,date);
}
async function deleteDayExpense(db,user,branchId,date,expenseId) {
  assertCan(user,'day.write');
  const view=await mv.dayView(db,user,branchId,date);
  if (view.day.status==='closed' && user.role!=='owner') throw err('الإغلاق معتمد؛ حذف مصروف للإدارة العليا فقط','CLOSED');
  const row=await db.prepare('SELECT * FROM day_expenses WHERE id=? AND day_id=? AND org_id=?').get(Number(expenseId),view.day.id,user.org_id);
  if(!row)throw err('مصروف غير موجود','NOT_FOUND');
  if(row.source_type && user.role!=='owner')throw err('مصروف مرتبط بمشتريات؛ حذفه للإدارة العليا فقط','FORBIDDEN');
  await db.prepare('DELETE FROM day_expenses WHERE id=?').run(row.id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'day.expense.delete',entity:`day_expense:${row.id}`,
    details:{branch_id:Number(branchId),date,category:row.category,amount:row.amount}});
  return getClosingFinancials(db,user,branchId,date);
}
async function getExpenseReceipt(db,user,expenseId) {
  const row=await db.prepare('SELECT * FROM day_expenses WHERE id=? AND org_id=?').get(Number(expenseId),user.org_id);
  if(!row||!row.receipt_data)return null;
  await assertBranchAccess(db,user,row.branch_id);
  return {filename:row.receipt_filename||'receipt',mime:row.receipt_mime||'application/octet-stream',
    data:Buffer.isBuffer(row.receipt_data)?row.receipt_data:Buffer.from(row.receipt_data)};
}
async function notifyOwnerClosing(db,user,branchId,date,env=process.env,{force=false}={}) {
  const data=await getClosingFinancials(db,user,branchId,date);
  if(data.view.day.status!=='closed')throw err('اعتمد الإغلاق أولاً ثم أرسله للمالك');
  const owners=await db.prepare("SELECT id FROM users WHERE org_id=? AND role='owner' AND COALESCE(active,1)=1").all(user.org_id);
  let notified=0;
  for(const o of owners) if(await delivery.notify(db,{orgId:user.org_id,userId:o.id,branchId:Number(branchId),
    kind:'day_closing_owner',title:`إغلاق ${data.view.day.branch} — ${date}`,body:data.report_text,
    dedupe:force?`day_closing:${data.view.day.id}:${o.id}:${Date.now()}`:`day_closing:${data.view.day.id}:${o.id}`}))notified++;
  let whatsapp={sent:false,reason:'official_not_configured',manual_link:data.owner_whatsapp_link,
    note:'واتساب الرسمي غير مفعّل؛ الإشعار داخل النظام وصل للمالك، والرابط اليدوي جاهز.'};
  const phone=await ownerWhatsapp(db,user.org_id);
  if(phone){
    try{ const ops=require('./ops');
      if(ops.whatsappStatus(env).official_api_configured)
        whatsapp=await ops.whatsappSend(db,{orgId:user.org_id,phone,text:data.report_text},env);
    }catch(e){ whatsapp={sent:false,error:e.message,manual_link:data.owner_whatsapp_link}; }
  }
  await db.prepare(`UPDATE day_financials SET report_text=?,owner_notified_at=?,whatsapp_status=?,whatsapp_link=?,updated_at=? WHERE day_id=?`)
    .run(data.report_text,now(),whatsapp.sent?'sent_official':'manual_link_ready',data.owner_whatsapp_link,now(),data.view.day.id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'day.closing.notify_owner',entity:`day:${data.view.day.id}`,
    details:{branch_id:Number(branchId),date,notified,whatsapp_sent:Boolean(whatsapp.sent)}});
  return {...await getClosingFinancials(db,user,branchId,date),owner_notified:notified,whatsapp};
}
async function approveClosing(db,user,branchId,date,p={},env=process.env) {
  if(p.financials) await saveClosingFinancials(db,user,branchId,date,p.financials);
  const view=await mv.dayView(db,user,branchId,date);
  if(!(await financialRow(db,view.day.id)))
    throw err('أدخل مبيعات الكاش والشبكة والمصروفات قبل اعتماد الإغلاق');
  const closed=await mv.approveClose(db,user,branchId,date);
  const sent=await notifyOwnerClosing(db,user,branchId,date,env);
  return {...sent,view:closed};
}

/* ---------------- lab app ---------------- */
async function labBoard(db,user,{date=today(),lab_key=null}={}) {
  assertCan(user,'lab.read');
  await labAccess.ensureLabs(db,user.org_id);
  const allowed=await labAccess.allowedLabKeys(db,user);
  const keys=lab_key?[lab_key]:allowed;
  for(const k of keys) await labAccess.assertLabAccess(db,user,k);
  const labs=await labAccess.listLabsRaw(db,user.org_id);
  const products=productSource.labProducts(await mv.listProducts(db,user));
  const out=[];
  for(const lab of labs.filter(l=>keys.includes(l.lab_key))){
    const branches=await labAccess.labBranches(db,user,lab.lab_key);
    const branchIds=branches.map(b=>b.id);
    const production=await db.prepare(`SELECT lp.*,p.name product_name,p.unit,p.category FROM lab_production lp
      JOIN products p ON p.id=lp.product_id WHERE lp.org_id=? AND lp.lab_key=? AND lp.date=? AND p.category IN ('ورق عنب','ملفوف','محاشي') ORDER BY p.sort_order`)
      .all(user.org_id,lab.lab_key,date);
    const orders=branchIds.length?await db.prepare(`SELECT f.*,b.name_ar branch FROM factory_orders f
      JOIN branches b ON b.id=f.branch_id WHERE f.org_id=? AND f.branch_id IN (${branchIds.map(()=>'?').join(',')})
      AND (f.lab_key=? OR f.lab_key IS NULL) AND (f.production_date=? OR f.needed_date=? OR substr(f.dispatched_at,1,10)=?)
      ORDER BY f.id DESC`).all(user.org_id,...branchIds,lab.lab_key,date,date,date):[];
    for(const o of orders){
      o.items=await db.prepare(`SELECT i.*,p.category FROM factory_order_items i
        LEFT JOIN products p ON p.id=i.product_id WHERE i.factory_order_id=? ORDER BY i.id`).all(o.id);
      o.items=o.items.map(i=>({...i,...productSource.productSource(i),difference:(i.qty_received??null)===null?null:r2((i.qty_dispatched??i.qty_requested)-i.qty_received)}));
      o.lab_key=o.lab_key||lab.lab_key; o.lab_name=o.lab_name||lab.name_ar;
    }
    const dispatchedByBranch=branches.map(b=>({branch_id:b.id,branch:b.name_ar,city:b.city,
      orders:orders.filter(o=>o.branch_id===b.id).length,
      dispatched:orders.filter(o=>o.branch_id===b.id).flatMap(o=>o.items).filter(i=>i.lab_allowed!==false)
        .reduce((s,i)=>s+Number(i.qty_dispatched??i.qty_requested??0),0),
      received:orders.filter(o=>o.branch_id===b.id).flatMap(o=>o.items).filter(i=>i.lab_allowed!==false)
        .reduce((s,i)=>s+Number(i.qty_received||0),0)}));
    out.push({lab,branches,production,orders,dispatched_by_branch:dispatchedByBranch,
      totals:{produced:production.reduce((s,x)=>s+Number(x.qty_produced||0),0),
        dispatched:dispatchedByBranch.reduce((s,x)=>s+x.dispatched,0),
        received:dispatchedByBranch.reduce((s,x)=>s+x.received,0)}});
  }
  return {date,labs:out,products,lab_categories:productSource.LAB_CATEGORIES,note:'المعمل لورق العنب والملفوف والمحاشي فقط؛ البوكسات تغليف فرع، والفتة إنتاج فرع، والكبة مخزون مبرد بالفرع.'};
}
async function saveLabProduction(db,user,{lab_key,date=today(),lines=[]}={}) {
  assertCan(user,'lab.write'); await labAccess.assertLabAccess(db,user,lab_key);
  if(!Array.isArray(lines)||!lines.length)throw err('أدخل إنتاج صنف واحد على الأقل');
  let saved=0;
  for(const l of lines){
    const p=await db.prepare('SELECT * FROM products WHERE id=? AND org_id=? AND active=1').get(Number(l.product_id),user.org_id);
    if(!p)throw err('منتج غير معروف في إنتاج المعمل');
    const qty=num(l.qty_produced??l.qty,`إنتاج ${p.name}`);
    if(qty===0 && !productSource.isLabProduct(p)) continue; // old client zero rows
    productSource.assertLabProduct(p,'إنتاج المعمل'); saved++;
    await db.prepare(`INSERT INTO lab_production(org_id,lab_key,date,product_id,qty_produced,note,entered_by,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(org_id,lab_key,date,product_id)
      DO UPDATE SET qty_produced=excluded.qty_produced,note=excluded.note,entered_by=excluded.entered_by,updated_at=excluded.updated_at`)
      .run(user.org_id,lab_key,date,p.id,qty,clean(l.note,300)||null,user.id,now(),now());
  }
  await audit(db,{orgId:user.org_id,userId:user.id,action:'lab.production.save',entity:`lab:${lab_key}`,
    details:{date,lines:saved}});
  return labBoard(db,user,{date,lab_key});
}
async function createLabDispatch(db,user,{lab_key,branch_id,date=today(),driver_name=null,receiver_name=null,note=null,items=[]}={}) {
  assertCan(user,'lab.write'); await labAccess.assertLabAccess(db,user,lab_key);
  const branches=await labAccess.labBranches(db,user,lab_key);
  const branch=branches.find(b=>b.id===Number(branch_id));
  if(!branch)throw err('هذا الفرع لا يخدمه المعمل المختار','FORBIDDEN');
  if(!Array.isArray(items)||!items.length)throw err('أدخل كمية خروج صنف واحد على الأقل');
  const lines=[];
  for(const it of items){
    const p=await db.prepare('SELECT * FROM products WHERE id=? AND org_id=? AND active=1').get(Number(it.product_id),user.org_id);
    if(!p)throw err('منتج غير معروف في خروج المعمل');
    productSource.assertLabProduct(p,'خروج المعمل');
    const qty=num(it.qty_dispatched??it.qty,`خروج ${p.name}`); if(qty<=0)throw err(`كمية خروج ${p.name} أكبر من صفر`);
    lines.push({p,qty});
  }
  const lab=(await labAccess.listLabsRaw(db,user.org_id)).find(l=>l.lab_key===lab_key);
  const code='LAB-'+date.replaceAll('-','')+'-'+crypto.randomBytes(3).toString('hex').toUpperCase();
  const id=Number((await db.prepare(`INSERT INTO factory_orders(org_id,branch_id,code,status,note,needed_date,created_by,created_at,updated_at,
    lab_key,lab_name,production_date,dispatched_at,dispatched_by,driver_name,receiver_name,dispatch_note)
    VALUES(?,?,?,'dispatched',?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(user.org_id,branch.id,code,note||null,date,user.id,now(),now(),
    lab_key,lab?.name_ar||lab_key,date,now(),user.id,clean(driver_name,120)||null,clean(receiver_name,120)||null,clean(note,300)||null)).lastInsertRowid);
  for(const {p,qty} of lines)
    await db.prepare(`INSERT INTO factory_order_items(factory_order_id,product_id,product_name,unit,qty_requested,qty_dispatched)
      VALUES(?,?,?,?,?,?)`).run(id,p.id,p.name,p.unit,qty,qty);
  await delivery.notifyBranchStaff(db,{orgId:user.org_id,branchId:branch.id,kind:'lab_dispatch',
    title:`خرج من ${lab?.name_ar||lab_key} إلى ${branch.name_ar} — ${code}`,
    body:lines.map(({p,qty})=>`${p.name} ×${qty}`).join('، '),dedupeBase:`lab_dispatch:${id}`}).catch(()=>0);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'lab.dispatch.create',entity:`factory_order:${id}`,
    details:{code,lab_key,branch_id:branch.id,date,driver_name,receiver_name,items:lines.length}});
  return labBoard(db,user,{date,lab_key});
}

/* ---------------- purchasing app ---------------- */
async function purchaseScope(db,user) {
  const branchIds=user.role==='owner'||user.role==='accountant_readonly'
    ? await allowedBranchIds(db,user)
    : (user.role==='purchasing_manager'&&!(user.branches||[]).length&&!(user.lab_keys||[]).length
      ? await allowedBranchIds(db,user) : (user.branches||[]).map(b=>b.id));
  const labKeys=await labAccess.allowedLabKeys(db,user).catch(()=>[]);
  return {branchIds,labKeys,all:user.role==='owner'||user.role==='accountant_readonly'||
    (user.role==='purchasing_manager'&&!(user.branches||[]).length&&!(user.lab_keys||[]).length)};
}
function inPurchaseScope(scope,row){
  if(scope.all)return true;
  return (row.branch_id&&scope.branchIds.includes(Number(row.branch_id)))||
    (row.lab_key&&scope.labKeys.includes(row.lab_key));
}
async function assertPurchaseScope(db,user,row){
  if(!inPurchaseScope(await purchaseScope(db,user),row))throw err('لا صلاحية لطلب الشراء هذا','FORBIDDEN');
}
async function purchaseView(db,row){
  const items=await db.prepare('SELECT * FROM purchase_order_items WHERE purchase_order_id=? ORDER BY id').all(row.id);
  const lines=items.length?items:jsonParse(row.lines_json,[]).map((l,i)=>({id:null,ingredient_id:l.ingredient_id||null,
    ingredient_name:l.ingredient||l.ingredient_name,unit:l.unit||'كجم',qty_ordered:l.suggested_qty??l.qty_ordered??l.qty??0,
    unit_price:l.unit_cost??l.unit_price??0,qty_received:l.qty_received||0,branch:l.branch||null}));
  const receipts=await db.prepare('SELECT * FROM purchase_receipts WHERE purchase_order_id=? ORDER BY id').all(row.id);
  return {...row,items:lines,receipts,total_sar:row.total_sar??r2(lines.reduce((s,l)=>s+Number(l.qty_ordered||0)*Number(l.unit_price||0),0))};
}
async function listSuppliers(db,user){
  assertCan(user,'purchases.read');
  return db.prepare('SELECT * FROM suppliers WHERE org_id=? AND active=1 ORDER BY name').all(user.org_id);
}
async function createSupplier(db,user,p={}){
  assertCan(user,'purchases.write');
  const name=clean(p.name,120); if(!name)throw err('اسم المورد مطلوب');
  await db.prepare(`INSERT INTO suppliers(org_id,name,phone,note,active,created_by,created_at,updated_at)
    VALUES(?,?,?,?,1,?,?,?) ON CONFLICT(org_id,name) DO UPDATE SET phone=excluded.phone,note=excluded.note,active=1,updated_at=excluded.updated_at`)
    .run(user.org_id,name,clean(p.phone,40)||null,clean(p.note,300)||null,user.id,now(),now());
  const row=await db.prepare('SELECT * FROM suppliers WHERE org_id=? AND name=?').get(user.org_id,name);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'supplier.upsert',entity:`supplier:${row.id}`,details:{name}});
  return row;
}
async function purchaseBoard(db,user){
  assertCan(user,'purchases.read');
  const scope=await purchaseScope(db,user);
  const rows=(await db.prepare('SELECT * FROM purchase_orders WHERE org_id=? ORDER BY id DESC LIMIT 100').all(user.org_id))
    .filter(r=>inPurchaseScope(scope,r));
  const orders=[]; for(const r of rows)orders.push(await purchaseView(db,r));
  const stock=(await db.prepare(`SELECT ms.*,i.name ingredient,i.unit,b.name_ar branch FROM material_stock ms
    JOIN ingredients i ON i.id=ms.ingredient_id LEFT JOIN branches b ON b.id=ms.branch_id
    WHERE ms.org_id=? ORDER BY ms.location_key,i.name`).all(user.org_id))
    .filter(s=>scope.all||(s.branch_id&&scope.branchIds.includes(Number(s.branch_id)))||(s.lab_key&&scope.labKeys.includes(s.lab_key)));
  const invoices=(await db.prepare(`SELECT id,org_id,branch_id,supplier,invoice_no,status,source_type,rows_json,missing_json,note,
    purchase_order_id,total_sar,filename,mime,received_by,received_at,created_by,created_at,updated_at,
    CASE WHEN data IS NULL THEN 0 ELSE 1 END has_file FROM supplier_invoices WHERE org_id=? ORDER BY id DESC LIMIT 50`).all(user.org_id))
    .filter(i=>scope.all||orders.some(o=>o.id===i.purchase_order_id)||(i.branch_id&&scope.branchIds.includes(Number(i.branch_id))));
  const branches=(await db.prepare('SELECT * FROM branches WHERE org_id=? ORDER BY id').all(user.org_id))
    .filter(b=>scope.all||scope.branchIds.includes(b.id));
  const labs=(await labAccess.listLabsRaw(db,user.org_id)).filter(l=>scope.all||scope.labKeys.includes(l.lab_key));
  return {orders,suppliers:await listSuppliers(db,user),
    ingredients:await db.prepare('SELECT * FROM ingredients WHERE org_id=? AND active=1 ORDER BY name').all(user.org_id),
    material_stock:stock.map(s=>({...s,low:Number(s.qty)<=Number(s.reorder_point||0),
      location_label:s.branch||s.lab_key||s.location_key})),
    supplier_invoices:invoices.map(i=>({...i,rows:jsonParse(i.rows_json,[]),missing:jsonParse(i.missing_json,[])})),
    branches,labs,
    summary:{pending_approval:orders.filter(o=>['proposed','pending_approval'].includes(o.status)).length,
      approved:orders.filter(o=>['approved','ordered','partially_received'].includes(o.status)).length,
      unpaid_total:r2(orders.filter(o=>o.payment_status!=='paid').reduce((s,o)=>s+Number(o.total_sar||0),0)),
      low_stock:stock.filter(s=>Number(s.qty)<=Number(s.reorder_point||0)).length},
    note:'لا دفع تلقائي؛ اعتماد المالك قبل الطلب، والاستلام يحدّث مخزون المواد مرة واحدة لكل إيصال.'};
}
async function createPurchase(db,user,p={}){
  assertCan(user,'purchases.write');
  const destinationType=p.destination_type==='lab'?'lab':'branch';
  let branchId=null,labKey=null,destinationLabel=null;
  if(destinationType==='lab'){
    labKey=clean(p.lab_key,60); await labAccess.assertLabAccess(db,user,labKey);
    const lab=(await labAccess.listLabsRaw(db,user.org_id)).find(l=>l.lab_key===labKey);
    destinationLabel=lab?.name_ar||labKey;
  }else{
    branchId=Number(p.branch_id); await assertBranchAccess(db,user,branchId);
    const b=await db.prepare('SELECT * FROM branches WHERE id=? AND org_id=?').get(branchId,user.org_id);
    if(!b)throw err('فرع غير موجود','NOT_FOUND'); destinationLabel=b.name_ar;
  }
  let supplier=null;
  if(p.supplier_id) supplier=await db.prepare('SELECT * FROM suppliers WHERE id=? AND org_id=?').get(Number(p.supplier_id),user.org_id);
  else if(clean(p.supplier,120)) supplier=await createSupplier(db,user,{name:p.supplier,phone:p.supplier_phone});
  if(!supplier)throw err('اختر المورد أو أدخل اسمه');
  if(!Array.isArray(p.items)||!p.items.length)throw err('أدخل صنف شراء واحداً على الأقل');
  const lines=[];
  for(const it of p.items){
    let ing=null;
    if(it.ingredient_id)ing=await db.prepare('SELECT * FROM ingredients WHERE id=? AND org_id=?').get(Number(it.ingredient_id),user.org_id);
    const name=clean(it.ingredient_name||it.ingredient||ing?.name,120);
    if(!name)throw err('اسم مادة الشراء مطلوب');
    const qty=num(it.qty_ordered??it.qty,`كمية ${name}`); if(qty<=0)throw err(`كمية ${name} أكبر من صفر`);
    const price=num(it.unit_price??it.unit_cost??ing?.unit_cost??0,`سعر ${name}`);
    lines.push({ingredient_id:ing?.id||null,name,unit:clean(it.unit||ing?.unit||'كجم',30),qty,price});
  }
  const total=r2(lines.reduce((s,l)=>s+l.qty*l.price,0));
  const status=p.draft?'draft':'pending_approval';
  const code='PO-'+today().replaceAll('-','')+'-'+crypto.randomBytes(3).toString('hex').toUpperCase();
  const id=Number((await db.prepare(`INSERT INTO purchase_orders(org_id,branch_id,supplier,status,lines_json,total_sar,note,created_by,created_at,updated_at,
    code,supplier_id,lab_key,destination_type,destination_label,needed_date,payment_status)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'unpaid')`).run(user.org_id,branchId,supplier.name,status,
    JSON.stringify(lines.map(l=>({ingredient_id:l.ingredient_id,ingredient:l.name,unit:l.unit,qty_ordered:l.qty,unit_price:l.price}))),
    total,clean(p.note,500)||null,user.id,now(),now(),code,supplier.id,labKey,destinationType,destinationLabel,p.needed_date||null)).lastInsertRowid);
  for(const l of lines)
    await db.prepare(`INSERT INTO purchase_order_items(purchase_order_id,ingredient_id,ingredient_name,unit,qty_ordered,unit_price,qty_received,created_at,updated_at)
      VALUES(?,?,?,?,?,?,0,?,?)`).run(id,l.ingredient_id,l.name,l.unit,l.qty,l.price,now(),now());
  if(status==='pending_approval'){
    const owners=await db.prepare("SELECT id FROM users WHERE org_id=? AND role='owner' AND COALESCE(active,1)=1").all(user.org_id);
    for(const o of owners)await delivery.notify(db,{orgId:user.org_id,userId:o.id,branchId,kind:'purchase_approval',
      title:`طلب شراء بانتظار اعتمادك ${code}`,body:`${supplier.name} — ${destinationLabel} — ${total} ر.س`,
      dedupe:`purchase_approval:${id}:${o.id}`}).catch(()=>false);
  }
  await audit(db,{orgId:user.org_id,userId:user.id,action:'purchase.create',entity:`purchase_order:${id}`,
    details:{code,supplier:supplier.name,destination_type:destinationType,branch_id:branchId,lab_key:labKey,total,status}});
  return purchaseView(db,await db.prepare('SELECT * FROM purchase_orders WHERE id=?').get(id));
}
async function decidePurchaseOwner(db,user,{id,approve,note=null}={}){
  if(user.role!=='owner')throw err('اعتماد طلب الشراء للمالك فقط','FORBIDDEN');
  const row=await db.prepare('SELECT * FROM purchase_orders WHERE id=? AND org_id=?').get(Number(id),user.org_id);
  if(!row)throw err('طلب شراء غير موجود','NOT_FOUND');
  if(!['proposed','pending_approval','draft'].includes(row.status))throw err('طلب الشراء ليس بانتظار الاعتماد');
  const status=approve?'approved':'rejected';
  await db.prepare('UPDATE purchase_orders SET status=?,approved_by=?,approved_at=?,note=?,updated_at=? WHERE id=?')
    .run(status,user.id,approve?now():null,note?clean(note,500):row.note,now(),row.id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'purchase.decide',entity:`purchase_order:${row.id}`,
    details:{approve:Boolean(approve),status}});
  return purchaseView(db,await db.prepare('SELECT * FROM purchase_orders WHERE id=?').get(row.id));
}
async function markPurchaseOrdered(db,user,id){
  assertCan(user,'purchases.write');
  const row=await db.prepare('SELECT * FROM purchase_orders WHERE id=? AND org_id=?').get(Number(id),user.org_id);
  if(!row)throw err('طلب شراء غير موجود','NOT_FOUND'); await assertPurchaseScope(db,user,row);
  if(row.status!=='approved')throw err('لا يُطلب من المورد قبل اعتماد المالك');
  await db.prepare("UPDATE purchase_orders SET status='ordered',ordered_at=?,updated_at=? WHERE id=?").run(now(),now(),row.id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'purchase.ordered',entity:`purchase_order:${row.id}`});
  return purchaseView(db,await db.prepare('SELECT * FROM purchase_orders WHERE id=?').get(row.id));
}
async function ensureIngredient(db,user,name,unit,unitCost,supplier){
  await db.prepare(`INSERT INTO ingredients(org_id,name,unit,unit_cost,supplier,active,created_at,updated_at)
    VALUES(?,?,?,?,?,1,?,?) ON CONFLICT(org_id,name) DO UPDATE SET unit=excluded.unit,
    unit_cost=COALESCE(excluded.unit_cost,ingredients.unit_cost),supplier=COALESCE(excluded.supplier,ingredients.supplier),active=1,updated_at=excluded.updated_at`)
    .run(user.org_id,name,unit||'كجم',unitCost??null,supplier||null,now(),now());
  return db.prepare('SELECT * FROM ingredients WHERE org_id=? AND name=?').get(user.org_id,name);
}
async function addMaterialStock(db,user,{branchId,labKey,ingredient,qty,sourceType,sourceId,note}){
  const locationKey=labKey?`lab:${labKey}`:`branch:${branchId}`;
  await db.prepare(`INSERT INTO material_stock(org_id,location_key,branch_id,lab_key,ingredient_id,qty,reorder_point,updated_at)
    VALUES(?,?,?,?,?,?,0,?) ON CONFLICT(org_id,location_key,ingredient_id)
    DO UPDATE SET qty=material_stock.qty+excluded.qty,updated_at=excluded.updated_at`)
    .run(user.org_id,locationKey,branchId||null,labKey||null,ingredient.id,qty,now());
  await db.prepare(`INSERT INTO material_moves(org_id,location_key,branch_id,lab_key,ingredient_id,qty_delta,kind,source_type,source_id,note,created_by,created_at)
    VALUES(?,?,?,?,?,?,'purchase_receipt',?,?,?,?,?) ON CONFLICT DO NOTHING`)
    .run(user.org_id,locationKey,branchId||null,labKey||null,ingredient.id,qty,sourceType,sourceId,note||null,user.id,now());
  if(branchId){
    await db.prepare(`INSERT INTO ingredient_stock(org_id,branch_id,ingredient_id,qty,reorder_point,updated_at)
      VALUES(?,?,?,?,0,?) ON CONFLICT(org_id,branch_id,ingredient_id)
      DO UPDATE SET qty=ingredient_stock.qty+excluded.qty,updated_at=excluded.updated_at`)
      .run(user.org_id,branchId,ingredient.id,qty,now());
    await db.prepare(`INSERT INTO ingredient_moves(org_id,branch_id,ingredient_id,qty_delta,kind,source_type,source_id,note,created_by,created_at)
      VALUES(?,?,?,?, 'purchase_receipt',?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(user.org_id,branchId,ingredient.id,qty,sourceType,sourceId,note||null,user.id,now());
  }
}
async function receivePurchase(db,user,id,p={}){
  assertCan(user,'purchases.write');
  const row=await db.prepare('SELECT * FROM purchase_orders WHERE id=? AND org_id=?').get(Number(id),user.org_id);
  if(!row)throw err('طلب شراء غير موجود','NOT_FOUND'); await assertPurchaseScope(db,user,row);
  if(!['approved','ordered','partially_received'].includes(row.status))
    throw err('لا استلام قبل اعتماد المالك وطلب الشراء');
  const view=await purchaseView(db,row);
  const incoming=new Map((p.items||[]).map(i=>[Number(i.purchase_order_item_id||i.id),num(i.qty_received??i.qty,'المستلم')]));
  const lines=view.items.map(it=>({it,qty:incoming.has(Number(it.id))?incoming.get(Number(it.id)):0})).filter(x=>x.qty>0);
  if(!lines.length)throw err('أدخل كمية مستلمة لصنف واحد على الأقل');
  for(const {it,qty} of lines)
    if(r2(Number(it.qty_received||0)+qty)>Number(it.qty_ordered)+0.0001)
      throw err(`المستلم من ${it.ingredient_name} يتجاوز المطلوب ${it.qty_ordered}`);
  const receiptTotal=r2(lines.reduce((s,{it,qty})=>s+qty*Number(it.unit_price||0),0));
  const invoiceNo=clean(p.invoice_no||row.invoice_no,80)||null;
  const receiptId=Number((await db.prepare(`INSERT INTO purchase_receipts(org_id,purchase_order_id,branch_id,lab_key,invoice_no,total_sar,note,received_by,received_at,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(user.org_id,row.id,row.branch_id,row.lab_key,invoiceNo,
    p.invoice_total===undefined?receiptTotal:num(p.invoice_total,'إجمالي الفاتورة'),clean(p.note,500)||null,user.id,now(),now())).lastInsertRowid);
  for(const {it,qty} of lines){
    const ing=await ensureIngredient(db,user,it.ingredient_name,it.unit,it.unit_price,row.supplier);
    const itemId=it.id||Number((await db.prepare(`INSERT INTO purchase_order_items(purchase_order_id,ingredient_id,ingredient_name,unit,qty_ordered,unit_price,qty_received,created_at,updated_at)
      VALUES(?,?,?,?,?,?,0,?,?)`).run(row.id,ing.id,it.ingredient_name,it.unit,it.qty_ordered,it.unit_price,now(),now())).lastInsertRowid);
    await db.prepare('UPDATE purchase_order_items SET ingredient_id=?,qty_received=qty_received+?,updated_at=? WHERE id=?')
      .run(ing.id,qty,now(),itemId);
    await db.prepare(`INSERT INTO purchase_receipt_items(receipt_id,purchase_order_item_id,ingredient_id,ingredient_name,unit,qty_received,unit_price,created_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(receiptId,itemId,ing.id,it.ingredient_name,it.unit,qty,it.unit_price,now());
    await addMaterialStock(db,user,{branchId:row.branch_id,labKey:row.lab_key,ingredient:ing,qty,
      sourceType:'purchase_receipt',sourceId:receiptId,note:`استلام طلب شراء ${row.code||row.id}`});
  }
  const after=await purchaseView(db,row);
  const complete=after.items.every(it=>Number(it.qty_received||0)>=Number(it.qty_ordered)-0.0001);
  const paid=p.payment_status==='paid';
  const paidMethod=['cash','card','bank'].includes(p.paid_method)?p.paid_method:'cash';
  await db.prepare(`UPDATE purchase_orders SET status=?,received_at=?,received_by=?,invoice_no=?,
    payment_status=?,paid_at=?,paid_method=?,updated_at=? WHERE id=?`)
    .run(complete?'received':'partially_received',complete?now():row.received_at,user.id,invoiceNo,
      paid?'paid':(row.payment_status||'unpaid'),paid?now():row.paid_at,paid?paidMethod:row.paid_method,now(),row.id);
  const file=receiptFrom(p);
  if(invoiceNo||file.data||p.invoice_total!==undefined)
    await db.prepare(`INSERT INTO supplier_invoices(org_id,branch_id,supplier,invoice_no,status,source_type,rows_json,missing_json,note,created_by,created_at,updated_at,
      purchase_order_id,total_sar,filename,mime,data,received_by,received_at)
      VALUES(?,?,?,?, 'received','purchase_receipt',?,'[]',?,?,?,?,?,?,?,?,?,?,?)`)
      .run(user.org_id,row.branch_id,row.supplier,invoiceNo,
        JSON.stringify(lines.map(({it,qty})=>({ingredient:it.ingredient_name,qty,unit:it.unit,unit_cost:it.unit_price}))),
        `فاتورة استلام طلب شراء ${row.code||row.id}`,user.id,now(),now(),row.id,
        p.invoice_total===undefined?receiptTotal:num(p.invoice_total,'إجمالي الفاتورة'),
        file.filename,file.mime,file.data,user.id,now());
  if(paid&&row.branch_id){
    const date=p.date||today();
    let day=await db.prepare('SELECT * FROM branch_days WHERE branch_id=? AND date=?').get(row.branch_id,date);
    if(!day){
      const dayId=Number((await db.prepare(`INSERT INTO branch_days(org_id,branch_id,date,status,opened_by,opened_at,created_at)
        VALUES(?,?,?,'receiving',?,?,?)`).run(user.org_id,row.branch_id,date,user.id,now(),now())).lastInsertRowid);
      day=await db.prepare('SELECT * FROM branch_days WHERE id=?').get(dayId);
    }
    if(day.status!=='closed')
      await db.prepare(`INSERT INTO day_expenses(org_id,branch_id,day_id,date,category,amount,reason,payment_method,source_type,source_id,created_by,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
        .run(user.org_id,row.branch_id,day.id,date,'مشتريات مواد',receiptTotal,
          `دفع استلام طلب شراء ${row.code||row.id} — ${row.supplier||''}`,paidMethod,'purchase_receipt',receiptId,user.id,now());
  }
  await audit(db,{orgId:user.org_id,userId:user.id,action:'purchase.receive',entity:`purchase_order:${row.id}`,
    details:{receipt_id:receiptId,total:receiptTotal,complete,paid,invoice_no:invoiceNo}});
  return purchaseView(db,await db.prepare('SELECT * FROM purchase_orders WHERE id=?').get(row.id));
}
async function cancelPurchase(db,user,id){
  assertCan(user,'purchases.write');
  const row=await db.prepare('SELECT * FROM purchase_orders WHERE id=? AND org_id=?').get(Number(id),user.org_id);
  if(!row)throw err('طلب شراء غير موجود','NOT_FOUND'); await assertPurchaseScope(db,user,row);
  if(['received','partially_received'].includes(row.status))throw err('لا إلغاء بعد الاستلام');
  await db.prepare("UPDATE purchase_orders SET status='cancelled',updated_at=? WHERE id=?").run(now(),row.id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'purchase.cancel',entity:`purchase_order:${row.id}`});
  return purchaseView(db,await db.prepare('SELECT * FROM purchase_orders WHERE id=?').get(row.id));
}
async function adjustMaterialStock(db,user,p={}){
  assertCan(user,'purchases.write');
  const branchId=p.branch_id?Number(p.branch_id):null,labKey=p.lab_key?clean(p.lab_key,60):null;
  if(branchId)await assertBranchAccess(db,user,branchId);
  if(labKey)await labAccess.assertLabAccess(db,user,labKey);
  if(!branchId&&!labKey)throw err('اختر فرعاً أو معملاً لمخزون المواد');
  const ing=p.ingredient_id?await db.prepare('SELECT * FROM ingredients WHERE id=? AND org_id=?').get(Number(p.ingredient_id),user.org_id)
    :await ensureIngredient(db,user,clean(p.ingredient_name,120),clean(p.unit,30)||'كجم',p.unit_cost??null,p.supplier||null);
  if(!ing)throw err('مادة غير موجودة','NOT_FOUND');
  const delta=Number(p.qty_delta); if(!Number.isFinite(delta)||delta===0)throw err('تعديل مخزون غير صالح');
  if(!clean(p.reason,300))throw err('سبب تعديل مخزون المواد مطلوب');
  await addMaterialStock(db,user,{branchId,labKey,ingredient:ing,qty:delta,sourceType:'manual_adjust',
    sourceId:Date.now(),note:clean(p.reason,300)});
  const locationKey=labKey?`lab:${labKey}`:`branch:${branchId}`;
  if(p.reorder_point!==undefined)
    await db.prepare('UPDATE material_stock SET reorder_point=?,updated_at=? WHERE org_id=? AND location_key=? AND ingredient_id=?')
      .run(num(p.reorder_point,'حد إعادة الطلب'),now(),user.org_id,locationKey,ing.id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'material_stock.adjust',entity:`ingredient:${ing.id}`,
    details:{branch_id:branchId,lab_key:labKey,delta,reason:p.reason}});
  return purchaseBoard(db,user);
}
async function getSupplierInvoiceFile(db,user,id){
  const row=await db.prepare('SELECT * FROM supplier_invoices WHERE id=? AND org_id=?').get(Number(id),user.org_id);
  if(!row||!row.data)return null;
  if(row.purchase_order_id){
    const po=await db.prepare('SELECT * FROM purchase_orders WHERE id=? AND org_id=?').get(row.purchase_order_id,user.org_id);
    if(po)await assertPurchaseScope(db,user,po);
  }else if(row.branch_id)await assertBranchAccess(db,user,row.branch_id);
  else if(user.role!=='owner')throw err('لا صلاحية لفاتورة المورد','FORBIDDEN');
  return {filename:row.filename||'invoice',mime:row.mime||'application/octet-stream',
    data:Buffer.isBuffer(row.data)?row.data:Buffer.from(row.data)};
}

module.exports={ recordedSales,categoryTotals,closingReportText,getClosingFinancials,saveClosingFinancials,
  addDayExpense,deleteDayExpense,getExpenseReceipt,notifyOwnerClosing,approveClosing,
  labBoard,saveLabProduction,createLabDispatch,listSuppliers,createSupplier,purchaseBoard,createPurchase,
  decidePurchaseOwner,markPurchaseOrdered,receivePurchase,cancelPurchase,adjustMaterialStock,getSupplierInvoiceFile };
