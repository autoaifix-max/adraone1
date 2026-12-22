'use strict';
/** أفكار أدرى الخمس عشرة (2026-12-22): طبقة فوق الموجود لا تكرار له.
 * اشتراك أسبوعي، حجز مناسبات، بوكس شركة، ساعة هادئة، هدية، توقع عوامل،
 * رسم زحمة/مسافة، تجميع حي، كشف تسرب كاش، شراء جماعي، ذوق عميل،
 * تقييم صنف، استبدال خطأ، تجربة مطعم 14 يوماً، سوق إضافات.
 * كل قيمة مالية/خصم/ائتمان/عربون موقوفة null حتى يعتمدها المالك من
 * نظرة المالك ← أفكار أدرى؛ لا دفع/واتساب/OTP مفعّل من هنا. */
const crypto=require('node:crypto');
const {now}=require('./db'); const {audit}=require('./audit');
const growth=require('./growth');
const err=(m,c='VALIDATION')=>{const e=new Error(m);e.code=c;return e;};
const r2=n=>Math.round(Number(n||0)*100)/100;
const clean=(v,m=300)=>v==null?null:(String(v).trim().slice(0,m)||null);
const parseJson=(v,f)=>{try{const x=JSON.parse(v||'');return x??f;}catch{return f;}};
const phoneOf=v=>String(v||'').replace(/[^\d+]/g,'');
const validPhone=v=>phoneOf(v).replace(/\D/g,'').length>=9;
const today=()=>new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Riyadh'});
const addDays=(d,n)=>{const x=new Date(d+'T12:00:00+03:00');x.setDate(x.getDate()+n);
  return x.toLocaleDateString('en-CA',{timeZone:'Asia/Riyadh'});};
const weekdayOf=d=>new Date(d+'T12:00:00+03:00').getDay(); // 0 الأحد
function nextWeekday(from,weekday){let d=from;for(let i=0;i<8;i++){if(weekdayOf(d)===weekday)return d;d=addDays(d,1);}return d;}

async function ensureIdeaTables(db){
  const pg=db.engine==='postgres'; const ID=pg?'BIGSERIAL PRIMARY KEY':'INTEGER PRIMARY KEY';
  const INT=pg?'BIGINT':'INTEGER'; const NUM=pg?'DOUBLE PRECISION':'REAL';
  await db.exec(`
  CREATE TABLE IF NOT EXISTS idea_subscriptions(id ${ID},org_id ${INT} NOT NULL,branch_id ${INT} NOT NULL,
    product_id ${INT} NOT NULL,qty ${NUM} NOT NULL DEFAULT 1,customer_name TEXT,customer_phone TEXT NOT NULL,
    address TEXT,weekday ${INT} NOT NULL,slot_time TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'active',
    next_date TEXT,skip_date TEXT,last_generated_date TEXT,discount_pct ${NUM},
    created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS idea_subscription_drafts(id ${ID},org_id ${INT} NOT NULL,
    subscription_id ${INT} NOT NULL,branch_id ${INT} NOT NULL,scheduled_slot TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',order_id ${INT},created_at TEXT NOT NULL,updated_at TEXT NOT NULL,
    UNIQUE(subscription_id,scheduled_slot));
  CREATE TABLE IF NOT EXISTS idea_occasion_bookings(id ${ID},org_id ${INT} NOT NULL,branch_id ${INT} NOT NULL,
    customer_name TEXT,customer_phone TEXT NOT NULL,guests ${INT} NOT NULL,pieces_per_guest ${NUM},
    composition_json TEXT NOT NULL DEFAULT '[]',total_sar ${NUM},event_date TEXT NOT NULL,event_time TEXT,
    status TEXT NOT NULL DEFAULT 'pending_confirmation',deposit_pct ${NUM},deposit_sar ${NUM},
    deposit_status TEXT NOT NULL DEFAULT 'disabled',lab_reservation_id ${INT},note TEXT,
    created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS idea_companies(id ${ID},org_id ${INT} NOT NULL,name TEXT NOT NULL,
    contact_name TEXT,contact_phone TEXT,branch_id ${INT},credit_limit_sar ${NUM},
    status TEXT NOT NULL DEFAULT 'active',note TEXT,created_by ${INT},
    created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS idea_company_orders(id ${ID},org_id ${INT} NOT NULL,company_id ${INT} NOT NULL,
    order_id ${INT},amount_sar ${NUM} NOT NULL,period TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'recorded',
    note TEXT,created_by ${INT},created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS idea_quiet_offers(id ${ID},org_id ${INT} NOT NULL,branch_id ${INT} NOT NULL,
    hour_from ${INT} NOT NULL,hour_to ${INT} NOT NULL,kind TEXT NOT NULL DEFAULT 'discount_pct',
    value ${NUM},daily_cap ${INT},status TEXT NOT NULL DEFAULT 'draft',basis_json TEXT NOT NULL DEFAULT '{}',
    approved_by ${INT},created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS idea_gifts(id ${ID},org_id ${INT} NOT NULL,branch_id ${INT} NOT NULL,
    product_id ${INT} NOT NULL,qty ${NUM} NOT NULL DEFAULT 1,code TEXT UNIQUE NOT NULL,
    sender_name TEXT,sender_phone TEXT NOT NULL,recipient_phone TEXT NOT NULL,message TEXT,
    status TEXT NOT NULL DEFAULT 'awaiting_recipient',chosen_slot TEXT,chosen_address TEXT,
    payment_mode TEXT NOT NULL DEFAULT 'disabled',total_sar ${NUM},order_id ${INT},
    created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS idea_taste_profiles(id ${ID},org_id ${INT} NOT NULL,phone TEXT NOT NULL,
    style TEXT,heat TEXT,notes TEXT,preferred_time TEXT,consent ${INT} NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,phone));
  CREATE TABLE IF NOT EXISTS idea_item_ratings(id ${ID},org_id ${INT} NOT NULL,order_id ${INT},
    product_id ${INT} NOT NULL,branch_id ${INT},rating ${INT} NOT NULL,reason TEXT,
    batch_code TEXT,phone TEXT,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS idea_compensations(id ${ID},org_id ${INT} NOT NULL,order_id ${INT},
    branch_id ${INT},kind TEXT NOT NULL DEFAULT 'replacement',product_id ${INT},qty ${NUM},
    value_sar ${NUM},reason TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'draft',
    approved_by ${INT},created_by ${INT},created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS idea_group_buys(id ${ID},org_id ${INT} NOT NULL,title TEXT NOT NULL,
    needs_json TEXT NOT NULL DEFAULT '[]',status TEXT NOT NULL DEFAULT 'draft',
    created_by ${INT},created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS idea_group_quotes(id ${ID},org_id ${INT} NOT NULL,group_buy_id ${INT} NOT NULL,
    supplier TEXT NOT NULL,total_sar ${NUM},delivery_days ${INT},note TEXT,
    status TEXT NOT NULL DEFAULT 'recorded',created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS idea_batching_consents(id ${ID},org_id ${INT} NOT NULL,order_id ${INT} NOT NULL UNIQUE,
    phone TEXT,delay_minutes ${INT},discount_sar ${NUM},status TEXT NOT NULL DEFAULT 'accepted',
    created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS idea_trials(id ${ID},org_id ${INT} NOT NULL,restaurant_name TEXT NOT NULL,
    contact_phone TEXT,menu_json TEXT NOT NULL DEFAULT '[]',branches_json TEXT NOT NULL DEFAULT '[]',
    couriers_json TEXT NOT NULL DEFAULT '[]',status TEXT NOT NULL DEFAULT 'draft',
    trial_days ${INT} NOT NULL DEFAULT 14,starts_at TEXT,ends_at TEXT,report_json TEXT NOT NULL DEFAULT '{}',
    created_by ${INT},created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_idea_subs ON idea_subscriptions(org_id,status,next_date);
  CREATE INDEX IF NOT EXISTS idx_idea_gifts ON idea_gifts(org_id,status);
  CREATE INDEX IF NOT EXISTS idx_idea_ratings ON idea_item_ratings(org_id,product_id);`);
  return true;
}
async function settings(db,orgId){
  const rows=await db.prepare('SELECT key,value FROM settings WHERE org_id=?').all(orgId).catch(()=>[]);
  return Object.fromEntries(rows.map(r=>[r.key,r.value]));
}
const numOrNull=v=>v===undefined||v===null||v===''||!Number.isFinite(Number(v))?null:Number(v);
function configFrom(s){
  return {
    subscription_discount_pct:numOrNull(s.ideas_subscription_discount_pct),
    occasion_deposit_pct:numOrNull(s.ideas_occasion_deposit_pct),
    gift_payment_mode:['disabled','cod'].includes(s.ideas_gift_payment_mode)?s.ideas_gift_payment_mode:'disabled',
    delivery_surge_min_sar:numOrNull(s.ideas_delivery_surge_min_sar),
    delivery_surge_max_sar:numOrNull(s.ideas_delivery_surge_max_sar),
    delivery_peak_orders_per_hour:numOrNull(s.ideas_delivery_peak_orders_per_hour),
    batching_delay_minutes:numOrNull(s.ideas_batching_delay_minutes),
    batching_discount_sar:numOrNull(s.ideas_batching_discount_sar),
    payday_day:numOrNull(s.ideas_payday_day),
    occasions_json:s.ideas_occasions_json||'[]',
    label:'كل القيم موقوفة (null) حتى يعتمدها المالك من نظرة المالك ← أفكار أدرى؛ لا خصم/عربون/ائتمان مخترع',
  };
}
async function getConfig(db,orgId){return configFrom(await settings(db,orgId));}
async function setConfig(db,user,p={}){
  if(user.role!=='owner')throw err('إعدادات أفكار أدرى للمالك فقط','FORBIDDEN');
  const map={subscription_discount_pct:'ideas_subscription_discount_pct',
    occasion_deposit_pct:'ideas_occasion_deposit_pct',gift_payment_mode:'ideas_gift_payment_mode',
    delivery_surge_min_sar:'ideas_delivery_surge_min_sar',
    delivery_surge_max_sar:'ideas_delivery_surge_max_sar',
    delivery_peak_orders_per_hour:'ideas_delivery_peak_orders_per_hour',
    batching_delay_minutes:'ideas_batching_delay_minutes',
    batching_discount_sar:'ideas_batching_discount_sar',payday_day:'ideas_payday_day',
    occasions_json:'ideas_occasions_json'};
  for(const[k,key]of Object.entries(map))if(p[k]!==undefined){
    let v=p[k];
    if(k==='gift_payment_mode'&&!['disabled','cod'].includes(v))throw err('دفع الهدية: disabled أو cod');
    if(k==='occasions_json'){const a=typeof v==='string'?parseJson(v,null):v;
      if(!Array.isArray(a))throw err('المناسبات قائمة تواريخ JSON'); v=JSON.stringify(a.slice(0,60));}
    else if(k!=='gift_payment_mode'&&v!==''&&v!==null){v=Number(v);
      if(!Number.isFinite(v)||v<0)throw err('قيمة غير سالبة أو فارغ للإيقاف');
      if(k.endsWith('_pct')&&v>100)throw err('النسبة حتى 100');
      if(k==='payday_day'&&(v<1||v>31))throw err('يوم الراتب 1–31');}
    await db.prepare('INSERT INTO settings(org_id,key,value) VALUES(?,?,?) ON CONFLICT(org_id,key) DO UPDATE SET value=excluded.value')
      .run(user.org_id,key,v===null?'':String(v));
  }
  await audit(db,{orgId:user.org_id,userId:user.id,action:'ideas.config',details:p});
  return getConfig(db,user.org_id);
}
async function branchProduct(db,orgId,branchId,productId){
  const b=await db.prepare('SELECT * FROM branches WHERE id=? AND org_id=?').get(Number(branchId),orgId);
  if(!b)throw err('فرع غير معروف');
  const p=productId?await db.prepare('SELECT * FROM products WHERE id=? AND org_id=? AND active=1').get(Number(productId),orgId):null;
  if(productId&&!p)throw err('صنف غير معروف');
  return {b,p};
}
/* 1) weekly box subscription */
async function createSubscription(db,orgId,p={}){
  await ensureIdeaTables(db);
  if(!validPhone(p.customer_phone))throw err('رقم جوال صحيح مطلوب');
  const weekday=Number(p.weekday); if(!Number.isInteger(weekday)||weekday<0||weekday>6)throw err('يوم الأسبوع 0–6');
  const slot=clean(p.slot_time,5); if(!/^\d{2}:\d{2}$/.test(slot||''))throw err('وقت بصيغة HH:MM');
  const {p:prod}=await branchProduct(db,orgId,p.branch_id,p.product_id);
  const cfg=await getConfig(db,orgId);
  const next=nextWeekday(today(),weekday);
  const id=Number((await db.prepare(`INSERT INTO idea_subscriptions(org_id,branch_id,product_id,qty,customer_name,customer_phone,address,weekday,slot_time,status,next_date,discount_pct,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,'active',?,?,?,?)`).run(orgId,Number(p.branch_id),prod.id,
    Math.max(1,Number(p.qty||1)),clean(p.customer_name,80),phoneOf(p.customer_phone),
    clean(p.address,200),weekday,slot,next,cfg.subscription_discount_pct,now(),now())).lastInsertRowid);
  return {id,status:'active',next_date:next,slot_time:slot,product:prod.name,
    discount_pct:cfg.subscription_discount_pct,
    note:cfg.subscription_discount_pct===null?'الاشتراك بلا خصم حتى يعتمد المالك نسبة؛ توليد الطلب مسودة باعتماد/قاعدة مالك.':'خصم الاشتراك معتمد من المالك.'};
}
async function manageSubscription(db,orgId,id,p={}){
  await ensureIdeaTables(db);
  const s=await db.prepare('SELECT * FROM idea_subscriptions WHERE id=? AND org_id=?').get(Number(id),orgId);
  if(!s)throw err('اشتراك غير موجود','NOT_FOUND');
  if(phoneOf(p.customer_phone)!==s.customer_phone)throw err('رقم الجوال لا يطابق الاشتراك','FORBIDDEN');
  const action=p.action;
  if(action==='pause')await db.prepare("UPDATE idea_subscriptions SET status='paused',updated_at=? WHERE id=?").run(now(),s.id);
  else if(action==='resume')await db.prepare("UPDATE idea_subscriptions SET status='active',next_date=?,updated_at=? WHERE id=?")
    .run(nextWeekday(today(),s.weekday),now(),s.id);
  else if(action==='skip')await db.prepare('UPDATE idea_subscriptions SET skip_date=?,next_date=?,updated_at=? WHERE id=?')
    .run(s.next_date,addDays(s.next_date,7),now(),s.id);
  else if(action==='cancel')await db.prepare("UPDATE idea_subscriptions SET status='cancelled',updated_at=? WHERE id=?").run(now(),s.id);
  else throw err('إجراء: pause/resume/skip/cancel');
  const r=await db.prepare('SELECT * FROM idea_subscriptions WHERE id=?').get(s.id);
  return {id:r.id,status:r.status,next_date:r.next_date,skip_date:r.skip_date};
}
async function generateSubscriptionDrafts(db,user,{date=today()}={}){
  if(user.role!=='owner')throw err('توليد طلبات الاشتراك للمالك فقط','FORBIDDEN');
  await ensureIdeaTables(db);
  const subs=await db.prepare(`SELECT * FROM idea_subscriptions WHERE org_id=? AND status='active'
    AND next_date<=? AND (skip_date IS NULL OR skip_date<>next_date)`).all(user.org_id,date);
  const drafts=[];
  for(const s of subs){
    const slot=`${s.next_date}T${s.slot_time}`;
    const ex=await db.prepare('SELECT id FROM idea_subscription_drafts WHERE subscription_id=? AND scheduled_slot=?').get(s.id,slot);
    if(!ex){const id=Number((await db.prepare(`INSERT INTO idea_subscription_drafts(org_id,subscription_id,branch_id,scheduled_slot,status,created_at,updated_at)
      VALUES(?,?,?,?,'draft',?,?)`).run(user.org_id,s.id,s.branch_id,slot,now(),now())).lastInsertRowid);
      drafts.push({draft_id:id,subscription_id:s.id,scheduled_slot:slot});}
    await db.prepare('UPDATE idea_subscriptions SET last_generated_date=?,next_date=?,updated_at=? WHERE id=?')
      .run(s.next_date,addDays(s.next_date,7),now(),s.id);
  }
  await audit(db,{orgId:user.org_id,userId:user.id,action:'ideas.subscription.generate',details:{date,drafts:drafts.length}});
  return {drafts,note:'مسودات طلب مجدول؛ لا طلب فعلي قبل اعتماد المالك لكل مسودة.'};
}
async function approveSubscriptionDraft(db,user,draftId){
  if(user.role!=='owner')throw err('اعتماد مسودة الاشتراك للمالك فقط','FORBIDDEN');
  await ensureIdeaTables(db);
  const d=await db.prepare('SELECT * FROM idea_subscription_drafts WHERE id=? AND org_id=?').get(Number(draftId),user.org_id);
  if(!d)throw err('مسودة غير موجودة','NOT_FOUND');
  if(d.order_id)return {ok:true,duplicate:true,order_id:d.order_id};
  const s=await db.prepare('SELECT * FROM idea_subscriptions WHERE id=?').get(d.subscription_id);
  const ops=require('./ops');
  const order=await ops.createOrder(db,{branch_id:s.branch_id,customer_name:s.customer_name||'مشترك أسبوعي',
    customer_phone:s.customer_phone,customer_address:s.address,
    fulfillment:s.address?'delivery':'pickup',scheduled_slot:d.scheduled_slot,
    items:[{product_id:s.product_id,qty:s.qty}],channel:'subscription',org_id:user.org_id,
    note:'طلب اشتراك بوكس أسبوعي باعتماد المالك'});
  await db.prepare("UPDATE idea_subscription_drafts SET status='approved',order_id=?,updated_at=? WHERE id=?")
    .run(order.id||null,now(),d.id);
  return {ok:true,order};
}
/* 2) occasion booking + lab reservation */
async function createOccasionBooking(db,orgId,p={}){
  await ensureIdeaTables(db);
  if(!validPhone(p.customer_phone))throw err('رقم جوال صحيح مطلوب');
  const guests=Number(p.guests); if(!Number.isInteger(guests)||guests<1)throw err('عدد الضيوف مطلوب');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(p.event_date||''))throw err('تاريخ المناسبة مطلوب');
  await branchProduct(db,orgId,p.branch_id,null);
  const comp=Array.isArray(p.composition)?p.composition.slice(0,30):[];
  let total=null;
  if(comp.length){total=0;for(const c of comp){
    const {p:prod}=await branchProduct(db,orgId,p.branch_id,c.product_id);
    if(prod.reference_price===null){total=null;break;}
    total+=prod.reference_price*Math.max(1,Number(c.qty||1));}
    if(total!==null)total=r2(total);}
  const cfg=await getConfig(db,orgId);
  const depositSar=cfg.occasion_deposit_pct!==null&&total!==null?r2(total*cfg.occasion_deposit_pct/100):null;
  const id=Number((await db.prepare(`INSERT INTO idea_occasion_bookings(org_id,branch_id,customer_name,customer_phone,guests,pieces_per_guest,composition_json,total_sar,event_date,event_time,status,deposit_pct,deposit_sar,deposit_status,note,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,'pending_confirmation',?,?,?,?,?,?)`).run(orgId,Number(p.branch_id),
    clean(p.customer_name,80),phoneOf(p.customer_phone),guests,
    p.pieces_per_guest==null?null:Number(p.pieces_per_guest),JSON.stringify(comp),total,
    p.event_date,clean(p.event_time,5),cfg.occasion_deposit_pct,depositSar,
    cfg.occasion_deposit_pct===null?'disabled':'awaiting_payment',clean(p.note,300),now(),now())).lastInsertRowid);
  return {id,status:'pending_confirmation',total_sar:total,deposit_pct:cfg.occasion_deposit_pct,
    deposit_sar:depositSar,deposit_status:cfg.occasion_deposit_pct===null?'disabled':'awaiting_payment',
    note:cfg.occasion_deposit_pct===null?'العربون موقوف حتى يعتمد المالك نسبة ويُفعّل الدفع؛ الحجز بانتظار تأكيد الفرع.':'العربون محسوب بنسبة معتمدة وبانتظار دفع مفعّل.'};
}
async function confirmOccasionBooking(db,user,id){
  if(user.role!=='owner')throw err('تأكيد حجز المناسبات للمالك فقط','FORBIDDEN');
  await ensureIdeaTables(db);
  const b=await db.prepare('SELECT * FROM idea_occasion_bookings WHERE id=? AND org_id=?').get(Number(id),user.org_id);
  if(!b)throw err('حجز غير موجود','NOT_FOUND');
  if(b.lab_reservation_id)return {ok:true,duplicate:true,lab_reservation_id:b.lab_reservation_id};
  const comp=parseJson(b.composition_json,[]);
  let labId=null;
  try{const code='OCC-'+crypto.randomBytes(3).toString('hex').toUpperCase();
    labId=Number((await db.prepare(`INSERT INTO factory_orders(org_id,branch_id,code,status,note,needed_date,created_by,created_at,updated_at)
      VALUES(?,?,?,'requested',?,?,?,?,?)`).run(user.org_id,b.branch_id,code,
      `حجز مناسبة ${b.guests} ضيفاً — حجز إنتاج معمل`,b.event_date,user.id,now(),now())).lastInsertRowid);
    for(const c of comp)await db.prepare(`INSERT INTO factory_order_items(factory_order_id,product_id,product_name,unit,qty_requested)
      SELECT ?,id,name,unit,? FROM products WHERE id=? AND org_id=?`)
      .run(labId,Math.max(1,Number(c.qty||1)),Number(c.product_id),user.org_id);
  }catch{labId=null;}
  await db.prepare("UPDATE idea_occasion_bookings SET status='confirmed',lab_reservation_id=?,updated_at=? WHERE id=?")
    .run(labId,now(),b.id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'ideas.occasion.confirm',entity:`occasion:${b.id}`,details:{labId}});
  return {ok:true,status:'confirmed',lab_reservation_id:labId,
    note:labId?'حُجز إنتاج المعمل بطلب معمل مرتبط بالمناسبة.':'تأكد الحجز؛ طلب المعمل يحتاج إنشاءً من تطبيق المعمل.'};
}
/* 3) corporate box */
async function createCompany(db,user,p={}){
  if(user.role!=='owner')throw err('حسابات الشركات للمالك فقط','FORBIDDEN');
  await ensureIdeaTables(db);
  if(!clean(p.name,120))throw err('اسم الشركة مطلوب');
  const limit=p.credit_limit_sar===''||p.credit_limit_sar==null?null:Number(p.credit_limit_sar);
  if(limit!==null&&(!Number.isFinite(limit)||limit<0))throw err('حد ائتمان غير صالح');
  const id=Number((await db.prepare(`INSERT INTO idea_companies(org_id,name,contact_name,contact_phone,branch_id,credit_limit_sar,status,note,created_by,created_at,updated_at)
    VALUES(?,?,?,?,?,?,'active',?,?,?,?)`).run(user.org_id,clean(p.name,120),clean(p.contact_name,80),
    p.contact_phone?phoneOf(p.contact_phone):null,p.branch_id?Number(p.branch_id):null,limit,
    clean(p.note,300),user.id,now(),now())).lastInsertRowid);
  return {id,credit_limit_sar:limit,note:limit===null?'بلا ائتمان افتراضي؛ الدفع عند كل طلب حتى يعتمد المالك حداً.':'حد ائتمان معتمد من المالك.'};
}
async function recordCompanyOrder(db,user,p={}){
  if(user.role!=='owner')throw err('تسجيل طلب شركة للمالك فقط','FORBIDDEN');
  await ensureIdeaTables(db);
  const co=await db.prepare('SELECT * FROM idea_companies WHERE id=? AND org_id=?').get(Number(p.company_id),user.org_id);
  if(!co)throw err('شركة غير موجودة','NOT_FOUND');
  let amount=p.amount_sar==null?null:Number(p.amount_sar);
  if(p.order_id){const o=await db.prepare('SELECT total_sar FROM orders WHERE id=? AND org_id=?').get(Number(p.order_id),user.org_id);
    if(!o)throw err('طلب غير موجود','NOT_FOUND'); if(amount===null)amount=Number(o.total_sar||0);}
  if(!Number.isFinite(amount)||amount<=0)throw err('قيمة طلب الشركة مطلوبة');
  const period=clean(p.period,7)||today().slice(0,7);
  const used=Number((await db.prepare(`SELECT COALESCE(SUM(amount_sar),0) s FROM idea_company_orders
    WHERE org_id=? AND company_id=? AND period=? AND status<>'void'`).get(user.org_id,co.id,period)).s);
  if(co.credit_limit_sar===null&&p.on_credit)throw err('لا ائتمان لهذه الشركة حتى يعتمد المالك حداً');
  if(co.credit_limit_sar!==null&&p.on_credit&&used+amount>Number(co.credit_limit_sar))
    throw err(`تجاوز حد الائتمان المعتمد ${co.credit_limit_sar} ر.س (المستخدم ${r2(used)})`);
  const id=Number((await db.prepare(`INSERT INTO idea_company_orders(org_id,company_id,order_id,amount_sar,period,status,note,created_by,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(user.org_id,co.id,p.order_id?Number(p.order_id):null,r2(amount),period,
    p.on_credit?'on_credit':'recorded',clean(p.note,200),user.id,now())).lastInsertRowid);
  return {id,period,amount_sar:r2(amount),period_total_sar:r2(used+amount),credit_limit_sar:co.credit_limit_sar};
}
async function companyStatement(db,user,companyId,period){
  if(user.role!=='owner')throw err('كشف الشركة للمالك فقط','FORBIDDEN');
  await ensureIdeaTables(db);
  const co=await db.prepare('SELECT * FROM idea_companies WHERE id=? AND org_id=?').get(Number(companyId),user.org_id);
  if(!co)throw err('شركة غير موجودة','NOT_FOUND');
  const per=period||today().slice(0,7);
  const rows=await db.prepare(`SELECT * FROM idea_company_orders WHERE org_id=? AND company_id=? AND period=? ORDER BY id`)
    .all(user.org_id,co.id,per);
  return {company:{id:co.id,name:co.name,credit_limit_sar:co.credit_limit_sar},period:per,
    orders:rows,total_sar:r2(rows.reduce((s,r)=>s+Number(r.amount_sar),0)),
    on_credit_sar:r2(rows.filter(r=>r.status==='on_credit').reduce((s,r)=>s+Number(r.amount_sar),0)),
    note:'فاتورة شهرية مجمعة للمراجعة؛ ليست فوترة ضريبية معتمدة ولا محاسبة خارجية.'};
}
/* 4) quiet hour */
async function quietHours(db,orgId,{branch_id=null}={}){
  const since=new Date(Date.now()-28*864e5).toISOString();
  const orders=await db.prepare(`SELECT branch_id,created_at FROM orders WHERE org_id=? AND created_at>=?
    AND status<>'cancelled'`).all(orgId,since);
  const branches=await db.prepare('SELECT id,name_ar,city FROM branches WHERE org_id=? ORDER BY id').all(orgId);
  const hourOf=ts=>Number(new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Riyadh',hour:'2-digit',hourCycle:'h23'}).format(new Date(ts)));
  return {branches:branches.filter(b=>!branch_id||b.id===Number(branch_id)).map(b=>{
    const rows=orders.filter(o=>o.branch_id===b.id); const byHour={};
    for(const o of rows){const h=hourOf(o.created_at);byHour[h]=(byHour[h]||0)+1;}
    const hours=Object.entries(byHour).map(([h,n])=>({hour:Number(h),orders_28d:n}))
      .sort((a,c)=>a.orders_28d-c.orders_28d);
    return {branch_id:b.id,branch:b.name_ar,city:b.city,orders_28d:rows.length,
      sufficient:rows.length>=20,quietest:hours.slice(0,3),busiest:hours.slice(-3).reverse(),
      note:rows.length>=20?'أهدأ ساعات فعلية آخر 28 يوماً':'بيانات غير كافية (أقل من 20 طلباً) فلا عرض مقترح'};}),
    basis:'طلبات فعلية آخر 28 يوماً بتوقيت الرياض'};
}
async function createQuietOffer(db,user,p={}){
  if(user.role!=='owner')throw err('عروض الساعة الهادئة للمالك فقط','FORBIDDEN');
  await ensureIdeaTables(db);
  const q=await quietHours(db,user.org_id,{branch_id:p.branch_id});
  const b=q.branches[0]; if(!b?.sufficient)throw err('بيانات غير كافية لعرض ساعة هادئة لهذا الفرع');
  const hour=p.hour_from==null?b.quietest[0].hour:Number(p.hour_from);
  const id=Number((await db.prepare(`INSERT INTO idea_quiet_offers(org_id,branch_id,hour_from,hour_to,kind,value,daily_cap,status,basis_json,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,'draft',?,?,?)`).run(user.org_id,b.branch_id,hour,(hour+1)%24,
    clean(p.kind,30)||'discount_pct',p.value===''||p.value==null?null:Number(p.value),
    p.daily_cap==null?null:Number(p.daily_cap),JSON.stringify({orders_28d:b.orders_28d,quietest:b.quietest}),now(),now())).lastInsertRowid);
  return {id,status:'draft',hour_from:hour,basis:b.quietest,
    note:'مسودة عرض؛ لا تفعيل قبل اعتماد المالك قيمة وحداً يومياً.'};
}
async function approveQuietOffer(db,user,id,p={}){
  if(user.role!=='owner')throw err('اعتماد عرض الساعة الهادئة للمالك فقط','FORBIDDEN');
  await ensureIdeaTables(db);
  const o=await db.prepare('SELECT * FROM idea_quiet_offers WHERE id=? AND org_id=?').get(Number(id),user.org_id);
  if(!o)throw err('عرض غير موجود','NOT_FOUND');
  const value=p.value==null?o.value:Number(p.value);
  const cap=p.daily_cap==null?o.daily_cap:Number(p.daily_cap);
  if(value===null||!Number.isFinite(value)||value<=0)throw err('اعتمد قيمة العرض أولاً؛ لا خصم مخترع');
  if(!cap||cap<1)throw err('اعتمد حداً يومياً للعرض');
  await db.prepare("UPDATE idea_quiet_offers SET status='approved',value=?,daily_cap=?,approved_by=?,updated_at=? WHERE id=?")
    .run(value,cap,user.id,now(),o.id);
  return {ok:true,status:'approved',value,daily_cap:cap,measure:'قارن طلبات ساعة العرض قبل/بعد من كشف الساعات الهادئة'};
}
/* 5) gift box */
async function createGift(db,orgId,p={}){
  await ensureIdeaTables(db);
  if(!validPhone(p.sender_phone)||!validPhone(p.recipient_phone))throw err('رقما المرسل والمستلم مطلوبان');
  const {p:prod}=await branchProduct(db,orgId,p.branch_id,p.product_id);
  const cfg=await getConfig(db,orgId);
  const qty=Math.max(1,Number(p.qty||1));
  const total=prod.reference_price===null?null:r2(prod.reference_price*qty);
  const code='GIFT-'+crypto.randomBytes(4).toString('hex').toUpperCase();
  const id=Number((await db.prepare(`INSERT INTO idea_gifts(org_id,branch_id,product_id,qty,code,sender_name,sender_phone,recipient_phone,message,status,payment_mode,total_sar,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,'awaiting_recipient',?,?,?,?)`).run(orgId,Number(p.branch_id),prod.id,qty,code,
    clean(p.sender_name,80),phoneOf(p.sender_phone),phoneOf(p.recipient_phone),clean(p.message,300),
    cfg.gift_payment_mode,total,now(),now())).lastInsertRowid);
  return {id,code,product:prod.name,total_sar:total,payment_mode:cfg.gift_payment_mode,
    share_text:`هدية بوكس من درة العنب 🎁 اختر موعدك وعنوانك برمز ${code}`,
    note:cfg.gift_payment_mode==='disabled'?'الدفع موقوف حتى يفعّله المالك أو يعتمد الدفع عند الاستلام؛ الرمز محفوظ.':'الدفع عند الاستلام بقاعدة المالك.'};
}
async function redeemGift(db,orgId,p={}){
  await ensureIdeaTables(db);
  const g=await db.prepare('SELECT * FROM idea_gifts WHERE org_id=? AND code=?').get(orgId,clean(p.code,30)||'');
  if(!g)throw err('رمز هدية غير موجود','NOT_FOUND');
  if(phoneOf(p.recipient_phone)!==g.recipient_phone)throw err('رقم المستلم لا يطابق الهدية','FORBIDDEN');
  if(g.status==='redeemed')return {ok:true,duplicate:true,status:g.status,chosen_slot:g.chosen_slot};
  if(!clean(p.chosen_slot,30)||!clean(p.chosen_address,200))throw err('اختر موعداً وعنواناً');
  await db.prepare("UPDATE idea_gifts SET status='redeemed',chosen_slot=?,chosen_address=?,updated_at=? WHERE id=?")
    .run(clean(p.chosen_slot,30),clean(p.chosen_address,200),now(),g.id);
  const prod=await db.prepare('SELECT name FROM products WHERE id=?').get(g.product_id);
  return {ok:true,status:'redeemed',product:prod?.name,qty:g.qty,message:g.message,
    chosen_slot:p.chosen_slot,payment_mode:g.payment_mode,
    note:'لا يظهر رقم المرسل للمستلم؛ الفرع يؤكد الطلب قبل التجهيز.'};
}
/* 6) forecast factors */
async function forecastFactors(db,user,{date=addDays(today(),1),weather=null}={}){
  if(user.role!=='owner')throw err('توقع العوامل للمالك فقط','FORBIDDEN');
  const cfg=await getConfig(db,user.org_id);
  const wd=weekdayOf(date);
  const since=new Date(Date.now()-35*864e5).toISOString();
  const items=await db.prepare(`SELECT oi.product_id,oi.product_name,oi.qty,o.created_at,o.branch_id
    FROM order_items oi JOIN orders o ON o.id=oi.order_id
    WHERE o.org_id=? AND o.created_at>=? AND o.status<>'cancelled'`).all(user.org_id,since);
  const sameDay=items.filter(i=>weekdayOf(String(i.created_at).slice(0,10))===wd);
  const days=new Set(sameDay.map(i=>String(i.created_at).slice(0,10))).size;
  const byProduct={};
  for(const i of sameDay){byProduct[i.product_id]=byProduct[i.product_id]||
    {product_id:i.product_id,product:i.product_name,qty:0};byProduct[i.product_id].qty+=Number(i.qty);}
  const scheduled=await db.prepare(`SELECT COUNT(*) n FROM orders WHERE org_id=? AND scheduled_slot LIKE ?`)
    .get(user.org_id,date+'%').catch(()=>({n:0}));
  const occasions=parseJson(cfg.occasions_json,[]);
  const occ=occasions.filter(o=>(typeof o==='string'?o:o.date)===date);
  const dom=Number(date.slice(8,10));
  return {date,weekday:wd,sample_same_weekday_days:days,
    sufficient:days>=2,
    suggested_production:days>=2?Object.values(byProduct).map(x=>({...x,
      avg_qty_same_weekday:r2(x.qty/days),basis:`${days} أيام ${['الأحد','الاثنين','الثلاثاء','الأربعاء','الخميس','الجمعة','السبت'][wd]} فعلية`}))
      .sort((a,b)=>b.avg_qty_same_weekday-a.avg_qty_same_weekday):[],
    scheduled_orders:Number(scheduled.n||0),
    factors:{
      weather:weather?{...weather,source:weather.source||'مصدر خارجي مدخل',kind:'تقدير خارجي'}
        :{status:'unavailable',note:'لا مصدر طقس مفعّل بمفتاح/ربط؛ لا أثر مخترع'},
      payday:cfg.payday_day===null?{status:'not_configured',note:'يوم الراتب غير مضبوط من المالك'}
        :{payday_day:cfg.payday_day,is_payday_window:Math.abs(dom-cfg.payday_day)<=2,
          kind:'قاعدة مالك تقديرية لا حقيقة مبيعات'},
      occasions:occ.length?occ:{status:'none',note:'لا مناسبة مدخلة لهذا التاريخ من المالك'}},
    note:days>=2?'اقتراح إنتاج باعتماد المالك؛ العوامل موسومة مصدراً/تقديراً.':'بيانات غير كافية: أقل من يومين مشابهين فلا كمية مخترعة.'};
}
/* 7) delivery surge/distance quote */
async function deliveryQuote(db,orgId,p={}){
  const s=await settings(db,orgId); const cfg=configFrom(s);
  const base=growth.quoteDelivery(s,{fulfillment:'delivery',zone:p.zone||null,
    near:p.near??null,subtotal:Number(p.subtotal||0),
    customer_lat:p.customer_lat??null,customer_lng:p.customer_lng??null,
    branch_lat:p.branch_lat??null,branch_lng:p.branch_lng??null,branch_city:p.branch_city||null});
  if(cfg.delivery_surge_min_sar===null||cfg.delivery_surge_max_sar===null)
    return {...base,surge_enabled:false,fee:base.fee,
      note:'رسم الزحمة/المسافة موقوف؛ الرسم الحالي المعتمد كما هو دون تغيير.'};
  const since=new Date(Date.now()-3600e3).toISOString();
  const recent=p.branch_id?Number((await db.prepare(`SELECT COUNT(*) n FROM orders
    WHERE org_id=? AND branch_id=? AND created_at>=? AND status<>'cancelled'`)
    .get(orgId,Number(p.branch_id),since)).n):0;
  const peak=cfg.delivery_peak_orders_per_hour!==null&&recent>=cfg.delivery_peak_orders_per_hour;
  const dist=base.distance_km||0;
  let fee=base.fee;
  if(base.fee>0&&(peak||dist>5))fee=Math.min(cfg.delivery_surge_max_sar,
    Math.max(cfg.delivery_surge_min_sar,r2(base.fee*(peak?1.5:1.2))));
  return {...base,surge_enabled:true,fee:r2(fee),base_fee:base.fee,recent_orders_hour:recent,peak,
    bounds:{min:cfg.delivery_surge_min_sar,max:cfg.delivery_surge_max_sar},
    note:'رسم ضمن حدي المالك المعتمدين؛ المجاني المعتمد (قريب/50+) لا يُلغى بالزحمة.'};
}
/* 8) neighborhood batching */
async function batchingCandidates(db,user){
  if(user.role!=='owner')throw err('تجميع الطلبات للمالك/الكاشير فقط','FORBIDDEN');
  await ensureIdeaTables(db);
  const cfg=await getConfig(db,user.org_id);
  const rows=await db.prepare(`SELECT id,code,branch_id,customer_neighborhood,total_sar,created_at
    FROM orders WHERE org_id=? AND fulfillment='delivery'
    AND status IN ('new','confirmed','preparing','ready') AND customer_neighborhood IS NOT NULL
    ORDER BY branch_id,customer_neighborhood,created_at`).all(user.org_id);
  const groups={};
  for(const r of rows){const k=`${r.branch_id}|${r.customer_neighborhood}`;
    groups[k]=groups[k]||{branch_id:r.branch_id,neighborhood:r.customer_neighborhood,orders:[]};
    groups[k].orders.push({id:r.id,code:r.code,total_sar:r.total_sar});}
  const candidates=Object.values(groups).filter(g=>g.orders.length>=2);
  return {enabled:cfg.batching_delay_minutes!==null&&cfg.batching_discount_sar!==null,
    delay_minutes:cfg.batching_delay_minutes,discount_sar:cfg.batching_discount_sar,candidates,
    note:cfg.batching_delay_minutes===null?'التجميع موقوف حتى يعتمد المالك التأخير والخصم؛ المرشحون للعرض فقط.':'بموافقة العميل فقط لكل طلب.'};
}
async function acceptBatching(db,orgId,p={}){
  await ensureIdeaTables(db);
  const cfg=await getConfig(db,orgId);
  if(cfg.batching_delay_minutes===null||cfg.batching_discount_sar===null)
    throw err('تجميع الحي موقوف حتى يعتمد المالك التأخير والخصم');
  const o=await db.prepare('SELECT * FROM orders WHERE id=? AND org_id=?').get(Number(p.order_id),orgId);
  if(!o)throw err('طلب غير موجود','NOT_FOUND');
  if(phoneOf(p.customer_phone)!==o.customer_phone)throw err('رقم الجوال لا يطابق الطلب','FORBIDDEN');
  await db.prepare(`INSERT INTO idea_batching_consents(org_id,order_id,phone,delay_minutes,discount_sar,status,created_at)
    VALUES(?,?,?,?,?,'accepted',?) ON CONFLICT(order_id) DO NOTHING`)
    .run(orgId,o.id,o.customer_phone,cfg.batching_delay_minutes,cfg.batching_discount_sar,now());
  return {ok:true,delay_minutes:cfg.batching_delay_minutes,discount_sar:cfg.batching_discount_sar,
    note:'سُجلت موافقة العميل؛ الخصم يطبقه الفرع عند الإسناد المجمع.'};
}
/* 9) cash leak pattern */
async function cashLeak(db,user,{days=14}={}){
  if(user.role!=='owner')throw err('كشف تسرب الكاش للمالك فقط','FORBIDDEN');
  const from=addDays(today(),-days);
  const branches=await db.prepare('SELECT id,name_ar,city FROM branches WHERE org_id=? ORDER BY id').all(user.org_id);
  const out=[];
  for(const b of branches){
    const delivered=await db.prepare(`SELECT substr(delivered_at,1,10) d,COALESCE(SUM(total_sar),0) s,COUNT(*) n
      FROM orders WHERE org_id=? AND branch_id=? AND status='delivered'
      AND substr(delivered_at,1,10)>=? GROUP BY d`).all(user.org_id,b.id,from).catch(()=>[]);
    const fin=await db.prepare(`SELECT date,cash_sales,card_sales,other_sales FROM day_financials
      WHERE org_id=? AND branch_id=? AND date>=?`).all(user.org_id,b.id,from).catch(()=>[]);
    const finBy=Object.fromEntries(fin.map(f=>[f.date,f]));
    const rows=delivered.filter(d=>finBy[d.d]).map(d=>{const f=finBy[d.d];
      const entered=r2(Number(f.cash_sales||0)+Number(f.card_sales||0)+Number(f.other_sales||0));
      return {date:d.d,delivered_sar:r2(d.s),entered_sar:entered,gap_sar:r2(Number(d.s)-entered),orders:Number(d.n)};});
    const negative=rows.filter(r=>r.gap_sar>20);
    out.push({branch_id:b.id,branch:b.name_ar,city:b.city,compared_days:rows.length,rows,
      pattern:negative.length>=3?'نمط متكرر يستحق مراجعة مالك':negative.length?'فرق يحتاج متابعة لا اتهام':'لا نمط ظاهر',
      alert:negative.length>=3});
  }
  return {days,branches:out,platform_note:'مقارنة مسلّم أدرى بإغلاق كاش/شبكة؛ مبيعات المنصات تُقارن عند ربطها وتوفرها فقط',
    note:'تنبيه نمط متكرر (3 أيام فأكثر بفرق >20 ر.س)؛ فرق واحد لا يتهم شخصاً.'};
}
/* 10) group purchasing */
async function createGroupBuy(db,user,p={}){
  if(user.role!=='owner')throw err('الشراء الجماعي للمالك فقط','FORBIDDEN');
  await ensureIdeaTables(db);
  const needs=Array.isArray(p.needs)?p.needs.slice(0,50):[];
  if(!needs.length)throw err('احتياجات المعامل مطلوبة');
  const labs=[...new Set(needs.map(n=>clean(n.lab,60)).filter(Boolean))];
  const id=Number((await db.prepare(`INSERT INTO idea_group_buys(org_id,title,needs_json,status,created_by,created_at,updated_at)
    VALUES(?,?,?,'draft',?,?,?)`).run(user.org_id,clean(p.title,120)||'شراء جماعي خامات',
    JSON.stringify(needs),user.id,now(),now())).lastInsertRowid);
  return {id,status:'draft',labs,needs_count:needs.length,
    note:'مسودة تجميع احتياج المعامل؛ لا إرسال لمورد دون اعتماد المالك.'};
}
async function addGroupQuote(db,user,p={}){
  if(user.role!=='owner')throw err('عروض الشراء الجماعي للمالك فقط','FORBIDDEN');
  await ensureIdeaTables(db);
  const g=await db.prepare('SELECT * FROM idea_group_buys WHERE id=? AND org_id=?').get(Number(p.group_buy_id),user.org_id);
  if(!g)throw err('طلب شراء جماعي غير موجود','NOT_FOUND');
  if(!clean(p.supplier,80))throw err('المورد مطلوب');
  const id=Number((await db.prepare(`INSERT INTO idea_group_quotes(org_id,group_buy_id,supplier,total_sar,delivery_days,note,status,created_at)
    VALUES(?,?,?,?,?,?,'recorded',?)`).run(user.org_id,g.id,clean(p.supplier,80),
    p.total_sar==null?null:Number(p.total_sar),p.delivery_days==null?null:Number(p.delivery_days),
    clean(p.note,200),now())).lastInsertRowid);
  const quotes=await db.prepare('SELECT * FROM idea_group_quotes WHERE group_buy_id=? ORDER BY total_sar IS NULL,total_sar').all(g.id);
  return {id,quotes,best:quotes.find(q=>q.total_sar!==null)||null,
    note:'مقارنة سعر/توصيل للمراجعة؛ الاعتماد والطلب بيد المالك.'};
}
async function approveGroupBuy(db,user,id,p={}){
  if(user.role!=='owner')throw err('اعتماد الشراء الجماعي للمالك فقط','FORBIDDEN');
  await ensureIdeaTables(db);
  const g=await db.prepare('SELECT * FROM idea_group_buys WHERE id=? AND org_id=?').get(Number(id),user.org_id);
  if(!g)throw err('طلب شراء جماعي غير موجود','NOT_FOUND');
  await db.prepare("UPDATE idea_group_buys SET status='approved',updated_at=? WHERE id=?").run(now(),g.id);
  if(p.quote_id)await db.prepare("UPDATE idea_group_quotes SET status='selected' WHERE id=? AND group_buy_id=?")
    .run(Number(p.quote_id),g.id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'ideas.group_buy.approve',entity:`group_buy:${g.id}`,details:p});
  return {ok:true,status:'approved',note:'اعتمد داخلياً؛ إرسال الطلب للمورد خطوة مالك منفصلة.'};
}
/* 11) taste profile */
async function saveTaste(db,orgId,p={}){
  await ensureIdeaTables(db);
  if(!validPhone(p.phone))throw err('رقم جوال صحيح مطلوب');
  if(p.consent!==true)throw err('حفظ الذوق يحتاج موافقتك الصريحة');
  const phone=phoneOf(p.phone);
  await db.prepare(`INSERT INTO idea_taste_profiles(org_id,phone,style,heat,notes,preferred_time,consent,created_at,updated_at)
    VALUES(?,?,?,?,?,?,1,?,?) ON CONFLICT(org_id,phone) DO UPDATE SET style=excluded.style,
    heat=excluded.heat,notes=excluded.notes,preferred_time=excluded.preferred_time,consent=1,updated_at=excluded.updated_at`)
    .run(orgId,phone,clean(p.style,40),clean(p.heat,40),clean(p.notes,200),clean(p.preferred_time,20),now(),now());
  return {ok:true,style:clean(p.style,40),heat:clean(p.heat,40),
    apply_note:'يطبق على إعادة الطلب كملاحظة ذوق قابلة للتعديل/الحذف.'};
}
async function getTaste(db,orgId,phone){
  await ensureIdeaTables(db);
  const r=await db.prepare('SELECT style,heat,notes,preferred_time,consent FROM idea_taste_profiles WHERE org_id=? AND phone=?')
    .get(orgId,phoneOf(phone));
  return r||{consent:0,note:'لا ذوق محفوظ لهذا الرقم'};
}
async function deleteTaste(db,orgId,phone){
  await ensureIdeaTables(db);
  await db.prepare('DELETE FROM idea_taste_profiles WHERE org_id=? AND phone=?').run(orgId,phoneOf(phone));
  return {ok:true,deleted:true};
}
/* 12) item rating + batch link */
async function rateItem(db,orgId,p={}){
  await ensureIdeaTables(db);
  const rating=Number(p.rating); if(!Number.isInteger(rating)||rating<1||rating>5)throw err('تقييم 1–5');
  const prod=await db.prepare('SELECT id,name FROM products WHERE id=? AND org_id=?').get(Number(p.product_id),orgId);
  if(!prod)throw err('صنف غير معروف');
  let batchCode=clean(p.batch_code,60),branchId=p.branch_id?Number(p.branch_id):null;
  if(p.order_id){const o=await db.prepare('SELECT branch_id FROM orders WHERE id=? AND org_id=?').get(Number(p.order_id),orgId);
    if(o)branchId=o.branch_id;
    if(!batchCode){try{const ev=await db.prepare(`SELECT m.batch_code FROM field_batch_events e
      JOIN field_batch_meta m ON m.batch_id=e.batch_id WHERE e.org_id=? AND e.order_id=? LIMIT 1`)
      .get(orgId,Number(p.order_id)); batchCode=ev?.batch_code||null;}catch{}}}
  const id=Number((await db.prepare(`INSERT INTO idea_item_ratings(org_id,order_id,product_id,branch_id,rating,reason,batch_code,phone,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(orgId,p.order_id?Number(p.order_id):null,prod.id,branchId,rating,
    clean(p.reason,60),batchCode,p.phone?phoneOf(p.phone):null,now())).lastInsertRowid);
  return {id,product:prod.name,rating,batch_code:batchCode,
    note:batchCode?'رُبط التقييم بدفعة المعمل.':'لا تخصيص دفعة متوفر لهذا الطلب فلم يُخترع ربط.'};
}
async function itemRatingSummary(db,user){
  if(user.role!=='owner')throw err('ملخص تقييم الأصناف للمالك فقط','FORBIDDEN');
  await ensureIdeaTables(db);
  const rows=await db.prepare(`SELECT r.product_id,p.name product,COUNT(*) n,AVG(r.rating) avg_rating,
    SUM(CASE WHEN r.rating<=2 THEN 1 ELSE 0 END) low FROM idea_item_ratings r
    JOIN products p ON p.id=r.product_id WHERE r.org_id=? GROUP BY r.product_id,p.name ORDER BY avg_rating`)
    .all(user.org_id);
  const reasons=await db.prepare(`SELECT reason,COUNT(*) n FROM idea_item_ratings
    WHERE org_id=? AND reason IS NOT NULL GROUP BY reason ORDER BY n DESC`).all(user.org_id);
  return {items:rows.map(r=>({...r,n:Number(r.n),low:Number(r.low||0),avg_rating:r2(r.avg_rating)})),
    reasons:reasons.map(r=>({reason:r.reason,n:Number(r.n)}))};
}
/* 13) instant replacement */
async function createCompensation(db,user,p={}){
  if(!['owner','branch_manager','branch_supervisor'].includes(user.role))
    throw err('تعويض الخطأ للمشرف/المالك فقط','FORBIDDEN');
  await ensureIdeaTables(db);
  if(!clean(p.reason,200))throw err('سبب الخطأ مطلوب');
  const id=Number((await db.prepare(`INSERT INTO idea_compensations(org_id,order_id,branch_id,kind,product_id,qty,value_sar,reason,status,created_by,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?, 'draft',?,?,?)`).run(user.org_id,p.order_id?Number(p.order_id):null,
    p.branch_id?Number(p.branch_id):null,clean(p.kind,30)||'replacement',
    p.product_id?Number(p.product_id):null,p.qty==null?null:Number(p.qty),
    p.value_sar===''||p.value_sar==null?null:Number(p.value_sar),clean(p.reason,200),user.id,now(),now())).lastInsertRowid);
  return {id,status:'draft',note:'مسودة تعويض/إعادة صنف؛ لا قيمة أو تنفيذ قبل اعتماد مالك/مشرف مخوّل.'};
}
async function approveCompensation(db,user,id,p={}){
  if(user.role!=='owner')throw err('اعتماد التعويض للمالك فقط','FORBIDDEN');
  await ensureIdeaTables(db);
  const c=await db.prepare('SELECT * FROM idea_compensations WHERE id=? AND org_id=?').get(Number(id),user.org_id);
  if(!c)throw err('تعويض غير موجود','NOT_FOUND');
  const value=p.value_sar==null?c.value_sar:Number(p.value_sar);
  await db.prepare("UPDATE idea_compensations SET status='approved',value_sar=?,approved_by=?,updated_at=? WHERE id=?")
    .run(value,user.id,now(),c.id);
  const total=Number((await db.prepare(`SELECT COALESCE(SUM(value_sar),0) s FROM idea_compensations
    WHERE org_id=? AND status='approved'`).get(user.org_id)).s);
  return {ok:true,status:'approved',value_sar:value,approved_errors_cost_sar:r2(total)};
}
/* 14) 14-day restaurant trial workspace (draft only) */
function parseLines(v,fields){if(Array.isArray(v))return v.slice(0,200);
  return String(v||'').split('\n').map(l=>l.trim()).filter(Boolean).slice(0,200).map(l=>{
    const parts=l.split(/[،,|]/).map(x=>x.trim());const o={};
    fields.forEach((f,i)=>o[f]=parts[i]||null);return o;});}
async function createTrial(db,user,p={}){
  if(user.role!=='owner')throw err('نسخة المطعم التجريبية للمالك فقط','FORBIDDEN');
  await ensureIdeaTables(db);
  if(!clean(p.restaurant_name,120))throw err('اسم المطعم مطلوب');
  const menu=parseLines(p.menu,['name','price','category']);
  const branches=parseLines(p.branches,['name','city']);
  const couriers=parseLines(p.couriers,['name','phone']);
  const missing=[]; if(!menu.length)missing.push('منيو'); if(!branches.length)missing.push('فروع');
  if(!couriers.length)missing.push('مناديب');
  const report={menu_items:menu.length,branches:branches.length,couriers:couriers.length,missing,
    value:'تقرير قيمة مسودة: جاهزية بيانات المطعم للتجربة دون حسابات حقيقية أو أسعار مخترعة',
    limits:'14 يوماً، بيانات مسودة معزولة، لا نشر متجر ولا دخول حقيقي قبل اعتماد واتفاق'};
  const id=Number((await db.prepare(`INSERT INTO idea_trials(org_id,restaurant_name,contact_phone,menu_json,branches_json,couriers_json,status,trial_days,report_json,created_by,created_at,updated_at)
    VALUES(?,?,?,?,?,?,'draft',14,?,?,?,?)`).run(user.org_id,clean(p.restaurant_name,120),
    p.contact_phone?phoneOf(p.contact_phone):null,JSON.stringify(menu),JSON.stringify(branches),
    JSON.stringify(couriers),JSON.stringify(report),user.id,now(),now())).lastInsertRowid);
  return {id,status:'draft',trial_days:14,report};
}
async function startTrial(db,user,id){
  if(user.role!=='owner')throw err('بدء التجربة للمالك فقط','FORBIDDEN');
  await ensureIdeaTables(db);
  const t=await db.prepare('SELECT * FROM idea_trials WHERE id=? AND org_id=?').get(Number(id),user.org_id);
  if(!t)throw err('تجربة غير موجودة','NOT_FOUND');
  const start=today(),end=addDays(start,14);
  await db.prepare("UPDATE idea_trials SET status='trial_draft_active',starts_at=?,ends_at=?,updated_at=? WHERE id=?")
    .run(start,end,now(),t.id);
  return {ok:true,status:'trial_draft_active',starts_at:start,ends_at:end,
    note:'تجربة مسودة معزولة 14 يوماً؛ لا حسابات دخول حقيقية أنشئت.'};
}
/* 15) add-ons marketplace */
async function marketplace(db,orgId,env=process.env){
  const s=await settings(db,orgId);
  const has=k=>!!(env[k]&&String(env[k]).trim());
  const items=[
    {code:'payment',name:'دفع مدى/Apple Pay',needs:'مفاتيح Moyasar/Stripe واعتماد رسوم وWebhook',
     status:has('MOYASAR_SECRET_KEY')||has('STRIPE_SECRET_KEY')?'keys_present_needs_approval':'disabled_no_keys'},
    {code:'whatsapp',name:'واتساب أعمال رسمي',needs:'حساب Telnyx وتحقق كتابي ومفاتيح وقوالب معتمدة',
     status:has('TELNYX_API_KEY')?'keys_present_needs_approval':'disabled_no_keys'},
    {code:'otp',name:'OTP جوال',needs:'قناة واتساب رسمية أو SMS مفعلة',
     status:has('TELNYX_API_KEY')?'needs_channel_activation':'disabled_no_channel'},
    {code:'accounting',name:'محاسبة/فوترة معتمدة لعملاء جدد',needs:'اعتماد مزود وبيانات اعتماد؛ محظورة لدرة العنب بقرار مالك',
     status:'disabled_by_policy_for_durat'},
    {code:'delivery_platforms',name:'منصات توصيل',needs:'اتفاق كل منصة وربط API/مزامنة معتمد',
     status:'disabled_no_agreement'},
    {code:'vision_invoice',name:'قراءة فاتورة بالرؤية',needs:'نموذج رؤية مفعّل ومفتاحه',
     status:has('ADRA_AI_API_KEY')?'key_present_needs_vision_check':'disabled_no_key'},
    {code:'ai',name:'ذكاء سحابي',needs:'مفتاح مزود في adra-api',
     status:has('ADRA_AI_API_KEY')?'key_present':'deterministic_fallback'},
  ];
  return {items,note:'كتالوج حالة فقط؛ لا شراء أو تفعيل زائف من السوق، وكل إضافة بمفاتيح واعتماد مالك.'};
}
/* owner board: all 15 at a glance */
async function board(db,user,env=process.env){
  if(user.role!=='owner')throw err('لوحة أفكار أدرى للمالك فقط','FORBIDDEN');
  await ensureIdeaTables(db);
  const count=async t=>Number((await db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE org_id=?`).get(user.org_id)).n);
  const [cfg,subs,bookings,companies,offers,gifts,ratings,comps,groups,trials,quiet,leak,batch,market]=await Promise.all([
    getConfig(db,user.org_id),count('idea_subscriptions'),count('idea_occasion_bookings'),
    count('idea_companies'),count('idea_quiet_offers'),count('idea_gifts'),
    itemRatingSummary(db,user),count('idea_compensations'),count('idea_group_buys'),
    count('idea_trials'),quietHours(db,user.org_id),cashLeak(db,user),
    batchingCandidates(db,user),marketplace(db,user.org_id,env)]);
  const lists={};
  for(const[t,k]of[['idea_subscriptions','subscriptions'],['idea_occasion_bookings','bookings'],
    ['idea_companies','companies'],['idea_quiet_offers','quiet_offers'],['idea_gifts','gifts'],
    ['idea_compensations','compensations'],['idea_group_buys','group_buys'],['idea_trials','trials'],
    ['idea_subscription_drafts','subscription_drafts']])
    lists[k]=await db.prepare(`SELECT * FROM ${t} WHERE org_id=? ORDER BY id DESC LIMIT 20`).all(user.org_id);
  return {config:cfg,counts:{subscriptions:subs,bookings,companies,quiet_offers:offers,gifts,
    compensations:comps,group_buys:groups,trials},lists,ratings,quiet,cash_leak:leak,
    batching:batch,marketplace:market};
}
module.exports={ensureIdeaTables,getConfig,setConfig,createSubscription,manageSubscription,
  generateSubscriptionDrafts,approveSubscriptionDraft,createOccasionBooking,confirmOccasionBooking,
  createCompany,recordCompanyOrder,companyStatement,quietHours,createQuietOffer,approveQuietOffer,
  createGift,redeemGift,forecastFactors,deliveryQuote,batchingCandidates,acceptBatching,cashLeak,
  createGroupBuy,addGroupQuote,approveGroupBuy,saveTaste,getTaste,deleteTaste,rateItem,
  itemRatingSummary,createCompensation,approveCompensation,createTrial,startTrial,marketplace,board};
