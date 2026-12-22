'use strict';
/** ADRA modern-domain batch (owner: «نفذها كلها», 2026-12-20).
 * WhatsApp/phone conversation ordering, KDS, recipe inventory, smart
 * labor, agent API, dynamic offers, unified customer, realtime ops and
 * optional integrations. External channels stay inactive/simulated until
 * owner credentials + explicit enablement; no invented data; org-scoped;
 * Durat Alenab is never linked to Sahl/accounting/delivery integrations. */
const crypto = require('node:crypto');
const { now } = require('./db');
const { audit } = require('./audit');
const { allowedBranchIds, assertBranchAccess } = require('./auth');
const ops = require('./ops');
const growth = require('./growth');
const delivery = require('./delivery');
const mv = require('./movement');
const platform = require('./platform');

const err=(m,code='VALIDATION')=>{const e=new Error(m);e.code=code;return e;};
const clean=(s,max=300)=>String(s||'').replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim().slice(0,max);
const r2=n=>Math.round((Number(n)||0)*100)/100;
const norm=s=>String(s||'').toLowerCase().replace(/[٠-٩]/g,d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d))
  .replace(/[إأآ]/g,'ا').replace(/ة/g,'ه').replace(/ى/g,'ي').replace(/[ً-ٰٟ]/g,'')
  .replace(/[^\p{L}\p{N}\s]/gu,' ').replace(/\s+/g,' ').trim();
const phoneNorm=p=>{let d=String(p||'').replace(/\D/g,'');if(d.startsWith('00'))d=d.slice(2);
  if(d.startsWith('0'))d='966'+d.slice(1);return d;};
const jsonParse=(s,f)=>{try{return JSON.parse(s||'');}catch(e){return f;}};
function assertOwner(user){if(user.role!=='owner')throw err('للإدارة العليا فقط','FORBIDDEN');}
function assertManager(user){if(!['owner','branch_manager','branch_supervisor','lab_manager','purchasing_manager'].includes(user.role))
  throw err('للمدير أو المشرف أو الإدارة العليا فقط','FORBIDDEN');}
function assertOps(user){if(!['owner','branch_manager','branch_supervisor','order_receiver'].includes(user.role))
  throw err('لا صلاحية تشغيل لهذا الإجراء','FORBIDDEN');}
const NUM_WORDS={'واحد':1,'واحده':1,'حبه':1,'اثنين':2,'اثنتين':2,'حبتين':2,'ثلاث':3,'ثلاثه':3,'اربع':4,'اربعه':4,
 'خمس':5,'خمسه':5,'ست':6,'سته':6,'سبع':7,'سبعه':7,'ثمان':8,'ثمانيه':8,'تسع':9,'تسعه':9,'عشر':10,'عشره':10,
 'عشرين':20,'ثلاثين':30,'اربعين':40,'خمسين':50,'ستين':60,'سبعين':70,'ثمانين':80,'تسعين':90,'ميه':100,'مائه':100};

/* ---------- 1) WhatsApp conversation + 2) phone agent core ---------- */
function parseCartText(text,products){
  const t=' '+norm(text)+' ';const found=[];
  const sorted=[...products].sort((a,b)=>norm(b.name).length-norm(a.name).length);
  let masked=t;
  for(const p of sorted){
    const name=norm(p.name);if(!name)continue;
    let idx=masked.indexOf(name);
    if(idx<0){ // partial: all significant words present
      const words=name.split(' ').filter(w=>w.length>2);
      if(words.length>1&&words.every(w=>masked.includes(w)))idx=masked.indexOf(words[0]);else continue;
    }
    const before=masked.slice(Math.max(0,idx-28),idx),after=masked.slice(idx+name.length,idx+name.length+28);
    let qty=null;
    const bm=before.match(/(\d+(?:\.\d+)?)\s*(?:حبه|حبات|قطعه|قطع|وجبه|وجبات|كوب|اكواب)?\s*$/);
    const am=after.match(/^\s*(?:عدد|كميه)?\s*(\d+(?:\.\d+)?)/);
    if(bm)qty=Number(bm[1]);else if(am)qty=Number(am[1]);
    else for(const [w,n] of Object.entries(NUM_WORDS))
      if(before.includes(' '+w+' ')||after.startsWith(' '+w+' ')||after.startsWith(' '+w)){qty=n;break;}
    if(qty===null)qty=p.min_qty||1;
    found.push({product_id:p.id,name:p.name,unit:p.unit,qty,price:p.reference_price});
    masked=masked.replace(name,' '.repeat(name.length));
  }
  return found;
}
async function conversationOrg(db,slug){
  const org=await ops.orgBySlug(db,slug||null);
  if(!org)throw err('مطعم غير موجود','NOT_FOUND');return org;
}
async function getSession(db,orgId,channel,phone){
  let s=await db.prepare('SELECT * FROM conversation_sessions WHERE org_id=? AND channel=? AND phone=?').get(orgId,channel,phone);
  if(!s){const branch=await db.prepare('SELECT id FROM branches WHERE org_id=? ORDER BY id LIMIT 1').get(orgId);
    const id=Number((await db.prepare(`INSERT INTO conversation_sessions(org_id,channel,phone,branch_id,created_at,updated_at)
      VALUES(?,?,?,?,?,?)`).run(orgId,channel,phone,branch?.id||null,now(),now())).lastInsertRowid);
    s=await db.prepare('SELECT * FROM conversation_sessions WHERE id=?').get(id);}
  return s;
}
function cartSummary(cart,settings,fulfillment='pickup',near=null){
  if(!cart.length)return 'سلتك فارغة.';
  const lines=cart.map(i=>`- ${i.name}: ${i.qty} ${i.unit}${i.price!=null?` × ${i.price} = ${r2(i.qty*i.price)} ر.س`:' (السعر يُؤكد عند التأكيد)'}`);
  const subtotal=r2(cart.reduce((s,i)=>s+(i.price==null?0:i.qty*i.price),0));
  const q=growth.quoteDelivery(settings,{fulfillment,subtotal,near});
  const feeLine=fulfillment==='delivery'
    ?`\nالتوصيل: ${q.fee===0?'مجاني':q.fee+' ر.س'} — ${q.reason}\nالإجمالي المعروف مع التوصيل: ${r2(subtotal+q.fee)} ر.س`
    :'';
  return `سلتك:\n${lines.join('\n')}\nالمجموع المعروف: ${subtotal} ر.س${cart.some(i=>i.price==null)?' + أصناف بلا سعر مؤكد':''}${feeLine}`;
}
async function transcribeAudio(audioBase64,mime,env,fetchImpl){
  const base=env.ADRA_STT_BASE_URL,key=env.ADRA_STT_API_KEY,model=env.ADRA_STT_MODEL;
  if(!base||!key||!model)return null;
  const buf=Buffer.from(String(audioBase64||''),'base64');
  if(!buf.length||buf.length>8*1024*1024)throw err('ملف الصوت فارغ أو كبير');
  const form=new FormData();
  form.append('file',new Blob([buf],{type:mime||'audio/ogg'}),'voice.ogg');
  form.append('model',model);form.append('language','ar');
  const res=await fetchImpl(`${base.replace(/\/$/,'')}/audio/transcriptions`,{method:'POST',
    headers:{Authorization:`Bearer ${key}`},body:form});
  const data=await res.json().catch(()=>({}));
  if(!res.ok)throw err(`مزود تفريغ الصوت رد ${res.status}`,'STT_PROVIDER');
  return clean(data.text,2000);
}
async function conversationTurn(db,{restaurant_slug=null,channel='whatsapp',phone,name=null,text='',
    transcript=null,audio_base64=null,audio_mime=null,audio_pending=false,branch_id=null,simulate=true,at=null,provider_id=null}={},
    {env=process.env,fetchImpl=globalThis.fetch}={}){
  const org=await conversationOrg(db,restaurant_slug);
  const settings=await ops.getSettings(db,org.id);
  const ph=phoneNorm(phone);if(ph.length<9)throw err('رقم جوال العميل مطلوب');
  let input=clean(transcript||text,2000),voiceNote=null;
  if(!input&&(audio_base64||audio_pending)){
    // WhatsApp voice note path (prepared 2026-12-22): once server STT
    // (ADRA_STT_*) and official WhatsApp are activated, the transcript
    // flows into this same conversation parser and cart. Until then the
    // reply is honest and nothing is sent (delivery gating below).
    if(audio_base64)input=await transcribeAudio(audio_base64,audio_mime,env,fetchImpl);
    if(!input)voiceNote='وصلت ملاحظتك الصوتية لكن تفريغها غير مفعّل بعد: يلزم تفعيل واتساب الرسمي ومزود تفريغ صوتي في الخادم.';
  }
  if(!input&&!voiceNote)throw err('رسالة المحادثة فارغة');
  const s=await getSession(db,org.id,channel,ph);
  let cart=jsonParse(s.cart_json,[]),state=s.state,misses=s.misses||0;
  let customerName=name||s.customer_name,address=s.customer_address,fulfillment=s.fulfillment||'pickup';
  let deliveryNear=s.delivery_near===null||s.delivery_near===undefined?null:Number(s.delivery_near)===1;
  let branchId=branch_id?Number(branch_id):s.branch_id;
  const branches=await db.prepare('SELECT * FROM branches WHERE org_id=? ORDER BY id').all(org.id);
  if(!branches.some(b=>b.id===branchId))branchId=branches[0]?.id;
  const products=await db.prepare('SELECT * FROM products WHERE org_id=? AND active=1 ORDER BY sort_order,id').all(org.id);
  const t=norm(input);let reply='',order=null,handoff=false;
  const complex=/(شكوي|شكوى|مدير|موظف|حساسيه|استرجاع|استرداد|تسمم|محامي|بلاغ)/.test(t);
  if(voiceNote){reply=voiceNote+' اكتب طلبك نصاً أو فعّل التفريغ الصوتي من المتصفح.';}
  else if(complex){handoff=true;state='handoff';
    reply='حوّلت طلبك لموظف بشري وسيتواصل معك. لم يُنشأ طلب آلي.';
    await delivery.notifyBranchStaff(db,{orgId:org.id,branchId,kind:'conversation_handoff',
      title:`تحويل محادثة ${channel} لموظف`,body:`${ph}: ${input}`,dedupeBase:`conv_handoff:${s.id}:${Date.now()}`});
  }else if(/^(الغاء|إلغاء|امسح|فرغ|ابدأ من جديد|ابدا من جديد)/.test(t)){
    cart=[];state='building';reply='فُرغت السلة. اكتب «منيو» لعرض الأصناف أو اطلب مباشرة.';
  }else if(/(منيو|قائمه|القائمة|الاصناف|الأصناف)/.test(t)){
    reply=`منيو ${settings.business_name||org.name}:\n`+products.slice(0,40).map(p=>
      `- ${p.name} (${p.category})${p.reference_price!=null?' '+p.reference_price+' ر.س/'+p.unit:' — السعر يُؤكد'}`).join('\n')
      +'\nاكتب مثلاً: أبي 20 ورق عنب كلاسيك و5 كبة، ثم «تأكيد».';
  }else{
    const branchHit=branches.find(b=>t.includes(norm(b.name_ar)));
    if(branchHit)branchId=branchHit.id;
    if(/توصيل|وصل|للبيت/.test(t))fulfillment='delivery';
    if(/استلام|من الفرع|اجي اخذ/.test(t))fulfillment='pickup';
    if(/(قريب|ضمن خمس|ضمن 5|خمس دقايق|5 دقايق)/.test(t)){deliveryNear=true;fulfillment='delivery';}
    if(/(بعيد|ابعد من خمس|اكثر من خمس|أبعد)/.test(t)){deliveryNear=false;fulfillment='delivery';}
    const nameM=input.match(/(?:اسمي|الاسم)[:：]?\s*([^\n،,]{2,50}?)(?=[،,\s]*(?:توصيل|استلام|العنوان|عنواني|تأكيد|تاكيد)|[،,]|$)/);if(nameM)customerName=clean(nameM[1],60);
    const addrM=input.match(/(?:العنوان|عنواني|الحي)[:：]?\s*([^\n]{3,160})/);if(addrM)address=clean(addrM[1].replace(/[،,]\s*(?:تأكيد|تاكيد)\s*$/,''),200);
    const items=parseCartText(input,products);
    for(const it of items){const cur=cart.find(x=>x.product_id===it.product_id);
      if(cur)cur.qty=r2(cur.qty+it.qty);else cart.push(it);}
    const wantsConfirm=/(تأكيد|تاكيد|اكد|أكد|تمام|نفذ|اطلب|ارسال الطلب)/.test(t);
    if(items.length)misses=0;else if(!wantsConfirm&&!/(سله|سلتي|المجموع)/.test(t))misses++;
    if(misses>=2&&!cart.length){handoff=true;state='handoff';
      reply='لم أفهم الطلب بعد محاولتين، فحوّلته لموظف. اكتب «منيو» أو انتظر تواصل الفرع.';
      await delivery.notifyBranchStaff(db,{orgId:org.id,branchId,kind:'conversation_handoff',
        title:`محادثة ${channel} غير مفهومة`,body:`${ph}: ${input}`,dedupeBase:`conv_miss:${s.id}:${Date.now()}`});
    }else if(wantsConfirm){
      if(s.order_id&&state==='ordered'){
        const prev=await ops.getOrder(db,s.order_id);
        reply=`طلبك مسجل أصلاً برقم ${prev.code} وحالته ${prev.status_ar}. اكتب «إلغاء» لبدء سلة جديدة.`;
        order={code:prev.code,status:prev.status};
      }else if(!cart.length)reply='لا أصناف للتأكيد. اكتب «منيو» أو اطلب صنفاً وكمية.';
      else if(!customerName)reply=cartSummary(cart,settings,fulfillment,deliveryNear)+'\nما اسمك لتأكيد الطلب؟ اكتب: اسمي …';
      else if(fulfillment==='delivery'&&!address)
        reply=cartSummary(cart,settings,fulfillment,deliveryNear)+'\nأرسل عنوان التوصيل بصيغة: العنوان: الحي والشارع، ثم «تأكيد». أو اكتب «استلام».';
      else{
        let created;
        try{ created=await ops.createOrder(db,{branch_id:branchId,customer_name:customerName,
          customer_phone:ph,customer_address:fulfillment==='delivery'?address:null,
          note:`طلب ${channel==='phone'?'وكيل هاتف':'محادثة واتساب'}${simulate?' (محاكاة/قناة غير رسمية)':''}`,
          items:cart.map(i=>({product_id:i.product_id,qty:i.qty})),
          channel:channel==='phone'?'phone_agent':'whatsapp',org_id:org.id,fulfillment,delivery_near:deliveryNear,at});
        order={id:created.id,code:created.code,total_sar:created.total_sar,branch:created.branch,
          tracking_token:created.tracking_token,delivery_code:created.delivery_code};
        state='ordered';
        await db.prepare('UPDATE conversation_sessions SET order_id=? WHERE id=?').run(created.id,s.id);
        reply=`تم تأكيد طلبك ${created.code} في ${created.branch}. الإجمالي ${created.total_sar} ر.س${fulfillment==='delivery'?(created.delivery_fee?` شامل توصيل ${created.delivery_fee} ر.س`:' والتوصيل مجاني')+(created.delivery_fee_reason?' — '+created.delivery_fee_reason:''):''}، الدفع عند ${fulfillment==='delivery'?'التسليم':'الاستلام'}. رمز التسليم ${created.delivery_code}.`;
        cart=[];
        }catch(e){
          if(!/خارج أوقات عمل/.test(e.message)) throw e;
          reply=`عذراً، نحن خارج أوقات العمل الآن (${settings.open_time}–${settings.close_time_slots} يومياً). سلتك محفوظة؛ اكتب «تأكيد» بعد الفتح لإرسال الطلب.`;
        }
      }
    }else if(/(سله|سلتي|المجموع)/.test(t)){
      reply=cartSummary(cart,settings,fulfillment,deliveryNear)+`\nالفرع: ${branches.find(b=>b.id===branchId)?.name_ar||'—'} · ${fulfillment==='delivery'?'توصيل':'استلام'}. اكتب «تأكيد» للإرسال.`;
    }else if(items.length){
      reply='أضفت إلى السلة.\n'+cartSummary(cart,settings,fulfillment,deliveryNear)+'\nأضف أصنافاً أو اكتب «تأكيد».';
    }else{
      reply='لم أتعرف على صنف من المنيو. اكتب «منيو» أو اذكر اسم الصنف والكمية كما في القائمة.';
    }
  }
  const transcriptAll=[s.transcript,input?`${channel==='phone'?'المتصل':'العميل'}: ${input}`:null,`أدرى: ${reply}`]
    .filter(Boolean).join('\n').slice(-8000);
  await db.prepare(`UPDATE conversation_sessions SET branch_id=?,customer_name=?,customer_address=?,fulfillment=?,
    delivery_near=?,cart_json=?,state=?,transcript=?,last_reply=?,misses=?,updated_at=? WHERE id=?`)
    .run(branchId,customerName||null,address||null,fulfillment,
      deliveryNear===null?null:(deliveryNear?1:0),JSON.stringify(cart),state,transcriptAll,reply,misses,now(),s.id);
  await db.prepare('INSERT INTO whatsapp_messages(org_id,direction,phone,body,status,provider_id,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(org.id,'in',ph,input||'[صوت بلا تفريغ]',simulate?'simulated':'received',provider_id,now());
  const official=ops.whatsappStatus(env);
  let deliveryResult={sent:false,mode:'simulation',note:'محاكاة داخل أدرى؛ لم يُرسل واتساب رسمي.'};
  if(channel==='whatsapp'&&!simulate&&official.official_api_configured&&settings.whatsapp_order_enabled==='1')
    deliveryResult={...(await ops.whatsappSend(db,{orgId:org.id,phone:ph,text:reply},env,fetchImpl)),mode:official.provider==='telnyx'?'telnyx':'official_api'};
  else if(channel==='whatsapp')
    deliveryResult={sent:false,mode:official.official_api_configured?'official_not_enabled':'wa_me_manual',
      wa_me_link:ops.waLink(ph,reply),
      note:official.official_api_configured?'واتساب الرسمي مهيأ لكن طلب المحادثة غير مفعّل من الإعدادات؛ الرابط يدوي موسوم.'
        :'واتساب الرسمي غير مفعّل؛ الرد محاكاة/رابط wa.me يدوي موسوم.'};
  await audit(db,{orgId:org.id,userId:null,action:`conversation.${channel}.turn`,
    entity:order?.id?`order:${order.id}`:`conversation:${s.id}`,
    details:{simulate,state,handoff,order_code:order?.code||null}});
  return {session_id:s.id,org_id:org.id,restaurant:org.name,channel,phone:ph,state,handoff,
    cart,branch_id:branchId,fulfillment,customer_name:customerName,address,reply,order,
    delivery:deliveryResult,voice:{transcript:input||null,note:voiceNote}};
}
async function conversationSessions(db,user){
  assertOps(user);
  const rows=await db.prepare(`SELECT s.*,b.name_ar branch,o.code order_code FROM conversation_sessions s
    LEFT JOIN branches b ON b.id=s.branch_id LEFT JOIN orders o ON o.id=s.order_id
    WHERE s.org_id=? ORDER BY s.updated_at DESC LIMIT 50`).all(user.org_id);
  return {rows:rows.map(r=>({...r,cart:jsonParse(r.cart_json,[])}))};
}
function phoneAgentStatus(settings={},env=process.env){
  const provider=env.ADRA_PHONE_PROVIDER||settings.phone_agent_provider||'';
  const configured=!!(provider&&env.ADRA_PHONE_API_KEY&&env.ADRA_PHONE_NUMBER);
  const active=settings.phone_agent_enabled==='1'&&configured;
  return {active,configured,provider:provider||null,
    has_api_key:!!env.ADRA_PHONE_API_KEY,has_number:!!env.ADRA_PHONE_NUMBER,
    has_webhook_secret:!!env.ADRA_PHONE_WEBHOOK_SECRET,
    stt_configured:!!(env.ADRA_STT_BASE_URL&&env.ADRA_STT_API_KEY&&env.ADRA_STT_MODEL),
    tts_configured:!!(env.ADRA_TTS_BASE_URL&&env.ADRA_TTS_API_KEY&&env.ADRA_TTS_MODEL),
    note:active?'وكيل الهاتف مفعّل ببيانات مزود الخادم؛ المعقد يُحوّل لموظف.'
      :'وكيل الهاتف غير مفعّل حياً: يلزم مزود اتصال ورقم ومفاتيح صوت في الخادم واعتماد الإدارة. المحاكاة النصية/الصوتية المفرّغة تعمل.'};
}
async function phoneSimulate(db,user,p={},opts={}){
  assertOps(user);
  const org=await db.prepare('SELECT * FROM organizations WHERE id=?').get(user.org_id);
  const r=await conversationTurn(db,{...p,restaurant_slug:org.slug,channel:'phone',simulate:true},opts);
  const id=Number((await db.prepare(`INSERT INTO voice_calls(org_id,provider,phone,status,transcript,summary,handoff_reason,order_id,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(user.org_id,'simulation',r.phone,r.handoff?'handoff':r.order?'ordered':'in_progress',
    r.voice.transcript,r.reply,r.handoff?'طلب معقد أو غير مفهوم':null,r.order?.id||null,now(),now())).lastInsertRowid);
  return {...r,call_id:id,phone_agent:phoneAgentStatus(await ops.getSettings(db,user.org_id),opts.env||process.env)};
}
async function phoneWebhook(db,payload,secretHeader,{env=process.env,fetchImpl=globalThis.fetch}={}){
  if(!env.ADRA_PHONE_WEBHOOK_SECRET)throw err('Webhook الهاتف غير مفعّل: لا سر تحقق في الخادم','PHONE_NOT_CONFIGURED');
  const given=String(secretHeader||'');
  if(given.length!==env.ADRA_PHONE_WEBHOOK_SECRET.length||
     !crypto.timingSafeEqual(Buffer.from(given),Buffer.from(env.ADRA_PHONE_WEBHOOK_SECRET)))
    throw err('سر Webhook الهاتف غير صحيح','FORBIDDEN');
  const slug=payload.restaurant_slug||env.ADRA_PHONE_ORG_SLUG||null;
  const r=await conversationTurn(db,{restaurant_slug:slug,channel:'phone',phone:payload.phone||payload.from,
    name:payload.name,text:payload.text,transcript:payload.transcript,simulate:false},{env,fetchImpl});
  const orgId=r.org_id;
  const id=Number((await db.prepare(`INSERT INTO voice_calls(org_id,provider,external_id,phone,status,transcript,summary,handoff_reason,order_id,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(orgId,env.ADRA_PHONE_PROVIDER||'webhook',payload.call_id||null,r.phone,
    r.handoff?'handoff':r.order?'ordered':'in_progress',r.voice.transcript,r.reply,
    r.handoff?'تحويل لموظف':null,r.order?.id||null,now(),now())).lastInsertRowid);
  return {...r,call_id:id,action:r.handoff?'transfer_to_human':r.order?'order_created':'continue',
    spoken_reply:r.reply};
}
async function whatsappWebhook(db,payload,{env=process.env,fetchImpl=globalThis.fetch}={}){
  let stored=0,turns=[];
  for(const entry of payload?.entry||[])for(const change of entry.changes||[])
    for(const m of change.value?.messages||[]){
      stored++;
      const slug=env.ADRA_WHATSAPP_ORG_SLUG||null;
      const text=m.text?.body||m.button?.text||m.interactive?.button_reply?.title||'';
      if(text)turns.push(await conversationTurn(db,{restaurant_slug:slug,channel:'whatsapp',
        phone:m.from,text,simulate:false,provider_id:m.id||null},{env,fetchImpl}));
      else if(m.type==='audio'||m.audio)turns.push(await conversationTurn(db,
        {restaurant_slug:slug,channel:'whatsapp',phone:m.from,audio_pending:true,
         simulate:false,provider_id:m.id||null},{env,fetchImpl}));
      else await db.prepare('INSERT INTO whatsapp_messages(org_id,direction,phone,body,status,provider_id,created_at) VALUES(?,?,?,?,?,?,?)')
        .run((await conversationOrg(db,slug)).id,'in',m.from||null,m.type||'','received_needs_transcript',m.id||null,now());
    }
  return {stored,turns:turns.map(t=>({reply:t.reply,order:t.order,state:t.state,delivery:t.delivery}))};
}
/* Telnyx coexistence webhook (signature verified in server.js before this).
 * message.received -> conversation ordering; message.echo (manual reply
 * from the Business app) is logged only, never auto-answered, so no reply
 * loop; delivery/failure events update the logged message. Provider
 * message id dedupes retries so a repeated webhook never repeats an
 * order or a reply. */
async function telnyxWhatsappWebhook(db,payload,{env=process.env,fetchImpl=globalThis.fetch}={}){
  const eventType=payload?.data?.event_type||'';
  const p=payload?.data?.payload||{};
  const slug=env.ADRA_WHATSAPP_ORG_SLUG||null;
  const org=await conversationOrg(db,slug);
  const providerId=p.id||p.body?.foreign_id||null;
  const seen=async id=>id?await db.prepare(
    'SELECT id FROM whatsapp_messages WHERE org_id=? AND provider_id=?').get(org.id,String(id)):null;
  const textOf=()=>clean(p.body?.text?.body||p.text||
    p.body?.interactive?.button_reply?.title||p.body?.button?.text||'',2000);
  if(eventType==='message.received'){
    if(await seen(providerId))return {stored:0,duplicate:true,event:eventType};
    const from=p.from?.phone_number||p.from||'';
    const text=textOf();
    const isAudio=p.body?.type==='audio'||p.type==='audio'||!!p.body?.audio||!!p.audio;
    if(isAudio&&!text){
      const turn=await conversationTurn(db,{restaurant_slug:slug,channel:'whatsapp',
        phone:from,name:p.from?.name||null,audio_pending:true,simulate:false,
        provider_id:providerId},{env,fetchImpl});
      return {stored:1,event:eventType,
        turns:[{reply:turn.reply,order:turn.order,state:turn.state,delivery:turn.delivery}]};
    }
    if(!text||['edit','revoke'].includes(p.body?.type)){
      await db.prepare('INSERT INTO whatsapp_messages(org_id,direction,phone,body,status,provider_id,created_at) VALUES(?,?,?,?,?,?,?)')
        .run(org.id,'in',String(from).replace(/\D/g,'')||null,
          p.body?.type||p.type||'','received_needs_transcript',providerId,now());
      return {stored:1,event:eventType,turns:[]};
    }
    const turn=await conversationTurn(db,{restaurant_slug:slug,channel:'whatsapp',
      phone:from,name:p.from?.name||null,text,simulate:false,provider_id:providerId},{env,fetchImpl});
    return {stored:1,event:eventType,
      turns:[{reply:turn.reply,order:turn.order,state:turn.state,delivery:turn.delivery}]};
  }
  if(eventType==='message.echo'){
    if(await seen(providerId))return {stored:0,duplicate:true,event:eventType};
    const to=(Array.isArray(p.to)?p.to[0]?.phone_number:p.to?.phone_number||p.to)||'';
    await db.prepare('INSERT INTO whatsapp_messages(org_id,direction,phone,body,status,provider_id,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(org.id,'out',String(to).replace(/\D/g,'')||null,textOf()||p.body?.type||'',
        'echo_manual',providerId,now());
    return {stored:1,event:eventType,auto_reply:false};
  }
  const rawStatus=String((Array.isArray(p.to)?p.to[0]?.status:null)||p.status||'').toLowerCase();
  const statusMap={queued:'sent',sent:'sent',delivered:'delivered',read:'read',
    failed:'failed',sending_failed:'failed',delivery_failed:'failed',undeliverable:'failed'};
  if(providerId&&(statusMap[rawStatus]||/^message\.(sent|delivered|read|failed|finalized)$/.test(eventType))){
    const status=statusMap[rawStatus]||eventType.replace('message.','');
    const r=await db.prepare('UPDATE whatsapp_messages SET status=? WHERE org_id=? AND provider_id=?')
      .run(status,org.id,String(providerId));
    if(!Number(r.changes))
      await db.prepare('INSERT INTO whatsapp_messages(org_id,direction,phone,body,status,provider_id,created_at) VALUES(?,?,?,?,?,?,?)')
        .run(org.id,'out',String((Array.isArray(p.to)?p.to[0]?.phone_number:'')||'').replace(/\D/g,'')||null,
          textOf(),status,String(providerId),now());
    return {stored:1,event:eventType,status};
  }
  return {stored:0,event:eventType||'unknown',ignored:true};
}

/* ---------- 3) KDS ---------- */
function stationFor(items,settings){
  const map=jsonParse(settings.kds_station_map_json,{});
  const cats=[...new Set(items.map(i=>i.category||'عام'))];
  for(const c of cats)if(map[c])return map[c];
  if(cats.some(c=>/مشروب|عصير|قهوه|قهوة/.test(c)))return 'المشروبات';
  if(cats.some(c=>/حلا|حلويات|فتة|فته/.test(c)))return 'الحلا والفتة';
  return 'المطبخ';
}
async function syncKds(db,user){
  const settings=await ops.getSettings(db,user.org_id);
  const ids=await allowedBranchIds(db,user);
  if(!ids.length)return {settings,ids,rows:[]};
  const orders=await db.prepare(`SELECT o.*,b.name_ar branch FROM orders o JOIN branches b ON b.id=o.branch_id
    WHERE o.org_id=? AND o.branch_id IN (${ids.map(()=>'?').join(',')})
    AND o.status IN ('new','confirmed','preparing','ready') ORDER BY o.created_at,o.id`).all(user.org_id,...ids);
  for(const o of orders){
    const items=await db.prepare(`SELECT i.*,p.category FROM order_items i LEFT JOIN products p ON p.id=i.product_id
      WHERE i.order_id=? ORDER BY i.id`).all(o.id);o.items=items;
    const ageMin=Math.max(0,(Date.now()-new Date(o.created_at))/60000);
    const priority=Math.min(100,Math.round(40+ageMin+(o.scheduled_slot?15:0)+(o.channel==='whatsapp'?5:0)));
    const status=o.status==='ready'?'ready':o.status==='preparing'?'preparing':'queued';
    const due=new Date(new Date(o.created_at).getTime()+Number(settings.kds_target_minutes||20)*60000).toISOString();
    await db.prepare(`INSERT INTO kds_tickets(org_id,order_id,branch_id,station,priority,status,due_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(order_id) DO UPDATE SET station=excluded.station,priority=excluded.priority,
      status=CASE WHEN kds_tickets.status='served' THEN 'served' ELSE excluded.status END,due_at=excluded.due_at,updated_at=excluded.updated_at`)
      .run(user.org_id,o.id,o.branch_id,stationFor(items,settings),priority,status,due,now(),now());
  }
  const rows=await db.prepare(`SELECT t.*,o.code,o.status order_status,o.channel,o.fulfillment,o.scheduled_slot,
    o.customer_name,o.courier_id,o.courier_profile_id,o.created_at order_created_at,b.name_ar branch
    FROM kds_tickets t JOIN orders o ON o.id=t.order_id JOIN branches b ON b.id=t.branch_id
    WHERE t.org_id=? AND t.branch_id IN (${ids.map(()=>'?').join(',')}) AND t.status IN ('queued','preparing','ready')
    ORDER BY t.priority DESC,t.due_at,t.id`).all(user.org_id,...ids);
  for(const r of rows){r.items=await db.prepare('SELECT product_name,unit,qty FROM order_items WHERE order_id=? ORDER BY id').all(r.order_id);
    r.elapsed_minutes=Math.max(0,Math.round((Date.now()-new Date(r.order_created_at))/60000));
    r.late=r.due_at&&new Date(r.due_at)<new Date()&&r.status!=='ready';}
  return {settings,ids,rows};
}
async function kdsBoard(db,user){
  assertOps(user);
  const {settings,rows}=await syncKds(db,user);
  const stations={};for(const r of rows)(stations[r.station]??=[]).push(r);
  return {enabled:settings.kds_enabled==='1',target_minutes:Number(settings.kds_target_minutes||20),
    rows,stations,counts:{queued:rows.filter(r=>r.status==='queued').length,
      preparing:rows.filter(r=>r.status==='preparing').length,ready:rows.filter(r=>r.status==='ready').length,
      late:rows.filter(r=>r.late).length},
    note:'الأولوية من عمر الطلب وفتحته وقناته؛ المحطة من تصنيف المنتجات أو خريطة الإعدادات.'};
}
async function kdsAction(db,user,{ticket_id,action}={},{env=process.env,fetchImpl=globalThis.fetch}={}){
  assertOps(user);
  const t=await db.prepare('SELECT * FROM kds_tickets WHERE id=? AND org_id=?').get(Number(ticket_id),user.org_id);
  if(!t)throw err('تذكرة مطبخ غير موجودة','NOT_FOUND');
  await assertBranchAccess(db,user,t.branch_id);
  const order=await db.prepare('SELECT * FROM orders WHERE id=? AND org_id=?').get(t.order_id,user.org_id);
  let updated=order;
  if(action==='start'){
    if(order.status==='new')updated=await ops.transitionOrder(db,user,order.id,{status:'confirmed'});
    if(updated.status==='confirmed')updated=await ops.transitionOrder(db,user,order.id,{status:'preparing'});
    await db.prepare("UPDATE kds_tickets SET status='preparing',started_at=?,assigned_user_id=?,updated_at=? WHERE id=?")
      .run(now(),user.id,now(),t.id);
  }else if(action==='ready'){
    if(order.status==='new'){await ops.transitionOrder(db,user,order.id,{status:'confirmed'});
      await ops.transitionOrder(db,user,order.id,{status:'preparing'});}
    else if(order.status==='confirmed')await ops.transitionOrder(db,user,order.id,{status:'preparing'});
    updated=await ops.transitionOrder(db,user,order.id,{status:'ready'});
    await db.prepare("UPDATE kds_tickets SET status='ready',ready_at=?,assigned_user_id=?,updated_at=? WHERE id=?")
      .run(now(),user.id,now(),t.id);
    await deductForOrder(db,order.id,user.id).catch(e=>({error:e.message}));
    if(order.courier_id)await delivery.notify(db,{orgId:user.org_id,userId:order.courier_id,branchId:order.branch_id,
      orderId:order.id,kind:'kds_ready',title:`طلب ${order.code} جاهز من المطبخ`,dedupe:`kds_ready:${order.id}:${order.courier_id}`});
    await delivery.notifyBranchStaff(db,{orgId:user.org_id,branchId:order.branch_id,orderId:order.id,
      kind:'kds_ready',title:`طلب ${order.code} جاهز`,body:'أكّد المطبخ الجاهزية من KDS',
      dedupeBase:`kds_ready_staff:${order.id}`});
  }else if(action==='served'){
    await db.prepare("UPDATE kds_tickets SET status='served',updated_at=? WHERE id=?").run(now(),t.id);
  }else throw err('إجراء KDS غير معروف: start/ready/served');
  const settings=await ops.getSettings(db,user.org_id);
  const customerText=`طلبك ${order.code} جاهز${order.fulfillment==='delivery'?' وسيخرج للتوصيل':' للاستلام من الفرع'}.`;
  let customerNotice={mode:'in_system_order_event',text:customerText,
    wa_me_link:ops.waLink(order.customer_phone,customerText)};
  if(action==='ready'&&ops.whatsappStatus(env).official_api_configured&&settings.whatsapp_order_enabled==='1')
    customerNotice={...(await ops.whatsappSend(db,{orgId:user.org_id,phone:order.customer_phone,text:customerText},env,fetchImpl)),
      mode:'official_api',text:customerText};
  await audit(db,{orgId:user.org_id,userId:user.id,action:'kds.'+action,entity:`order:${order.id}`,details:{ticket_id:t.id,station:t.station}});
  return {ok:true,ticket_id:t.id,action,order:updated,customer_notice:customerNotice};
}

/* ---------- 4) recipe inventory ---------- */
async function inventoryBoard(db,user){
  assertManager(user);
  const ids=await allowedBranchIds(db,user);
  const ingredients=await db.prepare('SELECT * FROM ingredients WHERE org_id=? AND active=1 ORDER BY name').all(user.org_id);
  const stock=ids.length?await db.prepare(`SELECT s.*,i.name ingredient,i.unit,b.name_ar branch FROM ingredient_stock s
    JOIN ingredients i ON i.id=s.ingredient_id JOIN branches b ON b.id=s.branch_id
    WHERE s.org_id=? AND s.branch_id IN (${ids.map(()=>'?').join(',')}) ORDER BY b.id,i.name`).all(user.org_id,...ids):[];
  const recipes=await db.prepare(`SELECT r.*,p.name product,p.unit product_unit,p.reference_price,i.name ingredient,i.unit ingredient_unit,i.unit_cost
    FROM recipe_lines r JOIN products p ON p.id=r.product_id JOIN ingredients i ON i.id=r.ingredient_id
    WHERE r.org_id=? ORDER BY p.name,i.name`).all(user.org_id);
  const byProduct={};
  for(const r of recipes){(byProduct[r.product_id]??={product_id:r.product_id,product:r.product,price:r.reference_price,lines:[],cost:0,cost_known:true})
    .lines.push(r);const c=r.unit_cost==null?null:r.qty*(1+(r.waste_pct||0)/100)*r.unit_cost;
    if(c==null)byProduct[r.product_id].cost_known=false;else byProduct[r.product_id].cost=r2(byProduct[r.product_id].cost+c);}
  for(const v of Object.values(byProduct))v.margin_sar=v.cost_known&&v.price!=null?r2(v.price-v.cost):null;
  const purchaseScopeIds=user.role==='owner'?null:ids;
  const purchases=(await db.prepare('SELECT * FROM purchase_orders WHERE org_id=? ORDER BY id DESC LIMIT 50').all(user.org_id))
    .filter(p=>!purchaseScopeIds||purchaseScopeIds.includes(Number(p.branch_id))||(p.lab_key&&(user.lab_keys||[]).includes(p.lab_key))).slice(0,20);
  const invoices=(await db.prepare('SELECT * FROM supplier_invoices WHERE org_id=? ORDER BY id DESC LIMIT 50').all(user.org_id))
    .filter(i=>user.role==='owner'||ids.includes(Number(i.branch_id))||purchases.some(p=>p.id===i.purchase_order_id)).slice(0,20);
  return {ingredients,stock:stock.map(s=>({...s,low:s.qty<=s.reorder_point})),
    recipes:Object.values(byProduct),purchase_orders:purchases.map(p=>({...p,lines:jsonParse(p.lines_json,[])})),
    supplier_invoices:invoices.map(i=>({...i,rows:jsonParse(i.rows_json,[]),missing:jsonParse(i.missing_json,[])})),
    note:'لا مكونات أو تكاليف مخترعة؛ الخصم التلقائي يعمل فقط للمنتجات ذات وصفة مدخلة.'};
}
async function upsertIngredient(db,user,p={}){
  assertManager(user);const name=clean(p.name,80);if(!name)throw err('اسم المكون مطلوب');
  const cost=p.unit_cost==null||p.unit_cost===''?null:Number(p.unit_cost);
  if(cost!==null&&(!Number.isFinite(cost)||cost<0))throw err('تكلفة المكون غير صالحة');
  await db.prepare(`INSERT INTO ingredients(org_id,name,unit,unit_cost,supplier,created_at,updated_at) VALUES(?,?,?,?,?,?,?)
    ON CONFLICT(org_id,name) DO UPDATE SET unit=excluded.unit,unit_cost=excluded.unit_cost,supplier=excluded.supplier,active=1,updated_at=excluded.updated_at`)
    .run(user.org_id,name,clean(p.unit,20)||'كجم',cost,clean(p.supplier,80)||null,now(),now());
  const row=await db.prepare('SELECT * FROM ingredients WHERE org_id=? AND name=?').get(user.org_id,name);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'ingredient.upsert',entity:`ingredient:${row.id}`});
  return row;
}
async function setRecipe(db,user,{product_id,lines=[]}={}){
  assertManager(user);
  const product=await db.prepare('SELECT * FROM products WHERE id=? AND org_id=?').get(Number(product_id),user.org_id);
  if(!product)throw err('منتج غير موجود','NOT_FOUND');
  await db.prepare('DELETE FROM recipe_lines WHERE org_id=? AND product_id=?').run(user.org_id,product.id);
  for(const l of lines){
    let ing=l.ingredient_id?await db.prepare('SELECT * FROM ingredients WHERE id=? AND org_id=?').get(Number(l.ingredient_id),user.org_id):null;
    if(!ing&&l.ingredient_name)ing=await upsertIngredient(db,user,{name:l.ingredient_name,unit:l.unit,unit_cost:l.unit_cost});
    if(!ing)throw err('مكون وصفة غير معروف');
    const qty=Number(l.qty);if(!Number.isFinite(qty)||qty<=0)throw err('كمية مكون الوصفة موجبة');
    await db.prepare(`INSERT INTO recipe_lines(org_id,product_id,ingredient_id,qty,waste_pct,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?)`).run(user.org_id,product.id,ing.id,qty,Math.max(0,Number(l.waste_pct||0)),now(),now());
  }
  await audit(db,{orgId:user.org_id,userId:user.id,action:'recipe.set',entity:`product:${product.id}`,details:{lines:lines.length}});
  return inventoryBoard(db,user);
}
async function adjustStock(db,user,{branch_id,ingredient_id,qty_delta,reorder_point,note}={}){
  assertManager(user);await assertBranchAccess(db,user,branch_id);
  const ing=await db.prepare('SELECT * FROM ingredients WHERE id=? AND org_id=?').get(Number(ingredient_id),user.org_id);
  if(!ing)throw err('مكون غير موجود','NOT_FOUND');
  const delta=Number(qty_delta||0);if(!Number.isFinite(delta))throw err('تعديل المخزون غير صالح');
  await db.prepare(`INSERT INTO ingredient_stock(org_id,branch_id,ingredient_id,qty,reorder_point,updated_at)
    VALUES(?,?,?,?,?,?) ON CONFLICT(org_id,branch_id,ingredient_id) DO UPDATE SET qty=ingredient_stock.qty+excluded.qty,
    reorder_point=excluded.reorder_point,updated_at=excluded.updated_at`)
    .run(user.org_id,Number(branch_id),ing.id,delta,Math.max(0,Number(reorder_point||0)),now());
  await db.prepare(`INSERT INTO ingredient_moves(org_id,branch_id,ingredient_id,qty_delta,kind,source_type,source_id,note,created_by,created_at)
    VALUES(?,?,?,?, 'adjust','manual',NULL,?,?,?)`).run(user.org_id,Number(branch_id),ing.id,delta,clean(note,200)||null,user.id,now());
  return db.prepare('SELECT * FROM ingredient_stock WHERE org_id=? AND branch_id=? AND ingredient_id=?')
    .get(user.org_id,Number(branch_id),ing.id);
}
async function deductIngredients(db,{orgId,branchId,items,sourceType,sourceId,userId=null}){
  const settings=await ops.getSettings(db,orgId);
  if(settings.inventory_deduct_enabled!=='1')return {deducted:false,reason:'inventory_deduct_disabled',lines:[]};
  const lines=[];
  for(const item of items){
    const recipe=await db.prepare(`SELECT r.*,i.name ingredient,i.unit FROM recipe_lines r
      JOIN ingredients i ON i.id=r.ingredient_id WHERE r.org_id=? AND r.product_id=?`).all(orgId,item.product_id);
    for(const r of recipe){
      const need=r2(item.qty*r.qty*(1+(r.waste_pct||0)/100));
      const existing=await db.prepare(`SELECT id FROM ingredient_moves WHERE org_id=? AND source_type=? AND source_id=?
        AND branch_id=? AND ingredient_id=? AND kind='deduct'`).get(orgId,sourceType,sourceId,branchId,r.ingredient_id);
      if(existing){lines.push({ingredient:r.ingredient,need,already:true});continue;}
      await db.prepare(`INSERT INTO ingredient_stock(org_id,branch_id,ingredient_id,qty,reorder_point,updated_at)
        VALUES(?,?,?,?,0,?) ON CONFLICT(org_id,branch_id,ingredient_id) DO UPDATE SET qty=ingredient_stock.qty-excluded.qty,updated_at=excluded.updated_at`)
        .run(orgId,branchId,r.ingredient_id,need,now());
      await db.prepare(`INSERT INTO ingredient_moves(org_id,branch_id,ingredient_id,qty_delta,kind,source_type,source_id,note,created_by,created_at)
        VALUES(?,?,?,?,'deduct',?,?,?, ?,?)`).run(orgId,branchId,r.ingredient_id,-need,sourceType,sourceId,
        `خصم وصفة ${sourceType} ${sourceId}`,userId,now());
      const stock=await db.prepare('SELECT * FROM ingredient_stock WHERE org_id=? AND branch_id=? AND ingredient_id=?')
        .get(orgId,branchId,r.ingredient_id);
      const low=stock.qty<=stock.reorder_point;
      if(low)await ops.raiseAlert(db,{orgId,branchId,kind:'ingredient_low',level:stock.qty<0?2:1,
        title:`نفاد/انخفاض مكون ${r.ingredient}`,details:{qty:stock.qty,reorder_point:stock.reorder_point,unit:r.unit},
        dedupe:`ingredient_low:${orgId}:${branchId}:${r.ingredient_id}:${mv.today()}`});
      lines.push({ingredient:r.ingredient,unit:r.unit,need,remaining:stock.qty,low});
    }
  }
  return {deducted:lines.length>0,lines};
}
async function deductForOrder(db,orderId,userId=null){
  const o=await db.prepare('SELECT * FROM orders WHERE id=?').get(orderId);if(!o)return {deducted:false};
  const items=await db.prepare('SELECT product_id,qty FROM order_items WHERE order_id=?').all(orderId);
  return deductIngredients(db,{orgId:o.org_id,branchId:o.branch_id,items,sourceType:'order',sourceId:orderId,userId});
}
async function deductForPos(db,saleId,userId=null){
  const s=await db.prepare('SELECT * FROM pos_sales WHERE id=?').get(saleId);if(!s)return {deducted:false};
  const items=await db.prepare('SELECT product_id,qty FROM pos_sale_items WHERE sale_id=?').all(saleId);
  return deductIngredients(db,{orgId:s.org_id,branchId:s.branch_id,items,sourceType:'pos_sale',sourceId:saleId,userId});
}
async function proposePurchase(db,user,{branch_id=null}={}){
  assertManager(user);
  const ids=branch_id?[Number(branch_id)]:await allowedBranchIds(db,user);
  if(branch_id)await assertBranchAccess(db,user,branch_id);
  const rows=ids.length?await db.prepare(`SELECT s.*,i.name ingredient,i.unit,i.unit_cost,i.supplier,b.name_ar branch
    FROM ingredient_stock s JOIN ingredients i ON i.id=s.ingredient_id JOIN branches b ON b.id=s.branch_id
    WHERE s.org_id=? AND s.branch_id IN (${ids.map(()=>'?').join(',')}) AND s.qty<=s.reorder_point
    ORDER BY s.branch_id,i.name`).all(user.org_id,...ids):[];
  const lines=rows.map(s=>{const suggested=r2(Math.max(s.reorder_point*2-s.qty,s.reorder_point||1));
    return {branch_id:s.branch_id,branch:s.branch,ingredient_id:s.ingredient_id,ingredient:s.ingredient,
      unit:s.unit,current_qty:s.qty,reorder_point:s.reorder_point,suggested_qty:suggested,
      unit_cost:s.unit_cost,estimated_cost:s.unit_cost==null?null:r2(suggested*s.unit_cost),supplier:s.supplier};});
  const total=lines.some(l=>l.estimated_cost==null)?null:r2(lines.reduce((a,l)=>a+l.estimated_cost,0));
  const id=Number((await db.prepare(`INSERT INTO purchase_orders(org_id,branch_id,status,lines_json,total_sar,note,created_by,created_at,updated_at)
    VALUES(?,?,'proposed',?,?,?, ?,?,?)`).run(user.org_id,branch_id?Number(branch_id):null,JSON.stringify(lines),total,
    'طلب شراء مقترح من حد إعادة الطلب؛ لا إرسال لمورد دون اعتماد مدير',user.id,now(),now())).lastInsertRowid);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'purchase.propose',entity:`purchase_order:${id}`,details:{lines:lines.length,total}});
  return {id,status:'proposed',lines,total_sar:total,note:'مقترح فقط؛ اعتماد المدير لا يرسل للمورد تلقائياً.'};
}
async function decidePurchase(db,user,{id,approve}={}){
  if(user.role!=='owner')throw err('اعتماد طلب الشراء للمالك فقط','FORBIDDEN');
  const r=await db.prepare(`UPDATE purchase_orders SET status=?,approved_by=?,updated_at=? WHERE id=? AND org_id=? AND status='proposed'`)
    .run(approve?'approved':'rejected',user.id,now(),Number(id),user.org_id);
  if(!Number(r.changes))throw err('طلب شراء مقترح غير موجود','NOT_FOUND');
  return db.prepare('SELECT * FROM purchase_orders WHERE id=?').get(Number(id));
}
function parseInvoiceText(text){
  const rows=[];
  for(const line of String(text||'').split(/\n/).map(x=>x.trim()).filter(Boolean)){
    const parts=line.split(/[,;\t|]/).map(x=>x.trim());
    if(parts.length>=2&&!/^(المكون|الصنف|name|item)$/i.test(parts[0])){
      const qty=Number(String(parts[1]).replace(/[^\d.]/g,'')),cost=parts[2]?Number(String(parts[2]).replace(/[^\d.]/g,'')):null;
      if(parts[0]&&Number.isFinite(qty))rows.push({ingredient:clean(parts[0],80),qty,
        unit:clean(parts[3]||'',20)||null,unit_cost:Number.isFinite(cost)?cost:null});
      continue;
    }
    const m=line.match(/^(.{2,80}?)\s+(\d+(?:\.\d+)?)\s*(?:x|×|بسعر)?\s*(\d+(?:\.\d+)?)?/);
    if(m)rows.push({ingredient:clean(m[1],80),qty:Number(m[2]),unit:null,
      unit_cost:m[3]?Number(m[3]):null});
  }
  return rows.slice(0,300);
}
async function importSupplierInvoice(db,user,p={}){
  assertManager(user);
  let rows=[],status='draft',note='',source='manual_text';
  if(p.text){rows=parseInvoiceText(p.text);note='استخراج من نص فاتورة مدخل؛ مراجعة بشرية قبل تطبيق المخزون.';}
  else if(p.filename&&String(p.filename).toLowerCase().endsWith('.csv')&&p.content_base64){
    source='csv';const parsed=platform.rowsToMenu(platform.parseCsv(Buffer.from(p.content_base64,'base64').toString('utf8')));
    rows=parsed.rows.map(r=>({ingredient:r.name,qty:1,unit:r.unit,unit_cost:r.price}));
    note='CSV فاتورة: الكمية افتراضياً 1 إن لم يوجد عمود كمية صريح؛ راجع قبل التطبيق.';
  }else if(p.content_base64){
    source='image';status='needs_manual_ocr';
    note='صورة فاتورة محفوظة كمسودة وصفية فقط؛ OCR/رؤية يحتاج تفعيل نموذج رؤية أو إدخال نص الفاتورة. لا أرقام مخترعة.';
  }else throw err('أدخل نص فاتورة أو CSV أو صورة');
  const missing=rows.filter(r=>r.unit_cost==null).map(r=>`تكلفة غير مذكورة: ${r.ingredient}`);
  const id=Number((await db.prepare(`INSERT INTO supplier_invoices(org_id,branch_id,supplier,invoice_no,status,source_type,rows_json,missing_json,note,created_by,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(user.org_id,p.branch_id?Number(p.branch_id):null,clean(p.supplier,80)||null,
    clean(p.invoice_no,60)||null,status,source,JSON.stringify(rows),JSON.stringify(missing),note,user.id,now(),now())).lastInsertRowid);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'supplier_invoice.import',entity:`supplier_invoice:${id}`,details:{source,rows:rows.length,status}});
  return {id,status,source_type:source,rows,missing,note};
}
async function applySupplierInvoice(db,user,{id,branch_id,rows}={}){
  assertManager(user);
  const inv=await db.prepare('SELECT * FROM supplier_invoices WHERE id=? AND org_id=?').get(Number(id),user.org_id);
  if(!inv)throw err('فاتورة مورد غير موجودة','NOT_FOUND');
  const bid=Number(branch_id||inv.branch_id);if(!bid)throw err('اختر فرع استلام الفاتورة');
  await assertBranchAccess(db,user,bid);
  const data=Array.isArray(rows)?rows:jsonParse(inv.rows_json,[]);let applied=0;
  for(const r of data){
    const ing=await upsertIngredient(db,user,{name:r.ingredient,unit:r.unit||'كجم',unit_cost:r.unit_cost,supplier:inv.supplier});
    await adjustStock(db,user,{branch_id:bid,ingredient_id:ing.id,qty_delta:Number(r.qty||0),
      reorder_point:r.reorder_point||0,note:`فاتورة مورد ${inv.invoice_no||inv.id}`});applied++;
  }
  await db.prepare("UPDATE supplier_invoices SET status='applied',branch_id=?,rows_json=?,updated_at=? WHERE id=?")
    .run(bid,JSON.stringify(data),now(),inv.id);
  return {ok:true,applied,branch_id:bid};
}

/* ---------- 5) smart labor ---------- */
function hourOf(ts){const d=new Date(ts);return Number(new Intl.DateTimeFormat('en-GB',
  {timeZone:'Asia/Riyadh',hour:'2-digit',hourCycle:'h23'}).format(d));}
async function laborForecast(db,user,{branch_id,date=mv.today()}={}){
  assertManager(user);await assertBranchAccess(db,user,branch_id);
  const settings=await ops.getSettings(db,user.org_id);
  const since=new Date(Date.now()-28*864e5).toISOString();
  const orders=await db.prepare(`SELECT created_at,total_sar FROM orders WHERE org_id=? AND branch_id=? AND created_at>=?
    AND status<>'cancelled'`).all(user.org_id,Number(branch_id),since);
  const pos=await db.prepare(`SELECT created_at,total_sar FROM pos_sales WHERE org_id=? AND branch_id=? AND created_at>=?`)
    .all(user.org_id,Number(branch_id),since);
  const targetDow=new Date(date+'T12:00:00Z').getUTCDay();
  const same=[...orders,...pos].filter(r=>new Date(r.created_at).getUTCDay()===targetDow);
  const sample=same.length>=5?same:[...orders,...pos];
  const days=Math.max(1,new Set(sample.map(r=>String(r.created_at).slice(0,10))).size);
  const perStaff=Number(settings.labor_orders_per_staff_hour||6);
  const hours=[];
  for(let h=0;h<24;h++){
    const rows=sample.filter(r=>hourOf(r.created_at)===h);
    const expectedOrders=r2(rows.length/days),expectedSales=r2(rows.reduce((s,r)=>s+(r.total_sar||0),0)/days);
    if(expectedOrders>0||h>=8&&h<=23)hours.push({hour:h,expected_orders:expectedOrders,
      expected_sales_sar:expectedSales,recommended_staff:Math.max(expectedOrders>0?1:0,Math.ceil(expectedOrders/perStaff))});
  }
  return {branch_id:Number(branch_id),date,basis:same.length>=5?'نفس يوم الأسبوع آخر 28 يوماً':'كل آخر 28 يوماً لقلة العينة',
    sample_events:sample.length,sample_days:days,orders_per_staff_hour:perStaff,hours,
    expected_sales_sar:r2(hours.reduce((s,h)=>s+h.expected_sales_sar,0)),
    note:'توقع من طلبات وكاشير أدرى الفعلية؛ بلا بيانات يبقى التوقع صفراً ولا يُخترع طلب.'};
}
async function generateLaborDraft(db,user,{branch_id,date=mv.today()}={}){
  assertManager(user);
  const forecast=await laborForecast(db,user,{branch_id,date});
  const settings=await ops.getSettings(db,user.org_id);
  const staff=await db.prepare(`SELECT u.id,u.name,u.role FROM users u LEFT JOIN user_branches ub ON ub.user_id=u.id
    WHERE u.org_id=? AND COALESCE(u.active,1)=1 AND u.role IN ('branch_manager','branch_supervisor','order_receiver')
    AND (u.role='branch_manager' OR ub.branch_id=?) ORDER BY u.id`).all(user.org_id,Number(branch_id));
  const blocks=[];
  for(const h of forecast.hours.filter(x=>x.recommended_staff>0)){
    const last=blocks[blocks.length-1];
    if(last&&last.end_hour===h.hour&&last.staff===h.recommended_staff)last.end_hour=h.hour+1;
    else blocks.push({start_hour:h.hour,end_hour:h.hour+1,staff:h.recommended_staff});
  }
  const created=[];
  for(const b of blocks)for(let i=0;i<b.staff;i++){
    const person=staff[i%Math.max(1,staff.length)];
    const name=person?person.name:`موظف مقترح ${i+1}`;
    const hourly=settings.labor_default_hourly_cost===''?null:Number(settings.labor_default_hourly_cost);
    const id=Number((await db.prepare(`INSERT INTO labor_shifts(org_id,branch_id,user_id,staff_name,role_label,shift_date,start_time,end_time,hourly_cost,status,basis_json,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,'draft',?,?,?,?)`).run(user.org_id,Number(branch_id),person?.id||null,name,
      person?.role||'تشغيل',date,String(b.start_hour).padStart(2,'0')+':00',
      String(Math.min(23,b.end_hour)).padStart(2,'0')+':59',hourly,JSON.stringify({forecast_basis:forecast.basis,staff_needed:b.staff}),
      user.id,now(),now())).lastInsertRowid);
    created.push(id);
  }
  await audit(db,{orgId:user.org_id,userId:user.id,action:'labor.draft.generate',details:{branch_id,date,shifts:created.length}});
  return {forecast,shift_ids:created,note:'مسودة ورديات فقط؛ اعتماد المدير مطلوب، وتكلفة الساعة فارغة إن لم تُدخل.'};
}
async function laborBoard(db,user,{branch_id=null,date=mv.today()}={}){
  assertManager(user);
  const ids=branch_id?[Number(branch_id)]:await allowedBranchIds(db,user);
  if(branch_id)await assertBranchAccess(db,user,branch_id);
  const shifts=ids.length?await db.prepare(`SELECT s.*,b.name_ar branch FROM labor_shifts s JOIN branches b ON b.id=s.branch_id
    WHERE s.org_id=? AND s.branch_id IN (${ids.map(()=>'?').join(',')}) AND s.shift_date=? ORDER BY s.start_time,s.id`)
    .all(user.org_id,...ids,date):[];
  const attendance=await db.prepare('SELECT * FROM attendance WHERE org_id=? AND substr(clock_in_at,1,10)=? ORDER BY id DESC')
    .all(user.org_id,date);
  const settings=await ops.getSettings(db,user.org_id);
  let scheduledCost=0,costKnown=shifts.length>0;
  for(const s of shifts){const hrs=Math.max(0,(Number(s.end_time.slice(0,2))*60+Number(s.end_time.slice(3,5))-
      Number(s.start_time.slice(0,2))*60-Number(s.start_time.slice(3,5)))/60);
    s.hours=r2(hrs);if(s.hourly_cost==null)costKnown=false;else scheduledCost+=hrs*s.hourly_cost;}
  const sales=ids.length?r2(Number((await db.prepare(`SELECT COALESCE(SUM(total_sar),0) s FROM orders
      WHERE org_id=? AND branch_id IN (${ids.map(()=>'?').join(',')}) AND substr(created_at,1,10)=? AND status<>'cancelled'`)
      .get(user.org_id,...ids,date)).s)+Number((await db.prepare(`SELECT COALESCE(SUM(total_sar),0) s FROM pos_sales
      WHERE org_id=? AND branch_id IN (${ids.map(()=>'?').join(',')}) AND sale_date=?`).get(user.org_id,...ids,date)).s)):0;
  return {date,shifts,attendance,sales_sar:sales,
    labor_cost_sar:costKnown?r2(scheduledCost):null,
    labor_pct:costKnown&&sales>0?r2(scheduledCost/sales*100):null,
    target_pct:settings.labor_target_pct===''?null:Number(settings.labor_target_pct),
    note:costKnown?'نسبة العمالة من ورديات وتكاليف ساعة مدخلة.':'نسبة العمالة غير محسوبة: تكلفة ساعة أو ورديات ناقصة.'};
}
async function decideLaborShift(db,user,{id,approve}={}){
  assertManager(user);
  const s=await db.prepare('SELECT * FROM labor_shifts WHERE id=? AND org_id=?').get(Number(id),user.org_id);
  if(!s)throw err('وردية غير موجودة','NOT_FOUND');await assertBranchAccess(db,user,s.branch_id);
  await db.prepare('UPDATE labor_shifts SET status=?,approved_by=?,updated_at=? WHERE id=?')
    .run(approve?'approved':'rejected',user.id,now(),s.id);
  return db.prepare('SELECT * FROM labor_shifts WHERE id=?').get(s.id);
}
async function attendanceClock(db,user,{shift_id=null,action='in',staff_name=null}={}){
  assertOps(user);
  if(action==='in'){
    const shift=shift_id?await db.prepare('SELECT * FROM labor_shifts WHERE id=? AND org_id=?').get(Number(shift_id),user.org_id):null;
    const id=Number((await db.prepare(`INSERT INTO attendance(org_id,shift_id,user_id,staff_name,clock_in_at,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?)`).run(user.org_id,shift?.id||null,shift?.user_id||user.id,
      staff_name||shift?.staff_name||user.name,now(),now(),now())).lastInsertRowid);
    return db.prepare('SELECT * FROM attendance WHERE id=?').get(id);
  }
  const open=await db.prepare(`SELECT * FROM attendance WHERE org_id=? AND clock_out_at IS NULL
    AND (shift_id=? OR user_id=?) ORDER BY id DESC LIMIT 1`).get(user.org_id,shift_id?Number(shift_id):-1,user.id);
  if(!open)throw err('لا حضور مفتوح للانصراف','NOT_FOUND');
  await db.prepare('UPDATE attendance SET clock_out_at=?,updated_at=? WHERE id=?').run(now(),now(),open.id);
  return db.prepare('SELECT * FROM attendance WHERE id=?').get(open.id);
}

/* ---------- 6) agent ordering API ---------- */
async function createApiKey(db,user,{name,scopes=['menu:read','orders:write','orders:read']}={}){
  assertOwner(user);
  const allowed=['menu:read','orders:write','orders:read'];
  const cleanScopes=[...new Set((Array.isArray(scopes)?scopes:[]).filter(s=>allowed.includes(s)))];
  if(!cleanScopes.length)throw err('اختر صلاحية مفتاح واحدة على الأقل');
  const secret='adra_'+crypto.randomBytes(24).toString('base64url');
  const hash=crypto.createHash('sha256').update(secret).digest('hex');
  const id=Number((await db.prepare(`INSERT INTO api_keys(org_id,name,prefix,key_hash,scopes_json,created_by,created_at)
    VALUES(?,?,?,?,?,?,?)`).run(user.org_id,clean(name,80)||'وكيل خارجي',secret.slice(0,12),hash,
    JSON.stringify(cleanScopes),user.id,now())).lastInsertRowid);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'api_key.create',entity:`api_key:${id}`,details:{scopes:cleanScopes}});
  return {id,name:clean(name,80)||'وكيل خارجي',api_key:secret,scopes:cleanScopes,
    note:'يظهر المفتاح مرة واحدة فقط؛ يُحفظ hash في القاعدة. فعّل agent_api_enabled من الإعدادات لاستخدامه.'};
}
async function listApiKeys(db,user){
  assertOwner(user);
  const rows=await db.prepare(`SELECT id,name,prefix,scopes_json,active,last_used_at,created_at,revoked_at
    FROM api_keys WHERE org_id=? ORDER BY id DESC`).all(user.org_id);
  const settings=await ops.getSettings(db,user.org_id);
  return {enabled:settings.agent_api_enabled==='1',rows:rows.map(r=>({...r,scopes:jsonParse(r.scopes_json,[])})),
    docs_path:'/api/agent/openapi.json',menu_path:'/api/agent/menu?restaurant=<slug>'};
}
async function revokeApiKey(db,user,id){
  assertOwner(user);
  const r=await db.prepare("UPDATE api_keys SET active=0,revoked_at=? WHERE id=? AND org_id=? AND active=1")
    .run(now(),Number(id),user.org_id);
  if(!Number(r.changes))throw err('مفتاح API غير موجود أو ملغي','NOT_FOUND');
  return {ok:true};
}
async function authenticateApiKey(db,secret,scope){
  if(!secret)throw err('مفتاح API مطلوب في x-adra-api-key أو Bearer','FORBIDDEN');
  const hash=crypto.createHash('sha256').update(String(secret)).digest('hex');
  const key=await db.prepare('SELECT * FROM api_keys WHERE key_hash=? AND active=1').get(hash);
  if(!key)throw err('مفتاح API غير صالح أو ملغي','FORBIDDEN');
  const settings=await ops.getSettings(db,key.org_id);
  if(settings.agent_api_enabled!=='1')throw err('API الوكلاء غير مفعّل من إدارة المطعم','FORBIDDEN');
  const scopes=jsonParse(key.scopes_json,[]);
  if(scope&&!scopes.includes(scope))throw err(`مفتاح API بلا صلاحية ${scope}`,'FORBIDDEN');
  await db.prepare('UPDATE api_keys SET last_used_at=? WHERE id=?').run(now(),key.id);
  const org=await db.prepare('SELECT * FROM organizations WHERE id=?').get(key.org_id);
  return {key,org,scopes};
}
async function agentMenu(db,secret,slug=null){
  const auth=await authenticateApiKey(db,secret,'menu:read');
  if(slug&&slug!==auth.org.slug)throw err('مفتاح API لا يصل إلى مطعم آخر','FORBIDDEN');
  const catalog=await ops.storeCatalog(db,auth.org.slug);
  return {schema:'adra.agent-menu.v1',restaurant:catalog.restaurant,branches:catalog.branches,
    categories:catalog.categories,products:catalog.products.map(p=>({id:p.id,name:p.name,category:p.category,
      unit:p.unit,price_sar:p.price,min_qty:p.min_qty,availability:p.availability})),
    delivery:catalog.delivery,order_endpoint:'/api/agent/orders',
    note:'أسعار null تعني غير مؤكدة وتُؤكد عند الطلب؛ لا تخترع سعراً.'};
}
function agentOpenApi(){
  return {openapi:'3.1.0',info:{title:'ADRA Agent Ordering API',version:'1.0.0',
    description:'منيو مقروء آلياً وطلبات لوكلاء ذكاء خارجيين بمفتاح مطعم وصلاحيات.'},
   paths:{'/api/agent/menu':{get:{summary:'Machine-readable menu',security:[{apiKey:[]}]}},
    '/api/agent/orders':{post:{summary:'Create order (idempotent external_ref)',security:[{apiKey:[]}]},
      get:{summary:'Read order by code+tracking token',security:[{apiKey:[]}]}}},
   components:{securitySchemes:{apiKey:{type:'apiKey',in:'header',name:'x-adra-api-key'}}}};
}
async function agentCreateOrder(db,secret,p={}){
  const auth=await authenticateApiKey(db,secret,'orders:write');
  const externalRef=clean(p.external_ref,100)||null;
  if(externalRef){
    const prev=await db.prepare('SELECT id,code,status,total_sar FROM orders WHERE org_id=? AND external_ref=?')
      .get(auth.org.id,externalRef);
    if(prev)return {...prev,idempotent:true,note:'طلب سابق بنفس external_ref؛ لم يُكرر.'};
  }
  const created=await ops.createOrder(db,{branch_id:Number(p.branch_id),customer_name:p.customer_name,
    customer_phone:p.customer_phone,customer_address:p.customer_address||null,note:p.note||'طلب وكيل ذكاء خارجي',
    items:p.items||[],channel:'agent_api',org_id:auth.org.id,fulfillment:p.fulfillment||null,
    delivery_zone:p.delivery_zone||null,delivery_near:p.delivery_near??null,customer_lat:p.customer_lat??null,customer_lng:p.customer_lng??null,scheduled_slot:p.scheduled_slot||null,coupon_code:p.coupon_code||null});
  if(externalRef)await db.prepare('UPDATE orders SET external_ref=?,integration_provider=? WHERE id=?')
    .run(externalRef,'agent_api',created.id);
  await audit(db,{orgId:auth.org.id,userId:null,action:'agent_api.order.create',entity:`order:${created.id}`,
    details:{api_key_id:auth.key.id,external_ref:externalRef}});
  return {id:created.id,code:created.code,status:created.status,total_sar:created.total_sar,
    branch:created.branch,tracking_token:created.tracking_token,external_ref:externalRef};
}

/* ---------- 7) dynamic pricing/offers (proposals only) ---------- */
async function dynamicOffers(db,user){
  assertManager(user);
  const rows=await db.prepare(`SELECT d.*,p.name product FROM dynamic_offers d
    LEFT JOIN products p ON p.id=d.product_id WHERE d.org_id=? ORDER BY d.id DESC LIMIT 50`).all(user.org_id);
  const settings=await ops.getSettings(db,user.org_id);
  return {enabled:settings.dynamic_pricing_enabled==='1',
    max_discount_pct:Number(settings.dynamic_max_discount_pct||20),
    min_margin_pct:Number(settings.dynamic_min_margin_pct||15),rows,
    note:'عروض مقترحة باعتماد فقط؛ لا تغيير صامت للسعر الأساسي.'};
}
async function proposeDynamicOffers(db,user){
  assertManager(user);
  const settings=await ops.getSettings(db,user.org_id);
  const maxDiscount=Number(settings.dynamic_max_discount_pct||20);
  const products=await db.prepare('SELECT * FROM products WHERE org_id=? AND active=1 AND reference_price IS NOT NULL')
    .all(user.org_id);
  const created=[];
  for(const p of products){
    const sold=Number((await db.prepare(`SELECT COALESCE(SUM(i.qty),0) q FROM order_items i JOIN orders o ON o.id=i.order_id
      WHERE o.org_id=? AND i.product_id=? AND o.created_at>=? AND o.status<>'cancelled'`)
      .get(user.org_id,p.id,new Date(Date.now()-7*864e5).toISOString())).q);
    const posSold=Number((await db.prepare(`SELECT COALESCE(SUM(i.qty),0) q FROM pos_sale_items i JOIN pos_sales s ON s.id=i.sale_id
      WHERE s.org_id=? AND i.product_id=? AND s.created_at>=?`).get(user.org_id,p.id,new Date(Date.now()-7*864e5).toISOString())).q);
    const totalSold=sold+posSold;
    const costRow=await db.prepare('SELECT unit_cost,packaging_cost FROM product_costs WHERE org_id=? AND product_id=?')
      .get(user.org_id,p.id);
    const cost=costRow?costRow.unit_cost+costRow.packaging_cost:null;
    let discount=0,reason='';
    if(totalSold===0){discount=Math.min(maxDiscount,15);reason='بطيء الحركة: لا مبيعات مسجلة آخر 7 أيام';}
    else if(totalSold<5){discount=Math.min(maxDiscount,10);reason=`حركة منخفضة: ${totalSold} آخر 7 أيام`;}
    else continue;
    const proposed=r2(p.reference_price*(1-discount/100));
    const minMargin=Number(settings.dynamic_min_margin_pct||15);
    if(cost!=null&&proposed<cost*(1+minMargin/100))continue;
    const exists=await db.prepare(`SELECT id FROM dynamic_offers WHERE org_id=? AND product_id=? AND status='proposed'`)
      .get(user.org_id,p.id);if(exists)continue;
    const id=Number((await db.prepare(`INSERT INTO dynamic_offers(org_id,product_id,title,kind,discount_value,base_price,proposed_price,reason,status,created_by,created_at,updated_at)
      VALUES(?,?,?,'percent',?,?,?,?, 'proposed',?,?,?)`).run(user.org_id,p.id,`عرض مقترح: ${p.name}`,
      discount,p.reference_price,proposed,reason,user.id,now(),now())).lastInsertRowid);
    created.push(id);
  }
  return {created:created.length,ids:created,...await dynamicOffers(db,user)};
}
async function decideDynamicOffer(db,user,{id,approve}={}){
  assertOwner(user);
  const offer=await db.prepare('SELECT * FROM dynamic_offers WHERE id=? AND org_id=?').get(Number(id),user.org_id);
  if(!offer||offer.status!=='proposed')throw err('عرض مقترح غير موجود','NOT_FOUND');
  if(!approve){await db.prepare("UPDATE dynamic_offers SET status='rejected',approved_by=?,updated_at=? WHERE id=?")
    .run(user.id,now(),offer.id);return {...offer,status:'rejected'};}
  const settings=await ops.getSettings(db,user.org_id);
  if(settings.dynamic_pricing_enabled!=='1')throw err('التسعير الديناميكي غير مفعّل من الإعدادات');
  if(offer.discount_value>Number(settings.dynamic_max_discount_pct||20))
    throw err('خصم العرض فوق حد الاعتماد المضبوط');
  const code='DYN'+crypto.randomBytes(3).toString('hex').toUpperCase();
  const coupon=await growth.createCoupon(db,user,{code,name:offer.title,kind:'percent',
    value:offer.discount_value,min_subtotal:0,max_uses:50,per_phone_limit:1});
  await db.prepare("UPDATE dynamic_offers SET status='approved',coupon_id=?,approved_by=?,updated_at=? WHERE id=?")
    .run(coupon.id,user.id,now(),offer.id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'dynamic_offer.approve',entity:`dynamic_offer:${offer.id}`,
    details:{coupon:code,discount:offer.discount_value,base_price_unchanged:offer.base_price}});
  return {...offer,status:'approved',coupon_code:code,note:'اعتُمد ككوبون؛ السعر الأساسي لم يتغير.'};
}

/* ---------- 8) unified customer / loyalty / carts / reviews ---------- */
async function unifiedCustomer(db,orgId,phone,token){
  const profile=await growth.customerProfile(db,orgId,phone,token);
  const ph=phoneNorm(phone),suffix='%'+ph.slice(-9);
  const orders=await db.prepare(`SELECT code,channel,status,total_sar,created_at FROM orders
    WHERE org_id=? AND customer_phone LIKE ? ORDER BY id DESC LIMIT 20`).all(orgId,suffix);
  const pos=await db.prepare(`SELECT code,total_sar,sale_date,created_at FROM pos_sales
    WHERE org_id=? AND customer_phone LIKE ? ORDER BY id DESC LIMIT 20`).all(orgId,suffix);
  const conv=await db.prepare(`SELECT channel,state,updated_at FROM conversation_sessions
    WHERE org_id=? AND phone LIKE ? ORDER BY updated_at DESC LIMIT 10`).all(orgId,suffix);
  const customer=await db.prepare('SELECT * FROM customers WHERE org_id=? AND phone LIKE ?').get(orgId,suffix);
  const spend=r2(orders.filter(o=>o.status==='delivered').reduce((s,o)=>s+(o.total_sar||0),0)+
    pos.reduce((s,o)=>s+(o.total_sar||0),0));
  const settings=await ops.getSettings(db,orgId);
  const offers=customer?.marketing_consent&&settings.customer_marketing_enabled==='1'
    ?await db.prepare(`SELECT code,name,kind,value,min_subtotal FROM coupons WHERE org_id=? AND active=1
        AND (expires_at IS NULL OR expires_at>=?) ORDER BY id DESC LIMIT 5`).all(orgId,now()):[];
  const reviews=customer?await db.prepare('SELECT rating,body,source,status,created_at FROM customer_reviews WHERE org_id=? AND customer_id=? ORDER BY id DESC LIMIT 10')
    .all(orgId,customer.id):[];
  return {...profile,channels:{orders,pos,conversations:conv},lifetime_spend_sar:spend,
    segment:spend>=500?'عالي القيمة':orders.length+pos.length>=3?'متكرر':'جديد/خفيف',
    consents:{marketing:!!customer?.marketing_consent,whatsapp:!!customer?.whatsapp_consent,
      preferred_channel:customer?.preferred_channel||null},
    personalized_offers:offers,reviews,
    privacy_note:'لا عروض شخصية أو تذكير دون موافقة تسويق/واتساب صريحة وتفعيل الإدارة.'};
}
async function updateCustomerConsent(db,orgId,{phone,token,marketing,whatsapp,preferred_channel}={}){
  await growth.customerProfile(db,orgId,phone,token); // proof required
  const ph=phoneNorm(phone);
  const c=await growth.upsertCustomer(db,orgId,ph);
  await db.prepare(`UPDATE customers SET marketing_consent=?,whatsapp_consent=?,preferred_channel=?,last_seen_at=?,updated_at=? WHERE id=?`)
    .run(marketing?1:0,whatsapp?1:0,clean(preferred_channel,30)||null,now(),now(),c.id);
  return unifiedCustomer(db,orgId,phone,token);
}
async function saveAbandonedCart(db,orgId,p={}){
  const ph=phoneNorm(p.phone);if(ph.length<9)throw err('رقم جوال السلة المتروكة مطلوب');
  const items=Array.isArray(p.items)?p.items.slice(0,100):[];
  if(!items.length)throw err('سلة متروكة فارغة');
  let total=0,known=true;
  for(const i of items){const prod=await db.prepare('SELECT reference_price FROM products WHERE id=? AND org_id=?')
    .get(Number(i.product_id),orgId);if(!prod)throw err('منتج سلة غير معروف');
    if(prod.reference_price==null)known=false;else total+=prod.reference_price*Number(i.qty||0);}
  const id=Number((await db.prepare(`INSERT INTO abandoned_carts(org_id,branch_id,phone,customer_name,source,items_json,total_sar,consent,status,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?, 'open',?,?)`).run(orgId,p.branch_id?Number(p.branch_id):null,ph,clean(p.customer_name,60)||null,
    clean(p.source,30)||'store',JSON.stringify(items),known?r2(total):null,p.consent?1:0,now(),now())).lastInsertRowid);
  return {id,total_sar:known?r2(total):null,consent:!!p.consent,
    note:p.consent?'قد يُذكّر العميل إن فعّلت الإدارة تذكير السلال وواتساب.':'بلا موافقة: لا تذكير تسويقي.'};
}
async function abandonedCarts(db,user){
  assertManager(user);
  const rows=await db.prepare('SELECT * FROM abandoned_carts WHERE org_id=? ORDER BY id DESC LIMIT 50').all(user.org_id);
  return {rows:rows.map(r=>({...r,items:jsonParse(r.items_json,[])}))};
}
async function remindAbandonedCart(db,user,id,{env=process.env,fetchImpl=globalThis.fetch}={}){
  assertManager(user);
  const cart=await db.prepare('SELECT * FROM abandoned_carts WHERE id=? AND org_id=?').get(Number(id),user.org_id);
  if(!cart)throw err('سلة متروكة غير موجودة','NOT_FOUND');
  const settings=await ops.getSettings(db,user.org_id);
  const customer=await db.prepare('SELECT * FROM customers WHERE org_id=? AND phone LIKE ?')
    .get(user.org_id,'%'+cart.phone.slice(-9));
  const consent=cart.consent&&customer?.whatsapp_consent;
  const text=`سلتك في ${settings.business_name||'أدرى'} بانتظارك${cart.total_sar?` بقيمة ${cart.total_sar} ر.س`:''}. أكمل طلبك من المتجر.`;
  if(!consent||settings.abandoned_cart_reminder_enabled!=='1'||settings.customer_marketing_enabled!=='1')
    return {sent:false,reason:'consent_or_setting_missing',text,wa_me_link:ops.waLink(cart.phone,text),
      note:'لا تذكير فعلي دون موافقة عميل وتفعيل إدارة؛ الرابط يدوي موسوم.'};
  if(!ops.whatsappStatus(env).official_api_configured)
    return {sent:false,reason:'whatsapp_not_configured',text,wa_me_link:ops.waLink(cart.phone,text)};
  const r=await ops.whatsappSend(db,{orgId:user.org_id,phone:cart.phone,text},env,fetchImpl);
  if(r.sent)await db.prepare("UPDATE abandoned_carts SET status='reminded',reminded_at=?,updated_at=? WHERE id=?")
    .run(now(),now(),cart.id);
  return {...r,text};
}
async function linkPosCustomer(db,saleId){
  const sale=await db.prepare('SELECT * FROM pos_sales WHERE id=?').get(saleId);
  if(!sale||!sale.customer_phone)return {linked:false};
  const customer=await growth.upsertCustomer(db,sale.org_id,sale.customer_phone,sale.customer_name);
  await db.prepare('UPDATE pos_sales SET customer_id=? WHERE id=?').run(customer.id,sale.id);
  await db.prepare('UPDATE customers SET preferred_channel=?,last_seen_at=?,updated_at=? WHERE id=?')
    .run('pos',now(),now(),customer.id);
  const settings=await ops.getSettings(db,sale.org_id);
  const earned=(settings.loyalty_owner_approved==='1'&&settings.incentive_loyalty==='1')?Math.floor((sale.total_sar||0)/10)*Number(settings.loyalty_points_per_10sar||0):0;
  const already=await db.prepare("SELECT id FROM loyalty_ledger WHERE org_id=? AND customer_id=? AND kind='pos_earn' AND note=?")
    .get(sale.org_id,customer.id,'نقاط كاشير '+sale.code);
  if(earned>0&&!already)await growth.loyaltyMove(db,sale.org_id,customer.id,null,'pos_earn',earned,'نقاط كاشير '+sale.code);
  const fresh=await db.prepare('SELECT points_balance FROM customers WHERE id=?').get(customer.id);
  return {linked:true,customer_id:customer.id,points_earned:already?0:earned,points_balance:fresh.points_balance};
}
async function publicReviews(db,orgId){
  const rows=await db.prepare(`SELECT f.rating,f.complaint body,o.code order_code,f.created_at
    FROM order_feedback f JOIN orders o ON o.id=f.order_id WHERE f.org_id=? AND f.rating IS NOT NULL
    ORDER BY f.id DESC LIMIT 30`).all(orgId);
  const avg=rows.length?r2(rows.reduce((s,r)=>s+r.rating,0)/rows.length):null;
  return {rows,average:avg,count:rows.length,note:'مراجعات مرتبطة بطلبات مسلمة فقط.'};
}

/* ---------- 9) realtime operations vision ---------- */
async function realtimeOps(db,user,{date=mv.today()}={}){
  assertManager(user);
  const ids=await allowedBranchIds(db,user);
  const settings=await ops.getSettings(db,user.org_id);
  const inIds=ids.length?ids.map(()=>'?').join(','):'NULL';
  const sum=async(sql,...a)=>r2(Number((await db.prepare(sql).get(...a))?.s||0));
  const count=async(sql,...a)=>Number((await db.prepare(sql).get(...a))?.c||0);
  const yesterday=new Date(new Date(date+'T12:00:00Z').getTime()-864e5).toISOString().slice(0,10);
  const metricsFor=async d=>{
    const orderSales=await sum(`SELECT COALESCE(SUM(total_sar),0) s FROM orders WHERE org_id=? AND branch_id IN (${inIds})
      AND substr(created_at,1,10)=? AND status<>'cancelled'`,user.org_id,...ids,d);
    const posSales=await sum(`SELECT COALESCE(SUM(total_sar),0) s FROM pos_sales WHERE org_id=? AND branch_id IN (${inIds}) AND sale_date=?`,
      user.org_id,...ids,d);
    const waste=await sum(`SELECT COALESCE(SUM(l.waste_damaged+l.waste_broken+l.waste_burnt+l.waste_unfit+l.waste_internal+l.waste_adjustment),0) s
      FROM day_lines l JOIN branch_days bd ON bd.id=l.day_id WHERE bd.org_id=? AND bd.branch_id IN (${inIds}) AND bd.date=?`,
      user.org_id,...ids,d);
    const available=await sum(`SELECT COALESCE(SUM(l.carryover+l.received),0) s FROM day_lines l
      JOIN branch_days bd ON bd.id=l.day_id WHERE bd.org_id=? AND bd.branch_id IN (${inIds}) AND bd.date=?`,user.org_id,...ids,d);
    const orders=await count(`SELECT COUNT(*) c FROM orders WHERE org_id=? AND branch_id IN (${inIds}) AND substr(created_at,1,10)=?`,
      user.org_id,...ids,d);
    return {date:d,order_sales_sar:orderSales,pos_sales_sar:posSales,sales_sar:r2(orderSales+posSales),
      waste,waste_pct:available>0?r2(waste/available*100):null,orders};
  };
  const todayM=await metricsFor(date),yesterdayM=await metricsFor(yesterday);
  const labor=await laborBoard(db,user,{date}).catch(()=>({labor_cost_sar:null,labor_pct:null}));
  const deliveryRows=await db.prepare(`SELECT status,COUNT(*) c FROM orders WHERE org_id=? AND branch_id IN (${inIds})
    AND substr(created_at,1,10)=? GROUP BY status`).all(user.org_id,...ids,date);
  const late=await count(`SELECT COUNT(*) c FROM orders WHERE org_id=? AND branch_id IN (${inIds})
    AND status IN ('ready','out_for_delivery') AND updated_at<?`,user.org_id,...ids,
    new Date(Date.now()-Number(settings.order_late_minutes||60)*60000).toISOString());
  const deliveredTimes=await db.prepare(`SELECT created_at,delivered_at FROM orders WHERE org_id=? AND branch_id IN (${inIds})
    AND status='delivered' AND substr(delivered_at,1,10)=?`).all(user.org_id,...ids,date);
  const avgDelivery=deliveredTimes.length?r2(deliveredTimes.reduce((s,o)=>
    s+(new Date(o.delivered_at)-new Date(o.created_at))/60000,0)/deliveredTimes.length):null;
  // Expected profit only from entered costs; missing cost => null + reason.
  const costRows=await db.prepare(`SELECT i.product_id,SUM(i.qty) qty FROM order_items i JOIN orders o ON o.id=i.order_id
    WHERE o.org_id=? AND o.branch_id IN (${inIds}) AND substr(o.created_at,1,10)=? AND o.status<>'cancelled'
    GROUP BY i.product_id`).all(user.org_id,...ids,date);
  let productCost=0,costKnown=true;
  for(const r of costRows){
    const recipe=await db.prepare(`SELECT SUM(r.qty*(1+r.waste_pct/100)*i.unit_cost) c,COUNT(*) n,
      SUM(CASE WHEN i.unit_cost IS NULL THEN 1 ELSE 0 END) missing FROM recipe_lines r
      JOIN ingredients i ON i.id=r.ingredient_id WHERE r.org_id=? AND r.product_id=?`).get(user.org_id,r.product_id);
    if(recipe.n>0&&!recipe.missing)productCost+=Number(recipe.c||0)*r.qty;
    else{const pc=await db.prepare('SELECT unit_cost,packaging_cost FROM product_costs WHERE org_id=? AND product_id=?')
      .get(user.org_id,r.product_id);
      if(pc)productCost+=(pc.unit_cost+pc.packaging_cost)*r.qty;else costKnown=false;}
  }
  const fixed=settings.branch_daily_fixed_cost===''?null:Number(settings.branch_daily_fixed_cost)*ids.length;
  const courierCost=settings.courier_cost_per_order===''?null:
    Number(settings.courier_cost_per_order)*deliveredTimes.length;
  const expectedProfit=costKnown&&labor.labor_cost_sar!=null&&fixed!=null&&courierCost!=null
    ?r2(todayM.sales_sar-productCost-labor.labor_cost_sar-fixed-courierCost):null;
  const deviations=[];
  const pctChange=(a,b)=>b>0?r2((a-b)/b*100):null;
  const salesDev=pctChange(todayM.sales_sar,yesterdayM.sales_sar);
  if(salesDev!==null&&Math.abs(salesDev)>=Number(settings.realtime_sales_deviation_pct||20))
    deviations.push({kind:'sales',level:salesDev<0?2:1,change_pct:salesDev,
      title:`انحراف مبيعات ${salesDev}% عن أمس`});
  const wasteDev=pctChange(todayM.waste,yesterdayM.waste);
  if(wasteDev!==null&&wasteDev>=Number(settings.realtime_waste_deviation_pct||50))
    deviations.push({kind:'waste',level:2,change_pct:wasteDev,title:`ارتفاع هدر ${wasteDev}% عن أمس`});
  if(late>0)deviations.push({kind:'delivery_late',level:2,count:late,title:`${late} طلب توصيل متأخر`});
  for(const d of deviations)await ops.raiseAlert(db,{orgId:user.org_id,kind:'realtime_'+d.kind,level:d.level,
    title:d.title,details:d,dedupe:`realtime:${user.org_id}:${date}:${d.kind}`});
  return {date,today:todayM,yesterday:yesterdayM,sales_change_pct:salesDev,waste_change_pct:wasteDev,
    labor:{cost_sar:labor.labor_cost_sar,pct:labor.labor_pct,target_pct:labor.target_pct},
    delivery:{by_status:Object.fromEntries(deliveryRows.map(r=>[r.status,Number(r.c)])),
      late,avg_minutes:avgDelivery},
    expected_profit_sar:expectedProfit,
    profit_note:expectedProfit==null?'الربحية المتوقعة غير محسوبة حتى إدخال تكاليف منتجات/وصفات وعمالة وثابت ومندوب.':'محسوبة من تكاليف مدخلة فقط.',
    deviations,generated_at:now()};
}

/* ---------- 10) optional integrations (new clients only) ---------- */
const INTEGRATION_CATALOG=[
 {kind:'delivery',provider:'hungerstation',name:'HungerStation'},
 {kind:'delivery',provider:'jahez',name:'Jahez'},
 {kind:'delivery',provider:'mrsool',name:'Mrsool'},
 {kind:'delivery',provider:'keeta',name:'Keeta'},
 {kind:'accounting',provider:'qoyod',name:'Qoyod قيود'},
 {kind:'accounting',provider:'haseem',name:'حسيم Haseem'},
 {kind:'accounting',provider:'wafeq',name:'Wafeq وافق'},
 {kind:'accounting',provider:'zoho_books',name:'Zoho Books'},
 {kind:'accounting',provider:'xero',name:'Xero'},
];
function integrationEnvNames(provider){
  const p=provider.toUpperCase();
  return {api_key:`ADRA_INTEGRATION_${p}_API_KEY`,webhook_secret:`ADRA_INTEGRATION_${p}_WEBHOOK_SECRET`,
    webhook_url:`ADRA_INTEGRATION_${p}_WEBHOOK_URL`};
}
async function integrationsBoard(db,user,env=process.env){
  assertOwner(user);
  const org=await db.prepare('SELECT * FROM organizations WHERE id=?').get(user.org_id);
  const settings=await ops.getSettings(db,user.org_id);
  const rows=await db.prepare('SELECT * FROM integrations WHERE org_id=?').all(user.org_id);
  const byKey=Object.fromEntries(rows.map(r=>[r.kind+':'+r.provider,r]));
  const blocked=org.slug==='durat-alenab';
  return {restaurant:org.name,slug:org.slug,blocked_for_durat:blocked,
    enabled:settings.integrations_enabled==='1',
    rows:INTEGRATION_CATALOG.map(c=>{const r=byKey[c.kind+':'+c.provider];const names=integrationEnvNames(c.provider);
      const hasKey=!!env[names.api_key],hasWebhook=!!env[names.webhook_secret];
      return {...c,status:blocked?'blocked_durat':(r?.status||'inactive'),
        configured:hasKey||hasWebhook,has_api_key:hasKey,has_webhook_secret:hasWebhook,
        env_names:names,last_sync_at:r?.last_sync_at||null,note:r?.note||null};}),
    note:blocked?'درة العنب مستثناة: لا ربط سهل أو محاسبة أو منصات توصيل لها؛ التكاملات لعملاء أدرى الجدد فقط.'
      :'تكاملات اختيارية غير مفعلة حتى بيانات اعتماد في الخادم واعتماد مالك المطعم؛ لا مفاتيح في الواجهة.'};
}
async function configureIntegration(db,user,{kind,provider,status='inactive',config={}}={},env=process.env){
  assertOwner(user);
  const org=await db.prepare('SELECT * FROM organizations WHERE id=?').get(user.org_id);
  if(org.slug==='durat-alenab')throw err('تكاملات المنصات والمحاسبة لعملاء أدرى الجدد فقط؛ درة العنب بلا ربط خارجي','FORBIDDEN');
  const item=INTEGRATION_CATALOG.find(x=>x.kind===kind&&x.provider===provider);
  if(!item)throw err('تكامل غير معروف');
  const safeConfig={};for(const [k,v] of Object.entries(config||{}))
    if(!/(key|secret|token|password)/i.test(k))safeConfig[k]=clean(v,200);
  const settings=await ops.getSettings(db,user.org_id);
  const names=integrationEnvNames(provider);
  const hasCreds=!!(env[names.api_key]||env[names.webhook_secret]);
  const nextStatus=status==='active'?(settings.integrations_enabled==='1'&&hasCreds?'active':'inactive'):'inactive';
  await db.prepare(`INSERT INTO integrations(org_id,kind,provider,status,config_json,note,created_by,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(org_id,kind,provider) DO UPDATE SET status=excluded.status,
    config_json=excluded.config_json,note=excluded.note,updated_at=excluded.updated_at`)
    .run(user.org_id,kind,provider,nextStatus,JSON.stringify(safeConfig),
      nextStatus==='active'?'مفعّل ببيانات اعتماد خادم':'غير مفعّل حتى بيانات اعتماد وتفعيل الإدارة',
      user.id,now(),now());
  await audit(db,{orgId:user.org_id,userId:user.id,action:'integration.configure',details:{kind,provider,status:nextStatus}});
  return integrationsBoard(db,user,env);
}
async function integrationOrderWebhook(db,{provider,org_slug,payload,secret},env=process.env){
  const item=INTEGRATION_CATALOG.find(x=>x.provider===provider&&x.kind==='delivery');
  if(!item)throw err('منصة توصيل غير معروفة','NOT_FOUND');
  const org=await ops.orgBySlug(db,org_slug);
  if(!org)throw err('مطعم التكامل غير موجود','NOT_FOUND');
  if(org.slug==='durat-alenab')throw err('درة العنب بلا تكامل منصات توصيل','FORBIDDEN');
  const names=integrationEnvNames(provider);
  if(!env[names.webhook_secret])throw err('تكامل المنصة غير مفعّل: لا سر Webhook في الخادم','INTEGRATION_NOT_CONFIGURED');
  const given=String(secret||'');
  if(given.length!==env[names.webhook_secret].length||
     !crypto.timingSafeEqual(Buffer.from(given),Buffer.from(env[names.webhook_secret])))
    throw err('سر Webhook التكامل غير صحيح','FORBIDDEN');
  const settings=await ops.getSettings(db,org.id);
  const row=await db.prepare('SELECT * FROM integrations WHERE org_id=? AND kind=? AND provider=?')
    .get(org.id,'delivery',provider);
  if(settings.integrations_enabled!=='1'||row?.status!=='active')
    throw err('تكامل المنصة غير مفعّل من إدارة المطعم','FORBIDDEN');
  const externalId=clean(payload.external_id||payload.id,100);
  if(!externalId)throw err('رقم طلب المنصة الخارجي مطلوب');
  const prev=await db.prepare('SELECT id,code,status FROM orders WHERE org_id=? AND external_ref=?')
    .get(org.id,provider+':'+externalId);
  if(prev)return {...prev,idempotent:true};
  const items=[];
  for(const i of payload.items||[]){
    const p=i.product_id?await db.prepare('SELECT id FROM products WHERE id=? AND org_id=? AND active=1').get(Number(i.product_id),org.id)
      :await db.prepare('SELECT id FROM products WHERE org_id=? AND name=? AND active=1').get(org.id,clean(i.name,80));
    if(!p)throw err(`منتج منصة غير معروف: ${i.name||i.product_id}`);
    items.push({product_id:p.id,qty:Number(i.qty||1)});
  }
  const created=await ops.createOrder(db,{branch_id:Number(payload.branch_id),
    customer_name:payload.customer_name||'عميل منصة',customer_phone:payload.customer_phone,
    customer_address:payload.customer_address||null,note:`طلب ${item.name} ${externalId}`,
    items,channel:'integration_'+provider,org_id:org.id,
    fulfillment:payload.fulfillment||(payload.customer_address?'delivery':'pickup'),delivery_near:payload.delivery_near??null,customer_lat:payload.customer_lat??null,customer_lng:payload.customer_lng??null});
  await db.prepare('UPDATE orders SET external_ref=?,integration_provider=? WHERE id=?')
    .run(provider+':'+externalId,provider,created.id);
  await db.prepare(`INSERT INTO integration_events(org_id,kind,provider,external_id,status,payload_json,result_json,created_at)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(org_id,provider,external_id,kind) DO NOTHING`)
    .run(org.id,'delivery_order',provider,externalId,'imported',JSON.stringify(payload),
      JSON.stringify({order_code:created.code}),now());
  await db.prepare('UPDATE integrations SET last_sync_at=?,updated_at=? WHERE id=?').run(now(),now(),row.id);
  return {id:created.id,code:created.code,status:created.status,provider,external_id:externalId};
}
async function accountingExport(db,user,{provider='qoyod',from,to}={}){
  assertOwner(user);
  const org=await db.prepare('SELECT * FROM organizations WHERE id=?').get(user.org_id);
  if(org.slug==='durat-alenab')throw err('درة العنب بلا ربط محاسبة خارجي؛ التصدير المحاسبي لعملاء جدد فقط','FORBIDDEN');
  const start=from||mv.today().slice(0,8)+'01',end=to||mv.today();
  const orders=await db.prepare(`SELECT code,created_at,total_sar,delivery_fee,discount_sar,channel FROM orders
    WHERE org_id=? AND status='delivered' AND substr(delivered_at,1,10) BETWEEN ? AND ? ORDER BY id`)
    .all(user.org_id,start,end);
  const pos=await db.prepare(`SELECT code,sale_date,total_sar,payment_method FROM pos_sales
    WHERE org_id=? AND sale_date BETWEEN ? AND ? ORDER BY id`).all(user.org_id,start,end);
  const journal=[...orders.map(o=>({date:String(o.created_at).slice(0,10),reference:o.code,source:o.channel,
      debit_account:'النقدية/الذمم',credit_account:'إيرادات المبيعات',amount_sar:o.total_sar})),
    ...pos.map(s=>({date:s.sale_date,reference:s.code,source:'pos',debit_account:'النقدية/الشبكة',
      credit_account:'إيرادات المبيعات',amount_sar:s.total_sar}))];
  const board=await integrationsBoard(db,user);
  const integration=board.rows.find(r=>r.kind==='accounting'&&r.provider===provider);
  return {provider,from:start,to:end,journal,total_sar:r2(journal.reduce((s,j)=>s+(j.amount_sar||0),0)),
    integration_status:integration?.status||'inactive',
    note:'قيود مقترحة للمراجعة والتصدير؛ لا إرسال لمحاسبة خارجية دون تفعيل وبيانات اعتماد.'};
}

module.exports={parseCartText,conversationTurn,conversationSessions,phoneAgentStatus,phoneSimulate,
 phoneWebhook,whatsappWebhook,telnyxWhatsappWebhook,kdsBoard,kdsAction,inventoryBoard,upsertIngredient,setRecipe,adjustStock,
 deductIngredients,deductForOrder,deductForPos,proposePurchase,decidePurchase,parseInvoiceText,
 importSupplierInvoice,applySupplierInvoice,laborForecast,generateLaborDraft,laborBoard,decideLaborShift,
 attendanceClock,createApiKey,listApiKeys,revokeApiKey,authenticateApiKey,agentMenu,agentOpenApi,
 agentCreateOrder,dynamicOffers,proposeDynamicOffers,decideDynamicOffer,unifiedCustomer,
 updateCustomerConsent,saveAbandonedCart,abandonedCarts,remindAbandonedCart,linkPosCustomer,
 publicReviews,realtimeOps,INTEGRATION_CATALOG,integrationsBoard,configureIntegration,
 integrationOrderWebhook,accountingExport};
