'use strict';
const { now } = require('./db');
async function audit(db, { orgId = null, userId = null, action, entity = null, details = null }) {
  await db.prepare('INSERT INTO audit_log(org_id,user_id,action,entity,details,created_at) VALUES(?,?,?,?,?,?)')
    .run(orgId, userId, action, entity, details ? JSON.stringify(details) : null, now());
}
async function recordCost(db, { orgId, branchId = null, agent = null, taskId = null, kind, quantity = 0, costSar = 0, provider = 'local' }) {
  await db.prepare('INSERT INTO cost_events(org_id,branch_id,agent,task_id,kind,quantity,cost_sar,provider,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(orgId, branchId, agent, taskId, kind, quantity, costSar, provider, now());
}
async function costSummary(db, orgId) {
  const byKind = await db.prepare('SELECT kind, SUM(quantity) q, SUM(cost_sar) c FROM cost_events WHERE org_id=? GROUP BY kind').all(orgId);
  const byAgent = await db.prepare('SELECT agent, SUM(cost_sar) c, COUNT(*) n FROM cost_events WHERE org_id=? GROUP BY agent').all(orgId);
  const byBranch = await db.prepare('SELECT branch_id, SUM(cost_sar) c FROM cost_events WHERE org_id=? GROUP BY branch_id').all(orgId);
  const total = (await db.prepare('SELECT COALESCE(SUM(cost_sar),0) c FROM cost_events WHERE org_id=?').get(orgId)).c;
  return { total_sar: total, by_kind: byKind, by_agent: byAgent, by_branch: byBranch, note: 'التشغيل المحلي الحالي بلا مزود مدفوع، فالتكلفة صفرية حتى ربط مزود صوت/نموذج.' };
}
module.exports = { audit, recordCost, costSummary };
