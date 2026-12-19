'use strict';
const { now } = require('./db');
const { audit } = require('./audit');
const { assertBranchAccess } = require('./auth');

function parseCsv(text) {
  const rows = []; let row = [], cur = '', inQ = false;
  const s = String(text).replace(/\r\n/g, '\n');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inQ) { if (c === '"') { if (s[i + 1] === '"') { cur += '"'; i++; } else inQ = false; } else cur += c; }
    else if (c === '"') inQ = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; }
    else cur += c;
  }
  if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim() !== ''));
}

/** Expected header: external_id,branch_slug,order_at,total_sar,items,status,ready_at,courier_assigned_at
 * items: "ورق عنب:2;كبة:1" (name:qty pairs separated by ;) */
async function importSalesCsv(db, user, csvText, { source = 'csv', filename = null } = {}) {
  const rows = parseCsv(csvText);
  if (rows.length < 2) throw new Error('ملف CSV فارغ أو بلا صفوف بيانات');
  const header = rows[0].map(h => h.trim().toLowerCase());
  const need = ['external_id', 'branch_slug', 'order_at', 'total_sar'];
  for (const n of need) if (!header.includes(n)) throw new Error(`عمود مفقود في CSV: ${n}`);
  const idx = Object.fromEntries(header.map((h, i) => [h, i]));
  const branches = Object.fromEntries((await db.prepare('SELECT * FROM branches WHERE org_id=?').all(user.org_id)).map(b => [b.slug, b]));
  let inserted = 0, duplicate = 0, rejected = 0; const errors = [];
  const importId = Number((await db.prepare('INSERT INTO imports(org_id,source,filename,rows_total,rows_inserted,rows_duplicate,rows_rejected,imported_by,imported_at) VALUES(?,?,?,?,0,0,0,?,?)')
    .run(user.org_id, source, filename, rows.length - 1, user.id, now())).lastInsertRowid);
  const ins = db.prepare(`INSERT INTO sales_orders(org_id,branch_id,external_id,order_at,total_sar,items_json,status,ready_at,courier_assigned_at,source,import_id) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`);
  for (let r = 1; r < rows.length; r++) {
    const get = k => (rows[r][idx[k]] || '').trim();
    try {
      const branch = branches[get('branch_slug')];
      if (!branch) throw new Error(`فرع غير معروف: ${get('branch_slug')}`);
      await assertBranchAccess(db, user, branch.id);
      const total = Number(get('total_sar'));
      if (!get('external_id') || !get('order_at') || Number.isNaN(Date.parse(get('order_at'))) || !(total >= 0)) throw new Error('بيانات طلب غير صالحة');
      const items = get('items') ? get('items').split(';').filter(Boolean).map(p => {
        const [name, qty] = p.split(':'); return { name: (name || '').trim(), qty: Number(qty) || 1 };
      }) : [];
      const res = await ins.run(user.org_id, branch.id, get('external_id'), new Date(get('order_at')).toISOString(), total,
        JSON.stringify(items), get('status') || 'completed', get('ready_at') || null, get('courier_assigned_at') || null, source, importId);
      if (Number(res.changes) === 1) inserted++; else duplicate++;
    } catch (e) { rejected++; if (errors.length < 10) errors.push(`صف ${r + 1}: ${e.message}`); }
  }
  await db.prepare('UPDATE imports SET rows_inserted=?,rows_duplicate=?,rows_rejected=? WHERE id=?').run(inserted, duplicate, rejected, importId);
  await audit(db, { orgId: user.org_id, userId: user.id, action: 'import.sales', entity: `import:${importId}`, details: { source, inserted, duplicate, rejected } });
  return { import_id: importId, source, rows_total: rows.length - 1, inserted, duplicate, rejected, errors, imported_at: now() };
}
module.exports = { parseCsv, importSalesCsv };
