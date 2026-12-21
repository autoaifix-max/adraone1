'use strict';
const test=require('node:test'); const assert=require('node:assert');
const { openDb }=require('../src/db'); const { seed }=require('../src/seed');
const { login }=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const smart=require('../src/smart');

async function fixture(){
  const db=openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  await ops.setSettings(db,(await login(db,'admin@durat.local','adra-admin-change-me')).user,
    {open_time:'09:00',close_time:'01:00',close_time_slots:'01:00'});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgrF=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  const products=await mv.listProducts(db,owner);
  return { db,owner,mgrF,branches:owner.branches,byName:n=>products.find(p=>p.name===n) };
}
const riyadhAt=(date,hhmm)=>new Date(`${date}T${hhmm}:00+03:00`);

test('start of day: fill from yesterday and from approved prep, branch-isolated',async()=>{
  const {db,owner,mgrF,branches,byName}=await fixture(); const kubba=byName('ورق عنب كلاسيك'); // lab prep product
  const today=mv.today(), yesterday=ops.addDays(today,-1);
  await mv.saveReceiving(db,owner,branches[0].id,yesterday,[{product_id:kubba.id,received:40}]);
  const filled=await mv.fillReceiving(db,owner,branches[0].id,today,'yesterday');
  assert.equal(filled.filled_from,'yesterday');
  assert.equal(filled.lines.find(l=>l.product_id===kubba.id).received,40);
  assert.match(filled.note,/مسودة/);
  // prep fill requires an APPROVED prep order for the date
  await assert.rejects(()=>mv.fillReceiving(db,owner,branches[0].id,today,'prep'),/معتمد/);
  const prep=await smart.generatePrepOrder(db,owner,{target_date:today});
  await smart.approvePrepOrder(db,owner,today);
  await db.prepare('UPDATE prep_order_lines SET approved_qty=25 WHERE branch_id=? AND product_id=?')
    .run(branches[1].id,kubba.id); // approved qty entered by owner
  const filled2=await mv.fillReceiving(db,owner,branches[1].id,today,'prep');
  assert.equal(filled2.filled_from,'prep');
  // branch isolation: Fakhriyah manager cannot fill another branch
  await assert.rejects(()=>mv.fillReceiving(db,mgrF,branches[1].id,today,'yesterday'));
  await db.close();
});

test('1am Riyadh: reminder before, late escalation to owner after, no silent close',async()=>{
  const {db,owner,branches,byName}=await fixture(); const kubba=byName('كبة');
  const today=mv.today(), yesterday=ops.addDays(today,-1);
  await mv.saveReceiving(db,owner,branches[0].id,yesterday,[{product_id:kubba.id,received:50}]);
  await mv.markReady(db,owner,branches[0].id,yesterday);
  // 00:35 Riyadh today = 25 min before 01:00 close of yesterday's business day
  let created=await ops.checkAlerts(db,owner,riyadhAt(today,'00:35'));
  assert.ok(created.includes('close_reminder'),'reminder raised');
  let alerts=await ops.listAlerts(db,owner,{status:'open'});
  assert.ok(alerts.some(a=>a.kind==='close_reminder'&&a.branch_id===branches[0].id));
  // 02:05 Riyadh: past close + escalation window, still not closed
  await ops.checkAlerts(db,owner,riyadhAt(today,'02:05'));
  alerts=await ops.listAlerts(db,owner,{status:'open'});
  const late=alerts.find(a=>a.kind==='late_close'&&a.branch_id===branches[0].id);
  assert.ok(late&&late.level===2,'escalated level 2');
  const notifs=await db.prepare("SELECT * FROM notifications WHERE kind='late_close' AND user_id=?").all(owner.id);
  assert.ok(notifs.length>=1,'owner notified in-system');
  assert.match(notifs[0].title,/تصعيد للمالك/);
  // never auto-closed with invented numbers
  const day=await db.prepare('SELECT status FROM branch_days WHERE branch_id=? AND date=?')
    .get(branches[0].id,yesterday);
  assert.notEqual(day.status,'closed');
  // guided close still works and computes sold
  await mv.saveClosingDraft(db,owner,branches[0].id,yesterday,
    [{product_id:kubba.id,closing_remaining:10,waste_damaged:3}]);
  const closed=await mv.approveClose(db,owner,branches[0].id,yesterday);
  assert.equal(closed.lines.find(l=>l.product_id===kubba.id).sold,37);
  await db.close();
});

test('owner AI board: KPIs, ranked problems with evidence/action, labelled forecast',async()=>{
  const {db,owner,branches,byName}=await fixture(); const kubba=byName('كبة');
  for(let i=5;i>=1;i--){
    const d=ops.addDays(mv.today(),-i);
    await mv.saveReceiving(db,owner,branches[0].id,d,[{product_id:kubba.id,received:100}]);
    await mv.saveClosingDraft(db,owner,branches[0].id,d,
      [{product_id:kubba.id,closing_remaining:20,waste_damaged:2}]);
    await mv.approveClose(db,owner,branches[0].id,d);
  }
  const board=await smart.ownerBoard(db,owner,{at:riyadhAt(mv.today(),'12:00')});
  assert.equal(board.branches.length,branches.length);
  assert.ok(board.kpis&&'sales_sar_today' in board.kpis);
  assert.equal(board.kpis.profit_7d,null,'profit not invented without costs');
  assert.match(board.kpis.profit_note,/غير محسوبة/);
  // branches that never started today are critical problems with a next step
  const notStarted=board.problems.filter(p=>p.kind==='branch_not_started');
  assert.ok(notStarted.length>=1&&notStarted[0].severity===3);
  assert.ok(notStarted[0].evidence&&notStarted[0].action);
  assert.ok(board.decisions_today.length>=1);
  const fc=board.forecast_tomorrow.find(f=>f.branch_id===branches[0].id);
  assert.ok(fc.sample_days>=5&&fc.forecast_sold_total>0,'forecast with sample');
  assert.match(fc.kind,/تنبؤ/); assert.match(fc.period,/14/);
  assert.match(board.note,/باعتمادك فقط/);
  await db.close();
});
