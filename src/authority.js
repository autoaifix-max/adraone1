'use strict';
/** AI authority levels (2026-12-20). Default: proposals with owner approval.
 * Max auto-execution only after the owner explicitly enables it in settings
 * with a typed confirmation. Hard limits apply at every level, including max:
 * no passwords/permissions, no deletes, no approved-close edits, no base
 * price changes, no payments, no mass campaigns, no exceeding configured
 * discount/transfer/prep/spend caps, no execution on missing/conflicting data.
 * Every auto execution is audited with reason + source, notifies management,
 * and can be rolled back where the action is reversible. Emergency stop
 * blocks all auto execution immediately. */
const { now } = require('./db');
const { audit } = require('./audit');
const ops = require('./ops');
const delivery = require('./delivery');
const growth = require('./growth');
const apps = require('./apps');
const mv = require('./movement');

const err=(m,c='VALIDATION')=>{const e=new Error(m);e.code=c;return e;};
const LEVELS={read_only:'قراءة فقط',proposals:'مقترحات باعتماد الإدارة',
  limited_auto:'تنفيذ تلقائي محدود',max_auto:'أقصى تنفيذ تلقائي'};
const HARD_FORBIDDEN=['password_change','permission_change','delete_data',
  'edit_approved_close','price_change','payment','mass_campaign','settings_change'];
const LIMITED_KINDS=['assign_courier','notify','report','reorder_reminder'];
const MAX_KINDS=[...LIMITED_KINDS,'reassign_branch','factory_order','prep_order',
  'coupon','whatsapp_confirmation','transfer'];
const CONFIRM_PHRASE='أفعّل أقصى تنفيذ';

async function authorityState(db,user){
  const s=await ops.getSettings(db,user.org_id);
  const level=LEVELS[s.ai_authority_level]?s.ai_authority_level:'proposals';
  return {level,level_ar:LEVELS[level],emergency_stop:s.ai_emergency_stop==='1',
    limits:{max_discount_percent:Number(s.ai_max_discount_percent||10),
      max_coupon_uses:Number(s.ai_max_coupon_uses||20),
      max_transfer_qty:Number(s.ai_max_transfer_qty||50),
      max_prep_qty:Number(s.ai_max_prep_qty||500),
      monthly_budget_sar:Number(s.ai_monthly_budget_sar||0)},
    hard_forbidden:HARD_FORBIDDEN,limited_kinds:LIMITED_KINDS,max_kinds:MAX_KINDS,
    confirm_phrase:CONFIRM_PHRASE,
    note:level==='max_auto'?'أقصى تنفيذ مفعّل بقرار الإدارة العليا ضمن الحدود الصلبة'
      :'الافتراضي الآمن: مقترحات باعتماد الإدارة حتى يفعّل أبو مانع الأقصى بنفسه'};
}
async function setAuthority(db,user,{level,confirm=null,limits={}}={}){
  if(user.role!=='owner') throw err('ضبط صلاحيات الذكاء للإدارة العليا فقط','FORBIDDEN');
  if(!LEVELS[level]) throw err('مستوى صلاحية غير معروف');
  if(level==='max_auto'&&confirm!==CONFIRM_PHRASE)
    throw err(`تفعيل أقصى تنفيذ يتطلب تأكيداً صريحاً بكتابة: ${CONFIRM_PHRASE}`);
  const patch={ai_authority_level:level};
  for(const [k,key] of [['max_discount_percent','ai_max_discount_percent'],
      ['max_coupon_uses','ai_max_coupon_uses'],['max_transfer_qty','ai_max_transfer_qty'],
      ['max_prep_qty','ai_max_prep_qty']])
    if(limits[k]!==undefined){ const v=Number(limits[k]);
      if(!Number.isFinite(v)||v<0) throw err('حد غير صالح: '+k); patch[key]=String(v); }
  // direct write: setSettings blocks max_auto so it can only be enabled here
  for(const [k,v] of Object.entries(patch))
    await db.prepare('INSERT INTO settings(org_id,key,value) VALUES(?,?,?) ON CONFLICT(org_id,key) DO UPDATE SET value=excluded.value')
      .run(user.org_id,k,v);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'ai.authority.set',
    details:{level,limits}});
  await delivery.notify(db,{orgId:user.org_id,userId:user.id,kind:'ai_authority',
    title:`صلاحية الذكاء الآن: ${LEVELS[level]}`,
    dedupe:`ai_authority:${level}:${Date.now()}`});
  return authorityState(db,user);
}
async function emergencyStop(db,user,stop=true){
  if(user.role!=='owner') throw err('الإيقاف الطارئ للإدارة العليا فقط','FORBIDDEN');
  await db.prepare('INSERT INTO settings(org_id,key,value) VALUES(?,?,?) ON CONFLICT(org_id,key) DO UPDATE SET value=excluded.value')
    .run(user.org_id,'ai_emergency_stop',stop?'1':'0');
  await audit(db,{orgId:user.org_id,userId:user.id,
    action:stop?'ai.emergency_stop.on':'ai.emergency_stop.off',details:{}});
  return authorityState(db,user);
}

function requireFields(payload,fields){
  for(const f of fields) if(payload[f]===undefined||payload[f]===null||payload[f]==='')
    throw err(`بيانات ناقصة لتنفيذ الذكاء: ${f} — لا تنفيذ عند نقص البيانات`);
}
async function doExecute(db,user,kind,p,state){
  const L=state.limits;
  if(kind==='assign_courier'){
    requireFields(p,['order_id']);
    const o=await db.prepare('SELECT * FROM orders WHERE id=? AND org_id=?').get(p.order_id,user.org_id);
    if(!o) throw err('طلب غير موجود — لا تنفيذ عند تعارض البيانات','NOT_FOUND');
    let target=p.courier_profile_id?{courier_profile_id:p.courier_profile_id}:p.courier_id;
    if(!target){ const sug=await delivery.assignmentSuggestion(db,user,o.id);
      target=sug.suggested_courier_profile_id?{courier_profile_id:sug.suggested_courier_profile_id}:sug.suggested_courier_id;
      if(!target) throw err('لا مندوب متاح مؤهل — لا تنفيذ'); }
    const r=await delivery.assignCourier(db,user,o.id,target);
    return {result:r,rollback:{kind:'assign_courier',order_id:o.id,
      courier_id:o.courier_id,courier_profile_id:o.courier_profile_id}};
  }
  if(kind==='reassign_branch'){
    requireFields(p,['order_id','to_branch_id']);
    const o=await db.prepare('SELECT * FROM orders WHERE id=? AND org_id=?').get(p.order_id,user.org_id);
    if(!o) throw err('طلب غير موجود','NOT_FOUND');
    if(!['new','confirmed'].includes(o.status)) throw err('لا يُنقل طلب بدأ تجهيزه — تعارض حالة');
    await db.prepare('UPDATE orders SET branch_id=?,updated_at=? WHERE id=?').run(p.to_branch_id,now(),o.id);
    await db.prepare('INSERT INTO order_events(order_id,actor_id,actor_label,from_status,to_status,note,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(o.id,user.id,'ذكاء أدرى',o.status,o.status,`نُقل تنفيذ الطلب إلى فرع ${p.to_branch_id} بتنفيذ تلقائي ضمن الصلاحية`,now());
    return {result:{order_code:o.code,to_branch_id:p.to_branch_id},
      rollback:{kind:'reassign_branch',order_id:o.id,from_branch_id:o.branch_id}};
  }
  if(kind==='factory_order'){
    requireFields(p,['branch_id','items']);
    const total=p.items.reduce((a,i)=>a+Number(i.qty||0),0);
    if(total>L.max_prep_qty) throw err(`كمية طلب المعمل ${total} تتجاوز الحد المضبوط ${L.max_prep_qty}`);
    const fo=await apps.createFactoryOrder(db,user,{branch_id:p.branch_id,items:p.items,
      note:'تنفيذ تلقائي ذكاء ضمن الصلاحية',needed_date:p.needed_date||null});
    return {result:{factory_order_code:fo.code,id:fo.id},
      rollback:{kind:'factory_order',id:fo.id}};
  }
  if(kind==='prep_order'){
    const smart=require('./smart');
    const date=p.target_date||mv.addDays(mv.today(),1);
    const prep=await smart.generatePrepOrder(db,user,{target_date:date});
    const total=(prep.lines||[]).reduce((a,l)=>a+Number(l.suggested_qty||0),0);
    if(total>L.max_prep_qty) throw err(`كمية تجهيز الغد ${total} تتجاوز الحد المضبوط ${L.max_prep_qty} — بقيت مسودة بلا اعتماد`);
    const approved=await smart.approvePrepOrder(db,user,date);
    return {result:{prep_date:date,total_qty:total,status:approved.status},
      rollback:{kind:'prep_order',target_date:date,note:'اعتماد التجهيز لا يُلغى تلقائياً؛ عدّله من قسم الذكاء'}};
  }
  if(kind==='coupon'){
    requireFields(p,['code','value']);
    const kindC=p.coupon_kind||'percent';
    if(kindC==='percent'&&Number(p.value)>L.max_discount_percent)
      throw err(`خصم ${p.value}% يتجاوز الحد المضبوط ${L.max_discount_percent}%`);
    const uses=p.max_uses===undefined?L.max_coupon_uses:Number(p.max_uses);
    if(uses>L.max_coupon_uses) throw err(`حد استخدام الكوبون ${uses} يتجاوز الحد المضبوط ${L.max_coupon_uses}`);
    const c=await growth.createCoupon(db,user,{code:p.code,kind:kindC,value:p.value,
      min_subtotal:p.min_subtotal||0,max_uses:uses,expires_at:p.expires_at||null,
      name:p.name||'كوبون ذكاء ضمن الصلاحية'});
    return {result:{coupon_code:c.code,id:c.id},rollback:{kind:'coupon',id:c.id}};
  }
  if(kind==='transfer'){
    requireFields(p,['from_branch_id','to_branch_id','product_id','qty']);
    if(Number(p.qty)>L.max_transfer_qty)
      throw err(`كمية التحويل ${p.qty} تتجاوز الحد المضبوط ${L.max_transfer_qty}`);
    const t=await mv.createTransfer(db,user,{from_branch_id:p.from_branch_id,
      to_branch_id:p.to_branch_id,product_id:p.product_id,qty:p.qty,
      note:'تنفيذ تلقائي ذكاء ضمن الصلاحية'});
    return {result:{transfer_code:t.code},rollback:{kind:'transfer',note:'التحويل بانتظار تأكيد المستلم؛ إلغاؤه يدوياً قبل التأكيد'}};
  }
  if(kind==='whatsapp_confirmation'){
    requireFields(p,['phone','text']);
    const st=ops.whatsappStatus();
    if(st.live_activation){
      const sent=await ops.whatsappSend(db,{orgId:user.org_id,phone:p.phone,text:p.text});
      return {result:{sent:!!sent.sent,via:'whatsapp_business'},rollback:null};
    }
    return {result:{sent:false,via:'manual_link',whatsapp_link:ops.waLink(p.phone,p.text),
      note:'WhatsApp Business غير مفعل فعلاً؛ رابط يدوي فقط، لم يُرسل شيء'},rollback:null};
  }
  if(kind==='notify'||kind==='reorder_reminder'||kind==='report'){
    const title=p.title||(kind==='report'?'تقرير ذكاء مجدول':'تنبيه ذكاء');
    await delivery.notify(db,{orgId:user.org_id,userId:user.id,branchId:p.branch_id||null,
      orderId:p.order_id||null,kind:'ai_'+kind,title,body:p.body||p.text||null,
      dedupe:`ai_${kind}:${Date.now()}:${Math.random()}`});
    return {result:{notified:true,title},rollback:null};
  }
  throw err('نوع إجراء ذكاء غير معروف: '+kind);
}

async function executeAiAction(db,user,{kind,payload={},reason=null,source=null}={}){
  if(user.role!=='owner') throw err('تنفيذ إجراءات الذكاء بسياق الإدارة العليا فقط','FORBIDDEN');
  if(!kind) throw err('نوع الإجراء مطلوب');
  if(HARD_FORBIDDEN.includes(kind))
    throw err(`حد صلب: «${kind}» ممنوع على الذكاء حتى في أقصى تنفيذ`);
  const state=await authorityState(db,user);
  if(state.emergency_stop) throw err('الإيقاف الطارئ مفعّل — تنفيذ الذكاء متوقف فوراً');
  const allowed=state.level==='max_auto'?MAX_KINDS
    :state.level==='limited_auto'?LIMITED_KINDS:[];
  if(!allowed.includes(kind)){
    if(state.level==='read_only')
      return {executed:false,level:state.level,note:'قراءة فقط — لم يُنفذ ولم يُقترح شيء'};
    const smart=require('./smart');
    const proposal=await smart.createProposal(db,user,{kind,title:`مقترح ذكاء: ${kind}`,
      payload:{...payload,ai_reason:reason,ai_source:source},branch_id:payload.branch_id||null});
    return {executed:false,level:state.level,proposal_id:proposal.id,
      note:'لم يُنفذ تلقائياً؛ أُنشئ مقترح بانتظار اعتماد الإدارة'};
  }
  const {result,rollback}=await doExecute(db,user,kind,payload,state);
  const r=await db.prepare(`INSERT INTO ai_executions(org_id,kind,payload_json,result_json,rollback_json,status,reason,source,created_by,created_at)
    VALUES(?,?,?,?,?,'executed',?,?,?,?)`).run(user.org_id,kind,JSON.stringify(payload),
    JSON.stringify(result),rollback?JSON.stringify(rollback):null,reason,source,user.id,now());
  const id=Number(r.lastInsertRowid);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'ai.auto_execute',
    entity:`ai_execution:${id}`,details:{kind,level:state.level,reason,source,result}});
  await delivery.notify(db,{orgId:user.org_id,userId:user.id,kind:'ai_executed',
    title:`نفّذ الذكاء تلقائياً: ${kind}`,body:reason||null,
    dedupe:`ai_executed:${id}`});
  return {executed:true,level:state.level,execution_id:id,kind,result,
    rollback_available:!!rollback};
}
async function listExecutions(db,user){
  if(user.role!=='owner') throw err('سجل تنفيذ الذكاء للإدارة العليا فقط','FORBIDDEN');
  const rows=await db.prepare('SELECT * FROM ai_executions WHERE org_id=? ORDER BY id DESC LIMIT 100').all(user.org_id);
  return rows.map(r=>({...r,payload:JSON.parse(r.payload_json||'{}'),
    result:JSON.parse(r.result_json||'null')}));
}
async function rollbackExecution(db,user,id){
  if(user.role!=='owner') throw err('تراجع تنفيذ الذكاء للإدارة العليا فقط','FORBIDDEN');
  const r=await db.prepare('SELECT * FROM ai_executions WHERE id=? AND org_id=?').get(id,user.org_id);
  if(!r) throw err('تنفيذ غير موجود','NOT_FOUND');
  if(r.status==='rolled_back') throw err('تم التراجع سابقاً');
  const rb=r.rollback_json?JSON.parse(r.rollback_json):null;
  if(!rb) throw err('هذا التنفيذ لا تراجع آلي له');
  if(rb.kind==='assign_courier'){
    await db.prepare('UPDATE orders SET courier_id=?,courier_profile_id=?,updated_at=? WHERE id=?')
      .run(rb.courier_id||null,rb.courier_profile_id||null,now(),rb.order_id);
  } else if(rb.kind==='reassign_branch'){
    await db.prepare('UPDATE orders SET branch_id=?,updated_at=? WHERE id=?')
      .run(rb.from_branch_id,now(),rb.order_id);
  } else if(rb.kind==='coupon'){
    await db.prepare('UPDATE coupons SET active=0 WHERE id=?').run(rb.id);
  } else if(rb.kind==='factory_order'){
    await db.prepare("UPDATE factory_orders SET status='cancelled',updated_at=? WHERE id=? AND status='requested'")
      .run(now(),rb.id);
  } else throw err(rb.note||'التراجع اليدوي بيد الإدارة لهذا النوع');
  await db.prepare("UPDATE ai_executions SET status='rolled_back',rolled_back_at=? WHERE id=?").run(now(),id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'ai.auto_execute.rollback',
    entity:`ai_execution:${id}`,details:{kind:r.kind}});
  return {ok:true,execution_id:Number(id),status:'rolled_back'};
}
module.exports={LEVELS,HARD_FORBIDDEN,LIMITED_KINDS,MAX_KINDS,CONFIRM_PHRASE,
  authorityState,setAuthority,emergencyStop,executeAiAction,listExecutions,rollbackExecution};
