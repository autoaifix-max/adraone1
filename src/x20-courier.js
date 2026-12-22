'use strict';
/** X20 courier track (2026-12-22): batching, cash settlement, ETA,
 * incentives, safety. Builds ON existing delivery.js (notify /
 * notifyBranchStaff / validLatLng / assignment / location consent) and
 * courier-app.js (shifts, emergency action) — does not duplicate them.
 *
 * Hard rules honoured here:
 *  - No paid traffic/maps API: distances are straight-line haversine and
 *    every ETA/speed/road factor is labelled an estimate. Without
 *    coordinates nothing claims a distance.
 *  - Courier location is used only with explicit consent during an open
 *    shift; outside a shift tracking is refused and the single-row
 *    safety state (last ping, overwritten — no location history) is
 *    cleared.
 *  - Incentive rules/values come from owner settings only. Absent or
 *    unapproved => "موقوفة باعتماد" with real metrics but no points
 *    value and no SAR promise.
 *  - Cash settlement is idempotent per org+courier+branch+shift/date
 *    and isolated per courier and branch. Preview writes nothing.
 */
const { now } = require('./db');
const { audit } = require('./audit');
const delivery = require('./delivery');
const mv = require('./movement');

const err = (m, code = 'VALIDATION') => { const e = new Error(m); e.code = code; return e; };
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const parseDate = v => { const d = v instanceof Date ? v : new Date(v); return Number.isNaN(d.getTime()) ? null : d; };

/* ---------------- tables (idempotent, SQLite + Postgres) ---------------- */
async function ensureX20CourierTables(db) {
  const id = db.engine === 'postgres' ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY';
  const num = db.engine === 'postgres' ? 'DOUBLE PRECISION' : 'REAL';
  await db.exec(`
    CREATE TABLE IF NOT EXISTS courier_cash_settlements(
      id ${id}, org_id BIGINT NOT NULL, courier_id BIGINT NOT NULL,
      branch_id BIGINT, shift_id BIGINT, settle_date TEXT,
      orders_count BIGINT NOT NULL DEFAULT 0,
      expected_sar ${num} NOT NULL DEFAULT 0, received_sar ${num},
      variance_sar ${num}, status TEXT NOT NULL DEFAULT 'recorded',
      orders_json TEXT NOT NULL DEFAULT '[]', recorded_by BIGINT,
      idempotency_key TEXT UNIQUE NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS courier_safety_events(
      id ${id}, org_id BIGINT NOT NULL, courier_id BIGINT NOT NULL,
      branch_id BIGINT, order_id BIGINT, kind TEXT NOT NULL,
      title TEXT NOT NULL, body TEXT,
      lat ${num}, lng ${num}, accuracy_m ${num},
      idempotency_key TEXT UNIQUE, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS courier_safety_state(
      org_id BIGINT NOT NULL, courier_id BIGINT NOT NULL,
      shift_id BIGINT, last_lat ${num}, last_lng ${num},
      stationary_since TEXT, updated_at TEXT NOT NULL,
      PRIMARY KEY(org_id, courier_id));`);
  return { ok: true, tables: ['courier_cash_settlements', 'courier_safety_events', 'courier_safety_state'] };
}

async function rawSettings(db, orgId) {
  const rows = await db.prepare('SELECT key,value FROM settings WHERE org_id=?').all(orgId).catch(() => []);
  return Object.fromEntries(rows.map(r => [r.key, r.value]));
}

/* ---------------- 11) batching nearby orders ---------------- */
function haversineKm(aLat, aLng, bLat, bLng) {
  const R = 6371, toRad = x => x * Math.PI / 180;
  const dLat = toRad(bLat - aLat), dLng = toRad(bLng - aLng);
  const h = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)) * 100) / 100;
}
const orderCoords = o => delivery.validLatLng(o.customer_lat, o.customer_lng)
  ? { lat: Number(o.customer_lat), lng: Number(o.customer_lng) }
  : (delivery.validLatLng(o.lat, o.lng) ? { lat: Number(o.lat), lng: Number(o.lng) } : null);
const expectedAt = o => o.expected_at || o.promised_at || o.scheduled_slot || null;
const zoneOf = o => {
  const z = String(o.customer_neighborhood || o.delivery_zone || '').trim();
  if (z) return z.replace(/^حي\s+/, '');
  const m = String(o.customer_address || '').match(/حي\s+([^\s،,]+)/);
  return m ? m[1] : null;
};
const addressTokens = o => new Set(String(o.customer_address || '')
  .replace(/[،,.-]/g, ' ').split(/\s+/).filter(w => w.length >= 3 && w !== 'حي'));

/** Are two orders close enough to batch, and on what basis?
 *  Coordinates => real straight-line distance. Otherwise neighbourhood /
 *  shared address tokens only — never a claimed distance. */
function proximity(a, b, maxDistanceKm) {
  const ca = orderCoords(a), cb = orderCoords(b);
  if (ca && cb) {
    const km = haversineKm(ca.lat, ca.lng, cb.lat, cb.lng);
    return km <= maxDistanceKm ? { close: true, basis: 'coordinates', distance_km: km } : { close: false, basis: 'coordinates', distance_km: km };
  }
  const za = zoneOf(a), zb = zoneOf(b);
  if (za && zb && za === zb) return { close: true, basis: 'neighborhood', distance_km: null };
  const ta = addressTokens(a), tb = addressTokens(b);
  const shared = [...ta].filter(w => tb.has(w));
  if (shared.length >= 2) return { close: true, basis: 'address', distance_km: null };
  return { close: false, basis: za || zb ? 'neighborhood' : 'address', distance_km: null };
}

const BASIS_AR = {
  coordinates: 'إحداثيات عميل (مسافة مستقيمة تقريبية)',
  neighborhood: 'نفس الحي — بلا مسافة مدعاة (لا إحداثيات)',
  address: 'تقارب عنوان مكتوب — بلا مسافة مدعاة (لا إحداثيات)',
  branch_time: 'نفس الفرع ونافذة زمنية فقط — لا قرب مؤكد',
};

/**
 * batchOrders(orders, opts) — group nearby same-branch orders inside a
 * time window. The earliest-expected order anchors each batch and is
 * always stop #1, so batching never delays the first order behind a
 * later one. Remaining stops: nearest-neighbour when coordinates exist,
 * otherwise same neighbourhood then earliest expected.
 * opts: {maxBatchSize=4, windowMinutes=45, maxDistanceKm=3,
 *        statuses=['ready','out_for_delivery','confirmed','preparing']}
 * Thresholds are temporary defaults (فرح) — coordinator/owner may pass
 * settings values; they are echoed in the result, not hidden.
 */
function batchOrders(orders, opts = {}) {
  const maxBatchSize = Math.max(1, Number(opts.maxBatchSize || opts.max_batch_size || 4));
  const windowMinutes = Math.max(0, Number(opts.windowMinutes ?? opts.window_minutes ?? 45));
  const maxDistanceKm = Math.max(0.1, Number(opts.maxDistanceKm ?? opts.max_distance_km ?? 3));
  const statuses = opts.statuses || ['ready', 'out_for_delivery', 'confirmed', 'preparing'];
  const all = Array.isArray(orders) ? orders : [];
  const eligible = all.filter(o => !o.status || statuses.includes(o.status));
  const excluded = all.length - eligible.length;
  const when = o => parseDate(expectedAt(o) || o.created_at)?.getTime() ?? Number.MAX_SAFE_INTEGER;
  const pool = [...eligible].sort((a, b) => when(a) - when(b) || Number(a.id) - Number(b.id));
  const batches = [];
  while (pool.length) {
    const anchor = pool.shift();
    const members = [anchor];
    const bases = new Set();
    for (let i = 0; i < pool.length && members.length < maxBatchSize;) {
      const cand = pool[i];
      const sameBranch = Number(cand.branch_id) === Number(anchor.branch_id);
      const inWindow = Math.abs(when(cand) - when(anchor)) <= windowMinutes * 60000;
      const prox = sameBranch && inWindow ? proximity(anchor, cand, maxDistanceKm) : { close: false };
      if (sameBranch && inWindow && prox.close) {
        members.push(cand); bases.add(prox.basis); pool.splice(i, 1);
      } else i++;
    }
    // Order stops: anchor first (never delayed), then nearest / zone / time.
    const rest = members.slice(1);
    const ordered = [anchor];
    let prev = anchor;
    while (rest.length) {
      rest.sort((a, b) => {
        const pa = proximity(prev, a, Infinity), pb = proximity(prev, b, Infinity);
        if (pa.distance_km !== null && pb.distance_km !== null && pa.distance_km !== pb.distance_km)
          return pa.distance_km - pb.distance_km;
        const za = zoneOf(a) && zoneOf(a) === zoneOf(prev) ? 0 : 1;
        const zb = zoneOf(b) && zoneOf(b) === zoneOf(prev) ? 0 : 1;
        return za - zb || when(a) - when(b) || Number(a.id) - Number(b.id);
      });
      prev = rest.shift(); ordered.push(prev);
    }
    const basis = members.length === 1 ? 'branch_time'
      : (bases.has('coordinates') && bases.size === 1 ? 'coordinates'
        : bases.has('neighborhood') ? 'neighborhood' : [...bases][0] || 'branch_time');
    let prevStop = null;
    const stops = ordered.map((o, i) => {
      const leg = prevStop ? proximity(prevStop, o, Infinity).distance_km : null;
      prevStop = o;
      return {
        sequence: i + 1, order_id: o.id, code: o.code || null, branch_id: o.branch_id,
        status: o.status || null, customer_name: o.customer_name || null,
        neighborhood: zoneOf(o), customer_address: o.customer_address || null,
        expected_at: expectedAt(o), created_at: o.created_at || null,
        leg_distance_km: leg,
        leg_basis: leg === null ? (i === 0 ? null : 'لا إحداثيات — المسافة غير محسوبة') : 'مسافة مستقيمة تقريبية',
      };
    });
    batches.push({
      branch_id: anchor.branch_id, size: members.length, basis, basis_ar: BASIS_AR[basis],
      first_order_id: anchor.id, first_expected_at: expectedAt(anchor),
      first_not_delayed: true, stops,
      note: members.length === 1
        ? 'طلب وحيد بلا رفيق قريب ضمن النافذة — يخرج وحده ولا ينتظر تجميعاً'
        : 'الأول (الأقرب موعداً) محطة أولى دائماً فلا يتأخر بسبب التجميع',
    });
  }
  return {
    batches, batches_count: batches.length, orders_count: eligible.length, excluded_count: excluded,
    thresholds: { max_batch_size: maxBatchSize, window_minutes: windowMinutes, max_distance_km: maxDistanceKm,
      note: 'حدود مؤقتة من فرح قابلة للضبط من الإعدادات عبر المنسق' },
    note: 'تجميع نفس الفرع + قرب (إحداثيات إن وجدت، وإلا حي/عنوان موسوم) + نافذة زمنية؛ بلا خرائط أو ازدحام حي',
  };
}

/* ---------------- 12) shift cash settlement ---------------- */
const CASH_METHODS = ['cash', 'cash_on_delivery', 'cod'];
const CARD_METHODS = ['card', 'mada', 'apple_pay', 'visa', 'mastercard', 'network'];
function isCashOrder(o) {
  const m = String(o.payment_method || '').toLowerCase();
  if (CASH_METHODS.includes(m)) return true;
  if (CARD_METHODS.includes(m)) return false;
  // No method recorded: cash-on-delivery expected unless already paid
  // electronically (payment_status='paid' with no cash method).
  return o.payment_status !== 'paid';
}

/**
 * cashSettlement(db, orgId, courierId, shiftIdOrDateOrOpts, maybeOpts)
 * 4th arg: shift id (number), 'YYYY-MM-DD' (Riyadh delivery date), or
 * opts {shiftId|shift_id, date, branchId|branch_id,
 *       receivedSar|received_sar|actual_received_sar, recordedBy}.
 * Without receivedSar => preview only, writes nothing.
 * With receivedSar => records one row per branch, idempotent on
 * org+courier+branch+shift/date; a repeat returns the stored row
 * (duplicate:true) and never double-counts. A different received amount
 * on repeat is flagged, not silently overwritten.
 */
async function cashSettlement(db, orgId, courierId, arg = {}, maybeOpts = {}) {
  await ensureX20CourierTables(db);
  const opts = (arg && typeof arg === 'object') ? { ...arg, ...maybeOpts } : { ...maybeOpts };
  if (typeof arg === 'number' || /^\d+$/.test(String(arg))) opts.shiftId = Number(arg);
  else if (typeof arg === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(arg)) opts.date = arg;
  const shiftId = opts.shiftId ?? opts.shift_id ?? null;
  const branchId = opts.branchId ?? opts.branch_id ?? null;
  const receivedRaw = opts.receivedSar ?? opts.received_sar ?? opts.actual_received_sar ?? null;
  const received = receivedRaw === null || receivedRaw === '' ? null : Number(receivedRaw);
  if (received !== null && (!Number.isFinite(received) || received < 0))
    throw err('المبلغ المستلم فعلياً رقم غير سالب');
  const courier = await db.prepare(
    "SELECT id,name FROM users WHERE id=? AND org_id=? AND role='courier'").get(courierId, orgId);
  if (!courier) throw err('مندوب غير موجود في هذه المنظمة', 'NOT_FOUND');

  let shift = null, date = opts.date || null;
  if (shiftId) {
    shift = await db.prepare('SELECT * FROM courier_shifts WHERE id=? AND org_id=? AND courier_id=?')
      .get(shiftId, orgId, courierId);
    if (!shift) throw err('وردية غير موجودة لهذا المندوب', 'NOT_FOUND');
    date = date || mv.riyadhDate(shift.started_at);
  }
  if (!shift && !date) date = mv.today();

  const rows = await db.prepare(`SELECT id,code,branch_id,status,total_sar,payment_method,
      payment_status,delivered_at FROM orders
    WHERE org_id=? AND courier_id=? AND status='delivered' ORDER BY delivered_at,id`)
    .all(orgId, courierId);
  const inScope = rows.filter(o => {
    if (branchId && Number(o.branch_id) !== Number(branchId)) return false;
    if (shift) {
      const t = parseDate(o.delivered_at)?.getTime();
      if (t === undefined || t === null) return false;
      if (t < parseDate(shift.started_at).getTime()) return false;
      if (shift.ended_at && t > parseDate(shift.ended_at).getTime()) return false;
      return true;
    }
    return mv.riyadhDate(o.delivered_at) === date;
  });
  const cash = inScope.filter(isCashOrder);
  const nonCash = inScope.filter(o => !isCashOrder(o));
  const byBranch = new Map();
  for (const o of cash) {
    const g = byBranch.get(Number(o.branch_id)) || { branch_id: Number(o.branch_id), orders: [] };
    g.orders.push(o); byBranch.set(Number(o.branch_id), g);
  }
  if (!byBranch.size) byBranch.set(branchId ? Number(branchId) : null,
    { branch_id: branchId ? Number(branchId) : null, orders: [] });

  const scopeKey = shift ? `shift:${shift.id}` : `date:${date}`;
  const settlements = [];
  for (const g of byBranch.values()) {
    const expected = r2(g.orders.reduce((s, o) => s + (Number(o.total_sar) || 0), 0));
    const base = {
      org_id: Number(orgId), courier_id: Number(courierId), courier_name: courier.name,
      branch_id: g.branch_id, shift_id: shift ? shift.id : null, settle_date: date,
      orders_count: g.orders.length,
      orders: g.orders.map(o => ({ order_id: o.id, code: o.code, total_sar: r2(o.total_sar),
        payment_method: o.payment_method || null, delivered_at: o.delivered_at })),
      expected_sar: expected,
    };
    if (received === null) {
      settlements.push({ ...base, received_sar: null, variance_sar: null, status: 'preview', recorded: false });
      continue;
    }
    // Received amount applies to the whole settlement; with several
    // branches it must be entered per branch to stay isolated.
    if (byBranch.size > 1)
      throw err('طلبات نقدية من أكثر من فرع: أدخل المستلم لكل فرع على حدة (branch_id) حتى تبقى التسوية معزولة بالفرع');
    const key = `x20cash:${orgId}:${courierId}:${g.branch_id ?? 'none'}:${scopeKey}`;
    const variance = r2(received - expected);
    const ins = await db.prepare(`INSERT INTO courier_cash_settlements
      (org_id,courier_id,branch_id,shift_id,settle_date,orders_count,expected_sar,
       received_sar,variance_sar,status,orders_json,recorded_by,idempotency_key,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(idempotency_key) DO NOTHING`)
      .run(orgId, courierId, g.branch_id, shift ? shift.id : null, date, g.orders.length,
        expected, r2(received), variance, variance === 0 ? 'balanced' : 'variance',
        JSON.stringify(base.orders), opts.recordedBy ?? opts.recorded_by ?? null, key, now(), now());
    const stored = await db.prepare(
      'SELECT * FROM courier_cash_settlements WHERE idempotency_key=?').get(key);
    const duplicate = Number(ins.changes) === 0;
    if (!duplicate)
      await audit(db, { orgId, userId: opts.recordedBy ?? opts.recorded_by ?? null,
        action: 'courier.cash_settlement', entity: `courier:${courierId}`,
        details: { branch_id: g.branch_id, shift_id: shift?.id || null, date, expected, received: r2(received), variance } })
        .catch(() => {});
    settlements.push({ ...base, id: stored.id, expected_sar: r2(stored.expected_sar),
      received_sar: r2(stored.received_sar), variance_sar: r2(stored.variance_sar),
      status: stored.status, recorded: true, duplicate,
      received_mismatch: duplicate && r2(stored.received_sar) !== r2(received),
      created_at: stored.created_at });
  }
  const totals = {
    delivered_in_scope: inScope.length, cash_orders: cash.length, non_cash_orders: nonCash.length,
    expected_sar: r2(settlements.reduce((s, x) => s + x.expected_sar, 0)),
    received_sar: received === null ? null : r2(settlements.reduce((s, x) => s + (x.received_sar || 0), 0)),
  };
  totals.variance_sar = totals.received_sar === null ? null : r2(totals.received_sar - totals.expected_sar);
  return {
    ok: true, courier_id: Number(courierId), courier_name: courier.name,
    shift_id: shift ? shift.id : null, date, settlements, totals,
    variance_ar: totals.variance_sar === null ? 'بانتظار إدخال المستلم فعلياً'
      : totals.variance_sar === 0 ? 'مطابق — لا فرق'
      : totals.variance_sar < 0 ? `نقص ${Math.abs(totals.variance_sar)} ر.س عن المتوقع`
      : `زيادة ${totals.variance_sar} ر.س عن المتوقع`,
    note: 'المتوقع من طلبات نقدية مسلّمة فعلية لهذا المندوب فقط (كاش/عند الاستلام، أو بلا وسيلة ولم تُدفع إلكترونياً)؛ المدفوعة شبكة/إلكترونياً مستبعدة. التكرار لا يضاعف التسوية.',
  };
}

/* ---------------- 13) ETA + delay notice ---------------- */
/**
 * etaForOrder(order, courierLocation, nowArg, opts)
 * courierLocation: {lat,lng,sharing:true,updated_at} — consent flag is
 * required; the coordinator passes it only during an open shift.
 * opts: {speedKmh=30, roadFactor=1.3, handoverMinutes=3, staleMinutes=5}
 * All three are labelled estimates (no traffic API). Missing/stale
 * location or missing customer coordinates => eta null, never invented.
 */
function etaForOrder(order, courierLocation, nowArg = new Date(), opts = {}) {
  const at = parseDate(nowArg) || new Date();
  const speedKmh = Math.max(5, Number(opts.speedKmh ?? opts.speed_kmh ?? 30));
  const roadFactor = Math.max(1, Number(opts.roadFactor ?? opts.road_factor ?? 1.3));
  const handover = Math.max(0, Number(opts.handoverMinutes ?? opts.handover_minutes ?? 3));
  const staleMinutes = Math.max(1, Number(opts.staleMinutes ?? opts.stale_minutes ?? 5));
  const expected = expectedAt(order || {});
  const base = { order_id: order?.id ?? null, code: order?.code || null, expected_at: expected,
    basis: 'unavailable', eta_minutes: null, eta_at: null, distance_km: null,
    estimate: true, traffic: 'لا بيانات ازدحام — لا API مرور مدفوع' };
  const finish = out => ({ ...out, delay_notice: delayNotice(order, out, at) });
  const loc = courierLocation || null;
  const consented = loc && (loc.sharing === true || loc.sharing === 1 || loc.sharing === '1' ||
    loc.consent === true);
  if (!loc || !delivery.validLatLng(loc.lat, loc.lng))
    return finish({ ...base, reason_ar: 'موقع المندوب غير متوفر — لا وقت وصول مدعّى' });
  if (!consented)
    return finish({ ...base, reason_ar: 'موقع المندوب بلا إذن مشاركة أثناء الوردية — لا يُستخدم' });
  if (loc.updated_at) {
    const ageMin = (at - parseDate(loc.updated_at)) / 60000;
    if (ageMin > staleMinutes)
      return finish({ ...base, reason_ar: `آخر موقع للمندوب قبل ${Math.round(ageMin)} دقيقة (قديم) — لا وقت وصول مدعّى`,
        location_age_minutes: Math.round(ageMin * 10) / 10 });
  }
  const dest = orderCoords(order || {});
  if (!dest)
    return finish({ ...base, basis: 'address_only',
      reason_ar: 'لا إحداثيات للعميل — العنوان/الحي فقط، والمسافة ووقت الوصول غير محسوبين' });
  const straightKm = haversineKm(Number(loc.lat), Number(loc.lng), dest.lat, dest.lng);
  const roadKm = Math.round(straightKm * roadFactor * 100) / 100;
  const minutes = Math.max(1, Math.round(roadKm / speedKmh * 60 + handover));
  return finish({
    ...base, basis: 'courier_location_estimate', distance_km: roadKm,
    straight_line_km: straightKm, eta_minutes: minutes,
    eta_at: new Date(at.getTime() + minutes * 60000).toISOString(),
    assumptions: { speed_kmh: speedKmh, road_factor: roadFactor, handover_minutes: handover,
      note: 'تقدير: مسافة مستقيمة × معامل طريق افتراضي ÷ سرعة افتراضية + تسليم؛ بلا ازدحام حي' },
    reason_ar: null,
  });
}

/** Delay update when expected time is (or will be) exceeded. */
function delayNotice(order, eta, nowArg = new Date()) {
  const at = parseDate(nowArg) || new Date();
  const expected = parseDate(expectedAt(order || {}));
  if (!expected) return { delayed: false, basis: 'no_expected_time',
    message_ar: 'لا موعد متوقع مسجل للطلب — التأخير غير قابل للحكم' };
  const etaAt = eta?.eta_at ? parseDate(eta.eta_at) : null;
  const reference = etaAt && etaAt > at ? etaAt : at;
  const lateMin = Math.round((reference - expected) / 60000);
  if (lateMin <= 0) return { delayed: false, expected_at: expected.toISOString(),
    minutes_margin: Math.abs(lateMin), message_ar: 'ضمن الموعد المتوقع حسب التقدير الحالي' };
  return {
    delayed: true, expected_at: expected.toISOString(), minutes_late: lateMin,
    basis: etaAt && etaAt > at ? 'eta_estimate' : 'already_past_expected',
    message_ar: `تأخير متوقع نحو ${lateMin} دقيقة عن الموعد (${expected.toISOString()}) — تقدير بلا ازدحام حي`,
    customer_message_ar: `نعتذر، طلبك ${order?.code || ''} قد يتأخر نحو ${lateMin} دقيقة عن الموعد المتوقع، والمندوب في الطريق.`,
    suggested_action_ar: 'إشعار العميل والفرع الآن، ومراجعة إسناد/تجميع الطلبات التالية',
  };
}

/* ---------------- 14) incentives (owner-approved rules only) ---------------- */
function periodRange(period) {
  if (period && typeof period === 'object' && (period.from || period.to))
    return { from: period.from || '0000-01-01', to: period.to || '9999-12-31', label: `${period.from || ''}..${period.to || ''}` };
  const p = String(period || mv.today().slice(0, 7));
  if (/^\d{4}-\d{2}$/.test(p)) {
    const [y, m] = p.split('-').map(Number);
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return { from: `${p}-01`, to: `${p}-${String(last).padStart(2, '0')}`, label: p };
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(p)) return { from: p, to: p, label: p };
  throw err('فترة الحوافز: YYYY-MM أو YYYY-MM-DD أو {from,to}');
}

/**
 * courierIncentives(db, orgId, courierId, period)
 * Metrics are always real (delivered / on-time / rating / failures).
 * Points and SAR exist only when the owner approved them in settings:
 * existing keys courier_incentives_enabled + courier_incentive_*_sar,
 * plus optional point rules x20_incentive_points_{delivery,ontime,
 * rating_star,failure_penalty}. Otherwise: موقوفة باعتماد, amount and
 * points null — no payout and no promised value.
 */
async function courierIncentives(db, orgId, courierId, period) {
  const { from, to, label } = periodRange(period);
  const courier = await db.prepare(
    "SELECT id,name FROM users WHERE id=? AND org_id=? AND role='courier'").get(courierId, orgId);
  if (!courier) throw err('مندوب غير موجود في هذه المنظمة', 'NOT_FOUND');
  const settings = await rawSettings(db, orgId);
  const lateMin = Math.max(1, Number(settings.order_late_minutes || 60));
  const deliveredAll = await db.prepare(`SELECT id,branch_id,assigned_at,picked_up_at,delivered_at
    FROM orders WHERE org_id=? AND courier_id=? AND status='delivered' ORDER BY delivered_at`)
    .all(orgId, courierId);
  const delivered = deliveredAll.filter(o => {
    const d = mv.riyadhDate(o.delivered_at); return d && d >= from && d <= to;
  });
  const durations = delivered.map(o => {
    const start = parseDate(o.picked_up_at || o.assigned_at), end = parseDate(o.delivered_at);
    return start && end ? Math.max(0, (end - start) / 60000) : null;
  }).filter(v => v !== null);
  const ontime = durations.filter(m => m <= lateMin).length;
  const fbRows = await db.prepare(`SELECT f.rating,f.created_at FROM order_feedback f
    WHERE f.org_id=? AND f.courier_id=? AND f.rating IS NOT NULL`).all(orgId, courierId);
  const fb = fbRows.filter(f => { const d = mv.riyadhDate(f.created_at); return d && d >= from && d <= to; });
  const failRows = await db.prepare(`SELECT e.created_at FROM order_events e
    JOIN orders o ON o.id=e.order_id WHERE o.org_id=? AND e.actor_id=?
    AND e.note LIKE 'تعذر التسليم:%'`).all(orgId, courierId).catch(() => []);
  const failures = failRows.filter(f => { const d = mv.riyadhDate(f.created_at); return d && d >= from && d <= to; }).length;
  const metrics = {
    delivered: delivered.length, ontime, late: durations.length - ontime,
    ontime_threshold_minutes: lateMin,
    avg_delivery_minutes: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null,
    rating_avg: fb.length ? Math.round(fb.reduce((s, f) => s + Number(f.rating), 0) / fb.length * 10) / 10 : null,
    rating_count: fb.length, failures,
  };
  const numOrNull = v => (v === undefined || v === '' || v === null || !Number.isFinite(Number(v))) ? null : Number(v);
  const enabled = settings.courier_incentives_enabled === '1';
  const perDelivery = numOrNull(settings.courier_incentive_per_delivery_sar);
  const ontimeBonus = numOrNull(settings.courier_incentive_ontime_bonus_sar);
  const dailyTarget = numOrNull(settings.courier_incentive_daily_target);
  const targetBonus = numOrNull(settings.courier_incentive_target_bonus_sar);
  const pointRules = {
    per_delivery: numOrNull(settings.x20_incentive_points_delivery),
    ontime: numOrNull(settings.x20_incentive_points_ontime),
    rating_star: numOrNull(settings.x20_incentive_points_rating_star),
    failure_penalty: numOrNull(settings.x20_incentive_points_failure_penalty),
  };
  const pointsApproved = Object.values(pointRules).some(v => v !== null);
  if (!enabled || (perDelivery === null && !pointsApproved)) {
    return { ok: true, courier_id: Number(courierId), courier_name: courier.name, period: label,
      from, to, status: 'suspended_pending_approval', status_ar: 'موقوفة باعتماد المالك',
      metrics, points: null, amount_sar: null,
      note: 'الأداء الحقيقي ظاهر، لكن قواعد/قيم الحوافز غير معتمدة في إعدادات المالك — لا نقاط ذات قيمة ولا صرف ولا وعد بمبلغ' };
  }
  let points = null;
  if (pointsApproved) {
    const breakdown = {
      delivery: r2(delivered.length * (pointRules.per_delivery || 0)),
      speed_ontime: r2(ontime * (pointRules.ontime || 0)),
      rating: r2((metrics.rating_avg || 0) * fb.length * (pointRules.rating_star || 0)),
      failure_penalty: r2(-failures * Math.abs(pointRules.failure_penalty || 0)),
    };
    points = { total: r2(Object.values(breakdown).reduce((a, b) => a + b, 0)), breakdown, rules: pointRules,
      note: 'نقاط من قواعد مدخلة من المالك وبيانات حقيقية؛ قيمة النقطة بالريال لا تُفترض' };
  }
  let amount = null;
  if (perDelivery !== null) {
    const byDay = {};
    for (const o of delivered) { const d = mv.riyadhDate(o.delivered_at); byDay[d] = (byDay[d] || 0) + 1; }
    const targetDays = dailyTarget && targetBonus
      ? Object.values(byDay).filter(n => n >= dailyTarget).length : 0;
    amount = r2(delivered.length * perDelivery + ontime * (ontimeBonus || 0) + targetDays * (targetBonus || 0));
    var amountDetail = { per_delivery_sar: perDelivery, ontime_bonus_sar: ontimeBonus,
      daily_target: dailyTarget, target_bonus_sar: targetBonus, target_days: targetDays };
  }
  return { ok: true, courier_id: Number(courierId), courier_name: courier.name, period: label,
    from, to, status: 'approved', status_ar: 'محسوبة بقواعد معتمدة من المالك',
    metrics, points, amount_sar: amount, amount_detail: typeof amountDetail !== 'undefined' ? amountDetail : null,
    note: 'حساب فقط من بيانات حقيقية وقيم معتمدة؛ الصرف الفعلي بقرار المالك خارج هذا الحساب' };
}

/* ---------------- 15) safety ---------------- */
async function openShift(db, orgId, courierId) {
  return await db.prepare(`SELECT * FROM courier_shifts WHERE org_id=? AND courier_id=?
    AND ended_at IS NULL ORDER BY id DESC LIMIT 1`).get(orgId, courierId) || null;
}
async function notifyOwnersAndBranch(db, { orgId, branchId, orderId, kind, title, body, dedupeBase }) {
  let notified = 0;
  if (branchId) {
    notified += await delivery.notifyBranchStaff(db,
      { orgId, branchId, orderId, kind, title, body, dedupeBase }).catch(() => 0);
  } else {
    const owners = await db.prepare(
      "SELECT id FROM users WHERE org_id=? AND role='owner' AND COALESCE(active,1)=1").all(orgId);
    for (const ow of owners)
      if (await delivery.notify(db, { orgId, userId: ow.id, orderId, kind, title, body,
        dedupe: dedupeBase ? `${dedupeBase}:${ow.id}` : null }).catch(() => false)) notified++;
  }
  return notified;
}

/**
 * safetyCheck(db, orgId, courierId, location, nowArg, opts)
 * location {lat,lng,sharing:true,accuracy} — consent + open shift are
 * mandatory; otherwise tracking is refused (code OUTSIDE_SHIFT /
 * NO_CONSENT) and the stored last-ping state is cleared.
 * Detects: long stop (stationary >= opts.stoppedMinutes, default
 * settings courier_stuck_minutes or 20) and far-from-active-destination
 * (straight-line distance to the active order's customer coords above
 * opts.offRouteKm=5; labelled as distance-to-destination, not a real
 * route deviation — no routing API). Alerts go to branch staff + owner
 * via notifications, deduped per hour bucket.
 */
async function safetyCheck(db, orgId, courierId, location, nowArg = new Date(), opts = {}) {
  await ensureX20CourierTables(db);
  const at = parseDate(nowArg) || new Date();
  const courier = await db.prepare(`SELECT id,name,location_sharing FROM users
    WHERE id=? AND org_id=? AND role='courier'`).get(courierId, orgId);
  if (!courier) throw err('مندوب غير موجود في هذه المنظمة', 'NOT_FOUND');
  const shift = await openShift(db, orgId, courierId);
  if (!shift) {
    await db.prepare('DELETE FROM courier_safety_state WHERE org_id=? AND courier_id=?')
      .run(orgId, courierId).catch(() => {});
    throw err('لا تتبع خارج وردية مفتوحة: افتح الوردية أولاً', 'OUTSIDE_SHIFT');
  }
  const consented = location && (location.sharing === true || location.sharing === 1 ||
    location.sharing === '1' || location.consent === true || Number(courier.location_sharing) === 1);
  if (!consented || location.sharing === false)
    throw err('يلزم إذن صريح من المندوب لمشاركة الموقع أثناء الوردية', 'NO_CONSENT');
  if (!delivery.validLatLng(location.lat, location.lng))
    throw err('إحداثيات موقع غير صالحة');
  const lat = Number(location.lat), lng = Number(location.lng);
  const settings = await rawSettings(db, orgId);
  const stoppedMinutes = Math.max(1, Number(opts.stoppedMinutes ?? opts.stopped_minutes ??
    settings.courier_stuck_minutes ?? 20));
  const offRouteKm = Math.max(0.5, Number(opts.offRouteKm ?? opts.off_route_km ?? 5));
  const moveThresholdKm = Math.max(0.02, Number(opts.moveThresholdKm ?? 0.1));

  const prev = await db.prepare(
    'SELECT * FROM courier_safety_state WHERE org_id=? AND courier_id=?').get(orgId, courierId);
  let stationarySince = at.toISOString(), movedKm = null;
  if (prev && delivery.validLatLng(prev.last_lat, prev.last_lng) &&
      Number(prev.shift_id) === Number(shift.id)) {
    movedKm = haversineKm(Number(prev.last_lat), Number(prev.last_lng), lat, lng);
    stationarySince = movedKm <= moveThresholdKm && prev.stationary_since
      ? prev.stationary_since : at.toISOString();
  }
  await db.prepare(`INSERT INTO courier_safety_state
      (org_id,courier_id,shift_id,last_lat,last_lng,stationary_since,updated_at)
      VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(org_id,courier_id) DO UPDATE SET shift_id=excluded.shift_id,
        last_lat=excluded.last_lat,last_lng=excluded.last_lng,
        stationary_since=excluded.stationary_since,updated_at=excluded.updated_at`)
    .run(orgId, courierId, shift.id, lat, lng, stationarySince, at.toISOString());
  const stoppedFor = Math.max(0, Math.round((at - parseDate(stationarySince)) / 60000));

  const active = await db.prepare(`SELECT id,code,branch_id,customer_lat,customer_lng,
      customer_neighborhood,customer_address FROM orders
    WHERE org_id=? AND courier_id=? AND status='out_for_delivery'
    ORDER BY id DESC LIMIT 1`).get(orgId, courierId);
  const branchRow = active ? { branch_id: active.branch_id }
    : await db.prepare('SELECT branch_id FROM user_branches WHERE user_id=? ORDER BY branch_id LIMIT 1')
        .get(courierId).catch(() => null);
  const branchId = branchRow?.branch_id ?? null;
  const dest = active ? orderCoords(active) : null;
  const distanceToCustomerKm = dest ? haversineKm(lat, lng, dest.lat, dest.lng) : null;

  const alerts = [];
  const hourBucket = at.toISOString().slice(0, 13);
  const raise = async (kind, title, body) => {
    const notified = await notifyOwnersAndBranch(db, { orgId, branchId,
      orderId: active?.id ?? null, kind, title, body,
      dedupeBase: `x20safety:${kind}:${courierId}:${hourBucket}` });
    await db.prepare(`INSERT INTO courier_safety_events
        (org_id,courier_id,branch_id,order_id,kind,title,body,lat,lng,accuracy_m,idempotency_key,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(idempotency_key) DO NOTHING`)
      .run(orgId, courierId, branchId, active?.id ?? null, kind, title, body, lat, lng,
        location.accuracy ?? null, `x20safety:${kind}:${courierId}:${hourBucket}`, at.toISOString())
      .catch(() => {});
    alerts.push({ kind, title, body, notified });
  };
  if (stoppedFor >= stoppedMinutes)
    await raise('courier_long_stop', `توقف طويل للمندوب ${courier.name}`,
      `لم يتحرك المندوب منذ نحو ${stoppedFor} دقيقة أثناء الوردية${active ? ` وطلب ${active.code} معه` : ''} (موقع بإذنه)`);
  if (active && distanceToCustomerKm !== null && distanceToCustomerKm > offRouteKm)
    await raise('courier_far_from_destination', `المندوب ${courier.name} بعيد عن وجهة الطلب ${active.code}`,
      `المسافة المستقيمة التقريبية لوجهة العميل ${distanceToCustomerKm} كم (حد التنبيه ${offRouteKm} كم؛ لا مسار طريق حي)`);
  return {
    ok: true, courier_id: Number(courierId), shift_id: shift.id, location_accepted: true,
    checks: { stopped_minutes: stoppedFor, stopped_threshold_minutes: stoppedMinutes,
      moved_km_since_last_ping: movedKm, active_order_id: active?.id ?? null,
      active_order_code: active?.code ?? null,
      distance_to_customer_km: distanceToCustomerKm,
      distance_basis: distanceToCustomerKm === null
        ? 'لا إحداثيات عميل/طلب نشط — الخروج عن المسار غير قابل للحكم ولا يُدعى'
        : 'مسافة مستقيمة تقريبية لوجهة الطلب النشط، لا انحراف مسار طريق',
      off_route_threshold_km: offRouteKm },
    alerts, alert_count: alerts.length,
    note: 'الموقع أثناء وردية مفتوحة وبإذن فقط؛ يُحفظ آخر موقع واحد للسلامة ويُمسح خارج الوردية، بلا سجل تتبع',
  };
}

/**
 * raiseSafetyAlert(db, orgId, courierId, opts) — emergency button.
 * opts {note, orderId, location, idempotencyKey|clientKey, now}
 * The alert is always recorded and sent to branch + owner. A location
 * is attached only with consent during an open shift; otherwise it is
 * refused (location_rejected:true) and never stored.
 */
async function raiseSafetyAlert(db, orgId, courierId, opts = {}) {
  await ensureX20CourierTables(db);
  const at = parseDate(opts.now) || new Date();
  const courier = await db.prepare(
    "SELECT id,name,location_sharing FROM users WHERE id=? AND org_id=? AND role='courier'")
    .get(courierId, orgId);
  if (!courier) throw err('مندوب غير موجود في هذه المنظمة', 'NOT_FOUND');
  const note = String(opts.note || 'طوارئ مندوب — يحتاج مساعدة').slice(0, 300);
  const orderId = opts.orderId ?? opts.order_id ?? null;
  let branchId = opts.branchId ?? opts.branch_id ?? null, orderCode = null;
  if (orderId) {
    const o = await db.prepare('SELECT branch_id,code FROM orders WHERE id=? AND org_id=? AND courier_id=?')
      .get(orderId, orgId, courierId);
    if (!o) throw err('الطلب المرتبط بالطوارئ ليس مسنداً لهذا المندوب', 'FORBIDDEN');
    branchId = o.branch_id; orderCode = o.code;
  }
  if (!branchId) {
    const b = await db.prepare('SELECT branch_id FROM user_branches WHERE user_id=? ORDER BY branch_id LIMIT 1')
      .get(courierId).catch(() => null);
    branchId = b?.branch_id ?? null;
  }
  const loc = opts.location || null;
  const shift = await openShift(db, orgId, courierId);
  const consented = loc && (loc.sharing === true || loc.sharing === 1 || loc.sharing === '1' ||
    loc.consent === true || Number(courier.location_sharing) === 1) && loc.sharing !== false;
  const locationAccepted = !!(loc && shift && consented && delivery.validLatLng(loc.lat, loc.lng));
  const key = opts.idempotencyKey || opts.clientKey || opts.client_key ||
    `x20emergency:${courierId}:${at.getTime()}`;
  const title = `طوارئ مندوب ${courier.name}${orderCode ? ` — طلب ${orderCode}` : ''}`;
  const ins = await db.prepare(`INSERT INTO courier_safety_events
      (org_id,courier_id,branch_id,order_id,kind,title,body,lat,lng,accuracy_m,idempotency_key,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(idempotency_key) DO NOTHING`)
    .run(orgId, courierId, branchId, orderId, 'courier_emergency', title, note,
      locationAccepted ? Number(loc.lat) : null, locationAccepted ? Number(loc.lng) : null,
      locationAccepted ? (loc.accuracy ?? null) : null, key, at.toISOString());
  const duplicate = Number(ins.changes) === 0;
  let notified = 0;
  if (!duplicate) {
    notified = await notifyOwnersAndBranch(db, { orgId, branchId, orderId,
      kind: 'courier_emergency', title, body: note, dedupeBase: `x20emergency:${key}` });
    await audit(db, { orgId, userId: courierId, action: 'courier.safety.emergency',
      entity: orderId ? `order:${orderId}` : `courier:${courierId}`,
      details: { branch_id: branchId, location_accepted: locationAccepted } }).catch(() => {});
  }
  return { ok: true, kind: 'courier_emergency', duplicate, notified,
    branch_id: branchId, order_id: orderId,
    location_accepted: locationAccepted,
    location_rejected: !!loc && !locationAccepted,
    note: duplicate ? 'سُجل تنبيه الطوارئ سابقاً ولم يُكرر'
      : 'سُجل حدث الطوارئ وأُرسل تنبيه للفرع والمالك داخل النظام' +
        (loc && !locationAccepted ? '؛ رُفض إرفاق الموقع (خارج وردية مفتوحة أو بلا إذن)' : '') };
}

module.exports = {
  ensureX20CourierTables, batchOrders, cashSettlement,
  etaForOrder, delayNotice, courierIncentives,
  safetyCheck, raiseSafetyAlert, haversineKm,
};
