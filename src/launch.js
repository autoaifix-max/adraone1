'use strict';
/** ADRA launch batch backend (2026-12-21): first-day checklist, WhatsApp
 * official readiness, Haseem draft (new clients only), 14-day trial clients,
 * product images, Moyasar readiness, weekly report, external Drive backup,
 * morning report. Owner-only. Honesty rules: nothing here sends externally
 * except a Drive upload the owner explicitly runs with env credentials
 * present; payment/WhatsApp/Haseem stay labelled inactive until credentials
 * + owner approval; no keys are ever returned; Durat Alenab (durat-alenab)
 * is hard-blocked from Haseem/accounting by program. */
const crypto = require('node:crypto');
const { now } = require('./db');
const { audit } = require('./audit');
const ops = require('./ops');
const mv = require('./movement');
const growth = require('./growth');
const platform = require('./platform');
const smart = require('./smart');

const err = (m, code = 'VALIDATION') => { const e = new Error(m); e.code = code; return e; };
const clean = (s, max = 300) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const parseJson = (s, f) => { try { return JSON.parse(s); } catch (e) { return f; } };
function assertOwner(user) { if (!user || user.role !== 'owner') throw err('دفعة الإطلاق للإدارة العليا فقط', 'FORBIDDEN'); }
const validDate = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(s + 'T12:00:00Z'));
function dateRange(from, to, defDays = 6) {
  const end = to && validDate(to) ? to : mv.today();
  const start = from && validDate(from) ? from : ops.addDays(end, -defDays);
  if (start > end) throw err('تاريخ البداية بعد تاريخ النهاية');
  return { from: start, to: end };
}
async function orgRow(db, user) {
  const org = await db.prepare('SELECT * FROM organizations WHERE id=?').get(user.org_id);
  if (!org) throw err('مطعم غير موجود', 'NOT_FOUND');
  return org;
}
const inRange = (date, from, to) => date && date >= from && date <= to;

/* ---------------- 1) first-day checklist (one branch) ---------------- */
function storeConfirmMap(settings) {
  const raw = String(settings.first_day_store_confirmed_at || '').trim();
  if (!raw) return {};
  const parsed = parseJson(raw, null);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  return { all: raw }; // legacy plain timestamp = confirmed for every branch
}
async function resolveBranch(db, user, branchId) {
  const branches = await db.prepare('SELECT * FROM branches WHERE org_id=? ORDER BY id').all(user.org_id);
  if (!branches.length) throw err('لا فروع لهذا المطعم', 'NOT_FOUND');
  if (branchId === undefined || branchId === null || branchId === '') return { branch: branches[0], branches };
  const branch = branches.find(b => b.id === Number(branchId));
  if (!branch) throw err('فرع غير موجود في مطعمك', 'NOT_FOUND');
  return { branch, branches };
}
async function firstDay(db, user, { branch_id = null, env = process.env } = {}) {
  assertOwner(user);
  const org = await orgRow(db, user);
  const { branch, branches } = await resolveBranch(db, user, branch_id);
  const settings = await ops.getSettings(db, user.org_id);
  const today = mv.today();

  const confirmedAt = storeConfirmMap(settings)[branch.id] || storeConfirmMap(settings).all || null;

  // Couriers: profiles + linked login accounts + effective branches.
  const profiles = await db.prepare('SELECT * FROM courier_profiles WHERE org_id=? AND active=1 ORDER BY id').all(user.org_id);
  const accounts = await db.prepare("SELECT id,name,email,phone,active FROM users WHERE org_id=? AND role='courier' ORDER BY id").all(user.org_id);
  const accountById = Object.fromEntries(accounts.map(a => [a.id, a]));
  const userBranches = {};
  for (const a of accounts)
    userBranches[a.id] = (await db.prepare('SELECT branch_id FROM user_branches WHERE user_id=?').all(a.id)).map(r => r.branch_id);
  const couriers = profiles.map(p => {
    const profileBranches = parseJson(p.branch_ids_json, []) || [];
    const effective = [...new Set([...profileBranches.map(Number), ...(p.user_id ? userBranches[p.user_id] || [] : [])])];
    const linked = Boolean(p.user_id && accountById[p.user_id] && Number(accountById[p.user_id].active) !== 0);
    return { id: p.id, name: p.name, phone: p.phone, user_id: p.user_id || null, linked,
      branch_ids: effective, ready_for_branch: linked && effective.includes(branch.id),
      note: !p.user_id ? 'ملف بلا حساب دخول' : !linked ? 'حساب الدخول موقوف/غير موجود'
        : !effective.length ? 'مرتبط لكن بلا فرع محدد' : effective.includes(branch.id) ? 'جاهز لهذا الفرع' : 'جاهز لفرع آخر' };
  });
  const courierAccounts = accounts.map(a => ({ id: a.id, name: a.name, email: a.email,
    active: Number(a.active) !== 0, branch_ids: userBranches[a.id] || [],
    linked_profile_id: profiles.find(p => p.user_id === a.id)?.id || null }));
  const couriersDone = (couriers.length > 0 || courierAccounts.some(a => a.active && a.branch_ids.includes(branch.id)))
    && couriers.every(c => c.linked && c.branch_ids.length > 0)
    && (couriers.some(c => c.ready_for_branch) || courierAccounts.some(a => a.active && a.branch_ids.includes(branch.id)));

  // Groq / AI readiness (no key value, readiness only).
  const ai = require('./ai');
  const aiStatus = await ai.aiStatus(db, user, env).catch(e => ({ ready: false, provider: null, model: null, has_key: false, mode_ar: e.message }));
  const groqDone = Boolean(aiStatus.ready && aiStatus.provider === 'groq');

  // Product costs / recipes completeness: x of y active products.
  const products = await db.prepare('SELECT id,name,reference_price FROM products WHERE org_id=? AND active=1 ORDER BY sort_order,id').all(user.org_id);
  const costIds = new Set((await db.prepare('SELECT product_id FROM product_costs WHERE org_id=?').all(user.org_id)).map(r => r.product_id));
  const recipeRows = await db.prepare(`SELECT r.product_id,i.unit_cost FROM recipe_lines r
    JOIN ingredients i ON i.id=r.ingredient_id WHERE r.org_id=?`).all(user.org_id);
  const recipeByProduct = {};
  for (const r of recipeRows) {
    const x = recipeByProduct[r.product_id] ??= { lines: 0, missing_cost: 0 };
    x.lines++; if (r.unit_cost === null || r.unit_cost === undefined) x.missing_cost++;
  }
  const recipeComplete = id => Boolean(recipeByProduct[id]?.lines && !recipeByProduct[id].missing_cost);
  const costComplete = products.filter(p => costIds.has(p.id) || recipeComplete(p.id));
  const costMissing = products.filter(p => !costIds.has(p.id) && !recipeComplete(p.id)).map(p => p.name);

  const delivery = growth.deliveryConfig(settings, branch.city);
  const hours = ops.branchHours(settings, branch.id);
  const branchCfg = parseJson(settings.branch_settings_json, {}) || {};
  const cfg = branchCfg[branch.id] || branchCfg[String(branch.id)] || {};
  const latOk = cfg.lat !== undefined && cfg.lat !== null && cfg.lat !== '' && Number.isFinite(Number(cfg.lat)) && Math.abs(Number(cfg.lat)) <= 90;
  const lngOk = cfg.lng !== undefined && cfg.lng !== null && cfg.lng !== '' && Number.isFinite(Number(cfg.lng)) && Math.abs(Number(cfg.lng)) <= 180;
  const coordsOk = latOk && lngOk && !(Number(cfg.lat) === 0 && Number(cfg.lng) === 0);

  const day = await db.prepare('SELECT status FROM branch_days WHERE branch_id=? AND date=?').get(branch.id, today);
  const ordersToday = (await db.prepare('SELECT created_at FROM orders WHERE org_id=? AND branch_id=?')
    .all(user.org_id, branch.id)).filter(o => mv.riyadhDate(o.created_at) === today).length;
  const openOrders = Number((await db.prepare(`SELECT COUNT(*) c FROM orders WHERE org_id=? AND branch_id=?
    AND status IN ('new','confirmed','preparing','ready','out_for_delivery')`).get(user.org_id, branch.id)).c);
  const imagesCount = Number((await db.prepare('SELECT COUNT(*) c FROM product_images WHERE org_id=?').get(user.org_id)).c);

  const item = (key, label, done, detail, link, extra = {}) =>
    ({ key, label, done: Boolean(done), status: done ? 'done' : 'pending', detail, link, ...extra });
  const items = [
    item('store_confirmed', 'تأكيد أبو مانع للمتجر على جواله', Boolean(confirmedAt),
      confirmedAt ? `مؤكد لهذا الفرع في ${confirmedAt}` : 'لم يُسجل تأكيد بعد؛ افتح المتجر على الجوال ثم سجّل التأكيد من هنا', 'store',
      { confirmed_at: confirmedAt }),
    item('courier_accounts', 'حسابات دخول المناديب مرتبطة ومحددة الفرع', couriersDone,
      couriers.length ? couriers.map(c => `${c.name}: ${c.note}`).join(' · ')
        : courierAccounts.length ? `لا ملفات مناديب؛ حسابات دخول: ${courierAccounts.length}` : 'لا ملفات ولا حسابات مناديب بعد', 'couriers'),
    item('groq', 'جاهزية Groq (مفتاح ونموذج وحد يومي)', groqDone,
      groqDone ? `Groq مهيأ (${aiStatus.model})، حد داخلي ${aiStatus.daily_request_limit || '—'}/يوم، مستخدم اليوم ${aiStatus.requests_today ?? '—'}؛ اختبار الاتصال من الإعدادات يثبت الرد الفعلي`
        : (aiStatus.mode_ar || 'Groq غير مهيأ بعد'), 'settings'),
    item('product_costs', 'تكاليف المنتجات/الوصفات مكتملة', products.length > 0 && costComplete.length === products.length,
      `مكتملة ${costComplete.length} من ${products.length} منتج نشط` +
        (costMissing.length ? `؛ الناقص: ${costMissing.slice(0, 8).join('، ')}${costMissing.length > 8 ? '…' : ''}` : ''),
      'smart', { complete: costComplete.length, total: products.length, missing: costMissing }),
    item('delivery_fees', 'رسوم التوصيل معتمدة', settings.delivery_approved === '1',
      settings.delivery_approved === '1' ? delivery.policy_label : `غير معتمدة بعد: ${delivery.rule}`, 'settings'),
    item('work_hours', 'أوقات العمل معتمدة ومنع الطلب خارجها مفعّل',
      settings.work_hours_approved === '1' && settings.work_hours_enforced === '1',
      `${hours.open}–${hours.close}؛ اعتماد ${settings.work_hours_approved === '1' ? 'تم' : 'لم يتم'}، منع خارج الأوقات ${settings.work_hours_enforced === '1' ? 'مفعّل' : 'غير مفعّل'}`, 'settings'),
    item('branch_coordinates', 'إحداثيات الفرع على الخريطة', coordsOk,
      coordsOk ? `مضبوطة (${Number(cfg.lat)}, ${Number(cfg.lng)})` : 'إحداثيات هذا الفرع غير مدخلة بعد', 'settings',
      { lat: coordsOk ? Number(cfg.lat) : null, lng: coordsOk ? Number(cfg.lng) : null, maps_url: cfg.maps_url || null }),
  ];
  const done = items.filter(i => i.done).length;
  return {
    org_id: user.org_id, restaurant: org.name, slug: org.slug, date: today,
    branch: { id: branch.id, name_ar: branch.name_ar, city: branch.city, slug: branch.slug },
    branches: branches.map(b => ({ id: b.id, name_ar: b.name_ar, city: b.city })),
    items, score: { done, total: items.length, pct: items.length ? Math.round(done / items.length * 100) : 0 },
    ready: done === items.length,
    couriers, courier_accounts: courierAccounts,
    ai: { ready: Boolean(aiStatus.ready), provider: aiStatus.provider || null, model: aiStatus.model || null,
      has_key: Boolean(aiStatus.has_key), mode_ar: aiStatus.mode_ar || null,
      daily_request_limit: aiStatus.daily_request_limit ?? null, requests_today: aiStatus.requests_today ?? null,
      groq_steps: groqDone ? [] : ai.GROQ_KEY_STEPS_AR },
    costs: { complete: costComplete.length, total: products.length, missing: costMissing,
      with_product_cost: products.filter(p => costIds.has(p.id)).length,
      with_complete_recipe: products.filter(p => recipeComplete(p.id)).length },
    actual: { branch_day_status: day?.status || 'not_started', orders_today: ordersToday, open_orders: openOrders,
      active_products: products.length, priced_products: products.filter(p => p.reference_price !== null).length,
      product_images: imagesCount, whatsapp_number_set: Boolean(settings.whatsapp_number),
      store_path: org.slug === 'durat-alenab' ? '/store' : `/store/${org.slug}` },
    links: { store: org.slug === 'durat-alenab' ? '/store' : `/store/${org.slug}`,
      settings: 'settings', couriers: 'couriers', smart: 'smart', day: 'day', orders: 'orders',
      platform: 'platform', growth: 'growth', first_day_api: `/api/launch/first-day?branch_id=${branch.id}` },
    note: 'حالة فعلية من الإعدادات والبيانات فقط؛ التأكيد لا يُسجل إلا بضغطة أبو مانع (owner) من مسار التأكيد.',
  };
}
async function confirmFirstDayStore(db, user, { branch_id, store_confirmed } = {}, env = process.env) {
  assertOwner(user);
  if (store_confirmed !== true) throw err('يلزم store_confirmed:true صراحة لتسجيل تأكيد المتجر');
  const { branch } = await resolveBranch(db, user, branch_id);
  const settings = await ops.getSettings(db, user.org_id);
  const map = storeConfirmMap(settings);
  map[branch.id] = now();
  await ops.setSettings(db, user, { first_day_store_confirmed_at: JSON.stringify(map) });
  await audit(db, { orgId: user.org_id, userId: user.id, action: 'launch.first_day.store_confirm',
    entity: `branch:${branch.id}`, details: { branch_id: branch.id, confirmed_at: map[branch.id] } });
  return firstDay(db, user, { branch_id: branch.id, env });
}

/* ---------------- 2) WhatsApp official readiness (no sending here) ---------------- */
async function whatsappLaunch(db, user, env = process.env) {
  assertOwner(user);
  const settings = await ops.getSettings(db, user.org_id);
  const templates = await platform.whatsappTemplates(db, user, env);
  const setup = growth.whatsappSetup(env, settings);
  const has = k => Boolean(env[k]);
  const configured = has('WHATSAPP_TOKEN') && has('WHATSAPP_PHONE_NUMBER_ID') && has('WHATSAPP_VERIFY_TOKEN');
  return {
    official: { configured, live_activation: false, sending_here: false,
      mode: configured ? 'credentials_present_not_yet_live_verified' : 'wa_me_links_only',
      env: { WHATSAPP_TOKEN: has('WHATSAPP_TOKEN'), WHATSAPP_PHONE_NUMBER_ID: has('WHATSAPP_PHONE_NUMBER_ID'),
        WHATSAPP_VERIFY_TOKEN: has('WHATSAPP_VERIFY_TOKEN') },
      store_wa_me_number_set: Boolean(settings.whatsapp_number),
      webhook_path: '/api/whatsapp/webhook',
      note: configured
        ? 'بيانات الاعتماد موجودة في الخادم لكن الربط غير مُتحقق حياً بعد؛ لا إرسال من هذا المسار.'
        : 'واتساب الرسمي غير مفعّل: روابط wa.me اليدوية فقط حتى إكمال الربط أدناه.' },
    templates: templates.rows, usage: templates.usage, templates_note: templates.note,
    checklist: setup.checklist,
    coexistence_steps: [
      'بقاء تطبيق WhatsApp Business على نفس رقم المتجر مع الربط الرسمي (coexistence) لا يتم من أدرى ومتغيرات Vercel وحدها: ميتا تشترط مزوداً معتمداً (BSP) بنافذة Embedded Signup، وأدرى ليس مزوداً معتمداً بعد.',
      'اختر مزود coexistence معتمداً وقارن سعره وحد الرسائل قبل الاشتراك، وتحقق كتابياً من دعمه بقاء التطبيق على نفس الرقم.',
      'من لوحة المزود ابدأ Embedded Signup بحساب Meta Business للمتجر، واختر «ربط رقم WhatsApp Business الحالي» ثم امسح رمز QR/أدخل رمز الربط من تطبيق WhatsApp Business على جوال المتجر.',
      'امنح الأذونات المطلوبة فقط، ولا تشارك سجل المحادثات السابق إلا بقرار صريح منك.',
      'بعد نجاح الربط خذ من المزود/ميتا: WHATSAPP_TOKEN (رمز وصول دائم) وWHATSAPP_PHONE_NUMBER_ID، واختر WHATSAPP_VERIFY_TOKEN بنفسك، وضع الثلاثة في Vercel Production فقط (لا في المحادثة ولا الواجهة) ثم أعد النشر.',
      'سجّل Webhook على /api/whatsapp/webhook بنفس WHATSAPP_VERIFY_TOKEN واشترك في حدث messages، ثم اعتمد قوالب الرسائل في Meta.',
      'اختبر الإرسال والاستقبال على رقمك أولاً قبل أي عميل، وراقب حد القوالب والتكلفة في هذا القسم.',
    ],
    direct_cloud_api_steps: setup.steps,
    note: 'هذا المسار حالة وخطوات فقط؛ الإرسال الفعلي لا يحدث هنا ولا يُدّعى تفعيل حي دون تحقق بعد الربط.',
  };
}

/* ---------------- 3) Haseem draft (new clients only) ---------------- */
async function haseemDraft(db, user, { from = null, to = null, env = process.env } = {}) {
  assertOwner(user);
  const org = await orgRow(db, user);
  if (org.slug === 'durat-alenab')
    throw err('درة العنب محظورة برمجياً من حسيم وأي محاسبة خارجية؛ حسيم لعملاء أدرى الجدد فقط', 'FORBIDDEN');
  const range = dateRange(from, to, 29);
  const settings = await ops.getSettings(db, user.org_id);
  const integration = await db.prepare("SELECT * FROM integrations WHERE org_id=? AND kind='accounting' AND provider='haseem'")
    .get(user.org_id);
  const hasKey = Boolean(env.ADRA_INTEGRATION_HASEEM_API_KEY);
  const enabledSetting = settings.haseem_enabled === '1';
  const branches = Object.fromEntries((await db.prepare('SELECT id,name_ar FROM branches WHERE org_id=?').all(user.org_id))
    .map(b => [b.id, b.name_ar]));

  const orders = (await db.prepare(`SELECT * FROM orders WHERE org_id=? AND status='delivered' ORDER BY id`).all(user.org_id))
    .filter(o => inRange(mv.riyadhDate(o.delivered_at || o.created_at), range.from, range.to));
  const posSales = await db.prepare(`SELECT * FROM pos_sales WHERE org_id=? AND sale_date BETWEEN ? AND ? ORDER BY id`)
    .all(user.org_id, range.from, range.to);

  const invoices = [], journal = [];
  for (const o of orders) {
    const items = await db.prepare('SELECT product_name,unit,qty,unit_price FROM order_items WHERE order_id=?').all(o.id);
    const complete = o.total_sar !== null && o.total_complete !== 0 && items.every(i => i.unit_price !== null);
    const subtotal = o.subtotal_sar ?? r2(items.reduce((s, i) => s + (i.unit_price || 0) * i.qty, 0));
    const discount = r2(o.discount_sar || 0), deliveryFee = r2(o.delivery_fee || 0);
    invoices.push({ draft_reference: `HASEEM-DRAFT-${o.code}`, source: 'delivered_order', reference: o.code,
      date: mv.riyadhDate(o.delivered_at || o.created_at), branch: branches[o.branch_id] || null,
      customer_name: o.customer_name, channel: o.channel, payment_method: o.payment_method || null,
      payment_status: o.payment_status, subtotal_sar: r2(subtotal), discount_sar: discount,
      delivery_fee_sar: deliveryFee, total_sar: o.total_sar === null ? null : r2(o.total_sar),
      complete, status: 'draft', sent: false,
      lines: items.map(i => ({ product: i.product_name, unit: i.unit, qty: i.qty, unit_price: i.unit_price,
        line_total_sar: i.unit_price === null ? null : r2(i.qty * i.unit_price) })) });
    if (complete) {
      const date = mv.riyadhDate(o.delivered_at || o.created_at);
      journal.push({ date, reference: o.code, source: o.channel, account: 'النقدية/الذمم',
        debit_sar: r2(o.total_sar), credit_sar: 0 });
      journal.push({ date, reference: o.code, source: o.channel, account: 'إيرادات المبيعات',
        debit_sar: 0, credit_sar: r2(subtotal - discount) });
      if (deliveryFee) journal.push({ date, reference: o.code, source: o.channel, account: 'إيرادات التوصيل',
        debit_sar: 0, credit_sar: deliveryFee });
    }
  }
  for (const s of posSales) {
    const items = await db.prepare('SELECT product_name,unit,qty,unit_price FROM pos_sale_items WHERE sale_id=?').all(s.id);
    invoices.push({ draft_reference: `HASEEM-DRAFT-${s.code}`, source: 'pos', reference: s.code,
      date: s.sale_date, branch: branches[s.branch_id] || null, customer_name: s.customer_name || null,
      channel: 'pos', payment_method: s.payment_method, payment_status: 'paid',
      subtotal_sar: r2(s.total_sar), discount_sar: 0, delivery_fee_sar: 0, total_sar: r2(s.total_sar),
      complete: true, status: 'draft', sent: false,
      lines: items.map(i => ({ product: i.product_name, unit: i.unit, qty: i.qty, unit_price: i.unit_price,
        line_total_sar: r2(i.qty * i.unit_price) })) });
    journal.push({ date: s.sale_date, reference: s.code, source: 'pos',
      account: s.payment_method === 'card' ? 'الشبكة/البنك' : 'النقدية', debit_sar: r2(s.total_sar), credit_sar: 0 });
    journal.push({ date: s.sale_date, reference: s.code, source: 'pos', account: 'إيرادات المبيعات',
      debit_sar: 0, credit_sar: r2(s.total_sar) });
  }
  const debit = r2(journal.reduce((s, j) => s + j.debit_sar, 0));
  const credit = r2(journal.reduce((s, j) => s + j.credit_sar, 0));
  return {
    provider: 'haseem', provider_name: 'حسيم Haseem', restaurant: org.name, slug: org.slug,
    from: range.from, to: range.to,
    connection: { configured: hasKey, has_api_key: hasKey, env_name: 'ADRA_INTEGRATION_HASEEM_API_KEY',
      enabled_setting: enabledSetting, integrations_enabled: settings.integrations_enabled === '1',
      integration_status: integration?.status || 'inactive', last_sync_at: integration?.last_sync_at || null,
      active: false, sending: false,
      label: 'غير مفعّل للإرسال: مسودة مراجعة فقط حتى اعتماد الربط وبيانات الاعتماد والتحقق من واجهة حسيم' },
    invoices, journal,
    totals: { invoices: invoices.length, delivered_orders: orders.length, pos_sales: posSales.length,
      incomplete_invoices: invoices.filter(i => !i.complete).length,
      total_sar: r2(invoices.reduce((s, i) => s + (i.total_sar || 0), 0)),
      journal_debit_sar: debit, journal_credit_sar: credit, journal_balanced: debit === credit },
    note: 'مسودة فواتير وقيود من طلبات مسلمة وكاشير فعليين للمراجعة؛ لا إرسال إلى حسيم من هذا المسار، ودرة العنب محظورة برمجياً.',
  };
}

/* ---------------- 4) trial clients (14 days, internal only) ---------------- */
const TRIAL_STAGES = { lead: 'عميل محتمل', contacted: 'تم التواصل', demo: 'عرض/شرح', trial_active: 'تجربة جارية',
  trial_ending: 'التجربة تنتهي قريباً', converted: 'تحول لاشتراك', lost: 'خسرناه' };
const PAYMENT_BLOCKERS = { none: 'لا عائق', price: 'السعر', no_payment_method: 'لا وسيلة دفع',
  needs_invoice: 'يحتاج فاتورة', needs_approval: 'يحتاج اعتماد شريك/إدارة', timing: 'التوقيت',
  no_response: 'لا رد', other: 'أخرى' };
function trialPlan(body = {}) {
  const plans = platform.PLANS;
  const byPrice = plans.find(p => p.price_sar_monthly === Number(body.plan_price_sar ?? body.proposed_plan_price_sar ?? body.plan_price));
  const byCode = plans.find(p => p.code === String(body.plan_code || body.proposed_plan || '').trim().toLowerCase());
  const plan = byCode || byPrice || plans.find(p => p.code === 'growth');
  return plan;
}
function trialView(row, followups = []) {
  return { ...row, stage_ar: TRIAL_STAGES[row.stage] || row.stage,
    payment_blocker_ar: PAYMENT_BLOCKERS[row.payment_blocker] || row.payment_blocker,
    plan_proposed: true, trial_days: 14,
    trial_days_left: row.trial_ends_at
      ? Math.max(0, Math.round((new Date(row.trial_ends_at + 'T12:00:00Z') - new Date(mv.today() + 'T12:00:00Z')) / 864e5)) : null,
    followups };
}
async function listTrialClients(db, user) {
  assertOwner(user);
  const rows = await db.prepare('SELECT * FROM trial_clients WHERE org_id=? ORDER BY id DESC').all(user.org_id);
  const followups = await db.prepare('SELECT * FROM trial_followups WHERE org_id=? ORDER BY id').all(user.org_id);
  const byClient = {};
  for (const f of followups) (byClient[f.trial_client_id] ??= []).push(f);
  const today = mv.today();
  return { rows: rows.map(r => trialView(r, byClient[r.id] || [])),
    stages: TRIAL_STAGES, payment_blockers: PAYMENT_BLOCKERS,
    plans: platform.publicPlans().plans, trial_days: 14,
    summary: { total: rows.length,
      by_stage: Object.fromEntries(Object.keys(TRIAL_STAGES).map(s => [s, rows.filter(r => r.stage === s).length])),
      due_followups: rows.filter(r => r.next_followup_at && r.next_followup_at.slice(0, 10) <= today
        && !['converted', 'lost'].includes(r.stage)).length },
    note: 'بيانات تواصل داخلية لمتابعة أبو مانع فقط؛ لا تواصل خارجي ولا إرسال من النظام، والباقات مقترحة 149/299/599.' };
}
async function createTrialClient(db, user, body = {}) {
  assertOwner(user);
  const name = clean(body.restaurant_name || body.name, 120);
  if (!name) throw err('اسم مطعم العميل التجريبي مطلوب');
  const stage = String(body.stage || 'lead').trim();
  if (!TRIAL_STAGES[stage]) throw err('مرحلة عميل تجريبي غير معروفة: ' + Object.keys(TRIAL_STAGES).join(', '));
  const blocker = String(body.payment_blocker || 'none').trim();
  if (!PAYMENT_BLOCKERS[blocker]) throw err('عائق دفع غير معروف: ' + Object.keys(PAYMENT_BLOCKERS).join(', '));
  const phone = clean(body.contact_phone || body.phone, 30) || null;
  if (phone && !/^\+?\d{9,15}$/.test(phone.replace(/[\s-]/g, ''))) throw err('رقم تواصل العميل التجريبي غير صالح');
  const email = clean(body.contact_email || body.email, 120) || null;
  if (email && !/^[^@\s]+@[^@\s]+$/.test(email)) throw err('بريد تواصل العميل التجريبي غير صالح');
  const start = body.trial_start_date && validDate(body.trial_start_date) ? body.trial_start_date : mv.today();
  const next = body.next_followup_at ? String(body.next_followup_at).slice(0, 10) : null;
  if (next && !validDate(next)) throw err('موعد المتابعة بصيغة YYYY-MM-DD');
  const plan = trialPlan(body);
  const id = Number((await db.prepare(`INSERT INTO trial_clients(org_id,restaurant_name,activity,city,contact_name,
      contact_phone,contact_email,plan_code,plan_price_sar,stage,payment_blocker,note,trial_start_date,
      trial_ends_at,next_followup_at,created_by,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(user.org_id, name, clean(body.activity, 80) || null, clean(body.city, 60) || null,
      clean(body.contact_name, 80) || null, phone, email, plan.code, plan.price_sar_monthly, stage, blocker,
      clean(body.note, 1000) || null, start, ops.addDays(start, 14), next, user.id, now(), now())).lastInsertRowid);
  await audit(db, { orgId: user.org_id, userId: user.id, action: 'launch.trial_client.create',
    entity: `trial_client:${id}`, details: { restaurant_name: name, plan_code: plan.code, stage } });
  const row = await db.prepare('SELECT * FROM trial_clients WHERE id=? AND org_id=?').get(id, user.org_id);
  return trialView(row, []);
}
async function followupTrialClient(db, user, id, body = {}) {
  assertOwner(user);
  const client = await db.prepare('SELECT * FROM trial_clients WHERE id=? AND org_id=?').get(Number(id), user.org_id);
  if (!client) throw err('عميل تجريبي غير موجود', 'NOT_FOUND');
  const note = clean(body.note, 1000);
  if (!note) throw err('ملاحظة المتابعة مطلوبة');
  const stage = body.stage ? String(body.stage).trim() : null;
  if (stage && !TRIAL_STAGES[stage]) throw err('مرحلة عميل تجريبي غير معروفة');
  const blocker = body.payment_blocker ? String(body.payment_blocker).trim() : null;
  if (blocker && !PAYMENT_BLOCKERS[blocker]) throw err('عائق دفع غير معروف');
  const next = body.next_followup_at ? String(body.next_followup_at).slice(0, 10) : null;
  if (next && !validDate(next)) throw err('موعد المتابعة بصيغة YYYY-MM-DD');
  const fid = Number((await db.prepare(`INSERT INTO trial_followups(org_id,trial_client_id,note,stage_after,
      payment_blocker,next_followup_at,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)`)
    .run(user.org_id, client.id, note, stage, blocker, next, user.id, now())).lastInsertRowid);
  await db.prepare(`UPDATE trial_clients SET stage=?,payment_blocker=?,next_followup_at=?,note=?,updated_at=? WHERE id=?`)
    .run(stage || client.stage, blocker || client.payment_blocker,
      body.next_followup_at !== undefined ? next : client.next_followup_at,
      clean(body.client_note, 1000) || client.note, now(), client.id);
  await audit(db, { orgId: user.org_id, userId: user.id, action: 'launch.trial_client.followup',
    entity: `trial_client:${client.id}`, details: { followup_id: fid, stage, payment_blocker: blocker } });
  const row = await db.prepare('SELECT * FROM trial_clients WHERE id=? AND org_id=?').get(client.id, user.org_id);
  const followups = await db.prepare('SELECT * FROM trial_followups WHERE trial_client_id=? AND org_id=? ORDER BY id')
    .all(client.id, user.org_id);
  return trialView(row, followups);
}

/* ---------------- 5) product images ---------------- */
const IMAGE_MIMES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const IMAGE_MAX_BYTES = 3 * 1024 * 1024;
function imageMagicOk(mime, buf) {
  if (mime === 'image/png') return buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  if (mime === 'image/jpeg') return buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  if (mime === 'image/webp') return buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  return false;
}
async function saveProductImage(db, user, productId, body = {}) {
  assertOwner(user);
  const product = await db.prepare('SELECT * FROM products WHERE id=? AND org_id=?').get(Number(productId), user.org_id);
  if (!product) throw err('منتج غير موجود في مطعمك', 'NOT_FOUND');
  let mime = clean(body.mime || body.content_type, 60).toLowerCase();
  let b64 = String(body.data_base64 || body.image_base64 || body.base64 || body.data || '').trim();
  const dataUrl = b64.match(/^data:([^;,]+);base64,(.*)$/s);
  if (dataUrl) { mime = mime || dataUrl[1].toLowerCase(); b64 = dataUrl[2]; }
  if (!IMAGE_MIMES[mime]) throw err('صورة المنتج PNG أو JPEG أو WebP فقط');
  b64 = b64.replace(/\s/g, '');
  if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw err('بيانات الصورة base64 غير صالحة');
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length) throw err('الصورة فارغة');
  if (buf.length > IMAGE_MAX_BYTES) throw err('حجم صورة المنتج يتجاوز 3MB', 'TOO_LARGE');
  if (!imageMagicOk(mime, buf)) throw err('محتوى الصورة لا يطابق نوعها المعلن');
  const filename = (clean(body.filename, 120).split(/[\\/]/).pop() || `product-${product.id}.${IMAGE_MIMES[mime]}`)
    .replace(/[^\w.\-؀-ۿ ]/g, '_');
  const ts = now();
  await db.prepare(`INSERT INTO product_images(org_id,product_id,mime,filename,size,data,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(org_id,product_id) DO UPDATE SET mime=excluded.mime,filename=excluded.filename,
      size=excluded.size,data=excluded.data,created_by=excluded.created_by,updated_at=excluded.updated_at`)
    .run(user.org_id, product.id, mime, filename, buf.length, buf, user.id, ts, ts);
  await audit(db, { orgId: user.org_id, userId: user.id, action: 'launch.product_image.save',
    entity: `product:${product.id}`, details: { mime, size: buf.length, filename } });
  const org = await orgRow(db, user);
  return { product_id: product.id, product: product.name, mime, filename, size: buf.length, updated_at: ts,
    has_image: true, image_url: `/api/store/products/${product.id}/image?restaurant=${encodeURIComponent(org.slug)}&v=${encodeURIComponent(ts)}` };
}
async function deleteProductImage(db, user, productId) {
  assertOwner(user);
  const product = await db.prepare('SELECT * FROM products WHERE id=? AND org_id=?').get(Number(productId), user.org_id);
  if (!product) throw err('منتج غير موجود في مطعمك', 'NOT_FOUND');
  const r = await db.prepare('DELETE FROM product_images WHERE org_id=? AND product_id=?').run(user.org_id, product.id);
  if (!Number(r.changes)) throw err('لا صورة لهذا المنتج', 'NOT_FOUND');
  await audit(db, { orgId: user.org_id, userId: user.id, action: 'launch.product_image.delete',
    entity: `product:${product.id}` });
  return { ok: true, product_id: product.id, has_image: false, image_url: null };
}
/** Public store image: bytes only for an active product of the named
 * restaurant (default Durat Alenab); anything else is a plain 404. */
async function publicProductImage(db, productId, slug = null) {
  const org = await ops.orgBySlug(db, slug || null);
  if (!org) return null;
  const row = await db.prepare(`SELECT pi.mime,pi.filename,pi.size,pi.data,pi.updated_at
    FROM product_images pi JOIN products p ON p.id=pi.product_id
    WHERE pi.org_id=? AND pi.product_id=? AND p.org_id=? AND p.active=1`)
    .get(org.id, Number(productId), org.id);
  if (!row || !row.data) return null;
  return { mime: row.mime, filename: row.filename, size: Number(row.size),
    data: Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data), updated_at: row.updated_at };
}


/* ---------------- product videos (short box clips, owner upload) ---------------- */
const VIDEO_MIMES = { 'video/mp4':'mp4', 'video/webm':'webm' };
const VIDEO_MAX_BYTES = 12 * 1024 * 1024;
function videoMagicOk(mime, buf) {
  if (mime==='video/mp4') return buf.length>12 && buf.toString('ascii',4,8)==='ftyp';
  if (mime==='video/webm') return buf.length>4 && buf[0]===0x1a && buf[1]===0x45 && buf[2]===0xdf && buf[3]===0xa3;
  return false;
}
async function saveProductVideo(db,user,productId,body={}) {
  assertOwner(user);
  const product=await db.prepare('SELECT * FROM products WHERE id=? AND org_id=?').get(Number(productId),user.org_id);
  if(!product) throw err('منتج غير موجود في مطعمك','NOT_FOUND');
  let mime=clean(body.mime||body.content_type,60).toLowerCase();
  let b64=String(body.data_base64||body.video_base64||body.base64||body.data||'').trim();
  const dataUrl=b64.match(/^data:([^;,]+);base64,(.*)$/s);
  if(dataUrl){mime=mime||dataUrl[1].toLowerCase();b64=dataUrl[2];}
  if(!VIDEO_MIMES[mime]) throw err('فيديو المنتج MP4 أو WebM فقط');
  b64=b64.replace(/\s/g,'');
  if(!b64||!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw err('بيانات الفيديو base64 غير صالحة');
  const buf=Buffer.from(b64,'base64');
  if(!buf.length) throw err('الفيديو فارغ');
  if(buf.length>VIDEO_MAX_BYTES) throw err('حجم فيديو المنتج يتجاوز 12MB؛ قصّره قبل الرفع','TOO_LARGE');
  if(!videoMagicOk(mime,buf)) throw err('محتوى الفيديو لا يطابق نوعه المعلن');
  const filename=(clean(body.filename,120).split(/[\\/]/).pop()||`product-${product.id}.${VIDEO_MIMES[mime]}`).replace(/[^\w.\-\u0600-\u06FF ]/g,'_');
  const ts=now();
  await db.prepare(`INSERT INTO product_videos(org_id,product_id,mime,filename,size,data,created_by,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(org_id,product_id) DO UPDATE SET mime=excluded.mime,filename=excluded.filename,
      size=excluded.size,data=excluded.data,created_by=excluded.created_by,updated_at=excluded.updated_at`)
    .run(user.org_id,product.id,mime,filename,buf.length,buf,user.id,ts,ts);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'launch.product_video.save',entity:`product:${product.id}`,details:{mime,size:buf.length,filename}});
  const org=await orgRow(db,user);
  return {product_id:product.id,product:product.name,mime,filename,size:buf.length,updated_at:ts,has_video:true,
    video_url:`/api/store/products/${product.id}/video?restaurant=${encodeURIComponent(org.slug)}&v=${encodeURIComponent(ts)}`};
}
async function deleteProductVideo(db,user,productId) {
  assertOwner(user);
  const product=await db.prepare('SELECT * FROM products WHERE id=? AND org_id=?').get(Number(productId),user.org_id);
  if(!product) throw err('منتج غير موجود في مطعمك','NOT_FOUND');
  const r=await db.prepare('DELETE FROM product_videos WHERE org_id=? AND product_id=?').run(user.org_id,product.id);
  if(!Number(r.changes)) throw err('لا فيديو لهذا المنتج','NOT_FOUND');
  await audit(db,{orgId:user.org_id,userId:user.id,action:'launch.product_video.delete',entity:`product:${product.id}`});
  return {ok:true,product_id:product.id,has_video:false,video_url:null};
}
async function publicProductVideo(db,productId,slug=null) {
  const org=await ops.orgBySlug(db,slug||null); if(!org) return null;
  const row=await db.prepare(`SELECT pv.mime,pv.filename,pv.size,pv.data,pv.updated_at
    FROM product_videos pv JOIN products p ON p.id=pv.product_id
    WHERE pv.org_id=? AND pv.product_id=? AND p.org_id=? AND p.active=1`).get(org.id,Number(productId),org.id);
  if(!row||!row.data) return null;
  return {mime:row.mime,filename:row.filename,size:Number(row.size),
    data:Buffer.isBuffer(row.data)?row.data:Buffer.from(row.data),updated_at:row.updated_at};
}

/* ---------------- 6) Moyasar payment readiness (no charge) ---------------- */
function keyMode(key) {
  const k = String(key || '');
  if (!k) return null;
  if (/_test_|^test[-_]/i.test(k)) return 'test';
  if (/_live_|^live[-_]/i.test(k)) return 'live';
  return 'unknown';
}
async function paymentReadiness(db, user, env = process.env) {
  assertOwner(user);
  const settings = await ops.getSettings(db, user.org_id);
  const st = platform.paymentStatus(settings, env);
  const secret = env.ADRA_PAYMENT_SECRET_KEY || env.MOYASAR_SECRET_KEY || '';
  const pub = env.ADRA_PAYMENT_PUBLIC_KEY || env.MOYASAR_PUBLIC_KEY || '';
  const secretMode = keyMode(secret), publicMode = keyMode(pub);
  const mode = secretMode && secretMode !== 'unknown' ? secretMode
    : publicMode && publicMode !== 'unknown' ? publicMode : (secret || pub ? 'unknown' : null);
  const modeMismatch = Boolean(secretMode && publicMode && secretMode !== 'unknown'
    && publicMode !== 'unknown' && secretMode !== publicMode);
  const provider = st.provider || 'moyasar';
  const checks = [
    { key: 'provider', label: 'المزود Moyasar مضبوط من الإعدادات/البيئة', done: st.provider === 'moyasar' },
    { key: 'secret_key', label: 'مفتاح سري في الخادم (ADRA_PAYMENT_SECRET_KEY أو MOYASAR_SECRET_KEY)', done: Boolean(secret) },
    { key: 'public_key', label: 'مفتاح عام في الخادم (ADRA_PAYMENT_PUBLIC_KEY أو MOYASAR_PUBLIC_KEY)', done: Boolean(pub) },
    { key: 'mode_consistent', label: 'وضع المفتاحين متطابق (test/live)', done: Boolean(secret && pub && !modeMismatch && mode !== 'unknown') },
    { key: 'webhook_secret', label: 'سر Webhook موجود (ADRA_PAYMENT_WEBHOOK_SECRET)', done: Boolean(env.ADRA_PAYMENT_WEBHOOK_SECRET) },
    { key: 'payment_enabled', label: 'الدفع الإلكتروني مفعّل من الإعدادات باعتماد أبو مانع', done: settings.payment_enabled === '1' },
  ];
  const ready = checks.every(c => c.done);
  return { provider, mode, mode_mismatch: modeMismatch, ready, active: Boolean(st.active && ready),
    configured: Boolean(secret && pub), has_secret: Boolean(secret), has_public: Boolean(pub),
    has_webhook_secret: Boolean(env.ADRA_PAYMENT_WEBHOOK_SECRET),
    payment_enabled: settings.payment_enabled === '1', methods: ['mada', 'apple_pay', 'cash_on_delivery'],
    webhook_path: '/api/payment/webhook', checks,
    label: ready ? `Moyasar جاهز بوضع ${mode} (تحقق محلي فقط؛ لم يُخصم شيء)`
      : 'Moyasar غير مفعّل: الدفع عند الاستلام يعمل، ولا خصم إلكتروني حتى اكتمال الخطوات',
    steps: [
      'أنشئ حساب Moyasar وفعّل مدى وApple Pay من لوحته.',
      'ابدأ بمفاتيح الاختبار (pk_test/sk_test): ضع العام في ADRA_PAYMENT_PUBLIC_KEY والسري في ADRA_PAYMENT_SECRET_KEY في Vercel Production فقط، ولا ترسلهما في المحادثة.',
      'اختر سر Webhook وضعه في ADRA_PAYMENT_WEBHOOK_SECRET؛ تنبيه: مسار /api/payment/webhook الحالي يتحقق من ترويسة x-adra-payment-secret المخصصة، فيلزم وسيط يضيفها أو تحقق توقيع Moyasar قبل الاعتماد الحي.',
      'اضبط مزود الدفع moyasar وفعّل الدفع الإلكتروني من إعدادات أدرى باعتمادك، ثم نفّذ اختبار الجاهزية هنا (لا يخصم ولا ينشئ دفعاً).',
      'جرّب طلباً حقيقياً صغيراً بوضع test من المتجر وتأكد من وصول Webhook وتحديث حالة الطلب.',
      'بعد نجاح الاختبار استبدل المفاتيح بمفاتيح live (pk_live/sk_live) وأعد النشر وراقب أول عملية.',
    ] };
}
async function paymentTest(db, user, env = process.env) {
  const readiness = await paymentReadiness(db, user, env);
  await audit(db, { orgId: user.org_id, userId: user.id, action: 'launch.payment.test',
    details: { ready: readiness.ready, mode: readiness.mode, charged: false, payment_created: false } });
  return { tested: true, charged: false, payment_created: false, external_call: false,
    result: readiness.ready ? 'ready' : 'not_ready', ...readiness,
    note: 'اختبار جاهزية محلي فقط: لم يُخصم مبلغ ولم تُنشأ عملية دفع ولم يُتصل بـMoyasar.' };
}

/* ---------------- 7) weekly report ---------------- */
async function weeklyReport(db, user, { to = null } = {}) {
  assertOwner(user);
  const org = await orgRow(db, user);
  const { from, to: end } = dateRange(null, to, 6);
  const settings = await ops.getSettings(db, user.org_id);
  const pos = await db.prepare(`SELECT COUNT(*) c,COALESCE(SUM(total_sar),0) s FROM pos_sales
    WHERE org_id=? AND sale_date BETWEEN ? AND ?`).get(user.org_id, from, end);
  const orders = await db.prepare('SELECT * FROM orders WHERE org_id=? ORDER BY id').all(user.org_id);
  const delivered = orders.filter(o => o.status === 'delivered'
    && inRange(mv.riyadhDate(o.delivered_at || o.created_at), from, end));
  const storeOrders = orders.filter(o => o.channel === 'store'
    && inRange(mv.riyadhDate(o.created_at), from, end));
  const wasteRows = await db.prepare(`SELECT p.name product,p.unit,
      SUM(l.waste_damaged+l.waste_broken+l.waste_burnt+l.waste_unfit+l.waste_internal+l.waste_adjustment) waste
    FROM day_lines l JOIN branch_days d ON d.id=l.day_id JOIN products p ON p.id=l.product_id
    WHERE d.org_id=? AND d.date BETWEEN ? AND ? GROUP BY p.id,p.name,p.unit`).all(user.org_id, from, end);
  const wasteTotal = r2(wasteRows.reduce((s, r) => s + Number(r.waste || 0), 0));
  const deliveryOrders = delivered.filter(o => o.fulfillment === 'delivery');
  const durations = deliveryOrders.map(o => {
    const start = o.picked_up_at || o.assigned_at;
    if (!start || !o.delivered_at) return null;
    const m = (new Date(o.delivered_at) - new Date(start)) / 60000;
    return Number.isFinite(m) && m >= 0 ? m : null;
  }).filter(v => v !== null);
  const profit = await smart.profitability(db, user, { from, to: end });
  const profitSar = profit.complete && delivered.length > 0
    ? r2(profit.branches.reduce((s, b) => s + (b.profit || 0), 0)) : null;
  const missingCosts = delivered.length ? profit.missing_costs
    : [...new Set([...profit.missing_costs, 'لا طلبات مسلمة في الفترة لحساب الربحية'])];
  const posSar = r2(pos.s), deliveredSar = r2(delivered.reduce((s, o) => s + (o.total_sar || 0), 0));
  const deliveryFees = r2(deliveryOrders.reduce((s, o) => s + Number(o.delivery_fee || 0), 0));
  const avgMinutes = durations.length ? r2(durations.reduce((s, v) => s + v, 0) / durations.length) : null;
  const byStatus = {};
  for (const o of storeOrders) byStatus[o.status] = (byStatus[o.status] || 0) + 1;
  const text = [
    `تقرير ${org.name} الأسبوعي ${from} إلى ${end}`,
    `المبيعات: كاشير ${posSar} ر.س (${Number(pos.c)} عملية) + طلبات مسلمة ${deliveredSar} ر.س (${delivered.length} طلب) = ${r2(posSar + deliveredSar)} ر.س`,
    `طلبات المتجر: ${storeOrders.length} طلباً في الأسبوع`,
    `الهدر المسجل: ${wasteTotal} (مجموع وحدات الأصناف من الإغلاقات)`,
    `التوصيل: ${deliveryOrders.length} طلباً مسلماً، رسوم ${deliveryFees} ر.س` +
      (avgMinutes !== null ? `، متوسط زمن التوصيل ${avgMinutes} دقيقة (من ${durations.length} طلباً بوقت استلام/إسناد مسجل)` : '، متوسط الزمن غير متوفر لعدم تسجيل وقت الاستلام'),
    profitSar !== null ? `الربحية التشغيلية: ${profitSar} ر.س من تكاليف مدخلة فقط`
      : `الربحية: غير محسوبة (${missingCosts.join('، ') || 'تكاليف ناقصة'})`,
  ].join('\n');
  return { org_id: user.org_id, restaurant: org.name, from, to: end,
    sales: { pos_count: Number(pos.c), pos_sar: posSar, delivered_count: delivered.length,
      delivered_sar: deliveredSar, total_sar: r2(posSar + deliveredSar),
      note: 'كاشير داخلي + طلبات مسلمة فعلية؛ لا سهل ولا محاسبة خارجية.' },
    store_orders: { count: storeOrders.length, by_status: byStatus },
    waste: { total: wasteTotal, by_product: wasteRows.map(r => ({ product: r.product, unit: r.unit, waste: r2(r.waste) }))
      .filter(r => r.waste > 0).sort((a, b) => b.waste - a.waste) },
    delivery: { delivered_count: deliveryOrders.length, fees_sar: deliveryFees,
      avg_minutes: avgMinutes, avg_sample: durations.length },
    profitability: { calculated: profitSar !== null, profit_sar: profitSar,
      missing_costs: missingCosts, note: profit.note, scope: 'طلبات مسلمة وإغلاقات + تكاليف مدخلة فقط' },
    text, whatsapp_link: ops.waLink(settings.whatsapp_number, text),
    whatsapp_number_set: Boolean(settings.whatsapp_number),
    schedule: { enabled: settings.weekly_report_enabled === '1', day: settings.weekly_report_day,
      time: settings.weekly_report_time,
      note: 'جدولة داخلية من الإعدادات لعرض الموعد؛ التوليد عند الطلب والإرسال يدوي برابط wa.me، ولا إرسال تلقائي يُدّعى دون مجدول خارجي يضبطه أبو مانع.' },
    note: 'أرقام فعلية من أدرى؛ الربحية من تكاليف مدخلة فقط أو تظهر غير محسوبة.' };
}

/* ---------------- 8) external backup (Drive) ---------------- */
const DRIVE_STEPS = [
  'أنشئ مجلداً في Google Drive لنسخ أدرى وانسخ معرّفه من رابط المجلد (الجزء بعد /folders/).',
  'احصل على رمز وصول Google بصلاحية drive.file فقط (OAuth من حسابك أو حساب خدمة تشاركه المجلد)؛ لا تضع كلمة مرور Google في أي مكان.',
  'ضع ADRA_DRIVE_ACCESS_TOKEN وADRA_DRIVE_FOLDER_ID في Vercel Production فقط ثم أعد النشر.',
  'شغّل الرفع من هنا وتحقق من ظهور الملف في المجلد؛ تنبيه: رمز OAuth قصير العمر (نحو ساعة غالباً) فيلزم تجديده أو ربط Refresh Token/حساب خدمة قبل اعتماده جدولة دائمة.',
];
async function backupExternalStatus(db, user, env = process.env) {
  assertOwner(user);
  const settings = await ops.getSettings(db, user.org_id);
  const lastBackup = await db.prepare(`SELECT id,kind,status,details_json,created_at FROM platform_jobs
    WHERE org_id=? AND kind='backup' ORDER BY id DESC LIMIT 1`).get(user.org_id);
  const lastExternal = await db.prepare(`SELECT id,kind,status,details_json,created_at FROM platform_jobs
    WHERE org_id=? AND kind='external_backup' ORDER BY id DESC LIMIT 1`).get(user.org_id);
  const view = j => j ? { id: j.id, kind: j.kind, status: j.status, created_at: j.created_at,
    details: parseJson(j.details_json, {}) } : null;
  return { provider: 'google_drive',
    configured: Boolean(env.ADRA_DRIVE_ACCESS_TOKEN && env.ADRA_DRIVE_FOLDER_ID),
    has_access_token: Boolean(env.ADRA_DRIVE_ACCESS_TOKEN), has_folder_id: Boolean(env.ADRA_DRIVE_FOLDER_ID),
    env_names: ['ADRA_DRIVE_ACCESS_TOKEN', 'ADRA_DRIVE_FOLDER_ID'],
    enabled_setting: settings.backup_external_enabled === '1',
    schedule: { enabled: settings.backup_schedule_enabled === '1', day: settings.backup_schedule_day,
      time: settings.backup_schedule_time },
    last_backup_job: view(lastBackup), last_external_run: view(lastExternal),
    steps: DRIVE_STEPS,
    note: 'اللقطة الداخلية تُنشأ دائماً عند التشغيل؛ الرفع إلى Drive لا يحدث ولا يُدّعى إلا برمز ومجلد فعليين في الخادم.' };
}
async function backupExternalRun(db, user, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  assertOwner(user);
  const org = await orgRow(db, user);
  const backup = await platform.backupRun(db, user);
  const download = await platform.jobDownload(db, user, backup.job.id);
  const filename = `adra-backup-${org.slug}-${mv.today()}-job${backup.job.id}.json`;
  const base = { backup_job_id: backup.job.id, checksum: backup.checksum,
    download_path: backup.download_path, filename, bytes: Buffer.byteLength(String(download.body)) };
  let result;
  if (!env.ADRA_DRIVE_ACCESS_TOKEN || !env.ADRA_DRIVE_FOLDER_ID) {
    result = { ...base, uploaded: false, reason: 'drive_not_configured', steps: DRIVE_STEPS,
      note: 'أُنشئت لقطة/ملف تصدير داخلي قابل للتنزيل؛ لم يُرفع شيء إلى Drive لغياب الرمز أو المجلد.' };
  } else {
    try {
      const boundary = '----adra' + crypto.randomBytes(12).toString('hex');
      const metadata = JSON.stringify({ name: filename, parents: [String(env.ADRA_DRIVE_FOLDER_ID)],
        mimeType: 'application/json' });
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n`),
        Buffer.from(String(download.body)),
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const res = await fetchImpl('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.ADRA_DRIVE_ACCESS_TOKEN}`,
          'Content-Type': `multipart/related; boundary=${boundary}` },
        body });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.id) {
        result = { ...base, uploaded: false, reason: 'drive_upload_failed',
          error: `Drive رد ${res.status}${data.error?.message ? ': ' + clean(data.error.message, 200) : ''}`,
          steps: DRIVE_STEPS,
          note: 'اللقطة الداخلية موجودة وقابلة للتنزيل؛ رفع Drive فشل ولم يُدّعَ نجاحه.' };
      } else {
        result = { ...base, uploaded: true, drive_file_id: data.id, drive_file_name: data.name || filename,
          drive_web_view_link: data.webViewLink || null,
          note: 'رُفعت اللقطة إلى مجلد Drive المضبوط في الخادم.' };
      }
    } catch (e) {
      result = { ...base, uploaded: false, reason: 'drive_upload_failed', error: clean(e.message, 200),
        steps: DRIVE_STEPS, note: 'اللقطة الداخلية موجودة؛ رفع Drive فشل ولم يُدّعَ نجاحه.' };
    }
  }
  const jobId = Number((await db.prepare(`INSERT INTO platform_jobs(org_id,kind,status,details_json,created_by,created_at,finished_at)
      VALUES(?,?,?,?,?,?,?)`)
    .run(user.org_id, 'external_backup', result.uploaded ? 'completed' : 'not_uploaded',
      JSON.stringify({ uploaded: result.uploaded, backup_job_id: backup.job.id, filename,
        drive_file_id: result.drive_file_id || null, reason: result.reason || null }),
      user.id, now(), now())).lastInsertRowid);
  await audit(db, { orgId: user.org_id, userId: user.id, action: 'launch.backup.external_run',
    entity: `platform_job:${jobId}`, details: { uploaded: result.uploaded, backup_job_id: backup.job.id } });
  return { ...result, external_job_id: jobId };
}

/* ---------------- 9) morning report ---------------- */
async function morningLaunch(db, user, { date = null } = {}) {
  assertOwner(user);
  const report = await platform.morningReport(db, user, { date: date && validDate(date) ? date : mv.today() });
  return { ...report, voice_text: report.body,
    links: { owner_report: '/api/platform/owner-report', owner_reports: '/api/platform/owner-reports',
      morning: '/api/launch/morning', weekly: '/api/launch/weekly', section: 'reports' },
    note: 'تقرير صباحي فعلي من platform.morningReport؛ voice_text لقراءة صوت المتصفح، والجدولة من إعدادات التقرير الصباحي دون إرسال تلقائي مُدّعى.' };
}

module.exports = { firstDay, confirmFirstDayStore, whatsappLaunch, haseemDraft,
  TRIAL_STAGES, PAYMENT_BLOCKERS, listTrialClients, createTrialClient, followupTrialClient,
  saveProductImage, deleteProductImage, publicProductImage, IMAGE_MAX_BYTES,
  saveProductVideo, deleteProductVideo, publicProductVideo, VIDEO_MAX_BYTES,
  paymentReadiness, paymentTest, weeklyReport, backupExternalStatus, backupExternalRun, morningLaunch };
