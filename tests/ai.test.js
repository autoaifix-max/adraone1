'use strict';
/** AI layer tests. The provider here is a LOCAL MOCK (test only, labelled):
 * no real key, no network, no paid account. */
const test=require('node:test'); const assert=require('node:assert');
const { openDb }=require('../src/db'); const { seed }=require('../src/seed');
const { login }=require('../src/auth'); const mv=require('../src/movement');
const ops=require('../src/ops'); const smart=require('../src/smart'); const ai=require('../src/ai');

async function fixture(){
  const db=openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  const owner=(await login(db,'admin@durat.local','adra-admin-change-me')).user;
  const mgrF=(await login(db,'fakhriyah@durat.local','adra-fakhriyah-change-me')).user;
  const products=await mv.listProducts(db,owner);
  return { db,owner,mgrF,branches:owner.branches,products,byName:n=>products.find(p=>p.name===n) };
}
/** Mock OpenAI-compatible provider: first round calls a tool, second answers. */
function mockFetch(script){
  let i=0; const seen=[];
  const fn=async(url,opts)=>{
    seen.push({url,body:JSON.parse(opts.body),auth:opts.headers.Authorization});
    const step=script[Math.min(i++,script.length-1)];
    return { ok:true, status:200,
      text:async()=>JSON.stringify({ choices:[{message:step}],
        usage:{prompt_tokens:100,completion_tokens:50} }) };
  };
  fn.seen=seen; return fn;
}
const MOCK_ENV={ ADRA_AI_API_KEY:'test-only-mock-key', ADRA_AI_MODEL:'mock-model-test',
  ADRA_AI_PROVIDER:'mock-test', ADRA_AI_BASE_URL:'https://mock.invalid/v1' };

test('ai: no key => honest deterministic fallback labelled, status ready=false',async()=>{
  const {db,owner}=await fixture();
  const st=await ai.aiStatus(db,owner,{});
  assert.equal(st.ready,false); assert.equal(st.mode,'deterministic-no-llm');
  assert.match(st.mode_ar,/بلا نموذج لغوي/); assert.equal(st.has_key,false);
  const r=await ai.chatAI(db,owner,'كيف الوضع اليوم؟',{env:{}});
  assert.equal(r.mode,'deterministic-no-llm'); assert.match(r.mode_ar,/بلا نموذج لغوي/);
  assert.match(r.answer_ar,/فعلية/);
  const t=await ai.testConnection(db,owner,{env:{}});
  assert.equal(t.ok,false); assert.match(t.note,/لا اتصال/);
  await db.close();
});

test('ai: mock LLM calls monitored tools, answer + usage + cost tracked, budget enforced',async()=>{
  const {db,owner}=await fixture();
  await ops.setSettings(db,owner,{ai_price_in_per_1m_sar:'10',ai_price_out_per_1m_sar:'30',
    ai_monthly_budget_sar:'20'});
  const fetchImpl=mockFetch([
    { role:'assistant', content:null, tool_calls:[{id:'c1',type:'function',
      function:{name:'get_overview',arguments:'{}'}}] },
    { role:'assistant', content:'اليوم فعلياً لا حركة مسجلة بعد. المصدر: بيانات أدرى الحية.' },
  ]);
  const r=await ai.chatAI(db,owner,'كيف الوضع اليوم؟',{env:MOCK_ENV,fetchImpl});
  assert.equal(r.mode,'llm'); assert.deepEqual(r.tools_used,['get_overview']);
  assert.match(r.answer_ar,/فعلياً/);
  assert.equal(r.usage.input_tokens,200); assert.equal(r.usage.output_tokens,100);
  assert.equal(r.cost_sar,0.005); // 200/1e6*10 + 100/1e6*30
  assert.equal(fetchImpl.seen[0].auth,'Bearer test-only-mock-key');
  assert.ok(fetchImpl.seen[0].body.tools.length>=8,'tools offered to model');
  const st=await ai.aiStatus(db,owner,MOCK_ENV);
  assert.equal(st.ready,true); assert.equal(st.spent_sar,0.005); assert.equal(st.tokens,300);
  // Budget exhausted => deterministic fallback, provider not called.
  await ops.setSettings(db,owner,{ai_monthly_budget_sar:'0.001'});
  const fetch2=mockFetch([{role:'assistant',content:'لن يُستدعى'}]);
  const r2=await ai.chatAI(db,owner,'كيف الوضع اليوم؟',{env:MOCK_ENV,fetchImpl:fetch2});
  assert.equal(r2.mode,'deterministic-no-llm'); assert.match(r2.mode_ar,/حد إنفاق/);
  assert.equal(fetch2.seen.length,0);
  await db.close();
});

test('ai: propose_action creates pending proposal only; factory order executes after owner approval',async()=>{
  const {db,owner,branches,byName}=await fixture(); const kubba=byName('ورق عنب كلاسيك');
  const fetchImpl=mockFetch([
    { role:'assistant', content:null, tool_calls:[{id:'c1',type:'function',
      function:{name:'propose_action',arguments:JSON.stringify({kind:'factory_order',
        title:'طلب معمل مقترح: 50 ورق عنب للفاخرية',branch_id:branches[0].id,
        product_id:kubba.id,qty:50})}}] },
    { role:'assistant', content:'أنشأت مقترحاً معلقاً؛ الاعتماد للإدارة العليا.' },
  ]);
  const r=await ai.chatAI(db,owner,'اطلب من المعمل 50 ورق عنب للفاخرية',{env:MOCK_ENV,fetchImpl});
  assert.match(r.answer_ar,/مقترحاً معلقاً/);
  const pending=await smart.listProposals(db,owner,{status:'pending'});
  assert.equal(pending.length,1); assert.equal(pending[0].kind,'factory_order');
  const before=await db.prepare('SELECT COUNT(*) c FROM factory_orders').get();
  assert.equal(Number(before.c),0,'nothing executed before approval');
  const decided=await smart.decideProposal(db,owner,pending[0].id,true);
  assert.equal(decided.status,'executed');
  const after=await db.prepare('SELECT COUNT(*) c FROM factory_orders').get();
  assert.equal(Number(after.c),1,'factory order created only after owner approval');
  await db.close();
});

test('ai: branch isolation + customer data stripped + audit + search + summary',async()=>{
  const {db,owner,mgrF,branches}=await fixture();
  // Tool with other branch id must be refused for branch manager.
  const cfg=await ai.aiConfig(db,owner.org_id,MOCK_ENV);
  await assert.rejects(()=>ai.executeTool(db,mgrF,cfg,'get_forecast',{branch_id:branches[1].id}),/لا صلاحية/);
  // Order summary strips customer identity by default.
  await ops.createOrder(db,{branch_id:branches[0].id,customer_name:'عميل اختبار',
    customer_phone:'966500000000',fulfillment:'pickup',channel:'store',
    items:[{product_id:(await mv.listProducts(db,owner))[0].id,qty:5}]});
  const summary=await ai.executeTool(db,owner,cfg,'get_orders_summary',{});
  assert.equal(summary.customer_data_shared,false);
  assert.ok(!JSON.stringify(summary).includes('966500000000'),'phone stripped');
  assert.ok(!JSON.stringify(summary).includes('عميل اختبار'),'name stripped');
  // Daily summary + local search work without any provider.
  const daily=await ai.dailySummary(db,owner);
  assert.match(daily.summary_ar,/ملخص اليوم الفعلي/);
  const found=await ai.searchRecords(db,owner,'تنبيه هدر كبة');
  assert.ok(Array.isArray(found.rows));
  // Audit recorded chat + tool.
  await ai.chatAI(db,owner,'كيف الوضع اليوم؟',{env:{}});
  const audits=await db.prepare("SELECT action FROM audit_log WHERE action LIKE 'ai.%'").all();
  assert.ok(audits.some(a=>a.action==='ai.chat')); assert.ok(audits.some(a=>a.action==='ai.tool'));
  await db.close();
});

test('ai: provider error/timeout surface honestly; settings validation',async()=>{
  const {db,owner}=await fixture();
  const badFetch=async()=>({ok:false,status:401,
    text:async()=>JSON.stringify({error:{message:'invalid key (mock)'}})});
  await assert.rejects(()=>ai.chatAI(db,owner,'كيف الوضع؟',{env:MOCK_ENV,fetchImpl:badFetch}),/401/);
  const t=await ai.testConnection(db,owner,{env:MOCK_ENV,fetchImpl:badFetch});
  assert.equal(t.ok,false); assert.match(t.error,/401/);
  await assert.rejects(()=>ops.setSettings(db,owner,{ai_base_url:'http://evil.example.com/v1'}),/https/);
  await ops.setSettings(db,owner,{ai_base_url:'http://localhost:1234/v1',ai_model:'local-test'});
  const st=await ai.aiStatus(db,owner,{ADRA_AI_API_KEY:'x'});
  assert.equal(st.model,'local-test');
  await db.close();
});

test('ai: Groq free preset one-click, zero prices, daily cap, 429 fallback (mock only)',async()=>{
  const {db,owner,mgrF}=await fixture();
  await assert.rejects(()=>ai.applyGroqFreePreset(db,mgrF,{}),/العليا فقط/);
  const r=await ai.applyGroqFreePreset(db,owner,{});
  assert.equal(r.ok,true);
  assert.equal(r.preset.ai_provider,'groq');
  assert.equal(r.preset.ai_model,'qwen/qwen3.8-27b');
  assert.equal(r.preset.ai_base_url,'https://api.groq.com/openai/v1');
  assert.equal(r.preset.ai_monthly_budget_sar,'0');
  assert.equal(r.preset.ai_price_in_per_1m_sar,'0');
  assert.equal(r.preset.ai_daily_request_limit,'90');
  assert.match(r.limits_ar,/100 طلب\/يوم/); assert.equal(r.key_steps_ar.length,3);
  assert.match(r.key_steps_ar[1],/ADRA_AI_API_KEY/);
  assert.equal(r.status.ready,false,'no key yet => deterministic, honestly');
  assert.equal(r.status.daily_request_limit,90);
  // With a mock key the preset model is used at zero cost and requests count.
  const env={ADRA_AI_API_KEY:'test-only-mock-key'};
  const fetchImpl=mockFetch([{role:'assistant',content:'جاهز من نموذج وهمي للاختبار.'}]);
  const chat=await ai.chatAI(db,owner,'كيف الوضع اليوم؟',{env,fetchImpl});
  assert.equal(chat.mode,'llm'); assert.equal(chat.cost_sar,0);
  assert.equal(fetchImpl.seen[0].url,'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(fetchImpl.seen[0].body.model,'qwen/qwen3.8-27b');
  const st=await ai.aiStatus(db,owner,env);
  assert.equal(st.requests_today,1); assert.equal(st.spent_sar,0);
  // 429 => Arabic rate-limit message + deterministic fallback, no throw.
  const fetch429=async()=>({ok:false,status:429,headers:{get:()=>'30'},
    text:async()=>JSON.stringify({error:{message:'rate limit (mock)'}})});
  const limited=await ai.chatAI(db,owner,'كيف الوضع اليوم؟',{env,fetchImpl:fetch429});
  assert.equal(limited.mode,'deterministic-no-llm'); assert.equal(limited.rate_limited,true);
  assert.match(limited.mode_ar,/حد معدل/); assert.match(limited.answer_ar,/فعلية/);
  // Daily internal cap reached => fallback without calling provider.
  await ops.setSettings(db,owner,{ai_daily_request_limit:'1'});
  const fetch2=mockFetch([{role:'assistant',content:'لن يُستدعى'}]);
  const capped=await ai.chatAI(db,owner,'كيف الوضع اليوم؟',{env,fetchImpl:fetch2});
  assert.equal(capped.mode,'deterministic-no-llm'); assert.match(capped.mode_ar,/حد طلبات الذكاء اليومي/);
  assert.equal(fetch2.seen.length,0);
  await db.close();
});
