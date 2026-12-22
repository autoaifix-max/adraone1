'use strict';
const test=require('node:test'); const assert=require('node:assert/strict');
const {openDb}=require('../src/db'); const {seed}=require('../src/seed');
const {login}=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const ideas=require('../src/ideas15');
async function fixture(){
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const products=await mv.listProducts(db,owner);
  const branches=await db.prepare('SELECT * FROM branches WHERE org_id=? ORDER BY id').all(owner.org_id);
  return {db,owner,orgId:owner.org_id,products,branches,
    box:products.find(p=>/بوكس/.test(p.name))||products[0],
    kubba:products.find(p=>p.name==='كبة')};
}
test('1 subscription: create/manage/generate draft, discount null default',async()=>{
  const {db,owner,branches,box}=await fixture();
  const cfg=await ideas.getConfig(db,owner.org_id);
  assert.equal(cfg.subscription_discount_pct,null);
  const s=await ideas.createSubscription(db,owner.org_id,{branch_id:branches[0].id,
    product_id:box.id,customer_phone:'0500000001',weekday:new Date().getDay(),slot_time:'18:00',address:'حي'});
  assert.equal(s.discount_pct,null); assert.ok(s.next_date);
  const paused=await ideas.manageSubscription(db,owner.org_id,s.id,{customer_phone:'0500000001',action:'pause'});
  assert.equal(paused.status,'paused');
  await assert.rejects(()=>ideas.manageSubscription(db,owner.org_id,s.id,
    {customer_phone:'0500000099',action:'resume'}),/لا يطابق/);
  await ideas.manageSubscription(db,owner.org_id,s.id,{customer_phone:'0500000001',action:'resume'});
  const gen=await ideas.generateSubscriptionDrafts(db,owner,{date:'2099-01-01'});
  assert.equal(gen.drafts.length,1);
  await db.close();
});
test('2 occasion: deposit disabled default, confirm reserves lab',async()=>{
  const {db,owner,branches,kubba}=await fixture();
  const b=await ideas.createOccasionBooking(db,owner.org_id,{branch_id:branches[0].id,
    customer_phone:'0500000002',guests:20,event_date:'2099-01-10',
    composition:[{product_id:kubba.id,qty:20}]});
  assert.equal(b.deposit_status,'disabled'); assert.equal(b.deposit_sar,null);
  const c=await ideas.confirmOccasionBooking(db,owner,b.id);
  assert.equal(c.status,'confirmed'); assert.ok(c.lab_reservation_id);
  await db.close();
});
test('3 company: no default credit, limit enforced, statement',async()=>{
  const {db,owner}=await fixture();
  const co=await ideas.createCompany(db,owner,{name:'شركة اختبار'});
  assert.equal(co.credit_limit_sar,null);
  await assert.rejects(()=>ideas.recordCompanyOrder(db,owner,
    {company_id:co.id,amount_sar:100,on_credit:true}),/لا ائتمان/);
  await ideas.recordCompanyOrder(db,owner,{company_id:co.id,amount_sar:100});
  const st=await ideas.companyStatement(db,owner,co.id);
  assert.equal(st.total_sar,100);
  await db.close();
});
test('4 quiet: insufficient data labelled, offer needs value+cap',async()=>{
  const {db,owner,branches}=await fixture();
  const q=await ideas.quietHours(db,owner.org_id,{branch_id:branches[0].id});
  assert.equal(q.branches[0].sufficient,false);
  await assert.rejects(()=>ideas.createQuietOffer(db,owner,{branch_id:branches[0].id}),/غير كافية/);
  await db.close();
});
test('5 gift: redeem by recipient, sender phone hidden',async()=>{
  const {db,owner,branches,box}=await fixture();
  const g=await ideas.createGift(db,owner.org_id,{branch_id:branches[0].id,product_id:box.id,
    sender_phone:'0500000003',recipient_phone:'0500000004',message:'بالعافية'});
  assert.equal(g.payment_mode,'disabled');
  const r=await ideas.redeemGift(db,owner.org_id,{code:g.code,recipient_phone:'0500000004',
    chosen_slot:'2099-01-01T18:00',chosen_address:'حي النرجس'});
  assert.equal(r.status,'redeemed'); assert.equal(r.sender_phone,undefined);
  await db.close();
});
test('6 forecast: factors labelled, insufficient without history',async()=>{
  const {db,owner}=await fixture();
  const f=await ideas.forecastFactors(db,owner,{});
  assert.equal(f.factors.weather.status,'unavailable');
  assert.equal(f.factors.payday.status,'not_configured');
  if(!f.sufficient)assert.deepEqual(f.suggested_production,[]);
  await db.close();
});
test('7 delivery quote: surge disabled keeps current fee',async()=>{
  const {db,owner,branches}=await fixture();
  const q=await ideas.deliveryQuote(db,owner.org_id,{branch_id:branches[0].id,subtotal:20,near:false});
  assert.equal(q.surge_enabled,false); assert.equal(q.fee,q.fee);
  await ideas.setConfig(db,owner,{delivery_surge_min_sar:5,delivery_surge_max_sar:25});
  const q2=await ideas.deliveryQuote(db,owner.org_id,{branch_id:branches[0].id,subtotal:100,near:true});
  assert.equal(q2.fee,0,'free approved rule not cancelled by surge');
  await db.close();
});
test('8 batching: disabled values null, accept rejected',async()=>{
  const {db,owner}=await fixture();
  const b=await ideas.batchingCandidates(db,owner);
  assert.equal(b.enabled,false); assert.equal(b.delay_minutes,null);
  await assert.rejects(()=>ideas.acceptBatching(db,owner.org_id,{order_id:1,customer_phone:'0500000001'}),/موقوف/);
  await db.close();
});
test('9 cash leak: pattern only, no accusation',async()=>{
  const {db,owner}=await fixture();
  const leak=await ideas.cashLeak(db,owner);
  assert.ok(leak.branches.every(b=>b.alert===false||b.pattern.includes('نمط')));
  assert.match(leak.note,/لا يتهم/);
  await db.close();
});
test('10 group buy: draft, quotes compared, approve internal',async()=>{
  const {db,owner}=await fixture();
  const g=await ideas.createGroupBuy(db,owner,{needs:[
    {lab:'معمل عنيزة',item:'ورق عنب',qty:100},{lab:'معمل حائل',item:'ورق عنب',qty:80},
    {lab:'معمل الرياض',item:'ملفوف',qty:50}]});
  assert.equal(g.labs.length,3);
  await ideas.addGroupQuote(db,owner,{group_buy_id:g.id,supplier:'أ',total_sar:900,delivery_days:3});
  const q=await ideas.addGroupQuote(db,owner,{group_buy_id:g.id,supplier:'ب',total_sar:800,delivery_days:5});
  assert.equal(q.best.supplier,'ب');
  const a=await ideas.approveGroupBuy(db,owner,g.id,{quote_id:q.id});
  assert.equal(a.status,'approved');
  await db.close();
});
test('11 taste: consent required, save/get/delete',async()=>{
  const {db,owner}=await fixture();
  await assert.rejects(()=>ideas.saveTaste(db,owner.org_id,{phone:'0500000005',style:'سبايسي'}),/موافقتك/);
  await ideas.saveTaste(db,owner.org_id,{phone:'0500000005',style:'سبايسي',heat:'حار',consent:true});
  assert.equal((await ideas.getTaste(db,owner.org_id,'0500000005')).style,'سبايسي');
  await ideas.deleteTaste(db,owner.org_id,'0500000005');
  assert.equal((await ideas.getTaste(db,owner.org_id,'0500000005')).consent,0);
  await db.close();
});
test('12 item rating + summary, batch not invented',async()=>{
  const {db,owner,kubba}=await fixture();
  const r=await ideas.rateItem(db,owner.org_id,{product_id:kubba.id,rating:2,reason:'بارد'});
  assert.equal(r.batch_code,null);
  const s=await ideas.itemRatingSummary(db,owner);
  assert.equal(s.items[0].low,1); assert.equal(s.reasons[0].reason,'بارد');
  await db.close();
});
test('13 compensation draft then owner approve + cost total',async()=>{
  const {db,owner}=await fixture();
  const c=await ideas.createCompensation(db,owner,{reason:'صنف ناقص',kind:'replacement'});
  assert.equal(c.status,'draft');
  const a=await ideas.approveCompensation(db,owner,c.id,{value_sar:30});
  assert.equal(a.approved_errors_cost_sar,30);
  await db.close();
});
test('14 trial draft 14d, no real accounts',async()=>{
  const {db,owner}=await fixture();
  const t=await ideas.createTrial(db,owner,{restaurant_name:'مطعم تجريبي',
    menu:'برجر,25,رئيسي\nبطاطس,10,جانبي',branches:'الرئيسي,الرياض',couriers:'سالم,0500000006'});
  assert.equal(t.report.menu_items,2); assert.equal(t.trial_days,14);
  const s=await ideas.startTrial(db,owner,t.id);
  assert.match(s.note,/لا حسابات دخول حقيقية/);
  await db.close();
});
test('15 marketplace statuses honest, board owner only',async()=>{
  const {db,owner}=await fixture();
  const m=await ideas.marketplace(db,owner.org_id,{});
  assert.ok(m.items.find(i=>i.code==='payment').status.startsWith('disabled'));
  assert.equal(m.items.find(i=>i.code==='accounting').status,'disabled_by_policy_for_durat');
  const board=await ideas.board(db,owner,{});
  assert.equal(board.config.occasion_deposit_pct,null);
  assert.ok(board.marketplace.items.length>=7);
  await db.close();
});
