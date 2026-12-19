'use strict';
async function publicUserSafe(db, email) {
  const row = await db.prepare('SELECT * FROM users WHERE email=?').get(email);
  if (!row) throw new Error(`مستخدم MCP غير موجود: ${email}`);
  const branches = await db.prepare('SELECT b.* FROM branches b JOIN user_branches ub ON ub.branch_id=b.id WHERE ub.user_id=?').all(row.id);
  return { id: row.id, org_id: row.org_id, email: row.email, name: row.name, role: row.role, branches };
}
module.exports = { publicUserSafe };
