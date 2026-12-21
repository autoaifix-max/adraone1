'use strict';
const { openDb, now, isProduction } = require('./db');
const { hashPassword } = require('./auth');

/** Seeds Durat Alenab + two Unaizah branches + 3 accounts. Idempotent.
 * Passwords come from env. Defaults are LOCAL-ONLY placeholders: in
 * production (VERCEL=1 or NODE_ENV=production) seed refuses them and
 * requires all three ADRA_*_PASSWORD vars, 12+ chars, at first creation. */
const PASSWORD_VARS = [
  ['ADRA_ADMIN_PASSWORD', 'adra-admin-change-me'],
  ['ADRA_FAKHRIYAH_PASSWORD', 'adra-fakhriyah-change-me'],
  ['ADRA_QADISIYAH_PASSWORD', 'adra-qadisiyah-change-me'],
];
const isDefaultPassword = pw => /^adra-.*-change-me$/.test(String(pw || ''));
/** Resolve the three seed passwords or throw. `creating` = first creation. */
function resolveSeedPasswords(env = process.env, { creating = true } = {}) {
  const prod = isProduction(env);
  const out = {};
  for (const [name, fallback] of PASSWORD_VARS) {
    const value = env[name];
    if (prod && value !== undefined && value !== '') {
      if (isDefaultPassword(value) || value.length < 12) {
        throw new Error(`ADRA: ${name} ضعيفة أو افتراضية في الإنتاج؛ اشترط 12 حرفاً فأكثر وليست كلمة المرور الافتراضية.`);
      }
      out[name] = value;
    } else if (prod && creating) {
      throw new Error(`ADRA: ${name} غير مضبوطة؛ في الإنتاج يلزم ضبط كلمات مرور الحسابات الثلاثة (12 حرفاً فأكثر) قبل أول إنشاء.`);
    } else {
      out[name] = value || fallback; // local/dev only
    }
  }
  return out;
}

/** Real Durat Alenab catalog per owner's approved price list, confirmed
 * 2026-12-19: grape-leaf/cabbage piece = 1 SAR; their boxes hold as many
 * pieces as the price (10/20/30/40/80 pieces at 10/20/30/40/80 SAR).
 * Editable/deactivatable in admin. reference_price is admin/store metadata and
 * is never shown in quantity-movement screens/reports. This catalog is not a
 * statement of today's stock. */
const CATALOG = [
  ['ورق عنب كلاسيك','حبة','ورق عنب',10,1,null],
  ['ورق عنب سبايسي','حبة','ورق عنب',11,1,null],
  ['ملفوف كلاسيك','حبة','ملفوف',20,1,null],
  ['ملفوف سبايسي','حبة','ملفوف',21,1,null],
  ['محاشي مشكلة','حبة','محاشي',30,2,'حد أدنى 5 حبات'],
  ['كبة','حبة','كبة',40,2,'حد أدنى 5 حبات'],
  ['فتة درة العنب صغير','علبة','فتة',50,10,null],
  ['فتة درة العنب كبير','علبة','فتة',51,15,null],
  ['بوكس ورق عنب 10 حبات','بوكس','بوكسات',62,10,null],
  ['بوكس ورق عنب 20 حبة','بوكس','بوكسات',63,20,null],
  ['بوكس ورق عنب 30 حبة','بوكس','بوكسات',64,30,null],
  ['بوكس ورق عنب 40 حبة','بوكس','بوكسات',65,40,null],
  ['بوكس ورق عنب 80 حبة','بوكس','بوكسات',66,80,null],
  ['بوكس ملفوف 10 حبات','بوكس','بوكسات',67,10,null],
  ['بوكس ملفوف 20 حبة','بوكس','بوكسات',68,20,null],
  ['بوكس ملفوف 30 حبة','بوكس','بوكسات',69,30,null],
  ['بوكس ملفوف 40 حبة','بوكس','بوكسات',70,40,null],
  ['بوكس ملفوف 80 حبة','بوكس','بوكسات',71,80,null],
  ['بوكس العائلة 50 حبة','بوكس','بوكسات',60,80,null],
  ['بوكس الجمعات 100 حبة','بوكس','بوكسات',61,150,null],
];
async function seedCatalog(db, orgId) {
  // ON CONFLICT DO NOTHING is valid on both SQLite and Postgres.
  const ins = db.prepare(`INSERT INTO products(org_id,name,unit,category,sort_order,active,reference_price,notes,created_at,updated_at)
    VALUES(?,?,?,?,?,1,?,?,?,?) ON CONFLICT DO NOTHING`);
  let added = 0;
  for (const [name, unit, category, sort, price, notes] of CATALOG)
    added += Number((await ins.run(orgId, name, unit, category, sort, price, notes, now(), now())).changes);
  // Owner-confirmed piece price (2026-12-19) for catalogs seeded before it:
  // fill only where still unknown, never overwrite an admin-set price.
  await db.prepare(`UPDATE products SET reference_price=1, updated_at=?
    WHERE org_id=? AND reference_price IS NULL
      AND name IN ('ورق عنب كلاسيك','ورق عنب سبايسي','ملفوف كلاسيك','ملفوف سبايسي')`)
    .run(now(), orgId);
  return added;
}
const catalogReady=new WeakMap();
/** Seed the catalog only when it is actually missing: one COUNT query per
 * process, then process memory. The store catalog endpoint used to run the
 * full seed (20 inserts + update, each a Neon round-trip) on EVERY request,
 * which made the catalog take ~3.1s. */
async function ensureCatalog(db){
  if(!catalogReady.has(db)) catalogReady.set(db,(async()=>{
    const { orgId } = await ensureOrg(db);
    const r = await db.prepare('SELECT COUNT(*) AS c FROM products WHERE org_id=?').get(orgId);
    if (Number(r.c) < CATALOG.length) await seedCatalog(db, orgId);
    return orgId;
  })().catch(e=>{ catalogReady.delete(db); throw e; }));
  return catalogReady.get(db);
}
async function ensureOrg(db) {
  const existing = await db.prepare("SELECT id FROM organizations WHERE slug='durat-alenab'").get();
  if (existing) return { orgId: existing.id, created: false };
  const orgId = Number((await db.prepare('INSERT INTO organizations(name,slug,created_at) VALUES(?,?,?)')
    .run('Durat Alenab — درة العنب', 'durat-alenab', now())).lastInsertRowid);
  const insB = db.prepare('INSERT INTO branches(org_id,name_ar,name_en,city,slug) VALUES(?,?,?,?,?)');
  await insB.run(orgId, 'الفاخرية', 'Al Fakhriyah', 'عنيزة', 'al-fakhriyah');
  await insB.run(orgId, 'القادسية', 'Al Qadisiyah', 'عنيزة', 'al-qadisiyah');
  await insB.run(orgId, 'الرياض', 'Riyadh', 'الرياض', 'riyadh');
  await seedCatalog(db, orgId);
  return { orgId, created: true };
}
/** Branch locations sent by the owner as Google Maps links on 2026-12-20.
 * Coordinates are from the matching public place records for the two
 * Unaizah branches (Qadisiyah record carries the store WhatsApp number);
 * maps_url keeps the owner's exact link for navigation. Fill only missing
 * values so an admin correction in branch settings always wins. */
const BRANCH_LOCATIONS = {
  'al-fakhriyah': { lat: 26.07635, lng: 43.97828,
    maps_url: 'https://maps.app.goo.gl/e6b5EmjNt8aGouA26' },
  'al-qadisiyah': { lat: 26.1059745, lng: 44.0030316,
    maps_url: 'https://maps.app.goo.gl/6hafqk9mXS4Dvuqe9?g_st=AC' },
  // Owner sent Riyadh link + branch phone 2026-12-21; coordinates are from
  // the matching public place record carrying that exact branch phone.
  // Abu Man'a is branch manager via his existing owner account (no new
  // password). Courier contact details are production DB only, never code.
  riyadh: { lat: 24.812827, lng: 46.799237,
    maps_url: 'https://maps.app.goo.gl/K6NxK68H7zPsdbrP7?g_st=AC',
    phone: '0531914993', whatsapp_number: '966531914993',
    manager_name: 'أبو مانع' },
};
async function ensureBranchLocations(db, orgId) {
  const branches = await db.prepare('SELECT id,slug FROM branches WHERE org_id=?').all(orgId);
  const row = await db.prepare("SELECT value FROM settings WHERE org_id=? AND key='branch_settings_json'").get(orgId);
  let cfg = {}; try { cfg = JSON.parse(row?.value || '{}'); } catch (e) { cfg = {}; }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};
  let changed = false;
  for (const b of branches) {
    const loc = BRANCH_LOCATIONS[b.slug]; if (!loc) continue;
    const cur = (cfg[b.id] && typeof cfg[b.id] === 'object') ? cfg[b.id] : {};
    const next = { ...cur };
    if (next.lat === undefined || next.lng === undefined) { next.lat = loc.lat; next.lng = loc.lng; }
    if (!next.maps_url) next.maps_url = loc.maps_url;
    for (const k of ['phone','whatsapp_number','manager_name'])
      if (!next[k] && loc[k]) next[k] = loc[k];
    if (JSON.stringify(next) !== JSON.stringify(cur)) { cfg[b.id] = next; changed = true; }
  }
  if (changed)
    await db.prepare(`INSERT INTO settings(org_id,key,value) VALUES(?,'branch_settings_json',?)
      ON CONFLICT(org_id,key) DO UPDATE SET value=excluded.value`).run(orgId, JSON.stringify(cfg));
  return changed;
}
/** Owner-approved Durat Alenab delivery policy (2026-12-20): free for
 * customers within 5 drive-minutes of the fulfilling branch at any order
 * value; free for orders of 50 SAR or more anywhere in Unaizah; 10 SAR for
 * orders under 50 SAR farther than 5 minutes. No delivery minimum.
 * Applied ONCE (delivery_policy_applied marker) so later admin edits win. */
const DELIVERY_POLICY = {
  delivery_fee_default:'10', delivery_min_order:'0', delivery_free_over:'50',
  delivery_zones_json:'', delivery_approved:'1', delivery_near_free:'1',
  delivery_near_minutes:'5', delivery_policy_applied:'1',
};
async function ensureDeliveryPolicy(db, orgId) {
  const row = await db.prepare("SELECT value FROM settings WHERE org_id=? AND key='delivery_policy_applied'").get(orgId);
  if (row && row.value==='1') return false;
  for (const [k,v] of Object.entries(DELIVERY_POLICY))
    await db.prepare(`INSERT INTO settings(org_id,key,value) VALUES(?,?,?)
      ON CONFLICT(org_id,key) DO UPDATE SET value=excluded.value`).run(orgId,k,v);
  return true;
}
/** Owner-approved Durat Alenab work hours (2026-12-20): both branches
 * (Al Fakhriyah + Al Qadisiyah) daily 09:00-01:00 after midnight.
 * Applied ONCE (work_hours_policy_applied marker) so later admin edits
 * win. enforce=false is only for deterministic tests that create orders
 * at any wall-clock hour; production/dev seeding enforces rejection of
 * orders outside work hours (store, WhatsApp and admin order paths all
 * pass through ops.createOrder/assertWorkHours). */
const WORK_HOURS_POLICY = {
  open_time:'09:00', close_time:'01:00', close_time_slots:'01:00',
  work_hours_approved:'1', work_hours_enforced:'1', work_hours_policy_applied:'1',
};
async function ensureWorkHoursPolicy(db, orgId, { enforce=true }={}) {
  const row = await db.prepare("SELECT value FROM settings WHERE org_id=? AND key='work_hours_policy_applied'").get(orgId);
  if (row && row.value==='1') return false;
  for (const [k,v] of Object.entries(WORK_HOURS_POLICY))
    await db.prepare(`INSERT INTO settings(org_id,key,value) VALUES(?,?,?)
      ON CONFLICT(org_id,key) DO UPDATE SET value=excluded.value`)
      .run(orgId,k,k==='work_hours_enforced'&&!enforce?'0':v);
  return true;
}
/** Riyadh branch (owner decision 2026-12-21): same catalog/prices (org-wide
 * products), same approved delivery fees with free-over scope inside Riyadh,
 * same 09:00-01:00 hours (org settings, editable), NO invented location.
 * Idempotent; links existing owner accounts only — no manager/courier
 * accounts or passwords are created here. */
async function ensureRiyadhBranch(db, orgId) {
  let branch = await db.prepare("SELECT * FROM branches WHERE org_id=? AND slug='riyadh'").get(orgId);
  let created = false;
  if (!branch) {
    const id = Number((await db.prepare('INSERT INTO branches(org_id,name_ar,name_en,city,slug) VALUES(?,?,?,?,?)')
      .run(orgId, 'الرياض', 'Riyadh', 'الرياض', 'riyadh')).lastInsertRowid);
    branch = await db.prepare('SELECT * FROM branches WHERE id=?').get(id); created = true;
  }
  const owners = await db.prepare("SELECT id FROM users WHERE org_id=? AND role='owner'").all(orgId);
  for (const o of owners)
    await db.prepare('INSERT INTO user_branches(user_id,branch_id) VALUES(?,?) ON CONFLICT DO NOTHING').run(o.id, branch.id);
  return { branch, created };
}
async function userCount(db, orgId) {
  const r = await db.prepare('SELECT COUNT(*) AS c FROM users WHERE org_id=?').get(orgId);
  return Number(r.c);
}
/** First-run setup is needed only while the org has zero users. */
async function needsSetup(db) {
  const { orgId } = await ensureOrg(db);
  return (await userCount(db, orgId)) === 0;
}
function validateSetupPasswords(passwords, { allowLocalDefaults = false } = {}) {
  const out = {};
  for (const [name] of PASSWORD_VARS) {
    const value = passwords && passwords[name];
    if (!value || (!allowLocalDefaults && isDefaultPassword(value)) || String(value).length < 12) {
      const e = new Error(`كلمة مرور ${name} يجب أن تكون 12 حرفاً فأكثر وليست الافتراضية`);
      e.code = 'VALIDATION'; throw e;
    }
    out[name] = String(value);
  }
  return out;
}
/** Create the three accounts exactly once; permanently locked afterwards. */
async function completeSetup(db, passwords, opts = {}) {
  const valid = validateSetupPasswords(passwords, opts);
  const { orgId } = await ensureOrg(db);
  if ((await userCount(db, orgId)) > 0) {
    const e = new Error('اكتمل الإعداد الأول مسبقاً؛ هذا المسار مقفل نهائياً');
    e.code = 'CLOSED'; throw e;
  }
  const branches = await db.prepare('SELECT id,slug FROM branches WHERE org_id=?').all(orgId);
  const bySlug = Object.fromEntries(branches.map(b => [b.slug, b.id]));
  const insU = db.prepare('INSERT INTO users(org_id,email,name,role,password_hash,created_at) VALUES(?,?,?,?,?,?)');
  const owner = Number((await insU.run(orgId, 'admin@durat.local', 'الإدارة العليا', 'owner',
    hashPassword(valid.ADRA_ADMIN_PASSWORD), now())).lastInsertRowid);
  const mgrF = Number((await insU.run(orgId, 'fakhriyah@durat.local', 'مدير الفاخرية', 'branch_manager',
    hashPassword(valid.ADRA_FAKHRIYAH_PASSWORD), now())).lastInsertRowid);
  const mgrQ = Number((await insU.run(orgId, 'qadisiyah@durat.local', 'مدير القادسية', 'branch_manager',
    hashPassword(valid.ADRA_QADISIYAH_PASSWORD), now())).lastInsertRowid);
  const link = db.prepare('INSERT INTO user_branches(user_id,branch_id) VALUES(?,?)');
  for (const bid of Object.values(bySlug)) await link.run(owner, bid);
  await link.run(mgrF, bySlug['al-fakhriyah']); await link.run(mgrQ, bySlug['al-qadisiyah']);
  return { orgId, users: { owner, mgrF, mgrQ } };
}
async function seed(db, env = process.env, { enforceWorkHours=true }={}) {
  const { orgId, created } = await ensureOrg(db);
  await seedCatalog(db, orgId);
  await ensureRiyadhBranch(db, orgId);
  await ensureBranchLocations(db, orgId);
  await ensureDeliveryPolicy(db, orgId);
  await ensureWorkHoursPolicy(db, orgId, { enforce:enforceWorkHours });
  if ((await userCount(db, orgId)) > 0) {
    resolveSeedPasswords(env, { creating: false }); // reject weak/default env values in prod
    return { orgId, created: false, needsSetup: false };
  }
  // No users yet: env passwords create accounts immediately; in production
  // without them, leave first-run setup open (no default passwords ever).
  const hasEnv = PASSWORD_VARS.every(([name]) => env[name]);
  if (isProduction(env) && !hasEnv) return { orgId, created, needsSetup: true };
  const passwords = resolveSeedPasswords(env, { creating: true });
  const r = await completeSetup(db, passwords, { allowLocalDefaults: !isProduction(env) });
  return { orgId, created, needsSetup: false, users: r.users };
}
if (require.main === module) {
  (async () => {
    const db = openDb();
    try { console.log(await seed(db)); } finally { await db.close(); }
  })().catch(e => { console.error(e.message); process.exit(1); });
}
module.exports = { seed, resolveSeedPasswords, needsSetup, completeSetup, ensureCatalog, ensureBranchLocations, BRANCH_LOCATIONS, ensureDeliveryPolicy, DELIVERY_POLICY, ensureWorkHoursPolicy, WORK_HOURS_POLICY, ensureRiyadhBranch, CATALOG };
