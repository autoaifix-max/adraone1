'use strict';
const crypto = require('node:crypto');
const { now, isProduction } = require('./db');

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}
function verifyPassword(pw, stored) {
  const [, salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const calc = crypto.scryptSync(pw, salt, 64);
  return crypto.timingSafeEqual(calc, Buffer.from(hash, 'hex'));
}
const SESSION_COOKIE = 'adra_session';
const SESSION_MAX_AGE = 7 * 86400; // seconds, matches session row expiry
async function createSession(db, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const expires = new Date(Date.now() + SESSION_MAX_AGE * 1000).toISOString();
  await db.prepare('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').run(tokenHash, userId, expires);
  return token;
}
/** Set-Cookie value for the session. Bearer auth keeps working in parallel;
 * the cookie is the browser path (HttpOnly, SameSite=Lax, Secure in prod).
 * SESSION_SECRET is not used: tokens are random and only their hash is
 * stored, so there is nothing to sign (see .env.example). */
function sessionCookie(token, env = process.env) {
  const secure = isProduction(env) ? '; Secure' : '';
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MAX_AGE}${secure}`;
}
function tokenFromCookieHeader(header) {
  if (!header) return null;
  for (const part of String(header).split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === SESSION_COOKIE) return v.join('=') || null;
  }
  return null;
}
async function userFromToken(db, token) {
  if (!token) return null;
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const row = await db.prepare(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?`).get(tokenHash, now());
  if (!row || row.active===0) return null;
  return publicUser(db, row);
}
async function publicUser(db, row) {
  // Owner may switch the active restaurant (active_org_id); everyone else is
  // fixed to their own org. org_id is always the EFFECTIVE org so every
  // downstream query stays isolated; home_org_id remembers the owner's base.
  const effectiveOrgId = row.role==='owner' && row.active_org_id ? Number(row.active_org_id) : row.org_id;
  const branches = row.role==='owner'
    ? await db.prepare('SELECT b.* FROM branches b WHERE b.org_id=? ORDER BY b.id').all(effectiveOrgId)
    : await db.prepare('SELECT b.* FROM branches b JOIN user_branches ub ON ub.branch_id=b.id WHERE ub.user_id=? ORDER BY b.id').all(row.id);
  const org = await db.prepare('SELECT id,name,slug FROM organizations WHERE id=?').get(effectiveOrgId).catch(()=>null);
  const labs = await db.prepare('SELECT lab_key FROM user_labs WHERE user_id=? ORDER BY lab_key').all(row.id).catch(()=>[]);
  return { id: row.id, org_id: effectiveOrgId, home_org_id: row.org_id, org_name: org?.name||null, org_slug: org?.slug||null, email: row.email, name: row.name, role: row.role, phone:row.phone||null, active:row.active!==0, courier_status:row.courier_status||'available', courier_max_active:row.courier_max_active??3, courier_zone:row.courier_zone||null, lab_keys:labs.map(x=>x.lab_key), must_change_password:row.must_change_password===1||row.must_change_password===true, branches };
}
async function login(db, email, password) {
  // Branch usernames: admin.<branch> maps to admin.<branch>@durat.local
  // accounts the owner creates with passwords he chooses. No default
  // admin/admin account exists in production.
  let identifier = String(email || '').trim().toLowerCase();
  if (/^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/.test(identifier)) identifier += '@durat.local';
  const row = await db.prepare('SELECT * FROM users WHERE email=?').get(identifier);
  if (!row || row.active===0 || !verifyPassword(String(password || ''), row.password_hash)) return null;
  return { token: await createSession(db, row.id), user: await publicUser(db, row) };
}
const ROLES = { owner:'إدارة عليا', branch_manager:'مدير فرع', branch_supervisor:'مشرف فرع',
  order_receiver:'مستلم طلبات', courier:'مندوب', accountant_readonly:'محاسب (قراءة فقط)',
  lab_manager:'مدير معمل', purchasing_manager:'مسؤول مشتريات' };
/** Permission matrix (fine-grained roles, 2026-12-19). Branch scope is separate:
 * every non-owner is limited to assigned branches (accountant with none = all, read-only). */
const PERMISSIONS = {
  owner: ['*'],
  branch_manager: ['day.read','day.write','day.approve','transfers','orders.read','orders.write','alerts','reports.read','export','feedback.read','stockout','couriers.read','smart.read','smart.write','pos.read','pos.write','warehouse.read','factory.read','factory.write','marketing.read','marketing.write','purchases.read','purchases.write','lab.read'],
  branch_supervisor: ['day.read','day.write','transfers','orders.read','orders.write','alerts','reports.read','export','feedback.read','stockout','couriers.read','smart.read','smart.write','pos.read','pos.write','warehouse.read','factory.read','factory.write','marketing.read','marketing.write','purchases.read','purchases.write','lab.read'],
  order_receiver: ['orders.read','orders.write','alerts.read','feedback.read','stockout','couriers.read','products.read','smart.read','pos.read','pos.write','warehouse.read','factory.read'],
  accountant_readonly: ['day.read','orders.read','reports.read','export','feedback.read','coupons.read','stockout','smart.read','pos.read','warehouse.read','factory.read','marketing.read','purchases.read','lab.read'],
  courier: ['orders.own','smart.route','notifications.read'],
  lab_manager: ['factory.read','factory.write','lab.read','lab.write','purchases.read','purchases.write','warehouse.read','products.read','notifications.read','alerts'],
  purchasing_manager: ['purchases.read','purchases.write','suppliers.read','suppliers.write','inventory.read','products.read','notifications.read','reports.read'],
};
const can = (user, perm) => { const list = PERMISSIONS[user?.role] || [];
  return list.includes('*') || list.includes(perm); };
function assertCan(user, perm) { if (!can(user, perm)) {
  const e = new Error(`لا صلاحية (${ROLES[user?.role]||user?.role}) لهذا الإجراء`); e.code='FORBIDDEN'; throw e; } }
/** Branch ids the user may access. Owner: all. Accountant w/o assignment: all (read-only). Others: assigned only. */
async function allowedBranchIds(db, user) {
  if (user.role === 'owner' || (user.role === 'accountant_readonly' && !user.branches.length))
    return (await db.prepare('SELECT id FROM branches WHERE org_id=?').all(user.org_id)).map(r => r.id);
  const ids = user.branches.map(b => b.id);
  // Never empty: callers interpolate IN (...) which Postgres rejects as
  // IN (); -1 matches no branch, so a branchless user sees nothing.
  return ids.length ? ids : [-1];
}
async function assertBranchAccess(db, user, branchId) {
  if (!(await allowedBranchIds(db, user)).includes(Number(branchId))) {
    const e = new Error('لا صلاحية للوصول إلى هذا الفرع'); e.code = 'FORBIDDEN'; throw e;
  }
}
async function changePassword(db, user, currentPassword, newPassword, currentToken=null) {
  const row = await db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
  if (!row || !verifyPassword(String(currentPassword||''), row.password_hash)) {
    const e=new Error('كلمة المرور الحالية غير صحيحة'); e.code='VALIDATION'; throw e; }
  if (String(newPassword||'').length < 12) {
    const e=new Error('كلمة المرور الجديدة 12 حرفاً فأكثر'); e.code='VALIDATION'; throw e; }
  if (String(newPassword)===String(currentPassword)) {
    const e=new Error('اختر كلمة مرور جديدة مختلفة عن المؤقتة'); e.code='VALIDATION'; throw e; }
  await db.prepare('UPDATE users SET password_hash=?, must_change_password=0 WHERE id=?')
    .run(hashPassword(String(newPassword)), user.id);
  if (currentToken) {
    const keep = crypto.createHash('sha256').update(currentToken).digest('hex');
    await db.prepare('DELETE FROM sessions WHERE user_id=? AND token_hash<>?').run(user.id, keep);
  } else await db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
  return { ok:true, must_change_password:false };
}
module.exports = { hashPassword, verifyPassword, login, changePassword, userFromToken, publicUser,
  allowedBranchIds, assertBranchAccess, ROLES, PERMISSIONS, can, assertCan, sessionCookie, tokenFromCookieHeader, SESSION_COOKIE };
