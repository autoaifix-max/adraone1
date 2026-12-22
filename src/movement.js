'use strict';
/** ADRA quantity movement + daily closing. Independent of POS/accounting/external
 * inventory by owner decision (2026-12-19): quantities only, no money values. */
const crypto = require('node:crypto');
const { now } = require('./db');
const { allowedBranchIds, assertBranchAccess, assertCan } = require('./auth');
const { audit } = require('./audit');
const productSource = require('./product-source');

const WASTE_FIELDS = ['waste_damaged','waste_broken','waste_burnt','waste_unfit','waste_internal','waste_adjustment'];
const STATUS_AR = { not_started:'لم يبدأ', receiving:'قيد الاستلام', ready:'جاهز للبيع', closed:'تم الإغلاق' };
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' });
/** Riyadh calendar date of an ISO timestamp. Stored timestamps are UTC, so
 * substr(...,1,10) is wrong between 21:00Z and midnight Riyadh. */
const riyadhDate = iso => iso ? new Date(iso).toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' }) : null;
const num = (v, name) => { const n = Number(v ?? 0); if (!Number.isFinite(n) || n < 0) throw err(`قيمة غير صالحة: ${name}`); return n; };
function err(m, code='VALIDATION') { const e = new Error(m); e.code = code; return e; }
const branchRow = async (db,id) => db.prepare('SELECT * FROM branches WHERE id=?').get(id);

/* ---------- products ---------- */
async function listProducts(db, user, { includeInactive=false }={}) {
  return await db.prepare(`SELECT * FROM products WHERE org_id=? ${includeInactive?'':'AND active=1'} ORDER BY sort_order,id`).all(user.org_id);
}
async function createProduct(db, user, p={}) {
  if (user.role !== 'owner') throw err('إدارة المنتجات للإدارة العليا فقط','FORBIDDEN');
  const name = String(p.name||'').trim(); if (!name) throw err('اسم المنتج مطلوب');
  const id = Number((await db.prepare(`INSERT INTO products(org_id,name,unit,category,sort_order,active,reference_price,notes,waste_limit_pct,barcode,min_qty,created_by,created_at,updated_at)
    VALUES(?,?,?,?,?,1,?,?,?,?,?,?,?,?)`).run(user.org_id, name, String(p.unit||'حبة').trim()||'حبة',
    String(p.category||'عام').trim()||'عام', Number(p.sort_order||0),
    p.reference_price===undefined||p.reference_price===null?null:Number(p.reference_price),
    p.notes||null, p.waste_limit_pct??null, p.barcode||null, p.min_qty??null, user.id, now(), now())).lastInsertRowid);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'product.create',entity:`product:${id}`,details:{name}});
  return await db.prepare('SELECT * FROM products WHERE id=?').get(id);
}
async function updateProduct(db, user, id, p={}) {
  if (user.role !== 'owner') throw err('إدارة المنتجات للإدارة العليا فقط','FORBIDDEN');
  const cur = await db.prepare('SELECT * FROM products WHERE id=? AND org_id=?').get(id,user.org_id);
  if (!cur) throw err('منتج غير موجود','NOT_FOUND');
  const next = { name:String(p.name??cur.name).trim(), unit:String(p.unit??cur.unit).trim(),
    category:String(p.category??cur.category).trim(), sort_order:Number(p.sort_order??cur.sort_order),
    active:p.active===undefined?cur.active:(p.active?1:0),
    reference_price:p.reference_price===undefined?cur.reference_price:(p.reference_price===null?null:Number(p.reference_price)),
    notes:p.notes===undefined?cur.notes:p.notes,
    waste_limit_pct:p.waste_limit_pct===undefined?cur.waste_limit_pct:p.waste_limit_pct,
    barcode:p.barcode===undefined?cur.barcode:p.barcode, min_qty:p.min_qty===undefined?cur.min_qty:p.min_qty };
  if (!next.name || !next.unit) throw err('الاسم والوحدة مطلوبان');
  await db.prepare('UPDATE products SET name=?,unit=?,category=?,sort_order=?,active=?,reference_price=?,notes=?,waste_limit_pct=?,barcode=?,min_qty=?,updated_at=? WHERE id=?')
    .run(next.name,next.unit,next.category,next.sort_order,next.active,next.reference_price,next.notes,next.waste_limit_pct,next.barcode,next.min_qty,now(),id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'product.update',entity:`product:${id}`,details:{before:cur,after:next}});
  return await db.prepare('SELECT * FROM products WHERE id=?').get(id);
}

/* ---------- branch day ---------- */
async function ensureDay(db, user, branchId, date=today()) {
  await assertBranchAccess(db,user,branchId);
  let day = await db.prepare('SELECT * FROM branch_days WHERE branch_id=? AND date=?').get(branchId,date);
  if (!day) {
    const id = Number((await db.prepare(`INSERT INTO branch_days(org_id,branch_id,date,status,opened_by,opened_at,created_at)
      VALUES(?,?,?,'not_started',?,?,?)`).run(user.org_id,branchId,date,user.id,now(),now())).lastInsertRowid);
    day = await db.prepare('SELECT * FROM branch_days WHERE id=?').get(id);
    await audit(db,{orgId:user.org_id,userId:user.id,action:'day.open',entity:`day:${id}`,details:{branch_id:Number(branchId),date}});
  }
  // ensure a line per active product, carryover from latest previous CLOSED day
  const prev = await db.prepare(`SELECT id,date FROM branch_days WHERE branch_id=? AND date<? AND status='closed' ORDER BY date DESC LIMIT 1`).get(branchId,date);
  for (const p of await listProducts(db,user)) {
    const exists = await db.prepare('SELECT id FROM day_lines WHERE day_id=? AND product_id=?').get(day.id,p.id);
    const prevLine = prev ? await db.prepare('SELECT closing_remaining FROM day_lines WHERE day_id=? AND product_id=?').get(prev.id,p.id) : null;
    if (!exists) {
      await db.prepare(`INSERT INTO day_lines(day_id,product_id,carryover,updated_at) VALUES(?,?,?,?)`)
        .run(day.id,p.id,prevLine?.closing_remaining ?? 0,now());
    } else if (prev && day.status!=='closed') {
      await db.prepare('UPDATE day_lines SET carryover=? WHERE day_id=? AND product_id=?')
        .run(prevLine?.closing_remaining ?? 0, day.id, p.id);
    }
  }
  return day;
}
async function transferSums(db, branchId, date, productId) {
  const out = (await db.prepare(`SELECT COALESCE(SUM(qty_sent),0) s FROM transfers WHERE from_branch_id=? AND sent_date=? AND product_id=? AND status!='cancelled'`).get(branchId,date,productId)).s;
  const inn = (await db.prepare(`SELECT COALESCE(SUM(qty_received),0) s FROM transfers WHERE to_branch_id=? AND received_date=? AND product_id=? AND status='confirmed'`).get(branchId,date,productId)).s;
  return { transfer_in: inn, transfer_out: out };
}
async function dayView(db, user, branchId, date=today()) {
  const day = await ensureDay(db,user,branchId,date);
  const rawLines = await db.prepare(`SELECT l.*,p.name product_name,p.unit,p.category,p.sort_order,p.active
    FROM day_lines l JOIN products p ON p.id=l.product_id WHERE l.day_id=? ORDER BY p.sort_order,p.id`).all(day.id);
  const lines = [];
  for (const l of rawLines) {
      const t = await transferSums(db,branchId,date,l.product_id);
      const waste = WASTE_FIELDS.reduce((s,f)=>s+(l[f]||0),0);
      // Delivered customer orders + in-house cashier sales that day: part of
      // computed sold, shown and validated so the closing equation stays
      // intact (no external POS, no double count). Delivered timestamps are
      // UTC; compare by Riyadh date, not substr.
      let orders_qty = 0, pos_qty = 0;
      try {
        const delivered = await db.prepare(`SELECT oi.qty, o.delivered_at FROM order_items oi
          JOIN orders o ON o.id=oi.order_id WHERE o.branch_id=? AND oi.product_id=?
          AND o.status='delivered'`).all(branchId,l.product_id);
        orders_qty = delivered.filter(r=>riyadhDate(r.delivered_at)===date)
          .reduce((s,r)=>s+r.qty,0);
      } catch(e) {}
      try { pos_qty = (await db.prepare(`SELECT COALESCE(SUM(pi.qty),0) s FROM pos_sale_items pi
        JOIN pos_sales ps ON ps.id=pi.sale_id WHERE ps.branch_id=? AND pi.product_id=?
        AND ps.sale_date=?`).get(branchId,l.product_id,date)).s; } catch(e) {}
      const available = l.carryover + l.received + t.transfer_in;
      const sold = l.closing_remaining===null ? null : available - l.closing_remaining - t.transfer_out - waste;
      lines.push({ ...l, ...t, waste_total:waste, available, sold, orders_qty, pos_qty, ...productSource.productSource(l) });
  }
  const totals = lines.reduce((a,l)=>({ carryover:a.carryover+l.carryover, received:a.received+l.received,
    transfer_in:a.transfer_in+l.transfer_in, transfer_out:a.transfer_out+l.transfer_out, available:a.available+l.available,
    sold:a.sold+(l.sold??0), waste:a.waste+l.waste_total, remaining:a.remaining+(l.closing_remaining??0) }),
    {carryover:0,received:0,transfer_in:0,transfer_out:0,available:0,sold:0,waste:0,remaining:0});
  const attachments = await db.prepare('SELECT id,filename,mime,size,uploaded_by,created_at FROM attachments WHERE day_id=?').all(day.id);
  const corrections = await db.prepare(`SELECT c.*,u.name user_name,p.name product FROM day_corrections c
    JOIN day_lines l ON l.id=c.line_id JOIN products p ON p.id=l.product_id
    LEFT JOIN users u ON u.id=c.user_id WHERE c.day_id=? ORDER BY c.id DESC`).all(day.id).catch(()=>[]);
  return { day:{...day,status_ar:STATUS_AR[day.status],branch:(await branchRow(db,branchId)).name_ar},
    lines, totals, attachments, corrections, source:'إدخال يدوي في أدرى (حركة كميات)', date };
}
function assertDayWritable(day) { if (day.status==='closed') throw err('اليوم معتمد ومغلق؛ التعديل بصلاحية الإدارة مع سبب','CLOSED'); }
async function saveReceiving(db, user, branchId, date, lines=[]) {
  assertCan(user,'day.write');
  const day = await ensureDay(db,user,branchId,date); assertDayWritable(day);
  const products = new Map((await listProducts(db,user,{includeInactive:true})).map(p=>[p.id,p]));
  const upd = db.prepare(`UPDATE day_lines SET received=?,received_source=?,received_at=?,received_note=?,entered_by=?,updated_at=? WHERE day_id=? AND product_id=?`);
  for (const l of lines) {
    const product = products.get(Number(l.product_id));
    const src = productSource.productSource(product);
    // Branch-packed boxes / branch-produced fatta / refrigerated kubba can
    // never be labelled as lab-received, whatever an old client sends.
    const source = src.lab_allowed
      ? (l.source && !['المطبخ المركزي','المعمل'].includes(l.source) ? l.source : src.source_ar)
      : src.source_ar;
    await upd.run(num(l.received,'المستلم'), source, l.received_at||now(), l.note||null, user.id, now(), day.id, Number(l.product_id));
  }
  await db.prepare(`UPDATE branch_days SET status=CASE WHEN status='not_started' THEN 'receiving' ELSE status END WHERE id=?`).run(day.id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'day.receiving.save',entity:`day:${day.id}`,details:{branch_id:Number(branchId),date,lines:lines.length}});
  return await dayView(db,user,branchId,date);
}
const addDaysStr=(dateStr,n)=>{const d=new Date(dateStr+'T12:00:00Z');d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10);};
/** Start-of-day fill sources: yesterday's received quantities, or the
 * APPROVED prep order for this date. Draft only — staff review/edit the
 * filled numbers before marking ready; nothing is invented. */
async function startSuggestions(db,user,branchId,date=today()){
  await assertBranchAccess(db,user,branchId);
  const yDate=addDaysStr(date,-1);
  const yDay=await db.prepare('SELECT id,status FROM branch_days WHERE branch_id=? AND date=?').get(branchId,yDate);
  const yesterday=yDay?await db.prepare('SELECT product_id,received FROM day_lines WHERE day_id=?').all(yDay.id):[];
  const prep=await db.prepare("SELECT id,status FROM prep_orders WHERE org_id=? AND target_date=? AND status='approved'").get(user.org_id,date);
  const prepLines=prep?await db.prepare(`SELECT l.product_id,l.approved_qty FROM prep_order_lines l JOIN products p ON p.id=l.product_id WHERE l.prep_order_id=? AND l.branch_id=? AND p.category IN ('ورق عنب','ملفوف','محاشي')`).all(prep.id,branchId):[];
  const labRows=await db.prepare(`SELECT i.product_id,i.qty_dispatched,i.qty_requested,i.qty_received,f.code,f.status
    FROM factory_order_items i JOIN factory_orders f ON f.id=i.factory_order_id
    JOIN products p ON p.id=i.product_id
    WHERE f.org_id=? AND f.branch_id=? AND f.status='received' AND f.received_date=?
      AND p.category IN ('ورق عنب','ملفوف','محاشي')`).all(user.org_id,branchId,date).catch(()=>[]);
  const labBy={}; for(const r of labRows){const x=labBy[r.product_id]??={product_id:r.product_id,received:0,dispatched:0,codes:[]};
    x.received+=Number(r.qty_received||0); x.dispatched+=Number(r.qty_dispatched??r.qty_requested??0); x.codes.push(r.code);}
  const labLines=Object.values(labBy).map(x=>({...x,difference:Math.round((x.dispatched-x.received)*100)/100}));
  return {date,yesterday:{date:yDate,available:yesterday.some(l=>l.received>0),
      lines:yesterday.map(l=>({product_id:l.product_id,received:l.received}))},
    prep:{available:prepLines.some(l=>(l.approved_qty||0)>0),
      lines:prepLines.map(l=>({product_id:l.product_id,received:l.approved_qty??0}))},
    lab:{available:labLines.some(l=>l.received>0),lines:labLines,
      note:'خرج معمل أكّد الفرع استلامه فعلياً؛ الفرق = خرج − مستلم، والتعبئة مسودة مراجعة لا تضيف مرتين لأنها تضبط المستلم لا تجمعه'}};
}
async function fillReceiving(db,user,branchId,date,source){
  assertCan(user,'day.write');
  const day=await ensureDay(db,user,branchId,date); assertDayWritable(day);
  const sug=await startSuggestions(db,user,branchId,date);
  const src=source==='prep'?sug.prep:source==='yesterday'?sug.yesterday:source==='lab'?sug.lab:null;
  if(!src) throw err('مصدر التعبئة: yesterday أو prep أو lab');
  if(!src.available) throw err(source==='prep'
    ?'لا أمر تجهيز معتمد لهذا التاريخ؛ ولّده واعتمده من الذكاء والقرار أولاً'
    :source==='lab'?'لا خرج معمل مؤكد الاستلام لهذا الفرع والتاريخ؛ أكّد الاستلام من تطبيق المعمل أولاً'
    :'لا كميات مستلمة أمس لهذا الفرع للتعبئة منها');
  const view=await saveReceiving(db,user,branchId,date,src.lines.map(l=>({...l,
    source:source==='prep'?'أمر تجهيز معمل معتمد':source==='lab'?'خرج معمل مؤكد الاستلام':'تعبئة من كمية أمس'})));
  await audit(db,{orgId:user.org_id,userId:user.id,action:'day.receiving.fill',entity:`day:${day.id}`,
    details:{branch_id:Number(branchId),date,source}});
  return {...view,filled_from:source,note:'مسودة معبأة للمراجعة والتعديل قبل جاهز للبيع'};
}
async function markReady(db,user,branchId,date) {
  assertCan(user,'day.write');
  const day = await ensureDay(db,user,branchId,date); assertDayWritable(day);
  await db.prepare(`UPDATE branch_days SET status='ready' WHERE id=?`).run(day.id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'day.ready',entity:`day:${day.id}`});
  return await dayView(db,user,branchId,date);
}
async function saveClosingDraft(db,user,branchId,date,lines=[],note=null) {
  assertCan(user,'day.write');
  const day = await ensureDay(db,user,branchId,date); assertDayWritable(day);
  for (const l of lines) {
    const vals = WASTE_FIELDS.map(f=>num(l[f],f));
    if ((l.waste_adjustment||0)>0 && !String(l.adjustment_reason||'').trim()) throw err('سبب التسوية مطلوب عند وجود تسوية');
    await db.prepare(`UPDATE day_lines SET closing_remaining=?,${WASTE_FIELDS.map(f=>f+'=?').join(',')},
      adjustment_reason=?,entered_by=?,updated_at=? WHERE day_id=? AND product_id=?`)
      .run(l.closing_remaining===null||l.closing_remaining===undefined?null:num(l.closing_remaining,'المتبقي'),
        ...vals, l.adjustment_reason||null, user.id, now(), day.id, Number(l.product_id));
  }
  if (note!==null) await db.prepare('UPDATE branch_days SET note=? WHERE id=?').run(note,day.id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'day.closing.draft',entity:`day:${day.id}`,details:{branch_id:Number(branchId),date}});
  const view = await dayView(db,user,branchId,date); view.errors = closingErrors(view); return view;
}
function closingErrors(view) {
  const errors=[];
  for (const l of view.lines) {
    if (l.closing_remaining===null) {
      if (l.available>0 || l.waste_total>0 || l.transfer_out>0)
        errors.push(`${l.product_name}: لم يُدخل المتبقي الفعلي`);
      continue;
    }
    if (l.sold<0) errors.push(`${l.product_name}: المباع المحسوب سالب (${l.sold}) — راجع المتاح ${l.available} والمتبقي ${l.closing_remaining} والهدر ${l.waste_total} والتحويل الصادر ${l.transfer_out}`);
    if (l.closing_remaining>l.available) errors.push(`${l.product_name}: المتبقي أكبر من المتاح`);
    const recorded = (l.orders_qty||0) + (l.pos_qty||0);
    if (recorded>0 && l.sold<recorded) errors.push(`${l.product_name}: المباع المحسوب (${l.sold}) أقل من طلبات العملاء المسلّمة والمباع المسجل (طلبات مسلّمة ${l.orders_qty||0} + كاشير ${l.pos_qty||0}) — راجع المتبقي والهدر`);
  }
  return errors;
}
async function approveClose(db,user,branchId,date) {
  assertCan(user,'day.approve');
  const view = await dayView(db,user,branchId,date); assertDayWritable(view.day);
  const errors = closingErrors(view);
  if (errors.length) throw err('لا يمكن اعتماد الإغلاق: '+errors.join('؛ '));
  await db.prepare(`UPDATE branch_days SET status='closed',closed_by=?,closed_at=? WHERE id=?`).run(user.id,now(),view.day.id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'day.close.approve',entity:`day:${view.day.id}`,details:{branch_id:Number(branchId),date,totals:view.totals}});
  return await dayView(db,user,branchId,date);
}
/** Post-approval correction: owner only, reason required, old/new recorded. */
async function correctClosed(db,user,branchId,date,{product_id,field,value,reason}={}) {
  if (user.role!=='owner') throw err('تعديل الإغلاق المعتمد للإدارة العليا فقط','FORBIDDEN');
  if (!reason?.trim()) throw err('سبب التعديل مطلوب');
  const allowed=['received','closing_remaining',...WASTE_FIELDS];
  if (!allowed.includes(field)) throw err('حقل غير قابل للتصحيح');
  const view = await dayView(db,user,branchId,date);
  if (view.day.status!=='closed') throw err('اليوم غير معتمد بعد؛ عدّل المسودة مباشرة');
  const line = view.lines.find(l=>l.product_id===Number(product_id));
  if (!line) throw err('منتج غير موجود في اليوم','NOT_FOUND');
  const oldValue = line[field]; const newValue = num(value,field);
  await db.prepare(`UPDATE day_lines SET ${field}=?,updated_at=? WHERE id=?`).run(newValue,now(),line.id);
  const after = await dayView(db,user,branchId,date);
  const errors = closingErrors(after);
  if (errors.length) { await db.prepare(`UPDATE day_lines SET ${field}=? WHERE id=?`).run(oldValue,line.id);
    throw err('التصحيح يجعل الإغلاق غير منطقي وتم التراجع عنه: '+errors.join('؛ ')); }
  await db.prepare(`INSERT INTO day_corrections(day_id,line_id,field,old_value,new_value,reason,user_id,created_at) VALUES(?,?,?,?,?,?,?,?)`)
    .run(view.day.id,line.id,field,oldValue,newValue,reason,user.id,now());
  await audit(db,{orgId:user.org_id,userId:user.id,action:'day.close.correct',entity:`day:${view.day.id}`,
    details:{product:line.product_name,field,old_value:oldValue,new_value:newValue,reason}});
  return after;
}
const MAX_ATTACHMENT_BYTES = 5*1024*1024;
/** Closing-photo bytes are stored IN the database (SQLite BLOB / Postgres
 * BYTEA), never on local disk: Vercel's filesystem is ephemeral, so a file
 * written there would silently vanish. `path` stays as legacy metadata. */
async function saveAttachment(db,user,branchId,date,{filename,mime,data_base64}={}) {
  assertCan(user,'day.write');
  const day = await ensureDay(db,user,branchId,date);
  if (!/^image\/(png|jpeg|webp)$/.test(mime||'')) throw err('الصورة يجب أن تكون PNG أو JPEG أو WebP');
  const buf = Buffer.from(String(data_base64||''),'base64');
  if (!buf.length || buf.length>MAX_ATTACHMENT_BYTES) throw err('حجم الصورة غير صالح (الحد 5MB)');
  const safe = String(filename||'photo').replace(/[^\w.\-]/g,'_');
  const id = Number((await db.prepare(`INSERT INTO attachments(day_id,filename,mime,size,path,data,uploaded_by,created_at) VALUES(?,?,?,?,?,?,?,?)`)
    .run(day.id,filename||safe,mime,buf.length,'db',buf,user.id,now())).lastInsertRowid);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'day.attachment.add',entity:`day:${day.id}`,details:{filename,mime,size:buf.length}});
  return { id, filename:filename||safe, mime, size:buf.length };
}
/** Fetch one attachment's bytes, branch-scoped. Returns null if absent or
 * stored before DB storage (legacy disk rows have no data). */
async function getAttachment(db,user,id) {
  const row = await db.prepare(`SELECT a.id,a.filename,a.mime,a.size,a.data,d.branch_id,d.org_id
    FROM attachments a JOIN branch_days d ON d.id=a.day_id WHERE a.id=?`).get(id);
  if (!row || row.org_id!==user.org_id) return null;
  await assertBranchAccess(db,user,row.branch_id);
  if (!row.data) return null;
  return { id:row.id, filename:row.filename, mime:row.mime, size:row.size,
    data: Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data) };
}

async function branchReadiness(db,user,branchId,date=today()){
  await assertBranchAccess(db,user,branchId);
  const view=await dayView(db,user,branchId,date);
  const branch=await branchRow(db,branchId);
  const profiles=await db.prepare('SELECT * FROM courier_profiles WHERE org_id=? AND active=1').all(user.org_id).catch(()=>[]);
  const linked=profiles.filter(x=>{try{return JSON.parse(x.branch_ids_json||'[]').map(Number).includes(Number(branchId));}catch(e){return false;}});
  const accounts=await db.prepare(`SELECT u.id,u.name,u.courier_status FROM users u
    JOIN user_branches ub ON ub.user_id=u.id WHERE u.org_id=? AND u.role='courier'
    AND COALESCE(u.active,1)=1 AND ub.branch_id=?`).all(user.org_id,branchId).catch(()=>[]);
  const openOrders=Number((await db.prepare(`SELECT COUNT(*) c FROM orders WHERE org_id=? AND branch_id=?
    AND status IN ('new','confirmed','preparing','ready','out_for_delivery')`).get(user.org_id,branchId)).c);
  const settingsRow=await db.prepare("SELECT value FROM settings WHERE org_id=? AND key='whatsapp_number'").get(user.org_id).catch(()=>null);
  const checks=[
    {key:'received',label:'مستلم بداية اليوم مدخل',done:view.totals.received>0||view.day.status==='ready'||view.day.status==='closed',
      detail:`المستلم ${view.totals.received} · الحالة ${view.day.status_ar}`},
    {key:'ready',label:'اليوم جاهز للبيع',done:['ready','closed'].includes(view.day.status),detail:view.day.status_ar},
    {key:'couriers',label:'مناديب مرتبطون بالفرع',done:linked.length>0||accounts.length>0,
      detail:`ملفات ${linked.length} · حسابات دخول ${accounts.length}${accounts.length?' · متاح '+accounts.filter(a=>a.courier_status==='available').length:''}`},
    {key:'cashier',label:'كاشير التوصيل (طلبات مفتوحة ظاهرة)',done:true,detail:`طلبات مفتوحة الآن ${openOrders}`},
    {key:'store',label:'متجر ورقم واتساب',done:Boolean(settingsRow?.value||process.env.ADRA_WHATSAPP_NUMBER),
      detail:settingsRow?.value||process.env.ADRA_WHATSAPP_NUMBER?'رقم المتجر مضبوط لروابط wa.me':'رقم واتساب المتجر غير مضبوط في الإعدادات'},
    {key:'connection',label:'اتصال قاعدة البيانات',done:true,detail:'استعلام اليوم نجح الآن'},
  ];
  return {branch_id:Number(branchId),branch:branch.name_ar,city:branch.city,date,checks,
    ready:checks.every(c=>c.done),note:'فحص جاهزية من بيانات فعلية؛ لا يغيّر حالة اليوم ولا يرسل شيئاً'};
}
/* ---------- transfers ---------- */
async function createTransfer(db,user,{from_branch_id,to_branch_id,product_id,qty,date=today(),note=null,idempotency_key=null}={}) {
  assertCan(user,'transfers');
  await assertBranchAccess(db,user,from_branch_id);
  if (Number(from_branch_id)===Number(to_branch_id)) throw err('لا تحويل داخل الفرع نفسه');
  const to = await branchRow(db,to_branch_id); if (!to || to.org_id!==user.org_id) throw err('فرع مستلم غير معروف','NOT_FOUND');
  const q = num(qty,'كمية التحويل'); if (q<=0) throw err('كمية التحويل يجب أن تكون أكبر من صفر');
  if (idempotency_key) {
    const dup = await db.prepare('SELECT * FROM transfers WHERE idempotency_key=?').get(idempotency_key);
    if (dup) return { ...dup, duplicate:true };
  }
  const code = 'TR-' + date.replaceAll('-','') + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  const id = Number((await db.prepare(`INSERT INTO transfers(code,org_id,from_branch_id,to_branch_id,product_id,qty_sent,status,sent_by,sent_at,sent_date,note,idempotency_key)
    VALUES(?,?,?,?,?,?,'pending',?,?,?,?,?)`).run(code,user.org_id,from_branch_id,to_branch_id,product_id,q,user.id,now(),date,note,idempotency_key)).lastInsertRowid);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'transfer.create',entity:`transfer:${id}`,details:{code,from_branch_id,to_branch_id,product_id,qty:q}});
  return await db.prepare('SELECT * FROM transfers WHERE id=?').get(id);
}
async function confirmTransfer(db,user,id,{qty_received,date=today()}={}) {
  assertCan(user,'transfers');
  const t = await db.prepare('SELECT * FROM transfers WHERE id=? AND org_id=?').get(id,user.org_id);
  if (!t) throw err('تحويل غير موجود','NOT_FOUND');
  await assertBranchAccess(db,user,t.to_branch_id);
  if (t.status==='confirmed') throw err('التحويل مؤكد سابقاً؛ لا يُسجل مرتين');
  const q = num(qty_received,'المستلم فعلياً');
  await db.prepare(`UPDATE transfers SET qty_received=?,status='confirmed',confirmed_by=?,confirmed_at=?,received_date=? WHERE id=?`)
    .run(q,user.id,now(),date,id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'transfer.confirm',entity:`transfer:${id}`,
    details:{code:t.code,qty_sent:t.qty_sent,qty_received:q,difference:t.qty_sent-q}});
  return { ...(await db.prepare('SELECT * FROM transfers WHERE id=?').get(id)), difference:t.qty_sent-q };
}
async function listTransfers(db,user,{date=null}={}) {
  const ids = await allowedBranchIds(db,user);
  return (await db.prepare(`SELECT t.*,p.name product_name,p.unit,fb.name_ar from_branch,tb.name_ar to_branch
    FROM transfers t JOIN products p ON p.id=t.product_id JOIN branches fb ON fb.id=t.from_branch_id
    JOIN branches tb ON tb.id=t.to_branch_id WHERE t.org_id=? AND (t.from_branch_id IN (${ids.map(()=>'?').join(',')})
    OR t.to_branch_id IN (${ids.map(()=>'?').join(',')})) ${date?'AND (t.sent_date=? OR t.received_date=?)':''}
    ORDER BY t.id DESC LIMIT 100`).all(user.org_id,...ids,...ids,...(date?[date,date]:[])))
    .map(t=>({...t,difference:t.qty_received===null?null:t.qty_sent-t.qty_received}));
}

/* ---------- dashboard / history / forecast ---------- */
async function historyRows(db,user,{from=null,to=null,branchId=null,productId=null}={}) {
  let ids; if (branchId) { await assertBranchAccess(db,user,branchId); ids=[Number(branchId)]; } else ids = await allowedBranchIds(db,user);
  const days = await db.prepare(`SELECT d.*,b.name_ar branch FROM branch_days d JOIN branches b ON b.id=d.branch_id
    WHERE d.org_id=? AND d.branch_id IN (${ids.map(()=>'?').join(',')}) ${from?'AND d.date>=?':''} ${to?'AND d.date<=?':''}
    ORDER BY d.date,b.id`).all(user.org_id,...ids,...(from?[from]:[]),...(to?[to]:[]));
  const rows=[];
  for (const d of days) {
    const view = await dayView(db,user,d.branch_id,d.date);
    const entered = await db.prepare('SELECT name FROM users WHERE id=?').get(view.lines.find(l=>l.entered_by)?.entered_by||d.opened_by);
    const approver = d.closed_by ? await db.prepare('SELECT name FROM users WHERE id=?').get(d.closed_by) : null;
    for (const l of view.lines) {
      if (productId && l.product_id!==Number(productId)) continue;
      rows.push({ date:d.date, branch:d.branch, branch_id:d.branch_id, status:d.status, status_ar:STATUS_AR[d.status],
        product:l.product_name, product_id:l.product_id, unit:l.unit, category:l.category, source_type:l.source_type, source_ar:l.source_ar, received_label:l.received_label, carryover:l.carryover, received:l.received,
        transfer_in:l.transfer_in, available:l.available, sold:l.sold, waste_damaged:l.waste_damaged,
        waste_broken:l.waste_broken, waste_burnt:l.waste_burnt, waste_unfit:l.waste_unfit,
        waste_internal:l.waste_internal, waste_adjustment:l.waste_adjustment, adjustment_reason:l.adjustment_reason,
        waste_total:l.waste_total, transfer_out:l.transfer_out, remaining:l.closing_remaining,
        entered_by:entered?.name||null, approved_by:approver?.name||null, note:d.note });
    }
  }
  return rows;
}
async function dashboard(db,user,{from=today(),to=today(),branchId=null,productId=null}={}) {
  const rows = await historyRows(db,user,{from,to,branchId,productId});
  const byBranch={}; const byProduct={};
  for (const id of (branchId?[Number(branchId)]:await allowedBranchIds(db,user))) {
    const bname=(await branchRow(db,id)).name_ar;
    byBranch[bname]={branch:bname,received:0,sold:0,remaining:0,waste:0,transfer_in:0,transfer_out:0};
  }
  for (const r of rows) {
    const b = byBranch[r.branch] ??= {branch:r.branch,received:0,sold:0,remaining:0,waste:0,transfer_in:0,transfer_out:0};
    b.received+=r.received; b.sold+=r.sold??0; b.remaining+=r.remaining??0; b.waste+=r.waste_total;
    b.transfer_in+=r.transfer_in; b.transfer_out+=r.transfer_out;
    const p = byProduct[r.product] ??= {product:r.product,unit:r.unit,sold:0,waste:0,remaining:0,received:0,waste_days:0};
    p.sold+=r.sold??0; p.waste+=r.waste_total; p.remaining+=r.remaining??0; p.received+=r.received;
    if (r.waste_total>0) p.waste_days++;
  }
  const products = Object.values(byProduct).sort((a,b)=>b.sold-a.sold);
  const ids = await allowedBranchIds(db,user);
  const unclosed = await db.prepare(`SELECT b.name_ar branch,d.date,d.status FROM branches b
    LEFT JOIN branch_days d ON d.branch_id=b.id AND d.date BETWEEN ? AND ?
    WHERE b.id IN (${ids.map(()=>'?').join(',')}) AND (d.id IS NULL OR d.status!='closed')`).all(from,to,...ids);
  const discrepancies = (await listTransfers(db,user)).filter(t=>t.status==='pending'||(t.difference??0)!==0)
    .map(t=>({code:t.code,product:t.product_name,from:t.from_branch,to:t.to_branch,status:t.status,
      qty_sent:t.qty_sent,qty_received:t.qty_received,difference:t.difference}));
  return { from,to,branches:Object.values(byBranch),products,
    top_products:products.slice(0,5),slow_products:[...products].reverse().slice(0,5),
    repeated_waste:products.filter(p=>p.waste_days>=2||p.waste>0).sort((a,b)=>b.waste-a.waste),
    unclosed,discrepancies,rows_count:rows.length,source:'إدخال يدوي في أدرى (حركة كميات فقط)' };
}
async function forecastTomorrow(db,user,branchId) {
  await assertBranchAccess(db,user,branchId);
  const closed = await db.prepare(`SELECT date FROM branch_days WHERE branch_id=? AND status='closed' ORDER BY date DESC LIMIT 7`).all(branchId);
  const out=[];
  for (const p of await listProducts(db,user)) {
    const sold=[]; let remaining=0;
    for (const d of closed) { const v=await dayView(db,user,branchId,d.date); const l=v.lines.find(x=>x.product_id===p.id);
      if (l) { sold.push(l.sold??0); if (d===closed[0]) remaining=l.closing_remaining??0; } }
    const avg = sold.length ? sold.reduce((a,b)=>a+b,0)/sold.length : null;
    out.push({ product:p.name,unit:p.unit,actual_sold_days:sold,actual_remaining:remaining,
      forecast_avg_sold:avg===null?null:+avg.toFixed(1),
      suggested_received_tomorrow:avg===null?null:Math.max(0,Math.ceil(avg-remaining)),
      kind:'توقع مبني على متوسط المباع الفعلي، ليس رقماً فعلياً' });
  }
  return { branch:(await branchRow(db,branchId)).name_ar, based_on_closed_days:closed.map(d=>d.date), rows:out,
    source:'سجل إغلاقات أدرى الفعلي' };
}
module.exports = { WASTE_FIELDS, STATUS_AR, today, riyadhDate, listProducts, createProduct, updateProduct, ensureDay, dayView,
  saveReceiving, startSuggestions, fillReceiving, branchReadiness, markReady, saveClosingDraft, closingErrors, approveClose, correctClosed, saveAttachment, getAttachment,
  createTransfer, confirmTransfer, listTransfers, historyRows, dashboard, forecastTomorrow };
