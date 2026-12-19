'use strict';
/** ADRA AI layer (owner request 2026-12-20).
 * Provider-agnostic LLM chat over MONITORED, branch-scoped read tools only.
 * The model never touches the DB directly and never executes an action:
 * actions become smart_proposals that an authorized owner approves.
 * No key/model configured => honest fallback to the deterministic assistant,
 * labelled «وضع بلا نموذج لغوي». No paid account/key is created here;
 * the key comes only from server env (ADRA_AI_API_KEY), never from code/UI.
 * Customer personal data is stripped from tool results unless the owner
 * explicitly enables ai_share_customer_data in settings. */
const { now } = require('./db');
const { audit, recordCost } = require('./audit');
const { allowedBranchIds, assertBranchAccess, can } = require('./auth');
const mv = require('./movement');
const ops = require('./ops');
const smart = require('./smart');

const err = (m, code='VALIDATION') => { const e=new Error(m); e.code=code; return e; };
const r4 = n => Math.round((Number(n)||0)*10000)/10000;
const sanitize = s => String(s||'').replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim().slice(0,2000);
const normalize = s => String(s||'').replace(/[ً-ٰٟ]/g,'').replace(/إ|أ|آ/g,'ا').replace(/ة/g,'ه').replace(/ى/g,'ي').toLowerCase();

/* ---------- configuration: settings (owner) + env (key) ---------- */
async function aiConfig(db, orgId, env=process.env) {
  const s = await ops.getSettings(db, orgId);
  const provider = (env.ADRA_AI_PROVIDER || s.ai_provider || 'openai-compatible').trim();
  const model = (env.ADRA_AI_MODEL || s.ai_model || '').trim();
  const baseUrl = (env.ADRA_AI_BASE_URL || s.ai_base_url || 'https://api.openai.com/v1').trim().replace(/\/+$/,'');
  const apiKey = env.ADRA_AI_API_KEY || env.OPENAI_API_KEY || '';
  return {
    enabled: s.ai_enabled !== '0',
    provider, model, base_url: baseUrl,
    has_key: !!apiKey, apiKey,
    monthly_budget_sar: Number(s.ai_monthly_budget_sar || 20),
    price_in_per_1m_sar: s.ai_price_in_per_1m_sar === '' || s.ai_price_in_per_1m_sar == null ? null : Number(s.ai_price_in_per_1m_sar),
    price_out_per_1m_sar: s.ai_price_out_per_1m_sar === '' || s.ai_price_out_per_1m_sar == null ? null : Number(s.ai_price_out_per_1m_sar),
    daily_request_limit: Math.max(0, Number(s.ai_daily_request_limit || 0)),
    share_customer_data: s.ai_share_customer_data === '1',
    timeout_ms: Math.min(Math.max(Number(env.ADRA_AI_TIMEOUT_MS || 30000), 1000), 120000),
  };
}
/** Groq free preset, verified against GroqDocs 2026-12-20: model
 * qwen/qwen3.8-27b, OpenAI-compatible base https://api.groq.com/openai/v1,
 * published limits 10 RPM / 100 RPD / 8K TPM / 200K TPD (exact org limits
 * may differ; see console limits page). Internal cap 90/day leaves margin.
 * Token prices are 0 ONLY within the free plan; upgrading the Groq plan
 * requires updating prices/budget here. No key is created or stored. */
const GROQ_FREE_PRESET = {
  ai_enabled:'1', ai_provider:'groq', ai_model:'qwen/qwen3.8-27b',
  ai_base_url:'https://api.groq.com/openai/v1',
  ai_monthly_budget_sar:'0', ai_price_in_per_1m_sar:'0', ai_price_out_per_1m_sar:'0',
  ai_daily_request_limit:'90',
};
const GROQ_FREE_LIMITS_AR = 'حدود Groq المجانية المنشورة للنموذج: 10 طلبات/دقيقة، 100 طلب/يوم، 8 آلاف توكن/دقيقة، 200 ألف توكن/يوم (قد تختلف حدود منظمتك؛ تحقق من صفحة Limits في Groq). حد أدرى الداخلي 90 طلباً/يوم بهامش أمان، والأسعار صفرية ضمن الخطة المجانية فقط.';
const GROQ_KEY_STEPS_AR = [
  'أنشئ حساباً مجانياً في Groq Console ثم افتح API Keys وأنشئ مفتاحاً جديداً.',
  'في Vercel افتح مشروع adraone ثم Settings ثم Environment Variables وأضف ADRA_AI_API_KEY بقيمة المفتاح في Production، دون إرساله في المحادثة أو إدخاله في واجهة أدرى.',
  'أعد نشر المشروع (Redeploy) ثم اضغط «اختبار اتصال الذكاء» في إعدادات أدرى.',
];
async function applyGroqFreePreset(db, user, env=process.env) {
  if (user.role !== 'owner') throw err('إعداد Groq المجاني للإدارة العليا فقط','FORBIDDEN');
  await ops.setSettings(db, user, { ...GROQ_FREE_PRESET });
  await audit(db, { orgId:user.org_id, userId:user.id, action:'ai.preset.groq_free',
    details:{ model:GROQ_FREE_PRESET.ai_model, daily_request_limit:90 } });
  return { ok:true, preset:{ ...GROQ_FREE_PRESET }, limits_ar:GROQ_FREE_LIMITS_AR,
    key_steps_ar:GROQ_KEY_STEPS_AR, status: await aiStatus(db, user, env),
    note:'طُبّق إعداد Groq المجاني. لا يزال يلزم مفتاحك في Vercel باسم ADRA_AI_API_KEY لتفعيل النموذج؛ حتى ذلك يعمل المساعد الحتمي موسوماً.' };
}
async function todayAiUsage(db, orgId) {
  const day = new Date().toISOString().slice(0,10); // UTC day, provider-style reset
  const row = await db.prepare(`SELECT COUNT(*) c, COALESCE(SUM(quantity),0) q FROM cost_events
    WHERE org_id=? AND provider LIKE 'ai:%' AND kind='api_calls' AND substr(created_at,1,10)=?`).get(orgId, day);
  return { day, requests_today: Number(row.c)||0 };
}
async function monthSpend(db, orgId) {
  const month = mv.today().slice(0,7);
  const row = await db.prepare(`SELECT COALESCE(SUM(cost_sar),0) c, COALESCE(SUM(quantity),0) q
    FROM cost_events WHERE org_id=? AND provider LIKE 'ai:%' AND kind='tokens' AND substr(created_at,1,7)=?`).get(orgId, month);
  return { month, spent_sar: r4(row.c), tokens: Number(row.q)||0 };
}
async function aiStatus(db, user, env=process.env) {
  const cfg = await aiConfig(db, user.org_id, env);
  const spend = await monthSpend(db, user.org_id);
  const today = await todayAiUsage(db, user.org_id);
  const ready = cfg.enabled && cfg.has_key && !!cfg.model;
  return { enabled: cfg.enabled, provider: cfg.provider, model: cfg.model || null,
    base_url: cfg.base_url, has_key: cfg.has_key, ready,
    mode: ready ? 'llm' : 'deterministic-no-llm',
    mode_ar: ready ? `نموذج لغوي مفعّل (${cfg.provider} / ${cfg.model})`
      : 'وضع بلا نموذج لغوي: يعمل المساعد الحتمي من بيانات أدرى فقط حتى ضبط مفتاح ونموذج في الخادم',
    monthly_budget_sar: cfg.monthly_budget_sar, ...spend,
    budget_left_sar: r4(cfg.monthly_budget_sar - spend.spent_sar),
    daily_request_limit: cfg.daily_request_limit, ...today,
    groq_free_preset: cfg.provider==='groq' && cfg.model===GROQ_FREE_PRESET.ai_model
      ? { limits_ar:GROQ_FREE_LIMITS_AR, key_steps_ar:GROQ_KEY_STEPS_AR } : null,
    share_customer_data: cfg.share_customer_data,
    note: 'المفتاح يُضبط في متغيرات بيئة الخادم ADRA_AI_API_KEY فقط، ولا يظهر في الواجهة أو الكود.' };
}

/* ---------- monitored read tools (branch-scoped, audited) ---------- */
function stripCustomer(rows, share) {
  return rows.map(o => share
    ? { code:o.code, branch:o.branch, status_ar:o.status_ar, total_sar:o.total_sar,
        slot:o.scheduled_slot, customer_name:o.customer_name, customer_phone:o.customer_phone }
    : { code:o.code, branch:o.branch, status_ar:o.status_ar, total_sar:o.total_sar, slot:o.scheduled_slot });
}
/** Keyword/semantic-ish local search over records the user may see. No paid
 * embedding service: Arabic-normalized token overlap ranking over alerts,
 * movement history, proposals and audit titles (owner only for audit). */
async function searchRecords(db, user, query, limit=10) {
  const terms = normalize(query).split(/\s+/).filter(t=>t.length>2);
  if (!terms.length) return { rows: [], note: 'عبارة بحث قصيرة جداً' };
  const score = text => { const t = normalize(text); return terms.reduce((s,w)=>s+(t.includes(w)?1:0),0); };
  const out = [];
  const alerts = await ops.listAlerts(db, user, {}).catch(()=>[]);
  for (const a of alerts) { const sc = score(`${a.title} ${a.branch||''} ${a.kind}`);
    if (sc) out.push({ kind:'تنبيه', score:sc, text:a.title, at:a.created_at }); }
  const hist = await mv.historyRows(db, user, {}).catch(()=>[]);
  for (const h of hist.slice(0,300)) { const sc = score(`${h.product} ${h.branch} ${h.status_ar} ${h.note||''}`);
    if (sc) out.push({ kind:'حركة كميات', score:sc,
      text:`${h.date} ${h.branch} ${h.product}: متاح ${h.available} مباع ${h.sold??'—'} هدر ${h.waste_total} متبقٍ ${h.remaining??'—'}`,
      at:h.date }); }
  if (can(user,'smart.read')) {
    const props = await smart.listProposals(db, user, {}).catch(()=>[]);
    for (const p of props) { const sc = score(`${p.title} ${p.kind} ${p.status}`);
      if (sc) out.push({ kind:'مقترح', score:sc, text:`${p.title} (${p.status})`, at:p.created_at }); }
  }
  out.sort((a,b)=>b.score-a.score || String(b.at).localeCompare(String(a.at)));
  return { rows: out.slice(0,limit), note: 'بحث محلي بالكلمات المطبعة عربياً في سجلات أدرى المسموحة لك، بلا خدمة مدفوعة' };
}
async function dailySummary(db, user) {
  const ov = await smart.overview(db, user);
  const alerts = await ops.listAlerts(db, user, { status:'open' }).catch(()=>[]);
  return { ...ov,
    explained_alerts: alerts.slice(0,10).map(a=>({ title:a.title, level:a.level,
      explanation_ar: a.kind==='late_close' ? 'الفرع لم يعتمد إغلاق اليوم بعد وقت التنبيه المضبوط؛ راجع الإدخال واعتمد الإغلاق.'
        : a.kind==='waste_limit' ? 'الهدر تجاوز الحد المضبوط من المتاح؛ راجع السبب والصورة قبل اعتماد الإغلاق.'
        : a.kind==='anomaly' ? 'رقم خارج نمط الفرع المعتاد؛ السبب المحتمل موسوم في قسم الذكاء والقرار ويحتاج تحققاً بشرياً.'
        : 'تنبيه داخلي يحتاج مراجعة الإدارة أو مشرف الفرع.' })),
    summary_ar: `ملخص اليوم الفعلي ${ov.date}: ` + ov.branches.map(b=>
      `${b.branch} (${b.status_ar}) مستلم ${b.totals.received}، مباع محسوب ${b.totals.sold}، هدر ${b.totals.waste}، متبقٍ ${b.totals.remaining}`).join(' | ')
      + `. طلبات اليوم ${ov.orders_today}، تنبيهات مفتوحة ${ov.open_alerts}. إجراء مقترح: ${ov.suggested_actions.join('؛ ')}.` };
}

const TOOL_DEFS = [
  { name:'get_overview', description:'ملخص اليوم الفعلي للفرعين: مستلم/مباع محسوب/هدر/متبقٍ/طلبات/تنبيهات/شذوذ ومقترحات معلقة',
    parameters:{ type:'object', properties:{}, additionalProperties:false } },
  { name:'get_daily_summary', description:'تلخيص يومي بلغة بسيطة مع شرح التنبيهات المفتوحة',
    parameters:{ type:'object', properties:{}, additionalProperties:false } },
  { name:'get_alerts', description:'التنبيهات المفتوحة الفعلية',
    parameters:{ type:'object', properties:{}, additionalProperties:false } },
  { name:'get_orders_summary', description:'حالة الطلبات وأحدثها دون بيانات عميل شخصية افتراضياً',
    parameters:{ type:'object', properties:{}, additionalProperties:false } },
  { name:'get_anomalies', description:'شذوذ مباع/هدر/متبقٍ مقابل نمط الفرع مع سبب محتمل موسوم',
    parameters:{ type:'object', properties:{}, additionalProperties:false } },
  { name:'get_forecast', description:'توقع كمية الغد لكل فرع ومنتج (توقع موسوم، ليس رقماً فعلياً)',
    parameters:{ type:'object', properties:{ branch_id:{type:'integer'} }, additionalProperties:false } },
  { name:'get_profitability', description:'ربحية تشغيلية من تكاليف يدوية فقط؛ الناقص يُسمى ناقصاً',
    parameters:{ type:'object', properties:{}, additionalProperties:false } },
  { name:'search_records', description:'بحث محلي في التنبيهات وحركة الكميات والمقترحات المسموحة',
    parameters:{ type:'object', properties:{ query:{type:'string'} }, required:['query'], additionalProperties:false } },
  { name:'propose_action', description:'إنشاء مقترح معلق فقط (تحويل/طلب معمل/عرض/رسالة عميل/تقرير يوم). لا ينفذ شيئاً؛ الاعتماد للإدارة العليا من قسم الذكاء والقرار',
    parameters:{ type:'object', properties:{
      kind:{ type:'string', enum:['transfer','factory_order','offer','customer_message','day_report'] },
      title:{ type:'string' },
      from_branch_id:{type:'integer'}, to_branch_id:{type:'integer'}, branch_id:{type:'integer'},
      product_id:{type:'integer'}, qty:{type:'number'},
      coupon_code:{type:'string'}, value:{type:'number'},
      message:{type:'string'}, customer_phone:{type:'string'} },
      required:['kind','title'], additionalProperties:false } },
];

async function executeTool(db, user, cfg, name, args={}) {
  await audit(db, { orgId:user.org_id, userId:user.id, action:'ai.tool', entity:`tool:${name}`,
    details:{ args: Object.fromEntries(Object.entries(args||{}).filter(([k])=>k!=='customer_phone')) } });
  switch (name) {
    case 'get_overview': return smart.overview(db, user);
    case 'get_daily_summary': return dailySummary(db, user);
    case 'get_alerts': { const rows = await ops.listAlerts(db, user, { status:'open' });
      return { rows: rows.map(a=>({branch:a.branch,kind:a.kind,level:a.level,title:a.title,created_at:a.created_at})),
        source:'تنبيهات أدرى الفعلية' }; }
    case 'get_orders_summary': { const rows = await ops.listOrders(db, user, {});
      const by = {}; for (const o of rows) by[o.status_ar]=(by[o.status_ar]||0)+1;
      return { by_status:by, rows:stripCustomer(rows.slice(0,20), cfg.share_customer_data),
        source:'طلبات أدرى الفعلية', customer_data_shared: cfg.share_customer_data }; }
    case 'get_anomalies': return smart.anomalies(db, user);
    case 'get_forecast': {
      const ids = args.branch_id ? [Number(args.branch_id)] : await allowedBranchIds(db, user);
      const rows = [];
      for (const id of ids) { await assertBranchAccess(db, user, id);
        const f = await mv.forecastTomorrow(db, user, id);
        rows.push(...f.rows.map(r=>({ branch:f.branch, ...r }))); }
      return { rows, kind:'توقع موسوم مبني على إغلاقات فعلية، ليس رقماً فعلياً', source:'سجل إغلاقات أدرى' }; }
    case 'get_profitability': return smart.profitability(db, user, {});
    case 'search_records': return searchRecords(db, user, sanitize(args.query));
    case 'propose_action': {
      const kind = String(args.kind||'');
      if (!['transfer','factory_order','offer','customer_message','day_report'].includes(kind))
        throw err('نوع مقترح غير مدعوم');
      const title = sanitize(args.title).slice(0,200);
      if (!title) throw err('عنوان المقترح مطلوب');
      const payload = {};
      for (const k of ['from_branch_id','to_branch_id','branch_id','product_id'])
        if (args[k] != null) { if (k.endsWith('branch_id')) await assertBranchAccess(db, user, Number(args[k]));
          payload[k] = Number(args[k]); }
      if (args.qty != null) { const q = Number(args.qty);
        if (!Number.isFinite(q) || q <= 0) throw err('كمية غير صالحة'); payload.qty = q; }
      if (kind==='transfer' && (!payload.from_branch_id || !payload.to_branch_id || !payload.product_id || !payload.qty))
        throw err('مقترح التحويل يحتاج فرعين ومنتجاً وكمية');
      if (kind==='factory_order' && (!payload.branch_id || !payload.product_id || !payload.qty))
        throw err('مقترح طلب المعمل يحتاج فرعاً ومنتجاً وكمية');
      if (kind==='offer') { payload.coupon_code = sanitize(args.coupon_code).slice(0,40) || null;
        payload.value = Number(args.value)||10; payload.coupon_kind='percent'; }
      if (kind==='customer_message') { payload.message = sanitize(args.message).slice(0,1000);
        // Phone stays in the proposal for the owner; it is never sent by AI.
        payload.customer_phone = cfg.share_customer_data ? sanitize(args.customer_phone) : null; }
      const prop = await smart.createProposal(db, user,
        { kind: kind==='customer_message' ? 'churn_message' : kind, title, payload,
          branch_id: payload.branch_id || payload.from_branch_id || null });
      await audit(db, { orgId:user.org_id, userId:user.id, action:'ai.proposal.create',
        entity:`proposal:${prop.id}`, details:{ kind } });
      return { proposal_id: prop.id, status:'pending',
        note:'أُنشئ مقترح معلق فقط. لا تنفيذ ولا إرسال إلا باعتماد الإدارة العليا من قسم الذكاء والقرار.' }; }
    default: throw err('أداة غير معروفة: '+name);
  }
}

/* ---------- provider call: OpenAI-compatible chat completions + tools ---------- */
async function callProvider(cfg, messages, fetchImpl) {
  const ctrl = new AbortController();
  const timer = setTimeout(()=>ctrl.abort(), cfg.timeout_ms);
  try {
    const res = await fetchImpl(`${cfg.base_url}/chat/completions`, {
      method:'POST', signal: ctrl.signal,
      headers:{ 'Content-Type':'application/json', Authorization:`Bearer ${cfg.apiKey}` },
      body: JSON.stringify({ model: cfg.model, messages, temperature: 0.2,
        tools: TOOL_DEFS.map(t=>({ type:'function',
          function:{ name:t.name, description:t.description, parameters:t.parameters } })),
        tool_choice:'auto' }),
    });
    const text = await res.text();
    let data = null; try { data = JSON.parse(text); } catch(e) {}
    if (!res.ok) {
      if (res.status === 429) {
        const retry = res.headers?.get?.('retry-after');
        throw err('بلغت حد معدل مزود الذكاء (429)؛ انتظر' + (retry ? ` نحو ${retry} ثانية` : ' قليلاً') + ' ثم جرّب مجدداً', 'AI_RATE_LIMIT');
      }
      throw err(`مزود الذكاء رد ${res.status}: ${(data?.error?.message||text||'').slice(0,200)}`, 'AI_PROVIDER');
    }
    if (!data?.choices?.[0]?.message) throw err('رد مزود الذكاء غير مفهوم', 'AI_PROVIDER');
    return data;
  } catch (e) {
    if (e.name === 'AbortError') throw err('انتهت مهلة مزود الذكاء؛ جرّب مجدداً أو راجع الإعدادات', 'AI_TIMEOUT');
    throw e;
  } finally { clearTimeout(timer); }
}
const SYSTEM_AR = `أنت مساعد أدرى التنفيذي لدرة العنب في عنيزة. أجب بالعربية البسيطة ولهجة سعودية مفهومة.
استخدم الأدوات المتاحة فقط للحصول على الأرقام؛ لا تخترع رقماً أبداً. ميّز صراحة بين الفعلي والتوقع، واذكر المصدر والتاريخ عند توفرهما.
لا تنفذ أي إجراء: التحويل وطلب المعمل والعرض ورسالة العميل وتقرير اليوم تُنشأ كمقترح معلق بأداة propose_action فقط، وقل إن الاعتماد للإدارة العليا.
لا تطلب كلمات مرور أو مفاتيح، ولا تكشف بيانات عميل شخصية. إن نقصت بيانات قل ما ينقص بدقة.`;

async function chatAI(db, user, rawMessage, { env=process.env, fetchImpl=globalThis.fetch } = {}) {
  const message = sanitize(rawMessage);
  if (!message) throw err('رسالة فارغة');
  if (user.role === 'courier') throw err('المساعد الذكي للإدارة ومشرفي الفروع ومستلمي الطلبات والمحاسب','FORBIDDEN');
  const cfg = await aiConfig(db, user.org_id, env);
  const spend = await monthSpend(db, user.org_id);
  const overBudget = cfg.monthly_budget_sar > 0 ? spend.spent_sar >= cfg.monthly_budget_sar
    : spend.spent_sar > 0; // budget 0 = zero-spend (free preset); cost 0 stays allowed
  const today = await todayAiUsage(db, user.org_id);
  const overDaily = cfg.daily_request_limit > 0 && today.requests_today >= cfg.daily_request_limit;
  await audit(db, { orgId:user.org_id, userId:user.id, action:'ai.chat',
    details:{ chars:message.length, provider:cfg.provider, model:cfg.model||null,
      mode: cfg.enabled && cfg.has_key && cfg.model && !overBudget && !overDaily ? 'llm' : 'deterministic-no-llm' } });
  if (!cfg.enabled || !cfg.has_key || !cfg.model || overBudget || overDaily) {
    const { runAgent } = require('./agents'); // lazy: agents may require ai later
    const det = await runAgent(db, user, message);
    const why = !cfg.enabled ? 'الذكاء اللغوي موقوف من الإعدادات'
      : overDaily ? `بلغ حد طلبات الذكاء اليومي الداخلي ${cfg.daily_request_limit} طلباً (المستخدم اليوم ${today.requests_today})؛ يتجدد غداً`
      : overBudget ? `تجاوز حد إنفاق الشهر ${cfg.monthly_budget_sar} ر.س (المصروف ${spend.spent_sar})`
      : 'لا مفتاح مزود أو نموذج مضبوط في الخادم بعد';
    return { ...det, mode:'deterministic-no-llm',
      mode_ar:`وضع بلا نموذج لغوي (${why}) — إجابة المساعد الحتمي من بيانات أدرى`,
      answer_ar: det.answer_ar, usage:null, cost_sar:0 };
  }
  const messages = [ { role:'system', content:SYSTEM_AR }, { role:'user', content:message } ];
  let inTok = 0, outTok = 0, answer = null; const toolsUsed = [];
  try {
  for (let round = 0; round < 4; round++) {
    const data = await callProvider(cfg, messages, fetchImpl);
    await recordCost(db, { orgId:user.org_id, agent:'AI', kind:'api_calls',
      quantity:1, costSar:0, provider:`ai:${cfg.provider}:${cfg.model}` });
    inTok += Number(data.usage?.prompt_tokens)||0;
    outTok += Number(data.usage?.completion_tokens)||0;
    const msg = data.choices[0].message;
    const calls = msg.tool_calls || [];
    if (!calls.length) { answer = sanitize(msg.content) || 'لا إجابة من النموذج.'; break; }
    messages.push(msg);
    for (const call of calls.slice(0,4)) {
      const name = call.function?.name;
      let args = {}; try { args = JSON.parse(call.function?.arguments || '{}'); } catch(e) {}
      toolsUsed.push(name);
      let result;
      try { result = await executeTool(db, user, cfg, name, args); }
      catch (e) { result = { error: e.message }; }
      messages.push({ role:'tool', tool_call_id: call.id,
        content: JSON.stringify(result).slice(0,12000) });
    }
  }
  } catch (e) {
    if (e.code !== 'AI_RATE_LIMIT') throw e;
    await audit(db, { orgId:user.org_id, userId:user.id, action:'ai.rate_limit', details:{ provider:cfg.provider } });
    const { runAgent } = require('./agents');
    const det = await runAgent(db, user, message);
    return { ...det, mode:'deterministic-no-llm',
      mode_ar:`وضع بلا نموذج لغوي (${e.message}) — إجابة المساعد الحتمي من بيانات أدرى`,
      answer_ar: det.answer_ar, usage:null, cost_sar:0, rate_limited:true };
  }
  if (!answer) answer = 'تعذر إكمال الإجابة بعد استدعاء الأدوات؛ جرّب سؤالاً أضيق.';
  const cost = (cfg.price_in_per_1m_sar != null && cfg.price_out_per_1m_sar != null)
    ? r4(inTok/1e6*cfg.price_in_per_1m_sar + outTok/1e6*cfg.price_out_per_1m_sar) : null;
  await recordCost(db, { orgId:user.org_id, agent:'AI', kind:'tokens',
    quantity: inTok+outTok, costSar: cost ?? 0, provider:`ai:${cfg.provider}:${cfg.model}` });
  await audit(db, { orgId:user.org_id, userId:user.id, action:'ai.chat.done',
    details:{ tools:toolsUsed, in_tokens:inTok, out_tokens:outTok, cost_sar:cost } });
  return { mode:'llm', mode_ar:`نموذج لغوي (${cfg.provider} / ${cfg.model}) بأدوات قراءة مراقبة`,
    answer_ar: answer, tools_used: toolsUsed,
    usage:{ input_tokens:inTok, output_tokens:outTok },
    cost_sar: cost,
    cost_note: cost == null ? 'سعر التوكن غير مضبوط في الإعدادات، فالتكلفة غير محسوبة ولا تُخترع' : null,
    budget:{ monthly_budget_sar:cfg.monthly_budget_sar, spent_sar:r4(spend.spent_sar+(cost??0)) } };
}

/** Connection test for settings: status only, never the key. With a key+model
 * it makes one tiny provider call; without them it says so honestly. */
async function testConnection(db, user, { env=process.env, fetchImpl=globalThis.fetch } = {}) {
  if (user.role !== 'owner') throw err('اختبار اتصال الذكاء للإدارة العليا فقط','FORBIDDEN');
  const cfg = await aiConfig(db, user.org_id, env);
  const status = await aiStatus(db, user, env);
  if (!cfg.enabled || !cfg.has_key || !cfg.model)
    return { ok:false, ...status, note:'لا اتصال ليُختبر: فعّل الذكاء واضبط النموذج والمفتاح في الخادم أولاً' };
  try {
    const data = await callProvider(cfg,
      [{ role:'user', content:'رد بكلمة: جاهز' }], fetchImpl);
    await recordCost(db, { orgId:user.org_id, agent:'AI', kind:'api_calls', quantity:1, costSar:0, provider:`ai:${cfg.provider}:${cfg.model}` });
    await audit(db, { orgId:user.org_id, userId:user.id, action:'ai.test', details:{ ok:true, model:cfg.model } });
    return { ok:true, ...status, reply: sanitize(data.choices[0].message.content).slice(0,80),
      usage: data.usage || null, note:'الاتصال بالمزود ناجح دون كشف المفتاح' };
  } catch (e) {
    await audit(db, { orgId:user.org_id, userId:user.id, action:'ai.test', details:{ ok:false, error:e.message } });
    return { ok:false, ...status, error:e.message };
  }
}

module.exports = { aiConfig, aiStatus, chatAI, testConnection, executeTool, applyGroqFreePreset, GROQ_FREE_PRESET, GROQ_FREE_LIMITS_AR, GROQ_KEY_STEPS_AR,
  searchRecords, dailySummary, sanitize, TOOL_DEFS };
