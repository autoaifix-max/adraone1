'use strict';
/** Monitored read-only tools. Agents never get open DB access; every tool is branch-scoped. */
const { allowedBranchIds, assertBranchAccess } = require('./auth');
const { today, riyadhDate } = require('./movement');

async function branchBySlugOrName(db, user, text) {
  const branches = await db.prepare('SELECT * FROM branches WHERE org_id=?').all(user.org_id);
  return branches.find(b => text.includes(b.name_ar) || text.toLowerCase().includes(b.slug) || text.toLowerCase().includes(b.name_en.toLowerCase())) || null;
}
async function meta(db, orgId) {
  const last = await db.prepare('SELECT source, imported_at FROM imports WHERE org_id=? ORDER BY id DESC LIMIT 1').get(orgId);
  return last ? { source: last.source, updated_at: last.imported_at } : { source: 'لا بيانات مستوردة بعد', updated_at: null };
}
async function scopedIds(db, user, branchId) {
  if (!branchId) return allowedBranchIds(db, user);
  await assertBranchAccess(db, user, branchId);
  return [Number(branchId)];
}
async function salesSummary(db, user, { branchId = null, date = null } = {}) {
  const ids = await scopedIds(db, user, branchId);
  const day = date || today();
  const rows = [];
  for (const id of ids) {
    const b = await db.prepare('SELECT * FROM branches WHERE id=?').get(id);
    const dayRows = (await db.prepare(`SELECT total_sar,order_at FROM sales_orders
      WHERE branch_id=? AND status!='cancelled'`).all(id)).filter(r=>riyadhDate(r.order_at)===day);
    const agg = { orders: dayRows.length, revenue: dayRows.reduce((s,r)=>s+r.total_sar,0) };
    rows.push({ branch_id: id, branch: b.name_ar, date: day, orders: Number(agg.orders), revenue_sar: +Number(agg.revenue).toFixed(2),
      avg_ticket_sar: agg.orders ? +(agg.revenue / agg.orders).toFixed(2) : 0 });
  }
  return { rows, ...(await meta(db, user.org_id)) };
}
async function topProducts(db, user, { branchId = null, limit = 5 } = {}) {
  const ids = await scopedIds(db, user, branchId);
  const counts = {};
  for (const id of ids) for (const r of await db.prepare('SELECT items_json FROM sales_orders WHERE branch_id=?').all(id))
    for (const it of JSON.parse(r.items_json)) counts[it.name] = (counts[it.name] || 0) + (it.qty || 1);
  const rows = Object.entries(counts).map(([name, qty]) => ({ name, qty })).sort((a, b) => b.qty - a.qty).slice(0, limit);
  return { rows, ...(await meta(db, user.org_id)) };
}
async function lateOrders(db, user, { branchId = null, thresholdMinutes = 45 } = {}) {
  const ids = await scopedIds(db, user, branchId);
  const rows = [];
  for (const id of ids) {
    const b = await db.prepare('SELECT * FROM branches WHERE id=?').get(id);
    for (const r of await db.prepare(`SELECT * FROM sales_orders WHERE branch_id=? AND status IN ('preparing','ready','delivering')`).all(id)) {
      const mins = (Date.now() - Date.parse(r.order_at)) / 60000;
      if (mins > thresholdMinutes) rows.push({ branch: b.name_ar, external_id: r.external_id, status: r.status, age_minutes: Math.round(mins), total_sar: r.total_sar });
    }
  }
  return { rows, threshold_minutes: thresholdMinutes, ...(await meta(db, user.org_id)) };
}
async function courierAssignAvg(db, user) {
  const ids = await allowedBranchIds(db, user); const rows = [];
  for (const id of ids) {
    const b = await db.prepare('SELECT * FROM branches WHERE id=?').get(id);
    const rs = await db.prepare('SELECT ready_at,courier_assigned_at FROM sales_orders WHERE branch_id=? AND ready_at IS NOT NULL AND courier_assigned_at IS NOT NULL').all(id);
    const avg = rs.length ? rs.reduce((s, r) => s + (Date.parse(r.courier_assigned_at) - Date.parse(r.ready_at)) / 60000, 0) / rs.length : null;
    rows.push({ branch: b.name_ar, samples: rs.length, avg_assign_minutes: avg === null ? null : +avg.toFixed(1) });
  }
  return { rows, ...(await meta(db, user.org_id)) };
}
module.exports = { branchBySlugOrName, salesSummary, topProducts, lateOrders, courierAssignAvg };
