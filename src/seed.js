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

/** Real Durat Alenab catalog per owner's latest approved price list (2026-12-19).
 * Editable/deactivatable in admin. reference_price is admin-only metadata and is
 * never shown in quantity-movement screens/reports. Box sizes for grape leaves/
 * cabbage at 10/20/30/40/80 SAR are NOT seeded: exact size mapping unconfirmed,
 * owner to add from admin. This catalog is not a statement of today's stock. */
const CATALOG = [
  ['ورق عنب كلاسيك','حبة','ورق عنب',10,null,null],
  ['ورق عنب سبايسي','حبة','ورق عنب',11,null,null],
  ['ملفوف كلاسيك','حبة','ملفوف',20,null,null],
  ['ملفوف سبايسي','حبة','ملفوف',21,null,null],
  ['محاشي مشكلة','حبة','محاشي',30,2,'حد أدنى 5 حبات'],
  ['كبة','حبة','كبة',40,2,'حد أدنى 5 حبات'],
  ['فتة درة العنب صغير','علبة','فتة',50,10,null],
  ['فتة درة العنب كبير','علبة','فتة',51,15,null],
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
  return added;
}
async function seed(db, env = process.env) {
  const existing = await db.prepare("SELECT id FROM organizations WHERE slug='durat-alenab'").get();
  if (existing) {
    resolveSeedPasswords(env, { creating: false }); // still reject weak/default env values in prod
    await seedCatalog(db, existing.id);
    return { orgId: existing.id, created: false };
  }
  const passwords = resolveSeedPasswords(env, { creating: true });
  const orgId = Number((await db.prepare('INSERT INTO organizations(name,slug,created_at) VALUES(?,?,?)')
    .run('Durat Alenab — درة العنب', 'durat-alenab', now())).lastInsertRowid);
  const insB = db.prepare('INSERT INTO branches(org_id,name_ar,name_en,city,slug) VALUES(?,?,?,?,?)');
  const fakhriyah = Number((await insB.run(orgId, 'الفاخرية', 'Al Fakhriyah', 'عنيزة', 'al-fakhriyah')).lastInsertRowid);
  const qadisiyah = Number((await insB.run(orgId, 'القادسية', 'Al Qadisiyah', 'عنيزة', 'al-qadisiyah')).lastInsertRowid);
  const insU = db.prepare('INSERT INTO users(org_id,email,name,role,password_hash,created_at) VALUES(?,?,?,?,?,?)');
  const owner = Number((await insU.run(orgId, 'admin@durat.local', 'الإدارة العليا', 'owner',
    hashPassword(passwords.ADRA_ADMIN_PASSWORD), now())).lastInsertRowid);
  const mgrF = Number((await insU.run(orgId, 'fakhriyah@durat.local', 'مدير الفاخرية', 'branch_manager',
    hashPassword(passwords.ADRA_FAKHRIYAH_PASSWORD), now())).lastInsertRowid);
  const mgrQ = Number((await insU.run(orgId, 'qadisiyah@durat.local', 'مدير القادسية', 'branch_manager',
    hashPassword(passwords.ADRA_QADISIYAH_PASSWORD), now())).lastInsertRowid);
  const link = db.prepare('INSERT INTO user_branches(user_id,branch_id) VALUES(?,?)');
  await link.run(owner, fakhriyah); await link.run(owner, qadisiyah);
  await link.run(mgrF, fakhriyah); await link.run(mgrQ, qadisiyah);
  await seedCatalog(db, orgId);
  return { orgId, branches: { fakhriyah, qadisiyah }, users: { owner, mgrF, mgrQ }, created: true };
}
if (require.main === module) {
  (async () => {
    const db = openDb();
    try { console.log(await seed(db)); } finally { await db.close(); }
  })().catch(e => { console.error(e.message); process.exit(1); });
}
module.exports = { seed, resolveSeedPasswords };
