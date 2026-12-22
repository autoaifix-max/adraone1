'use strict';
const test = require('node:test'); const assert = require('node:assert');
const { openDb } = require('../src/db');
const x20 = require('../src/x20-courier');

const T = '2026-12-22T08:00:00.000Z'; // 11:00 Riyadh
async function fixture() {
  const db = openDb(':memory:'); await db.ready();
  await db.prepare("INSERT INTO organizations(id,name,slug,created_at) VALUES(1,'اختبار','test',?)").run(T);
  await db.prepare("INSERT INTO branches(id,org_id,name_ar,name_en,city,slug) VALUES(1,1,'القادسية','Q','عنيزة','q'),(2,1,'الفاخرية','F','عنيزة','f')").run();
  const user = async (id, name, role) => db.prepare(
    'INSERT INTO users(id,org_id,email,name,role,password_hash,created_at) VALUES(?,1,?,?,?,? ,?)')
    .run(id, `u${id}@test.local`, name, role, 'x', T);
  await user(1, 'مالك', 'owner'); await user(2, 'مندوب أ', 'courier'); await user(3, 'مندوب ب', 'courier');
  await db.prepare('INSERT INTO user_branches(user_id,branch_id) VALUES(2,1),(3,1)').run();
  let seq = 0;
  const order = async (patch = {}) => {
    seq++;
    const o = { branch_id: 1, status: 'ready', courier_id: 2, total_sar: 50,
      payment_method: 'cash_on_delivery', payment_status: 'unpaid',
      customer_address: 'حي القادسية شارع أ', customer_neighborhood: 'القادسية',
      created_at: T, delivered_at: null, customer_lat: null, customer_lng: null,
      scheduled_slot: null, ...patch };
    const r = await db.prepare(`INSERT INTO orders(org_id,branch_id,code,customer_name,customer_phone,
        customer_address,customer_neighborhood,status,courier_id,total_sar,payment_method,payment_status,
        tracking_token,delivery_code,created_at,updated_at,delivered_at,customer_lat,customer_lng,scheduled_slot)
      VALUES(1,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(o.branch_id, 'X20-' + seq, 'عميل', '0500000000', o.customer_address, o.customer_neighborhood,
        o.status, o.courier_id, o.total_sar, o.payment_method, o.payment_status,
        'tok' + seq, '1234', o.created_at, o.created_at, o.delivered_at,
        o.customer_lat, o.customer_lng, o.scheduled_slot);
    return { id: Number(r.lastInsertRowid), code: 'X20-' + seq, ...o };
  };
  return { db, order };
}

test('batchOrders: same branch+zone grouped, earliest first and never delayed; no distance claimed without coords', () => {
  const orders = [
    { id: 2, code: 'B', branch_id: 1, status: 'ready', customer_neighborhood: 'القادسية',
      customer_address: 'حي القادسية', created_at: '2026-12-22T08:10:00Z', scheduled_slot: '2026-12-22T09:00:00Z' },
    { id: 1, code: 'A', branch_id: 1, status: 'ready', customer_neighborhood: 'القادسية',
      customer_address: 'حي القادسية', created_at: '2026-12-22T08:00:00Z', scheduled_slot: '2026-12-22T08:30:00Z' },
    { id: 3, code: 'C', branch_id: 2, status: 'ready', customer_neighborhood: 'القادسية',
      created_at: '2026-12-22T08:05:00Z', scheduled_slot: '2026-12-22T08:40:00Z' },
    { id: 4, code: 'D', branch_id: 1, status: 'ready', customer_neighborhood: 'الشفا',
      customer_address: 'حي الشفا', created_at: '2026-12-22T08:06:00Z', scheduled_slot: '2026-12-22T08:45:00Z' },
  ];
  const r = x20.batchOrders(orders, { windowMinutes: 60 });
  const main = r.batches.find(b => b.first_order_id === 1);
  assert.deepEqual(main.stops.map(s => s.order_id), [1, 2], 'earliest-expected anchors and stays stop #1');
  assert.equal(main.first_not_delayed, true);
  assert.equal(main.basis, 'neighborhood');
  assert.equal(main.stops[1].leg_distance_km, null, 'no invented distance without coordinates');
  assert.match(main.basis_ar, /بلا مسافة مدعاة/);
  assert.ok(r.batches.some(b => b.branch_id === 2 && b.size === 1), 'other branch never batched in');
  assert.ok(r.batches.some(b => b.first_order_id === 4 && b.size === 1), 'far zone stays solo');
});

test('batchOrders: coordinates basis with real straight-line leg distance', () => {
  const r = x20.batchOrders([
    { id: 1, branch_id: 1, status: 'ready', customer_lat: 26.09, customer_lng: 43.98, created_at: T },
    { id: 2, branch_id: 1, status: 'ready', customer_lat: 26.095, customer_lng: 43.985, created_at: T },
    { id: 3, branch_id: 1, status: 'ready', customer_lat: 26.30, customer_lng: 44.20, created_at: T },
  ], { maxDistanceKm: 3 });
  assert.equal(r.batches[0].basis, 'coordinates');
  assert.deepEqual(r.batches[0].stops.map(s => s.order_id), [1, 2]);
  assert.ok(r.batches[0].stops[1].leg_distance_km > 0);
  assert.equal(r.batches.length, 2, 'far order not forced into batch');
});

test('cashSettlement: expected, variance, idempotent repeat, courier isolation', async () => {
  const { db, order } = await fixture();
  const shift = await db.prepare(
    'INSERT INTO courier_shifts(org_id,courier_id,started_at) VALUES(1,2,?)').run('2026-12-22T05:00:00.000Z');
  const shiftId = Number(shift.lastInsertRowid);
  await order({ status: 'delivered', total_sar: 80, delivered_at: '2026-12-22T07:00:00.000Z' });
  await order({ status: 'delivered', total_sar: 40, payment_method: 'cash', delivered_at: '2026-12-22T07:30:00.000Z' });
  await order({ status: 'delivered', total_sar: 999, payment_method: 'mada', payment_status: 'paid', delivered_at: '2026-12-22T07:40:00.000Z' });
  await order({ status: 'delivered', total_sar: 500, courier_id: 3, delivered_at: '2026-12-22T07:10:00.000Z' }); // other courier
  await order({ status: 'ready', total_sar: 70 }); // not delivered

  const preview = await x20.cashSettlement(db, 1, 2, shiftId);
  assert.equal(preview.totals.expected_sar, 120);
  assert.equal(preview.totals.cash_orders, 2);
  assert.equal(preview.totals.non_cash_orders, 1);
  assert.equal(preview.settlements[0].status, 'preview');
  assert.equal(Number((await db.prepare('SELECT COUNT(*) n FROM courier_cash_settlements').get()).n), 0,
    'preview writes nothing');

  const done = await x20.cashSettlement(db, 1, 2, { shiftId, receivedSar: 110, recordedBy: 1 });
  assert.equal(done.totals.variance_sar, -10);
  assert.match(done.variance_ar, /نقص 10/);
  assert.equal(done.settlements[0].duplicate, false);

  const repeat = await x20.cashSettlement(db, 1, 2, { shiftId, receivedSar: 110 });
  assert.equal(repeat.settlements[0].duplicate, true);
  assert.equal(repeat.settlements[0].id, done.settlements[0].id);
  assert.equal(Number((await db.prepare('SELECT COUNT(*) n FROM courier_cash_settlements').get()).n), 1,
    'idempotent: one row only');

  const mismatch = await x20.cashSettlement(db, 1, 2, { shiftId, receivedSar: 120 });
  assert.equal(mismatch.settlements[0].received_mismatch, true);
  assert.equal(mismatch.totals.received_sar, 110, 'stored amount not silently overwritten');

  const other = await x20.cashSettlement(db, 1, 3, '2026-12-22');
  assert.equal(other.totals.expected_sar, 500, 'courier isolation: only own cash');
  await db.close();
});

test('etaForOrder: no location / no consent / no customer coords => no invented ETA; delay notice past expected', () => {
  const order = { id: 1, code: 'A', customer_lat: 26.09, customer_lng: 43.98,
    scheduled_slot: '2026-12-22T08:30:00.000Z' };
  const noLoc = x20.etaForOrder(order, null, new Date('2026-12-22T08:00:00Z'));
  assert.equal(noLoc.eta_minutes, null);
  assert.match(noLoc.reason_ar, /غير متوفر/);
  const noConsent = x20.etaForOrder(order, { lat: 26.08, lng: 43.97, sharing: false },
    new Date('2026-12-22T08:00:00Z'));
  assert.equal(noConsent.eta_minutes, null);
  assert.match(noConsent.reason_ar, /بلا إذن/);
  const noDest = x20.etaForOrder({ id: 2, customer_address: 'حي القادسية' },
    { lat: 26.08, lng: 43.97, sharing: true }, new Date('2026-12-22T08:00:00Z'));
  assert.equal(noDest.eta_minutes, null);
  assert.equal(noDest.basis, 'address_only');

  const ok = x20.etaForOrder(order,
    { lat: 26.08, lng: 43.97, sharing: true, updated_at: '2026-12-22T08:00:00Z' },
    new Date('2026-12-22T08:00:00Z'));
  assert.ok(ok.eta_minutes > 0 && ok.distance_km > 0);
  assert.match(ok.assumptions.note, /تقدير/);
  assert.match(ok.traffic, /لا بيانات ازدحام/);
  assert.equal(ok.delay_notice.delayed, false);

  const late = x20.etaForOrder(order, null, new Date('2026-12-22T08:50:00Z'));
  assert.equal(late.delay_notice.delayed, true);
  assert.equal(late.delay_notice.minutes_late, 20);
  assert.match(late.delay_notice.customer_message_ar, /نعتذر/);
});

test('courierIncentives: suspended without owner settings (metrics real, no value); computed when approved', async () => {
  const { db, order } = await fixture();
  const o1 = await order({ status: 'delivered', delivered_at: '2026-12-22T07:00:00.000Z' });
  await db.prepare('UPDATE orders SET assigned_at=? WHERE id=?').run('2026-12-22T06:30:00.000Z', o1.id);
  await db.prepare(`INSERT INTO order_feedback(org_id,order_id,branch_id,courier_id,rating,created_at)
    VALUES(1,?,1,2,5,?)`).run(o1.id, '2026-12-22T07:05:00.000Z');

  const off = await x20.courierIncentives(db, 1, 2, '2026-12');
  assert.equal(off.status, 'suspended_pending_approval');
  assert.equal(off.status_ar, 'موقوفة باعتماد المالك');
  assert.equal(off.amount_sar, null); assert.equal(off.points, null);
  assert.equal(off.metrics.delivered, 1); assert.equal(off.metrics.rating_avg, 5);

  const set = (k, v) => db.prepare('INSERT INTO settings(org_id,key,value) VALUES(1,?,?)').run(k, v);
  await set('courier_incentives_enabled', '1');
  await set('courier_incentive_per_delivery_sar', '5');
  await set('courier_incentive_ontime_bonus_sar', '2');
  await set('x20_incentive_points_delivery', '10');
  await set('x20_incentive_points_ontime', '3');
  const on = await x20.courierIncentives(db, 1, 2, '2026-12');
  assert.equal(on.status, 'approved');
  assert.equal(on.amount_sar, 7); // 1 delivery ×5 + 1 on-time ×2, from owner-entered values only
  assert.equal(on.points.total, 13);
  await db.close();
});

test('safety: outside shift tracking refused; long stop alerts branch+owner; emergency recorded, location refused outside shift', async () => {
  const { db, order } = await fixture();
  const loc = { lat: 26.09, lng: 43.98, sharing: true };
  await assert.rejects(() => x20.safetyCheck(db, 1, 2, loc, new Date(T)),
    e => e.code === 'OUTSIDE_SHIFT');

  // Emergency without shift: alert recorded, location refused/not stored.
  const em = await x20.raiseSafetyAlert(db, 1, 2, { note: 'عطل سيارة', location: loc, clientKey: 'em-1' });
  assert.equal(em.ok, true); assert.equal(em.location_accepted, false); assert.equal(em.location_rejected, true);
  assert.ok(em.notified >= 1, 'owner/branch notified');
  const emDup = await x20.raiseSafetyAlert(db, 1, 2, { note: 'عطل سيارة', location: loc, clientKey: 'em-1' });
  assert.equal(emDup.duplicate, true);

  // Open shift + active order far away + stationary across two pings.
  await db.prepare('INSERT INTO courier_shifts(org_id,courier_id,started_at) VALUES(1,2,?)')
    .run('2026-12-22T05:00:00.000Z');
  await order({ status: 'out_for_delivery', customer_lat: 26.30, customer_lng: 44.20 });
  const first = await x20.safetyCheck(db, 1, 2, loc, new Date('2026-12-22T08:00:00Z'), { stoppedMinutes: 20 });
  assert.equal(first.location_accepted, true);
  assert.ok(first.alerts.some(a => a.kind === 'courier_far_from_destination'));
  const second = await x20.safetyCheck(db, 1, 2, loc, new Date('2026-12-22T08:30:00Z'), { stoppedMinutes: 20 });
  assert.equal(second.checks.stopped_minutes, 30);
  assert.ok(second.alerts.some(a => a.kind === 'courier_long_stop'));
  const notifs = await db.prepare(
    "SELECT COUNT(*) n FROM notifications WHERE kind IN ('courier_long_stop','courier_far_from_destination','courier_emergency')").get();
  assert.ok(Number(notifs.n) >= 3);
  await assert.rejects(
    () => x20.safetyCheck(db, 1, 2, { ...loc, sharing: false }, new Date('2026-12-22T08:40:00Z')),
    e => e.code === 'NO_CONSENT');
  await db.close();
});
