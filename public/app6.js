'use strict';
/* ADRA AI layer UI (2026-12-20): mode banner, AI settings, connection test.
 * The API key is never entered or shown here — server env only. */
const $6 = id => document.getElementById(id);
async function loadAiStatus(){
  try{
    const st = await api('/api/ai/status');
    const txt = 'حالة الذكاء: '+st.mode_ar+' | إنفاق الشهر '+st.spent_sar+' من '+st.monthly_budget_sar+' ر.س'+(st.daily_request_limit ? ' | طلبات اليوم '+st.requests_today+' من '+st.daily_request_limit : '');
    if($6('aiMode')) $6('aiMode').textContent = txt;
    if($6('aiStatus')) $6('aiStatus').textContent = txt+' | مفتاح مضبوط في الخادم: '+(st.has_key?'نعم':'لا');
    return st;
  }catch(e){ if($6('aiMode')) $6('aiMode').textContent='حالة الذكاء: '+e.message; }
}
async function loadAiSettings(){
  try{
    const s = await api('/api/settings');
    const set=(id,v)=>{ if($6(id)) $6(id).value = v ?? ''; };
    set('setAiOn', s.ai_enabled || '1'); set('setAiProvider', s.ai_provider || 'openai-compatible');
    set('setAiModel', s.ai_model || ''); set('setAiBase', s.ai_base_url || '');
    set('setAiBudget', s.ai_monthly_budget_sar || '20');
    set('setAiPriceIn', s.ai_price_in_per_1m_sar || ''); set('setAiPriceOut', s.ai_price_out_per_1m_sar || '');
    set('setAiShare', s.ai_share_customer_data || '0'); set('setAiDaily', s.ai_daily_request_limit || '0');
    loadAiStatus();
  }catch(e){}
}
document.addEventListener('click', e=>{
  const b = e.target.closest('[data-tab],[data-app],[data-nav]');
  if(!b) return;
  const tab = b.dataset.tab || b.dataset.app || b.dataset.nav;
  if(tab==='chat') loadAiStatus();
  if(tab==='settings') loadAiSettings();
});
if($6('aiTestBtn')) $6('aiTestBtn').onclick = async ()=>{
  $6('aiTestBtn').disabled = true;
  try{
    const r = await api('/api/ai/test', { method:'POST', body:'{}' });
    alert((r.ok ? 'اتصال الذكاء ناجح' : 'اتصال الذكاء غير جاهز') + '\n' + (r.note || r.error || r.mode_ar || ''));
    loadAiStatus();
  }catch(e){ alert(e.message); }
  $6('aiTestBtn').disabled = false;
};
if($6('aiGroqPresetBtn')) $6('aiGroqPresetBtn').onclick = async ()=>{
  $6('aiGroqPresetBtn').disabled = true;
  try{
    const r = await api('/api/ai/preset/groq', { method:'POST', body:'{}' });
    await loadAiSettings();
    alert(r.note + '\n\n' + r.limits_ar + '\n\nخطوات تفعيل المفتاح:\n' + r.key_steps_ar.map((x,i)=>(i+1)+') '+x).join('\n'));
  }catch(e){ alert(e.message); }
  $6('aiGroqPresetBtn').disabled = false;
};
/* Chain onto the existing settings save (app5 already chained app2). */
const prevSetSave6 = $6('setSave')?.onclick;
if($6('setSave')) $6('setSave').onclick = async ()=>{
  if(prevSetSave6) await prevSetSave6();
  try{
    await api('/api/settings', { method:'PUT', body: JSON.stringify({
      ai_enabled:$6('setAiOn').value, ai_provider:$6('setAiProvider').value.trim(),
      ai_model:$6('setAiModel').value.trim(), ai_base_url:$6('setAiBase').value.trim(),
      ai_monthly_budget_sar:$6('setAiBudget').value,
      ai_price_in_per_1m_sar:$6('setAiPriceIn').value,
      ai_price_out_per_1m_sar:$6('setAiPriceOut').value,
      ai_daily_request_limit:$6('setAiDaily').value, ai_share_customer_data:$6('setAiShare').value })});
    loadAiStatus();
  }catch(e){ alert(e.message); }
};
/* Show mode + tools + cost under each assistant answer by wrapping ask(). */
if(typeof ask === 'function'){
  const origAsk = ask;
  window.ask = async message => {
    bubble(message, true);
    try{
      const r = await api('/api/chat', { method:'POST', body: JSON.stringify({ message }) });
      const meta = [r.mode_ar, r.tools_used?.length ? 'أدوات: '+r.tools_used.join('، ') : '',
        r.usage ? 'توكن: '+(r.usage.input_tokens+r.usage.output_tokens) : '',
        r.cost_sar != null ? 'تكلفة: '+r.cost_sar+' ر.س' : (r.cost_note || '')].filter(Boolean).join(' | ');
      bubble(r.answer_ar + (meta ? '\n— ' + meta : ''));
      speak(r.answer_ar);
    }catch(e){ bubble('خطأ: ' + e.message); }
  };
  // Rebind send/chips/voice result to the wrapped ask.
  if($6('sendBtn')) $6('sendBtn').onclick = ()=>{ const v=$6('msg').value.trim();
    if(v){ $6('msg').value=''; window.ask(v); } };
  document.querySelectorAll('[data-q]').forEach(b=>b.onclick=()=>window.ask(b.dataset.q));
}
