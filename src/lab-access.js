'use strict';
/** Lab scope for Durat Alenab's three labs (owner structure 2026-12-21):
 * Unaizah lab serves Unaizah/Buraidah/Rass, Hail lab serves Hail's three
 * branches, Riyadh lab is inside the Riyadh store. Lab managers are scoped
 * by user_labs; branch staff see only their branch's lab. */
const { now } = require('./db');
const { allowedBranchIds } = require('./auth');
const { audit } = require('./audit');

const DURAT_LABS = [
  { key:'unaizah-lab', name_ar:'معمل عنيزة', city:'عنيزة', serves:['al-fakhriyah','al-qadisiyah','buraidah-basatin','buraidah-north','rass'] },
  { key:'hail-lab', name_ar:'معمل حائل', city:'حائل', serves:['hail-naqrah','hail-sadyan','hail-wadi'] },
  { key:'riyadh-lab', name_ar:'معمل الرياض داخل المحل', city:'الرياض', serves:['riyadh'] },
];
const err=(m,code='VALIDATION')=>{const e=new Error(m);e.code=code;return e;};

async function ensureLabs(db, orgId) {
  for (const lab of DURAT_LABS)
    await db.prepare(`INSERT INTO labs(org_id,lab_key,name_ar,city,active,created_at,updated_at)
      VALUES(?,?,?,?,1,?,?) ON CONFLICT(org_id,lab_key) DO NOTHING`)
      .run(orgId, lab.key, lab.name_ar, lab.city, now(), now());
  return listLabsRaw(db, orgId);
}
async function listLabsRaw(db, orgId) {
  return db.prepare('SELECT * FROM labs WHERE org_id=? AND active=1 ORDER BY id').all(orgId);
}
async function branchSettings(db, orgId) {
  const row = await db.prepare("SELECT value FROM settings WHERE org_id=? AND key='branch_settings_json'").get(orgId).catch(()=>null);
  try { const cfg=JSON.parse(row?.value||'{}'); return cfg && typeof cfg==='object' && !Array.isArray(cfg) ? cfg : {}; }
  catch(e){ return {}; }
}
async function branchLab(db, orgId, branchId) {
  const cfg = await branchSettings(db, orgId);
  const c = cfg[branchId] || {};
  return { lab_key:c.lab_key||null, lab_name:c.lab_name||null };
}
/** Lab keys this user may see/act on. Owner/accountant: all labs in org.
 * Lab/purchasing managers: explicit user_labs assignments (purchasing with
 * no branch/lab scope is org-wide by owner creation choice).
 * Branch roles: labs serving their assigned branches. */
async function allowedLabKeys(db, user) {
  await ensureLabs(db, user.org_id).catch(()=>[]);
  const all = (await listLabsRaw(db, user.org_id)).map(l=>l.lab_key);
  if (user.role==='owner' || user.role==='accountant_readonly') return all;
  if (user.role==='lab_manager') return (user.lab_keys||[]).filter(k=>all.includes(k));
  if (user.role==='purchasing_manager') {
    const scoped=[...(user.lab_keys||[])];
    if (!scoped.length && !(user.branches||[]).length) return all;
    const cfg=await branchSettings(db,user.org_id);
    for (const b of user.branches||[]) if (cfg[b.id]?.lab_key) scoped.push(cfg[b.id].lab_key);
    return [...new Set(scoped)].filter(k=>all.includes(k));
  }
  const ids = await allowedBranchIds(db, user);
  const cfg = await branchSettings(db, user.org_id);
  return [...new Set(ids.map(id=>cfg[id]?.lab_key).filter(Boolean))].filter(k=>all.includes(k));
}
async function assertLabAccess(db, user, labKey) {
  if (!labKey) throw err('اختر المعمل');
  if (!(await allowedLabKeys(db,user)).includes(labKey))
    throw err('لا صلاحية للوصول إلى هذا المعمل','FORBIDDEN');
}
async function labBranches(db, user, labKey) {
  const cfg = await branchSettings(db, user.org_id);
  const rows = await db.prepare('SELECT * FROM branches WHERE org_id=? ORDER BY id').all(user.org_id);
  return rows.filter(b=>cfg[b.id]?.lab_key===labKey && cfg[b.id]?.coming_soon!==true)
    .map(b=>({ ...b, lab_key:labKey, district:cfg[b.id]?.district||null }));
}
async function createLab(db, user, { lab_key, name_ar, city=null }={}) {
  if (user.role!=='owner') throw err('إنشاء معمل للإدارة العليا فقط','FORBIDDEN');
  const key=String(lab_key||'').trim().toLowerCase();
  if (!/^[a-z][a-z0-9-]{1,40}$/.test(key)) throw err('مفتاح المعمل بحروف إنجليزية صغيرة وشرطات');
  if (!String(name_ar||'').trim()) throw err('اسم المعمل مطلوب');
  await ensureLabs(db,user.org_id);
  const id=Number((await db.prepare(`INSERT INTO labs(org_id,lab_key,name_ar,city,active,created_at,updated_at)
    VALUES(?,?,?,?,1,?,?) ON CONFLICT(org_id,lab_key) DO UPDATE SET name_ar=excluded.name_ar,city=excluded.city,active=1,updated_at=excluded.updated_at`)
    .run(user.org_id,key,String(name_ar).trim(),city||null,now(),now())).lastInsertRowid);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'lab.upsert',entity:`lab:${key}`,details:{name_ar,city}});
  return db.prepare('SELECT * FROM labs WHERE org_id=? AND lab_key=?').get(user.org_id,key);
}
module.exports={ DURAT_LABS, ensureLabs, listLabsRaw, branchSettings, branchLab,
  allowedLabKeys, assertLabAccess, labBranches, createLab };
