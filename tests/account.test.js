'use strict';
const test=require('node:test'); const assert=require('node:assert/strict');
const {openDb}=require('../src/db'); const {seed}=require('../src/seed');
const ops=require('../src/ops'); const growth=require('../src/growth');

test('account: profile isolation, orders list, otp honestly disabled, scheduled manage, privacy',async()=>{
  const db=openDb(':memory:'); await seed(db,process.env,{enforceWorkHours:false});
  const cat=await ops.storeCatalog(db);
  const branch=cat.branches[0];
  const box=cat.products.find(p=>p.name==='بوكس اللمة المشكل');
  const order=await ops.createOrder(db,{branch_id:branch.id,customer_name:'عميل أ',
    customer_phone:'0500000001',fulfillment:'pickup',items:[{product_id:box.id,qty:1}]});
  const other=await ops.createOrder(db,{branch_id:branch.id,customer_name:'عميل ب',
    customer_phone:'0500000002',fulfillment:'pickup',items:[{product_id:box.id,qty:2}]});
  // Isolation: wrong phone/token never returns the other customer's data.
  await assert.rejects(()=>growth.customerProfile(db,1,'0500000002',order.tracking_token),/تحقق غير صالح/);
  const profile=await growth.customerProfile(db,1,'0500000001',order.tracking_token);
  assert.equal(profile.orders.length,1);
  assert.equal(profile.orders[0].code,order.code);
  assert.ok(!profile.orders.some(o=>o.code===other.code));
  // OTP: no channel active -> never sent, no fake code.
  const otp=await growth.requestOtp(db,1,'0500000001',{});
  assert.equal(otp.enabled,false); assert.equal(otp.sent,false);
  // Scheduled manage: only with the order's own token, before preparation.
  await assert.rejects(()=>growth.manageScheduledOrder(db,1,
    {code:order.code,token:'wrong',action:'cancel'}),/تحقق غير صالح/);
  const slot=new Date(Date.now()+864e5).toISOString();
  const moved=await growth.manageScheduledOrder(db,1,
    {code:order.code,token:order.tracking_token,action:'reschedule',scheduled_slot:slot});
  assert.equal(moved.scheduled_slot,slot);
  const cancelled=await growth.manageScheduledOrder(db,1,
    {code:order.code,token:order.tracking_token,action:'cancel'});
  assert.equal(cancelled.status,'cancelled');
  // Privacy export/rename/delete for the proven customer only.
  const exp=await growth.customerPrivacy(db,1,{phone:'0500000001',token:order.tracking_token,action:'export'});
  assert.equal(exp.profile.phone.endsWith('500000001'),true);
  const renamed=await growth.customerPrivacy(db,1,{phone:'0500000001',token:order.tracking_token,action:'rename',name:'أبو فهد'});
  assert.equal(renamed.name,'أبو فهد');
  const del=await growth.customerPrivacy(db,1,{phone:'0500000001',token:order.tracking_token,action:'delete'});
  assert.equal(del.deleted,true);
  await db.close();
});
