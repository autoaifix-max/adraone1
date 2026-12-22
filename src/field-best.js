'use strict';
/** أفضل ما في المجال (2026-12-22): طبقة فوق الموجود لا تكرار له.
 * 1 تشغيل جزئي 2 منتجات فوق الطي(واجهة+كتالوج) 3 فاتورة مورد بالتصوير
 * 4 جدولة عمالة بذروة 5 مسار بمواعيد وعد+إثبات صورة 6 دفعة QR/FEFO/استدعاء
 * 7 نسخ/استعادة معزولة+صحة مالك 8 حد ثقة أكثر مبيعاً+QR فرع ومصدر طلب.
 * قواعد فرح المؤقتة في settings وقابلة للتغيير من لوحة المالك:
 *  field_partial_mode=warn|block (افتراضي warn آمن لا يعطّل بيعاً قائماً)
 *  field_best_min_orders=5, field_promise_warn_minutes=15,
 *  field_proof_photo_threshold_sar='' (موقوف حتى يضبط المالك قيمة) */
const crypto=require('node:crypto');
const {now}=require('./db'); const {audit}=require('./audit');
const err=(m,c='VALIDATION')=>{const e=new Error(m);e.code=c;return e;};
const r2=n=>Math.round(Number(n||0)*100)/100;
const clean=(v,m=300)=>v==null?null:(String(v).trim().slice(0,m)||null);
const parseJson=(v,f)=>{try{const x=JSON.parse(v||'');return x??f;}catch{return f;}};
const today=()=>new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Riyadh'});

async function ensureFieldTables(db){
  const pg=db.engine==='postgres'; const ID=pg?'BIGSERIAL PRIMARY KEY':'INTEGER PRIMARY KEY';
  const INT=pg?'BIGINT':'INTEGER'; const NUM=pg?'DOUBLE PRECISION':'REAL'; const BLOB=pg?'BYTEA':'BLOB';
  await db.exec(`
  CREATE TABLE IF NOT EXISTS field_batch_meta(id ${ID},org_id ${INT} NOT NULL,batch_id ${INT} NOT NULL UNIQUE,
    batch_code TEXT UNIQUE NOT NULL,qr_payload TEXT NOT NULL,expires_at TEXT,
    raw_lots_json TEXT NOT NULL DEFAULT '[]',cost_sar ${NUM},waste_qty ${NUM},yield_qty ${NUM},
    recalled ${INT} NOT NULL DEFAULT 0,recall_reason TEXT,recalled_by ${INT},recalled_at TEXT,
    created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS field_batch_events(id ${ID},org_id ${INT} NOT NULL,batch_id ${INT} NOT NULL,
    branch_id ${INT},order_id ${INT},kind TEXT NOT NULL,note TEXT,created_by ${INT},created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS field_health_events(id ${ID},org_id ${INT},kind TEXT NOT NULL,
    detail TEXT,ms ${NUM},created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS field_backup_runs(id ${ID},org_id ${INT} NOT NULL,kind TEXT NOT NULL,
    status TEXT NOT NULL,detail TEXT,created_by ${INT},created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS field_order_sources(id ${ID},org_id ${INT} NOT NULL,order_id ${INT} NOT NULL UNIQUE,
    branch_id ${INT},source TEXT NOT NULL,created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_field_health ON field_health_events(org_id,created_at);
  CREATE INDEX IF NOT EXISTS idx_field_batch_events ON field_batch_events(org_id,batch_id);`);
  return true;
}
async function settings(db,orgId){
  const rows=await db.prepare('SELECT key,value FROM settings WHERE org_id=?').all(orgId).catch(()=>[]);
  return Object.fromEntries(rows.map(r=>[r.key,r.value]));
}
function configFrom(s){
  const num=(v,d)=>v===undefined||v===null||v===''||!Number.isFinite(Number(v))?d:Number(v);
  return {
    partial_mode:['warn','block','off'].includes(s.field_partial_mode)?s.field_partial_mode:'warn',
    partial_mode_label:'قاعدة فرح المؤقتة: warn تحذير فقط (افتراضي آمن)؛ block يعطّل طلب فرع بلا بداية يوم/مندوب؛ تتغير من لوحة المالك ← أفضل المجال',
    best_min_orders:Math.max(1,num(s.field_best_min_orders,5)),
    best_min_label:'قاعدة فرح المؤقتة: لا شارة الأكثر مبيعاً قبل 5 طلبات خلال 28 يوماً؛ تتغير من لوحة المالك',
    promise_warn_minutes:Math.max(1,num(s.field_promise_warn_minutes,15)),
    promise_warn_label:'قاعدة فرح المؤقتة: تنبيه قبل كسر موعد الوعد بـ15 دقيقة؛ تتغير من لوحة المالك',
    proof_photo_threshold_sar:(s.field_proof_photo_threshold_sar===''||s.field_proof_photo_threshold_sar==null)?null:num(s.field_proof_photo_threshold_sar,null),
    proof_label:'إثبات صورة إلزامي موقوف حتى يضبط المالك قيمة حدّاً؛ لا مبلغ مخترع',
    backup_schedule:s.field_backup_schedule||'يومياً 03:00 Asia/Riyadh — حالة وتذكير؛ نسخ Neon PITR من لوحة Neon، ونسخة منطقية معزولة من هنا',
  };
}
async function getConfig(db,orgId){return configFrom(await settings(db,orgId));}
async function setConfig(db,user,p={}){
  if(user.role!=='owner')throw err('إعدادات أفضل المجال للمالك فقط','FORBIDDEN');
  const map={partial_mode:'field_partial_mode',best_min_orders:'field_best_min_orders',
    promise_warn_minutes:'field_promise_warn_minutes',
    proof_photo_threshold_sar:'field_proof_photo_threshold_sar',backup_schedule:'field_backup_schedule'};
  for(const[k,key]of Object.entries(map))if(p[k]!==undefined){
    let v=p[k]; if(k==='partial_mode'&&!['warn','block','off'].includes(v))throw err('وضع التشغيل الجزئي: warn أو block أو off');
    if(['best_min_orders','promise_warn_minutes'].includes(k)){v=Number(v);if(!Number.isFinite(v)||v<1)throw err('قيمة موجبة مطلوبة');}
    if(k==='proof_photo_threshold_sar'&&v!==''&&v!==null){v=Number(v);if(!Number.isFinite(v)||v<0)throw err('حد إثبات الصورة قيمة غير سالبة أو فارغ للإيقاف');}
    await db.prepare('INSERT INTO settings(org_id,key,value) VALUES(?,?,?) ON CONFLICT(org_id,key) DO UPDATE SET value=excluded.value')
      .run(user.org_id,key,v===null?'':String(v));
  }
  await audit(db,{orgId:user.org_id,userId:user.id,action:'field.config',details:p});
  return getConfig(db,user.org_id);
}
/* 1) partial operation gate */
async function branchGate(db,orgId,branchId,{date=today(),fulfillment='delivery'}={}){
  const cfg=await getConfig(db,orgId);
  const day=await db.prepare('SELECT status FROM branch_days WHERE org_id=? AND branch_id=? AND date=?').get(orgId,branchId,date).catch(()=>null);
  const dayStatus=day?.status||'not_started';
  const profiles=await db.prepare("SELECT branch_ids_json,status,active FROM courier_profiles WHERE org_id=? AND active=1 AND status<>'unavailable'").all(orgId).catch(()=>[]);
  const profCount=profiles.filter(p=>parseJson(p.branch_ids_json,[]).map(Number).includes(Number(branchId))).length;
  const users=await db.prepare(`SELECT COUNT(*) n FROM users u JOIN user_branches ub ON ub.user_id=u.id
    WHERE u.org_id=? AND u.role='courier' AND COALESCE(u.active,1)=1 AND COALESCE(u.courier_status,'available')<>'unavailable' AND ub.branch_id=?`)
    .get(orgId,branchId).catch(()=>({n:0}));
  const couriers=profCount+Number(users.n||0);
  const reasons=[];
  if(dayStatus==='not_started')reasons.push('بداية يوم الفرع غير مدخلة');
  if(dayStatus==='closed')reasons.push('يوم الفرع مغلق');
  if(fulfillment==='delivery'&&couriers===0)reasons.push('لا مندوب متاح مرتبط بالفرع');
  const blocked=cfg.partial_mode==='block'&&reasons.length>0;
  return {mode:cfg.partial_mode,day_status:dayStatus,day_entered:dayStatus!=='not_started',
    couriers_available:couriers,allowed:!blocked,blocked,reasons,
    customer_reason:blocked?`الطلب غير متاح الآن من هذا الفرع: ${reasons.join('، ')}. اختر فرعاً آخر.`:
      reasons.length?`تنبيه تشغيلي: ${reasons.join('، ')} — الطلب مقبول وسيؤكده الفرع.`:'الفرع جاهز',
    owner_override:'المالك يغيّر الوضع من لوحة المالك ← أفضل المجال (warn/block/off)؛ الاستثناء مسجل بالتدقيق'};
}
/* 3) supplier invoice photo */
async function createInvoiceDraft(db,user,p={}){
  await ensureFieldTables(db);
  const rows=Array.isArray(p.rows)?p.rows.slice(0,100).map(r=>({ingredient:clean(r.ingredient,80),
    qty:Number(r.qty||0),unit:clean(r.unit,20)||'كجم',
    unit_cost:r.unit_cost===''||r.unit_cost==null?null:Number(r.unit_cost)}))
    .filter(r=>r.ingredient):[];
  let data=null,mime=null,filename=null;
  if(p.content_base64){data=Buffer.from(String(p.content_base64),'base64');
    if(data.length>6*1024*1024)throw err('ملف الفاتورة أكبر من 6MB','TOO_LARGE');
    mime=clean(p.mime,80)||'application/octet-stream';filename=clean(p.filename,160)||'invoice';}
  if(!data&&!rows.length)throw err('ارفع صورة/ملف الفاتورة أو أدخل بنوداً يدوياً');
  const status=rows.length?'draft_review':'needs_manual_entry';
  const note=data?(rows.length?'أصل الفاتورة محفوظ والبنود مسودة للمراجعة؛ لا قراءة آلية مدعاة بلا نموذج رؤية مفعّل.':
    'أصل الفاتورة محفوظ؛ أدخل البنود يدوياً للمراجعة — لا نموذج رؤية مفعّل فلا قراءة آلية مدعاة.'):'بنود يدوية للمراجعة.';
  const id=Number((await db.prepare(`INSERT INTO supplier_invoices(org_id,branch_id,supplier,invoice_no,status,source_type,rows_json,missing_json,note,created_by,created_at,updated_at,filename,mime,data,total_sar)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(user.org_id,p.branch_id?Number(p.branch_id):null,
    clean(p.supplier,80),clean(p.invoice_no,60),status,data?'photo':'manual',JSON.stringify(rows),
    JSON.stringify(rows.filter(r=>r.unit_cost==null).map(r=>`تكلفة غير مذكورة: ${r.ingredient}`)),
    note,user.id,now(),now(),filename,mime,data,p.total_sar==null||p.total_sar===''?null:Number(p.total_sar))).lastInsertRowid);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'field.invoice.draft',entity:`supplier_invoice:${id}`,details:{rows:rows.length,has_file:!!data}});
  return {id,status,rows,note,has_file:!!data,vision_activated:false};
}
async function listInvoices(db,orgId){
  const rows=await db.prepare(`SELECT id,branch_id,supplier,invoice_no,status,source_type,rows_json,missing_json,note,filename,total_sar,created_at
    FROM supplier_invoices WHERE org_id=? ORDER BY id DESC LIMIT 50`).all(orgId);
  return {rows:rows.map(r=>({...r,rows:parseJson(r.rows_json,[]),missing:parseJson(r.missing_json,[])}))};
}
async function approveInvoice(db,user,id,p={}){
  if(user.role!=='owner')throw err('اعتماد فاتورة المورد وتحديث التكلفة للمالك فقط','FORBIDDEN');
  const inv=await db.prepare('SELECT * FROM supplier_invoices WHERE id=? AND org_id=?').get(Number(id),user.org_id);
  if(!inv)throw err('فاتورة غير موجودة','NOT_FOUND');
  if(inv.status==='applied')return {ok:true,duplicate:true,note:'طُبقت سابقاً ولم تُكرر'};
  const rows=Array.isArray(p.rows)&&p.rows.length?p.rows:parseJson(inv.rows_json,[]);
  if(!rows.length)throw err('أدخل بنود الفاتورة وراجعها قبل الاعتماد');
  const changes=[];
  for(const r of rows){
    const name=clean(r.ingredient,80); if(!name)continue;
    const old=await db.prepare('SELECT * FROM ingredients WHERE org_id=? AND name=?').get(user.org_id,name);
    const cost=r.unit_cost===''||r.unit_cost==null?null:Number(r.unit_cost);
    if(old){ if(cost!==null&&old.unit_cost!==null&&Number(old.unit_cost)!==cost)
        changes.push({ingredient:name,old_cost:Number(old.unit_cost),new_cost:cost,
          change_pct:old.unit_cost?r2((cost-old.unit_cost)/old.unit_cost*100):null});
      await db.prepare('UPDATE ingredients SET unit_cost=COALESCE(?,unit_cost),supplier=COALESCE(?,supplier),updated_at=? WHERE id=?')
        .run(cost,inv.supplier,now(),old.id);
    }else await db.prepare(`INSERT INTO ingredients(org_id,name,unit,unit_cost,supplier,active,created_at,updated_at)
      VALUES(?,?,?,?,?,1,?,?)`).run(user.org_id,name,clean(r.unit,20)||'كجم',cost,inv.supplier,now(),now());
  }
  await db.prepare("UPDATE supplier_invoices SET status='applied',rows_json=?,updated_at=? WHERE id=?")
    .run(JSON.stringify(rows),now(),inv.id);
  for(const c of changes)await db.prepare(`INSERT INTO alerts(org_id,branch_id,kind,level,title,details,dedupe_key,status,created_at)
    VALUES(?,?, 'supplier_price_change',2,?,?,?,'open',?) ON CONFLICT(dedupe_key) DO NOTHING`)
    .run(user.org_id,inv.branch_id,`تغير سعر خامة: ${c.ingredient}`,
      `${c.old_cost} ← ${c.new_cost} ر.س (${c.change_pct??'—'}%) من فاتورة ${inv.invoice_no||inv.id}`,
      `price:${inv.id}:${c.ingredient}`,now()).catch(()=>{});
  await audit(db,{orgId:user.org_id,userId:user.id,action:'field.invoice.approve',entity:`supplier_invoice:${inv.id}`,details:{changes}});
  return {ok:true,applied_rows:rows.length,price_changes:changes,
    note:changes.length?'حُدثت التكاليف بعد اعتمادك وسُجل تنبيه تغير سعر.':'حُدثت التكاليف بعد اعتمادك؛ لا تغير سعر مكتشف.'};
}
/* 4) labor peak plan */
async function laborPlan(db,orgId,{branch_id=null}={}){
  const since=new Date(Date.now()-28*864e5).toISOString();
  const where=branch_id?'AND branch_id=?':''; const args=branch_id?[orgId,Number(branch_id),since]:[orgId,since];
  const orders=await db.prepare(`SELECT branch_id,created_at,total_sar,fulfillment FROM orders
    WHERE org_id=? ${where} AND created_at>=? AND status<>'cancelled'`).all(...args);
  const branches=await db.prepare('SELECT id,name_ar,city FROM branches WHERE org_id=? ORDER BY id').all(orgId);
  const shifts=await db.prepare(`SELECT branch_id,hourly_cost,start_time,end_time,status FROM labor_shifts
    WHERE org_id=? AND shift_date>=?`).all(orgId,since.slice(0,10)).catch(()=>[]);
  const hourOf=ts=>Number(new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Riyadh',hour:'2-digit',hourCycle:'h23'}).format(new Date(ts)));
  const out=branches.filter(b=>!branch_id||b.id===Number(branch_id)).map(b=>{
    const rows=orders.filter(o=>o.branch_id===b.id);
    const byHour={}; for(const o of rows){const h=hourOf(o.created_at);byHour[h]=(byHour[h]||0)+1;}
    const peak=Object.entries(byHour).map(([h,n])=>({hour:Number(h),orders_28d:n}))
      .sort((a,b2)=>b2.orders_28d-a.orders_28d).slice(0,4);
    const bShifts=shifts.filter(s=>s.branch_id===b.id);
    const costKnown=bShifts.length>0&&bShifts.every(s=>s.hourly_cost!=null);
    const mins=t=>Number(String(t).slice(0,2))*60+Number(String(t).slice(3,5));
    const cost=costKnown?r2(bShifts.reduce((a,s)=>a+Math.max(0,mins(s.end_time)-mins(s.start_time))/60*Number(s.hourly_cost),0)):null;
    return {branch_id:b.id,branch:b.name_ar,city:b.city,orders_28d:rows.length,
      delivery_orders_28d:rows.filter(o=>o.fulfillment==='delivery').length,peak_hours:peak,
      sufficient:rows.length>=5,
      suggested:rows.length>=5?peak.map(p=>({hour:p.hour,
        branch_staff:p.orders_28d>=20?2:1,couriers:p.orders_28d>=15?2:1,
        basis:`${p.orders_28d} طلباً في هذه الساعة خلال 28 يوماً`})):[],
      labor_cost_28d_sar:cost,cost_note:costKnown?'من أجور ساعة مدخلة في الورديات فقط':'بيانات غير كافية: أجور/ورديات غير مدخلة فلا تكلفة مخترعة'};
  });
  return {branches:out,basis:'طلبات فعلية آخر 28 يوماً؛ أقل من 5 طلبات = بيانات غير كافية',
    approval:'المقترح مسودة؛ اعتماد المالك قبل أي جدول ملزم'};
}
async function createLaborDraft(db,user,p={}){
  if(user.role!=='owner')throw err('اعتماد/إنشاء مسودة عمالة للمالك فقط','FORBIDDEN');
  const plan=await laborPlan(db,user.org_id,{branch_id:p.branch_id});
  const b=plan.branches[0]; if(!b?.sufficient)throw err('بيانات غير كافية لجدولة عمالة هذا الفرع');
  const date=p.date||today(); const created=[];
  for(const s of b.suggested){
    const id=Number((await db.prepare(`INSERT INTO labor_shifts(org_id,branch_id,staff_name,role_label,shift_date,start_time,end_time,hourly_cost,status,basis_json,created_by,created_at,updated_at)
      VALUES(?,?,?, ?,?,?,?,NULL,'draft',?,?,?,?)`).run(user.org_id,b.branch_id,
      `مقترح ذروة ${s.hour}:00`,`فرع ${s.branch_staff} · مناديب ${s.couriers}`,date,
      String(s.hour).padStart(2,'0')+':00',String((s.hour+1)%24).padStart(2,'0')+':00',
      JSON.stringify(s),user.id,now(),now())).lastInsertRowid);
    created.push(id);
  }
  await audit(db,{orgId:user.org_id,userId:user.id,action:'field.labor.draft',details:{branch_id:b.branch_id,date,created}});
  return {created_shift_ids:created,note:'مسودات ورديات بلا أجر مخترع؛ راجع واعتمد من العمالة.'};
}
/* 5) promise route */
function promiseOf(o){
  if(o.scheduled_slot){const t=Date.parse(String(o.scheduled_slot)+':00+03:00');if(Number.isFinite(t))return t;}
  const eta=Number(o.delivery_eta_minutes); const created=Date.parse(o.created_at);
  return Number.isFinite(created)&&eta>0?created+eta*60000:null;
}
async function promiseRoute(db,user,{courier_id=null,at=new Date()}={}){
  const cfg=await getConfig(db,user.org_id);
  const cid=user.role==='courier'?user.id:Number(courier_id||user.id);
  const rows=await db.prepare(`SELECT * FROM orders WHERE org_id=? AND courier_id=?
    AND status IN ('ready','out_for_delivery') ORDER BY created_at`).all(user.org_id,cid);
  const stops=rows.map(o=>{const promise=promiseOf(o);
    const minsLeft=promise==null?null:r2((promise-at.getTime())/60000);
    return {order_id:o.id,code:o.code,status:o.status,branch_id:o.branch_id,
      neighborhood:o.customer_neighborhood,address:o.customer_address,total_sar:o.total_sar,
      promise_at:promise?new Date(promise).toISOString():null,minutes_left:minsLeft,
      warn:minsLeft!==null&&minsLeft<=cfg.promise_warn_minutes,
      proof_photo_required:cfg.proof_photo_threshold_sar!==null&&Number(o.total_sar||0)>=cfg.proof_photo_threshold_sar,
      proof_threshold_sar:cfg.proof_photo_threshold_sar};})
    .sort((a,b)=>(a.promise_at||'9999')<(b.promise_at||'9999')?-1:1)
    .map((s,i)=>({...s,seq:i+1}));
  return {stops,warn_minutes:cfg.promise_warn_minutes,warn_label:cfg.promise_warn_label,
    reordered_on_new_order:true,note:'الترتيب بموعد الوعد (فتحة مجدولة أو إنشاء+ETA مدخل)؛ بلا موعد معروف لا يُخترع وعد.'};
}
function proofRequired(cfg,order){return cfg.proof_photo_threshold_sar!==null&&Number(order.total_sar||0)>=cfg.proof_photo_threshold_sar;}
/* 6) batch QR/FEFO/recall */
async function batchMeta(db,orgId,batch,p={}){
  await ensureFieldTables(db);
  let m=await db.prepare('SELECT * FROM field_batch_meta WHERE batch_id=?').get(batch.id);
  if(!m){const code=`ADRA-B${batch.id}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const id=Number((await db.prepare(`INSERT INTO field_batch_meta(org_id,batch_id,batch_code,qr_payload,expires_at,raw_lots_json,cost_sar,waste_qty,yield_qty,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(orgId,batch.id,code,`adra://batch/${code}`,
      p.expires_at||null,JSON.stringify(p.raw_lots||[]),p.cost_sar??null,p.waste_qty??null,p.yield_qty??null,now(),now())).lastInsertRowid);
    m=await db.prepare('SELECT * FROM field_batch_meta WHERE id=?').get(id);}
  else if(Object.keys(p).length){await db.prepare(`UPDATE field_batch_meta SET expires_at=COALESCE(?,expires_at),
    raw_lots_json=CASE WHEN ? IS NULL THEN raw_lots_json ELSE ? END,cost_sar=COALESCE(?,cost_sar),
    waste_qty=COALESCE(?,waste_qty),yield_qty=COALESCE(?,yield_qty),updated_at=? WHERE id=?`)
    .run(p.expires_at||null,p.raw_lots?JSON.stringify(p.raw_lots):null,p.raw_lots?JSON.stringify(p.raw_lots):null,
      p.cost_sar??null,p.waste_qty??null,p.yield_qty??null,now(),m.id);
    m=await db.prepare('SELECT * FROM field_batch_meta WHERE id=?').get(m.id);}
  return {...m,raw_lots:parseJson(m.raw_lots_json,[]),
    unit_cost_sar:m.cost_sar!=null&&Number(batch.qty)>0?r2(Number(m.cost_sar)/Number(batch.qty)):null};
}
async function labFefo(db,orgId){
  await ensureFieldTables(db);
  const rows=await db.prepare(`SELECT b.*,p.name product,br.name_ar dest_branch FROM lab_batches b
    JOIN products p ON p.id=b.product_id LEFT JOIN branches br ON br.id=b.dest_branch_id
    WHERE b.org_id=? AND b.qty_remaining>0 ORDER BY b.produced_at,b.id`).all(orgId).catch(()=>[]);
  const out=[];
  for(const b of rows){const m=await batchMeta(db,orgId,b);
    out.push({...b,meta:m,fefo_key:m.expires_at||b.produced_at,
      expiry_label:m.expires_at?`تنتهي ${m.expires_at}`:'صلاحية غير مضبوطة — FEFO يرجع لتاريخ الإنتاج ولا يُخترع انتهاء'});}
  out.sort((a,b)=>String(a.fefo_key)<String(b.fefo_key)?-1:1);
  return {batches:out,order:'FEFO: الأقرب انتهاءً أولاً، وبلا انتهاء مضبوط الأقدم إنتاجاً (FIFO)'};
}
async function recallBatch(db,user,batchId,p={}){
  if(user.role!=='owner')throw err('استدعاء/حجز دفعة للمالك فقط','FORBIDDEN');
  const b=await db.prepare('SELECT * FROM lab_batches WHERE id=? AND org_id=?').get(Number(batchId),user.org_id);
  if(!b)throw err('دفعة غير موجودة','NOT_FOUND');
  const m=await batchMeta(db,user.org_id,b);
  const reason=clean(p.reason,300); if(!reason)throw err('سبب الاستدعاء مطلوب');
  await db.prepare('UPDATE field_batch_meta SET recalled=1,recall_reason=?,recalled_by=?,recalled_at=?,updated_at=? WHERE id=?')
    .run(reason,user.id,now(),now(),m.id);
  await db.prepare("UPDATE lab_batches SET status='cancelled',updated_at=? WHERE id=?").run(now(),b.id).catch(()=>{});
  const allocs=await db.prepare('SELECT DISTINCT dest_branch_id FROM lab_batch_allocations WHERE batch_id=?').all(b.id).catch(()=>[]);
  const branches=[...new Set([b.dest_branch_id,...allocs.map(a=>a.dest_branch_id)].filter(Boolean))];
  await db.prepare(`INSERT INTO field_batch_events(org_id,batch_id,branch_id,kind,note,created_by,created_at)
    VALUES(?,?,NULL,'recall',?,?,?)`).run(user.org_id,b.id,reason,user.id,now());
  await audit(db,{orgId:user.org_id,userId:user.id,action:'field.batch.recall',entity:`lab_batch:${b.id}`,details:{reason,branches}});
  return {ok:true,batch_code:m.batch_code,branches_affected:branches,
    note:'حُجزت الدفعة من البيع/التخصيص وسُجلت الفروع المتأثرة؛ لا حذف بيانات.'};
}
async function batchTrace(db,orgId,code){
  await ensureFieldTables(db);
  const m=await db.prepare('SELECT * FROM field_batch_meta WHERE org_id=? AND batch_code=?').get(orgId,String(code||''));
  if(!m)throw err('رمز دفعة غير موجود','NOT_FOUND');
  const b=await db.prepare(`SELECT b.*,p.name product FROM lab_batches b JOIN products p ON p.id=b.product_id WHERE b.id=?`).get(m.batch_id);
  const events=await db.prepare('SELECT * FROM field_batch_events WHERE org_id=? AND batch_id=? ORDER BY id').all(orgId,m.batch_id);
  const allocs=await db.prepare('SELECT * FROM lab_batch_allocations WHERE org_id=? AND batch_id=? ORDER BY id').all(orgId,m.batch_id).catch(()=>[]);
  return {meta:{...m,raw_lots:parseJson(m.raw_lots_json,[])},batch:b,allocations:allocs,events};
}
/* 7) backup + health */
async function logicalBackup(db,user){
  await ensureFieldTables(db);
  const tables=['branches','products','orders','order_items','branch_days','day_lines','customers','settings','lab_batches','supplier_invoices'];
  const counts={}; let checksumInput='';
  for(const t of tables){try{const r=await db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE org_id=?`).get(user.org_id);
    counts[t]=Number(r.n);}catch{try{const r=await db.prepare(`SELECT COUNT(*) n FROM ${t}`).get();counts[t]=Number(r.n);}catch{counts[t]=null;}}}
  checksumInput=JSON.stringify(counts);
  const checksum=crypto.createHash('sha256').update(checksumInput).digest('hex').slice(0,16);
  const detail=JSON.stringify({counts,checksum,engine:db.engine,note:'نسخة منطقية تحقق (عدّ وبصمة) لا تنقل أسراراً؛ استعادة Neon PITR من لوحة Neon'});
  const id=Number((await db.prepare(`INSERT INTO field_backup_runs(org_id,kind,status,detail,created_by,created_at)
    VALUES(?,'logical_check','completed',?,?,?)`).run(user.org_id,detail,user.id,now())).lastInsertRowid);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'field.backup.logical',details:{counts,checksum}});
  return {id,counts,checksum,engine:db.engine,schedule:(await getConfig(db,user.org_id)).backup_schedule,
    restore_test:'اختبار استعادة معزول: قارن العدّ/البصمة في فرع Neon أو قاعدة محلية؛ لا يمس الإنتاج'};
}
async function health(db,orgId){
  await ensureFieldTables(db);
  const since=new Date(Date.now()-7*864e5).toISOString();
  const events=await db.prepare(`SELECT kind,COUNT(*) n,AVG(ms) avg_ms FROM field_health_events
    WHERE (org_id=? OR org_id IS NULL) AND created_at>=? GROUP BY kind`).all(orgId,since).catch(()=>[]);
  const pushFail=await db.prepare(`SELECT COUNT(*) n FROM notifications WHERE org_id=? AND status='failed' AND created_at>=?`).get(orgId,since).catch(()=>({n:0}));
  const waFail=await db.prepare(`SELECT COUNT(*) n FROM whatsapp_messages WHERE org_id=? AND status LIKE '%fail%' AND created_at>=?`).get(orgId,since).catch(()=>({n:0}));
  const backups=await db.prepare('SELECT * FROM field_backup_runs WHERE org_id=? ORDER BY id DESC LIMIT 5').all(orgId);
  const cfg=await getConfig(db,orgId);
  return {window_days:7,events:events.map(e=>({kind:e.kind,count:Number(e.n),avg_ms:e.avg_ms==null?null:r2(e.avg_ms)})),
    push_failures:Number(pushFail.n||0),whatsapp_failures:Number(waFail.n||0),
    backup_schedule:cfg.backup_schedule,last_backups:backups,
    note:'أرقام فعلية مسجلة فقط؛ غياب حدث يعني لا تسجيل لا صفراً مخترعاً للجودة'};
}
async function recordHealth(db,orgId,kind,detail,ms=null){
  try{await ensureFieldTables(db);
    await db.prepare('INSERT INTO field_health_events(org_id,kind,detail,ms,created_at) VALUES(?,?,?,?,?)')
      .run(orgId||null,clean(kind,60)||'event',clean(detail,300),ms,now());}catch{}
}
/* 8) branch QR + source */
async function branchQr(db,orgId){
  await ensureFieldTables(db);
  const branches=await db.prepare('SELECT id,name_ar,city,slug FROM branches WHERE org_id=? ORDER BY id').all(orgId);
  const sources=await db.prepare(`SELECT branch_id,source,COUNT(*) n FROM field_order_sources
    WHERE org_id=? GROUP BY branch_id,source`).all(orgId);
  return {branches:branches.map(b=>({branch_id:b.id,branch:b.name_ar,city:b.city,
    store_path:`/store?branch=${b.id}&src=qr-${b.slug}`,qr_payload:`/store?branch=${b.id}&src=qr-${b.slug}`,
    sources:sources.filter(s=>s.branch_id===b.id).map(s=>({source:s.source,orders:Number(s.n)}))})),
    note:'QR يفتح المتجر على الفرع ويحمل مصدراً فقط بلا بيانات شخصية؛ القياس من طلبات فعلية منسوبة'};
}
async function recordSource(db,orgId,orderId,branchId,source){
  const s=clean(source,60); if(!s)return;
  await ensureFieldTables(db);
  await db.prepare(`INSERT INTO field_order_sources(org_id,order_id,branch_id,source,created_at)
    VALUES(?,?,?,?,?) ON CONFLICT(order_id) DO NOTHING`).run(orgId,orderId,branchId,s,now()).catch(()=>{});
}
module.exports={ensureFieldTables,getConfig,setConfig,branchGate,createInvoiceDraft,listInvoices,
  approveInvoice,laborPlan,createLaborDraft,promiseRoute,proofRequired,labFefo,recallBatch,
  batchTrace,batchMeta,logicalBackup,health,recordHealth,branchQr,recordSource};
