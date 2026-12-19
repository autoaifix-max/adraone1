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
  if (!row) return null;
  return publicUser(db, row);
}
async function publicUser(db, row) {
  const branches = await db.prepare('SELECT b.* FROM branches b JOIN user_branches ub ON ub.branch_id=b.id WHERE ub.user_id=? ORDER BY b.id').all(row.id);
  return { id: row.id, org_id: row.org_id, email: row.email, name: row.name, role: row.role, branches };
}
async function login(db, email, password) {
  const row = await db.prepare('SELECT * FROM users WHERE email=?').get(String(email || '').trim().toLowerCase());
  if (!row || !verifyPassword(String(password || ''), row.password_hash)) return null;
  return { token: await createSession(db, row.id), user: await publicUser(db, row) };
}
/** Branch ids the user may access. Owner: all org branches. Manager: assigned only. */
async function allowedBranchIds(db, user) {
  if (user.role === 'owner') return (await db.prepare('SELECT id FROM branches WHERE org_id=?').all(user.org_id)).map(r => r.id);
  return user.branches.map(b => b.id);
}
async function assertBranchAccess(db, user, branchId) {
  if (!(await allowedBranchIds(db, user)).includes(Number(branchId))) {
    const e = new Error('لا صلاحية للوصول إلى هذا الفرع'); e.code = 'FORBIDDEN'; throw e;
  }
}
module.exports = { hashPassword, verifyPassword, login, userFromToken, publicUser,
  allowedBranchIds, assertBranchAccess, sessionCookie, tokenFromCookieHeader, SESSION_COOKIE };
