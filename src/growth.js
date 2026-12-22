'use strict';
/** ADRA growth layer (2026-12-19 ten proposals): delivery fees/minimum/zones,
 * scheduled slots + branch suggestion, stock-out prediction + transfer hint,
 * post-delivery rating/complaints, coupons with impact, reorder/saved
 * addresses/loyalty (phone + tracking token, NO customer passwords/OTP —
 * OTP needs WhatsApp Business which is not linked yet), courier board,
 * weekly export runs, fine-grained staff roles, WhatsApp official setup
 * readiness. Delivery money is an owner-approved policy only when
 * delivery_approved=1 (Durat Alenab, 2026-12-20); other restaurants keep
 * labelled configurable defaults. No Sahl/POS, no payment gateway. */
const crypto = require('node:crypto');
const { now } = require('./db');
const { hashPassword, allowedBranchIds, assertBranchAccess, assertCan, ROLES } = require('./auth');
const { audit } = require('./audit');
const mv = require('./movement');

const err = (m, code='VALIDATION') => { const e=new Error(m); e.code=code; return e; };
const num = (v,name) => { const n=Number(v??0); if(!Number.isFinite(n)||n<0) throw err(`قيمة غير صالحة: ${name}`); return n; };
const round2 = n => Math.round(n*100)/100;
const arabicDigits = s => String(s??'').replace(/[٠-٩]/g,d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g,d=>'۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
const normalizePhone = p => { let d=arabicDigits(p).replace(/\D/g,'');
  if (d.startsWith('966')) return d; if (d.startsWith('0')) return '966'+d.slice(1); return d; };

/* ---------- 1) delivery fees / minimum / free-over, by zone ---------- */
const DEFAULT_ZONES = [
  { name:'داخل الحي (قريب)', fee:5, min_order:20, free_over:80 },
  { name:'داخل عنيزة', fee:10, min_order:20, free_over:80 },
  { name:'أطراف المدينة (بعيد)', fee:15, min_order:30, free_over:120 },
];
function deliveryConfig(settings={}, city='عنيزة') {
  city=String(city||'عنيزة').trim()||'عنيزة';
  const approved = settings.delivery_approved==='1';
  const nearFree = settings.delivery_near_free==='1';
  const nearMinutes = Math.max(1, Number(settings.delivery_near_minutes ?? 5) || 5);
  const defaultFee = Number(settings.delivery_fee_default ?? 10);
  const minOrder = Number(settings.delivery_min_order ?? 20);
  const freeOver = Number(settings.delivery_free_over ?? 80);
  let zones = DEFAULT_ZONES;
  try { const z = JSON.parse(settings.delivery_zones_json||'null');
    if (Array.isArray(z) && z.length) zones = z; } catch(e) {}
  if (nearFree) zones = [
    { name:`قريب ضمن ${nearMinutes} دقائق`, fee:0, min_order:0, free_over:freeOver, near:true },
    { name:`أبعد من ${nearMinutes} دقائق داخل ${city}`, fee:defaultFee,
      min_order:minOrder, free_over:freeOver, near:false },
  ];
  const rule = nearFree
    ? `التوصيل مجاني للقريب ضمن ${nearMinutes} دقائق من الفرع المنفذ، ومجاني لأي طلب ${freeOver} ر.س فأكثر داخل ${city}، و${defaultFee} ر.س للطلب تحت ${freeOver} ر.س والأبعد من ${nearMinutes} دقائق`
    : `رسوم التوصيل ${defaultFee} ر.س، حد أدنى ${minOrder} ر.س، مجاني فوق ${freeOver} ر.س`;
  const label = approved
    ? `رسوم توصيل معتمدة من أبو مانع: ${rule}.`
    : 'قيم افتراضية قابلة للتعديل من الإعدادات — ليست أسعاراً معتمدة بعد';
  return { zones, approved, near_free:nearFree, near_minutes:nearMinutes,
    default_fee:defaultFee, min_order:minOrder, free_over:freeOver,
    rule, policy_label:label, defaults_label:label,
    proximity_basis:'القرب يُحسب تقديرياً من إحداثيات الفرع المنفذ وموقع العميل (مسافة مستقيمة × معامل طريق 1.3 ÷ 30 كم/ساعة)؛ بلا موقع يختار العميل أو المشرف «قريب ضمن 5 دقائق» ويؤكده المشرف عند الشك' };
}
const validCoord=(lat,lng)=>Number.isFinite(Number(lat))&&Number.isFinite(Number(lng))
  &&Math.abs(Number(lat))<=90&&Math.abs(Number(lng))<=180&&(Number(lat)!==0||Number(lng)!==0);
function haversineKm(aLat,aLng,bLat,bLng){
  const rad=d=>Number(d)*Math.PI/180, R=6371;
  const dLat=rad(bLat-aLat), dLng=rad(bLng-aLng);
  const h=Math.sin(dLat/2)**2+Math.cos(rad(aLat))*Math.cos(rad(bLat))*Math.sin(dLng/2)**2;
  return 2*R*Math.asin(Math.sqrt(h));
}
/** Estimated drive minutes from straight-line distance. No routing API is
 * claimed: road factor 1.3 at 30 km/h, shown to the customer as an estimate. */
function estimateDriveMinutes(distanceKm){ return distanceKm*1.3/30*60; }
/** Quote only; min-order enforcement lives in createOrder. Free-over is
 * judged on the discounted subtotal. Pickup is always free, no minimum.
 * Approved Durat rule: near (<= near_minutes) free at any subtotal;
 * subtotal >= free_over free anywhere in the branch city (Unaizah/Riyadh); otherwise default fee. */
function quoteDelivery(settings, { fulfillment='pickup', zone=null, subtotal=0,
    near=null, customer_lat=null, customer_lng=null, branch_lat=null, branch_lng=null, branch_city=null }={}) {
  const city=String(branch_city||'عنيزة').trim()||'عنيزة'; const cfg = deliveryConfig(settings, city);
  if (fulfillment !== 'delivery')
    return { fulfillment:'pickup', zone:null, fee:0, min_order:0, free_over:null,
      free_applied:false, reason:'استلام من الفرع — بلا رسوم توصيل', near:false,
      distance_km:null, eta_minutes:null, proximity_source:null,
      needs_supervisor_confirmation:false };
  const z = cfg.zones.find(x=>x.name===zone) || null;
  // Legacy zone names still understood (admin/WhatsApp/API callers).
  let explicitNear = near===true||near==='1'||near==='near' ? true
    : near===false||near==='0'||near==='far' ? false : null;
  if (explicitNear===null && zone) {
    if (/قريب|ضمن\s*5/.test(String(zone))) explicitNear=true;
    else if (/بعيد|أبعد|داخل|أطراف/.test(String(zone))) explicitNear=false;
  }
  let distanceKm=null, etaMinutes=null, nearByCoords=null;
  if (validCoord(branch_lat,branch_lng)&&validCoord(customer_lat,customer_lng)) {
    distanceKm=round2(haversineKm(branch_lat,branch_lng,customer_lat,customer_lng));
    etaMinutes=round2(estimateDriveMinutes(distanceKm));
    nearByCoords=etaMinutes<=cfg.near_minutes;
  }
  // Far outside the branch city (>60km): order is not blocked, but the
  // supervisor must confirm before dispatch — free-over-50 must not
  // silently promise free delivery hundreds of km away.
  const farAway=distanceKm!==null&&distanceKm>60;
  const farNote=farAway?`؛ موقع العميل يبعد ${distanceKm} كم عن الفرع فيؤكد المشرف إمكان التوصيل قبل الإرسال`:'';
  if (!cfg.near_free) {
    const fee0 = z ? Number(z.fee) : cfg.default_fee;
    const min = z && z.min_order!==undefined ? Number(z.min_order) : cfg.min_order;
    const freeOver = z && z.free_over!==undefined ? Number(z.free_over) : cfg.free_over;
    const free = freeOver>0 && subtotal>=freeOver;
    return { fulfillment:'delivery', zone:z?z.name:(zone||null), fee:free?0:fee0,
      fee_before_free:fee0, min_order:min, free_over:freeOver, free_applied:free,
      near:explicitNear, distance_km:distanceKm, eta_minutes:etaMinutes,
      proximity_source:nearByCoords!==null?'coordinates':(explicitNear!==null?'choice':null),
      needs_supervisor_confirmation:farAway,
      reason:(free?`توصيل مجاني لأن طلبك ${subtotal} ر.س (${freeOver} ر.س فأكثر)`
        :`رسوم توصيل ${fee0} ر.س`)+farNote };
  }
  const freeOver=cfg.free_over, fee0=cfg.default_fee;
  const base={ fulfillment:'delivery', fee_before_free:fee0, min_order:cfg.min_order,
    free_over:freeOver, distance_km:distanceKm, eta_minutes:etaMinutes };
  if (freeOver>0 && subtotal>=freeOver)
    return { ...base, zone:`طلب ${freeOver} ر.س فأكثر داخل ${city}`, fee:0, free_applied:true,
      near:nearByCoords??explicitNear,
      proximity_source:nearByCoords!==null?'coordinates':(explicitNear!==null?'choice':null),
      needs_supervisor_confirmation:farAway,
      reason:`توصيل مجاني لأن طلبك ${subtotal} ر.س (${freeOver} ر.س فأكثر داخل ${city})`+farNote };
  if (nearByCoords===true)
    return { ...base, zone:`قريب ضمن ${cfg.near_minutes} دقائق`, fee:0, free_applied:true,
      near:true, proximity_source:'coordinates', needs_supervisor_confirmation:false,
      reason:`توصيل مجاني لأن موقعك قريب من الفرع المنفذ تقديرياً (${distanceKm} كم، نحو ${etaMinutes} دقيقة قيادة تقديرية ضمن ${cfg.near_minutes} دقائق)` };
  if (nearByCoords===false)
    return { ...base, zone:`أبعد من ${cfg.near_minutes} دقائق داخل ${city}`, fee:fee0,
      free_applied:false, near:false, proximity_source:'coordinates',
      needs_supervisor_confirmation:explicitNear===true||farAway,
      reason:`رسوم توصيل ${fee0} ر.س لأن طلبك تحت ${freeOver} ر.س وموقعك أبعد من ${cfg.near_minutes} دقائق تقديرياً (${distanceKm} كم، نحو ${etaMinutes} دقيقة قيادة تقديرية)${explicitNear===true?'؛ اخترت «قريب» فيؤكد المشرف القرب عند المراجعة':''}`+farNote };
  if (explicitNear===true)
    return { ...base, zone:`قريب ضمن ${cfg.near_minutes} دقائق`, fee:0, free_applied:true,
      near:true, proximity_source:'choice', needs_supervisor_confirmation:true,
      reason:`توصيل مجاني لاختيارك «قريب ضمن ${cfg.near_minutes} دقائق» — يؤكد المشرف القرب عند مراجعة الطلب` };
  return { ...base, zone:`أبعد من ${cfg.near_minutes} دقائق داخل ${city}`, fee:fee0,
    free_applied:false, near:false,
    proximity_source:explicitNear===false?'choice':null,
    needs_supervisor_confirmation:false,
    reason:`رسوم توصيل ${fee0} ر.س لأن طلبك تحت ${freeOver} ر.س ولم يُؤكد أنك قريب ضمن ${cfg.near_minutes} دقائق؛ أرفق موقعك أو اختر «قريب» إن كنت قريباً` };
}

/* ---------- 2) scheduled slots + branch suggestion ---------- */
const toMin = t => { const [h,m]=String(t).split(':').map(Number); return h*60+(m||0); };
const toTime = m => `${String(Math.floor(m/60)).padStart(2,'0')}:${String(m%60).padStart(2,'0')}`;
function slotConfig(settings={}) {
  const open = settings.open_time||'12:00';
  const close = settings.close_time_slots||settings.close_time||'23:00';
  const approved = settings.work_hours_approved==='1';
  const overnight = toMin(close)<=toMin(open);
  const label = approved
    ? `أوقات عمل معتمدة: يومياً ${open}–${close}${overnight?' (بعد منتصف الليل)':''}`
    : 'أوقات افتراضية قابلة للتعديل من الإعدادات — ليست أوقات عمل معتمدة بعد';
  return { open, close, approved, overnight,
    enforced: settings.work_hours_enforced==='1',
    minutes: Math.max(15, Number(settings.slot_minutes||60)),
    capacity: Math.max(1, Number(settings.slot_capacity_per_branch||10)),
    policy_label:label, defaults_label:label };
}
function slotTimes(settings) {
  const c = slotConfig(settings); const out=[];
  // Overnight close (09:00-01:00): end rolls past midnight; last slot
  // 00:00-01:00. Times wrap modulo 24h, order stays business-day order.
  let end = toMin(c.close); if (end<=toMin(c.open)) end+=1440;
  for (let m=toMin(c.open); m+c.minutes<=end; m+=c.minutes) out.push(toTime(m%1440));
  return out;
}
const addDaysStr=(date,n)=>{const d=new Date(date+'T12:00:00Z');d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10);};
/** Slots for a date with booked counts per branch (cancelled excluded). */
async function listSlots(db, orgId, settings, date=mv.today()) {
  const c = slotConfig(settings);
  const branches = await db.prepare('SELECT id,name_ar FROM branches WHERE org_id=? ORDER BY id').all(orgId);
  // Overnight slots after midnight carry the NEXT calendar date so a
  // 00:00 slot picked at 23:30 is tomorrow 00:00, not today 00:00 (past).
  const slotDate = t => (c.overnight && toMin(t)<toMin(c.open)) ? addDaysStr(date,1) : date;
  const booked = await db.prepare(`SELECT branch_id,scheduled_slot,COUNT(*) n FROM orders
    WHERE org_id=? AND (scheduled_slot LIKE ? OR scheduled_slot LIKE ?) AND status!='cancelled' GROUP BY branch_id,scheduled_slot`)
    .all(orgId, date+'T%', addDaysStr(date,1)+'T%');
  const count = (b,slot)=>Number(booked.find(r=>r.branch_id===b&&r.scheduled_slot===slot)?.n||0);
  return { date, ...c, branches:branches.map(b=>({ branch_id:b.id, branch:b.name_ar,
    slots: slotTimes(settings).map(t=>{ const slot=`${slotDate(t)}T${t}`; const n=count(b.id,slot);
      return { slot, time:t, date:slotDate(t), after_midnight:slotDate(t)!==date,
        booked:n, capacity:c.capacity, remaining:Math.max(0,c.capacity-n), full:n>=c.capacity }; }) })) };
}
async function validateSlot(db, orgId, settings, branchId, slot, at=null) {
  if (!slot) return null;
  const m = String(slot).match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/);
  if (!m || !slotTimes(settings).includes(m[2]))
    throw err('فتحة الاستلام غير صالحة؛ اختر فتحة من القائمة');
  // Slot is Riyadh wall time; reject past slots (15-min grace for a slot
  // starting now) and bookings absurdly far ahead.
  const slotUtc = Date.parse(`${m[1]}T${m[2]}:00+03:00`);
  const nowMs=at?new Date(at).getTime():Date.now();
  if (!Number.isFinite(slotUtc) || slotUtc < nowMs - 15*60000)
    throw err('فتحة الاستلام في الماضي؛ اختر فتحة قادمة');
  if (slotUtc > nowMs + 14*864e5)
    throw err('فتحة الاستلام بعيدة جداً؛ الحجز حتى 14 يوماً');
  const c = slotConfig(settings);
  const n = Number((await db.prepare(`SELECT COUNT(*) n FROM orders WHERE org_id=? AND branch_id=?
    AND scheduled_slot=? AND status!='cancelled'`).get(orgId,branchId,slot)).n);
  if (n>=c.capacity) throw err('هذه الفتحة ممتلئة في هذا الفرع؛ اختر فتحة أو فرعاً آخر');
  return slot;
}
/** Suggest الفاخرية/القادسية by slot load (or today's active orders) vs capacity. */
async function suggestBranch(db, orgId, settings, slot=null) {
  const c = slotConfig(settings);
  const branches = await db.prepare('SELECT id,name_ar FROM branches WHERE org_id=? ORDER BY id').all(orgId);
  const rows=[];
  for (const b of branches) {
    const active = slot
      ? Number((await db.prepare(`SELECT COUNT(*) n FROM orders WHERE org_id=? AND branch_id=? AND scheduled_slot=? AND status!='cancelled'`).get(orgId,b.id,slot)).n)
      : Number((await db.prepare(`SELECT COUNT(*) n FROM orders WHERE org_id=? AND branch_id=? AND status IN ('new','confirmed','preparing','ready','out_for_delivery')`).get(orgId,b.id)).n);
    rows.push({ branch_id:b.id, branch:b.name_ar, booked:active, capacity:c.capacity,
      remaining:Math.max(0,c.capacity-active), load_pct:Math.round(active/c.capacity*100) });
  }
  const best = [...rows].sort((a,b)=>a.booked-b.booked)[0];
  return { slot:slot||null, suggested_branch_id:best?.branch_id??null, suggested_branch:best?.branch??null,
    branches:rows, basis:'الأقل طلبات قائمة في الفتحة مقابل الطاقة المضبوطة (اقتراح فقط، العميل يختار)' };
}

/* ---------- 5) coupons ---------- */
async function createCoupon(db, user, p={}) {
  if (user.role!=='owner') throw err('إنشاء الكوبونات للإدارة العليا فقط','FORBIDDEN');
  const code = String(p.code||'').trim().toUpperCase();
  if (!/^[A-Z0-9_-]{3,24}$/.test(code)) throw err('رمز الكوبون 3-24 حرفاً/رقماً لاتينياً');
  if (!['percent','fixed','free_delivery'].includes(p.kind)) throw err('نوع كوبون غير معروف');
  const value = num(p.value??0,'قيمة الكوبون');
  if (p.kind==='percent' && (value<=0||value>100)) throw err('نسبة الخصم بين 1 و100');
  if (p.kind==='fixed' && value<=0) throw err('قيمة الخصم أكبر من صفر');
  const id = Number((await db.prepare(`INSERT INTO coupons(org_id,code,name,kind,value,min_subtotal,max_uses,per_phone_limit,starts_at,expires_at,active,created_by,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,1,?,?)`).run(user.org_id,code,p.name||null,p.kind,value,
    num(p.min_subtotal??0,'حد الكوبون الأدنى'), p.max_uses?num(p.max_uses,'حد الاستخدام'):null,
    p.per_phone_limit?num(p.per_phone_limit,'حد العميل'):null, p.starts_at||null, p.expires_at||null,
    user.id, now())).lastInsertRowid).valueOf();
  await audit(db,{orgId:user.org_id,userId:user.id,action:'coupon.create',entity:`coupon:${id}`,details:{code,kind:p.kind,value}});
  return db.prepare('SELECT * FROM coupons WHERE id=?').get(id);
}
async function updateCoupon(db, user, id, p={}) {
  if (user.role!=='owner') throw err('تعديل الكوبونات للإدارة العليا فقط','FORBIDDEN');
  const cur = await db.prepare('SELECT * FROM coupons WHERE id=? AND org_id=?').get(id,user.org_id);
  if (!cur) throw err('كوبون غير موجود','NOT_FOUND');
  await db.prepare('UPDATE coupons SET active=?,expires_at=?,max_uses=? WHERE id=?').run(
    p.active===undefined?cur.active:(p.active?1:0), p.expires_at===undefined?cur.expires_at:p.expires_at,
    p.max_uses===undefined?cur.max_uses:p.max_uses, id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'coupon.update',entity:`coupon:${id}`,details:p});
  return db.prepare('SELECT * FROM coupons WHERE id=?').get(id);
}
/** Validate + compute discount (free_delivery handled by caller via flag). */
async function validateCoupon(db, orgId, code, subtotal, phone=null, at=new Date()) {
  const c = await db.prepare('SELECT * FROM coupons WHERE org_id=? AND code=?').get(orgId,String(code||'').trim().toUpperCase());
  if (!c || !c.active) throw err('كوبون غير صالح');
  const t = at.toISOString();
  if (c.starts_at && t<c.starts_at) throw err('الكوبون لم يبدأ بعد');
  if (c.expires_at && t>c.expires_at) throw err('الكوبون منتهي');
  if (c.max_uses!==null && c.used_count>=c.max_uses) throw err('اكتمل حد استخدام الكوبون');
  if (subtotal < (c.min_subtotal||0)) throw err(`الكوبون يتطلب طلباً لا يقل عن ${c.min_subtotal} ر.س`);
  // First-order coupon (owner-approved in store-plus): only a phone with
  // no prior non-cancelled order may use it; checked server-side always.
  const foRows = await db.prepare(`SELECT key,value FROM settings WHERE org_id=?
    AND key IN ('incentive_first_order_enabled','incentive_first_order_coupon_code')`)
    .all(orgId).catch(()=>[]);
  const fo = Object.fromEntries(foRows.map(r=>[r.key,r.value]));
  if (fo.incentive_first_order_enabled==='1'
      && String(fo.incentive_first_order_coupon_code||'').toUpperCase()===c.code) {
    if (!phone) throw err('كوبون أول طلب يحتاج رقم جوالك للتحقق أنه أول طلب');
    const prior = Number((await db.prepare(`SELECT COUNT(*) n FROM orders
      WHERE org_id=? AND customer_phone LIKE ? AND status!='cancelled'`)
      .get(orgId,'%'+normalizePhone(phone).slice(-9))).n);
    if (prior>0) throw err('كوبون أول طلب لعملاء المتجر الجدد فقط؛ سبق لهذا الرقم طلب');
  }
  if (c.per_phone_limit && phone) {
    const n = Number((await db.prepare(`SELECT COUNT(*) n FROM orders WHERE org_id=? AND coupon_code=?
      AND customer_phone LIKE ? AND status!='cancelled'`).get(orgId,c.code,'%'+normalizePhone(phone).slice(-9))).n);
    if (n>=c.per_phone_limit) throw err('استخدمت هذا الكوبون بالحد المسموح لرقمك');
  }
  const discount = c.kind==='percent' ? round2(subtotal*c.value/100)
    : c.kind==='fixed' ? Math.min(c.value, subtotal) : 0;
  return { coupon:c, code:c.code, kind:c.kind, discount, free_delivery:c.kind==='free_delivery' };
}
async function listCoupons(db, user) {
  assertCan(user,'coupons.read');
  const rows = await db.prepare('SELECT * FROM coupons WHERE org_id=? ORDER BY id DESC').all(user.org_id);
  for (const c of rows) { // impact: uses + revenue/discount of its (non-cancelled) orders
    const s = await db.prepare(`SELECT COUNT(*) orders,COALESCE(SUM(total_sar),0) revenue,
      COALESCE(SUM(discount_sar),0) discount FROM orders WHERE org_id=? AND coupon_code=? AND status!='cancelled'`)
      .get(user.org_id,c.code);
    c.impact = { uses:c.used_count, orders:Number(s.orders), revenue_sar:round2(Number(s.revenue)),
      discount_sar:round2(Number(s.discount)) };
  }
  return rows;
}

/* ---------- 6) customers, addresses, loyalty ---------- */
async function upsertCustomer(db, orgId, phone, name=null) {
  const p = normalizePhone(phone);
  let c = await db.prepare('SELECT * FROM customers WHERE org_id=? AND phone=?').get(orgId,p);
  if (!c) { const id=Number((await db.prepare('INSERT INTO customers(org_id,phone,name,created_at,updated_at) VALUES(?,?,?,?,?)')
      .run(orgId,p,name,now(),now())).lastInsertRowid);
    c = await db.prepare('SELECT * FROM customers WHERE id=?').get(id);
  } else if (name && name!==c.name)
    await db.prepare('UPDATE customers SET name=?,updated_at=? WHERE id=?').run(name,now(),c.id);
  return c;
}
async function saveAddress(db, customerId, address, zone=null, label='المنزل') {
  if (!address) return null;
  await db.prepare(`INSERT INTO customer_addresses(customer_id,label,address,zone,created_at) VALUES(?,?,?,?,?)
    ON CONFLICT(customer_id,label,address) DO NOTHING`).run(customerId,label||'المنزل',address,zone,now());
}
async function loyaltyMove(db, orgId, customerId, orderId, kind, points, note=null) {
  if (!points) return;
  await db.prepare('INSERT INTO loyalty_ledger(org_id,customer_id,order_id,kind,points,note,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(orgId,customerId,orderId,kind,points,note,now());
  await db.prepare('UPDATE customers SET points_balance=points_balance+?,updated_at=? WHERE id=?')
    .run(points,now(),customerId);
}
/** Identity = phone + a tracking token from a previous order. Phone alone
 * NEVER returns data; no customer passwords. Limit: anyone holding an old
 * tracking link can view addresses/points — OTP waits for WhatsApp Business. */
async function customerProfile(db, orgId, phone, token) {
  const p = normalizePhone(phone);
  const proof = await db.prepare(`SELECT id FROM orders WHERE org_id=? AND tracking_token=?
    AND customer_phone LIKE ?`).get(orgId,String(token||''),'%'+p.slice(-9));
  if (!proof) throw err('تحقق غير صالح: أدخل رقم الجوال ورمز تتبع طلب سابق','FORBIDDEN');
  const c = await upsertCustomer(db,orgId,p);
  const addresses = await db.prepare('SELECT label,address,zone FROM customer_addresses WHERE customer_id=? ORDER BY id DESC').all(c.id);
  const last = await db.prepare(`SELECT * FROM orders WHERE org_id=? AND customer_phone LIKE ?
    ORDER BY id DESC LIMIT 1`).get(orgId,'%'+p.slice(-9));
  const lastItems = last ? await db.prepare('SELECT product_id,product_name,unit,qty,unit_price FROM order_items WHERE order_id=?').all(last.id) : [];
  const orderRows = await db.prepare(`SELECT id,code,branch_id,status,total_sar,scheduled_slot,created_at
    FROM orders WHERE org_id=? AND customer_phone LIKE ? ORDER BY id DESC LIMIT 10`).all(orgId,'%'+p.slice(-9));
  const orders = [];
  for (const o of orderRows) orders.push({ ...o,
    items: await db.prepare('SELECT product_id,product_name,unit,qty,unit_price FROM order_items WHERE order_id=?').all(o.id) });
  return { phone:p, name:c.name, points_balance:c.points_balance, addresses, orders,
    loyalty_note:'نقطة لكل 10 ر.س تُحتسب عند التسليم؛ النقطة = 1 ر.س خصم بحد 20% من قيمة الأصناف (قابل للضبط)',
    last_order: last ? { code:last.code, branch_id:last.branch_id, status:last.status,
      total_sar:last.total_sar, items:lastItems } : null };
}

/* ---------- 4) rating / complaint after delivery ---------- */
async function submitFeedback(db, orgId, { code, token, rating, complaint=null }={}) {
  const o = await db.prepare('SELECT * FROM orders WHERE org_id=? AND code=?').get(orgId,String(code||'').trim().toUpperCase());
  if (!o || !token || (token!==o.rating_token && token!==o.tracking_token))
    throw err('رابط تقييم غير صالح','FORBIDDEN');
  if (o.status!=='delivered') throw err('التقييم بعد التسليم فقط');
  const r = rating===undefined||rating===null?null:Number(rating);
  if (r!==null && (!Number.isInteger(r)||r<1||r>5)) throw err('التقييم من 1 إلى 5');
  if (r===null && !String(complaint||'').trim()) throw err('أدخل تقييماً أو شكوى');
  const existing = await db.prepare('SELECT id FROM order_feedback WHERE order_id=?').get(o.id);
  if (existing) throw err('سُجل تقييم/شكوى لهذا الطلب سابقاً');
  const id = Number((await db.prepare(`INSERT INTO order_feedback(org_id,order_id,branch_id,courier_id,rating,complaint,created_at)
    VALUES(?,?,?,?,?,?,?)`).run(orgId,o.id,o.branch_id,o.courier_id,r,
    String(complaint||'').trim()||null,now())).lastInsertRowid);
  await audit(db,{orgId,userId:null,action:'order.feedback',entity:`order:${o.id}`,details:{rating:r,complaint:!!complaint}});
  return { id, order_code:o.code, branch_id:o.branch_id, courier_id:o.courier_id, rating:r,
    note:'رُبط التقييم/الشكوى بالطلب والفرع والمندوب' };
}
async function listFeedback(db, user) {
  assertCan(user,'feedback.read');
  const ids = await allowedBranchIds(db,user);
  const rows = await db.prepare(`SELECT f.*,o.code order_code,b.name_ar branch,u.name courier_name
    FROM order_feedback f JOIN orders o ON o.id=f.order_id JOIN branches b ON b.id=f.branch_id
    LEFT JOIN users u ON u.id=f.courier_id WHERE f.org_id=? AND f.branch_id IN (${ids.map(()=>'?').join(',')})
    ORDER BY f.id DESC LIMIT 100`).all(user.org_id,...ids);
  const rated = rows.filter(r=>r.rating);
  return { rows, summary:{ count:rows.length, complaints:rows.filter(r=>r.complaint).length,
    avg_rating: rated.length?round2(rated.reduce((s,r)=>s+r.rating,0)/rated.length):null } };
}

/* ---------- 3) stock-out prediction + transfer suggestion (alert only) ---------- */
async function stockoutForecast(db, user, settings, at=new Date()) {
  assertCan(user,'stockout');
  const threshold = Number(settings.stockout_threshold_hours||3);
  const openMin = toMin(slotConfig(settings).open), closeMin = toMin(slotConfig(settings).close);
  const riyadh = new Date(at.toLocaleString('en-US',{timeZone:'Asia/Riyadh'}));
  const elapsedH = Math.max(1,(riyadh.getHours()*60+riyadh.getMinutes()-openMin)/60);
  const operatingH = Math.max(1,(closeMin-openMin)/60);
  const date = mv.today(); const perBranch={};
  for (const branchId of await allowedBranchIds(db,user)) {
    const view = await mv.dayView(db,user,branchId,date);
    perBranch[branchId] = { branch:view.day.branch, lines:{} };
    for (const l of view.lines) {
      const pending = Number((await db.prepare(`SELECT COALESCE(SUM(oi.qty),0) s FROM order_items oi
        JOIN orders o ON o.id=oi.order_id WHERE o.branch_id=? AND oi.product_id=?
        AND o.status IN ('new','confirmed','preparing','ready','out_for_delivery')`).get(branchId,l.product_id)).s);
      // historical daily sold (closed days, last 7) for a baseline rate
      const hist = await db.prepare(`SELECT dl.* FROM day_lines dl JOIN branch_days d ON d.id=dl.day_id
        WHERE d.branch_id=? AND dl.product_id=? AND d.status='closed' AND d.date<? ORDER BY d.date DESC LIMIT 7`)
        .all(branchId,l.product_id,date);
      const histSold = hist.map(h=>(h.carryover+h.received)-(h.closing_remaining??0)
        -mv.WASTE_FIELDS.reduce((s,f)=>s+(h[f]||0),0));
      const avgDaily = histSold.length?histSold.reduce((a,b)=>a+b,0)/histSold.length:null;
      const todayRate = ((l.orders_qty||0)+pending)/elapsedH;
      const histRate = avgDaily!==null?avgDaily/operatingH:0;
      const rate = Math.max(todayRate,histRate);
      const remainingEst = l.available - l.waste_total - l.transfer_out - (l.orders_qty||0) - pending;
      const hoursLeft = rate>0 ? remainingEst/rate : null;
      perBranch[branchId].lines[l.product_id] = { product_id:l.product_id, product:l.product_name, unit:l.unit,
        available:l.available, delivered_today:l.orders_qty||0, pending_orders:pending,
        remaining_est:round2(remainingEst), rate_per_hour:round2(rate),
        avg_daily_sold:avgDaily===null?null:round2(avgDaily),
        hours_left:hoursLeft===null?null:round2(hoursLeft),
        at_risk: l.available>0 && hoursLeft!==null && hoursLeft<threshold,
        basis:'معدل = الأعلى بين (مسلّم+قائم اليوم ÷ ساعات العمل المنقضية) و(متوسط مباع 7 أيام إغلاق ÷ ساعات العمل)؛ تقدير لا رقم فعلي' };
    }
  }
  const branchIds = Object.keys(perBranch).map(Number); const alerts=[];
  for (const branchId of branchIds) for (const l of Object.values(perBranch[branchId].lines)) {
    if (!l.at_risk) continue;
    const otherId = branchIds.find(id=>id!==branchId);
    const other = otherId?perBranch[otherId].lines[l.product_id]:null;
    const surplus = other?Math.max(0,other.remaining_est):0;
    const need = Math.max(0, Math.ceil(l.rate_per_hour*threshold - l.remaining_est));
    const suggestQty = Math.min(need, Math.floor(surplus));
    l.transfer_suggestion = other && suggestQty>0
      ? { from_branch:perBranch[otherId].branch, from_branch_id:otherId, qty:suggestQty,
          note:'اقتراح تحويل فقط — لا تحويل تلقائي؛ ينفذه الموظف من تبويب التحويلات' } : null;
    const dedupe = `stockout:${branchId}:${date}:${l.product_id}`;
    const r = await db.prepare(`INSERT INTO alerts(org_id,branch_id,kind,level,title,details,dedupe_key,created_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING`).run(user.org_id,branchId,'stockout',1,
      `نفاد متوقع — ${perBranch[branchId].branch}: ${l.product} خلال ~${l.hours_left} ساعة (متبقٍ تقديري ${l.remaining_est} ${l.unit})${l.transfer_suggestion?`؛ اقتراح تحويل ${suggestQty} من ${l.transfer_suggestion.from_branch}`:''}`,
      JSON.stringify(l), dedupe, now());
    if (Number(r.changes)>0) alerts.push(l.product);
  }
  return { date, threshold_hours:threshold, branches:Object.entries(perBranch).map(([id,b])=>
    ({ branch_id:Number(id), branch:b.branch, lines:Object.values(b.lines) })),
    new_alerts:alerts, note:'تنبيه داخل النظام واقتراح تحويل فقط — لا تحويل تلقائي' };
}

/* ---------- 7) courier board ---------- */
async function courierBoard(db, user) {
  if (user.role!=='courier' && user.role!=='owner' && user.role!=='branch_manager' && user.role!=='branch_supervisor')
    throw err('لوحة المندوب للمندوب والإدارة','FORBIDDEN');
  const rows = user.role==='courier'
    ? await db.prepare(`SELECT o.*,b.name_ar branch FROM orders o JOIN branches b ON b.id=o.branch_id
        WHERE o.org_id=? AND o.courier_id=? AND o.status IN ('ready','out_for_delivery')
        ORDER BY COALESCE(o.scheduled_slot,o.created_at),COALESCE(o.customer_neighborhood,o.delivery_zone,''),o.id`).all(user.org_id,user.id)
    : await db.prepare(`SELECT o.*,b.name_ar branch,u.name courier_name FROM orders o JOIN branches b ON b.id=o.branch_id
        LEFT JOIN users u ON u.id=o.courier_id WHERE o.org_id=? AND o.courier_id IS NOT NULL
        AND o.status IN ('ready','out_for_delivery') ORDER BY COALESCE(o.scheduled_slot,o.created_at),COALESCE(o.customer_neighborhood,o.delivery_zone,''),o.id`).all(user.org_id);
  const out=[];
  for (const o of rows) {
    const items = await db.prepare('SELECT product_name,unit,qty FROM order_items WHERE order_id=?').all(o.id);
    const proof = await db.prepare('SELECT kind,created_at FROM delivery_proofs WHERE order_id=? ORDER BY id DESC LIMIT 1').get(o.id);
    delete o.tracking_token; delete o.delivery_code; delete o.rating_token;
    out.push({ ...o, items, proof:proof||null,
      customer_whatsapp:`https://wa.me/${normalizePhone(o.customer_phone)}?text=${encodeURIComponent('طلب درة العنب '+o.code+' في الطريق إليك')}`,
      customer_call_link:'tel:'+normalizePhone(o.customer_phone),
      maps_link:o.customer_address?`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(o.customer_address+' عنيزة')}`:null });
  }
  return { orders:out, note:'طلبات اليوم النشطة مرتبة بالفتحة ثم الحي؛ التأكيد برمز العميل أو صورة تسليم' };
}
async function saveDeliveryProof(db, orderId, courierId, { filename, mime, data_base64 }={}) {
  if (!/^image\/(png|jpeg|webp)$/.test(mime||'')) throw err('صورة التسليم PNG أو JPEG أو WebP');
  const buf = Buffer.from(String(data_base64||''),'base64');
  if (!buf.length || buf.length>5*1024*1024) throw err('حجم صورة التسليم غير صالح (الحد 5MB)');
  const id = Number((await db.prepare('INSERT INTO delivery_proofs(order_id,courier_id,kind,filename,mime,data,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(orderId,courierId,'photo',filename||'delivery',mime,buf,now())).lastInsertRowid);
  return { id, kind:'photo' };
}

/* ---------- 8) weekly export (in-system; external upload needs owner link) ---------- */
async function weeklyExportRows(db, user, { from=null, to=null }={}) {
  assertCan(user,'export');
  const end = to||mv.today(); const start = from||mv.addDaysSafe?.(end,-6) ||
    new Date(new Date(end+'T12:00:00Z').getTime()-6*864e5).toISOString().slice(0,10);
  const movement = await mv.historyRows(db,user,{from:start,to:end});
  const ids = await allowedBranchIds(db,user);
  const orders = await db.prepare(`SELECT o.code,o.created_at,o.status,o.channel,b.name_ar branch,
    o.fulfillment,o.scheduled_slot,o.subtotal_sar,o.discount_sar,o.delivery_fee,o.total_sar,o.coupon_code
    FROM orders o JOIN branches b ON b.id=o.branch_id WHERE o.org_id=?
    AND o.branch_id IN (${ids.map(()=>'?').join(',')}) AND substr(o.created_at,1,10) BETWEEN ? AND ?
    ORDER BY o.id`).all(user.org_id,...ids,start,end);
  return { from:start, to:end, movement, orders };
}
function exportStatus(settings={}, lastRun=null) {
  const enabled = settings.export_schedule_enabled==='1';
  return { schedule_enabled:enabled,
    schedule_day: settings.export_schedule_day||'saturday',
    schedule_time: settings.export_schedule_time||'09:00',
    last_run:lastRun||null,
    honest_note:'التصدير داخل النظام عند الطلب (CSV/XLSX قابل للتنزيل) ويُسجل كل تشغيل. '
      +'الجدولة التلقائية والرفع إلى Google Sheets/Drive غير مفعّلة: تحتاج ربطاً/جدولة خارجية '
      +'من أبو مانع (حساب Google + مجدول) — لا ندّعي جدولة غير موجودة.' };
}

/* ---------- 9) staff roles ---------- */
async function createStaff(db, user, { name, email, password, phone=null, role, branch_ids=[], lab_keys=[] }={}) {
  if (user.role!=='owner') throw err('إنشاء حسابات الموظفين للإدارة العليا فقط','FORBIDDEN');
  if (!ROLES[role] || role==='owner') throw err('دور غير معروف');
  if (!String(name||'').trim()||!/^[^@\s]+@[^@\s]+$/.test(String(email||''))) throw err('الاسم والبريد مطلوبان بصيغة صحيحة');
  if (String(password||'').length<12) throw err('كلمة المرور 12 حرفاً فأكثر');
  const id = Number((await db.prepare('INSERT INTO users(org_id,email,name,role,password_hash,created_at,phone) VALUES(?,?,?,?,?,?,?)')
    .run(user.org_id,String(email).trim().toLowerCase(),String(name).trim(),role,hashPassword(password),now(),phone)).lastInsertRowid);
  for (const b of branch_ids) { await assertBranchAccess(db,user,b);
    await db.prepare('INSERT INTO user_branches(user_id,branch_id) VALUES(?,?) ON CONFLICT DO NOTHING').run(id,Number(b)); }
  const { ensureLabs, listLabsRaw } = require('./lab-access');
  await ensureLabs(db,user.org_id).catch(()=>[]);
  const validLabs=new Set((await listLabsRaw(db,user.org_id).catch(()=>[])).map(l=>l.lab_key));
  for (const k of lab_keys||[]) { if(!validLabs.has(k)) throw err('معمل غير معروف: '+k);
    await db.prepare('INSERT INTO user_labs(org_id,user_id,lab_key) VALUES(?,?,?) ON CONFLICT DO NOTHING').run(user.org_id,id,k); }
  await audit(db,{orgId:user.org_id,userId:user.id,action:'staff.create',entity:`user:${id}`,details:{name,email,role,branch_ids,lab_keys}});
  return { id, name, email:String(email).trim().toLowerCase(), role, role_ar:ROLES[role], phone, lab_keys };
}
async function listStaff(db, user) {
  if (user.role!=='owner') throw err('قائمة الموظفين للإدارة العليا فقط','FORBIDDEN');
  const rows = await db.prepare('SELECT id,name,email,role,phone,created_at FROM users WHERE org_id=? ORDER BY id').all(user.org_id);
  for (const r of rows) { r.role_ar=ROLES[r.role]||r.role;
    r.branches = await db.prepare(`SELECT b.id,b.name_ar FROM branches b JOIN user_branches ub
      ON ub.branch_id=b.id WHERE ub.user_id=?`).all(r.id);
    r.lab_keys = (await db.prepare('SELECT lab_key FROM user_labs WHERE user_id=?').all(r.id).catch(()=>[])).map(x=>x.lab_key); }
  return rows;
}

/* ---------- 10) WhatsApp official: setup readiness only ---------- */
function whatsappSetup(env=process.env, settings={}) {
  const has = k=>Boolean(env[k]);
  const configured = has('WHATSAPP_TOKEN')&&has('WHATSAPP_PHONE_NUMBER_ID')&&has('WHATSAPP_VERIFY_TOKEN');
  return { official_api_configured:configured, live_activation:false,
    mode: configured?'credentials_present_not_yet_live_verified':'wa_me_links_only',
    store_wa_me_number_set: Boolean(settings.whatsapp_number),
    checklist:[
      { key:'whatsapp_business_account', label:'حساب WhatsApp Business وربطه بـMeta Business', done:false, needs:'بيانات أبو مانع' },
      { key:'WHATSAPP_PHONE_NUMBER_ID', label:'معرّف رقم الهاتف في Meta (متغير بيئة في Vercel)', done:has('WHATSAPP_PHONE_NUMBER_ID') },
      { key:'WHATSAPP_TOKEN', label:'رمز وصول دائم (System User) — لا يُحفظ في الكود', done:has('WHATSAPP_TOKEN') },
      { key:'WHATSAPP_VERIFY_TOKEN', label:'رمز تحقق Webhook يختاره أبو مانع', done:has('WHATSAPP_VERIFY_TOKEN') },
      { key:'webhook_url', label:'تسجيل Webhook: https://adraone.vercel.app/api/whatsapp/webhook', done:false, needs:'بعد ضبط الرموز' },
      { key:'templates', label:'اعتماد قوالب رسائل (تأكيد طلب/تذكير/تقييم) من Meta', done:false, needs:'حساب رسمي' },
    ],
    steps:['1) إنشاء/ربط WhatsApp Business برقم المتجر في Meta Business Suite',
      '2) إنشاء تطبيق Meta وإضافة منتج WhatsApp والحصول على Phone Number ID',
      '3) إنشاء System User token دائم وضبط المتغيرات الثلاثة في Vercel Production (لا في الكود)',
      '4) تسجيل Webhook أعلاه بنفس WHATSAPP_VERIFY_TOKEN والاشتراك في messages',
      '5) اعتماد قوالب الرسائل ثم اختبار إرسال لرقم أبو مانع قبل أي عميل'],
    note:'تجهيز فقط: لا تفعيل حي ولا إرسال رسمي دون بيانات WhatsApp Business من أبو مانع. روابط wa.me تعمل الآن.' };
}

/** OTP login: prepared but NOT enabled — no WhatsApp official/Telnyx or
 * paid SMS channel is active, so no code is ever generated or sent here.
 * When a channel is approved, implement the sender behind ADRA_OTP_CHANNEL
 * with hashed storage, 5-minute expiry, attempt + rate limits. */
function otpStatus(env = process.env) {
  const channel = String(env.ADRA_OTP_CHANNEL || '').trim();
  return { enabled: false, channel: channel || null,
    note: 'دخول رمز التحقق قريباً: قناة واتساب الرسمية/SMS غير مفعلة بعد؛ الطلب كضيف والتحقق برمز تتبع طلب سابق يعملان الآن.' };
}
async function requestOtp(db, orgId, phone, env = process.env) {
  return { ...otpStatus(env), sent: false };
}
/** Customer manages own scheduled order (proof = its tracking token):
 * cancel/reschedule only before preparation starts. */
async function manageScheduledOrder(db, orgId, { code, token, action, scheduled_slot } = {}) {
  const o = await db.prepare('SELECT * FROM orders WHERE org_id=? AND code=?')
    .get(orgId, String(code || '').trim().toUpperCase());
  if (!o || !token || token !== o.tracking_token) throw err('تحقق غير صالح لهذا الطلب', 'FORBIDDEN');
  if (!['new', 'confirmed'].includes(o.status))
    throw err('بدأ تحضير الطلب؛ التعديل أو الإلغاء عبر الفرع مباشرة');
  if (action === 'cancel') {
    await db.prepare("UPDATE orders SET status='cancelled', updated_at=? WHERE id=?").run(now(), o.id);
    await audit(db, { orgId, userId: null, action: 'order.customer_cancel', entity: `order:${o.id}` });
    return { code: o.code, status: 'cancelled' };
  }
  if (action === 'reschedule') {
    const when = new Date(scheduled_slot || '');
    if (isNaN(when) || when <= new Date() || when > new Date(Date.now() + 14 * 864e5))
      throw err('اختر موعداً مستقبلياً خلال 14 يوماً');
    await db.prepare('UPDATE orders SET scheduled_slot=?, updated_at=? WHERE id=?')
      .run(when.toISOString(), now(), o.id);
    await audit(db, { orgId, userId: null, action: 'order.customer_reschedule', entity: `order:${o.id}` });
    return { code: o.code, status: o.status, scheduled_slot: when.toISOString() };
  }
  throw err('إجراء غير معروف');
}
/** Privacy actions for the proven customer (phone + tracking token). */
async function customerPrivacy(db, orgId, { phone, token, action, name } = {}) {
  const profile = await customerProfile(db, orgId, phone, token);
  const p = normalizePhone(phone);
  const c = await db.prepare('SELECT * FROM customers WHERE org_id=? AND phone=?').get(orgId, p)
    || await db.prepare('SELECT * FROM customers WHERE org_id=? AND phone LIKE ?').get(orgId, '%' + p.slice(-9));
  if (action === 'export') return { exported_at: now(), profile };
  if (action === 'rename') {
    if (!String(name || '').trim()) throw err('الاسم مطلوب');
    if (c) await db.prepare('UPDATE customers SET name=?, updated_at=? WHERE id=?')
      .run(String(name).trim(), now(), c.id);
    return { renamed: true, name: String(name).trim() };
  }
  if (action === 'delete') {
    if (c) {
      await db.prepare('DELETE FROM customer_addresses WHERE customer_id=?').run(c.id);
      await db.prepare(`UPDATE customers SET name=NULL, points_balance=0,
        consent_source=NULL, consent_at=NULL, updated_at=? WHERE id=?`).run(now(), c.id);
    }
    await audit(db, { orgId, userId: null, action: 'customer.self_delete', entity: `customer:${c?.id || 'unknown'}` });
    return { deleted: true,
      note: 'حُذفت عناوينك واسمك ونقاطك وموافقتك التسويقية؛ سجلات الطلبات التشغيلية تبقى لدى الفرع لأغراض المحاسبة.' };
  }
  throw err('إجراء غير معروف');
}

/** Voice synonym learning (2026-12-22): a failed spoken phrase, TEXT ONLY
 * with explicit consent, becomes a pending smart_proposals row for the
 * owner to approve as a synonym. Nothing self-activates; no audio and no
 * personal data is stored (digits/phone-like sequences stripped here too). */
function sanitizeVoicePhrase(phrase) {
  const clean = String(phrase || '')
    .replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))
    .replace(/\+?\d[\d\s-]{5,}\d/g, ' ').replace(/\d+/g, ' ')
    .replace(/[^\u0600-\u06FFa-zA-Z\s]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 80);
  return clean.length >= 3 ? clean : null;
}
async function voiceSynonymProposal(db, orgId, { phrase, consent } = {}) {
  if (consent !== true) throw err('يلزم موافقة صريحة على إرسال العبارة نصاً', 'FORBIDDEN');
  const clean = sanitizeVoicePhrase(phrase);
  if (!clean) throw err('عبارة غير صالحة');
  const existing = await db.prepare(`SELECT id FROM smart_proposals
    WHERE org_id=? AND kind='voice_synonym' AND status='pending'
    AND payload_json LIKE ?`).get(orgId, '%"' + clean.replace(/[%_]/g, '') + '"%');
  if (existing) return { recorded: true, duplicate: true, status: 'pending_owner_approval' };
  const r = await db.prepare(`INSERT INTO smart_proposals(org_id,branch_id,kind,title,
    payload_json,status,created_by,created_at) VALUES(?,NULL,'voice_synonym',?,?, 'pending',NULL,?)`)
    .run(orgId, 'مرادف صوتي مقترح: ' + clean,
      JSON.stringify({ phrase: clean, source: 'store_voice_failure', consent: true }), now());
  await audit(db, { orgId, userId: null, action: 'voice.synonym_proposal',
    entity: `proposal:${r.lastInsertRowid}` });
  return { recorded: true, duplicate: false, status: 'pending_owner_approval',
    note: 'اقتراح بانتظار اعتماد المالك — لا تفعيل ذاتي.' };
}

module.exports = { normalizePhone, arabicDigits, DEFAULT_ZONES, deliveryConfig, quoteDelivery, haversineKm, estimateDriveMinutes, slotConfig, slotTimes,
  listSlots, validateSlot, suggestBranch, createCoupon, updateCoupon, validateCoupon, listCoupons,
  upsertCustomer, saveAddress, loyaltyMove, customerProfile, submitFeedback, listFeedback,
  otpStatus, requestOtp, manageScheduledOrder, customerPrivacy, voiceSynonymProposal, sanitizeVoicePhrase,
  stockoutForecast, courierBoard, saveDeliveryProof, weeklyExportRows, exportStatus,
  createStaff, listStaff, whatsappSetup, round2 };
