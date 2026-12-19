'use strict';
/** Arabic voice-entry parser: transcript -> field fills for REVIEW before save.
 * Pure + testable in Node and browser. Never saves by itself. */
(function (root) {
  const AR_NUM = { 'صفر':0,'واحد':1,'وحدة':1,'اثنين':2,'اثنان':2,'ثلاثة':3,'ثلاث':3,'أربعة':4,'اربع':4,'خمسة':5,'خمس':5,
    'ستة':6,'ست':6,'سبعة':7,'سبع':7,'ثمانية':8,'ثمان':8,'تسعة':9,'تسع':9,'عشرة':10,'عشر':10,'عشرين':20,'ثلاثين':30,
    'أربعين':40,'خمسين':50,'ستين':60,'سبعين':70,'ثمانين':80,'تسعين':90,'مئة':100,'مية':100,'مئتين':200 };
  const norm0 = s => String(s||'').replace(/[ً-ٰٟ]/g,'').replace(/إ|أ|آ/g,'ا').replace(/ة/g,'ه').replace(/ى/g,'ي')
    .replace(/[٠-٩]/g,d=>'٠١٢٣٤٥٦٧٨٩'.indexOf(d)).toLowerCase();
  const AR_NUM_N = {}; for (const [k,v] of Object.entries(AR_NUM)) AR_NUM_N[norm0(k)] = v;
  const norm = norm0;
  function parseNumberNear(text) {
    const digits = text.match(/\d+(?:\.\d+)?/); if (digits) return Number(digits[0]);
    let total = null;
    for (const w of norm(text).split(/\s+/)) if (w in AR_NUM_N) total = (total||0) + AR_NUM_N[w];
    return total;
  }
  /** products: [{id,name}]; mode: 'receiving'|'remaining'|'waste' */
  function parseVoiceEntry(transcript, products) {
    const t = norm(transcript); const fills = [];
    let mode = 'receiving';
    if (/متبقي|بقي|باقي/.test(t)) mode = 'remaining';
    else if (/هدر|تالف|مكسور|محروق/.test(t)) mode = 'waste';
    else if (/استلم|وصل|مستلم/.test(t)) mode = 'receiving';
    // split into clauses per product mention
    const mentions = [];
    for (const p of products||[]) {
      const name = norm(p.name); const short = name.replace(/\s+(كلاسيك|سبايسي|صغير|كبير)$/,'');
      let idx = t.indexOf(name); if (idx<0 && short!==name) idx = t.indexOf(short);
      if (idx>=0) mentions.push({ p, idx, len: name.length });
    }
    mentions.sort((a,b)=>a.idx-b.idx);
    mentions.forEach((m,i)=>{
      const end = i+1<mentions.length ? mentions[i+1].idx : t.length;
      const after = t.slice(m.idx + m.len, end);
      const before = t.slice(Math.max(0,m.idx-20), m.idx);
      const qty = parseNumberNear(after) ?? parseNumberNear(before);
      if (qty!==null) fills.push({ product_id:m.p.id, product_name:m.p.name, field:mode, qty });
    });
    return { transcript, mode, fills, needs_review:true };
  }
  const api = { parseVoiceEntry, parseNumberNear, norm };
  if (typeof module!=='undefined') module.exports = api; else root.AdraVoice = api;
})(typeof window!=='undefined'?window:globalThis);
