'use strict';
/** Courier management + store-order operations improvements (2026-12-20).
 * In-system notifications only; WhatsApp stays wa.me links until the owner
 * links WhatsApp Business. Assignment is a supervisor-approved action:
 * suggestions never assign by themselves. */
const { now } = require('./db');
const { allowedBranchIds, assertBranchAccess, assertCan } = require('./auth');
const { audit } = require('./audit');
const mv = require('./movement');
const push = require('./push');

const err = (m, code='VALIDATION') => { const e=new Error(m); e.code=code; return e; };
const COURIER_STATUS = { available:'متاح', busy:'مشغول', unavailable:'غير متاح' };
const esc = s => String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const normalizePhone = p => { let d=String(p||'').replace(/\D/g,'');
  if (d.startsWith('966')) return d; if (d.startsWith('0')) return '966'+d.slice(1); return d; };
const waLink = (phone,text) => phone ? `https://wa.me/${normalizePhone(phone)}?text=${encodeURIComponent(text)}` : null;

/* ---------- in-system notifications ---------- */
async function notify(db,{orgId,userId=null,branchId=null,orderId=null,kind,title,body=null,dedupe=null}) {
  const r = await db.prepare(`INSERT INTO notifications(org_id,user_id,branch_id,order_id,kind,title,body,dedupe_key,created_at)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING`)
    .run(orgId,userId,branchId,orderId,kind,title,body,dedupe,now());
  const created=Number(r.changes)>0;
  if(created&&userId) await push.sendToUser(db,{orgId,userId,title,body,kind,
    url:'/courier'}).catch(()=>({sent:0}));
  return created;
}
/** Notify branch staff who handle orders (owner + branch roles assigned). */
async function notifyBranchStaff(db,{orgId,branchId,orderId=null,kind,title,body=null,dedupeBase}) {
  const staff = await db.prepare(`SELECT DISTINCT u.id FROM users u
    LEFT JOIN user_branches ub ON ub.user_id=u.id
    WHERE u.org_id=? AND COALESCE(u.active,1)=1 AND (
      u.role='owner' OR (ub.branch_id=? AND u.role IN ('branch_manager','branch_supervisor','order_receiver')))`)
    .all(orgId,branchId);
  let created=0;
  for (const s of staff)
    if (await notify(db,{orgId,userId:s.id,branchId,orderId,kind,title,body,
      dedupe:dedupeBase?`${dedupeBase}:${s.id}`:null})) created++;
  return created;
}
async function listNotifications(db,user,{status='open'}={}) {
  const ids0 = await allowedBranchIds(db,user); const ids=ids0.length?ids0:[-1];
  const rows = await db.prepare(`SELECT n.*,b.name_ar branch,o.code order_code FROM notifications n
    LEFT JOIN branches b ON b.id=n.branch_id LEFT JOIN orders o ON o.id=n.order_id
    WHERE n.org_id=? AND (n.user_id=? OR (n.user_id IS NULL AND (n.branch_id IS NULL OR n.branch_id IN (${ids.map(()=>'?').join(',')}))))
    ${status?'AND n.status=?':''} ORDER BY n.id DESC LIMIT 100`)
    .all(user.org_id,user.id,...ids,...(status?[status]:[]));
  return { rows, open_count: rows.filter(r=>r.status==='open').length };
}
async function ackNotification(db,user,id) {
  const ids0 = await allowedBranchIds(db,user); const ids=ids0.length?ids0:[-1];
  const r = await db.prepare(`UPDATE notifications SET status='acked',acked_at=? WHERE id=? AND org_id=? AND status='open'
    AND (user_id=? OR (user_id IS NULL AND (branch_id IS NULL OR branch_id IN (${ids.map(()=>'?').join(',')}))))`)
    .run(now(),id,user.org_id,user.id,...ids);
  if (!Number(r.changes)) throw err('إشعار غير موجود أو مؤكد سابقاً','NOT_FOUND');
  return { ok:true };
}
/** Late assigned/out orders -> one in-system notification per order+staff. */
async function checkLateOrders(db,user,{lateMinutes=60}={}) {
  const ids0 = await allowedBranchIds(db,user); const ids=ids0.length?ids0:[-1];
  const cutoff = new Date(Date.now()-lateMinutes*60000).toISOString();
  const rows = await db.prepare(`SELECT o.*,b.name_ar branch,u.name courier_name FROM orders o
    JOIN branches b ON b.id=o.branch_id LEFT JOIN users u ON u.id=o.courier_id
    WHERE o.org_id=? AND o.branch_id IN (${ids.map(()=>'?').join(',')})
    AND ((o.status='ready' AND o.courier_id IS NOT NULL AND COALESCE(o.assigned_at,o.updated_at)<?)
      OR (o.status='out_for_delivery' AND COALESCE(o.picked_up_at,o.updated_at)<?))
    ${user.role==='courier'?'AND o.courier_id='+Number(user.id):''}
    ORDER BY o.id`).all(user.org_id,...ids,cutoff,cutoff);
  let created=0;
  for (const o of rows) {
    if(user.role!=='courier') created += await notifyBranchStaff(db,{orgId:user.org_id,branchId:o.branch_id,orderId:o.id,
      kind:'order_late',title:`طلب متأخر ${o.code} — ${o.branch}`,
      body:`الحالة ${o.status}${o.courier_name?' · المندوب '+o.courier_name:''} · منذ أكثر من ${lateMinutes} دقيقة`,
      dedupeBase:`order_late:${o.id}:${o.status}:${o.courier_id||0}:${o.assigned_at||o.picked_up_at||''}`});
    if (o.courier_id && await notify(db,{orgId:user.org_id,userId:o.courier_id,branchId:o.branch_id,
      orderId:o.id,kind:'order_late',title:`تذكير: طلبك ${o.code} متأخر`,
      body:'حدّث حالة التسليم أو سجّل سبب التعذر',dedupe:`order_late:${o.id}:${o.status}:courier:${o.courier_id}:${o.assigned_at||o.picked_up_at||''}`})) created++;
  }
  return { created, late_orders:rows.map(o=>o.code), late_minutes:lateMinutes };
}

/* ---------- courier management ---------- */
async function courierRows(db,user) {
  const rows = await db.prepare(`SELECT u.id,u.name,u.email,u.phone,COALESCE(u.active,1) active,
    COALESCE(u.courier_status,'available') courier_status,COALESCE(u.courier_max_active,3) courier_max_active,
    u.courier_zone,u.location_sharing,u.location_lat,u.location_lng,u.location_updated_at,
    (SELECT COUNT(*) FROM orders o WHERE o.courier_id=u.id AND o.status IN ('new','confirmed','preparing','ready','out_for_delivery')) active_deliveries,
    (SELECT COUNT(*) FROM orders o WHERE o.courier_id=u.id AND o.status='delivered') delivered_total,
    (SELECT COUNT(*) FROM orders o WHERE o.courier_id=u.id AND o.delivery_failed_at IS NOT NULL) failed_total
    FROM users u WHERE u.org_id=? AND u.role='courier' ORDER BY u.id`).all(user.org_id);
  for (const c of rows) {
    c.active = Number(c.active)!==0;
    c.courier_status_ar = COURIER_STATUS[c.courier_status]||c.courier_status;
    c.branches = await db.prepare(`SELECT b.id,b.name_ar,b.city FROM branches b
      JOIN user_branches ub ON ub.branch_id=b.id WHERE ub.user_id=? ORDER BY b.id`).all(c.id);
    c.cities=[...new Set(c.branches.map(b=>b.city))];
    c.capacity_left = Math.max(0, Number(c.courier_max_active)-Number(c.active_deliveries));
    c.whatsapp_link = waLink(c.phone,`مرحباً ${c.name}، من إدارة درة العنب`);
    c.active_orders = Number(c.active_deliveries);
  }
  // Branch isolation: a branch manager must not see other cities' courier
  // accounts (name/phone/email); a courier sees only himself.
  if (user.role==='courier') return rows.filter(c=>c.id===user.id);
  if (user.role!=='owner') {
    const mine = await allowedBranchIds(db,user);
    return rows.filter(c=>c.branches.some(b=>mine.includes(b.id)));
  }
  return rows;
}
async function updateCourier(db,user,id,patch={}) {
  if (!['owner','branch_manager'].includes(user.role))
    throw err('إضافة وإزالة المناديب للمالك ومدير الفرع فقط','FORBIDDEN');
  const cur = await db.prepare("SELECT * FROM users WHERE id=? AND org_id=? AND role='courier'").get(id,user.org_id);
  if (!cur) throw err('مندوب غير موجود','NOT_FOUND');
  if (user.role!=='owner') {
    const mine = await allowedBranchIds(db,user);
    const theirs = (await db.prepare('SELECT branch_id FROM user_branches WHERE user_id=?').all(id)).map(r=>r.branch_id);
    if (!theirs.some(b=>mine.includes(b)))
      throw err('هذا المندوب ليس في فرعك','FORBIDDEN');
  }
  const next = {
    name: patch.name!==undefined?String(patch.name).trim():cur.name,
    phone: patch.phone!==undefined?(String(patch.phone).trim()||null):cur.phone,
    active: patch.active!==undefined?(patch.active?1:0):(cur.active??1),
    courier_status: patch.courier_status!==undefined?String(patch.courier_status):(cur.courier_status||'available'),
    courier_max_active: patch.courier_max_active!==undefined?Number(patch.courier_max_active):(cur.courier_max_active??3),
    courier_zone: patch.courier_zone!==undefined?(String(patch.courier_zone).trim()||null):cur.courier_zone,
  };
  if (!next.name) throw err('اسم المندوب مطلوب');
  if (!COURIER_STATUS[next.courier_status]) throw err('حالة المندوب: متاح أو مشغول أو غير متاح');
  if (!Number.isInteger(next.courier_max_active)||next.courier_max_active<1||next.courier_max_active>50)
    throw err('حد الطلبات المتزامنة عدد صحيح بين 1 و50');
  await db.prepare(`UPDATE users SET name=?,phone=?,active=?,courier_status=?,courier_max_active=?,courier_zone=? WHERE id=?`)
    .run(next.name,next.phone,next.active,next.courier_status,next.courier_max_active,next.courier_zone,id);
  if (Array.isArray(patch.branch_ids)) {
    const wanted=[...new Set(patch.branch_ids.map(Number).filter(Boolean))];
    if (!wanted.length) throw err('حدد مدينة وفرع المندوب؛ لا مندوب بلا فرع');
    for (const b of wanted) await assertBranchAccess(db,user,b);
    // A branch manager edits only his scope: branches outside it that the
    // courier already serves are preserved, never silently stripped.
    let final=wanted;
    if (user.role!=='owner') {
      const mine=await allowedBranchIds(db,user);
      const existing=(await db.prepare('SELECT branch_id FROM user_branches WHERE user_id=?').all(id)).map(r=>r.branch_id);
      final=[...new Set([...existing.filter(b=>!mine.includes(b)),...wanted])];
    }
    await db.prepare('DELETE FROM user_branches WHERE user_id=?').run(id);
    for (const b of final)
      await db.prepare('INSERT INTO user_branches(user_id,branch_id) VALUES(?,?) ON CONFLICT DO NOTHING').run(id,b);
  }
  if (!next.active) await db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'courier.update',entity:`user:${id}`,details:next});
  return (await courierRows(db,user)).find(c=>c.id===Number(id));
}
async function setOwnCourierStatus(db,user,status) {
  if (user.role!=='courier') throw err('حالة التوفر للمندوب نفسه','FORBIDDEN');
  if (!COURIER_STATUS[status]) throw err('حالة المندوب: متاح أو مشغول أو غير متاح');
  await db.prepare('UPDATE users SET courier_status=? WHERE id=?').run(status,user.id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'courier.status',details:{status}});
  return { ok:true,courier_status:status,courier_status_ar:COURIER_STATUS[status] };
}

/* ---------- assignment suggestion + assign / reassign ---------- */

/* ---------- courier profiles (no login account / no password) ---------- */
function profileView(r,branches,active){
  let ids=[]; try{ids=JSON.parse(r.branch_ids_json||'[]')}catch{}
  return {id:r.id,kind:'profile',user_id:r.user_id||null,has_login:!!r.user_id,
    name:r.name,phone:r.phone,whatsapp_link:waLink(r.phone,'مرحباً '+r.name),
    zone:r.zone||null,branch_ids:ids,branches:branches.filter(b=>ids.includes(b.id)),cities:[...new Set(branches.filter(b=>ids.includes(b.id)).map(b=>b.city))],
    active:!!Number(r.active),status:r.status,status_ar:COURIER_STATUS[r.status]||r.status,
    max_active:Number(r.max_active||5),active_orders:active,
    capacity_left:Math.max(0,Number(r.max_active||5)-active),
    note:r.user_id?'مرتبط بحساب دخول':'ملف تواصل وإسناد فقط — لا حساب دخول ولا كلمة مرور بعد'};
}
async function profileRows(db,user){
  if(user.role==='courier') throw err('ملفات المناديب للإدارة فقط','FORBIDDEN');
  const branches=await db.prepare('SELECT id,name_ar AS name,city FROM branches WHERE org_id=? ORDER BY id').all(user.org_id);
  const rows=await db.prepare('SELECT * FROM courier_profiles WHERE org_id=? ORDER BY active DESC,name').all(user.org_id);
  const allowed=user.role==='owner'?null:await allowedBranchIds(db,user);
  const out=[];
  for(const r of rows){
    let rids=[]; try{rids=JSON.parse(r.branch_ids_json||'[]')}catch{}
    if(allowed && !rids.some(id=>allowed.includes(id))) continue;
    const active=Number((await db.prepare(`SELECT COUNT(*) n FROM orders WHERE courier_profile_id=?
      AND status IN ('new','confirmed','preparing','ready','out_for_delivery')`).get(r.id)).n);
    out.push(profileView(r,branches,active));
  }
  return out;
}
/* أعداد المناديب المطلوبة لكل مدينة كما قالها المالك (2026-12-21):
   عنيزة 2 معروفان، بريدة 3، حائل 5، الرياض 1، الرس 1. لا توزيع
   مفروض على فرع بعينه داخل المدينة حتى يحدده المالك. */
const COURIER_CITY_TARGETS={'عنيزة':2,'بريدة':3,'حائل':5,'الرياض':1,'الرس':1};
function assertCourierAdmin(user){
  if(!['owner','branch_manager'].includes(user.role))
    throw err('إضافة وإزالة المناديب للمالك ومدير الفرع فقط','FORBIDDEN');
}
async function assertProfileScope(db,user,branchIds){
  if(user.role==='owner') return;
  const mine=await allowedBranchIds(db,user);
  if(!branchIds.length||!branchIds.some(id=>mine.includes(id)))
    throw err('هذا المندوب ليس في فرعك','FORBIDDEN');
}
async function createCourierProfile(db,user,{name,phone,zone=null,branch_ids=[],max_active=5,status='available'}={}){
  assertCourierAdmin(user);
  name=String(name||'').trim(); phone=normalizePhone(phone);
  if(!name||phone.length<12) throw err('اسم المندوب ورقم واتساب صحيح مطلوبان');
  const dup=(await db.prepare('SELECT phone FROM courier_profiles WHERE org_id=?').all(user.org_id))
    .some(r=>normalizePhone(r.phone)===phone);
  if(dup) throw err('يوجد مندوب بنفس رقم الواتساب؛ عدّل ملفه بدل إنشاء ملف مكرر');
  if(!COURIER_STATUS[status]) throw err('حالة مندوب غير صحيحة');
  const ids=(branch_ids||[]).map(Number).filter(Boolean);
  if(!ids.length) throw err('حدد مدينة وفرع المندوب؛ لا مندوب بلا فرع');
  for(const id of ids) await assertBranchAccess(db,user,id);
  const t=now();
  const r=await db.prepare(`INSERT INTO courier_profiles(org_id,name,phone,zone,branch_ids_json,active,status,max_active,created_at,updated_at)
    VALUES(?,?,?,?,?,1,?,?,?,?)`).run(user.org_id,name,phone,zone||null,JSON.stringify(ids),status,
      Math.max(1,Math.min(20,Number(max_active)||5)),t,t);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'courier_profile.create',entity:`courier_profile:${r.lastInsertRowid}`,details:{name}});
  return (await profileRows(db,user)).find(x=>x.id===Number(r.lastInsertRowid));
}
async function updateCourierProfile(db,user,id,patch={}){
  assertCourierAdmin(user);
  const r=await db.prepare('SELECT * FROM courier_profiles WHERE id=? AND org_id=?').get(id,user.org_id);
  if(!r) throw err('ملف مندوب غير موجود','NOT_FOUND');
  let curIds; try{curIds=JSON.parse(r.branch_ids_json||'[]')}catch{curIds=[]}
  await assertProfileScope(db,user,curIds);
  const name=patch.name!==undefined?String(patch.name).trim():r.name;
  const phone=normalizePhone(patch.phone!==undefined?patch.phone:r.phone);
  if(!name||phone.length<12) throw err('اسم المندوب ورقم واتساب صحيح مطلوبان');
  const dup=(await db.prepare('SELECT id,phone FROM courier_profiles WHERE org_id=? AND id<>?').all(user.org_id,id))
    .some(x=>normalizePhone(x.phone)===phone);
  if(dup) throw err('يوجد مندوب آخر بنفس رقم الواتساب');
  const status=patch.status!==undefined?patch.status:r.status;
  if(!COURIER_STATUS[status]) throw err('حالة مندوب غير صحيحة');
  let ids; try{ids=JSON.parse(r.branch_ids_json||'[]')}catch{ids=[]}
  if(patch.branch_ids!==undefined){ const wanted=[...new Set((patch.branch_ids||[]).map(Number).filter(Boolean))];
    if(!wanted.length) throw err('حدد مدينة وفرع المندوب؛ لا مندوب بلا فرع');
    for(const b of wanted) await assertBranchAccess(db,user,b);
    if(user.role!=='owner'){ const mine=await allowedBranchIds(db,user);
      ids=[...new Set([...curIds.filter(b=>!mine.includes(b)),...wanted])]; }
    else ids=wanted; }
  await db.prepare(`UPDATE courier_profiles SET name=?,phone=?,zone=?,branch_ids_json=?,active=?,status=?,max_active=?,updated_at=? WHERE id=?`)
    .run(name,phone,patch.zone!==undefined?(patch.zone||null):r.zone,JSON.stringify(ids),
      patch.active!==undefined?(patch.active?1:0):r.active,status,
      patch.max_active!==undefined?Math.max(1,Math.min(20,Number(patch.max_active)||5)):r.max_active,now(),id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'courier_profile.update',entity:`courier_profile:${id}`,details:{name,status}});
  return (await profileRows(db,user)).find(x=>x.id===Number(id));
}
async function deleteCourierProfile(db,user,id){
  assertCourierAdmin(user);
  const r=await db.prepare('SELECT * FROM courier_profiles WHERE id=? AND org_id=?').get(id,user.org_id);
  if(!r) throw err('ملف مندوب غير موجود','NOT_FOUND');
  let ids; try{ids=JSON.parse(r.branch_ids_json||'[]')}catch{ids=[]}
  await assertProfileScope(db,user,ids);
  if(r.user_id) throw err('هذا الملف مرتبط بحساب دخول مندوب؛ أوقفه بدل حذفه حتى لا ينكسر حسابه وتاريخه');
  const hist=Number((await db.prepare('SELECT COUNT(*) n FROM orders WHERE courier_profile_id=?').get(id)).n);
  if(hist>0) throw err(`للمندوب تاريخ ${hist} طلب؛ أوقفه بدل حذفه حتى يبقى سجل الطلبات سليماً`);
  await db.prepare('DELETE FROM courier_profiles WHERE id=? AND org_id=?').run(id,user.org_id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'courier_profile.delete',
    entity:`courier_profile:${id}`,details:{name:r.name,branch_ids:ids}});
  return {ok:true,deleted:true,id:Number(id),name:r.name};
}
/** لوحة جاهزية مناديب لكل مدينة وفرع: المطلوب كما قاله المالك،
    والمضاف النشط فعلياً (ملف أو حساب دخول، بلا عدّ مكرر للمرتبط)،
    والمتبقي. مدير الفرع يرى نطاق فروعه فقط. */
async function courierReadiness(db,user){
  if(user.role==='courier') throw err('جاهزية المناديب للإدارة فقط','FORBIDDEN');
  assertCan(user,'couriers.read');
  const allowed=user.role==='owner'?null:await allowedBranchIds(db,user);
  const allBranches=await db.prepare('SELECT id,name_ar,city,slug FROM branches WHERE org_id=? ORDER BY id').all(user.org_id);
  const branches=allBranches.filter(b=>COURIER_CITY_TARGETS[b.city]!==undefined
    &&(!allowed||allowed.includes(b.id)));
  const branchById=Object.fromEntries(allBranches.map(b=>[b.id,b]));
  const entities=[]; const linkedUserIds=new Set();
  const profiles=await db.prepare('SELECT * FROM courier_profiles WHERE org_id=? ORDER BY name').all(user.org_id);
  for(const pr of profiles){
    let ids; try{ids=JSON.parse(pr.branch_ids_json||'[]')}catch{ids=[]}
    if(pr.user_id) linkedUserIds.add(Number(pr.user_id));
    entities.push({key:'p:'+pr.id,name:pr.name,active:!!Number(pr.active),
      has_login:!!pr.user_id,branch_ids:ids});
  }
  for(const c of await courierRows(db,user)){
    if(linkedUserIds.has(Number(c.id))){
      const prof=profiles.find(pr=>Number(pr.user_id)===Number(c.id));
      const ent=entities.find(x=>x.key==='p:'+prof.id);
      ent.branch_ids=[...new Set([...ent.branch_ids,...c.branches.map(b=>b.id)])];
      ent.active=ent.active&&c.active;
      continue;
    }
    entities.push({key:'u:'+c.id,name:c.name,active:c.active,has_login:true,
      branch_ids:c.branches.map(b=>b.id)});
  }
  const visible=e=>!allowed||e.branch_ids.some(id=>allowed.includes(id));
  const cities=Object.entries(COURIER_CITY_TARGETS)
    .filter(([city])=>branches.some(b=>b.city===city))
    .map(([city,required])=>{
      const inCity=entities.filter(e=>visible(e)&&e.branch_ids.some(id=>branchById[id]?.city===city));
      const added=inCity.filter(e=>e.active).length;
      return {city,required,added,inactive:inCity.filter(e=>!e.active).length,
        remaining:Math.max(0,required-added),ready:added>=required,
        couriers:inCity.map(e=>({name:e.name,active:e.active,has_login:e.has_login}))};
    });
  const branchRows=branches.map(b=>{
    const here=entities.filter(e=>e.branch_ids.includes(b.id));
    return {branch_id:b.id,branch:b.name_ar,city:b.city,
      added:here.filter(e=>e.active).length,inactive:here.filter(e=>!e.active).length,
      couriers:here.map(e=>({name:e.name,active:e.active,has_login:e.has_login}))};
  });
  const unassigned=user.role==='owner'
    ?entities.filter(e=>!e.branch_ids.length).map(e=>({name:e.name,active:e.active,has_login:e.has_login}))
    :[];
  return {targets:COURIER_CITY_TARGETS,cities,branches:branchRows,unassigned,
    totals:{required:cities.reduce((a,c)=>a+c.required,0),
      added:cities.reduce((a,c)=>a+c.added,0),
      remaining:cities.reduce((a,c)=>a+c.remaining,0)},
    scope:user.role==='owner'?'كل المدن والفروع':'فروعك فقط',
    note:'المطلوب عدد لكل مدينة كما حدده المالك؛ توزيعه على فروع المدينة لم يُفرض بعد. المضاف النشط فقط، والملف المرتبط بحساب دخول يُعد مرة واحدة. المندوب بلا فرع لا يُحتسب لمدينة حتى يُحدد فرعه.'};
}
async function customerCourierWhatsapp(db,order,settings){
  if(!settings||settings.expose_courier_whatsapp_to_customer!=='1') return null;
  if(order.status!=='out_for_delivery') return null;
  let phone=null;
  if(order.courier_profile_id){ const r=await db.prepare('SELECT phone FROM courier_profiles WHERE id=?').get(order.courier_profile_id); phone=r&&r.phone; }
  if(!phone&&order.courier_id){ const r=await db.prepare('SELECT phone FROM users WHERE id=?').get(order.courier_id); phone=r&&r.phone; }
  return phone?waLink(phone,'مرحباً، بخصوص طلبي '+order.code):null;
}

function haversineKm(a,b,c,d){const R=6371,toRad=x=>x*Math.PI/180;
  const dLat=toRad(c-a),dLng=toRad(d-b);
  const h=Math.sin(dLat/2)**2+Math.cos(toRad(a))*Math.cos(toRad(c))*Math.sin(dLng/2)**2;
  return Math.round(2*R*Math.asin(Math.sqrt(h))*10)/10;}
async function assignmentSuggestion(db,user,orderId) {
  assertCan(user,'orders.read');
  const o = await db.prepare('SELECT * FROM orders WHERE id=? AND org_id=?').get(orderId,user.org_id);
  if (!o) throw err('طلب غير موجود','NOT_FOUND');
  await assertBranchAccess(db,user,o.branch_id);
  const couriers = await courierRows(db,user);
  const ranked = couriers.map(c=>{
    const reasons=[]; let score=0; let eligible=true;
    if (!c.active) { eligible=false; reasons.push('حساب موقوف'); }
    if (c.courier_status==='unavailable') { eligible=false; reasons.push('غير متاح'); }
    if (c.capacity_left<=0 && c.id!==o.courier_id) { eligible=false; reasons.push('بلغ حد الطلبات المتزامنة'); }
    if (c.branches.some(b=>b.id===o.branch_id)) { score+=40; reasons.push('نفس الفرع'); }
    else if (c.branches.length && user.role==='owner') { score+=5; reasons.push('فرع آخر — إسناد عبر فرع بصلاحية الإدارة العليا'); }
    else { eligible=false; reasons.push(c.branches.length?'فرع آخر':'فرع المندوب غير محدد'); }
    const zoneText = `${o.customer_neighborhood||''} ${o.delivery_zone||''} ${o.customer_address||''}`;
    if (c.courier_zone && zoneText.includes(c.courier_zone)) { score+=30; reasons.push('نفس الحي/المنطقة'); }
    if (c.courier_status==='available') { score+=15; reasons.push('متاح'); }
    let distanceKm=null;
    if (Number(c.location_sharing)===1&&validLatLng(c.location_lat,c.location_lng)&&validLatLng(o.customer_lat,o.customer_lng)){
      distanceKm=haversineKm(Number(c.location_lat),Number(c.location_lng),Number(o.customer_lat),Number(o.customer_lng));
      score+=Math.max(0,30-distanceKm*3); reasons.push(`الأقرب جغرافياً ~${distanceKm} كم من العميل (موقع بإذنه أثناء الوردية)`);
    }
    score += Math.max(0,15-Number(c.active_deliveries)*5);
    reasons.push(`حمل حالي ${c.active_deliveries}/${c.courier_max_active}`);
    return { key:'u:'+c.id,status:c.courier_status,active_orders:Number(c.active_deliveries),
      courier_id:c.id,courier_profile_id:null,has_login:true,name:c.name,phone:c.phone,eligible,score,
      active_deliveries:Number(c.active_deliveries),capacity_left:c.capacity_left,
      courier_status:c.courier_status,courier_status_ar:c.courier_status_ar,
      branches:c.branches,zone:c.courier_zone,distance_km:distanceKm,reasons };
  });
  const profiles=await profileRows(db,user).catch(()=>[]);
  for(const pr of profiles){
    const reasons=[]; let score=0; let eligible=true;
    if(!pr.active){eligible=false;reasons.push('ملف موقوف');}
    if(pr.status==='unavailable'){eligible=false;reasons.push('غير متاح');}
    if(pr.capacity_left<=0&&pr.id!==o.courier_profile_id){eligible=false;reasons.push('بلغ حد الطلبات المتزامنة');}
    if(pr.branch_ids.includes(o.branch_id)){score+=40;reasons.push('نفس الفرع');}
    else if(!pr.branch_ids.length){eligible=false;reasons.push('فرع المندوب غير محدد — حدده من إدارة المناديب');}
    else if(user.role==='owner'){score+=5;reasons.push('فرع آخر — إسناد عبر فرع بصلاحية الإدارة العليا');}
    else {eligible=false;reasons.push('فرع آخر');}
    const zoneText=`${o.customer_neighborhood||''} ${o.delivery_zone||''} ${o.customer_address||''}`;
    if(pr.zone&&zoneText.includes(pr.zone)){score+=30;reasons.push('نفس الحي/المنطقة');}
    if(pr.status==='available'){score+=15;reasons.push('متاح');}
    score+=Math.max(0,15-pr.active_orders*5);
    reasons.push(`حمل حالي ${pr.active_orders}/${pr.max_active}`,'ملف بلا حساب دخول');
    ranked.push({key:'p:'+pr.id,status:pr.status,active_orders:pr.active_orders,
      courier_id:null,courier_profile_id:pr.id,has_login:false,name:pr.name,phone:pr.phone,
      eligible,score,active_deliveries:pr.active_orders,capacity_left:pr.capacity_left,
      courier_status:pr.status,courier_status_ar:pr.status_ar,branches:pr.branches,zone:pr.zone,reasons});
  }
  ranked.sort((a,b)=>(b.eligible-a.eligible)||(b.score-a.score));
  const best=ranked.find(r=>r.eligible);
  return { order_id:o.id,order_code:o.code,branch_id:o.branch_id,
    neighborhood:o.customer_neighborhood||o.delivery_zone||null,
    suggested_courier_id:best?.courier_id??null,
    suggested_courier_profile_id:best?.courier_profile_id??null,
    suggested:best?{key:best.key,name:best.name,has_login:best.has_login}:null,
    candidates:ranked,
    note:'اقتراح حسب الفرع والقرب الجغرافي إن شارك المندوب موقعه بإذنه والحي والحمل والحالة — الإسناد الفعلي باعتماد المشرف مع تجاوز يدوي' };
}
async function assignCourier(db,user,orderId,courierId,{note=null}={}) {
  assertCan(user,'orders.write');
  const o = await db.prepare('SELECT * FROM orders WHERE id=? AND org_id=?').get(orderId,user.org_id);
  if (!o) throw err('طلب غير موجود','NOT_FOUND');
  await assertBranchAccess(db,user,o.branch_id);
  if (!['new','confirmed','preparing','ready','out_for_delivery'].includes(o.status))
    throw err('الإسناد لطلب جديد أو مؤكد أو قيد التجهيز أو جاهز أو مع المندوب فقط');
  if (o.fulfillment!=='delivery') throw err('طلب الاستلام لا يحتاج مندوباً');
  if(courierId&&typeof courierId==='object'&&courierId.courier_profile_id){
    const prof=(await profileRows(db,user)).find(x=>x.id===Number(courierId.courier_profile_id));
    if(!prof) throw err('ملف مندوب غير موجود','NOT_FOUND');
    if(!prof.active) throw err('ملف المندوب موقوف');
    if(prof.status==='unavailable') throw err('المندوب غير متاح حالياً');
    if(!prof.branch_ids.length) throw err('فرع هذا المندوب غير محدد؛ حدد مدينته وفرعه من إدارة المناديب أولاً');
    if(!prof.branch_ids.includes(o.branch_id)&&user.role!=='owner') throw err('المندوب غير مرتبط بفرع هذا الطلب؛ الإسناد عبر فرع آخر للإدارة العليا فقط');
    if(prof.id===o.courier_profile_id) return {ok:true,duplicate:true,order_id:o.id,order_code:o.code,courier_id:null,courier_profile_id:prof.id,courier_name:prof.name,courier_phone:prof.phone,has_login:false,note:'الطلب مسند إلى هذا المندوب أصلاً ولم يُكرر الإسناد'};
    if(prof.id!==o.courier_profile_id&&prof.capacity_left<=0) throw err(`بلغ المندوب حد الطلبات المتزامنة (${prof.max_active})`);
    await db.prepare('UPDATE orders SET courier_id=NULL,courier_profile_id=?,assigned_at=?,updated_at=? WHERE id=?')
      .run(prof.id,now(),now(),o.id);
    await db.prepare('INSERT INTO order_events(order_id,actor_id,actor_label,from_status,to_status,note,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(o.id,user.id,user.name,o.status,o.status,'إسناد إلى ملف المندوب '+prof.name+' (بلا حساب دخول)',now());
    await audit(db,{orgId:user.org_id,userId:user.id,action:'order.assign_profile',entity:`order:${o.id}`,details:{code:o.code,courier_profile_id:prof.id}});
    const branch=await db.prepare('SELECT name_ar FROM branches WHERE id=?').get(o.branch_id);
    return {ok:true,order_id:o.id,order_code:o.code,courier_id:null,courier_profile_id:prof.id,
      courier_name:prof.name,courier_phone:prof.phone,has_login:false,
      courier_whatsapp_link:waLink(prof.phone,`طلب درة العنب ${o.code} (${branch.name_ar}) أُسند إليك. العميل: ${o.customer_name} ${o.customer_phone}${o.customer_address?' · '+o.customer_address:''}`),
      note:'أُسند إلى ملف المندوب؛ أرسل له التفاصيل واتساب يدوياً حتى يُنشأ حساب دخوله'};
  }
  const c = (await courierRows(db,user)).find(x=>x.id===Number(courierId));
  if (!c) {
    const exists=await db.prepare("SELECT id FROM users WHERE id=? AND org_id=? AND role='courier'").get(Number(courierId),user.org_id);
    if (exists) throw err('المندوب غير مرتبط بفرع هذا الطلب؛ الإسناد عبر فرع آخر للإدارة العليا فقط','FORBIDDEN');
    throw err('مندوب غير معروف','NOT_FOUND');
  }
  if (!c.active) throw err('حساب المندوب موقوف');
  if (c.courier_status==='unavailable') throw err('المندوب غير متاح حالياً');
  if (!c.branches.length) throw err('فرع هذا المندوب غير محدد؛ حدد مدينته وفرعه أولاً');
  if (!c.branches.some(b=>b.id===o.branch_id) && user.role!=='owner')
    throw err('المندوب غير مرتبط بفرع هذا الطلب؛ الإسناد عبر فرع آخر للإدارة العليا فقط');
  if (c.id===o.courier_id) return {ok:true,duplicate:true,order_id:o.id,order_code:o.code,
    courier_id:c.id,courier_name:c.name,courier_phone:c.phone,has_login:true,
    note:'الطلب مسند إلى هذا المندوب أصلاً ولم يُكرر الإسناد أو الإشعار'};
  if (c.id!==o.courier_id && c.capacity_left<=0)
    throw err(`بلغ المندوب حد الطلبات المتزامنة (${c.courier_max_active})`);
  const previous = o.courier_id;
  await db.prepare('UPDATE orders SET courier_id=?,courier_profile_id=NULL,assigned_at=?,updated_at=? WHERE id=?')
    .run(c.id,now(),now(),o.id);
  await db.prepare('INSERT INTO order_events(order_id,actor_id,actor_label,from_status,to_status,note,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(o.id,user.id,user.name,o.status,o.status,
      `${previous&&previous!==c.id?'إعادة إسناد':'إسناد'} إلى المندوب ${c.name}${note?' — '+note:''}`,now());
  await notify(db,{orgId:user.org_id,userId:c.id,branchId:o.branch_id,orderId:o.id,kind:'order_assigned',
    title:`أُسند إليك طلب ${o.code}`,
    body:`${o.customer_name} · ${o.customer_neighborhood||o.delivery_zone||o.customer_address||''}${o.scheduled_slot?' · '+o.scheduled_slot.replace('T',' '):''}`,
    dedupe:`order_assigned:${o.id}:${c.id}:${Date.now()}`});
  await audit(db,{orgId:user.org_id,userId:user.id,action:previous&&previous!==c.id?'order.reassign':'order.assign',
    entity:`order:${o.id}`,details:{code:o.code,from_courier:previous,to_courier:c.id}});
  const branch = await db.prepare('SELECT name_ar FROM branches WHERE id=?').get(o.branch_id);
  return { ok:true,order_id:o.id,order_code:o.code,courier_id:c.id,courier_name:c.name,courier_phone:c.phone,has_login:true,
    previous_courier_id:previous||null,
    courier_whatsapp_link:waLink(c.phone,
      `طلب درة العنب ${o.code} (${branch.name_ar}) أُسند إليك. العميل: ${o.customer_name} ${o.customer_phone}${o.customer_address?' · '+o.customer_address:''}`) };
}
async function failDelivery(db,user,orderId,reason) {
  const text = String(reason||'').trim();
  if (!text) throw err('سبب تعذر التسليم مطلوب');
  const o = await db.prepare('SELECT * FROM orders WHERE id=? AND org_id=?').get(orderId,user.org_id);
  if (!o) throw err('طلب غير موجود','NOT_FOUND');
  if (user.role==='courier') { if (o.courier_id!==user.id) throw err('هذا الطلب ليس مسنداً إليك','FORBIDDEN'); }
  else { assertCan(user,'orders.write'); await assertBranchAccess(db,user,o.branch_id); }
  if (!['ready','out_for_delivery'].includes(o.status))
    throw err('تعذر التسليم لطلب جاهز أو مع المندوب فقط');
  await db.prepare(`UPDATE orders SET status='ready',courier_id=NULL,courier_profile_id=NULL,delivery_failure_reason=?,
    delivery_failed_at=?,updated_at=? WHERE id=?`).run(text,now(),now(),o.id);
  await db.prepare('INSERT INTO order_events(order_id,actor_id,actor_label,from_status,to_status,note,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(o.id,user.id,user.name,o.status,'ready',`تعذر التسليم: ${text}`,now());
  await notifyBranchStaff(db,{orgId:user.org_id,branchId:o.branch_id,orderId:o.id,kind:'delivery_failed',
    title:`تعذر تسليم الطلب ${o.code}`,body:text,dedupeBase:`delivery_failed:${o.id}:${Date.now()}`});
  await audit(db,{orgId:user.org_id,userId:user.id,action:'order.delivery_failed',entity:`order:${o.id}`,
    details:{code:o.code,reason:text,previous_courier:o.courier_id}});
  return { ok:true,order_id:o.id,order_code:o.code,status:'ready',delivery_failure_reason:text };
}

/* ---------- courier performance / daily report ---------- */
const minutesBetween = (a,b)=>a&&b?Math.max(0,(new Date(b)-new Date(a))/60000):null;
async function courierPerformance(db,user,{date=mv.today()}={}) {
  const settings=await require('./ops').getSettings(db,user.org_id).catch(()=>({}));
  const incentiveOn=settings.courier_incentives_enabled==='1';
  const perDelivery=settings.courier_incentive_per_delivery_sar===''?null:Number(settings.courier_incentive_per_delivery_sar);
  const ontimeBonus=settings.courier_incentive_ontime_bonus_sar===''?null:Number(settings.courier_incentive_ontime_bonus_sar);
  const dailyTarget=settings.courier_incentive_daily_target===''?null:Number(settings.courier_incentive_daily_target);
  const targetBonus=settings.courier_incentive_target_bonus_sar===''?null:Number(settings.courier_incentive_target_bonus_sar);
  const lateMin=Number(settings.order_late_minutes||60);
  const incentiveFor=(deliveredTodayRows)=>{
    if(!incentiveOn||perDelivery===null) return {enabled:false,amount_sar:null,
      note:'الحوافز موقوفة حتى يعتمد المالك قيمها من لوحته؛ الأداء ظاهر بلا مبلغ مخترع'};
    const ontime=deliveredTodayRows.filter(o=>{const m=minutesBetween(o.picked_up_at||o.assigned_at,o.delivered_at);return m!==null&&m<=lateMin;}).length;
    let amount=deliveredTodayRows.length*perDelivery+(ontimeBonus?ontime*ontimeBonus:0);
    if(dailyTarget&&targetBonus&&deliveredTodayRows.length>=dailyTarget) amount+=targetBonus;
    return {enabled:true,amount_sar:Math.round(amount*100)/100,per_delivery_sar:perDelivery,
      ontime_count:ontime,ontime_bonus_sar:ontimeBonus,daily_target:dailyTarget,target_bonus_sar:targetBonus,
      note:'حافز محسوب من قيم معتمدة مدخلة من المالك وطلبات مسلّمة فعلية اليوم'};
  };
  const couriers = user.role==='courier'
    ? (await courierRows(db,user)).filter(c=>c.id===user.id)
    : await courierRows(db,user);
  if (user.role!=='courier') assertCan(user,'couriers.read');
  const out=[];
  for (const c of couriers) {
    const delivered = await db.prepare(`SELECT * FROM orders WHERE org_id=? AND courier_id=?
      AND status='delivered' ORDER BY delivered_at`).all(user.org_id,c.id);
    const todayDelivered = delivered.filter(o=>mv.riyadhDate(o.delivered_at)===date);
    const durations = todayDelivered.map(o=>minutesBetween(o.picked_up_at||o.assigned_at,o.delivered_at))
      .filter(v=>v!==null);
    const allDurations = delivered.map(o=>minutesBetween(o.picked_up_at||o.assigned_at,o.delivered_at))
      .filter(v=>v!==null);
    const failedToday = Number((await db.prepare(`SELECT COUNT(*) n FROM order_events e
      JOIN orders o ON o.id=e.order_id WHERE o.org_id=? AND e.actor_id=? AND e.note LIKE 'تعذر التسليم:%'
      AND substr(e.created_at,1,10)=?`).get(user.org_id,c.id,date)).n);
    const fb = await db.prepare(`SELECT COUNT(*) n,AVG(rating) avg FROM order_feedback
      WHERE org_id=? AND courier_id=? AND rating IS NOT NULL`).get(user.org_id,c.id);
    const avg = a=>a.length?Math.round(a.reduce((x,y)=>x+y,0)/a.length):null;
    const row = { courier_id:c.id,name:c.name,active:c.active,
      courier_status:c.courier_status,courier_status_ar:c.courier_status_ar,
      branches:c.branches,zone:c.courier_zone,
      active_deliveries:Number(c.active_deliveries),capacity_left:c.capacity_left,
      delivered_today:todayDelivered.length,delivered_total:delivered.length,
      avg_delivery_minutes_today:avg(durations),avg_delivery_minutes_total:avg(allDurations),
      failed_today:failedToday,failed_total:Number(c.failed_total),
      rating_avg:fb.avg===null?null:Math.round(Number(fb.avg)*10)/10,rating_count:Number(fb.n),incentive:incentiveFor(todayDelivered) };
    row.daily_report = `تقرير مندوب درة العنب — ${c.name} ${date}\nمسلّم اليوم: ${row.delivered_today} · نشط الآن: ${row.active_deliveries} · تعذر اليوم: ${row.failed_today}\nمتوسط زمن التوصيل اليوم: ${row.avg_delivery_minutes_today??'—'} دقيقة · التقييم: ${row.rating_avg??'—'} (${row.rating_count})`;
    row.whatsapp_link = waLink(c.phone,row.daily_report);
    out.push(row);
  }
  if(user.role!=='courier'){
    for(const pr of await profileRows(db,user)){
      const delivered=await db.prepare("SELECT * FROM orders WHERE org_id=? AND courier_profile_id=? AND status='delivered' ORDER BY delivered_at").all(user.org_id,pr.id);
      const todayDelivered=delivered.filter(o=>mv.riyadhDate(o.delivered_at)===date);
      const avg=a=>a.length?Math.round(a.reduce((x,y)=>x+y,0)/a.length):null;
      const dur=rows=>rows.map(o=>minutesBetween(o.picked_up_at||o.assigned_at,o.delivered_at)).filter(v=>v!==null);
      const failed=await db.prepare("SELECT * FROM orders WHERE org_id=? AND courier_profile_id=? AND delivery_failed_at IS NOT NULL").all(user.org_id,pr.id);
      const row={courier_id:null,courier_profile_id:pr.id,has_login:false,name:pr.name,active:pr.active,
        courier_status:pr.status,courier_status_ar:pr.status_ar,branches:pr.branches,zone:pr.zone,
        active_deliveries:pr.active_orders,capacity_left:pr.capacity_left,
        delivered_today:todayDelivered.length,delivered_total:delivered.length,
        avg_delivery_minutes_today:avg(dur(todayDelivered)),avg_delivery_minutes_total:avg(dur(delivered)),
        failed_today:failed.filter(o=>mv.riyadhDate(o.delivery_failed_at)===date).length,
        failed_total:failed.length,rating_avg:null,rating_count:0,incentive:incentiveFor(todayDelivered)};
      row.daily_report=`تقرير مندوب درة العنب — ${pr.name} ${date}\nمسلّم اليوم: ${row.delivered_today} · نشط الآن: ${row.active_deliveries} · تعذر اليوم: ${row.failed_today}\nمتوسط زمن التوصيل اليوم: ${row.avg_delivery_minutes_today??'—'} دقيقة\nملف بلا حساب دخول بعد`;
      row.whatsapp_link=waLink(pr.phone,row.daily_report);
      out.push(row);
    }
  }
  return { date,rows:out,note:'الأزمنة من الاستلام من الفرع أو الإسناد إلى التسليم المسجل في النظام' };
}

/* ---------- printable invoice / label ---------- */
async function printOrder(db,user,id) {
  const o = await db.prepare(`SELECT o.*,b.name_ar branch,u.name courier_name FROM orders o
    JOIN branches b ON b.id=o.branch_id LEFT JOIN users u ON u.id=o.courier_id
    WHERE o.id=? AND o.org_id=?`).get(id,user.org_id);
  if (!o) throw err('طلب غير موجود','NOT_FOUND');
  if (user.role==='courier') { if (o.courier_id!==user.id) throw err('هذا الطلب ليس مسنداً إليك','FORBIDDEN'); }
  else { assertCan(user,'orders.read'); await assertBranchAccess(db,user,o.branch_id); }
  const items = await db.prepare('SELECT * FROM order_items WHERE order_id=? ORDER BY id').all(id);
  const rows = items.map(i=>`<tr><td>${esc(i.product_name)}</td><td>${i.qty} ${esc(i.unit)}</td>
    <td>${i.unit_price===null?'يُؤكد':i.unit_price+' ر.س'}</td>
    <td>${i.unit_price===null?'—':(i.qty*i.unit_price)+' ر.س'}</td></tr>`).join('');
  const html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>طلب ${esc(o.code)}</title>
<style>body{font-family:system-ui,Tahoma,sans-serif;margin:16px;color:#111}.label{border:2px solid #111;border-radius:12px;padding:16px;max-width:520px;margin:auto}table{width:100%;border-collapse:collapse}td,th{border-bottom:1px solid #ccc;padding:7px;text-align:right}.big{font-size:28px;font-weight:800}@media print{button{display:none}body{margin:0}}</style></head>
<body><div class="label"><div class="big">درة العنب — ${esc(o.code)}</div>
<p>${esc(o.branch)} · ${o.fulfillment==='delivery'?'توصيل':'استلام من الفرع'}${o.scheduled_slot?' · '+esc(o.scheduled_slot.replace('T',' ')):''}</p>
<p><b>${esc(o.customer_name)}</b> · ${esc(o.customer_phone)}${o.customer_neighborhood?'<br>الحي: '+esc(o.customer_neighborhood):''}${o.customer_address?'<br>'+esc(o.customer_address):''}${o.note?'<br>ملاحظة: '+esc(o.note):''}</p>
<table><tr><th>الصنف</th><th>الكمية</th><th>السعر</th><th>المجموع</th></tr>${rows}</table>
<p>الأصناف: ${o.subtotal_sar??'يُؤكد'} ر.س · خصم: ${o.discount_sar||0} · توصيل: ${o.delivery_fee||0}<br>
<b>الإجمالي عند التسليم: ${o.total_complete?o.total_sar+' ر.س':'يُؤكد عند تأكيد الطلب'}</b>${o.courier_name?'<br>المندوب: '+esc(o.courier_name):''}</p>
<button onclick="window.print()">طباعة فاتورة / ملصق</button></div></body></html>`;
  await audit(db,{orgId:user.org_id,userId:user.id,action:'order.print',entity:`order:${o.id}`,details:{code:o.code}});
  return { code:o.code,html };
}

/* ---------- courier location (explicit consent, shift only) ---------- */
const validLatLng=(lat,lng)=>lat!==null&&lat!==undefined&&lat!==''&&lng!==null&&lng!==undefined&&lng!==''
  &&Number.isFinite(Number(lat))&&Number.isFinite(Number(lng))
  &&Math.abs(Number(lat))<=90&&Math.abs(Number(lng))<=180
  &&!(Number(lat)===0&&Number(lng)===0);
async function updateCourierLocation(db,user,{sharing,lat=null,lng=null,accuracy=null,order_id=null}={}) {
  if (user.role!=='courier') throw err('مشاركة الموقع للمندوب نفسه فقط','FORBIDDEN');
  const me=await db.prepare('SELECT * FROM users WHERE id=? AND org_id=?').get(user.id,user.org_id);
  if (!me||me.active===0) throw err('حساب المندوب موقوف','FORBIDDEN');
  if (sharing===false || sharing===0 || sharing==='0') {
    await db.prepare(`UPDATE users SET location_sharing=0,location_lat=NULL,location_lng=NULL,
      location_accuracy=NULL,location_updated_at=NULL,location_order_id=NULL WHERE id=?`).run(user.id);
    await audit(db,{orgId:user.org_id,userId:user.id,action:'courier.location.stop'});
    return { ok:true,sharing:false,note:'أُوقفت مشاركة الموقع وحُذفت الإحداثيات المحفوظة' };
  }
  if (sharing!==true && sharing!==1 && sharing!=='1')
    throw err('يلزم إذن صريح من المندوب لمشاركة الموقع');
  if ((me.courier_status||'available')==='unavailable')
    throw err('الموقع أثناء الوردية فقط: غيّر حالتك إلى متاح أو مشغول أولاً');
  if (!validLatLng(lat,lng)) throw err('إحداثيات موقع غير صالحة');
  let orderId=order_id?Number(order_id):null;
  if (orderId) {
    const o=await db.prepare(`SELECT id FROM orders WHERE id=? AND org_id=? AND courier_id=?
      AND status IN ('ready','out_for_delivery')`).get(orderId,user.org_id,user.id);
    if (!o) throw err('الطلب المرتبط بالموقع ليس مسنداً إليك أو ليس نشطاً','FORBIDDEN');
  } else {
    const active=await db.prepare(`SELECT id FROM orders WHERE org_id=? AND courier_id=?
      AND status='out_for_delivery' ORDER BY id DESC LIMIT 1`).get(user.org_id,user.id);
    orderId=active?.id||null;
  }
  const acc=accuracy===null||accuracy===undefined?null:Number(accuracy);
  if (acc!==null&&(!Number.isFinite(acc)||acc<0)) throw err('دقة GPS غير صالحة');
  await db.prepare(`UPDATE users SET location_sharing=1,location_lat=?,location_lng=?,
    location_accuracy=?,location_updated_at=?,location_order_id=? WHERE id=?`)
    .run(Number(lat),Number(lng),acc,now(),orderId,user.id);
  return { ok:true,sharing:true,lat:Number(lat),lng:Number(lng),accuracy:acc,
    updated_at:now(),order_id:orderId,
    note:'يُشارك موقعك الآن أثناء الوردية فقط، ويمكنك إيقافه في أي وقت من لوحة المندوب' };
}
function locationView(row,staleMinutes=5) {
  if (!row?.location_sharing || row.location_lat===null || row.location_lat===undefined) return null;
  const ageMin=row.location_updated_at?(Date.now()-new Date(row.location_updated_at))/60000:null;
  return { lat:Number(row.location_lat),lng:Number(row.location_lng),
    accuracy_m:row.location_accuracy===null?null:Number(row.location_accuracy),
    updated_at:row.location_updated_at,age_minutes:ageMin===null?null:Math.round(ageMin*10)/10,
    stale:ageMin===null||ageMin>staleMinutes,order_id:row.location_order_id||null };
}
async function courierMap(db,user,settings={}) {
  if (user.role==='courier') throw err('خريطة المناديب للإدارة والمشرفين؛ المندوب يرى موقعه وطلباته فقط','FORBIDDEN');
  assertCan(user,'couriers.read');
  const staleMinutes=Math.max(1,Number(settings.courier_location_stale_minutes||5));
  const ids=await allowedBranchIds(db,user);
  const couriers=await courierRows(db,user);
  const visible=couriers.filter(c=>user.role==='owner'||!c.branches.length||c.branches.some(b=>ids.includes(b.id)));
  const raw=await db.prepare(`SELECT id,location_sharing,location_lat,location_lng,location_accuracy,
    location_updated_at,location_order_id FROM users WHERE org_id=? AND role='courier'`).all(user.org_id);
  const locById=Object.fromEntries(raw.map(r=>[r.id,locationView(r,staleMinutes)]));
  const orders=await db.prepare(`SELECT o.id,o.code,o.status,o.branch_id,o.courier_id,o.customer_name,
    o.customer_neighborhood,o.delivery_zone,o.customer_address,o.customer_lat,o.customer_lng,
    o.scheduled_slot,b.name_ar branch,u.name courier_name FROM orders o
    JOIN branches b ON b.id=o.branch_id LEFT JOIN users u ON u.id=o.courier_id
    WHERE o.org_id=? AND o.branch_id IN (${ids.map(()=>'?').join(',')})
    AND o.status IN ('ready','out_for_delivery') ORDER BY COALESCE(o.scheduled_slot,o.created_at),o.id`)
    .all(user.org_id,...ids);
  let branchSettings={}; try{branchSettings=JSON.parse(settings.branch_settings_json||'{}');}catch(e){}
  const branches=(await db.prepare(`SELECT id,name_ar,city FROM branches WHERE org_id=?
    AND id IN (${ids.map(()=>'?').join(',')}) ORDER BY id`).all(user.org_id,...ids))
    .map(b=>{const cfg=branchSettings[b.id]||branchSettings[String(b.id)]||{};
      return {...b,lat:validLatLng(cfg.lat,cfg.lng)?Number(cfg.lat):null,
        lng:validLatLng(cfg.lat,cfg.lng)?Number(cfg.lng):null,
        maps_url:cfg.maps_url||null,location_note:validLatLng(cfg.lat,cfg.lng)?'إحداثيات مضبوطة من الإدارة':'إحداثيات الفرع غير مضبوطة بعد'};});
  return { stale_minutes:staleMinutes,
    couriers:visible.map(c=>({...c,location:locById[c.id]||null,
      location_status:locById[c.id]?(locById[c.id].stale?'موقع قديم':'يشارك موقعه'):'لا يشارك موقعه'})),
    orders:orders.map(o=>({...o,
      customer_location:validLatLng(o.customer_lat,o.customer_lng)
        ?{lat:Number(o.customer_lat),lng:Number(o.customer_lng)}:null})),
    branches,
    map:{provider:'OpenStreetMap + Leaflet',tile_url:'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      attribution:'© OpenStreetMap contributors',
      note:'الموقع بإذن المندوب أثناء الوردية فقط؛ الدقة تعتمد على GPS وإذن المتصفح، والقائمة أسفل الخريطة بديل عند تعذر البلاطات'} };
}
async function customerCourierLocation(db,order,settings={}) {
  if (settings.customer_location_tracking_enabled!=='1') return null;
  if (order.status!=='out_for_delivery'||!order.courier_id) return null;
  const row=await db.prepare(`SELECT location_sharing,location_lat,location_lng,location_accuracy,
    location_updated_at,location_order_id FROM users WHERE id=?`).get(order.courier_id);
  const loc=locationView(row,Math.max(1,Number(settings.courier_location_stale_minutes||5)));
  if (!loc) return null;
  return { ...loc,note:loc.stale?'آخر موقع معروف للمندوب وقد يكون قديماً':'موقع المندوب أثناء توصيل طلبك' };
}

module.exports = { COURIER_CITY_TARGETS,profileRows,createCourierProfile,updateCourierProfile,deleteCourierProfile,courierReadiness,customerCourierWhatsapp,COURIER_STATUS,notify,notifyBranchStaff,listNotifications,ackNotification,
  checkLateOrders,courierRows,updateCourier,setOwnCourierStatus,assignmentSuggestion,
  assignCourier,failDelivery,courierPerformance,printOrder,waLink,normalizePhone,
  updateCourierLocation,locationView,courierMap,customerCourierLocation,validLatLng };
