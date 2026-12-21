'use strict';
/** Store conversion funnel + owner-approved first-order coupon (2026-12-21).
 * Privacy: funnel rows carry only a SHA-256 hash of a random browser
 * session key, branch, cart value/items and an optional abandon reason.
 * No name, phone, IP, user-agent or precise location is stored.
 * The first-order coupon never exists/works until the OWNER approves it
 * here with explicit discount cap, duration and use limit. */
const crypto = require('node:crypto');
const { now } = require('./db');
const { audit } = require('./audit');

const err = (m, code = 'VALIDATION') => { const e = new Error(m); e.code = code; return e; };
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const FUNNEL_EVENTS = ['visit', 'cart', 'checkout_start', 'order', 'cancelled', 'cart_abandoned'];
const ABANDON_REASONS = {
  price: 'السعر', delivery_fee: 'رسوم التوصيل', time: 'الوقت/الموعد',
  changed_mind: 'غيّرت رأيي', other: 'سبب آخر', unknown: 'غير مذكور',
};
const sessionHash = key => crypto.createHash('sha256')
  .update(String(key || '')).digest('hex').slice(0, 32);

async function recordFunnelEvent(db, orgId, p = {}) {
  const event = String(p.event || '').trim();
  if (!FUNNEL_EVENTS.includes(event)) throw err('حدث قياس متجر غير معروف');
  // Client may only report pre-order events; order/cancelled are written
  // server-side from real orders so the funnel cannot be inflated.
  if (p.from_client && ['order', 'cancelled'].includes(event))
    throw err('حدث الطلب/الإلغاء يُسجل من النظام فقط');
  const reason = p.reason && ABANDON_REASONS[p.reason] ? p.reason : null;
  let branchId = p.branch_id ? Number(p.branch_id) : null;
  if (branchId) {
    const b = await db.prepare('SELECT id FROM branches WHERE id=? AND org_id=?')
      .get(branchId, orgId);
    if (!b) branchId = null;
  }
  const cartValue = Number(p.cart_value);
  const items = Number(p.items_count);
  await db.prepare(`INSERT INTO store_funnel_events
    (org_id,event,session_hash,branch_id,reason,cart_value,items_count,order_code,created_at)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(orgId, event,
    p.session_key ? sessionHash(p.session_key) : null, branchId, reason,
    Number.isFinite(cartValue) && cartValue >= 0 ? r2(cartValue) : null,
    Number.isInteger(items) && items >= 0 ? items : null,
    p.order_code ? String(p.order_code).slice(0, 40) : null, now());
  return { ok: true };
}

/** Owner funnel panel: counts, stage rates, abandon reasons and ONE
 * numbered improvement suggestion from the biggest measured drop. */
async function funnelReport(db, user, days = 7) {
  if (user.role !== 'owner') throw err('قياس تحويل المتجر للمالك فقط', 'FORBIDDEN');
  const span = [1, 7, 14, 28, 30].includes(Number(days)) ? Number(days) : 7;
  const since = new Date(Date.now() - span * 864e5).toISOString();
  const rows = await db.prepare(`SELECT event,COUNT(*) n,
      COUNT(DISTINCT session_hash) sessions
    FROM store_funnel_events WHERE org_id=? AND created_at>=?
    GROUP BY event`).all(user.org_id, since);
  const counts = Object.fromEntries(FUNNEL_EVENTS.map(e => [e, 0]));
  const sessions = {};
  for (const r of rows) { counts[r.event] = Number(r.n); sessions[r.event] = Number(r.sessions); }
  // Real orders/cancellations also counted from orders table so the panel
  // is truthful even before client funnel events accumulate.
  const ord = await db.prepare(`SELECT COUNT(*) n,
      SUM(CASE WHEN status='cancelled' THEN 1 ELSE 0 END) cancelled
    FROM orders WHERE org_id=? AND channel='store' AND created_at>=?`)
    .get(user.org_id, since);
  const realOrders = Number(ord?.n || 0);
  const realCancelled = Number(ord?.cancelled || 0);
  if (realOrders > counts.order) counts.order = realOrders;
  if (realCancelled > counts.cancelled) counts.cancelled = realCancelled;
  const pct = (a, b) => b > 0 ? Math.round(a / b * 1000) / 10 : null;
  const rates = {
    visit_to_cart_pct: pct(counts.cart, counts.visit),
    cart_to_checkout_pct: pct(counts.checkout_start, counts.cart),
    checkout_to_order_pct: pct(counts.order, counts.checkout_start),
    visit_to_order_pct: pct(counts.order, counts.visit),
    abandon_pct_of_carts: pct(counts.cart_abandoned, counts.cart),
    cancel_pct_of_orders: pct(counts.cancelled, counts.order),
  };
  const reasonRows = await db.prepare(`SELECT reason,COUNT(*) n
    FROM store_funnel_events WHERE org_id=? AND event='cart_abandoned'
      AND created_at>=? GROUP BY reason ORDER BY n DESC`).all(user.org_id, since);
  const reasons = reasonRows.map(r => ({
    reason: r.reason || 'unknown', label: ABANDON_REASONS[r.reason] || ABANDON_REASONS.unknown,
    count: Number(r.n),
    pct: pct(Number(r.n), counts.cart_abandoned),
  }));
  const avgCart = await db.prepare(`SELECT AVG(cart_value) v FROM store_funnel_events
    WHERE org_id=? AND event IN ('cart','checkout_start','cart_abandoned')
      AND cart_value IS NOT NULL AND created_at>=?`).get(user.org_id, since);
  // Biggest drop among measured stages -> one numbered suggestion.
  const stages = [
    { key: 'visit_cart', from: counts.visit, to: counts.cart, rate: rates.visit_to_cart_pct,
      action: 'أبرز البوكسات والأكثر مبيعاً أعلى المتجر وصوراً حقيقية، وقلّل ما قبل المنتجات' },
    { key: 'cart_checkout', from: counts.cart, to: counts.checkout_start, rate: rates.cart_to_checkout_pct,
      action: 'وضّح رسوم التوصيل والمجاني فوق 50 داخل السلة وزر إتمام ثابت' },
    { key: 'checkout_order', from: counts.checkout_start, to: counts.order, rate: rates.checkout_to_order_pct,
      action: 'قلّل حقول إتمام الطلب واجعل الاختياري مطوياً ورسائل الخطأ داخل الحقل' },
  ].filter(s => s.from >= 5 && s.rate !== null)
    .sort((a, b) => a.rate - b.rate);
  const topReason = reasons.find(r => r.reason !== 'unknown');
  let suggestion = null;
  if (stages.length) {
    const s = stages[0];
    suggestion = { stage: s.key, from: s.from, to: s.to, conversion_pct: s.rate,
      drop_pct: Math.round((100 - s.rate) * 10) / 10,
      period_days: span, action: s.action,
      text: `أكبر تسرب مقاس: ${s.from} → ${s.to} (تحويل ${s.rate}%، فقد ${Math.round((100 - s.rate) * 10) / 10}%) خلال ${span} أيام — ${s.action}` };
  } else if (topReason) {
    suggestion = { stage: 'abandon_reason', reason: topReason.reason,
      count: topReason.count, period_days: span,
      text: `أكثر سبب ترك سلة مذكور: ${topReason.label} (${topReason.count} مرة) خلال ${span} أيام — عالجه أولاً في السلة قبل أي خصم` };
  }
  return { period_days: span, since, counts, sessions, rates, reasons,
    avg_cart_value_sar: avgCart?.v == null ? null : r2(Number(avgCart.v)),
    suggestion,
    note: counts.visit < 5
      ? 'بيانات زيارة غير كافية بعد لاقتراح برقم — القياس يعمل من الآن بلا تتبع شخصي'
      : 'قياس بلا اسم أو جوال أو IP: جلسة متصفح مجهولة مجزأة فقط، والطلب/الإلغاء من سجلات الطلبات الفعلية' };
}

/** Best sellers from real order items (28d), qty per product. */
async function bestSellers(db, orgId, days = 28) {
  const since = new Date(Date.now() - days * 864e5).toISOString();
  const rows = await db.prepare(`SELECT oi.product_id,SUM(oi.qty) qty,COUNT(DISTINCT o.id) orders
    FROM order_items oi JOIN orders o ON o.id=oi.order_id
    WHERE o.org_id=? AND o.status!='cancelled' AND o.created_at>=?
    GROUP BY oi.product_id ORDER BY qty DESC`).all(orgId, since).catch(() => []);
  return Object.fromEntries(rows.map((r, i) => [r.product_id,
    { rank: i + 1, qty_28d: Number(r.qty), orders_28d: Number(r.orders) }]));
}

/** Owner approves/updates the first-order coupon with explicit limits.
 * Creates the real coupon + enables the incentive setting atomically-ish;
 * disabling keeps the coupon but hides/stops it via settings + active=0. */
async function approveFirstOrderCoupon(db, user, p = {}, settings = {}) {
  if (user.role !== 'owner') throw err('كوبون أول طلب باعتماد المالك فقط', 'FORBIDDEN');
  const code = String(p.code || '').trim().toUpperCase();
  if (!/^[A-Z0-9_-]{3,24}$/.test(code)) throw err('رمز الكوبون 3-24 حرفاً/رقماً لاتينياً');
  const kind = ['percent', 'fixed', 'free_delivery'].includes(p.kind) ? p.kind : 'percent';
  const cap = Number(settings.marketing_max_discount_pct || 20);
  const value = kind === 'free_delivery' ? 0 : Number(p.value);
  if (kind === 'percent' && (!Number.isFinite(value) || value <= 0 || value > cap))
    throw err(`نسبة خصم أول طلب بين 1 وحد التسويق ${cap}%`);
  if (kind === 'fixed' && (!Number.isFinite(value) || value <= 0))
    throw err('قيمة خصم أول طلب أكبر من صفر');
  const days = Number(p.days);
  if (!Number.isInteger(days) || days < 1 || days > 365) throw err('مدة الكوبون أيام 1-365');
  const maxUses = Number(p.max_uses);
  if (!Number.isInteger(maxUses) || maxUses < 1) throw err('حد استخدام الكوبون عدد صحيح موجب');
  const minSubtotal = Number(p.min_subtotal || 0);
  if (!Number.isFinite(minSubtotal) || minSubtotal < 0) throw err('حد طلب الكوبون غير صالح');
  const enabled = p.enabled !== false && p.enabled !== '0' && p.enabled !== 0;
  const expires = new Date(Date.now() + days * 864e5).toISOString();
  const existing = await db.prepare('SELECT * FROM coupons WHERE org_id=? AND code=?')
    .get(user.org_id, code);
  if (existing) {
    await db.prepare(`UPDATE coupons SET name=?,kind=?,value=?,min_subtotal=?,
      max_uses=?,per_phone_limit=1,expires_at=?,active=? WHERE id=?`)
      .run('كوبون أول طلب من المتجر', kind, value, minSubtotal, maxUses,
        expires, enabled ? 1 : 0, existing.id);
  } else {
    await db.prepare(`INSERT INTO coupons(org_id,code,name,kind,value,min_subtotal,
      max_uses,per_phone_limit,starts_at,expires_at,active,created_by,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(user.org_id, code, 'كوبون أول طلب من المتجر', kind, value, minSubtotal,
        maxUses, 1, now(), expires, enabled ? 1 : 0, user.id, now());
  }
  const set = async (k, v) => db.prepare(
    `INSERT INTO settings(org_id,key,value) VALUES(?,?,?)
     ON CONFLICT(org_id,key) DO UPDATE SET value=excluded.value`)
    .run(user.org_id, k, String(v)).catch(async () => {
      await db.prepare('UPDATE settings SET value=? WHERE org_id=? AND key=?')
        .run(String(v), user.org_id, k);
    });
  await set('incentive_first_order_enabled', enabled ? '1' : '0');
  await set('incentive_first_order_coupon_code', code);
  await set('incentive_first_order_kind', kind);
  await set('incentive_first_order_value', value);
  await set('incentive_first_order_days', days);
  await set('incentive_first_order_max_uses', maxUses);
  await set('incentive_first_order_min_subtotal', minSubtotal);
  await audit(db, { orgId: user.org_id, userId: user.id,
    action: 'store.first_order_coupon.approve', entity: `coupon:${code}`,
    details: { kind, value, days, max_uses: maxUses, min_subtotal: minSubtotal, enabled } });
  return { code, kind, value, min_subtotal: minSubtotal, max_uses: maxUses,
    per_phone_limit: 1, days, expires_at: expires, enabled,
    note: enabled
      ? 'اعتمد المالك كوبون أول طلب؛ يظهر في المتجر ويعمل مرة واحدة لكل جوال لم يطلب من قبل'
      : 'حُفظ الكوبون موقوفاً؛ لا يظهر في المتجر ولا يعمل حتى يعتمده المالك مفعّلاً' };
}

module.exports = { FUNNEL_EVENTS, ABANDON_REASONS, recordFunnelEvent,
  funnelReport, bestSellers, approveFirstOrderCoupon };
