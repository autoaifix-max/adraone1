'use strict';
const test=require('node:test'); const assert=require('node:assert');
const { openDb }=require('../src/db'); const { seed }=require('../src/seed');
const { login }=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const delivery=require('../src/delivery');
const authority=require('../src/authority');

async function fixture(){
  const db=openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const products=await mv.listProducts(db,owner);
  return {db,owner,branches:owner.branches,byName:n=>products.find(p=>p.name===n)};
}
test('AI authority: default proposals, max needs explicit confirm, hard limits, emergency stop, rollback',async()=>{
  const {db,owner,branches,byName}=await fixture();
  let state=await authority.authorityState(db,owner);
  assert.equal(state.level,'proposals','safe default');
  const prof=await delivery.createCourierProfile(db,owner,{name:'مندوب صلاحية',phone:'+966500000888',branch_ids:[branches[0].id]});
  const o=await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل',customer_phone:'0500000002',
    customer_neighborhood:'القادسية',customer_address:'شارع اختبار',fulfillment:'delivery',items:[{product_id:byName('كبة').id,qty:10}]});
  for(const s of ['confirmed','preparing','ready']) await ops.transitionOrder(db,owner,o.id,{status:s});
  let r=await authority.executeAiAction(db,owner,{kind:'assign_courier',payload:{order_id:o.id},reason:'اختبار'});
  assert.equal(r.executed,false,'max/limited does not run before admin enables');
  assert.ok(r.proposal_id);
  assert.equal((await ops.getOrder(db,o.id)).courier_profile_id,null);
  await assert.rejects(()=>authority.setAuthority(db,owner,{level:'max_auto'}),/تأكيداً صريحاً/);
  await assert.rejects(()=>ops.setSettings(db,owner,{ai_authority_level:'max_auto'}),/تأكيد صريح/);
  state=await authority.setAuthority(db,owner,{level:'max_auto',confirm:authority.CONFIRM_PHRASE,
    limits:{max_discount_percent:10,max_coupon_uses:5,max_transfer_qty:20,max_prep_qty:100}});
  assert.equal(state.level,'max_auto');
  for(const kind of authority.HARD_FORBIDDEN)
    await assert.rejects(()=>authority.executeAiAction(db,owner,{kind,payload:{}}),/حد صلب/,kind);
  await assert.rejects(()=>authority.executeAiAction(db,owner,{kind:'coupon',
    payload:{code:'TOOBIG',value:50,max_uses:5}}),/تجاوز الحد/);
  await assert.rejects(()=>authority.executeAiAction(db,owner,{kind:'transfer',
    payload:{from_branch_id:branches[0].id,to_branch_id:branches[1].id,product_id:byName('كبة').id,qty:99}}),/تجاوز الحد/);
  await assert.rejects(()=>authority.executeAiAction(db,owner,{kind:'assign_courier',payload:{}}),/بيانات ناقصة/);
  r=await authority.executeAiAction(db,owner,{kind:'assign_courier',payload:{order_id:o.id},
    reason:'مندوب متاح',source:'اختبار قبول'});
  assert.equal(r.executed,true);
  assert.equal((await ops.getOrder(db,o.id)).courier_profile_id,prof.id);
  const execs=await authority.listExecutions(db,owner);
  assert.equal(execs[0].reason,'مندوب متاح');
  const notifs=await delivery.listNotifications(db,owner);
  assert.ok(notifs.rows.some(n=>n.kind==='ai_executed'),'management notified after execution');
  await authority.rollbackExecution(db,owner,r.execution_id);
  assert.equal((await ops.getOrder(db,o.id)).courier_profile_id,null,'rollback unassigns');
  const wa=await authority.executeAiAction(db,owner,{kind:'whatsapp_confirmation',
    payload:{phone:'0500000002',text:'تأكيد طلبك'}});
  assert.equal(wa.result.sent,false,'no official WhatsApp = manual link only');
  assert.match(wa.result.whatsapp_link,/wa\.me/);
  await authority.emergencyStop(db,owner,true);
  await assert.rejects(()=>authority.executeAiAction(db,owner,{kind:'notify',payload:{title:'x'}}),/الإيقاف الطارئ/);
  await authority.emergencyStop(db,owner,false);
  await authority.setAuthority(db,owner,{level:'read_only'});
  r=await authority.executeAiAction(db,owner,{kind:'notify',payload:{title:'x'}});
  assert.equal(r.executed,false);
  await db.close();
});
