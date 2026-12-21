'use strict';
/** ADRA app sections (owner request 2026-12-20): in-house cashier (POS),
 * warehouse view, factory->branch orders, home badges.
 * Cashier is ADRA's own recording only: no Sahl/external POS, no payment
 * gateway. Cash/card/on-pickup are recorded payment methods. A POS sale is
 * part of computed sold at closing (validated in movement.closingErrors),
 * so the closing equation never breaks or double-counts. */
const crypto = require('node:crypto');
const { now } = require('./db');
const { allowedBranchIds, assertBranchAccess, assertCan } = require('./auth');
const { audit } = require('./audit');
const mv = require('./movement');
const labAccess = require('./lab-access');
const productSource = require('./product-source');

const err = (m, code='VALIDATION') => { const e=new Error(m); e.code=code; return e; };
const num = (v,name) => { const n=Number(v??0); if(!Number.isFinite(n)||n<0) throw err(`قيمة غير صالحة: ${name}`); return n; };
const r2 = n => Math.round(n*100)/100;
const PAYMENT_AR = { cash:'نقدي', card:'شبكة', on_pickup:'عند الاستلام' };
const FACTORY_STATUS_AR = { requested:'مطلوب', preparing:'قيد التجهيز', dispatched:'خرج من المعمل',
  received:'تم الاستلام', cancelled:'ملغي' };
const FACTORY_FLOW = { requested:['preparing','dispatched','cancelled'],
  preparing:['dispatched','cancelled'], dispatched:['received','cancelled'], received:[], cancelled:[] };

async function settingsOf(db, orgId) {
  const rows = await db.prepare('SELECT key,value FROM settings WHERE org_id=?').all(orgId);
  return Object.fromEntries(rows.map(r=>[r.key,r.value]));
}
const esc = s => String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

/* ---------- home badges ---------- */
async function homeSummary(db, user) {
  const ids = await allowedBranchIds(db, user);
  const inIds = ids.length ? ids.map(()=>'?').join(',') : 'NULL';
  const count = async (sql, args) => Number((await db.prepare(sql).get(...args))?.c || 0);
  const badges = {};
  badges.alerts = await count(`SELECT COUNT(*) c FROM alerts WHERE org_id=? AND status='open'
    AND (branch_id IS NULL OR branch_id IN (${inIds}))`, [user.org_id, ...ids]);
  badges.orders = await count(`SELECT COUNT(*) c FROM orders WHERE org_id=? AND branch_id IN (${inIds})
    AND status IN ('new','confirmed','preparing','ready')`, [user.org_id, ...ids]);
  badges.transfers = await count(`SELECT COUNT(*) c FROM transfers WHERE org_id=? AND status='pending'
    AND (from_branch_id IN (${inIds}) OR to_branch_id IN (${inIds}))`, [user.org_id, ...ids, ...ids]);
  badges.factory = await count(`SELECT COUNT(*) c FROM factory_orders WHERE org_id=? AND branch_id IN (${inIds})
    AND status IN ('requested','preparing','dispatched')`, [user.org_id, ...ids]);
  badges.smart = await count(`SELECT COUNT(*) c FROM smart_proposals WHERE org_id=? AND status='pending'`, [user.org_id]);
  badges.couriers = await count(`SELECT COUNT(*) c FROM orders WHERE org_id=? AND branch_id IN (${inIds})
    AND status='ready' AND fulfillment='delivery'`, [user.org_id, ...ids]);
  /* شارة لكل أيقونة مهمة من مصدرها الفعلي، لا عند فتح القسم فقط */
  const today = mv.today();
  badges.pos = await count(`SELECT COUNT(*) c FROM orders WHERE org_id=? AND branch_id IN (${inIds})
    AND status='new'`, [user.org_id, ...ids]);
  badges.store = badges.pos;
  badges.labapp = badges.factory;
  const cfgRow = await db.prepare("SELECT value FROM settings WHERE org_id=? AND key='branch_settings_json'").get(user.org_id);
  let branchCfg={}; try{branchCfg=JSON.parse(cfgRow?.value||'{}');}catch(e){}
  const openIds = ids.filter(id=>!(branchCfg[id]||branchCfg[String(id)]||{}).coming_soon);
  badges.day = openIds.length ? await count(`SELECT COUNT(*) c FROM branches b WHERE b.org_id=? AND b.id IN (${openIds.map(()=>'?').join(',')})
    AND NOT EXISTS (SELECT 1 FROM branch_days d WHERE d.branch_id=b.id AND d.date=? AND d.status<>'not_started')`,
    [user.org_id, ...openIds, today]) : 0;
  badges.warehouse = badges.day;
  badges.purchases = await count(`SELECT COUNT(*) c FROM purchase_orders WHERE org_id=?
    AND status IN ('proposed','pending_approval')`, [user.org_id]).catch(()=>0);
  badges.marketing = await count(`SELECT COUNT(*) c FROM marketing_campaigns WHERE org_id=?
    AND status='draft'`, [user.org_id]).catch(()=>0);
  badges.overview = user.role==='owner'
    ? badges.alerts + badges.smart + badges.purchases + badges.pos : 0;
  return { date: today, role: user.role, badges,
    branches: user.branches.map(b=>({id:b.id,name_ar:b.name_ar})) };
}

/* ---------- cashier (in-house POS) ---------- */
async function getPosSale(db, id) {
  const s = await db.prepare(`SELECT s.*,b.name_ar branch,u.name cashier_name FROM pos_sales s
    JOIN branches b ON b.id=s.branch_id LEFT JOIN users u ON u.id=s.created_by WHERE s.id=?`).get(id);
  if (!s) return null;
  s.items = await db.prepare('SELECT * FROM pos_sale_items WHERE sale_id=? ORDER BY id').all(id);
  s.payment_method_ar = PAYMENT_AR[s.payment_method] || s.payment_method;
  return s;
}
function receiptOf(sale, settings={}) {
  const business = settings.business_name || 'درة العنب';
  const lines = sale.items.map(i=>`- ${i.product_name}: ${i.qty} ${i.unit} × ${i.unit_price} = ${r2(i.qty*i.unit_price)} ر.س`).join('\n');
  const text = `${business} — إيصال كاشير أدرى ${sale.code}\nالفرع: ${sale.branch} · ${sale.sale_date}\n${lines}\n`
    + `الإجمالي: ${sale.total_sar} ر.س · الدفع: ${sale.payment_method_ar} (تسجيل فقط، بلا بوابة دفع)`
    + (sale.tendered_sar!==null && sale.tendered_sar!==undefined
        ? `\nالمستلم: ${sale.tendered_sar} ر.س · الباقي: ${sale.change_sar} ر.س` : '')
    + (settings.receipt_footer ? `\n${settings.receipt_footer}` : '');
  const rows = sale.items.map(i=>`<tr><td>${esc(i.product_name)}</td><td>${i.qty} ${esc(i.unit)}</td><td>${i.unit_price}</td><td>${r2(i.qty*i.unit_price)}</td></tr>`).join('');
  const paper = settings.receipt_paper_size === 'a4' ? 'A4' : '80mm';
  const html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<title>إيصال ${esc(sale.code)}</title><style>@page{size:${paper};margin:6mm}body{font-family:system-ui,Tahoma,sans-serif;margin:12px;color:#111;max-width:${paper==='A4'?'720px':'320px'}}`
    + `table{width:100%;border-collapse:collapse}td,th{border-bottom:1px dashed #bbb;padding:6px;text-align:right}@media print{button{display:none}}</style></head><body>`
    + (business.includes('درة العنب') ? `<img src="https://adraone.vercel.app/api/brand/logo.jpg" alt="شعار درة العنب" style="display:block;width:110px;height:auto;margin:0 auto 4px">` : '')
    + `<h3 style="text-align:center">${esc(business)}</h3><p>إيصال كاشير أدرى ${esc(sale.code)}<br>الفرع: ${esc(sale.branch)} · ${esc(sale.sale_date)}<br>الكاشير: ${esc(sale.cashier_name||'')}</p>`
    + `<table><tr><th>الصنف</th><th>الكمية</th><th>السعر</th><th>المجموع</th></tr>${rows}</table>`
    + `<p><b>الإجمالي: ${sale.total_sar} ر.س</b><br>الدفع: ${esc(sale.payment_method_ar)} (تسجيل فقط)`
    + (sale.tendered_sar!==null && sale.tendered_sar!==undefined ? `<br>المستلم: ${sale.tendered_sar} · الباقي: ${sale.change_sar} ر.س` : '')
    + `</p>${settings.receipt_footer?`<p>${esc(settings.receipt_footer)}</p>`:''}<button onclick="window.print()">طباعة / حفظ PDF</button></body></html>`;
  const waNumber = String(settings.whatsapp_number || process.env.ADRA_WHATSAPP_NUMBER || '').replace(/\D/g,'');
  return { text, html,
    whatsapp_link: waNumber ? `https://wa.me/${waNumber}?text=${encodeURIComponent(text)}` : null };
}
async function createPosSale(db, user, { branch_id, items=[], payment_method='cash',
    tendered_sar=null, customer_name=null, customer_phone=null, note=null, date=null }={}) {
  assertCan(user, 'pos.write');
  await assertBranchAccess(db, user, branch_id);
  if (!PAYMENT_AR[payment_method]) throw err('طريقة دفع غير معروفة: نقدي/شبكة/عند الاستلام');
  if (!Array.isArray(items) || !items.length) throw err('سلة الكاشير فارغة');
  const saleDate = date || mv.today();
  const view = await mv.dayView(db, user, Number(branch_id), saleDate);
  if (view.day.status === 'closed') throw err('اليوم معتمد ومغلق؛ لا بيع كاشير بعد الإغلاق','CLOSED');
  const byProduct = new Map();
  for (const it of items) {
    const pid = Number(it.product_id); const qty = num(it.qty, 'الكمية');
    if (qty <= 0) throw err('كمية الصنف يجب أن تكون أكبر من صفر');
    byProduct.set(pid, (byProduct.get(pid)||0) + qty);
  }
  const lines = []; let total = 0;
  for (const [pid, qty] of byProduct) {
    const p = await db.prepare('SELECT * FROM products WHERE id=? AND org_id=? AND active=1').get(pid, user.org_id);
    if (!p) throw err('صنف غير معروف أو موقوف في سلة الكاشير');
    if (p.reference_price === null) throw err(`${p.name}: لا سعر مؤكد لهذا الصنف؛ أكّد سعره من إدارة المنتجات قبل بيعه في الكاشير`);
    const min = p.min_qty ?? (/حد أدنى 5/.test(p.notes||'') ? 5 : 1);
    if (qty < min) throw err(`${p.name}: الحد الأدنى ${min} ${p.unit}`);
    const line = view.lines.find(l=>l.product_id===pid);
    const available = line ? line.available - line.waste_total - line.transfer_out
      - (line.orders_qty||0) - (line.pos_qty||0) : 0;
    if (qty > available)
      throw err(`${p.name}: الكمية ${qty} أكبر من المتاح للبيع الآن ${Math.max(0,available)} ${p.unit} (متاح ${line?.available??0} ناقص هدر وصادر ومباع مسجل)`);
    total += p.reference_price * qty;
    lines.push({ p, qty });
  }
  total = r2(total);
  let tendered = null, change = null;
  if (tendered_sar !== null && tendered_sar !== undefined && tendered_sar !== '') {
    tendered = r2(num(tendered_sar, 'المبلغ المستلم'));
    if (payment_method === 'cash' && tendered < total)
      throw err(`المبلغ المستلم ${tendered} أقل من الإجمالي ${total} ر.س`);
    change = r2(Math.max(0, tendered - total));
  }
  const code = 'POS-' + saleDate.replaceAll('-','') + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  const id = Number((await db.prepare(`INSERT INTO pos_sales(org_id,branch_id,code,sale_date,payment_method,
      total_sar,tendered_sar,change_sar,customer_name,customer_phone,note,created_by,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(user.org_id, Number(branch_id), code, saleDate, payment_method, total, tendered, change,
      customer_name || null, customer_phone || null, note || null, user.id, now())).lastInsertRowid);
  for (const { p, qty } of lines)
    await db.prepare(`INSERT INTO pos_sale_items(sale_id,product_id,product_name,unit,qty,unit_price)
      VALUES(?,?,?,?,?,?)`).run(id, p.id, p.name, p.unit, qty, p.reference_price);
  await audit(db, { orgId:user.org_id, userId:user.id, action:'pos.sale.create', entity:`pos_sale:${id}`,
    details:{ code, branch_id:Number(branch_id), payment_method, total_sar:total, items:lines.length } });
  const sale = await getPosSale(db, id);
  return { ...sale, receipt: receiptOf(sale, await settingsOf(db, user.org_id)) };
}
async function listPosSales(db, user, { date=null, branch_id=null }={}) {
  assertCan(user, 'pos.read');
  let ids;
  if (branch_id) { await assertBranchAccess(db, user, branch_id); ids=[Number(branch_id)]; }
  else ids = await allowedBranchIds(db, user);
  const rows = await db.prepare(`SELECT id FROM pos_sales WHERE org_id=? AND branch_id IN (${ids.map(()=>'?').join(',')})
    ${date?'AND sale_date=?':''} ORDER BY id DESC LIMIT 100`).all(user.org_id, ...ids, ...(date?[date]:[]));
  const out = [];
  for (const r of rows) out.push(await getPosSale(db, r.id));
  const totals = out.reduce((a,s)=>{ a.total_sar=r2(a.total_sar+s.total_sar); a.count++;
    a.by_payment[s.payment_method]=r2((a.by_payment[s.payment_method]||0)+s.total_sar); return a; },
    { count:0, total_sar:0, by_payment:{} });
  return { rows: out, totals, date: date || null,
    note:'مبيعات كاشير أدرى الداخلية فقط؛ تسجيل دفع بلا بوابة، وبلا ربط سهل أو كاشير خارجي' };
}

/* ---------- warehouse ---------- */
async function warehouse(db, user, { date=null }={}) {
  assertCan(user, 'warehouse.read');
  const d = date || mv.today(); const branches = [];
  for (const branchId of await allowedBranchIds(db, user)) {
    const view = await mv.dayView(db, user, branchId, d);
    branches.push({ branch_id: branchId, branch: view.day.branch, date: d,
      status: view.day.status, status_ar: view.day.status_ar, totals: view.totals,
      lines: view.lines.map(l=>({ product_id:l.product_id, product:l.product_name, unit:l.unit,
        category:l.category, source_type:l.source_type, source_ar:l.source_ar, received_label:l.received_label, carryover:l.carryover, received:l.received, transfer_in:l.transfer_in,
        available:l.available, orders_qty:l.orders_qty||0, pos_qty:l.pos_qty||0,
        sold_recorded:(l.orders_qty||0)+(l.pos_qty||0), waste:l.waste_total,
        transfer_out:l.transfer_out, remaining:l.closing_remaining, sold:l.sold,
        available_now: Math.max(0, l.available - l.waste_total - l.transfer_out
          - (l.orders_qty||0) - (l.pos_qty||0)) })) });
  }
  return { date:d, branches, source:'حركة كميات أدرى الفعلية (مرحّل + مستلم + وارد مؤكد)' };
}

/* ---------- factory -> branch orders ---------- */
async function getFactoryOrder(db, id) {
  const o = await db.prepare(`SELECT f.*,b.name_ar branch,u.name created_by_name FROM factory_orders f
    JOIN branches b ON b.id=f.branch_id LEFT JOIN users u ON u.id=f.created_by WHERE f.id=?`).get(id);
  if (!o) return null;
  o.items = (await db.prepare(`SELECT i.*,p.category FROM factory_order_items i LEFT JOIN products p ON p.id=i.product_id WHERE i.factory_order_id=? ORDER BY i.id`).all(id))
    .map(i=>({...i,...productSource.productSource(i),difference:i.qty_received===null||i.qty_received===undefined?null:Math.round(((i.qty_dispatched??i.qty_requested)-i.qty_received)*100)/100}));
  o.status_ar = FACTORY_STATUS_AR[o.status] || o.status;
  // Lab routing: Unaizah lab -> Unaizah/Buraidah/Rass, Hail lab -> Hail 3,
  // Riyadh in-store lab -> Riyadh (branch_settings_json, owner structure).
  const cfgRow = await db.prepare("SELECT value FROM settings WHERE org_id=? AND key='branch_settings_json'").get(o.org_id).catch(()=>null);
  let cfg={}; try{cfg=JSON.parse(cfgRow?.value||'{}');}catch(e){}
  o.lab_key = o.lab_key || cfg[o.branch_id]?.lab_key || null;
  o.lab_name = o.lab_name || cfg[o.branch_id]?.lab_name || 'معمل غير مضبوط لهذا الفرع';
  return o;
}
async function createFactoryOrder(db, user, { branch_id, items=[], note=null, needed_date=null }={}) {
  assertCan(user, 'factory.write');
  await assertBranchAccess(db, user, branch_id);
  if (!Array.isArray(items) || !items.length) throw err('طلب المعمل بلا أصناف');
  const lines = [];
  for (const it of items) {
    const p = await db.prepare('SELECT * FROM products WHERE id=? AND org_id=? AND active=1')
      .get(Number(it.product_id), user.org_id);
    if (!p) throw err('صنف غير معروف في طلب المعمل');
    productSource.assertLabProduct(p,'طلب المعمل');
    const qty = num(it.qty, 'الكمية'); if (qty <= 0) throw err(`كمية ${p.name} يجب أن تكون أكبر من صفر`);
    lines.push({ p, qty });
  }
  const code = 'FAC-' + mv.today().replaceAll('-','') + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  const lab = await labAccess.branchLab(db,user.org_id,Number(branch_id));
  const id = Number((await db.prepare(`INSERT INTO factory_orders(org_id,branch_id,code,status,note,needed_date,created_by,created_at,updated_at,lab_key,lab_name,production_date)
      VALUES(?,?,?,'requested',?,?,?,?,?,?,?,?)`)
    .run(user.org_id, Number(branch_id), code, note || null, needed_date || mv.today(), user.id, now(), now(),
      lab.lab_key, lab.lab_name, needed_date || mv.today())).lastInsertRowid);
  for (const { p, qty } of lines)
    await db.prepare(`INSERT INTO factory_order_items(factory_order_id,product_id,product_name,unit,qty_requested)
      VALUES(?,?,?,?,?)`).run(id, p.id, p.name, p.unit, qty);
  await audit(db, { orgId:user.org_id, userId:user.id, action:'factory.order.create', entity:`factory_order:${id}`,
    details:{ code, branch_id:Number(branch_id), items:lines.length, needed_date:needed_date||mv.today() } });
  return getFactoryOrder(db, id);
}
async function listFactoryOrders(db, user, { status=null, branch_id=null }={}) {
  assertCan(user, 'factory.read');
  let ids;
  if (user.role==='lab_manager') {
    const labs=await labAccess.allowedLabKeys(db,user);
    const branches=[];
    for(const k of labs) branches.push(...await labAccess.labBranches(db,user,k));
    ids=[...new Set(branches.map(b=>b.id))];
    if(branch_id){ if(!ids.includes(Number(branch_id))) throw err('لا صلاحية لفرع خارج معملك','FORBIDDEN'); ids=[Number(branch_id)]; }
    if(!ids.length) ids=[-1];
  } else if (branch_id) { await assertBranchAccess(db, user, branch_id); ids=[Number(branch_id)]; }
  else ids = await allowedBranchIds(db, user);
  const rows = await db.prepare(`SELECT id FROM factory_orders WHERE org_id=? AND branch_id IN (${ids.map(()=>'?').join(',')})
    ${status?'AND status=?':''} ORDER BY id DESC LIMIT 100`).all(user.org_id, ...ids, ...(status?[status]:[]));
  const out = [];
  for (const r of rows) out.push(await getFactoryOrder(db, r.id));
  return { rows: out, statuses: FACTORY_STATUS_AR };
}
/** Transition a factory order. Confirming receipt adds the actual quantities
 * to that branch day's received (source = factory order code) exactly once:
 * the status gate prevents double-adding, and a closed day blocks receipt. */
async function transitionFactoryOrder(db, user, id, { status, items=null, date=null, note=null, driver_name=null, receiver_name=null }={}) {
  assertCan(user, 'factory.write');
  const o = await db.prepare('SELECT * FROM factory_orders WHERE id=? AND org_id=?').get(id, user.org_id);
  if (!o) throw err('طلب معمل غير موجود','NOT_FOUND');
  const lab = await labAccess.branchLab(db,user.org_id,o.branch_id);
  const orderLabKey=o.lab_key||lab.lab_key;
  if (user.role==='lab_manager') {
    await labAccess.assertLabAccess(db,user,orderLabKey);
    if (status==='received') throw err('تأكيد الاستلام من الفرع المستلم، لا من المعمل','FORBIDDEN');
  } else if (user.role==='purchasing_manager') {
    throw err('المشتريات لا تنقل طلبات المعمل','FORBIDDEN');
  } else await assertBranchAccess(db, user, o.branch_id);
  if (!(FACTORY_FLOW[o.status]||[]).includes(status))
    throw err(`لا يمكن نقل طلب المعمل من «${FACTORY_STATUS_AR[o.status]}» إلى «${FACTORY_STATUS_AR[status]||status}»`);
  if (status === 'received') {
    const receiveDate = date || mv.today();
    const view = await mv.dayView(db, user, o.branch_id, receiveDate);
    if (view.day.status === 'closed') throw err('اليوم معتمد ومغلق؛ لا استلام معمل بعد الإغلاق','CLOSED');
    const orderItems = await db.prepare('SELECT * FROM factory_order_items WHERE factory_order_id=?').all(id);
    const actual = new Map((items||[]).map(i=>[Number(i.product_id), num(i.qty_received ?? i.qty, 'المستلم فعلياً')]));
    for (const it of orderItems) {
      const qty = actual.has(it.product_id) ? actual.get(it.product_id) : it.qty_requested;
      await db.prepare('UPDATE factory_order_items SET qty_received=? WHERE id=?').run(qty, it.id);
      if (qty > 0) {
        const line = view.lines.find(l=>l.product_id===it.product_id);
        await db.prepare(`UPDATE day_lines SET received=?,received_source=?,received_at=?,entered_by=?,updated_at=?
          WHERE day_id=? AND product_id=?`)
          .run((line?.received||0) + qty, `طلب معمل ${o.code}`, now(), user.id, now(), view.day.id, it.product_id);
      }
    }
    await db.prepare(`UPDATE branch_days SET status=CASE WHEN status='not_started' THEN 'receiving' ELSE status END WHERE id=?`)
      .run(view.day.id);
    await db.prepare(`UPDATE factory_orders SET status='received',received_date=?,received_by=?,received_at=?,updated_at=? WHERE id=?`)
      .run(receiveDate, user.id, now(), now(), id);
  } else if (status==='dispatched') {
    const orderItems = await db.prepare('SELECT * FROM factory_order_items WHERE factory_order_id=?').all(id);
    const dispatched = new Map((items||[]).map(i=>[Number(i.product_id), num(i.qty_dispatched ?? i.qty, 'الخارج من المعمل')]));
    for (const it of orderItems) {
      const qty=dispatched.has(it.product_id)?dispatched.get(it.product_id):it.qty_requested;
      await db.prepare('UPDATE factory_order_items SET qty_dispatched=? WHERE id=?').run(qty,it.id);
    }
    await db.prepare(`UPDATE factory_orders SET status='dispatched',lab_key=?,lab_name=?,production_date=?,
      dispatched_at=?,dispatched_by=?,driver_name=?,receiver_name=?,dispatch_note=?,updated_at=? WHERE id=?`)
      .run(orderLabKey,o.lab_name||lab.lab_name,date||o.needed_date||mv.today(),now(),user.id,
        driver_name?String(driver_name).trim().slice(0,120):o.driver_name,
        receiver_name?String(receiver_name).trim().slice(0,120):o.receiver_name,
        note?String(note).trim().slice(0,300):o.dispatch_note,now(),id);
  } else {
    await db.prepare('UPDATE factory_orders SET status=?,lab_key=COALESCE(lab_key,?),lab_name=COALESCE(lab_name,?),updated_at=? WHERE id=?')
      .run(status,orderLabKey,o.lab_name||lab.lab_name,now(),id);
  }
  await audit(db, { orgId:user.org_id, userId:user.id, action:'factory.order.transition',
    entity:`factory_order:${id}`, details:{ code:o.code, from:o.status, to:status, note } });
  return getFactoryOrder(db, id);
}

module.exports = { PAYMENT_AR, FACTORY_STATUS_AR, homeSummary,
  createPosSale, listPosSales, getPosSale, receiptOf,
  warehouse, createFactoryOrder, listFactoryOrders, transitionFactoryOrder, getFactoryOrder };
