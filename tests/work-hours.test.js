'use strict';
const test=require('node:test'); const assert=require('node:assert');
const { openDb }=require('../src/db');
const { seed, ensureWorkHoursPolicy }=require('../src/seed');
const { login }=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const growth=require('../src/growth');
const platform=require('../src/platform'); const modern=require('../src/modern');

// Riyadh is UTC+3 year-round: 09:00 Riyadh = 06:00Z, 01:00 = 22:00Z prev day.
const atRiyadh=(date,time)=>{const d=new Date(`${date}T${time}:00Z`);d.setUTCHours(d.getUTCHours()-3);return d.toISOString();};

async function fixture(){
  const db=openDb(':memory:'); await seed(db); // full enforcement, as production
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const products=await mv.listProducts(db,owner);
  return { db,owner,branches:owner.branches,byName:n=>products.find(p=>p.name===n) };
}

test('approved work hours seeded once for both branches; admin edits win',async()=>{
  const {db,owner,branches}=await fixture();
  const s=await ops.getSettings(db,owner.org_id);
  assert.equal(s.open_time,'09:00'); assert.equal(s.close_time,'01:00');
  assert.equal(s.close_time_slots,'01:00');
  assert.equal(s.work_hours_approved,'1'); assert.equal(s.work_hours_enforced,'1');
  const cat=await ops.storeCatalog(db);
  assert.equal(cat.slots.approved,true); assert.equal(cat.slots.enforced,true);
  assert.equal(cat.slots.open,'09:00'); assert.equal(cat.slots.close,'01:00');
  assert.match(cat.slots.policy_label,/أوقات عمل معتمدة/);
  assert.doesNotMatch(cat.slots.policy_label,/افتراضية/);
  assert.deepEqual(cat.branches.map(b=>b.name_ar),['الفاخرية','القادسية','الرياض']);
  for(const b of cat.branches){ assert.equal(b.open,'09:00'); assert.equal(b.close,'01:00'); }
  assert.equal(branches.length,3);
  const ready=await platform.readiness(db,owner,{});
  const item=ready.items.find(i=>i.key==='work_hours_approved');
  assert.equal(item.done,true);
  assert.match(item.detail,/09:00–01:00 بعد منتصف الليل/);
  assert.match(item.detail,/الفاخرية والقادسية والرياض/);
  assert.doesNotMatch(item.detail,/غير معتمدة/);
  // One-time seed never overwrites a later admin correction.
  await ops.setSettings(db,owner,{open_time:'08:00'});
  assert.equal(await ensureWorkHoursPolicy(db,owner.org_id),false);
  assert.equal((await ops.getSettings(db,owner.org_id)).open_time,'08:00');
  await db.close();
});

test('slots cross midnight: 09:00..00:00, after-midnight slot dated next day',async()=>{
  const {db,owner}=await fixture();
  const settings=await ops.getSettings(db,owner.org_id);
  const times=growth.slotTimes(settings);
  assert.equal(times[0],'09:00'); assert.equal(times[times.length-1],'00:00');
  assert.equal(times.length,16); // 09..23 (15) + 00:00
  assert.ok(!times.includes('01:00')&&!times.includes('08:00'));
  const slots=await growth.listSlots(db,owner.org_id,settings,'2026-12-20');
  for(const b of slots.branches){
    const last=b.slots[b.slots.length-1];
    assert.equal(last.time,'00:00'); assert.equal(last.slot,'2026-12-21T00:00');
    assert.equal(last.after_midnight,true);
    assert.equal(b.slots[0].slot,'2026-12-20T09:00');
  }
  await db.close();
});

test('orders: inside accepted, outside rejected, past midnight until 01:00 accepted',async()=>{
  const {db,branches,byName}=await fixture();
  const order=(branch,extra={})=>ops.createOrder(db,{branch_id:branch.id,
    customer_name:'عميل',customer_phone:'0500000030',
    items:[{product_id:byName('كبة').id,qty:5}],...extra});
  // Inside: 10:00 Riyadh both branches.
  for(const b of branches){
    const o=await order(b,{at:atRiyadh('2026-12-20','10:00')});
    assert.ok(o.code);
  }
  // After midnight, still open: 00:30 Riyadh.
  const late=await order(branches[0],{at:atRiyadh('2026-12-21','00:30')});
  assert.ok(late.code);
  // Exactly opening 09:00 accepted; exactly closing 01:00 rejected.
  assert.ok((await order(branches[1],{at:atRiyadh('2026-12-20','09:00')})).code);
  await assert.rejects(()=>order(branches[0],{at:atRiyadh('2026-12-21','01:00')}),/خارج أوقات عمل الفرع \(09:00–01:00\)/);
  // Outside: 03:00 and 08:59 Riyadh rejected.
  await assert.rejects(()=>order(branches[0],{at:atRiyadh('2026-12-20','03:00')}),/خارج أوقات عمل/);
  await assert.rejects(()=>order(branches[1],{at:atRiyadh('2026-12-20','08:59')}),/خارج أوقات عمل/);
  // Scheduled slot after midnight (next calendar date) accepted at any now;
  // scheduled slot outside hours is not a valid slot.
  const sched=await order(branches[0],{scheduled_slot:'2026-12-21T00:00',at:atRiyadh('2026-12-20','03:00')});
  assert.equal(sched.scheduled_slot,'2026-12-21T00:00');
  await assert.rejects(()=>order(branches[0],{scheduled_slot:'2026-12-20T03:00'}),/فتحة الاستلام غير صالحة/);
  await db.close();
});

test('WhatsApp conversation outside hours: clear reply, cart kept, no order',async()=>{
  const {db}=await fixture();
  const phone='0500000031';
  let r=await modern.conversationTurn(db,{phone,name:'عميل واتساب',
    text:'أبي 20 ورق عنب كلاسيك استلام',at:atRiyadh('2026-12-20','03:00')});
  assert.match(r.reply,/أضفت إلى السلة/);
  r=await modern.conversationTurn(db,{phone,text:'تأكيد',at:atRiyadh('2026-12-20','03:00')});
  assert.match(r.reply,/خارج أوقات العمل الآن \(09:00–01:00 يومياً\)/);
  assert.match(r.reply,/سلتك محفوظة/);
  assert.equal(r.order,null);
  const n=Number((await db.prepare('SELECT COUNT(*) n FROM orders').get()).n);
  assert.equal(n,0);
  // Same cart confirms after opening.
  r=await modern.conversationTurn(db,{phone,text:'تأكيد',at:atRiyadh('2026-12-20','10:00')});
  assert.match(r.reply,/تم تأكيد طلبك/);
  await db.close();
});

test('late-close alert: overnight close alerts yesterday only 01:00-09:00',async()=>{
  const {db,owner}=await fixture();
  const today=mv.today(), yesterday=ops.addDays(today,-1);
  // 02:30 Riyadh: yesterday unclosed -> late_close for yesterday, escalated.
  await ops.checkAlerts(db,owner,new Date(atRiyadh(today,'02:30')));
  let rows=await db.prepare("SELECT * FROM alerts WHERE kind='late_close'").all();
  assert.ok(rows.length>=1);
  assert.ok(rows.every(a=>JSON.parse(a.details).date===yesterday));
  assert.ok(rows.some(a=>a.level===2));
  await db.close();

  const f2=await fixture();
  // 00:30 Riyadh: still open, no late-close. 12:00: daytime, no late-close.
  await ops.checkAlerts(f2.db,f2.owner,new Date(atRiyadh(today,'00:30')));
  await ops.checkAlerts(f2.db,f2.owner,new Date(atRiyadh(today,'12:00')));
  rows=await f2.db.prepare("SELECT * FROM alerts WHERE kind='late_close'").all();
  assert.equal(rows.length,0);
  await f2.db.close();
});
