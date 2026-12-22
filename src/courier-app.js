'use strict';
/** Separate courier web app (/courier) backend.
 * Same ADRA database/orders/assignment as the main system — no second copy.
 * Courier sees only own assigned orders + own profile/performance.
 * Offline actions carry a client_key; replaying the same key returns the
 * stored result instead of executing twice (no duplicate delivery). */
const { now } = require('./db');
const { audit } = require('./audit');
const delivery = require('./delivery');
const ops = require('./ops');
const mv = require('./movement');
const push = require('./push');

const err = (m, code='VALIDATION') => { const e=new Error(m); e.code=code; return e; };
const ACTIVE = ['new','confirmed','preparing','ready','out_for_delivery'];

function requireCourier(user) {
  if (!user || user.role !== 'courier')
    throw err('تطبيق المناديب لحساب مندوب فقط؛ حسابات الإدارة تستخدم نظام أدرى الرئيسي','FORBIDDEN');
}
async function me(db,user) {
  requireCourier(user);
  const row = await db.prepare(`SELECT id,name,email,phone,COALESCE(active,1) active,
    COALESCE(courier_status,'available') courier_status,
    COALESCE(courier_max_active,3) courier_max_active,courier_zone,
    location_sharing,location_lat,location_lng,location_accuracy,location_updated_at,location_order_id
    FROM users WHERE id=? AND org_id=? AND role='courier'`).get(user.id,user.org_id);
  if (!row || Number(row.active)===0) throw err('حساب المندوب موقوف','FORBIDDEN');
  const branches = await db.prepare(`SELECT b.id,b.name_ar,b.city FROM branches b
    JOIN user_branches ub ON ub.branch_id=b.id WHERE ub.user_id=? ORDER BY b.id`).all(user.id);
  return { ...row, active:true, branches,
    courier_status_ar: delivery.COURIER_STATUS[row.courier_status]||row.courier_status,
    location: delivery.locationView(row,5) };
}
async function activeShift(db,user) {
  return await db.prepare(`SELECT * FROM courier_shifts WHERE org_id=? AND courier_id=?
    AND ended_at IS NULL ORDER BY id DESC LIMIT 1`).get(user.org_id,user.id) || null;
}
async function orderView(db,o) {
  const items = await db.prepare('SELECT product_name,unit,qty,unit_price FROM order_items WHERE order_id=? ORDER BY id').all(o.id);
  const phone = delivery.normalizePhone(o.customer_phone);
  const dest = delivery.validLatLng(o.customer_lat,o.customer_lng)
    ? `${o.customer_lat},${o.customer_lng}`
    : [o.customer_neighborhood,o.customer_address,o.branch_city||''].filter(Boolean).join(' ');
  return {
    id:o.id, code:o.code, status:o.status, status_ar:ops.ORDER_STATUS_AR?.[o.status]||o.status,
    branch_id:o.branch_id, branch:o.branch, channel:o.channel,
    customer_name:o.customer_name, customer_phone:o.customer_phone,
    customer_neighborhood:o.customer_neighborhood||o.delivery_zone||null,
    customer_address:o.customer_address||null, note:o.note||null,
    customer_location: delivery.validLatLng(o.customer_lat,o.customer_lng)
      ? { lat:Number(o.customer_lat), lng:Number(o.customer_lng) } : null,
    scheduled_slot:o.scheduled_slot||null, created_at:o.created_at, assigned_at:o.assigned_at||null,
    picked_up_at:o.picked_up_at||null, delivered_at:o.delivered_at||null,
    total_sar:o.total_sar, total_complete:!!Number(o.total_complete),
    delivery_fee:o.delivery_fee||0, payment_status:o.payment_status,
    items,
    call_link:'tel:+'+phone,
    whatsapp_link:`https://wa.me/${phone}?text=${encodeURIComponent('مرحباً، أنا مندوب درة العنب بخصوص طلبك '+o.code)}`,
    maps_link: dest ? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(dest)}` : null,
  };
}
async function myOrders(db,user,{includeDoneToday=true}={}) {
  const rows = await db.prepare(`SELECT o.*,b.name_ar branch,b.city branch_city FROM orders o
    JOIN branches b ON b.id=o.branch_id
    WHERE o.org_id=? AND o.courier_id=? AND o.fulfillment='delivery'
    ORDER BY CASE o.status WHEN 'out_for_delivery' THEN 0 WHEN 'ready' THEN 1
      WHEN 'preparing' THEN 2 WHEN 'confirmed' THEN 3 WHEN 'new' THEN 4 ELSE 5 END,
      COALESCE(o.scheduled_slot,o.created_at),COALESCE(o.customer_neighborhood,o.delivery_zone,''),o.id`)
    .all(user.org_id,user.id);
  const today = mv.today();
  const out=[];
  for (const o of rows) {
    const active = ACTIVE.includes(o.status);
    const doneToday = o.status==='delivered' && mv.riyadhDate(o.delivered_at)===today;
    if (active || (includeDoneToday && doneToday)) out.push(await orderView(db,o));
  }
  return out;
}
async function today(db,user,settings={}) {
  const profile = await me(db,user);
  const shift = await activeShift(db,user);
  const orders = await myOrders(db,user);
  await delivery.checkLateOrders(db,user,{lateMinutes:Number(settings.order_late_minutes||60)}).catch(()=>({created:0}));
  const perf = await delivery.courierPerformance(db,user,{date:mv.today()});
  const notifs = await delivery.listNotifications(db,user,{status:'open'});
  let branchCfg={}; try{branchCfg=JSON.parse(settings.branch_settings_json||'{}');}catch(e){}
  const branches = profile.branches.map(b=>{
    const cfg=branchCfg[b.id]||branchCfg[String(b.id)]||{};
    return { ...b, lat:delivery.validLatLng(cfg.lat,cfg.lng)?Number(cfg.lat):null,
      lng:delivery.validLatLng(cfg.lat,cfg.lng)?Number(cfg.lng):null, maps_url:cfg.maps_url||null };
  });
  const route = orders.filter(o=>['ready','out_for_delivery'].includes(o.status))
    .map((o,i)=>({ stop:i+1, order_id:o.id, code:o.code, status:o.status,
      neighborhood:o.customer_neighborhood, scheduled_slot:o.scheduled_slot,
      customer_location:o.customer_location, maps_link:o.maps_link }));
  return {
    app:'courier', server_time:now(), date:mv.today(),
    courier:{ id:profile.id,name:profile.name,email:profile.email,phone:profile.phone,
      status:profile.courier_status,status_ar:profile.courier_status_ar,
      zone:profile.courier_zone,max_active:Number(profile.courier_max_active),branches },
    shift: shift ? { id:shift.id,started_at:shift.started_at,active:true } : null,
    location: profile.location,
    orders, route,
    performance: perf.rows[0]||null,
    thresholds:{order_late_minutes:Number(settings.order_late_minutes||60),
      courier_stuck_minutes:Number(settings.courier_stuck_minutes||45),
      note:'حدود مؤقتة من فرح تُغيّر من إعدادات النظام'},
    notifications: notifs.rows, notifications_open: notifs.open_count,
    push: await push.pushConfig(db,user).catch(()=>({enabled:false,subscriptions:0})),
    map:{ provider:'OpenStreetMap + Leaflet',
      tile_url:'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      attribution:'© OpenStreetMap contributors' },
    note:'طلباتك المسندة فقط. الموقع يشارك بإذنك أثناء الوردية فقط ويمكن إيقافه في أي وقت.',
  };
}
async function startShift(db,user) {
  const profile = await me(db,user);
  let shift = await activeShift(db,user);
  if (!shift) {
    const r = await db.prepare(`INSERT INTO courier_shifts(org_id,courier_id,started_at,start_status)
      VALUES(?,?,?,?)`).run(user.org_id,user.id,now(),profile.courier_status);
    shift = await db.prepare('SELECT * FROM courier_shifts WHERE id=?').get(r.lastInsertRowid);
    await audit(db,{orgId:user.org_id,userId:user.id,action:'courier.shift.start',entity:`shift:${shift.id}`});
  }
  if (profile.courier_status==='unavailable')
    await delivery.setOwnCourierStatus(db,user,'available');
  return { ok:true, shift:{ id:shift.id,started_at:shift.started_at,active:true },
    status:'available', status_ar:'متاح' };
}
async function endShift(db,user,{note=null}={}) {
  await me(db,user);
  const shift = await activeShift(db,user);
  const outCount = Number((await db.prepare(`SELECT COUNT(*) n FROM orders
    WHERE org_id=? AND courier_id=? AND status='out_for_delivery'`).get(user.org_id,user.id)).n);
  // Location always stops with the shift; coordinates are cleared.
  await delivery.updateCourierLocation(db,user,{sharing:false});
  if (shift) {
    // Close every active shift (concurrent starts could create two).
    await db.prepare('UPDATE courier_shifts SET ended_at=?,end_note=? WHERE org_id=? AND courier_id=? AND ended_at IS NULL')
      .run(now(),note?String(note).slice(0,300):null,user.org_id,user.id);
    await audit(db,{orgId:user.org_id,userId:user.id,action:'courier.shift.end',
      entity:`shift:${shift.id}`,details:{out_for_delivery:outCount}});
  }
  await delivery.setOwnCourierStatus(db,user,'unavailable');
  return { ok:true, shift: shift?{id:shift.id,started_at:shift.started_at,ended_at:now(),active:false}:null,
    status:'unavailable', status_ar:'غير متاح', location_sharing:false,
    warning: outCount?`لديك ${outCount} طلب مع المندوب لم يُسلّم بعد؛ أُوقفت مشاركة الموقع وبقي الطلب مسنداً إليك`:null };
}
async function setStatus(db,user,status) {
  await me(db,user);
  if (status==='unavailable') return endShift(db,user);
  const r = await delivery.setOwnCourierStatus(db,user,status);
  return { ...r, shift: await activeShift(db,user) ? {active:true} : null };
}

/** One idempotent courier action (online or replayed from the offline queue). */
async function action(db,user,body={}) {
  await me(db,user);
  const clientKey = String(body.client_key||'').trim();
  if (!clientKey || clientKey.length>120) throw err('مفتاح مزامنة العميل مطلوب لمنع تكرار التنفيذ');
  const prev = await db.prepare(`SELECT * FROM courier_actions WHERE courier_id=? AND client_key=?`)
    .get(user.id,clientKey);
  if (prev) {
    let result={}; try{result=JSON.parse(prev.result_json||'{}');}catch(e){}
    return { ...result, duplicate:true, note:'نُفذ هذا الإجراء سابقاً ولم يُكرر' };
  }
  const kind = String(body.kind||'');
  const orderId = body.order_id?Number(body.order_id):null;
  // Claim the client_key BEFORE executing: concurrent replays of the same
  // offline action must not both run. Released if the action fails.
  try {
    await db.prepare(`INSERT INTO courier_actions(org_id,courier_id,client_key,kind,order_id,result_json,created_at)
      VALUES(?,?,?,?,?,?,?)`).run(user.org_id,user.id,clientKey,kind,orderId,'{}',now());
  } catch (e) {
    const prev2 = await db.prepare(`SELECT * FROM courier_actions WHERE courier_id=? AND client_key=?`)
      .get(user.id,clientKey);
    let result2={}; try{result2=JSON.parse(prev2?.result_json||'{}');}catch(_){}
    return { ...result2, duplicate:true, note:'نُفذ هذا الإجراء سابقاً أو يجري تنفيذه ولم يُكرر' };
  }
  let result;
  try {
  if (kind==='pickup' || kind==='out_for_delivery') {
    if (!orderId) throw err('رقم الطلب مطلوب');
    const o = await ops.transitionOrder(db,user,orderId,{status:'out_for_delivery',note:body.note||null});
    result = { ok:true,kind:'pickup',order_id:o.id,order_code:o.code,status:o.status };
  } else if (kind==='deliver' || kind==='delivered') {
    if (!orderId) throw err('رقم الطلب مطلوب');
    const o = await ops.transitionOrder(db,user,orderId,{status:'delivered',
      delivery_code:body.delivery_code||null,proof_photo:body.proof_photo||null,note:body.note||null});
    result = { ok:true,kind:'deliver',order_id:o.id,order_code:o.code,status:o.status,delivered_at:o.delivered_at };
  } else if (kind==='fail') {
    if (!orderId) throw err('رقم الطلب مطلوب');
    result = { ok:true,kind:'fail',...(await delivery.failDelivery(db,user,orderId,body.reason)) };
  } else if (kind==='status') {
    result = { ok:true,kind:'status',...(await setStatus(db,user,body.status)) };
  } else if (kind==='shift_start') {
    result = { ok:true,kind:'shift_start',...(await startShift(db,user)) };
  } else if (kind==='shift_end') {
    result = { ok:true,kind:'shift_end',...(await endShift(db,user,{note:body.note||null})) };
  } else if (kind==='emergency') {
    const note=String(body.note||'طوارئ مندوب').slice(0,300);
    const owners=await db.prepare("SELECT id FROM users WHERE org_id=? AND role='owner' AND COALESCE(active,1)=1").all(user.org_id);
    for(const ow of owners) await delivery.notify(db,{orgId:user.org_id,userId:ow.id,orderId,
      kind:'courier_emergency',title:`طوارئ مندوب ${user.name}`,body:note,
      dedupe:`courier_emergency:${clientKey}:${ow.id}`}).catch(()=>false);
    if(orderId){const o=await db.prepare('SELECT branch_id,code FROM orders WHERE id=? AND org_id=?').get(orderId,user.org_id);
      if(o) await delivery.notifyBranchStaff(db,{orgId:user.org_id,branchId:o.branch_id,orderId,
        kind:'courier_emergency',title:`طوارئ مندوب ${user.name} — طلب ${o.code}`,body:note,
        dedupeBase:`courier_emergency:${clientKey}`}).catch(()=>0);}
    result={ok:true,kind:'emergency',notified_owners:owners.length,note:'أُرسل تنبيه طوارئ للمالك وكاشير الفرع داخل النظام'};
  } else if (kind==='location') {
    result = { ok:true,kind:'location',
      ...(await delivery.updateCourierLocation(db,user,body.location||body)) };
  } else throw err('إجراء مندوب غير معروف');
  } catch (e) {
    await db.prepare('DELETE FROM courier_actions WHERE courier_id=? AND client_key=?')
      .run(user.id,clientKey).catch(()=>{});
    throw e;
  }
  // Strip anything heavy/sensitive before storing the replay result.
  const stored = { ...result }; delete stored.proof_photo;
  await db.prepare('UPDATE courier_actions SET result_json=? WHERE courier_id=? AND client_key=?')
    .run(JSON.stringify(stored),user.id,clientKey);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'courier.app.action',
    entity:orderId?`order:${orderId}`:null,details:{kind,client_key:clientKey}});
  return { ...result, duplicate:false };
}

module.exports = { requireCourier, me, activeShift, today, myOrders,
  startShift, endShift, setStatus, action };
