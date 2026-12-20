'use strict';
/** ADRA restaurant onboarding wizard (owner request 2026-12-20).
 * Owner writes a free-text brief; AI (Groq/any OpenAI-compatible provider
 * when configured) or a deterministic local parser turns it into a FULL
 * draft: org, branches, categories, products, store/delivery/hours settings,
 * proposed roles (no passwords), cashier/warehouse/factory/courier templates,
 * proposed alert/waste limits. Nothing is created until the owner reviews
 * the draft and approves. Prices/contacts/products are NEVER invented:
 * anything not in the brief is null + a missing-question. Approval creates
 * an isolated org with its own store path /store/<slug>; Durat Alenab data
 * is untouched. Owner can switch the active restaurant; every other user
 * only ever sees their own org. */
const { now } = require('./db');
const { audit, recordCost } = require('./audit');
const ops = require('./ops');

const err = (m, code='VALIDATION') => { const e=new Error(m); e.code=code; return e; };
const clean = (s, max=200) => String(s||'').replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim().slice(0,max);
const digits = s => String(s||'').replace(/[٠-٩]/g, d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[۰-۹]/g, d=>'۰۱۲۳۴۵۶۷۸۹'.indexOf(d));
const norm = s => digits(s).replace(/[ً-ٰٟ]/g,'').replace(/إ|أ|آ/g,'ا').replace(/ة/g,'ه').replace(/ى/g,'ي').toLowerCase();

function slugify(name, fallback='restaurant') {
  const latin = String(name||'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'');
  return latin || fallback;
}
const UNITS = ['وجبة','حبة','علبة','صحن','كيلو','كوب','قطعة','بوكس','ساندويتش','بيتزا','لتر','غرام','شخص'];
const ACTIVITIES = [
  [/برجر|burger/i,'برجر'],[/بيتزا|pizza/i,'بيتزا'],[/شاورما/i,'شاورما'],[/سوشي|ياباني/i,'سوشي'],
  [/مشويات|مشاوي|كباب/i,'مشويات'],[/مأكولات بحرية|سمك|روبيان/i,'مأكولات بحرية'],
  [/حلويات|كيك|شوكولاتة/i,'حلويات وضيافة'],[/قهوة|كافيه|مقهى/i,'قهوة ومقهى'],
  [/فطور|إفطار/i,'فطور'],[/إيطالي|باستا|مكرونة/i,'إيطالي'],[/هندي/i,'هندي'],
  [/صيني|آسيوي/i,'آسيوي'],[/مكسيكي|تاكو/i,'مكسيكي'],[/صحي|سلطات/i,'أكل صحي'],
  [/ورق عنب|محاشي/i,'محاشي وورق عنب'],[/مندي|كبسة|رز/i,'رز ومندي'],[/فول|تميس|شعبي/i,'أكل شعبي'],
];
const CITIES = ['عنيزة','بريدة','الرياض','جدة','الدمام','الخبر','مكة','المدينة','الرس','حائل','تبوك','أبها','الطائف','الجبيل','ينبع','الأحساء','القصيم'];

function parseTime(t) {
  const m = digits(t).match(/(\d{1,2})(?::(\d{2}))?\s*(ص|صباح|م|مساء|pm|am)?/i);
  if (!m) return null;
  let h = Number(m[1]); const min = Number(m[2]||0);
  if (/م|مساء|pm/i.test(m[3]||'') && h < 12) h += 12;
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2,'0')}:${String(min).padStart(2,'0')}`;
}

/** Deterministic local parser: extracts only what is written, in simple
 * Arabic formats. Used when no LLM is configured, and as the safety net
 * that validates LLM output (prices/phones must exist in the brief). */
function parseBriefDeterministic(briefRaw) {
  const brief = digits(String(briefRaw||'')).slice(0, 8000);
  const lines = brief.split(/\n|؛|;/).map(l=>l.trim()).filter(Boolean);
  const flat = brief.replace(/\s+/g,' ');
  const draft = {
    restaurant: { name:'', slug:'', city:'', activity:'', whatsapp:'' },
    branches: [], categories: [], products: [],
    settings: { open_time:'', close_time:'', delivery_fee:null, delivery_min_order:null,
      delivery_free_over:null, waste_limit_pct_proposed:5 },
    roles_proposed: [], templates: {}, missing: [], proposed_notes: [],
  };
  // name
  const nameLine = lines.find(l=>/^(اسم المطعم|المطعم اسمه|اسمه)\s*[:：]/.test(l));
  let m = nameLine ? nameLine.match(/[:：]\s*(.{2,60})$/) : null;
  if (!m) m = flat.match(/مطعم\s+«([^»]{2,50})»/) || (lines[0]||'').match(/^مطعم\s+(.{2,50})$/);
  if (m) draft.restaurant.name = clean(m[1].replace(/\s+(في|بمدينة|نشاطه|يقدم|متخصص).*$/,''));
  // activity
  const actLine = lines.find(l=>/^(النشاط|نشاطه)\s*[:：]/.test(l));
  const act = actLine ? actLine.match(/[:：]\s*(.{2,60})$/) : flat.match(/(?:متخصص في|يقدم|نوع الأكل)\s*[:：]?\s*([^،.]{2,60})/);
  if (act) draft.restaurant.activity = clean(act[1]);
  else { const hit = ACTIVITIES.find(([re])=>re.test(flat)); if (hit) draft.restaurant.activity = hit[1]; }
  // city
  const cityLine = lines.find(l=>/^المدينة\s*[:：]/.test(l));
  const cityM = cityLine ? cityLine.match(/[:：]\s*(\S{2,30})/) : flat.match(/(?:بمدينة|في مدينة)\s+([^\s،.]{2,30})/);
  if (cityM) draft.restaurant.city = clean(cityM[1]);
  else { const c = CITIES.find(c=>flat.includes(c)); if (c) draft.restaurant.city = c; }
  // whatsapp / phone
  const phone = flat.match(/(?:\+?966|0)?5\d{8}/);
  if (phone) draft.restaurant.whatsapp = phone[0].replace(/\D/g,'').replace(/^0/,'966');
  // branches
  const branchSet = new Set();
  const branchesLine = lines.find(l=>/^(الفروع|فروعنا|لدينا فروع|عدد الفروع)/.test(l));
  if (branchesLine) {
    const after = branchesLine.replace(/^[^:：]*[:：]/,'');
    for (const part of after.split(/،|,| و /)) {
      const name = clean(part.replace(/فرع\s*/g,''));
      if (name && name.length>1 && !/^\d+$/.test(name)) branchSet.add(name);
    }
  }
  for (const mm of flat.matchAll(/فرع\s+([^\s،.\n]{2,30})/g)) {
    const name = clean(mm[1]);
    if (name && !/^(واحد|جديد|آخر|رئيسي)$/.test(name)) branchSet.add(name);
  }
  draft.branches = [...branchSet].slice(0,10).map(name=>({ name, city: draft.restaurant.city||'' }));
  if (!draft.branches.length && draft.restaurant.city)
    draft.branches = [{ name:'الفرع الرئيسي', city: draft.restaurant.city, proposed:true }];
  // hours
  const hours = flat.match(/(?:من|يفتح|الدوام|أوقات العمل)[^0-9]{0,20}(\d{1,2}(?::\d{2})?\s*(?:ص|صباحاً|صباحا)?)\s*(?:إلى|الى|حتى|-)\s*(\d{1,2}(?::\d{2})?\s*(?:م|مساءً|مساء)?)/);
  if (hours) { draft.settings.open_time = parseTime(hours[1])||''; draft.settings.close_time = parseTime(hours[2])||''; }
  // delivery numbers (only when labelled)
  const fee = flat.match(/(?:رسوم التوصيل|التوصيل بـ|توصيل)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*(?:ريال|ر\.س)?/);
  if (fee && /توصيل/.test(flat.slice(Math.max(0,fee.index-10), fee.index+30)))
    draft.settings.delivery_fee = Number(fee[1]);
  const minO = flat.match(/حد أدنى[^0-9]{0,15}(\d+(?:\.\d+)?)/);
  if (minO) draft.settings.delivery_min_order = Number(minO[1]);
  const free = flat.match(/مجاني[^0-9]{0,20}(\d+(?:\.\d+)?)/);
  if (free) draft.settings.delivery_free_over = Number(free[1]);
  // products: category headings + priced lines
  let category = 'عام';
  const seen = new Set();
  for (const rawLine of lines) {
    const line = rawLine.replace(/^[-•*]\s*/,'').trim();
    if (!line) continue;
    const head = line.match(/^(?:قسم|تصنيف)?\s*([^:：\d]{2,40})[:：]$/);
    if (head && !/منتجات|المنتجات|القائمة|المنيو|الفروع|النشاط|المدينة|اسم/.test(head[1])) {
      category = clean(head[1]); continue;
    }
    if (/^(المنتجات|القائمة|المنيو|الأصناف)\s*[:：]?$/.test(line)) continue;
    // priced product: name ... price ريال  |  name - price  |  name: price
    const pm = line.match(/^(.{2,60}?)\s*(?:[-–—:：]|بـ|بسعر)?\s*(\d+(?:\.\d+)?)\s*(?:ريال|ر\.س|SAR)?\s*$/i)
      && /(ريال|ر\.س|[-–—:：])/.test(line) ? line.match(/^(.{2,60}?)\s*(?:[-–—:：]|بـ|بسعر)?\s*(\d+(?:\.\d+)?)\s*(?:ريال|ر\.س|SAR)?\s*$/i) : null;
    if (pm && !/فرع|توصيل|حد أدنى|مجاني|واتساب|جوال|هاتف|دوام|يفتح|يغلق/.test(pm[1])) {
      let name = clean(pm[1].replace(/^(منتج|صنف)\s+/,''));
      const unit = UNITS.find(u=>name.includes(u)) || 'وجبة';
      name = clean(name.replace(new RegExp(`\\s*\\(${unit}\\)\\s*`),''));
      const minM = line.match(/حد أدنى\s*(\d+)/);
      if (name && !seen.has(norm(name))) {
        seen.add(norm(name));
        draft.products.push({ name, category, unit, price:Number(pm[2]),
          min_qty: minM?Number(minM[1]):1, price_source:'مذكور في النبذة' });
      }
      continue;
    }
    // unpriced product list line: "المنتجات: أ، ب، ج"
    const listM = line.match(/^(?:المنتجات|الأصناف|القائمة|المنيو)\s*[:：]\s*(.+)$/);
    if (listM) for (const part of listM[1].split(/،|,/)) {
      const name = clean(part);
      if (name && name.length>1 && !seen.has(norm(name))) {
        seen.add(norm(name));
        draft.products.push({ name, category, unit:'وجبة', price:null, min_qty:1,
          price_source:'غير مذكور — يُكمل قبل الاعتماد أو يُؤكد عند الطلب' });
      }
    }
  }
  return finalizeDraft(draft, brief);
}

function finalizeDraft(draft, brief='') {
  draft.restaurant.slug = slugify(draft.restaurant.name);
  draft.categories = [...new Set(draft.products.map(p=>p.category||'عام'))];
  const branches = draft.branches.length ? draft.branches : [];
  draft.roles_proposed = [
    { role:'owner', label:'إدارة عليا', note:'حسابك الحالي يدير المطعم بالتبديل؛ لا كلمة مرور جديدة' },
    ...branches.map(b=>({ role:'branch_manager', label:`مدير فرع ${b.name}`, branch:b.name,
      note:'يُنشأ حسابه لاحقاً من الإدارة بكلمة مرور تختارها أنت' })),
    { role:'order_receiver', label:'مستلم طلبات', note:'حساب مقترح بلا كلمة مرور' },
    { role:'courier', label:'مندوب توصيل', note:'ملفات مناديب تُضاف بأسمائهم وأرقامهم من الإدارة' },
    { role:'accountant_readonly', label:'محاسب قراءة فقط', note:'اختياري' },
  ];
  draft.templates = {
    cashier: 'كاشير داخلي بمنتجات المطعم وأسعاره المذكورة، دفع نقدي/شبكة/عند الاستلام كتسجيل فقط',
    warehouse: 'مستودع وحركة كميات لكل فرع: مرحّل + مستلم + وارد − مباع − هدر = متبقٍ',
    factory: 'طلبات معمل/مطبخ مركزي إلى الفروع بتأكيد استلام بالكمية الفعلية',
    orders: 'طلبات متجر وإدارة وواتساب بحالاتها وإسناد مناديب وتتبع',
    couriers: 'تطبيق مناديب منفصل وخريطة بإذن أثناء الوردية فقط',
    alerts: 'تنبيه إغلاق متأخر وتصعيد، وحد هدر مقترح 5% قابل للتعديل (مقترح لا حقيقة)',
  };
  draft.missing = [];
  if (!draft.restaurant.name) draft.missing.push('اسم المطعم');
  if (!draft.restaurant.activity) draft.missing.push('نشاط المطعم ونوع الأكل');
  if (!draft.restaurant.city) draft.missing.push('المدينة');
  if (!draft.branches.length) draft.missing.push('أسماء الفروع');
  if (!draft.products.length) draft.missing.push('المنتجات (اكتب كل منتج في سطر مع سعره إن وجد)');
  const unpriced = draft.products.filter(p=>p.price==null);
  if (unpriced.length) draft.missing.push(`أسعار غير مذكورة لـ: ${unpriced.map(p=>p.name).join('، ')}`);
  if (!draft.restaurant.whatsapp) draft.missing.push('رقم واتساب المطعم');
  if (!draft.settings.open_time || !draft.settings.close_time) draft.missing.push('أوقات العمل');
  if (draft.settings.delivery_fee==null) draft.missing.push('رسوم التوصيل والحد الأدنى وحد المجاني (أو اتركها افتراضية موسومة)');
  draft.proposed_notes = [
    'حد الهدر 5% والأدوار والقوالب مقترحات موسومة قابلة للتعديل قبل الاعتماد.',
    'لا تُنشأ كلمات مرور لأي حساب مقترح؛ تنشئها أنت من الإدارة.',
    'الأسعار والمنتجات والتواصل من النبذة فقط؛ الناقص لا يُخترع.',
  ];
  return draft;
}

/** Validate/normalize any draft (LLM or edited): strip invented prices/phones
 * that do not appear in the brief, cap sizes, recompute missing. */
function sanitizeDraft(input, brief='') {
  const d = input && typeof input==='object' ? input : {};
  const briefDigits = digits(brief);
  const priceInBrief = v => v==null || briefDigits.includes(String(v)) ||
    briefDigits.includes(String(Number(v)));
  const draft = {
    restaurant: {
      name: clean(d.restaurant?.name, 80), slug: slugify(d.restaurant?.slug || d.restaurant?.name),
      city: clean(d.restaurant?.city, 40), activity: clean(d.restaurant?.activity, 80),
      whatsapp: (()=>{ const w=String(d.restaurant?.whatsapp||'').replace(/\D/g,'');
        return w && briefDigits.replace(/\D/g,'').includes(w.slice(-9)) ? w : ''; })(),
    },
    branches: (Array.isArray(d.branches)?d.branches:[]).slice(0,10)
      .map(b=>({ name:clean(b?.name||b,60), city:clean(b?.city||d.restaurant?.city,40),
        ...(b?.proposed?{proposed:true}:{}) })).filter(b=>b.name),
    categories: [], products: [],
    settings: {
      open_time: /^\d{2}:\d{2}$/.test(d.settings?.open_time||'') ? d.settings.open_time : '',
      close_time: /^\d{2}:\d{2}$/.test(d.settings?.close_time||'') ? d.settings.close_time : '',
      delivery_fee: priceInBrief(d.settings?.delivery_fee) && d.settings?.delivery_fee!=null ? Number(d.settings.delivery_fee) : null,
      delivery_min_order: priceInBrief(d.settings?.delivery_min_order) && d.settings?.delivery_min_order!=null ? Number(d.settings.delivery_min_order) : null,
      delivery_free_over: priceInBrief(d.settings?.delivery_free_over) && d.settings?.delivery_free_over!=null ? Number(d.settings.delivery_free_over) : null,
      waste_limit_pct_proposed: 5,
    },
    roles_proposed: [], templates: {}, missing: [], proposed_notes: [],
  };
  const seen = new Set();
  for (const p of (Array.isArray(d.products)?d.products:[]).slice(0,200)) {
    const name = clean(p?.name, 80); if (!name || seen.has(norm(name))) continue;
    seen.add(norm(name));
    const price = p?.price!=null && Number.isFinite(Number(p.price)) && priceInBrief(p.price)
      ? Number(p.price) : null;
    draft.products.push({ name, category: clean(p?.category,40)||'عام',
      unit: UNITS.includes(p?.unit) ? p.unit : clean(p?.unit,20)||'وجبة',
      price, min_qty: Math.max(1, Number(p?.min_qty)||1),
      price_source: price==null ? 'غير مذكور — يُكمل قبل الاعتماد أو يُؤكد عند الطلب' : 'مذكور في النبذة' });
  }
  return finalizeDraft(draft, brief);
}

const EXAMPLE_BRIEF = `اسم المطعم: برجر الدار
النشاط: برجر ومشويات
المدينة: بريدة
الفروع: حي الريان، حي الصفراء
أوقات العمل من 12 ظهراً إلى 12 مساءً
رسوم التوصيل 12 ريال، حد أدنى 35، توصيل مجاني فوق 120
واتساب: 966500000000
البرجر:
برجر لحم كلاسيك - 28 ريال
برجر دجاج مقرمش - 24 ريال
المشويات:
مشكل مشويات - 65 ريال
أجنحة مشوية - 22 ريال
المشروبات:
عصير برتقال طازج - 12 ريال`;

async function analyzeBrief(db, user, briefRaw, { env=process.env, fetchImpl=globalThis.fetch } = {}) {
  if (user.role !== 'owner') throw err('إضافة مطعم جديد للإدارة العليا فقط','FORBIDDEN');
  const brief = String(briefRaw||'').trim().slice(0,8000);
  if (brief.length < 20) throw err('اكتب نبذة أوضح: اسم المطعم ونشاطه ومدينته وفروعه ومنتجاته');
  let draft = null, mode = 'deterministic-no-llm';
  const ai = require('./ai');
  const cfg = await ai.aiConfig(db, user.org_id, env).catch(()=>null);
  const status = cfg ? await ai.aiStatus(db, user, env).catch(()=>null) : null;
  const overDaily = status && status.daily_request_limit>0 && status.requests_today>=status.daily_request_limit;
  const overBudget = status && status.budget_left_sar < 0;
  if (cfg?.enabled && cfg.has_key && cfg.model && !overDaily && !overBudget) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(()=>ctrl.abort(), cfg.timeout_ms);
      let data;
      try {
        const res = await fetchImpl(`${cfg.base_url}/chat/completions`, {
          method:'POST', signal:ctrl.signal,
          headers:{ 'Content-Type':'application/json', Authorization:`Bearer ${cfg.apiKey}` },
          body: JSON.stringify({ model:cfg.model, temperature:0.1,
            response_format:{ type:'json_object' },
            messages:[
              { role:'system', content:'أنت محلل إعداد مطاعم في نظام أدرى. أعد JSON فقط بالشكل: {"restaurant":{"name":"","city":"","activity":"","whatsapp":""},"branches":[{"name":"","city":""}],"products":[{"name":"","category":"","unit":"","price":null,"min_qty":1}],"settings":{"open_time":"HH:MM أو فارغ","close_time":"","delivery_fee":null,"delivery_min_order":null,"delivery_free_over":null}}. استخرج فقط ما هو مكتوب حرفياً في النبذة؛ لا تخترع سعراً أو منتجاً أو رقماً أو فرعاً؛ الناقص null أو فارغ.' },
              { role:'user', content: brief } ] }),
        });
        const text = await res.text();
        if (!res.ok) throw err(`مزود الذكاء رد ${res.status}`, res.status===429?'AI_RATE_LIMIT':'AI_PROVIDER');
        data = JSON.parse(text);
      } finally { clearTimeout(timer); }
      const content = data?.choices?.[0]?.message?.content || '';
      const parsed = JSON.parse(content.replace(/^```(?:json)?|```$/g,'').trim());
      draft = sanitizeDraft(parsed, brief);
      mode = 'llm';
      await recordCost(db, { orgId:user.org_id, agent:'AI', kind:'api_calls', quantity:1, costSar:0,
        provider:`ai:${cfg.provider}:${cfg.model}` });
      const inTok = Number(data.usage?.prompt_tokens)||0, outTok = Number(data.usage?.completion_tokens)||0;
      const cost = (cfg.price_in_per_1m_sar!=null && cfg.price_out_per_1m_sar!=null)
        ? Math.round((inTok/1e6*cfg.price_in_per_1m_sar + outTok/1e6*cfg.price_out_per_1m_sar)*10000)/10000 : null;
      await recordCost(db, { orgId:user.org_id, agent:'AI', kind:'tokens', quantity:inTok+outTok,
        costSar:cost??0, provider:`ai:${cfg.provider}:${cfg.model}` });
    } catch (e) {
      draft = null; // honest fallback below, labelled
      mode = e.code==='AI_RATE_LIMIT' ? 'deterministic-rate-limited' : 'deterministic-llm-failed';
    }
  }
  if (!draft) draft = parseBriefDeterministic(brief);
  const id = Number((await db.prepare(`INSERT INTO restaurant_drafts(org_id,created_by,brief,draft_json,status,created_at,updated_at)
    VALUES(?,?,?,?, 'draft',?,?)`).run(user.org_id, user.id, brief, JSON.stringify(draft), now(), now())).lastInsertRowid);
  await audit(db, { orgId:user.org_id, userId:user.id, action:'restaurant.draft.create',
    entity:`restaurant_draft:${id}`, details:{ mode, name:draft.restaurant.name, products:draft.products.length } });
  return { id, status:'draft', mode,
    mode_ar: mode==='llm' ? `حلّلها النموذج اللغوي (${cfg.provider} / ${cfg.model}) بأدوات مقيدة وحد إنفاق، وراجعها قبل الاعتماد`
      : 'وضع بلا نموذج لغوي: محلل حتمي محلي استخرج الأسطر والمنتجات والأسعار المكتوبة بصيغ بسيطة',
    brief, draft };
}

async function getDraft(db, user, id) {
  if (user.role !== 'owner') throw err('مسودات المطاعم للإدارة العليا فقط','FORBIDDEN');
  const row = await db.prepare('SELECT * FROM restaurant_drafts WHERE id=?').get(Number(id));
  if (!row) throw err('مسودة غير موجودة','NOT_FOUND');
  return { id:row.id, status:row.status, brief:row.brief, draft:JSON.parse(row.draft_json),
    created_org_id:row.created_org_id, created_at:row.created_at, updated_at:row.updated_at };
}
async function listDrafts(db, user) {
  if (user.role !== 'owner') throw err('مسودات المطاعم للإدارة العليا فقط','FORBIDDEN');
  const rows = await db.prepare('SELECT id,status,brief,draft_json,created_org_id,created_at FROM restaurant_drafts ORDER BY id DESC LIMIT 30').all();
  return rows.map(r=>({ id:r.id, status:r.status, created_org_id:r.created_org_id, created_at:r.created_at,
    name: JSON.parse(r.draft_json).restaurant?.name||'', brief_preview:r.brief.slice(0,120) }));
}
async function updateDraft(db, user, id, edited) {
  const cur = await getDraft(db, user, id);
  if (cur.status !== 'draft') throw err('المسودة أُنشئت بالفعل ولا تُعدّل','CLOSED');
  const draft = sanitizeDraft(edited, cur.brief);
  await db.prepare('UPDATE restaurant_drafts SET draft_json=?,updated_at=? WHERE id=?')
    .run(JSON.stringify(draft), now(), Number(id));
  await audit(db, { orgId:user.org_id, userId:user.id, action:'restaurant.draft.update', entity:`restaurant_draft:${id}` });
  return { id:Number(id), status:'draft', draft };
}

async function uniqueSlug(db, base) {
  let slug = slugify(base), n = 2;
  while (await db.prepare('SELECT id FROM organizations WHERE slug=?').get(slug))
    slug = `${slugify(base)}-${n++}`;
  return slug;
}

/** Approve a reviewed draft: create the whole isolated restaurant in one go. */
async function approveDraft(db, user, id, edited=null) {
  if (user.role !== 'owner') throw err('اعتماد إنشاء مطعم للإدارة العليا فقط','FORBIDDEN');
  const cur = await getDraft(db, user, id);
  if (cur.status !== 'draft') throw err('المسودة أُنشئت بالفعل؛ لا إنشاء مكرر','CLOSED');
  const draft = edited ? sanitizeDraft(edited, cur.brief) : cur.draft;
  if (!draft.restaurant.name) throw err('اسم المطعم مطلوب قبل الاعتماد');
  if (!draft.branches.length) throw err('فرع واحد على الأقل مطلوب قبل الاعتماد');
  if (!draft.products.length) throw err('منتج واحد على الأقل مطلوب قبل الاعتماد');
  const slug = await uniqueSlug(db, draft.restaurant.slug || draft.restaurant.name);
  const orgId = Number((await db.prepare('INSERT INTO organizations(name,slug,created_at) VALUES(?,?,?)')
    .run(draft.restaurant.name, slug, now())).lastInsertRowid);
  const branchIds = [];
  for (const [i,b] of draft.branches.entries()) {
    const bSlug = slugify(b.name, `branch-${i+1}`);
    branchIds.push(Number((await db.prepare('INSERT INTO branches(org_id,name_ar,name_en,city,slug) VALUES(?,?,?,?,?)')
      .run(orgId, b.name, b.name, b.city || draft.restaurant.city || '', bSlug)).lastInsertRowid));
  }
  let sort = 0;
  for (const p of draft.products)
    await db.prepare(`INSERT INTO products(org_id,name,unit,category,sort_order,active,created_by,reference_price,notes,min_qty,created_at,updated_at)
      VALUES(?,?,?,?,?,1,?,?,?,?,?,?) ON CONFLICT(org_id,name) DO NOTHING`)
      .run(orgId, p.name, p.unit, p.category, sort += 10, user.id, p.price,
        p.price==null ? 'السعر غير مذكور في نبذة الإنشاء — يُكمل من إدارة المنتجات' : null,
        p.min_qty||1, now(), now());
  const s = draft.settings || {};
  const settings = {
    business_name: draft.restaurant.name, business_city: draft.restaurant.city||'',
    business_phone: draft.restaurant.whatsapp||'', whatsapp_number: draft.restaurant.whatsapp||'',
    factory_name: `مطبخ ${draft.restaurant.name}`,
    open_time: s.open_time||'12:00', close_time_slots: s.close_time||'23:00',
    close_time: s.close_time||'23:00',
    delivery_fee_default: String(s.delivery_fee ?? 10),
    delivery_min_order: String(s.delivery_min_order ?? 20),
    delivery_free_over: String(s.delivery_free_over ?? 80),
    waste_limit_pct: String(s.waste_limit_pct_proposed ?? 5),
    restaurant_activity: draft.restaurant.activity||'',
    restaurant_roles_proposed_json: JSON.stringify(draft.roles_proposed||[]),
    restaurant_templates_json: JSON.stringify(draft.templates||{}),
    restaurant_missing_json: JSON.stringify(draft.missing||[]),
    ai_authority_level:'proposals',
  };
  for (const [k,v] of Object.entries(settings))
    await db.prepare('INSERT INTO settings(org_id,key,value) VALUES(?,?,?) ON CONFLICT(org_id,key) DO UPDATE SET value=excluded.value')
      .run(orgId, k, String(v));
  await db.prepare("UPDATE restaurant_drafts SET status='created',created_org_id=?,draft_json=?,updated_at=? WHERE id=?")
    .run(orgId, JSON.stringify(draft), now(), Number(id));
  await audit(db, { orgId, userId:user.id, action:'restaurant.create', entity:`organization:${orgId}`,
    details:{ slug, name:draft.restaurant.name, branches:branchIds.length, products:draft.products.length } });
  return { ok:true, org_id:orgId, slug, name:draft.restaurant.name,
    store_path:`/store/${slug}`, branches:branchIds.length, products:draft.products.length,
    missing:draft.missing,
    note:'أُنشئ المطعم معزولاً بمتجره وكاشيره ومستودعه ومناديبه. حسابات الموظفين والمناديب تُنشأ من الإدارة بكلمات مرور تختارها أنت؛ لم تُنشأ كلمات مرور.' };
}

async function listRestaurants(db, user) {
  const rows = user.role==='owner'
    ? await db.prepare('SELECT o.*, (SELECT COUNT(*) FROM branches b WHERE b.org_id=o.id) branches_count, (SELECT COUNT(*) FROM products p WHERE p.org_id=o.id) products_count FROM organizations o ORDER BY o.id').all()
    : await db.prepare('SELECT o.*, (SELECT COUNT(*) FROM branches b WHERE b.org_id=o.id) branches_count, (SELECT COUNT(*) FROM products p WHERE p.org_id=o.id) products_count FROM organizations o WHERE o.id=?').all(user.org_id);
  return rows.map(r=>({ id:r.id, name:r.name, slug:r.slug, store_path:`/store/${r.slug}`,
    branches_count:Number(r.branches_count), products_count:Number(r.products_count),
    active: r.id===user.org_id }));
}
async function switchRestaurant(db, user, orgId) {
  if (user.role !== 'owner') throw err('التبديل بين المطاعم للإدارة العليا فقط','FORBIDDEN');
  const org = await db.prepare('SELECT * FROM organizations WHERE id=?').get(Number(orgId));
  if (!org) throw err('مطعم غير موجود','NOT_FOUND');
  await db.prepare('UPDATE users SET active_org_id=? WHERE id=?').run(org.id, user.id);
  await audit(db, { orgId:org.id, userId:user.id, action:'restaurant.switch', entity:`organization:${org.id}` });
  const { publicUser } = require('./auth');
  const row = await db.prepare('SELECT * FROM users WHERE id=?').get(user.id);
  return { ok:true, user: await publicUser(db, row), restaurant:{ id:org.id, name:org.name, slug:org.slug, store_path:`/store/${org.slug}` } };
}

module.exports = { parseBriefDeterministic, sanitizeDraft, analyzeBrief, getDraft, listDrafts,
  updateDraft, approveDraft, listRestaurants, switchRestaurant, EXAMPLE_BRIEF, slugify };
