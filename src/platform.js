'use strict';
/** ADRA platform batch (owner: «نفذها كلها», 2026-12-20).
 * Readiness, proposed subscriptions/trial, activity templates, menu import,
 * optional Saudi payment layer, WhatsApp templates, multi-restaurant owner
 * dashboard, unified customer catalogue, morning owner report, and
 * backup/monitoring/scheduled-export jobs.
 * Honesty rules: proposed prices/templates are labelled proposed; payment
 * and WhatsApp official sending stay inactive until owner credentials and
 * approval; no keys in code/UI; every org query is org-scoped. */
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { now } = require('./db');
const { audit, recordCost } = require('./audit');
const ops = require('./ops');
const mv = require('./movement');
const growth = require('./growth');
const restaurant = require('./restaurant');
const { toCsvRows, toXlsxRows } = require('./exporter');

const err = (m, code='VALIDATION') => { const e=new Error(m); e.code=code; return e; };
const clean = (s,max=200)=>String(s||'').replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim().slice(0,max);
const digits = s=>String(s||'').replace(/[٠-٩]/g,d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d));
const round2 = n=>Math.round((Number(n)||0)*100)/100;
const addDays=(date,n)=>{const d=new Date(date+'T12:00:00Z');d.setUTCDate(d.getUTCDate()+n);return d.toISOString().slice(0,10);};
const riyadhParts=(at=new Date())=>{const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Riyadh',weekday:'long',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(at).map(x=>[x.type,x.value]));
  return {date:`${p.year}-${p.month}-${p.day}`,time:`${p.hour}:${p.minute}`,day:String(p.weekday).toLowerCase()};};
function assertOwner(user){ if(user.role!=='owner') throw err('هذه الشاشة للإدارة العليا فقط','FORBIDDEN'); }

/* ---------------- 2) proposed plans + trial ---------------- */
const PLANS=[
 {code:'starter',name:'الأساسية',price_sar_monthly:149,proposed:true,
  limits:{branches:1,couriers:3,orders_monthly:1000,ai_requests_daily:30},
  features:['فرع واحد','متجر وكاشير ومستودع','3 مناديب','ذكاء بمقترحات باعتماد']},
 {code:'growth',name:'النمو',price_sar_monthly:299,proposed:true,recommended:true,
  limits:{branches:3,couriers:10,orders_monthly:5000,ai_requests_daily:90},
  features:['حتى 3 فروع','10 مناديب وخريطة تتبع','طلبات معمل وتحويلات','ذكاء وتنبيهات وتقارير']},
 {code:'pro',name:'الاحترافية',price_sar_monthly:599,proposed:true,
  limits:{branches:10,couriers:30,orders_monthly:20000,ai_requests_daily:300},
  features:['حتى 10 فروع','30 مندوباً','لوحة مالك متعدد المطاعم','تقارير صباحية وتصدير مجدول']},
];
const planByCode=code=>PLANS.find(p=>p.code===code)||PLANS[0];
function publicPlans(){return {plans:PLANS,trial_days:14,
  note:'باقات وأسعار مقترحة موسومة بانتظار اعتماد أبو مانع؛ لا تحصيل فعلي دون بوابة دفع معتمدة وبيانات اعتمادها.',
  landing_path:'/landing',trial_cta:'ابدأ تجربة 14 يوماً بمعالج مطعم جديد بالذكاء'};}
async function ensureSubscription(db,org){
  let row=await db.prepare('SELECT * FROM org_subscriptions WHERE org_id=?').get(org.id);
  if(!row){
    const start=(org.created_at||now()).slice(0,10);
    await db.prepare(`INSERT INTO org_subscriptions(org_id,plan_code,status,trial_ends_at,current_period_end,limits_json,created_at,updated_at)
      VALUES(?,'growth','trial',?,?,?, ?,?) ON CONFLICT(org_id) DO NOTHING`)
      .run(org.id,addDays(start,14),addDays(start,14),JSON.stringify(planByCode('growth').limits),now(),now());
    row=await db.prepare('SELECT * FROM org_subscriptions WHERE org_id=?').get(org.id);
  }
  const plan=planByCode(row.plan_code);
  const expired=row.status==='trial'&&row.trial_ends_at&&row.trial_ends_at<mv.today();
  return {...row,plan,limits:JSON.parse(row.limits_json||'{}'),
    effective_status:expired?'trial_expired':row.status,
    trial_days_left:row.trial_ends_at?Math.max(0,Math.round((new Date(row.trial_ends_at)-new Date(mv.today()))/864e5)):null,
    proposed:true};
}
async function subscriptionUsage(db,orgId){
  const month=mv.today().slice(0,7), today=mv.today();
  const one=async(sql,...a)=>Number((await db.prepare(sql).get(...a))?.c||0);
  return {branches:await one('SELECT COUNT(*) c FROM branches WHERE org_id=?',orgId),
    couriers:await one('SELECT COUNT(*) c FROM courier_profiles WHERE org_id=? AND active=1',orgId),
    orders_monthly:await one("SELECT COUNT(*) c FROM orders WHERE org_id=? AND substr(created_at,1,7)=?",orgId,month),
    ai_requests_today:await one("SELECT COUNT(*) c FROM cost_events WHERE org_id=? AND provider LIKE 'ai:%' AND kind='api_calls' AND substr(created_at,1,10)=?",orgId,today)};
}
async function updateSubscription(db,user,{org_id,plan_code,status}={}){
  assertOwner(user);
  const org=await db.prepare('SELECT * FROM organizations WHERE id=?').get(Number(org_id||user.org_id));
  if(!org) throw err('مطعم غير موجود','NOT_FOUND');
  const cur=await ensureSubscription(db,org);
  const plan=planByCode(plan_code||cur.plan_code);
  const nextStatus=['trial','active','past_due','cancelled'].includes(status)?status:cur.status;
  const periodEnd=nextStatus==='active'?addDays(mv.today(),30):cur.current_period_end;
  await db.prepare('UPDATE org_subscriptions SET plan_code=?,status=?,current_period_end=?,limits_json=?,updated_at=? WHERE org_id=?')
    .run(plan.code,nextStatus,periodEnd,JSON.stringify(plan.limits),now(),org.id);
  await audit(db,{orgId:org.id,userId:user.id,action:'subscription.update',details:{plan:plan.code,status:nextStatus,proposed:true}});
  return {...await ensureSubscription(db,org),usage:await subscriptionUsage(db,org.id),
    note:'تحديث إداري للباقة المقترحة؛ لا تحصيل فعلي دون بوابة دفع معتمدة.'};
}
async function createInvoice(db,user,{org_id}={}){
  assertOwner(user);
  const org=await db.prepare('SELECT * FROM organizations WHERE id=?').get(Number(org_id||user.org_id));
  if(!org) throw err('مطعم غير موجود','NOT_FOUND');
  const sub=await ensureSubscription(db,org);
  const code='INV-'+crypto.randomBytes(3).toString('hex').toUpperCase();
  const from=mv.today(),to=addDays(from,30);
  const id=Number((await db.prepare(`INSERT INTO subscription_invoices(org_id,code,plan_code,amount_sar,status,period_from,period_to,due_at,created_by,created_at)
    VALUES(?,?,?,?, 'proposed',?,?,?,?,?)`).run(org.id,code,sub.plan_code,sub.plan.price_sar_monthly,from,to,addDays(from,7),user.id,now())).lastInsertRowid);
  await audit(db,{orgId:org.id,userId:user.id,action:'subscription.invoice.propose',entity:`invoice:${id}`,details:{code,amount:sub.plan.price_sar_monthly}});
  return db.prepare('SELECT * FROM subscription_invoices WHERE id=?').get(id);
}

/* ---------------- 1) operational readiness ---------------- */
async function readiness(db,user,env=process.env){
  assertOwner(user);
  const settings=await ops.getSettings(db,user.org_id);
  const branches=await db.prepare('SELECT * FROM branches WHERE org_id=? ORDER BY id').all(user.org_id);
  let branchCfg={}; try{branchCfg=JSON.parse(settings.branch_settings_json||'{}');}catch(e){}
  const coords=branches.map(b=>{const c=branchCfg[b.id]||branchCfg[String(b.id)]||{};
    const ok=Number.isFinite(Number(c.lat))&&Number.isFinite(Number(c.lng))&&c.lat!==undefined&&c.lng!==undefined;
    return {branch_id:b.id,branch:b.name_ar,configured:ok,lat:ok?Number(c.lat):null,lng:ok?Number(c.lng):null,maps_url:c.maps_url||null};});
  const profiles=await db.prepare('SELECT * FROM courier_profiles WHERE org_id=? AND active=1 ORDER BY id').all(user.org_id);
  const courierUsers=await db.prepare("SELECT id,name,email,phone,active FROM users WHERE org_id=? AND role='courier' ORDER BY id").all(user.org_id);
  const ai=require('./ai'); const aiStatus=await ai.aiStatus(db,user,env).catch(e=>({ready:false,mode_ar:e.message,has_key:false,model:null}));
  const item=(key,label,done,detail,link)=>({key,label,status:done?'done':'pending',done:!!done,detail,link});
  const items=[
   item('delivery_approved','اعتماد رسوم التوصيل',settings.delivery_approved==='1',
     settings.delivery_approved==='1'
       ?(settings.delivery_near_free==='1'
         ?`معتمدة: مجاني للقريب ضمن ${settings.delivery_near_minutes||5} دقائق من الفرع المنفذ مهما كان المبلغ، ومجاني لطلب ${settings.delivery_free_over} ر.س فأكثر داخل عنيزة، و${settings.delivery_fee_default} ر.س للطلب تحت ${settings.delivery_free_over} ر.س والأبعد من ${settings.delivery_near_minutes||5} دقائق؛ حد أدنى ${settings.delivery_min_order} ر.س`
         :`معتمدة: رسم ${settings.delivery_fee_default}، حد أدنى ${settings.delivery_min_order}، مجاني لطلب ${settings.delivery_free_over} ر.س فأكثر`)
       :`الحالية افتراضية غير معتمدة: رسم ${settings.delivery_fee_default}، حد أدنى ${settings.delivery_min_order}، مجاني فوق ${settings.delivery_free_over} ر.س`,'settings'),
   item('work_hours_approved','اعتماد أوقات العمل وتفعيل منع الطلب خارجها',settings.work_hours_approved==='1'&&settings.work_hours_enforced==='1',
     settings.work_hours_approved==='1'
       ?`معتمدة: يومياً ${settings.open_time}–${settings.close_time_slots}${settings.close_time_slots<=settings.open_time?' بعد منتصف الليل':''} لفروع ${branches.map(b=>b.name_ar).join(' و')}؛ منع الطلب خارجها ${settings.work_hours_enforced==='1'?'مفعل':'غير مفعل'}`
       :`الحالية افتراضية غير معتمدة: ${settings.open_time}–${settings.close_time_slots}؛ الاعتماد لم يتم والمنع ${settings.work_hours_enforced==='1'?'مفعل':'غير مفعل'}`,'settings'),
   item('branch_coordinates','إحداثيات الفروع على الخريطة',coords.length&&coords.every(x=>x.configured),
     coords.map(x=>`${x.branch}: ${x.configured?'مضبوطة':'غير مدخلة'}`).join(' · '),'settings'),
   item('courier_accounts','حسابات دخول المناديب وربط ملفاتهم',profiles.length>0&&profiles.every(p=>p.user_id),
     profiles.length?profiles.map(p=>`${p.name}: ${p.user_id?'حساب دخول مرتبط':'ملف بلا حساب دخول'}`).join(' · ')
       :`لا ملفات مناديب؛ حسابات دخول مناديب موجودة: ${courierUsers.length}`,'couriers'),
   item('groq','تفعيل Groq واختبار اتصال الذكاء',aiStatus.ready,
     aiStatus.ready?`النموذج مهيأ (${aiStatus.provider}/${aiStatus.model})؛ اختبار الاتصال من الإعدادات يثبت الرد الفعلي`
       :(aiStatus.mode_ar||'غير مهيأ'),'settings'),
   item('trial_day','حركة يوم اختبارية كاملة قبل بيانات حقيقية',!!settings.trial_day_completed_at,
     settings.trial_day_completed_at?`اكتملت وسُجلت في ${settings.trial_day_completed_at}`:'لم تُسجل بعد؛ نفّذ استلاماً وطلباً وإسناداً وتسليماً وإغلاقاً تجريبياً ثم سجّل اكتمالها من هنا','day'),
   item('store_public','إظهار المطعم في تطبيق العميل الموحد',settings.store_public_enabled==='1'||user.org_slug==='durat-alenab',
     settings.store_public_enabled==='1'?'مفعّل من الإعدادات':(user.org_slug==='durat-alenab'?'درة العنب ظاهرة لأن متجرها العام قائم أصلاً':'موقوف حتى تفعيله من الإعدادات'),'settings'),
   item('payment','الدفع الإلكتروني (اختياري)',paymentStatus(settings,env).active,
     paymentStatus(settings,env).note,'platform'),
   item('whatsapp_official','واتساب الرسمي (اختياري)',ops.whatsappStatus(env).official_api_configured,
     ops.whatsappStatus(env).note,'growth'),
  ];
  const done=items.filter(x=>x.done).length;
  return {org_id:user.org_id,restaurant:user.org_name,items,branches:coords,
    couriers:{profiles:profiles.map(p=>({id:p.id,name:p.name,phone:p.phone,user_id:p.user_id,branch_ids:JSON.parse(p.branch_ids_json||'[]')})),
      accounts:courierUsers.map(u=>({id:u.id,name:u.name,email:u.email,active:u.active!==0}))},
    ai:{ready:!!aiStatus.ready,provider:aiStatus.provider,model:aiStatus.model,has_key:!!aiStatus.has_key,mode_ar:aiStatus.mode_ar},
    score:{done,total:items.length,pct:Math.round(done/items.length*100)},
    note:'الحالة من الإعدادات والبيانات الفعلية فقط؛ القيم الافتراضية لا تُعد اعتماداً.'};
}
async function markTrialDay(db,user){
  assertOwner(user);
  await ops.setSettings(db,user,{trial_day_completed_at:now()});
  await audit(db,{orgId:user.org_id,userId:user.id,action:'readiness.trial_day.complete'});
  return readiness(db,user);
}

/* ---------------- 3) activity templates ---------------- */
const ACTIVITY_TEMPLATES=[
 {code:'burger',name:'برجر',activity:'برجر ومشويات',categories:[
   {name:'البرجر',products:['برجر لحم كلاسيك','برجر دجاج مقرمش','برجر مزدوج']},
   {name:'الجوانب',products:['بطاطس مقلية','أجنحة دجاج','سلطة']},
   {name:'المشروبات',products:['عصير طازج','مشروب غازي']}],settings:{open_time:'12:00',close_time:'23:59',waste_limit_pct_proposed:5}},
 {code:'coffee_dessert',name:'قهوة وحلا',activity:'قهوة وحلويات',categories:[
   {name:'القهوة',products:['قهوة عربية','لاتيه','كابتشينو','قهوة مقطرة']},
   {name:'الحلا',products:['تشيز كيك','كيكة تمر','معمول']}],settings:{open_time:'07:00',close_time:'23:00',waste_limit_pct_proposed:5}},
 {code:'traditional',name:'مطبخ شعبي',activity:'مطبخ شعبي',categories:[
   {name:'الأطباق الرئيسية',products:['مندي دجاج','كبسة لحم','جريش','قرصان']},
   {name:'المقبلات',products:['سلطة','لبن','شوربة']}],settings:{open_time:'11:00',close_time:'23:00',waste_limit_pct_proposed:5}},
 {code:'juice',name:'عصائر',activity:'عصائر طازجة',categories:[
   {name:'العصائر',products:['عصير برتقال','عصير مانجو','عصير فراولة','خلطة خاصة']},
   {name:'السموذي',products:['سموذي توت','سموذي مانجو']}],settings:{open_time:'09:00',close_time:'23:00',waste_limit_pct_proposed:8}},
 {code:'bakery',name:'مخبز',activity:'مخبز ومعجنات',categories:[
   {name:'الخبز',products:['خبز عربي','صامولي','خبز بر']},
   {name:'المعجنات',products:['فطيرة جبن','فطيرة زعتر','كرواسون']}],settings:{open_time:'06:00',close_time:'22:00',waste_limit_pct_proposed:8}},
];
function activityTemplates(){return {rows:ACTIVITY_TEMPLATES.map(t=>({...t,proposed:true,
  price_note:'لا أسعار في القالب؛ تُدخل أسعار العميل الحقيقية قبل الاعتماد، والمنتجات والإعدادات مقترحة قابلة للتعديل والحذف.'}))};}
async function createTemplateDraft(db,user,{template_code,restaurant_name,city,branches=[]}={}){
  assertOwner(user);
  const t=ACTIVITY_TEMPLATES.find(x=>x.code===template_code);
  if(!t) throw err('قالب نشاط غير معروف');
  const name=clean(restaurant_name,80), cityName=clean(city,40);
  const branchNames=(Array.isArray(branches)?branches:String(branches||'').split(/،|,| و /))
    .map(x=>clean(x,60)).filter(Boolean).slice(0,10);
  const lines=[`اسم المطعم: ${name||'مطعم جديد'}`,`النشاط: ${t.activity}`];
  if(cityName)lines.push(`المدينة: ${cityName}`);
  if(branchNames.length)lines.push(`الفروع: ${branchNames.join('، ')}`);
  lines.push(`أوقات العمل من ${t.settings.open_time} إلى ${t.settings.close_time}`);
  lines.push('المنتجات: '+t.categories.flatMap(c=>c.products).join('، '));
  const brief=lines.join('\n');
  const draft=restaurant.parseBriefDeterministic(brief);
  // Restore template categories/units; prices remain null (never invented).
  draft.products=t.categories.flatMap(c=>c.products.map(name=>({name,category:c.name,
    unit:t.code==='bakery'?'قطعة':t.code==='juice'||t.code==='coffee_dessert'?'كوب':'وجبة',
    price:null,min_qty:1,price_source:'قالب مقترح بلا سعر — أدخل سعر العميل الحقيقي قبل الاعتماد'})));
  draft.categories=t.categories.map(c=>c.name);
  draft.settings={...draft.settings,...t.settings,delivery_fee:null,delivery_min_order:null,delivery_free_over:null};
  draft.template={code:t.code,name:t.name,proposed:true};
  draft.missing=[...new Set([...(draft.missing||[]),
    'أسعار المنتجات الحقيقية (القالب بلا أسعار)','رقم واتساب المطعم','رسوم التوصيل والحد الأدنى وحد المجاني'])];
  draft.proposed_notes=[...(draft.proposed_notes||[]),
    `قالب «${t.name}» مقترح بالكامل: عدّل أو احذف أي منتج/تصنيف/إعداد قبل الاعتماد.`];
  const id=Number((await db.prepare(`INSERT INTO restaurant_drafts(org_id,created_by,brief,draft_json,status,created_at,updated_at)
    VALUES(?,?,?,?, 'draft',?,?)`).run(user.org_id,user.id,brief,JSON.stringify(draft),now(),now())).lastInsertRowid);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'restaurant.template_draft.create',entity:`restaurant_draft:${id}`,details:{template:t.code}});
  return {id,status:'draft',mode:'activity-template',mode_ar:`قالب ${t.name} مقترح بلا أسعار؛ راجع وعدّل قبل الاعتماد`,brief,draft};
}

/* ---------------- 4) menu import ---------------- */
function parseCsv(text){
  const rows=[];let row=[],cell='',quoted=false;
  const s=String(text||'').replace(/^\uFEFF/,'');
  for(let i=0;i<s.length;i++){const c=s[i],n=s[i+1];
    if(quoted){if(c==='"'&&n==='"'){cell+='"';i++;}else if(c==='"')quoted=false;else cell+=c;}
    else if(c==='"')quoted=true;
    else if(c===','||c===';'||c==='\t'){row.push(cell.trim());cell='';}
    else if(c==='\n'){row.push(cell.trim());if(row.some(Boolean))rows.push(row);row=[];cell='';}
    else if(c!=='\r')cell+=c;}
  row.push(cell.trim());if(row.some(Boolean))rows.push(row);return rows;
}
const HEADER_MAP={name:['المنتج','اسم المنتج','الصنف','name','product','item'],
 category:['التصنيف','القسم','category'],unit:['الوحدة','unit'],
 price:['السعر','سعر','price'],min_qty:['حد أدنى','الحد الأدنى','min_qty','minimum']};
function rowsToMenu(rows){
  if(!rows.length)return {rows:[],missing:['الملف فارغ']};
  const head=rows[0].map(x=>clean(x,40).toLowerCase());
  const idx={};let hasHeader=false;
  for(const [k,names] of Object.entries(HEADER_MAP)){idx[k]=head.findIndex(h=>names.includes(h));if(idx[k]>=0)hasHeader=true;}
  const data=hasHeader?rows.slice(1):rows;
  if(!hasHeader){idx.name=0;idx.price=1;idx.category=2;idx.unit=3;idx.min_qty=4;}
  const out=[],seen=new Set();
  for(const r of data.slice(0,500)){
    const name=clean(r[idx.name],80);if(!name||seen.has(name))continue;seen.add(name);
    const rawPrice=idx.price>=0?digits(r[idx.price]).replace(/[^\d.]/g,''):'';
    const price=rawPrice!==''&&Number.isFinite(Number(rawPrice))?Number(rawPrice):null;
    out.push({name,category:idx.category>=0?clean(r[idx.category],40)||'عام':'عام',
      unit:idx.unit>=0?clean(r[idx.unit],20)||'وجبة':'وجبة',price,
      min_qty:idx.min_qty>=0?Math.max(1,Number(digits(r[idx.min_qty]))||1):1,
      price_source:price==null?'غير مذكور في الملف — يُكمل قبل التطبيق':'مذكور في ملف الاستيراد'});
  }
  return {rows:out,missing:out.filter(x=>x.price==null).map(x=>`سعر غير مذكور: ${x.name}`)};
}
function unzipEntries(buf){
  const entries={};let off=0;
  while(off+30<=buf.length&&buf.readUInt32LE(off)===0x04034b50){
    const method=buf.readUInt16LE(off+8),compSize=buf.readUInt32LE(off+18),
      nameLen=buf.readUInt16LE(off+26),extraLen=buf.readUInt16LE(off+28);
    const name=buf.slice(off+30,off+30+nameLen).toString('utf8');
    const start=off+30+nameLen+extraLen,comp=buf.slice(start,start+compSize);
    try{entries[name]=method===0?comp:method===8?zlib.inflateRawSync(comp):null;}catch(e){entries[name]=null;}
    off=start+compSize;
  }
  return entries;
}
const xmlText=s=>String(s||'').replace(/<[^>]+>/g,'').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;/g,"'");
function parseXlsx(buf){
  const e=unzipEntries(buf);
  const shared=e['xl/sharedStrings.xml']?[...e['xl/sharedStrings.xml'].toString('utf8').matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m=>xmlText(m[1])):[];
  const sheetName=Object.keys(e).find(k=>/^xl\/worksheets\/sheet\d+\.xml$/.test(k));
  if(!sheetName||!e[sheetName])throw err('ملف Excel غير صالح أو بلا ورقة بيانات');
  const xml=e[sheetName].toString('utf8'),rows=[];
  for(const rm of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)){
    const row=[];
    for(const cm of rm[1].matchAll(/<c\s+([^>]*)>([\s\S]*?)<\/c>/g)){
      const attrs=cm[1],ref=(attrs.match(/r="([A-Z]+)\d+"/)||[])[1]||'A';
      let col=0;for(const ch of ref)col=col*26+(ch.charCodeAt(0)-64);col--;
      const type=(attrs.match(/t="([^"]+)"/)||[])[1];
      const v=(cm[2].match(/<v>([\s\S]*?)<\/v>/)||[])[1];
      const inline=(cm[2].match(/<is>([\s\S]*?)<\/is>/)||[])[1];
      row[col]=type==='s'?shared[Number(v)]||'':inline?xmlText(inline):xmlText(v||'');
    }
    if(row.some(x=>String(x||'').trim()))rows.push(row.map(x=>x??''));
  }
  return rowsToMenu(rows);
}
function parseMenuText(text){
  const rows=[];
  for(const line of digits(text).split(/\n|؛|;/).map(x=>x.trim()).filter(Boolean)){
    const m=line.match(/^(.{2,80}?)\s*(?:[-–—:：]|بـ|بسعر)\s*(\d+(?:\.\d+)?)\s*(?:ريال|ر\.س)?$/);
    if(m)rows.push({name:clean(m[1]),category:'عام',unit:'وجبة',price:Number(m[2]),min_qty:1,price_source:'مذكور في النص المدخل يدوياً'});
    else if(line.length>1&&!/^(المنتجات|القائمة|المنيو)/.test(line))
      rows.push({name:clean(line),category:'عام',unit:'وجبة',price:null,min_qty:1,price_source:'غير مذكور — يُكمل قبل التطبيق'});
  }
  return {rows:rows.slice(0,500),missing:rows.filter(x=>x.price==null).map(x=>`سعر غير مذكور: ${x.name}`)};
}
async function importMenu(db,user,{filename='',content_base64='',text='',mime=''}={},{env=process.env,fetchImpl=globalThis.fetch}={}){
  assertOwner(user);
  const ext=String(filename).toLowerCase().split('.').pop();
  let parsed,status='preview',note='',sourceType=ext||'text';
  if(text){parsed=parseMenuText(text);sourceType='manual_text';note='استخراج من نص مدخل يدوياً؛ راجع الأسعار قبل التطبيق.';}
  else{
    const buf=Buffer.from(String(content_base64||''),'base64');
    if(!buf.length||buf.length>8*1024*1024)throw err('ملف المنيو فارغ أو أكبر من 8MB');
    if(ext==='csv'||mime.includes('csv'))parsed=rowsToMenu(parseCsv(buf.toString('utf8')));
    else if(ext==='xlsx')parsed=parseXlsx(buf);
    else if(['png','jpg','jpeg','webp'].includes(ext)||mime.startsWith('image/')){
      sourceType='image';
      const settings=await ops.getSettings(db,user.org_id);
      const ai=require('./ai');const cfg=await ai.aiConfig(db,user.org_id,env).catch(()=>null);
      if(settings.ai_vision_enabled==='1'&&cfg?.enabled&&cfg.has_key&&cfg.model){
        try{
          const res=await fetchImpl(`${cfg.base_url}/chat/completions`,{method:'POST',
            headers:{'Content-Type':'application/json',Authorization:`Bearer ${cfg.apiKey}`},
            body:JSON.stringify({model:cfg.model,temperature:0,response_format:{type:'json_object'},messages:[
              {role:'system',content:'استخرج منتجات المنيو من الصورة JSON فقط: {"rows":[{"name":"","category":"","unit":"","price":null,"min_qty":1}]}. لا تخترع سعراً غير ظاهر؛ غير الواضح null.'},
              {role:'user',content:[{type:'text',text:'استخرج المنيو للمراجعة البشرية.'},
                {type:'image_url',image_url:{url:`data:${mime||'image/png'};base64,${buf.toString('base64')}`}}]}]})});
          const data=await res.json().catch(()=>({}));
          if(!res.ok)throw err(`مزود الرؤية رد ${res.status}`,'AI_PROVIDER');
          const content=JSON.parse(String(data.choices?.[0]?.message?.content||'{}').replace(/^```(?:json)?|```$/g,''));
          parsed={rows:(content.rows||[]).slice(0,500).map(r=>({name:clean(r.name,80),category:clean(r.category,40)||'عام',
            unit:clean(r.unit,20)||'وجبة',price:r.price==null?null:Number(r.price),min_qty:Math.max(1,Number(r.min_qty)||1),
            price_source:r.price==null?'غير واضح في الصورة — يُكمل يدوياً':'مستخرج من الصورة بانتظار مراجعة بشرية'})).filter(r=>r.name),
            missing:[]};
          parsed.missing=parsed.rows.filter(r=>r.price==null).map(r=>`سعر غير واضح: ${r.name}`);
          note='استخراج بنموذج رؤية مفعّل من الإدارة؛ لا تطبيق قبل مراجعة بشرية لكل سعر.';
          await recordCost(db,{orgId:user.org_id,agent:'AI',kind:'api_calls',quantity:1,costSar:0,provider:`ai:${cfg.provider}:${cfg.model}`});
        }catch(e){parsed={rows:[],missing:['تعذر استخراج الصورة آلياً؛ أدخل النص يدوياً أو فعّل نموذج رؤية صالحاً']};
          status='needs_manual_ocr';note=e.message;}
      }else{parsed={rows:[],missing:['الصورة تحتاج نموذج رؤية مفعّلاً من الإعدادات أو إدخالاً يدوياً/OCR خارجياً']};
        status='needs_manual_ocr';note='لا OCR مدمج مدّعى؛ فعّل ai_vision_enabled مع مفتاح ونموذج رؤية، أو الصق نص المنيو يدوياً.';}
    }else throw err('صيغة غير مدعومة: CSV أو XLSX أو صورة PNG/JPEG/WebP أو نص يدوي');
  }
  const id=Number((await db.prepare(`INSERT INTO menu_imports(org_id,created_by,source_type,filename,status,rows_json,missing_json,note,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(user.org_id,user.id,sourceType,clean(filename,160)||null,status,
    JSON.stringify(parsed.rows),JSON.stringify(parsed.missing||[]),note,now(),now())).lastInsertRowid);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'menu.import.preview',entity:`menu_import:${id}`,details:{source_type:sourceType,rows:parsed.rows.length,status}});
  return {id,status,source_type:sourceType,rows:parsed.rows,missing:parsed.missing||[],note,
    next:'راجع وعدّل الصفوف ثم طبّقها على منتجات المطعم الحالي أو أنشئ بها مسودة مطعم جديد.'};
}
async function applyMenuImport(db,user,{import_id,rows}={}){
  assertOwner(user);
  const imp=await db.prepare('SELECT * FROM menu_imports WHERE id=? AND org_id=?').get(Number(import_id),user.org_id);
  if(!imp)throw err('استيراد منيو غير موجود','NOT_FOUND');
  const data=(Array.isArray(rows)?rows:JSON.parse(imp.rows_json||'[]')).slice(0,500);
  let created=0,updated=0;
  for(const r of data){
    const name=clean(r.name,80);if(!name)continue;
    const price=r.price==null||r.price===''?null:Number(r.price);
    if(price!==null&&(!Number.isFinite(price)||price<0))throw err(`سعر غير صالح: ${name}`);
    const cur=await db.prepare('SELECT id FROM products WHERE org_id=? AND name=?').get(user.org_id,name);
    if(cur){await db.prepare('UPDATE products SET category=?,unit=?,reference_price=?,min_qty=?,active=1,updated_at=? WHERE id=?')
      .run(clean(r.category,40)||'عام',clean(r.unit,20)||'وجبة',price,Math.max(1,Number(r.min_qty)||1),now(),cur.id);updated++;}
    else{await db.prepare(`INSERT INTO products(org_id,name,unit,category,sort_order,active,created_by,reference_price,notes,min_qty,created_at,updated_at)
      VALUES(?,?,?,?,100,1,?,?,?,?,?,?)`).run(user.org_id,name,clean(r.unit,20)||'وجبة',clean(r.category,40)||'عام',
      user.id,price,price==null?'السعر غير مذكور في استيراد المنيو — يُكمل من إدارة المنتجات':null,
      Math.max(1,Number(r.min_qty)||1),now(),now());created++;}
  }
  await db.prepare("UPDATE menu_imports SET status='applied',rows_json=?,updated_at=? WHERE id=?")
    .run(JSON.stringify(data),now(),imp.id);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'menu.import.apply',entity:`menu_import:${imp.id}`,details:{created,updated}});
  return {ok:true,created,updated,unpriced:data.filter(r=>r.price==null).length};
}

/* ---------------- 5) optional Saudi payment layer ---------------- */
function paymentStatus(settings={},env=process.env){
  const provider=(env.ADRA_PAYMENT_PROVIDER||settings.payment_provider||'').trim().toLowerCase();
  const hasSecret=!!(env.ADRA_PAYMENT_SECRET_KEY||env.MOYASAR_SECRET_KEY);
  const hasPublic=!!(env.ADRA_PAYMENT_PUBLIC_KEY||env.MOYASAR_PUBLIC_KEY);
  const hasWebhook=!!env.ADRA_PAYMENT_WEBHOOK_SECRET;
  const configured=!!provider&&hasSecret;
  const active=settings.payment_enabled==='1'&&configured;
  return {active,configured,provider:provider||null,methods:['mada','apple_pay','cash_on_delivery'],
    electronic_methods:active?['mada','apple_pay']:[],
    has_secret:hasSecret,has_public_key:hasPublic,has_webhook_secret:hasWebhook,
    note:active?'الدفع الإلكتروني مفعّل ببيانات اعتماد الخادم؛ الدفع عند الاستلام يبقى متاحاً.'
      :'الدفع الإلكتروني غير مفعّل: يلزم اعتماد أبو مانع ومزود سعودي وبيانات اعتماد في متغيرات بيئة الخادم؛ الدفع عند الاستلام يعمل.'};
}
async function createPayment(db,{code,token,method}={},settings,env=process.env,fetchImpl=globalThis.fetch){
  if(!['mada','apple_pay'].includes(method))throw err('طريقة دفع إلكترونية غير مدعومة: مدى أو Apple Pay');
  const order=await db.prepare('SELECT * FROM orders WHERE code=? AND tracking_token=?')
    .get(String(code||'').trim().toUpperCase(),String(token||''));
  if(!order)throw err('طلب غير موجود أو رابط تتبع غير صالح','NOT_FOUND');
  const st=paymentStatus(settings,env);
  if(!st.active)return {created:false,configured:st.configured,active:false,note:st.note,
    fallback:'cash_on_delivery',order_code:order.code};
  if(order.total_sar==null||!order.total_complete)throw err('إجمالي الطلب غير مكتمل؛ يُؤكد السعر قبل الدفع الإلكتروني');
  const secret=env.ADRA_PAYMENT_SECRET_KEY||env.MOYASAR_SECRET_KEY;
  let providerRef=null,checkoutUrl=null,status='created';
  if(st.provider==='moyasar'){
    const res=await fetchImpl('https://api.moyasar.com/v1/payments',{method:'POST',
      headers:{Authorization:'Basic '+Buffer.from(secret+':').toString('base64'),'Content-Type':'application/json'},
      body:JSON.stringify({amount:Math.round(order.total_sar*100),currency:'SAR',
        description:`ADRA order ${order.code}`,callback_url:env.ADRA_PAYMENT_CALLBACK_URL||undefined,
        metadata:{order_code:order.code,org_id:String(order.org_id),method}})});
    const data=await res.json().catch(()=>({}));
    if(!res.ok)throw err(`مزود الدفع رد ${res.status}: ${data.message||''}`,'PAYMENT_PROVIDER');
    providerRef=data.id||null;checkoutUrl=data.source?.transaction_url||data.url||null;status=data.status||'created';
  }else throw err(`مزود الدفع ${st.provider} مهيأ كإعداد فقط؛ يلزم محول API معتمد له قبل التحصيل`,'PAYMENT_PROVIDER');
  const id=Number((await db.prepare(`INSERT INTO payment_attempts(org_id,order_id,provider,method,amount_sar,status,provider_ref,checkout_url,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?)`).run(order.org_id,order.id,st.provider,method,order.total_sar,status,providerRef,checkoutUrl,now(),now())).lastInsertRowid);
  await db.prepare('UPDATE orders SET payment_method=?,payment_provider=?,payment_ref=?,updated_at=? WHERE id=?')
    .run(method,st.provider,providerRef,now(),order.id);
  await audit(db,{orgId:order.org_id,userId:null,action:'payment.attempt.create',entity:`order:${order.id}`,details:{method,provider:st.provider,status}});
  return {created:true,id,provider:st.provider,method,amount_sar:order.total_sar,status,provider_ref:providerRef,checkout_url:checkoutUrl};
}
async function paymentWebhook(db,payload,secretHeader,env=process.env){
  const expected=env.ADRA_PAYMENT_WEBHOOK_SECRET||'';
  if(!expected)throw err('Webhook الدفع غير مفعّل: لا سر تحقق في الخادم','PAYMENT_NOT_CONFIGURED');
  const given=String(secretHeader||'');
  if(given.length!==expected.length||!crypto.timingSafeEqual(Buffer.from(given),Buffer.from(expected)))
    throw err('سر Webhook الدفع غير صحيح','FORBIDDEN');
  const ref=payload?.id||payload?.data?.id||payload?.payment_id;
  const status=String(payload?.status||payload?.data?.status||'').toLowerCase();
  if(!ref||!status)throw err('حمولة Webhook دفع ناقصة');
  const attempt=await db.prepare('SELECT * FROM payment_attempts WHERE provider_ref=?').get(String(ref));
  if(!attempt)throw err('محاولة دفع غير موجودة','NOT_FOUND');
  await db.prepare('UPDATE payment_attempts SET status=?,updated_at=? WHERE id=?').run(status,now(),attempt.id);
  if(['paid','captured','succeeded'].includes(status))
    await db.prepare("UPDATE orders SET payment_status='paid',updated_at=? WHERE id=?").run(now(),attempt.order_id);
  await audit(db,{orgId:attempt.org_id,userId:null,action:'payment.webhook',entity:`order:${attempt.order_id}`,details:{status,provider_ref:String(ref)}});
  return {ok:true,status,order_id:attempt.order_id};
}

/* ---------------- 6) WhatsApp templates ---------------- */
const DEFAULT_WA_TEMPLATES=[
 {template_key:'order_confirmed',name:'تأكيد طلب',category:'utility',body:'مرحباً {{1}}، تم تأكيد طلبك {{2}} في {{3}}. الإجمالي {{4}} ر.س.'},
 {template_key:'order_out_for_delivery',name:'الطلب مع المندوب',category:'utility',body:'طلبك {{1}} خرج للتوصيل. رمز التسليم {{2}}. شكراً لطلبك من {{3}}.'},
 {template_key:'customer_winback',name:'استعادة عميل',category:'marketing',body:'اشتقنا لك {{1}} في {{2}}. اطلب اليوم واستخدم كوبون {{3}} عند الطلب.'},
];
async function ensureWhatsappTemplates(db,orgId,userId=null){
  for(const t of DEFAULT_WA_TEMPLATES)
    await db.prepare(`INSERT INTO whatsapp_templates(org_id,template_key,name,category,language,body,status,monthly_limit,cost_per_message_sar,created_by,created_at,updated_at)
      VALUES(?,?,?,?,'ar',?,'ready_for_meta',100,NULL,?,?,?) ON CONFLICT(org_id,template_key) DO NOTHING`)
      .run(orgId,t.template_key,t.name,t.category,t.body,userId,now(),now());
}
async function whatsappTemplates(db,user,env=process.env){
  assertOwner(user);await ensureWhatsappTemplates(db,user.org_id,user.id);
  const settings=await ops.getSettings(db,user.org_id);
  const month=mv.today().slice(0,7);
  const used=Number((await db.prepare(`SELECT COUNT(*) c FROM whatsapp_messages WHERE org_id=? AND direction='out' AND status='sent' AND substr(created_at,1,7)=?`).get(user.org_id,month)).c);
  const limit=Number(settings.whatsapp_monthly_limit||100);
  const cost=settings.whatsapp_cost_per_message_sar===''?null:Number(settings.whatsapp_cost_per_message_sar);
  const rows=await db.prepare('SELECT * FROM whatsapp_templates WHERE org_id=? ORDER BY id').all(user.org_id);
  return {rows,usage:{month,sent:used,monthly_limit:limit,remaining:Math.max(0,limit-used),
      cost_per_message_sar:cost,estimated_cost_sar:cost==null?null:round2(used*cost),
      cost_note:cost==null?'تكلفة الرسالة غير مدخلة؛ لا تُخترع وتُضبط من الإعدادات بعد معرفة تعرفة Meta/المزود.':'تكلفة تقديرية من قيمة أدخلتها الإدارة.'},
    official:ops.whatsappStatus(env),
    note:'القوالب جاهزة للاعتماد في Meta؛ الإرسال الفعلي فقط إن فُعّل WhatsApp Business واعتُمد القالب.'};
}
async function upsertWhatsappTemplate(db,user,p={}){
  assertOwner(user);await ensureWhatsappTemplates(db,user.org_id,user.id);
  const key=clean(p.template_key,60).toLowerCase().replace(/[^a-z0-9_]/g,'_');
  if(!key||!clean(p.name,80)||!clean(p.body,1000))throw err('مفتاح القالب واسمه ونصه مطلوبة');
  const status=['draft','ready_for_meta','approved','rejected'].includes(p.status)?p.status:'draft';
  await db.prepare(`INSERT INTO whatsapp_templates(org_id,template_key,name,category,language,body,status,monthly_limit,cost_per_message_sar,created_by,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(org_id,template_key) DO UPDATE SET name=excluded.name,category=excluded.category,language=excluded.language,body=excluded.body,status=excluded.status,monthly_limit=excluded.monthly_limit,cost_per_message_sar=excluded.cost_per_message_sar,updated_at=excluded.updated_at`)
    .run(user.org_id,key,clean(p.name,80),clean(p.category,30)||'utility',clean(p.language,10)||'ar',clean(p.body,1000),status,
      Math.max(0,Number(p.monthly_limit??100)||0),p.cost_per_message_sar==null||p.cost_per_message_sar===''?null:Number(p.cost_per_message_sar),
      user.id,now(),now());
  await audit(db,{orgId:user.org_id,userId:user.id,action:'whatsapp.template.upsert',details:{key,status}});
  return db.prepare('SELECT * FROM whatsapp_templates WHERE org_id=? AND template_key=?').get(user.org_id,key);
}
function renderTemplate(body,vars=[]){return String(body).replace(/\{\{(\d+)\}\}/g,(_,n)=>String(vars[Number(n)-1]??''));}
async function sendWhatsappTemplate(db,user,{template_key,phone,vars=[]}={},env=process.env,fetchImpl=globalThis.fetch){
  assertOwner(user);await ensureWhatsappTemplates(db,user.org_id,user.id);
  const t=await db.prepare('SELECT * FROM whatsapp_templates WHERE org_id=? AND template_key=?').get(user.org_id,String(template_key||''));
  if(!t)throw err('قالب واتساب غير موجود','NOT_FOUND');
  const settings=await ops.getSettings(db,user.org_id);
  const month=mv.today().slice(0,7);
  const used=Number((await db.prepare(`SELECT COUNT(*) c FROM whatsapp_messages WHERE org_id=? AND direction='out' AND status='sent' AND substr(created_at,1,7)=?`).get(user.org_id,month)).c);
  const limit=Math.min(Number(settings.whatsapp_monthly_limit||100),Number(t.monthly_limit||100));
  const text=renderTemplate(t.body,Array.isArray(vars)?vars:[]);
  const to=String(phone||'').replace(/\D/g,'');
  if(to.length<9)throw err('رقم واتساب العميل غير صالح');
  if(used>=limit)return {sent:false,reason:'monthly_limit',used,monthly_limit:limit,text,wa_me_link:ops.waLink(to,text)};
  const official=ops.whatsappStatus(env);
  if(!official.official_api_configured||t.status!=='approved'){
    const reason=!official.official_api_configured?'whatsapp_not_configured':'template_not_approved';
    await db.prepare('INSERT INTO whatsapp_messages(org_id,direction,phone,body,status,created_at) VALUES(?,?,?,?,?,?)')
      .run(user.org_id,'out',to,text,reason,now());
    return {sent:false,reason,text,wa_me_link:ops.waLink(to,text),
      note:reason==='whatsapp_not_configured'?official.note:'القالب غير معتمد في Meta بعد؛ الرابط اليدوي فقط.'};
  }
  const res=await fetchImpl(`https://graph.facebook.com/v21.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`,{method:'POST',
    headers:{Authorization:`Bearer ${env.WHATSAPP_TOKEN}`,'Content-Type':'application/json'},
    body:JSON.stringify({messaging_product:'whatsapp',to,type:'template',template:{name:t.template_key,
      language:{code:t.language||'ar'},components:vars.length?[{type:'body',parameters:vars.map(v=>({type:'text',text:String(v)}))}]:[]}})});
  const data=await res.json().catch(()=>({}));
  const ok=res.ok&&data.messages?.[0]?.id;
  await db.prepare('INSERT INTO whatsapp_messages(org_id,direction,phone,body,status,provider_id,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(user.org_id,'out',to,text,ok?'sent':'failed',data.messages?.[0]?.id||null,now());
  const cost=settings.whatsapp_cost_per_message_sar===''?null:Number(settings.whatsapp_cost_per_message_sar);
  return {sent:!!ok,provider_id:data.messages?.[0]?.id||null,text,used:used+(ok?1:0),monthly_limit:limit,
    estimated_cost_sar:cost==null?null:round2((used+(ok?1:0))*cost),error:ok?null:(data.error?.message||res.status)};
}

/* ---------------- 7) multi-restaurant owner dashboard ---------------- */
async function orgMetrics(db,org){
  const today=mv.today(),month=today.slice(0,7);
  const one=async(sql,...a)=>Number((await db.prepare(sql).get(...a))?.c||0);
  const sum=async(sql,...a)=>round2(Number((await db.prepare(sql).get(...a))?.s||0));
  const sub=await ensureSubscription(db,org);
  const invoices=await db.prepare('SELECT * FROM subscription_invoices WHERE org_id=? ORDER BY id DESC LIMIT 5').all(org.id);
  const waste=await sum(`SELECT COALESCE(SUM(l.waste_damaged+l.waste_broken+l.waste_burnt+l.waste_unfit+l.waste_internal+l.waste_adjustment),0) s
    FROM day_lines l JOIN branch_days d ON d.id=l.day_id WHERE d.org_id=? AND d.date=?`,org.id,today);
  return {org_id:org.id,name:org.name,slug:org.slug,store_path:`/store/${org.slug}`,
    branches:await one('SELECT COUNT(*) c FROM branches WHERE org_id=?',org.id),
    products:await one('SELECT COUNT(*) c FROM products WHERE org_id=? AND active=1',org.id),
    couriers:await one('SELECT COUNT(*) c FROM courier_profiles WHERE org_id=? AND active=1',org.id),
    orders_today:await one("SELECT COUNT(*) c FROM orders WHERE org_id=? AND substr(created_at,1,10)=?",org.id,today),
    orders_month:await one("SELECT COUNT(*) c FROM orders WHERE org_id=? AND substr(created_at,1,7)=?",org.id,month),
    revenue_delivered_month_sar:await sum("SELECT COALESCE(SUM(total_sar),0) s FROM orders WHERE org_id=? AND status='delivered' AND substr(delivered_at,1,7)=?",org.id,month),
    pos_today_sar:await sum('SELECT COALESCE(SUM(total_sar),0) s FROM pos_sales WHERE org_id=? AND sale_date=?',org.id,today),
    waste_today:waste,
    open_alerts:await one("SELECT COUNT(*) c FROM alerts WHERE org_id=? AND status='open'",org.id),
    open_orders:await one("SELECT COUNT(*) c FROM orders WHERE org_id=? AND status IN ('new','confirmed','preparing','ready','out_for_delivery')",org.id),
    subscription:{plan_code:sub.plan_code,plan_name:sub.plan.name,status:sub.effective_status,
      trial_ends_at:sub.trial_ends_at,trial_days_left:sub.trial_days_left,limits:sub.limits,
      usage:await subscriptionUsage(db,org.id),proposed:true},
    invoices:invoices.map(i=>({...i,proposed:i.status==='proposed'})),
    health:(await db.prepare("SELECT kind,status,details_json,created_at FROM platform_jobs WHERE org_id=? AND kind='monitor' ORDER BY id DESC LIMIT 1").get(org.id))||null};
}
async function ownerDashboard(db,user){
  assertOwner(user);
  const orgs=await db.prepare('SELECT * FROM organizations ORDER BY id').all();
  const rows=[];for(const org of orgs)rows.push(await orgMetrics(db,org));
  return {rows,plans:publicPlans(),
    totals:{restaurants:rows.length,orders_today:rows.reduce((s,r)=>s+r.orders_today,0),
      open_alerts:rows.reduce((s,r)=>s+r.open_alerts,0),
      proposed_monthly_sar:rows.reduce((s,r)=>s+(r.subscription.status==='cancelled'?0:planByCode(r.subscription.plan_code).price_sar_monthly),0)},
    note:'لوحة مالك معزولة البيانات لكل مطعم؛ الاشتراكات والفواتير مقترحة ولا تحصيل دون بوابة دفع معتمدة.'};
}

/* ---------------- 8) unified customer app ---------------- */
async function publicRestaurants(db,{q=''}={}){
  const orgs=await db.prepare('SELECT * FROM organizations ORDER BY id').all();const rows=[];
  const needle=clean(q,80).toLowerCase();
  for(const org of orgs){
    const settings=await ops.getSettings(db,org.id);
    const enabled=settings.store_public_enabled==='1'||org.slug==='durat-alenab';
    if(!enabled)continue;
    const products=await db.prepare('SELECT id,name,unit,category,reference_price FROM products WHERE org_id=? AND active=1 ORDER BY sort_order,id LIMIT 100').all(org.id);
    const branches=await db.prepare('SELECT id,name_ar,city FROM branches WHERE org_id=? ORDER BY id').all(org.id);
    const hay=[org.name,settings.business_name,settings.business_city,settings.restaurant_activity,
      ...products.map(p=>p.name+' '+p.category)].join(' ').toLowerCase();
    if(needle&&!hay.includes(needle))continue;
    rows.push({org_id:org.id,name:settings.business_name||org.name,slug:org.slug,
      activity:settings.restaurant_activity||'',city:settings.business_city||branches[0]?.city||'',
      store_path:`/store/${org.slug}`,branches,products:products.map(p=>({...p,price:p.reference_price})),
      whatsapp_number:settings.whatsapp_number||''});
  }
  return {rows,note:'لا يظهر إلا مطعم مفعّل للعميل؛ درة العنب ظاهرة لقيام متجرها العام، وغيرها يحتاج تفعيل store_public_enabled.'};
}

/* ---------------- 9) morning owner report ---------------- */
async function morningReport(db,user,{org_id,date=mv.today()}={}){
  assertOwner(user);
  const org=await db.prepare('SELECT * FROM organizations WHERE id=?').get(Number(org_id||user.org_id));
  if(!org)throw err('مطعم غير موجود','NOT_FOUND');
  const branches=await db.prepare('SELECT * FROM branches WHERE org_id=? ORDER BY id').all(org.id);
  const fakeOwner={...user,org_id:org.id,branches};
  const branchRows=[];
  for(const b of branches){
    const view=await mv.dayView(db,fakeOwner,b.id,date).catch(()=>null);
    const orders=await db.prepare(`SELECT status,COUNT(*) c,COALESCE(SUM(total_sar),0) s FROM orders
      WHERE org_id=? AND branch_id=? AND substr(created_at,1,10)=? GROUP BY status`).all(org.id,b.id,date);
    branchRows.push({branch_id:b.id,branch:b.name_ar,status_ar:view?.day.status_ar||'غير معروف',
      totals:view?.totals||null,orders:Object.fromEntries(orders.map(o=>[o.status,{count:Number(o.c),total_sar:round2(o.s)}]))});
  }
  const alerts=await db.prepare("SELECT kind,level,title,created_at FROM alerts WHERE org_id=? AND status='open' ORDER BY id DESC LIMIT 20").all(org.id);
  const pos=round2(Number((await db.prepare('SELECT COALESCE(SUM(total_sar),0) s FROM pos_sales WHERE org_id=? AND sale_date=?').get(org.id,date)).s));
  const delivered=await db.prepare(`SELECT COUNT(*) c,COALESCE(SUM(total_sar),0) s FROM orders
    WHERE org_id=? AND status='delivered' AND substr(delivered_at,1,10)=?`).get(org.id,date);
  const metrics={date,branches:branchRows,pos_sar:pos,
    delivered_orders:Number(delivered.c),delivered_revenue_sar:round2(delivered.s),open_alerts:alerts};
  const body=`تقرير مالك ${org.name} الصباحي ليوم ${date}: `+
    branchRows.map(b=>`${b.branch} (${b.status_ar}) مباع محسوب ${b.totals?.sold??'—'}، هدر ${b.totals?.waste??'—'}، متبقٍ ${b.totals?.remaining??'—'}`).join(' | ')+
    `. طلبات مسلمة ${metrics.delivered_orders} بقيمة ${metrics.delivered_revenue_sar} ر.س، كاشير ${pos} ر.س، تنبيهات مفتوحة ${alerts.length}`+
    (alerts.length?`: ${alerts.slice(0,3).map(a=>a.title).join('؛ ')}`:'')+'.';
  await db.prepare(`INSERT INTO owner_reports(org_id,report_date,body,metrics_json,created_by,created_at)
    VALUES(?,?,?,?,?,?) ON CONFLICT(org_id,report_date) DO UPDATE SET body=excluded.body,metrics_json=excluded.metrics_json,created_by=excluded.created_by,created_at=excluded.created_at`)
    .run(org.id,date,body,JSON.stringify(metrics),user.id,now());
  await audit(db,{orgId:org.id,userId:user.id,action:'owner_report.generate',details:{date}});
  const settings=await ops.getSettings(db,org.id);
  return {org_id:org.id,restaurant:org.name,date,body,metrics,
    schedule:{enabled:settings.owner_report_enabled==='1',time:settings.owner_report_time,
      note:'الجدولة داخل النظام عبر تشغيل المهام المستحقة؛ لا مجدول خارجي يدّعى على Vercel دون إعداد Cron من أبو مانع.'},
    voice_note:'زر القراءة الصوتية يستخدم صوت المتصفح اختيارياً.'};
}
async function listOwnerReports(db,user){
  assertOwner(user);
  const rows=await db.prepare('SELECT * FROM owner_reports WHERE org_id=? ORDER BY report_date DESC,id DESC LIMIT 30').all(user.org_id);
  return {rows:rows.map(r=>({...r,metrics:JSON.parse(r.metrics_json)}))};
}

/* ---------------- 10) backup / monitoring / scheduled export ---------------- */
async function recordJob(db,orgId,userId,kind,status,details,content=null){
  const id=Number((await db.prepare(`INSERT INTO platform_jobs(org_id,kind,status,details_json,content,created_by,created_at,finished_at)
    VALUES(?,?,?,?,?,?,?,?)`).run(orgId,kind,status,JSON.stringify(details||{}),content,userId,now(),now())).lastInsertRowid);
  return db.prepare('SELECT id,org_id,kind,status,details_json,created_by,created_at,finished_at FROM platform_jobs WHERE id=?').get(id);
}
async function healthCheck(db,{orgSlug=null,measureCatalog=false}={}){
  const started=Date.now();let dbOk=false,catalogMs=null,error=null;
  try{await db.prepare('SELECT 1 AS ok').get();dbOk=true;
    if(measureCatalog){const t=Date.now();await ops.storeCatalog(db,orgSlug);catalogMs=Date.now()-t;}
  }catch(e){error=e.message;}
  return {ok:dbOk,db_ok:dbOk,engine:db.engine,latency_ms:Date.now()-started,catalog_ms:catalogMs,error,at:now()};
}
async function monitorRun(db,user,env=process.env){
  assertOwner(user);
  const org=await db.prepare('SELECT * FROM organizations WHERE id=?').get(user.org_id);
  const settings=await ops.getSettings(db,user.org_id);
  const health=await healthCheck(db,{orgSlug:org.slug,measureCatalog:true});
  const threshold=Number(settings.health_slow_catalog_ms||1500);
  const slow=health.catalog_ms!==null&&health.catalog_ms>threshold;
  let alertCreated=false;
  if(!health.ok||slow){
    alertCreated=await ops.raiseAlert(db,{orgId:user.org_id,kind:'platform_health',level:health.ok?1:2,
      title:health.ok?`بطء متجر ${org.name}: الكتالوج ${health.catalog_ms}ms فوق حد ${threshold}ms`:`عطل قاعدة بيانات ${org.name}`,
      details:health,dedupe:`platform_health:${user.org_id}:${mv.today()}:${new Date().getUTCHours()}`});
  }
  const job=await recordJob(db,user.org_id,user.id,'monitor',health.ok?'completed':'failed',
    {...health,threshold_ms:threshold,slow,alert_created:alertCreated});
  return {health,threshold_ms:threshold,slow,alert_created:alertCreated,job,
    note:'فحص عند الطلب أو عبر تشغيل المهام المستحقة؛ مراقبة خارجية مستمرة تحتاج Cron/خدمة مراقبة يضبطها أبو مانع.'};
}
async function orgSnapshot(db,orgId){
  const org=await db.prepare('SELECT id,name,slug,created_at FROM organizations WHERE id=?').get(orgId);
  if(!org)throw err('مطعم غير موجود','NOT_FOUND');
  const settingsRows=await db.prepare('SELECT key,value FROM settings WHERE org_id=? ORDER BY key').all(orgId);
  const data={format:'adra-org-snapshot-v1',exported_at:now(),organization:org,
    branches:await db.prepare('SELECT id,name_ar,name_en,city,slug FROM branches WHERE org_id=? ORDER BY id').all(orgId),
    products:await db.prepare('SELECT name,unit,category,sort_order,active,reference_price,notes,waste_limit_pct,barcode,min_qty FROM products WHERE org_id=? ORDER BY id').all(orgId),
    settings:Object.fromEntries(settingsRows.map(r=>[r.key,r.value])),
    coupons:await db.prepare('SELECT code,name,kind,value,min_subtotal,max_uses,per_phone_limit,starts_at,expires_at,active FROM coupons WHERE org_id=? ORDER BY id').all(orgId),
    whatsapp_templates:await db.prepare('SELECT template_key,name,category,language,body,status,monthly_limit,cost_per_message_sar FROM whatsapp_templates WHERE org_id=? ORDER BY id').all(orgId),
    subscription:await ensureSubscription(db,org),
    counts:{orders:Number((await db.prepare('SELECT COUNT(*) c FROM orders WHERE org_id=?').get(orgId)).c),
      branch_days:Number((await db.prepare('SELECT COUNT(*) c FROM branch_days WHERE org_id=?').get(orgId)).c)}};
  const checksum=crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
  return {...data,checksum};
}
async function backupRun(db,user){
  assertOwner(user);
  const snapshot=await orgSnapshot(db,user.org_id);
  const content=JSON.stringify(snapshot,null,2);
  const job=await recordJob(db,user.org_id,user.id,'backup','completed',
    {format:snapshot.format,checksum:snapshot.checksum,bytes:Buffer.byteLength(content),counts:snapshot.counts,
     scope:'لقطة منطقية لإعدادات ومنتجات وكوبونات وقوالب واشتراك المطعم؛ ليست نسخة قاعدة كاملة ولا تشمل كلمات مرور أو طلبات تفصيلية.'},content);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'platform.backup.run',details:{job_id:job.id,checksum:snapshot.checksum}});
  return {job,checksum:snapshot.checksum,download_path:`/api/platform/jobs/${job.id}/download`,
    note:'في Neon/Postgres النسخة الكاملة عبر PITR أو pg_dump؛ هذه لقطة منطقية قابلة للتنزيل والتحقق والاستعادة الجزئية الآمنة.'};
}
function verifySnapshot(snapshot){
  if(!snapshot||snapshot.format!=='adra-org-snapshot-v1'||!snapshot.organization)throw err('ملف لقطة أدرى غير صالح');
  const {checksum,...data}=snapshot;
  const actual=crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
  if(checksum!==actual)throw err('بصمة اللقطة لا تطابق محتواها؛ لا استعادة');
  return {ok:true,checksum,organization:data.organization,
    counts:{branches:data.branches?.length||0,products:data.products?.length||0,coupons:data.coupons?.length||0}};
}
async function restoreSnapshot(db,user,{snapshot,confirm}={}){
  assertOwner(user);
  const verified=verifySnapshot(snapshot);
  if(confirm!=='استعيد')throw err('اكتب «استعيد» تأكيداً صريحاً قبل الاستعادة');
  let products=0,settings=0,coupons=0,templates=0;
  for(const [k,v] of Object.entries(snapshot.settings||{})){
    await db.prepare('INSERT INTO settings(org_id,key,value) VALUES(?,?,?) ON CONFLICT(org_id,key) DO UPDATE SET value=excluded.value')
      .run(user.org_id,k,String(v??''));settings++;}
  for(const p of snapshot.products||[]){
    const cur=await db.prepare('SELECT id FROM products WHERE org_id=? AND name=?').get(user.org_id,p.name);
    if(cur)await db.prepare('UPDATE products SET unit=?,category=?,sort_order=?,active=?,reference_price=?,notes=?,waste_limit_pct=?,barcode=?,min_qty=?,updated_at=? WHERE id=?')
      .run(p.unit,p.category,p.sort_order,p.active,p.reference_price,p.notes,p.waste_limit_pct,p.barcode,p.min_qty,now(),cur.id);
    else await db.prepare(`INSERT INTO products(org_id,name,unit,category,sort_order,active,created_by,reference_price,notes,waste_limit_pct,barcode,min_qty,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(user.org_id,p.name,p.unit,p.category,p.sort_order,p.active,user.id,
      p.reference_price,p.notes,p.waste_limit_pct,p.barcode,p.min_qty,now(),now());
    products++;}
  for(const c of snapshot.coupons||[]){
    await db.prepare(`INSERT INTO coupons(org_id,code,name,kind,value,min_subtotal,max_uses,per_phone_limit,starts_at,expires_at,active,created_by,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(org_id,code) DO UPDATE SET name=excluded.name,kind=excluded.kind,value=excluded.value,min_subtotal=excluded.min_subtotal,max_uses=excluded.max_uses,per_phone_limit=excluded.per_phone_limit,starts_at=excluded.starts_at,expires_at=excluded.expires_at,active=excluded.active`)
      .run(user.org_id,c.code,c.name,c.kind,c.value,c.min_subtotal,c.max_uses,c.per_phone_limit,c.starts_at,c.expires_at,c.active,user.id,now());coupons++;}
  for(const t of snapshot.whatsapp_templates||[]){
    await upsertWhatsappTemplate(db,user,t);templates++;}
  const job=await recordJob(db,user.org_id,user.id,'restore','completed',{verified,products,settings,coupons,templates});
  await audit(db,{orgId:user.org_id,userId:user.id,action:'platform.restore',details:{checksum:verified.checksum,products,settings,coupons,templates}});
  return {ok:true,verified,restored:{products,settings,coupons,templates},job,
    note:'استعادة جزئية آمنة للإعدادات والمنتجات والكوبونات والقوالب فقط؛ لا طلبات أو مستخدمون أو كلمات مرور.'};
}
async function scheduledExportRun(db,user,{org_id}={}){
  assertOwner(user);
  const org=await db.prepare('SELECT * FROM organizations WHERE id=?').get(Number(org_id||user.org_id));
  if(!org)throw err('مطعم غير موجود','NOT_FOUND');
  const settings=await ops.getSettings(db,org.id);
  const fakeOwner={...user,org_id:org.id,branches:await db.prepare('SELECT * FROM branches WHERE org_id=?').all(org.id)};
  const data=await growth.weeklyExportRows(db,fakeOwner,{});
  const headers=['النوع','التاريخ/الوقت','الفرع','المنتج/رقم الطلب','الحالة','المتاح/الأصناف','المباع/الخصم','الهدر/رسوم التوصيل','المتبقي/الإجمالي','ملاحظة'];
  const rows=[...data.movement.map(r=>['حركة كميات',r.date,r.branch,r.product,r.status_ar,r.available,r.sold,r.waste_total,r.remaining,r.note||'']),
    ...data.orders.map(o=>['طلب',o.created_at,o.branch,o.code,o.status,o.subtotal_sar,o.discount_sar,o.delivery_fee,o.total_sar,
      [o.fulfillment,o.scheduled_slot,o.coupon_code].filter(Boolean).join(' · ')])];
  const format=settings.export_schedule_format==='xlsx'?'xlsx':'csv';
  const content=format==='xlsx'?toXlsxRows(headers,rows).toString('base64'):toCsvRows(headers,rows);
  await db.prepare('INSERT INTO export_runs(org_id,format,period_from,period_to,rows_count,created_by,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(org.id,format,data.from,data.to,rows.length,user.id,now());
  const job=await recordJob(db,org.id,user.id,'scheduled_export','completed',
    {format,from:data.from,to:data.to,rows:rows.length,encoding:format==='xlsx'?'base64':'utf8'},content);
  return {job,format,from:data.from,to:data.to,rows:rows.length,download_path:`/api/platform/jobs/${job.id}/download`};
}
async function listJobs(db,user){
  assertOwner(user);
  const rows=await db.prepare(`SELECT id,org_id,kind,status,details_json,created_by,created_at,finished_at,
    CASE WHEN content IS NULL THEN 0 ELSE 1 END has_download FROM platform_jobs WHERE org_id=? ORDER BY id DESC LIMIT 50`).all(user.org_id);
  return {rows:rows.map(r=>({...r,details:JSON.parse(r.details_json||'{}')}))};
}
async function jobDownload(db,user,id){
  assertOwner(user);
  const job=await db.prepare('SELECT * FROM platform_jobs WHERE id=? AND org_id=?').get(Number(id),user.org_id);
  if(!job||job.content==null)throw err('ملف مهمة غير موجود','NOT_FOUND');
  const details=JSON.parse(job.details_json||'{}');
  if(job.kind==='scheduled_export'&&details.format==='xlsx')
    return {body:Buffer.from(job.content,'base64'),type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      filename:`adra-export-${job.id}.xlsx`};
  if(job.kind==='scheduled_export')return {body:job.content,type:'text/csv; charset=utf-8',filename:`adra-export-${job.id}.csv`};
  return {body:job.content,type:'application/json; charset=utf-8',filename:`adra-backup-${job.id}.json`};
}
async function runDueJobs(db,user,env=process.env,at=new Date()){
  assertOwner(user);
  const parts=riyadhParts(at),orgs=await db.prepare('SELECT * FROM organizations ORDER BY id').all(),results=[];
  for(const org of orgs){
    const settings=await ops.getSettings(db,org.id);
    const due=(enabled,day,time)=>enabled==='1'&&(!day||day===parts.day)&&parts.time>=(time||'00:00');
    const already=async kind=>!!await db.prepare(`SELECT id FROM platform_jobs WHERE org_id=? AND kind=? AND substr(created_at,1,10)=?`)
      .get(org.id,kind,parts.date);
    if(due(settings.owner_report_enabled,null,settings.owner_report_time)&&!await already('morning_report')){
      const r=await morningReport(db,user,{org_id:org.id,date:parts.date});
      await recordJob(db,org.id,user.id,'morning_report','completed',{date:parts.date});
      results.push({org_id:org.id,kind:'morning_report',date:r.date});}
    if(due(settings.export_schedule_enabled,settings.export_schedule_day,settings.export_schedule_time)&&!await already('scheduled_export')){
      const r=await scheduledExportRun(db,user,{org_id:org.id});results.push({org_id:org.id,kind:'scheduled_export',job_id:r.job.id});}
    if(due(settings.backup_schedule_enabled,settings.backup_schedule_day,settings.backup_schedule_time)&&!await already('backup')){
      const fake={...user,org_id:org.id};const r=await backupRun(db,fake);results.push({org_id:org.id,kind:'backup',job_id:r.job.id});}
  }
  const monitor=await monitorRun(db,user,env);
  return {at:parts,results,monitor:{ok:monitor.health.ok,catalog_ms:monitor.health.catalog_ms,slow:monitor.slow},
    note:'تشغيل مستحق داخل النظام عند استدعائه؛ الجدولة الخارجية المستمرة تحتاج Vercel Cron أو مجدولاً يضبطه أبو مانع لاستدعاء هذا المسار.'};
}

module.exports={PLANS,publicPlans,ensureSubscription,subscriptionUsage,updateSubscription,createInvoice,
 readiness,markTrialDay,ACTIVITY_TEMPLATES,activityTemplates,createTemplateDraft,
 parseCsv,parseXlsx,parseMenuText,rowsToMenu,importMenu,applyMenuImport,
 paymentStatus,createPayment,paymentWebhook,DEFAULT_WA_TEMPLATES,whatsappTemplates,
 upsertWhatsappTemplate,sendWhatsappTemplate,renderTemplate,ownerDashboard,orgMetrics,
 publicRestaurants,morningReport,listOwnerReports,healthCheck,monitorRun,orgSnapshot,
 backupRun,verifySnapshot,restoreSnapshot,scheduledExportRun,listJobs,jobDownload,runDueJobs,riyadhParts};
