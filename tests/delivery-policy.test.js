'use strict';
const test=require('node:test'); const assert=require('node:assert');
const { openDb }=require('../src/db'); const { seed, ensureDeliveryPolicy }=require('../src/seed');
const { login }=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const growth=require('../src/growth');
const platform=require('../src/platform'); const modern=require('../src/modern');

async function fixture(){
  const db=openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const products=await mv.listProducts(db,owner);
  return { db,owner,branches:owner.branches,byName:n=>products.find(p=>p.name===n) };
}

test('approved delivery policy seeded once; admin edits win afterwards',async()=>{
  const {db,owner}=await fixture();
  const s=await ops.getSettings(db,owner.org_id);
  assert.equal(s.delivery_approved,'1'); assert.equal(s.delivery_near_free,'1');
  assert.equal(s.delivery_fee_default,'10'); assert.equal(s.delivery_min_order,'0');
  assert.equal(s.delivery_free_over,'50'); assert.equal(s.delivery_near_minutes,'5');
  const cat=await ops.storeCatalog(db);
  assert.equal(cat.delivery.approved,true); assert.equal(cat.delivery.near_free,true);
  assert.match(cat.delivery.policy_label,/معتمدة من أبو مانع/);
  assert.doesNotMatch(cat.delivery.policy_label,/افتراضية غير معتمدة/);
  assert.deepEqual(cat.delivery.zones.map(z=>z.fee),[0,10]);
  const ready=await platform.readiness(db,owner,{});
  const item=ready.items.find(i=>i.key==='delivery_approved');
  assert.equal(item.done,true); assert.match(item.detail,/مجاني للقريب ضمن 5 دقائق/);
  assert.match(item.detail,/50 ر\.س فأكثر/);
  // Admin correction after the one-time seed is never overwritten.
  await ops.setSettings(db,owner,{delivery_fee_default:'12'});
  assert.equal(await ensureDeliveryPolicy(db,owner.org_id),false);
  assert.equal((await ops.getSettings(db,owner.org_id)).delivery_fee_default,'12');
  await db.close();
});

test('three cases + exactly 50: near free, >=50 free, far under 50 = 10, no minimum',async()=>{
  const {db,owner,branches,byName}=await fixture();
  await ops.setSettings(db,owner,{whatsapp_number:'966500000000'});
  const branch=branches[0]; // الفاخرية 26.07635,43.97828
  const order=(items,extra={})=>ops.createOrder(db,{branch_id:branch.id,
    customer_name:'عميل',customer_phone:'0500000020',fulfillment:'delivery',
    customer_address:'حي في عنيزة',items,...extra});
  // Near by choice, tiny order (10 SAR) — free, supervisor confirms proximity.
  const near=await order([{product_id:byName('كبة').id,qty:5}],{delivery_near:true});
  assert.equal(near.subtotal_sar,10); assert.equal(near.delivery_fee,0);
  assert.equal(near.total_sar,10); assert.equal(near.delivery_needs_confirmation,1);
  assert.match(near.delivery_fee_reason,/قريب ضمن 5 دقائق/);
  // Near by coordinates (~0.5 km from branch), under 50 — free, no confirmation.
  const nearCoords=await order([{product_id:byName('بوكس ورق عنب 20 حبة').id,qty:1}],
    {customer_lat:26.0800,customer_lng:43.9800});
  assert.equal(nearCoords.delivery_fee,0); assert.equal(nearCoords.delivery_needs_confirmation,0);
  assert.ok(nearCoords.delivery_eta_minutes<=5);
  assert.match(nearCoords.delivery_fee_reason,/قريب من الفرع المنفذ تقديرياً/);
  // Exactly 50 SAR, far — free anywhere in Unaizah.
  const fifty=await order([{product_id:byName('بوكس ورق عنب 40 حبة').id,qty:1},
    {product_id:byName('فتة درة العنب صغير').id,qty:1}],{delivery_near:false});
  assert.equal(fifty.subtotal_sar,50); assert.equal(fifty.delivery_fee,0);
  assert.equal(fifty.total_sar,50); assert.match(fifty.delivery_fee_reason,/50 ر\.س فأكثر/);
  // 49 SAR far by coordinates (Qadisiyah area from Fakhriyah branch) — 10 SAR.
  const far=await order([{product_id:byName('بوكس ورق عنب 40 حبة').id,qty:1},
    {product_id:byName('ورق عنب كلاسيك').id,qty:9}],
    {customer_lat:26.1059745,customer_lng:44.0030316});
  assert.equal(far.subtotal_sar,49); assert.equal(far.delivery_fee,10);
  assert.equal(far.total_sar,59); assert.ok(far.delivery_eta_minutes>5);
  assert.match(far.delivery_fee_reason,/أبعد من 5 دقائق/);
  // Unknown proximity under 50 — 10 SAR with the reason shown, no minimum block.
  const unknown=await order([{product_id:byName('كبة').id,qty:5}]);
  assert.equal(unknown.delivery_fee,10); assert.equal(unknown.total_sar,20);
  assert.match(unknown.delivery_fee_reason,/لم يُؤكد أنك قريب/);
  // Pickup unchanged: no fee, no minimum.
  const pick=await ops.createOrder(db,{branch_id:branch.id,customer_name:'عميل',
    customer_phone:'0500000020',items:[{product_id:byName('كبة').id,qty:5}]});
  assert.equal(pick.fulfillment,'pickup'); assert.equal(pick.total_sar,10);
  // WhatsApp summary carries fee + reason.
  assert.match(near.whatsapp_link,/wa\.me/);
  assert.match(decodeURIComponent(near.whatsapp_link),/التوصيل: مجاني/);
  await db.close();
});

test('quote boundaries: 49.99 far, 50 free, near any amount, generic org stays labelled',async()=>{
  const approved={delivery_approved:'1',delivery_near_free:'1',delivery_near_minutes:'5',
    delivery_fee_default:'10',delivery_min_order:'0',delivery_free_over:'50'};
  assert.equal(growth.quoteDelivery(approved,{fulfillment:'delivery',subtotal:49.99,near:false}).fee,10);
  assert.equal(growth.quoteDelivery(approved,{fulfillment:'delivery',subtotal:50,near:false}).fee,0);
  assert.equal(growth.quoteDelivery(approved,{fulfillment:'delivery',subtotal:1,near:true}).fee,0);
  const generic=growth.deliveryConfig({});
  assert.equal(generic.approved,false);
  assert.match(generic.policy_label,/افتراضية قابلة للتعديل/);
  assert.equal(growth.quoteDelivery({},{fulfillment:'delivery',zone:'داخل عنيزة',subtotal:40}).fee,10);
});

test('WhatsApp conversation: near choice persists to confirmation with reason',async()=>{
  const {db}=await fixture();
  const phone='0500000021';
  let r=await modern.conversationTurn(db,{phone,name:'عميل واتساب',
    text:'أبي 20 ورق عنب كلاسيك توصيل أنا قريب ضمن 5 دقائق العنوان: حي الفاخرية'});
  assert.match(r.reply,/التوصيل: مجاني/);
  r=await modern.conversationTurn(db,{phone,text:'تأكيد'});
  assert.match(r.reply,/التوصيل مجاني/);
  assert.match(r.reply,/الإجمالي 20 ر\.س/);
  const o=await db.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT 1').get();
  assert.equal(o.delivery_fee,0); assert.equal(o.delivery_needs_confirmation,1);
  await db.close();
});
