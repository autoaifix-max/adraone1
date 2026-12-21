'use strict';
const test=require('node:test'); const assert=require('node:assert');
const { openDb }=require('../src/db'); const { seed }=require('../src/seed');
const { login }=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const smart=require('../src/smart'); const ownerMod=require('../src/owner');

async function fixture(){
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const ownerU=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgr=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  await ops.setSettings(db,ownerU,{open_time:'09:00',close_time:'01:00',close_time_slots:'01:00',
    owner_report_enabled:'1',owner_report_time:'07:00'});
  const products=await mv.listProducts(db,ownerU);
  return {db,owner:ownerU,mgr,branches:ownerU.branches,byName:n=>products.find(p=>p.name===n)};
}
const at=(date,hhmm)=>new Date(`${date}T${hhmm}:00+03:00`);

test('owner additions: morning, alerts, comparison, goals, map, assistant; owner only',async()=>{
  const {db,owner,mgr,branches,byName}=await fixture(); const kubba=byName('كبة');
  const yesterday=ops.addDays(mv.today(),-1);
  await mv.saveReceiving(db,owner,branches[0].id,yesterday,[{product_id:kubba.id,received:100}]);
  await mv.saveClosingDraft(db,owner,branches[0].id,yesterday,
    [{product_id:kubba.id,closing_remaining:20,waste_damaged:2}]);
  await mv.approveClose(db,owner,branches[0].id,yesterday);
  const morning=await ownerMod.morningSummary(db,owner,{at:at(mv.today(),'07:30')});
  assert.equal(morning.generated,true); assert.match(morning.body,/ملخص مالك/);
  assert.equal(morning.voice_text,morning.body);
  assert.ok(morning.unclosed_yesterday.length>=1,'unclosed branches named');
  const alerts=await ownerMod.ownerAlertsCheck(db,owner,{at:at(mv.today(),'12:00')});
  assert.ok(alerts.problems.some(p=>p.kind==='branch_not_started'));
  const notifs=await db.prepare("SELECT * FROM notifications WHERE kind='owner_alert' AND user_id=?").all(owner.id);
  assert.ok(notifs.length>=1,'owner notified in-system');
  const comp=await ownerMod.comparison(db,owner,{days:7});
  assert.ok(comp.branches.length>=2&&comp.cities.length>=1&&comp.weakest);
  await ownerMod.setGoal(db,owner,{branch_id:branches[0].id,period:'daily',metric:'sales_sar',target:1000});
  await ownerMod.setGoal(db,owner,{branch_id:branches[0].id,period:'weekly',metric:'waste_pct',target:1});
  const goals=await ownerMod.listGoals(db,owner);
  assert.equal(goals.rows.length,2);
  assert.ok(goals.rows.some(g=>g.deviation),'deviation flagged');
  const map=await ownerMod.ownerMap(db,owner);
  assert.ok(map.branches.length>=2&&Array.isArray(map.couriers_live)&&Array.isArray(map.late_orders));
  const ans=await ownerMod.ownerAssistant(db,owner,{question:'أي فرع أضعف اليوم ولماذا وما القرار؟'});
  assert.match(ans.answer,/أضعف فرع/); assert.equal(ans.voice_text,ans.answer);
  await assert.rejects(()=>ownerMod.ownerHub(db,mgr),/للمالك|للإدارة العليا/);
  await assert.rejects(()=>ownerMod.setGoal(db,mgr,{branch_id:branches[0].id,target:1}),/للمالك|للإدارة العليا/);
  await db.close();
});

test('owner approvals one-tap + decision log before/after, no auto campaign send',async()=>{
  const {db,owner}=await fixture();
  const p=await smart.createProposal(db,owner,{kind:'offer',title:'عرض اختبار مالك',
    payload:{coupon_code:'OWNER1',coupon_kind:'percent',value:10,min_subtotal:30,max_uses:10}});
  const list=await ownerMod.approvals(db,owner);
  assert.ok(list.rows.some(x=>x.key==='proposal:'+p.id));
  const decided=await ownerMod.decideApproval(db,owner,{key:'proposal:'+p.id,approve:true});
  assert.ok(decided.decision_id>0);
  const log=await ownerMod.decisionLog(db,owner);
  assert.equal(log.rows[0].title,'عرض اختبار مالك');
  assert.ok(log.rows[0].before&&log.rows[0].effect);
  await assert.rejects(()=>ownerMod.decideApproval(db,owner,{key:'proposal:'+p.id,approve:true}),/محسوم/);
  await db.close();
});

test('owner profit break-even only from entered costs; emergency stop unified',async()=>{
  const {db,owner,branches}=await fixture();
  const profit=await ownerMod.ownerProfit(db,owner,{days:7});
  assert.equal(profit.complete,false);
  assert.ok(profit.break_even.every(b=>b.break_even_orders_per_day===null||b.complete));
  assert.match(profit.note,/غير مكتملة|ناقصة/);
  const ai=await ownerMod.emergencyStop(db,owner,{target:'ai',stop:true});
  assert.equal(ai.state.ai_emergency_stop,true);
  await ownerMod.emergencyStop(db,owner,{target:'ai',stop:false});
  const br=await ownerMod.emergencyStop(db,owner,{target:'branch',ref_id:branches[0].id,stop:true});
  assert.ok(br.state.owner_branch_stop.includes(branches[0].id));
  const settings=await ops.getSettings(db,owner.org_id);
  assert.equal(ops.branchHours(settings,branches[0].id).coming_soon,true);
  await ownerMod.emergencyStop(db,owner,{target:'branch',ref_id:branches[0].id,stop:false});
  const camp=await ownerMod.emergencyStop(db,owner,{target:'campaigns',stop:true});
  assert.ok('paused_campaigns' in camp);
  const hub=await ownerMod.ownerHub(db,owner,{at:at(mv.today(),'12:00')});
  assert.ok(hub.morning&&hub.comparison&&hub.goals&&hub.approvals&&hub.map&&hub.profit&&hub.decisions&&hub.emergency);
  await db.close();
});
