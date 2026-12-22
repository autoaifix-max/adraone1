'use strict';
/** ADRA ops expansion: alerts, forecast decisions, weekly comparison,
 * orders + couriers + customer store + WhatsApp layer.
 * Independent of Sahl/POS by owner decision. Store prices come only from
 * products.reference_price (owner-approved list); unknown price = null and
 * is shown as "يُؤكد عند الطلب", never invented. No payment gateway. */
const crypto = require('node:crypto');
const { now } = require('./db');
const { hashPassword, allowedBranchIds, assertBranchAccess, assertCan, can } = require('./auth');
const growth = require('./growth');
const { audit } = require('./audit');
const mv = require('./movement');
const delivery = require('./delivery');
const push = require('./push');
const marketing = require('./marketing');
const storePlus = require('./store-plus');
const fieldBest = require('./field-best');

const err = (m, code='VALIDATION') => { const e=new Error(m); e.code=code; return e; };
const num = (v,name) => { const n=Number(v??0); if(!Number.isFinite(n)||n<0) throw err(`قيمة غير صالحة: ${name}`); return n; };
const ORDER_STATUS_AR = { new:'جديد', confirmed:'مؤكد', preparing:'قيد التجهيز', ready:'جاهز', out_for_delivery:'مع المندوب', delivered:'تم التسليم', cancelled:'ملغي' };
const ORDER_FLOW = { new:['confirmed','cancelled'], confirmed:['preparing','cancelled'], preparing:['ready','cancelled'],
  ready:['out_for_delivery','delivered','cancelled'], out_for_delivery:['delivered'], delivered:[], cancelled:[] };

/* ---------- settings ---------- */
const DEFAULT_SETTINGS = { close_time:'23:00', escalation_minutes:'60', waste_limit_pct:'5', whatsapp_number:'',
  // Delivery: generic defaults labelled unapproved for new restaurants.
  // Durat Alenab's owner-approved policy is seeded once in seed.js
  // (near <=5min free, >=50 SAR free in Unaizah, otherwise 10 SAR, no min).
  delivery_fee_default:'10', delivery_min_order:'20', delivery_free_over:'80', delivery_zones_json:'',
  delivery_near_free:'0', delivery_near_minutes:'5', delivery_policy_applied:'0',
  open_time:'12:00', close_time_slots:'23:00', slot_minutes:'60', slot_capacity_per_branch:'10',
  stockout_threshold_hours:'3', loyalty_points_per_10sar:'1', loyalty_max_discount_pct:'20',
  export_schedule_enabled:'0', export_schedule_day:'saturday', export_schedule_time:'09:00',
  courier_cost_per_order:'', branch_daily_fixed_cost:'', churn_days:'30', anomaly_threshold_pct:'50',
  // App-sections settings (2026-12-20). Defaults labelled unapproved in UI;
  // empty = not entered by owner, never invented.
  business_name:'درة العنب', business_phone:'', business_city:'عنيزة',
  branch_settings_json:'', alerts_enabled:'1', receipt_footer:'', receipt_paper_size:'80mm',
  theme_default:'dark', factory_name:'معمل درة العنب',
  // AI layer (2026-12-20): key NEVER here — server env ADRA_AI_API_KEY only.
  ai_enabled:'1', ai_provider:'openai-compatible', ai_model:'', ai_base_url:'',
  ai_monthly_budget_sar:'20', ai_price_in_per_1m_sar:'', ai_price_out_per_1m_sar:'',
  ai_daily_request_limit:'0', ai_share_customer_data:'0',
  work_hours_enforced:'0', order_late_minutes:'60',
  customer_location_tracking_enabled:'0', courier_location_stale_minutes:'5',expose_courier_whatsapp_to_customer:'0',
  ai_authority_level:'proposals', ai_emergency_stop:'0',
  ai_max_discount_percent:'10', ai_max_coupon_uses:'20',
  ai_max_transfer_qty:'50', ai_max_prep_qty:'500',
  // Platform batch (2026-12-20): explicit owner approvals, never inferred
  // from defaults. Empty/0 = not approved/not entered.
  delivery_approved:'0', work_hours_approved:'0', work_hours_policy_applied:'0', trial_day_completed_at:'',
  store_public_enabled:'0', payment_enabled:'0', payment_provider:'',
  whatsapp_monthly_limit:'100', whatsapp_cost_per_message_sar:'',
  owner_report_enabled:'0', owner_report_time:'07:00', owner_branch_stop_json:'[]',
  backup_schedule_enabled:'0', backup_schedule_day:'saturday', backup_schedule_time:'03:00',
  export_schedule_format:'csv', health_slow_catalog_ms:'1500',
  ai_vision_enabled:'0',
  // Modern-domain batch (2026-12-20): inactive/proposed until owner setup.
  whatsapp_order_enabled:'0', phone_agent_enabled:'0', phone_agent_provider:'',
  kds_enabled:'1', kds_station_map_json:'', kds_target_minutes:'20',
  inventory_deduct_enabled:'1', labor_target_pct:'', labor_orders_per_staff_hour:'6',
  labor_default_hourly_cost:'', agent_api_enabled:'0',
  dynamic_pricing_enabled:'0', dynamic_max_discount_pct:'20', dynamic_min_margin_pct:'15',
  customer_marketing_enabled:'0', abandoned_cart_reminder_enabled:'0',
  realtime_sales_deviation_pct:'20', realtime_waste_deviation_pct:'50',
  integrations_enabled:'0',
  // Launch batch (2026-12-21): owner confirmations/schedules, empty/0 = not done.
  first_day_store_confirmed_at:'', weekly_report_enabled:'0',
  weekly_report_day:'saturday', weekly_report_time:'09:00',
  haseem_enabled:'0', backup_external_enabled:'0',
  // Marketing batch (2026-12-21): discount cap + optional entered cost.
  marketing_max_discount_pct:'20', marketing_cost_per_message_sar:'', marketing_store_url:'',
  // Store incentives (2026-12-21): each toggle owner-controlled; first-order
  // coupon is OFF until the owner approves a real coupon and enables it.
  store_incentives_enabled:'1', incentive_free_delivery:'1', incentive_quick_reorder:'1',
  incentive_boxes:'1', incentive_loyalty:'1', incentive_tracking_push:'1',
  incentive_card_enabled:'1', incentive_card_cooldown_days:'7',
  incentive_first_order_enabled:'0', incentive_first_order_coupon_code:'',
  incentive_first_order_kind:'percent', incentive_first_order_value:'',
  incentive_first_order_days:'', incentive_first_order_max_uses:'',
  incentive_first_order_min_subtotal:'',
  // Owner/store/courier/open-close batch (2026-12-22): loyalty + courier
  // incentives are OFF until owner approves entered values; thresholds are
  // labelled temporary defaults changeable in settings.
  loyalty_owner_approved:'0', loyalty_point_value_sar:'',
  courier_incentives_enabled:'0', courier_incentive_per_delivery_sar:'',
  courier_incentive_ontime_bonus_sar:'', courier_incentive_daily_target:'',
  courier_incentive_target_bonus_sar:'', courier_stuck_minutes:'45',
  cash_variance_alert_sar:'20', opening_alert_minutes_before:'30',
  closing_reminder_minutes_before:'30', cart_recovery_enabled:'0',
  cart_recovery_coupon_code:'', cart_recovery_max_discount_sar:'' };
async function getSettings(db, orgId) {
  const rows = await db.prepare('SELECT key,value FROM settings WHERE org_id=?').all(orgId);
  const settings = { ...DEFAULT_SETTINGS, ...Object.fromEntries(rows.map(r=>[r.key,r.value])) };
  // Owner-confirmed store number may be provisioned via env (wa.me links only);
  // a value saved from the settings tab always wins.
  if (!settings.whatsapp_number && process.env.ADRA_WHATSAPP_NUMBER)
    settings.whatsapp_number = String(process.env.ADRA_WHATSAPP_NUMBER).replace(/\D/g,'');
  return settings;
}
async function setSettings(db, user, patch={}) {
  if (user.role!=='owner') throw err('الإعدادات للإدارة العليا فقط','FORBIDDEN');
  for (const k of Object.keys(DEFAULT_SETTINGS)) if (patch[k]!==undefined) {
    const v = String(patch[k]).trim();
    if (k==='close_time' && !/^\d{2}:\d{2}$/.test(v)) throw err('وقت الإغلاق بصيغة HH:MM');
    if (k==='whatsapp_number' && v && !/^\d{9,15}$/.test(v.replace(/[+\s-]/g,''))) throw err('رقم واتساب غير صالح');
    if (['open_time','close_time_slots','export_schedule_time','owner_report_time','backup_schedule_time','weekly_report_time'].includes(k) && v && !/^\d{2}:\d{2}$/.test(v)) throw err('الوقت بصيغة HH:MM');
    if (['delivery_fee_default','delivery_min_order','delivery_free_over','delivery_near_minutes','slot_minutes','slot_capacity_per_branch',
      'stockout_threshold_hours','loyalty_points_per_10sar','loyalty_max_discount_pct','churn_days','anomaly_threshold_pct','loyalty_point_value_sar','courier_incentive_per_delivery_sar','courier_incentive_ontime_bonus_sar','courier_incentive_daily_target','courier_incentive_target_bonus_sar','cash_variance_alert_sar','cart_recovery_max_discount_sar'].includes(k)
      && (!Number.isFinite(Number(v))||Number(v)<0)) throw err(`قيمة رقمية غير صالحة: ${k}`);
    if (k==='delivery_zones_json' && v) { try { const z=JSON.parse(v);
      if(!Array.isArray(z)||z.some(x=>!x.name||!(Number(x.fee)>=0))) throw 0; }
      catch(e){ throw err('مناطق التوصيل JSON غير صالح: [{name,fee,min_order,free_over}]'); } }
    if (['courier_cost_per_order','branch_daily_fixed_cost'].includes(k) && v!=='' && (!Number.isFinite(Number(v))||Number(v)<0))
      throw err(`قيمة رقمية غير صالحة: ${k}`);
    if (k==='branch_settings_json' && v) { try { const z=JSON.parse(v);
      if(typeof z!=='object'||Array.isArray(z)) throw 0; }
      catch(e){ throw err('إعدادات الفروع JSON غير صالح: {"branch_id":{"open":"12:00","close":"23:00","phone":""}}'); } }
    if (k==='receipt_paper_size' && v && !['80mm','a4'].includes(v)) throw err('حجم ورق الإيصال: 80mm أو a4');
    if (k==='theme_default' && v && !['dark','light'].includes(v)) throw err('المظهر الافتراضي: dark أو light');
    if (k==='alerts_enabled' && v && !['0','1'].includes(v)) throw err('تفعيل التنبيهات: 0 أو 1');
    if (['ai_enabled','ai_share_customer_data','work_hours_enforced','customer_location_tracking_enabled','delivery_approved','delivery_near_free','work_hours_approved','store_public_enabled','payment_enabled','owner_report_enabled','backup_schedule_enabled','ai_vision_enabled','export_schedule_enabled','whatsapp_order_enabled','phone_agent_enabled','kds_enabled','inventory_deduct_enabled','agent_api_enabled','dynamic_pricing_enabled','customer_marketing_enabled','abandoned_cart_reminder_enabled','integrations_enabled','weekly_report_enabled','haseem_enabled','backup_external_enabled'].includes(k) && v && !['0','1'].includes(v)) throw err('قيمة تفعيل الذكاء: 0 أو 1');
    if (k==='ai_authority_level' && v==='max_auto') throw err('أقصى تنفيذ يُفعّل من قسم صلاحيات الذكاء بتأكيد صريح فقط');
    if (k==='ai_authority_level' && v && !['read_only','proposals','limited_auto'].includes(v)) throw err('مستوى صلاحية ذكاء غير صالح');
    if (['ai_max_discount_percent','ai_max_coupon_uses','ai_max_transfer_qty','ai_max_prep_qty'].includes(k) && (!Number.isFinite(Number(v))||Number(v)<0)) throw err('حد صلاحية ذكاء غير صالح');
    if (k==='courier_location_stale_minutes' && (!Number.isInteger(Number(v))||Number(v)<1)) throw err('حد قدم موقع المندوب دقائق صحيحة موجبة');
    if (['courier_stuck_minutes','opening_alert_minutes_before','closing_reminder_minutes_before'].includes(k) && (!Number.isInteger(Number(v))||Number(v)<0||Number(v)>1440)) throw err('حد دقائق صحيح 0-1440: '+k);
    if (k==='cart_recovery_coupon_code' && v && !/^[A-Z0-9_-]{3,24}$/i.test(v)) throw err('رمز كوبون استرجاع السلة غير صالح');
    if (k==='order_late_minutes' && (!Number.isInteger(Number(v))||Number(v)<1)) throw err('حد تأخر الطلب دقائق صحيحة موجبة');
    if (['store_incentives_enabled','incentive_free_delivery','incentive_quick_reorder','incentive_boxes','incentive_loyalty','incentive_tracking_push','incentive_card_enabled','incentive_first_order_enabled','loyalty_owner_approved','courier_incentives_enabled','cart_recovery_enabled'].includes(k) && v && !['0','1'].includes(v)) throw err('قيمة تفعيل الحافز: 0 أو 1');
    if (k==='incentive_card_cooldown_days' && (!Number.isInteger(Number(v))||Number(v)<0||Number(v)>90)) throw err('تهدئة بطاقة التشجيع أيام 0-90');
    if (k==='incentive_first_order_coupon_code' && v && !/^[A-Z0-9_-]{3,24}$/i.test(v)) throw err('رمز كوبون أول طلب غير صالح');
    if (['marketing_max_discount_pct'].includes(k) && (!Number.isFinite(Number(v))||Number(v)<0||Number(v)>100)) throw err('حد خصم التسويق نسبة 0-100');
    if (k==='marketing_cost_per_message_sar' && v!=='' && (!Number.isFinite(Number(v))||Number(v)<0)) throw err('تكلفة رسالة التسويق رقم غير سالب أو فارغ');
    if (k==='marketing_store_url' && v && !/^https:\/\//.test(v)) throw err('رابط متجر التسويق يجب أن يكون https');
    if (['whatsapp_monthly_limit','health_slow_catalog_ms'].includes(k) && (!Number.isInteger(Number(v))||Number(v)<0)) throw err('قيمة عددية غير صالحة: '+k);
    if (k==='whatsapp_cost_per_message_sar' && v!=='' && (!Number.isFinite(Number(v))||Number(v)<0)) throw err('تكلفة رسالة واتساب رقم غير سالب أو فارغ');
    if (k==='payment_provider' && v && !/^[a-z0-9-]{2,40}$/i.test(v)) throw err('اسم مزود الدفع غير صالح');
    if (['export_schedule_day','backup_schedule_day','weekly_report_day'].includes(k) && v && !['saturday','sunday','monday','tuesday','wednesday','thursday','friday'].includes(v)) throw err('يوم الجدولة غير صالح');
    if (k==='export_schedule_format' && v && !['csv','xlsx'].includes(v)) throw err('صيغة التصدير csv أو xlsx');
    if (['kds_target_minutes','labor_orders_per_staff_hour'].includes(k) && (!Number.isFinite(Number(v))||Number(v)<=0)) throw err('قيمة تشغيل موجبة مطلوبة: '+k);
    if (['labor_target_pct','labor_default_hourly_cost','dynamic_max_discount_pct','dynamic_min_margin_pct','realtime_sales_deviation_pct','realtime_waste_deviation_pct'].includes(k) && v!=='' && (!Number.isFinite(Number(v))||Number(v)<0)) throw err('قيمة رقمية غير صالحة: '+k);
    if (k==='phone_agent_provider' && v && !/^[a-z0-9-]{2,40}$/i.test(v)) throw err('اسم مزود الهاتف غير صالح');
    if (k==='kds_station_map_json' && v) { try { const z=JSON.parse(v); if(typeof z!=='object'||Array.isArray(z)) throw 0; } catch(e){ throw err('خريطة محطات KDS JSON غير صالحة'); } }
    if (k==='ai_daily_request_limit' && (!Number.isInteger(Number(v))||Number(v)<0)) throw err('حد طلبات الذكاء اليومي عدد صحيح غير سالب (0 = بلا حد داخلي)');
    if (k==='ai_monthly_budget_sar' && (!Number.isFinite(Number(v))||Number(v)<0)) throw err('حد إنفاق الذكاء رقم غير سالب');
    if (['ai_price_in_per_1m_sar','ai_price_out_per_1m_sar'].includes(k) && v!=='' && (!Number.isFinite(Number(v))||Number(v)<0)) throw err('سعر التوكن رقم غير سالب أو فارغ');
    if (k==='ai_base_url' && v && !/^https:\/\//.test(v) && !/^http:\/\/(localhost|127\.0\.0\.1)/.test(v)) throw err('رابط مزود الذكاء يجب أن يكون https (أو localhost للنموذج المحلي)');
    if (k==='ai_provider' && v && !/^[a-z0-9-]{2,40}$/i.test(v)) throw err('اسم مزود الذكاء غير صالح');
    await db.prepare('INSERT INTO settings(org_id,key,value) VALUES(?,?,?) ON CONFLICT(org_id,key) DO UPDATE SET value=excluded.value')
      .run(user.org_id,k,k==='whatsapp_number'?v.replace(/[+\s-]/g,''):v);
  }
  await audit(db,{orgId:user.org_id,userId:user.id,action:'settings.update',details:patch});
  return getSettings(db,user.org_id);
}

/* ---------- alerts ---------- */
async function raiseAlert(db,{orgId,branchId=null,kind,level=1,title,details=null,dedupe}) {
  const r = await db.prepare(`INSERT INTO alerts(org_id,branch_id,kind,level,title,details,dedupe_key,created_at)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(dedupe_key) DO NOTHING`)
    .run(orgId,branchId,kind,level,title,details?JSON.stringify(details):null,dedupe,now());
  return Number(r.changes)>0;
}
/** Late-closing + escalation + waste-limit alerts. Idempotent (dedupe keys),
 * safe to call on every dashboard/alerts load. External sending only via a
 * configured channel (WhatsApp layer below); alerts always land in-system. */
async function checkAlerts(db, user, at=new Date()) {
  if (!can(user,'alerts')&&!can(user,'alerts.read')) return [];
  const settings = await getSettings(db,user.org_id);
  const today = mv.today();
  const riyadh = new Date(at.toLocaleString('en-US',{timeZone:'Asia/Riyadh'}));
  const minutesNow = riyadh.getHours()*60+riyadh.getMinutes();
  const [ch,cm] = settings.close_time.split(':').map(Number);
  const closeMinutes = ch*60+cm, esc = Number(settings.escalation_minutes||60);
  const [oh,om] = String(settings.open_time||'12:00').split(':').map(Number);
  const openMinutes = oh*60+(om||0);
  // Overnight hours (e.g. 09:00-01:00): late-close applies to YESTERDAY's
  // business day only between close and next opening; still-open after
  // midnight and daytime before close must not alert.
  const overnight = closeMinutes<=openMinutes;
  const lateDate = overnight
    ? (minutesNow>=closeMinutes ? addDays(today,-1) : null)
    : (minutesNow>=closeMinutes ? today : null);
  const afterOpen = overnight && minutesNow>=openMinutes;
  const minutesLate = lateDate===null ? 0
    : (overnight ? minutesNow-closeMinutes : minutesNow-closeMinutes);
  // Guided-close reminder 30 min before close (00:30 for 01:00 close):
  // business date is yesterday when still before opening (overnight).
  const minsToClose=(closeMinutes-minutesNow+1440)%1440;
  const reminderDate=(minsToClose>0&&minsToClose<=30)
    ?(overnight&&minutesNow<openMinutes?addDays(today,-1):today):null;
  const created=[];
  for (const branchId of await allowedBranchIds(db,user)) {
    if (branchHours(settings,branchId).coming_soon) continue;
    const branch = await db.prepare('SELECT * FROM branches WHERE id=?').get(branchId);
    for (const date of [today]) {
      const day = await db.prepare('SELECT * FROM branch_days WHERE branch_id=? AND date=?').get(branchId,date);
      const closed = day && day.status==='closed';
      if (lateDate===date && !closed) {
        const level = minutesLate>=esc ? 2 : 1;
        if (await raiseAlert(db,{orgId:user.org_id,branchId,kind:'late_close',level,
          title:`${level===2?'تصعيد: ':''}إغلاق متأخر — ${branch.name_ar} ${date}`,
          details:{date,status:day?day.status:'not_started',close_time:settings.close_time},
          dedupe:`late_close:${branchId}:${date}:L${level}`})) { created.push('late_close');
          await delivery.notifyBranchStaff(db,{orgId:user.org_id,branchId,kind:'late_close',
            title:`${level===2?'تصعيد للمالك: ':''}إغلاق متأخر — ${branch.name_ar} ${date}`,
            body:'لم يُعتمد الإغلاق بعد وقت الإغلاق؛ أدخل المتبقي والهدر واعتمد — لا إغلاق تلقائي بأرقام مخترعة',
            dedupeBase:`late_close:${branchId}:${date}:L${level}`}).catch(()=>0); }
      }
      if (lateDate && lateDate!==today) {
        const yday = await db.prepare('SELECT * FROM branch_days WHERE branch_id=? AND date=?').get(branchId,lateDate);
        if ((!afterOpen && !(yday && yday.status==='closed'))
            || (afterOpen && yday && yday.status!=='closed')) {
          const level = (afterOpen||minutesLate>=esc) ? 2 : 1;
          if (await raiseAlert(db,{orgId:user.org_id,branchId,kind:'late_close',level,
            title:`${level===2?'تصعيد: ':''}إغلاق متأخر — ${branch.name_ar} ${lateDate}`,
            details:{date:lateDate,status:yday?yday.status:'not_started',close_time:settings.close_time},
            dedupe:`late_close:${branchId}:${lateDate}:L${level}`})) { created.push('late_close');
            await delivery.notifyBranchStaff(db,{orgId:user.org_id,branchId,kind:'late_close',
              title:`${level===2?'تصعيد للمالك: ':''}إغلاق متأخر — ${branch.name_ar} ${lateDate}`,
              body:'لم يُعتمد إغلاق أمس بعد 1 فجراً؛ أدخل المتبقي والهدر واعتمد — لا إغلاق تلقائي بأرقام مخترعة',
              dedupeBase:`late_close:${branchId}:${lateDate}:L${level}`}).catch(()=>0); }
        }
      }
      if (reminderDate) {
        const rday=await db.prepare('SELECT * FROM branch_days WHERE branch_id=? AND date=?').get(branchId,reminderDate);
        if (!(rday&&rday.status==='closed')) {
          const title=`تذكير إغلاق ${settings.close_time} — ${branch.name_ar} ${reminderDate}: أدخل المتبقي الفعلي والهدر ثم اعتمد`;
          if (await raiseAlert(db,{orgId:user.org_id,branchId,kind:'close_reminder',level:1,title,
            details:{date:reminderDate,status:rday?rday.status:'not_started',close_time:settings.close_time,
              guided:'متبقي فعلي + هدر بأنواعه، والمباع يحسب تلقائياً، ثم مراجعة واعتماد؛ لا إغلاق تلقائي'},
            dedupe:`close_reminder:${branchId}:${reminderDate}`})) {
            created.push('close_reminder');
            await delivery.notifyBranchStaff(db,{orgId:user.org_id,branchId,kind:'close_reminder',title,
              body:'إغلاق موجه من تبويب اليوم: متبقي فعلي وهدر ثم اعتماد',
              dedupeBase:`close_reminder:${branchId}:${reminderDate}`}).catch(()=>0);
          }
        }
      }
      if (day) { // waste limits from the day's current lines
        const view = await mv.dayView(db,user,branchId,date);
        for (const l of view.lines) {
          const limit = l.waste_limit_pct ?? Number(settings.waste_limit_pct||5);
          const pct = l.available>0 ? (l.waste_total/l.available)*100 : 0;
          if (l.waste_total>0 && pct>limit) {
            if (await raiseAlert(db,{orgId:user.org_id,branchId,kind:'waste_limit',level:1,
              title:`هدر فوق الحد — ${branch.name_ar}: ${l.product_name} ${pct.toFixed(1)}% (الحد ${limit}%)`,
              details:{date,product:l.product_name,waste:l.waste_total,available:l.available,pct:+pct.toFixed(1),limit,
                reason:l.adjustment_reason||null,has_photo:view.attachments.length>0},
              dedupe:`waste:${branchId}:${date}:${l.product_id}`})) created.push('waste_limit');
          }
        }
      }
    }
  }
  return created;
}
async function listAlerts(db,user,{status=null}={}) {
  if (!can(user,'alerts')&&!can(user,'alerts.read')) throw err('التنبيهات للإدارة ومشرفي الفروع ومستلمي الطلبات','FORBIDDEN');
  await checkAlerts(db,user);
  const ids = await allowedBranchIds(db,user);
  return db.prepare(`SELECT a.*,b.name_ar branch FROM alerts a LEFT JOIN branches b ON b.id=a.branch_id
    WHERE a.org_id=? AND (a.branch_id IS NULL OR a.branch_id IN (${ids.map(()=>'?').join(',')}))
    ${status?'AND a.status=?':''} ORDER BY a.id DESC LIMIT 100`).all(user.org_id,...ids,...(status?[status]:[]));
}
async function ackAlert(db,user,id) {
  assertCan(user,'alerts');
  const r = await db.prepare("UPDATE alerts SET status='acked',acked_by=?,acked_at=? WHERE id=? AND org_id=? AND status='open'")
    .run(user.id,now(),id,user.org_id);
  if (!Number(r.changes)) throw err('تنبيه غير موجود أو مؤكد سابقاً','NOT_FOUND');
  return { ok:true };
}

/* ---------- forecast v2 + weekly comparison + today-now ---------- */
function addDays(dateStr,n){ const d=new Date(dateStr+'T12:00:00Z'); d.setUTCDate(d.getUTCDate()+n); return d.toISOString().slice(0,10); }
/** Tomorrow forecast: same-weekday average over last 14 days, blended with
 * 7-day average; explicit kind label, owner decision saved separately. */
async function forecastV2(db,user,branchId) {
  await assertBranchAccess(db,user,branchId);
  const target = addDays(mv.today(),1);
  const targetDow = new Date(target+'T12:00:00Z').getUTCDay();
  const closed = await db.prepare(`SELECT date FROM branch_days WHERE branch_id=? AND status='closed' AND date>=? ORDER BY date DESC`)
    .all(branchId, addDays(mv.today(),-14));
  const views = {}; for (const d of closed) views[d.date]=await mv.dayView(db,user,branchId,d.date);
  const rows=[];
  for (const p of await mv.listProducts(db,user)) {
    const sameDow=[], last7=[]; let remaining=0;
    for (const d of closed) { const l=views[d.date].lines.find(x=>x.product_id===p.id); if(!l) continue;
      if (new Date(d.date+'T12:00:00Z').getUTCDay()===targetDow) sameDow.push(l.sold??0);
      if (d.date>=addDays(mv.today(),-7)) last7.push(l.sold??0);
      if (d.date===closed[0]?.date) remaining=l.closing_remaining??0; }
    const avg=a=>a.length?a.reduce((x,y)=>x+y,0)/a.length:null;
    const aSame=avg(sameDow), a7=avg(last7);
    const forecast = aSame!==null&&a7!==null ? aSame*0.6+a7*0.4 : (aSame??a7);
    const decision = await db.prepare('SELECT * FROM forecast_decisions WHERE branch_id=? AND product_id=? AND target_date=?')
      .get(branchId,p.id,target);
    rows.push({ product_id:p.id,product:p.name,unit:p.unit,category:p.category,source_type:require('./product-source').productSource(p).source_type,lab_allowed:require('./product-source').isLabProduct(p),target_date:target,
      same_weekday_avg:aSame===null?null:+aSame.toFixed(1),same_weekday_days:sameDow.length,
      avg_7d:a7===null?null:+a7.toFixed(1),days_7:last7.length,actual_remaining:remaining,
      forecast_sold:forecast===null?null:+forecast.toFixed(1),
      suggested_received:forecast===null?null:Math.max(0,Math.ceil(forecast-remaining)),
      approved_qty:decision?decision.approved_qty:null,
      kind:'توقع من متوسط مباع فعلي (نفس يوم الأسبوع 14 يوماً + متوسط 7 أيام)، ليس رقماً فعلياً' });
  }
  const branch = await db.prepare('SELECT name_ar FROM branches WHERE id=?').get(branchId);
  return { branch:branch.name_ar,branch_id:Number(branchId),target_date:target,based_on_closed_days:closed.map(d=>d.date),rows,
    source:'سجل إغلاقات أدرى الفعلي' };
}
async function saveForecastDecision(db,user,{branch_id,product_id,target_date,suggested_qty,approved_qty}={}) {
  if (user.role!=='owner') throw err('اعتماد كمية الغد للإدارة العليا فقط','FORBIDDEN');
  await assertBranchAccess(db,user,branch_id);
  const q=num(approved_qty,'الكمية المعتمدة');
  await db.prepare(`INSERT INTO forecast_decisions(org_id,branch_id,product_id,target_date,suggested_qty,approved_qty,decided_by,created_at)
    VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(branch_id,product_id,target_date) DO UPDATE SET approved_qty=excluded.approved_qty,decided_by=excluded.decided_by`)
    .run(user.org_id,branch_id,product_id,target_date||addDays(mv.today(),1),suggested_qty??null,q,user.id,now());
  await audit(db,{orgId:user.org_id,userId:user.id,action:'forecast.decide',details:{branch_id,product_id,approved_qty:q}});
  return { ok:true,approved_qty:q };
}
async function weeklyComparison(db,user) {
  const to=mv.today(), from=addDays(to,-6);
  const dash = await mv.dashboard(db,user,{from,to});
  const rows = await mv.historyRows(db,user,{from,to});
  const byProductBranch={};
  for (const r of rows) { const k=r.product; byProductBranch[k]??={product:k,unit:r.unit,branches:{}};
    const b=byProductBranch[k].branches[r.branch]??={sold:0,waste:0,remaining:0,received:0};
    b.sold+=r.sold??0;b.waste+=r.waste_total;b.remaining+=r.remaining??0;b.received+=r.received; }
  const branchNames=dash.branches.map(b=>b.branch);
  const diffs=Object.values(byProductBranch).map(p=>{
    const vals=branchNames.map(n=>p.branches[n]?.sold??0);
    return {...p,sold_diff:branchNames.length>1?Math.abs(vals[0]-vals[1]):0};})
    .sort((a,b)=>b.sold_diff-a.sold_diff);
  return { from,to,branches:dash.branches,products:diffs,biggest_differences:diffs.slice(0,3),
    unclosed:dash.unclosed,source:'حركة كميات أدرى الفعلية آخر 7 أيام' };
}
async function todayNow(db,user) {
  assertCan(user,'reports.read');
  await checkAlerts(db,user);
  const date=mv.today(), out=[];
  for (const branchId of await allowedBranchIds(db,user)) {
    const view=await mv.dayView(db,user,branchId,date);
    const orders=await db.prepare(`SELECT status,COUNT(*) c FROM orders WHERE branch_id=? AND substr(created_at,1,10)=? GROUP BY status`).all(branchId,date);
    out.push({ branch_id:branchId,branch:view.day.branch,date,status:view.day.status,status_ar:view.day.status_ar,
      totals:view.totals,orders:Object.fromEntries(orders.map(o=>[o.status,Number(o.c)])),
      lines:view.lines.map(l=>({product:l.product_name,unit:l.unit,available:l.available,sold:l.sold,
        waste:l.waste_total,remaining:l.closing_remaining,orders_qty:l.orders_qty||0})) });
  }
  const openAlerts=(await listAlerts(db,user,{status:'open'})).length;
  return { date,branches:out,open_alerts:openAlerts,source:'بيانات أدرى الحية' };
}

/* ---------- couriers ---------- */
async function createCourier(db,user,{name,email,password,phone=null,branch_ids=[],courier_zone=null,courier_max_active=3,courier_status='available'}={}) {
  if (user.role!=='owner') throw err('إنشاء حسابات المندوبين للإدارة العليا فقط','FORBIDDEN');
  if (!String(name||'').trim()||!/^[^@\s]+@[^@\s]+$/.test(String(email||''))) throw err('الاسم والبريد مطلوبان بصيغة صحيحة');
  if (String(password||'').length<12) throw err('كلمة مرور المندوب 12 حرفاً فأكثر');
  if (!delivery.COURIER_STATUS[courier_status]) throw err('حالة المندوب: متاح أو مشغول أو غير متاح');
  const maxActive=Number(courier_max_active);
  if (!Number.isInteger(maxActive)||maxActive<1||maxActive>50) throw err('حد الطلبات المتزامنة بين 1 و50');
  const branchIds=[...new Set((branch_ids||[]).map(Number).filter(Boolean))];
  if (!branchIds.length) throw err('اختر فرع المندوب قبل إنشاء حسابه حتى لا يظهر في فروع أخرى');
  for (const b of branchIds) await assertBranchAccess(db,user,b);
  const id=Number((await db.prepare(`INSERT INTO users(org_id,email,name,role,password_hash,created_at,phone,active,courier_status,courier_max_active,courier_zone)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
    .run(user.org_id,String(email).trim().toLowerCase(),String(name).trim(),'courier',hashPassword(password),now(),phone,1,courier_status,maxActive,courier_zone||null)).lastInsertRowid);
  for (const b of branchIds)
    await db.prepare('INSERT INTO user_branches(user_id,branch_id) VALUES(?,?) ON CONFLICT DO NOTHING').run(id,b);
  await audit(db,{orgId:user.org_id,userId:user.id,action:'courier.create',entity:`user:${id}`,details:{name,email}});
  return { id,name,email:String(email).trim().toLowerCase(),role:'courier',phone,active:true,courier_status,courier_max_active:maxActive,courier_zone:courier_zone||null };
}
async function listCouriers(db,user) {
  assertCan(user,'couriers.read');
  return delivery.courierRows(db,user);
}

/* ---------- orders + store ---------- */
async function orgId(db){ const r=await db.prepare("SELECT id FROM organizations WHERE slug='durat-alenab'").get(); return r?.id; }
/** Resolve a restaurant org by its store slug; empty slug = Durat Alenab. */
async function orgBySlug(db,slug){
  const clean=String(slug||'').trim().toLowerCase();
  if(!clean) { const id=await orgId(db); return id?await db.prepare('SELECT * FROM organizations WHERE id=?').get(id):null; }
  return db.prepare('SELECT * FROM organizations WHERE slug=?').get(clean);
}

/** Estimated sellable remainder today. known=false until the branch starts
 * its day (receiving/ready/closed); before that availability is honestly
 * unknown and orders are not blocked on invented stock. */
async function branchAvailability(db,oid,branchId,date=mv.today()) {
  const day=await db.prepare('SELECT * FROM branch_days WHERE branch_id=? AND date=?').get(branchId,date);
  if (!day || day.status==='not_started') return { known:false,status:day?.status||'not_started',by_product:{} };
  /* Grouped queries (5 total) instead of 4 per product: with 20 products
     and 3 branches the old loop meant ~240 DB round-trips per catalog
     load once the day had started — the catalog got slower exactly when
     real selling began. */
  const [lines,tinRows,toutRows,reservedRows,posRows]=await Promise.all([
    db.prepare(`SELECT l.*,p.name FROM day_lines l JOIN products p ON p.id=l.product_id
      WHERE l.day_id=?`).all(day.id),
    db.prepare(`SELECT product_id,COALESCE(SUM(qty_received),0) s FROM transfers
      WHERE to_branch_id=? AND received_date=? AND status='confirmed' GROUP BY product_id`).all(branchId,date),
    db.prepare(`SELECT product_id,COALESCE(SUM(qty_sent),0) s FROM transfers
      WHERE from_branch_id=? AND sent_date=? AND status IN ('pending','confirmed') GROUP BY product_id`).all(branchId,date),
    // Bounded to the target date (±1 day for Riyadh/UTC shift, exact
    // filtering in JS below): without this every catalog load fetched
    // the branch's entire order history once the day had started.
    db.prepare(`SELECT oi.product_id,oi.qty,o.scheduled_slot,o.created_at,o.status,o.delivered_at
      FROM order_items oi JOIN orders o ON o.id=oi.order_id
      WHERE o.branch_id=? AND o.status IN ('new','confirmed','preparing','ready','out_for_delivery','delivered')
        AND (o.scheduled_slot LIKE ? OR o.created_at>=? OR o.delivered_at>=?)`)
      .all(branchId, `${date}%`,
        new Date(Date.parse(`${date}T00:00:00Z`) - 864e5).toISOString().slice(0, 10),
        new Date(Date.parse(`${date}T00:00:00Z`) - 864e5).toISOString().slice(0, 10)),
    db.prepare(`SELECT pi.product_id,COALESCE(SUM(pi.qty),0) s FROM pos_sale_items pi
      JOIN pos_sales ps ON ps.id=pi.sale_id WHERE ps.branch_id=? AND ps.sale_date=? GROUP BY pi.product_id`)
      .all(branchId,date)]);
  const sumBy=rows=>Object.fromEntries(rows.map(r=>[r.product_id,Number(r.s)]));
  const tinBy=sumBy(tinRows),toutBy=sumBy(toutRows),posBy=sumBy(posRows);
  const reservedBy={};
  for (const r of reservedRows) {
    const counts=r.status==='delivered'
      ? mv.riyadhDate(r.delivered_at)===date
      : (r.scheduled_slot?r.scheduled_slot.slice(0,10)===date:mv.riyadhDate(r.created_at)===date);
    if (counts) reservedBy[r.product_id]=(reservedBy[r.product_id]||0)+r.qty;
  }
  const by={};
  for (const l of lines) {
    const tin=tinBy[l.product_id]||0, tout=toutBy[l.product_id]||0;
    const waste=['waste_damaged','waste_broken','waste_burnt','waste_unfit','waste_internal','waste_adjustment']
      .reduce((a,f)=>a+(l[f]||0),0);
    const reserved=reservedBy[l.product_id]||0, pos=posBy[l.product_id]||0;
    const available=(l.carryover||0)+(l.received||0)+tin;
    by[l.product_id]={ product_id:l.product_id,product:l.name,available,
      reserved_orders:reserved,pos_qty:pos,waste,transfer_out:tout,
      remaining_est:Math.max(0,available-waste-tout-reserved-pos) };
  }
  return { known:true,status:day.status,by_product:by };
}
function branchConfig(settings,branchId) {
  let cfg={}; try{cfg=JSON.parse(settings.branch_settings_json||'{}');}catch(e){}
  const b=cfg[branchId]||cfg[String(branchId)]||{};
  return (b&&typeof b==='object'&&!Array.isArray(b))?b:{};
}
function branchWhatsapp(settings,branchId) {
  const b=branchConfig(settings,branchId);
  return String(b.whatsapp_number||b.phone||settings.whatsapp_number||'').replace(/\D/g,'');
}
function branchHours(settings,branchId) {
  const b=branchConfig(settings,branchId);
  const configured=Boolean(b.open&&b.close);
  return { open:b.open||settings.open_time||'12:00',close:b.close||settings.close_time_slots||settings.close_time||'23:00',
    configured,lat:delivery.validLatLng(b.lat,b.lng)?Number(b.lat):null,
    lng:delivery.validLatLng(b.lat,b.lng)?Number(b.lng):null,
    maps_url:b.maps_url||null,phone:b.phone||null,
    whatsapp_number:branchWhatsapp(settings,branchId)||null,
    manager_name:b.manager_name||null,district:b.district||null,
    lab_key:b.lab_key||null,lab_name:b.lab_name||null,username:b.username||null,
    coming_soon:b.coming_soon===true };
}
function assertWorkHours(settings,branchId,scheduledSlot=null,at=new Date()) {
  const h=branchHours(settings,branchId);
  if (!h.configured && settings.work_hours_enforced!=='1') return h;
  const toMin=t=>{const [a,b]=String(t).split(':').map(Number);return a*60+(b||0);};
  let minutes;
  if (scheduledSlot) minutes=toMin(scheduledSlot.slice(11,16));
  else { const r=new Date(at.toLocaleString('en-US',{timeZone:'Asia/Riyadh'}));
    minutes=r.getHours()*60+r.getMinutes(); }
  const open=toMin(h.open),close=toMin(h.close);
  const inside=close>open?(minutes>=open&&minutes<close):(minutes>=open||minutes<close);
  if (!inside) throw err(`خارج أوقات عمل الفرع (${h.open}–${h.close})؛ اختر فتحة داخل أوقات العمل`);
  return h;
}
async function storeCatalog(db,slug=null) {
  const org=await orgBySlug(db,slug); const oid=org?.id; if(!oid) return {branches:[],products:[],whatsapp_number:'',restaurant:null};
  const [settings,branches,productRows,imageRows,videoRows,best]=await Promise.all([
    getSettings(db,oid),
    db.prepare('SELECT id,name_ar,city,slug FROM branches WHERE org_id=? ORDER BY id').all(oid),
    db.prepare('SELECT id,name,unit,category,reference_price,notes,min_qty FROM products WHERE org_id=? AND active=1 ORDER BY sort_order,id').all(oid),
    // Image metadata only (never bytes in the catalog): one indexed query.
    db.prepare('SELECT product_id,mime,size,updated_at FROM product_images WHERE org_id=?').all(oid).catch(()=>[]),
    db.prepare('SELECT product_id,mime,size,updated_at FROM product_videos WHERE org_id=?').all(oid).catch(()=>[]),
    storePlus.bestSellers(db,oid).catch(()=>({}))]);
  const imageByProduct=Object.fromEntries(imageRows.map(r=>[r.product_id,r]));
  const videoByProduct=Object.fromEntries((videoRows||[]).map(r=>[r.product_id,r]));
  const products=productRows
    .map(p=>({...p,price:p.reference_price,price_known:p.reference_price!==null,
      has_image:Boolean(imageByProduct[p.id]),
      image_url:imageByProduct[p.id]
        ?`/api/store/products/${p.id}/image?restaurant=${encodeURIComponent(org.slug)}&v=${encodeURIComponent(imageByProduct[p.id].updated_at)}`:null,
      image_updated_at:imageByProduct[p.id]?.updated_at||null,
      has_video:Boolean(videoByProduct[p.id]),
      video_url:videoByProduct[p.id]?`/api/store/products/${p.id}/video?restaurant=${encodeURIComponent(org.slug)}&v=${encodeURIComponent(videoByProduct[p.id].updated_at)}`:null,
      video_mime:videoByProduct[p.id]?.mime||null,
      // Featured = family/gathering boxes the owner already priced; the
      // store highlights them, it never invents an offer or a discount.
      featured:/بوكس/.test(p.category||'')&&p.reference_price!==null&&p.reference_price>=50,
      best_seller_rank:(best[p.id]?.orders_28d||0)>=(Number(settings.field_best_min_orders)||5)?best[p.id].rank:null,
      best_seller_min_orders:Number(settings.field_best_min_orders)||5,
      best_seller_qty_28d:best[p.id]?.qty_28d||0,
      best_seller_orders_28d:best[p.id]?.orders_28d||0,
      min_qty:p.min_qty??(/حد أدنى 5/.test(p.notes||'')?5:1)}));
  const openBranches=branches.filter(b=>!branchHours(settings,b.id).coming_soon);
  const comingSoon=branches.filter(b=>branchHours(settings,b.id).coming_soon)
    .map(b=>({id:b.id,name_ar:b.name_ar,city:b.city,slug:b.slug,coming_soon:true}));
  const availability={};
  await Promise.all(openBranches.map(async b=>{ availability[b.id]=await branchAvailability(db,oid,b.id); }));
  for (const p of products) p.availability=Object.fromEntries(openBranches.map(b=>{
    const a=availability[b.id]; const line=a.by_product[p.id];
    return [b.id,a.known?{known:true,remaining_est:line?.remaining_est??0}
      :{known:false,remaining_est:null}];}));
  const gates={}; await Promise.all(openBranches.map(async b=>{
    gates[b.id]=await fieldBest.branchGate(db,oid,b.id).catch(()=>null);}));
  return { branches:openBranches.map(b=>{const h=branchHours(settings,b.id);
      const label=String(b.name_ar||'').replace(new RegExp(`^${b.city}\\s*[—-]\\s*`),'');
      return {...b,...h,display_name: label === b.city ? b.city : `${b.city} — ${label}`,branch_label:label,
      coords_missing:h.lat===null,coords_note:h.lat===null?'إحداثيات الفرع غير مدخلة — تُدخل من الإدارة ولا تُخترع':null,
      gate:gates[b.id],order_allowed:gates[b.id]?gates[b.id].allowed:true,
      day_status:availability[b.id].status,availability_known:availability[b.id].known};}),
    products,categories:[...new Set(products.map(p=>p.category))],
    whatsapp_number:settings.whatsapp_number||'',
    customer_location_tracking_enabled:settings.customer_location_tracking_enabled==='1',
    delivery:growth.deliveryConfig(settings, branches[0]?.city),
    delivery_by_branch:Object.fromEntries(openBranches.map(b=>[b.id,growth.deliveryConfig(settings,b.city)])),
    coming_soon_branches:comingSoon, slots:growth.slotConfig(settings),
    slot_times:growth.slotTimes(settings),
    incentives:await marketing.storeIncentives(db,oid,settings),
    loyalty:{enabled:settings.loyalty_owner_approved==='1'&&settings.incentive_loyalty==='1',
      owner_approved:settings.loyalty_owner_approved==='1',
      points_per_10sar:settings.loyalty_owner_approved==='1'?Number(settings.loyalty_points_per_10sar||0):null,
      point_value_sar:settings.loyalty_owner_approved==='1'&&settings.loyalty_point_value_sar!==''?Number(settings.loyalty_point_value_sar):null,
      max_discount_pct:settings.loyalty_owner_approved==='1'?Number(settings.loyalty_max_discount_pct||0):null,
      note:settings.loyalty_owner_approved==='1'?'قواعد ولاء معتمدة من المالك':'الولاء موقوف حتى يعتمد المالك قيمه؛ الرصيد السابق محفوظ'},
    payment_methods:{cash_on_delivery:true,
      electronic_enabled:settings.payment_enabled==='1',
      electronic:['mada','apple_pay']},
    payment:settings.payment_enabled==='1'
      ?'الدفع عند الاستلام/التسليم، أو مدى وApple Pay إن أكملت الدفع الإلكتروني'
      :'الدفع عند الاستلام/التسليم — لا دفع إلكتروني مفعّل بعد',
    restaurant:{name:settings.business_name||org.name,slug:org.slug,city:settings.business_city||''},
    note:'الأسعار المعروضة من قائمة المطعم المعتمدة؛ الأصناف بلا سعر يُؤكد سعرها عند تأكيد الطلب.' };
}
async function createOrder(db,{branch_id,customer_name,customer_phone,customer_address=null,note=null,items=[],channel='store',created_by=null,org_id=null,
    fulfillment=null,delivery_zone=null,delivery_near=null,scheduled_slot=null,coupon_code=null,loyalty_redeem_points=0,address_label=null,customer_neighborhood=null,customer_lat=null,customer_lng=null,at=null,source_ref=null,owner_override=false}={}) {
  const branchRow=await db.prepare('SELECT * FROM branches WHERE id=?').get(branch_id);
  const oid=org_id||branchRow?.org_id||await orgId(db); if(!oid) throw err('المتجر غير مهيأ بعد','NOT_FOUND');
  const branch=branchRow&&branchRow.org_id===oid?branchRow:null;
  if(!branch) throw err('فرع غير معروف');
  if(!String(customer_name||'').trim()) throw err('اسم العميل مطلوب');
  const phone=growth.arabicDigits?growth.arabicDigits(customer_phone).replace(/[^\d+]/g,''):String(customer_phone||'').replace(/[^\d+]/g,'');
  if(phone.replace(/\D/g,'').length<9) throw err('رقم جوال العميل مطلوب بصيغة صحيحة');
  if(!Array.isArray(items)||!items.length) throw err('الطلب بلا أصناف');
  // Merge duplicate product lines first: availability/minimum checks must
  // see the summed qty, or two lines of 60 each pass against 100 available
  // and oversell the branch (store UI merges, raw API did not).
  const merged=new Map();
  for (const it of items) {
    const pid=Number(it.product_id), qty=num(it.qty,'الكمية');
    if(qty<=0) throw err('كمية الصنف يجب أن تكون أكبر من صفر');
    merged.set(pid,(merged.get(pid)||0)+qty);
  }
  const lines=[]; let subtotal=0, complete=true;
  for (const [pid,qty] of merged) {
    const p=await db.prepare('SELECT * FROM products WHERE id=? AND org_id=? AND active=1').get(pid,oid);
    if(!p) throw err('صنف غير معروف في الطلب');
    const min=p.min_qty??(/حد أدنى 5/.test(p.notes||'')?5:1);
    if(qty<min) throw err(`${p.name}: الحد الأدنى ${min} ${p.unit}`);
    if(!Number.isInteger(qty)) throw err(`كمية ${p.name} يجب أن تكون عدداً صحيحاً من ${p.unit}`);
    if(p.reference_price===null) complete=false; else subtotal+=p.reference_price*qty;
    lines.push({p,qty});
  }
  subtotal=growth.round2(subtotal);
  const settings=await getSettings(db,oid);
  if (branchHours(settings,branch_id).coming_soon)
    throw err(`فرع ${branch.city} قريباً وغير مفتوح للطلب بعد؛ اختر مدينة أخرى`);
  { const gate=await fieldBest.branchGate(db,oid,branch_id,
      {fulfillment:fulfillment==='pickup'?'pickup':'delivery'}).catch(()=>null);
    if(gate&&gate.blocked&&!owner_override) throw err(gate.customer_reason); }
  // No address + no explicit fulfillment = pickup (legacy/admin orders unchanged).
  const fulfil = fulfillment==='delivery' ? 'delivery'
    : fulfillment==='pickup' ? 'pickup' : (customer_address ? 'delivery' : 'pickup');
  if (fulfil==='delivery' && !String(customer_address||'').trim()) throw err('عنوان التوصيل مطلوب لطلبات التوصيل');
  await growth.validateSlot(db,oid,settings,branch_id,scheduled_slot||null,at);
  assertWorkHours(settings,branch_id,scheduled_slot||null,at?new Date(at):new Date());
  const orderDate=scheduled_slot?scheduled_slot.slice(0,10):mv.today();
  if (orderDate<=mv.today()) {
    const avail=await branchAvailability(db,oid,branch_id,orderDate);
    if (avail.status==='closed') throw err('يوم الفرع مغلق؛ اختر فرعاً آخر أو فتحة غداً');
    if (avail.known) for (const {p,qty} of lines) {
      const left=avail.by_product[p.id]?.remaining_est??0;
      if (qty>left) throw err(`${p.name}: المتاح المتبقي في ${branch.name_ar} ${left} ${p.unit} فقط`);
    }
  }
  const custLat=delivery.validLatLng(customer_lat,customer_lng)?Number(customer_lat):null;
  const custLng=custLat===null?null:Number(customer_lng);
  let discount=0, coupon=null;
  if (coupon_code) { const v=await growth.validateCoupon(db,oid,coupon_code,subtotal,phone);
    coupon=v; discount+=v.discount; }
  const customer=await growth.upsertCustomer(db,oid,phone,String(customer_name).trim());
  let loyaltyRedeemed=0;
  const wantPoints=Math.floor(num(loyalty_redeem_points||0,'نقاط الولاء'));
  if (wantPoints>0) {
    if (settings.loyalty_owner_approved!=='1'||settings.incentive_loyalty!=='1'||settings.loyalty_point_value_sar==='')
      throw err('الولاء موقوف حتى يعتمد المالك قيمه؛ رصيدك محفوظ');
    if (wantPoints>customer.points_balance) throw err(`رصيد نقاطك ${customer.points_balance} فقط`);
    const cap=Math.floor(subtotal*Number(settings.loyalty_max_discount_pct||20)/100);
    loyaltyRedeemed=Math.min(Math.floor(wantPoints*Number(settings.loyalty_point_value_sar)),cap);
    if (loyaltyRedeemed<=0) throw err('لا يمكن استبدال نقاط على هذا الطلب');
    discount+=loyaltyRedeemed; // owner-approved point value
  }
  discount=growth.round2(Math.min(discount,subtotal));
  const discounted=growth.round2(subtotal-discount);
  const branchLoc=branchHours(settings,branch_id);
  const quote=growth.quoteDelivery(settings,{fulfillment:fulfil,zone:delivery_zone,
    near:delivery_near,subtotal:discounted,customer_lat:custLat,customer_lng:custLng,
    branch_lat:branchLoc.lat,branch_lng:branchLoc.lng,branch_city:branch.city});
  if (coupon?.free_delivery) { quote.fee=0; quote.free_applied=true;
    quote.reason='توصيل مجاني بكوبون '+coupon.code; }
  if (fulfil==='delivery' && complete && subtotal<quote.min_order)
    throw err(`الحد الأدنى لطلب التوصيل ${quote.min_order} ر.س (قيمة أصنافك ${subtotal} ر.س)${settings.delivery_approved==='1'?'':' — قيمة افتراضية قابلة للتعديل من الإدارة'}`);
  const total=complete?growth.round2(discounted+quote.fee):null;
  const code='AD-'+crypto.randomBytes(3).toString('hex').toUpperCase();
  const tracking=crypto.randomBytes(12).toString('hex');
  const ratingToken=crypto.randomBytes(9).toString('hex');
  const deliveryCode=String(crypto.randomInt(1000,10000));
  const id=Number((await db.prepare(`INSERT INTO orders(org_id,branch_id,code,channel,customer_name,customer_phone,customer_address,note,status,total_sar,total_complete,tracking_token,delivery_code,created_by,created_at,updated_at,fulfillment,delivery_zone,delivery_fee,subtotal_sar,discount_sar,coupon_code,scheduled_slot,customer_id,loyalty_redeemed,rating_token,customer_neighborhood,customer_lat,customer_lng,delivery_fee_reason,delivery_near,delivery_distance_km,delivery_eta_minutes,delivery_proximity_source,delivery_needs_confirmation)
    VALUES(?,?,?,?,?,?,?,?, 'new',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(oid,branch_id,code,channel,String(customer_name).trim(),phone,customer_address,note,
      total,complete?1:0,tracking,deliveryCode,created_by,now(),now(),fulfil,quote.zone,quote.fee,
      complete?subtotal:null,discount,coupon?coupon.code:null,scheduled_slot||null,customer.id,loyaltyRedeemed,ratingToken,
      String(customer_neighborhood||'').trim()||null,custLat,custLng,quote.reason||null,
      quote.near===null||quote.near===undefined?null:(quote.near?1:0),
      quote.distance_km??null,quote.eta_minutes??null,quote.proximity_source||null,
      quote.needs_supervisor_confirmation?1:0)).lastInsertRowid);
  if(source_ref) await fieldBest.recordSource(db,oid,id,branch_id,source_ref).catch(()=>{});
  for (const {p,qty} of lines)
    await db.prepare('INSERT INTO order_items(order_id,product_id,product_name,unit,qty,unit_price) VALUES(?,?,?,?,?,?)')
      .run(id,p.id,p.name,p.unit,qty,p.reference_price);
  if (coupon) await db.prepare('UPDATE coupons SET used_count=used_count+1 WHERE id=?').run(coupon.coupon.id);
  if (loyaltyRedeemed) await growth.loyaltyMove(db,oid,customer.id,id,'redeem',-loyaltyRedeemed,'استبدال عند الطلب '+code);
  if (customer_address) await growth.saveAddress(db,customer.id,customer_address,quote.zone,address_label||'المنزل');
  await db.prepare('INSERT INTO order_events(order_id,actor_id,actor_label,to_status,note,created_at) VALUES(?,?,?,?,?,?)')
    .run(id,created_by,channel==='store'?'العميل (المتجر)':'الإدارة','new',[scheduled_slot?`فتحة ${scheduled_slot}`:null,fulfil==='delivery'?quote.reason:null,quote.needs_supervisor_confirmation?'يحتاج تأكيد المشرف لقرب العميل':null].filter(Boolean).join(' · ')||null,now());
  await delivery.notifyBranchStaff(db,{orgId:oid,branchId:branch_id,orderId:id,kind:'order_new',
    title:`طلب جديد ${code} — ${branch.name_ar}`,
    body:`${String(customer_name).trim()} · ${fulfil==='delivery'?'توصيل':'استلام'}${scheduled_slot?' · '+scheduled_slot.replace('T',' '):''}`,
    dedupeBase:`order_new:${id}`});
  await audit(db,{orgId:oid,userId:created_by,action:'order.create',entity:`order:${id}`,details:{code,channel,branch_id,items:lines.length,fulfillment:fulfil,coupon:coupon?.code||null,slot:scheduled_slot||null}});
  if (channel==='store') await storePlus.recordFunnelEvent(db,oid,
    {event:'order',branch_id,cart_value:subtotal,items_count:lines.length,order_code:code}).catch(()=>{});
  const order=await getOrder(db,id);
  const freshCustomer=await db.prepare('SELECT points_balance FROM customers WHERE id=?').get(customer.id);
  return { ...order,delivery_quote:quote,tracking_token:tracking,delivery_code:deliveryCode,rating_token:ratingToken,
    rating_link:`/store?rate=${code}&token=${ratingToken}`,
    points_balance:freshCustomer.points_balance,
    whatsapp_link:whatsappOrderLink(branchWhatsapp(settings,branch_id),order) };
}
async function getOrder(db,id) {
  const o=await db.prepare(`SELECT o.*,b.name_ar branch,b.city branch_city,u.name courier_name,cp.name courier_profile_name FROM orders o
    JOIN branches b ON b.id=o.branch_id LEFT JOIN users u ON u.id=o.courier_id LEFT JOIN courier_profiles cp ON cp.id=o.courier_profile_id WHERE o.id=?`).get(id);
  if(!o) return null;
  o.items=await db.prepare('SELECT * FROM order_items WHERE order_id=? ORDER BY id').all(id);
  o.events=await db.prepare('SELECT * FROM order_events WHERE order_id=? ORDER BY id').all(id);
  o.status_ar=ORDER_STATUS_AR[o.status];
  delete o.tracking_token; delete o.delivery_code; delete o.rating_token;
  return o;
}
async function listOrders(db,user,{status=null,branch_id=null,q=null,date=null,channel=null,
    fulfillment=null,courier_id=null,slot=null}={}) {
  if (user.role!=='courier') assertCan(user,'orders.read');
  const where=['o.org_id=?'], params=[user.org_id];
  if (user.role==='courier') { where.push('o.courier_id=?'); params.push(user.id); }
  else {
    let ids=await allowedBranchIds(db,user);
    if (branch_id) { await assertBranchAccess(db,user,branch_id); ids=[Number(branch_id)]; }
    where.push(`o.branch_id IN (${ids.map(()=>'?').join(',')})`); params.push(...ids);
  }
  if (status) { where.push('o.status=?'); params.push(status); }
  if (channel) { where.push('o.channel=?'); params.push(channel); }
  if (fulfillment) { where.push('o.fulfillment=?'); params.push(fulfillment); }
  if (courier_id) { where.push('o.courier_id=?'); params.push(Number(courier_id)); }
  if (slot) { where.push('o.scheduled_slot=?'); params.push(slot); }
  if (date) { where.push('(substr(o.created_at,1,10)=? OR substr(o.scheduled_slot,1,10)=?)');
    params.push(date,date); }
  if (q) { const like='%'+String(q).trim()+'%';
    where.push('(o.code LIKE ? OR o.customer_phone LIKE ? OR o.customer_name LIKE ? OR o.customer_neighborhood LIKE ?)');
    params.push(like,like,like,like); }
  const rows=await db.prepare(`SELECT o.id FROM orders o WHERE ${where.join(' AND ')}
    ORDER BY CASE o.status WHEN 'new' THEN 0 WHEN 'confirmed' THEN 1 WHEN 'preparing' THEN 2
      WHEN 'ready' THEN 3 WHEN 'out_for_delivery' THEN 4 ELSE 5 END,
      COALESCE(o.scheduled_slot,o.created_at),o.id DESC LIMIT 200`).all(...params);
  const out=[]; for (const r of rows) out.push(await getOrder(db,r.id)); return out;
}
async function transitionOrder(db,user,id,{status,courier_id=null,delivery_code=null,note=null,proof_photo=null}={}) {
  const o=await db.prepare('SELECT * FROM orders WHERE id=? AND org_id=?').get(id,user.org_id);
  if(!o) throw err('طلب غير موجود','NOT_FOUND');
  if (user.role==='courier') {
    if (o.courier_id!==user.id) throw err('هذا الطلب ليس مسنداً إليك','FORBIDDEN');
    if (!['out_for_delivery','delivered'].includes(status)) throw err('المندوب يؤكد الاستلام والتسليم فقط','FORBIDDEN');
  } else { assertCan(user,'orders.write'); await assertBranchAccess(db,user,o.branch_id); }
  if (status===o.status && ['confirmed','preparing','ready','out_for_delivery','delivered'].includes(status))
    return { ...(await getOrder(db,id)), duplicate:true,
      note:'الطلب في هذه الحالة أصلاً ولم يُكرر الانتقال أو الإشعار' };
  if (!(ORDER_FLOW[o.status]||[]).includes(status))
    throw err(`لا يمكن نقل الطلب من «${ORDER_STATUS_AR[o.status]}» إلى «${ORDER_STATUS_AR[status]||status}»`);
  if (status==='cancelled' && user.role!=='courier' && !String(note||'').trim())
    throw err('سبب رفض/إلغاء الطلب مطلوب');
  let courierId=o.courier_id;
  if (status==='out_for_delivery' && !courier_id && !o.courier_id && !o.courier_profile_id && user.role!=='courier')
    throw err('أسند الطلب إلى مندوب قبل خروجه للتوصيل');
  if (status==='out_for_delivery' && (courier_id||o.courier_id||user.role==='courier')) {
    courierId=Number(courier_id||o.courier_id||(user.role==='courier'?user.id:0));
    if(!courierId) throw err('أسند الطلب إلى مندوب قبل خروجه للتوصيل');
    const c=(await delivery.courierRows(db,user)).find(x=>x.id===courierId);
    if(!c) throw err('مندوب غير معروف');
    if(!c.active) throw err('حساب المندوب موقوف');
    if(c.courier_status==='unavailable') throw err('المندوب غير متاح حالياً');
    if(c.branches.length&&!c.branches.some(b=>b.id===o.branch_id)) throw err('المندوب غير مرتبط بفرع هذا الطلب');
    if(c.id!==o.courier_id&&c.capacity_left<=0) throw err(`بلغ المندوب حد الطلبات المتزامنة (${c.courier_max_active})`);
  }
  if (status==='out_for_delivery' && !courier_id && o.courier_profile_id) {
    const prof=(await delivery.profileRows(db,user)).find(x=>x.id===o.courier_profile_id);
    if(!prof) throw err('ملف المندوب غير موجود');
    if(!prof.active) throw err('ملف المندوب موقوف؛ أعد إسناد الطلب لمندوب نشط');
    if(prof.status==='unavailable') throw err('المندوب غير متاح حالياً؛ أعد إسناد الطلب');
    if(!prof.branch_ids.includes(o.branch_id)&&user.role!=='owner')
      throw err('المندوب غير مرتبط بفرع هذا الطلب');
  }
  if (status==='delivered' && o.courier_id && user.role==='courier'
      && String(delivery_code||'')!==o.delivery_code && !proof_photo)
    throw err('أكّد التسليم برمز العميل أو صورة تسليم');
  if (status==='delivered' && !proof_photo) {
    const cfg=await fieldBest.getConfig(db,user.org_id).catch(()=>null);
    if(cfg&&fieldBest.proofRequired(cfg,o)&&!note)
      throw err(`إثبات تسليم بصورة إلزامي للطلبات من ${cfg.proof_photo_threshold_sar} ر.س فأكثر (حد ضبطه المالك)؛ أرفق صورة أو سجل تجاوزاً موثقاً في الملاحظة`);
  }
  // Conditional update on the status we read: two concurrent transitions
  // (double accept/deliver) — only the first wins, the second is a
  // duplicate with no second event, loyalty points or refund.
  const upd=await db.prepare(`UPDATE orders SET status=?,courier_id=?,
      courier_profile_id=CASE WHEN ? IS NOT NULL THEN NULL ELSE courier_profile_id END,
      updated_at=?,delivered_at=?,
      assigned_at=CASE WHEN ? IS NOT NULL AND (?<>courier_id OR assigned_at IS NULL) THEN ? ELSE assigned_at END,
      picked_up_at=CASE WHEN ?='out_for_delivery' THEN ? ELSE picked_up_at END,
      rejection_reason=CASE WHEN ?='cancelled' THEN ? ELSE rejection_reason END
      WHERE id=? AND status=?`)
    .run(status,courierId,courierId,now(),status==='delivered'?now():o.delivered_at,
      courierId,courierId,now(),status,now(),status,note||null,id,o.status);
  if (!Number(upd.changes))
    return { ...(await getOrder(db,id)), duplicate:true,
      note:'نُفذ الانتقال من طلب متزامن ولم يُكرر' };
  if (status==='out_for_delivery'&&courierId)
    await db.prepare("UPDATE users SET courier_status='busy' WHERE id=? AND courier_status='available'").run(courierId);
  if (status==='delivered'&&courierId) {
    const left=Number((await db.prepare(`SELECT COUNT(*) n FROM orders WHERE courier_id=?
      AND status IN ('ready','out_for_delivery')`).get(courierId)).n);
    if (!left) await db.prepare("UPDATE users SET courier_status='available' WHERE id=? AND courier_status='busy'").run(courierId);
  }
  if (status==='delivered' && proof_photo)
    await growth.saveDeliveryProof(db,id,courierId||user.id,proof_photo);
  if (status==='delivered' && o.customer_id && !o.loyalty_earned) {
    const settings=await getSettings(db,user.org_id);
    if (settings.loyalty_owner_approved==='1'&&settings.incentive_loyalty==='1') {
    const earned=Math.floor((o.total_sar||0)/10)*Number(settings.loyalty_points_per_10sar||1);
    if (earned>0) { await growth.loyaltyMove(db,user.org_id,o.customer_id,id,'earn',earned,'نقاط تسليم '+o.code);
      await db.prepare('UPDATE orders SET loyalty_earned=? WHERE id=?').run(earned,id); } }
  }
  if (status==='cancelled') { // refund coupon use + redeemed points, once
    if (o.coupon_code) await db.prepare('UPDATE coupons SET used_count=CASE WHEN used_count>0 THEN used_count-1 ELSE 0 END WHERE org_id=? AND code=?').run(user.org_id,o.coupon_code);
    if (o.customer_id && o.loyalty_redeemed) {
      const already=await db.prepare("SELECT id FROM loyalty_ledger WHERE order_id=? AND kind='refund'").get(id);
      if (!already) await growth.loyaltyMove(db,user.org_id,o.customer_id,id,'refund',o.loyalty_redeemed,'إلغاء '+o.code);
    }
  }
  await db.prepare('INSERT INTO order_events(order_id,actor_id,actor_label,from_status,to_status,note,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(id,user.id,user.name,o.status,status,note,now());
  if (status==='ready'&&courierId)
    await delivery.notify(db,{orgId:user.org_id,userId:courierId,branchId:o.branch_id,orderId:id,
      kind:'order_ready',title:`طلب ${o.code} جاهز للاستلام من الفرع`,
      body:o.customer_neighborhood||o.customer_address||null,dedupe:`order_ready:${id}:${courierId}`});
  if (['out_for_delivery','delivered','cancelled'].includes(status))
    await delivery.notifyBranchStaff(db,{orgId:user.org_id,branchId:o.branch_id,orderId:id,
      kind:'order_'+status,title:`طلب ${o.code}: ${ORDER_STATUS_AR[status]}`,
      body:note||null,dedupeBase:`order_status:${id}:${status}:${Date.now()}`});
  await audit(db,{orgId:user.org_id,userId:user.id,action:'order.transition',entity:`order:${id}`,details:{code:o.code,from:o.status,to:status,courier_id:courierId}});
  if (status==='cancelled'&&o.channel==='store') await storePlus.recordFunnelEvent(db,user.org_id,
    {event:'cancelled',branch_id:o.branch_id,cart_value:o.subtotal_sar,order_code:o.code}).catch(()=>{});
  const updated=await getOrder(db,id);
  if (['confirmed','ready','out_for_delivery','delivered','cancelled'].includes(status)
      && whatsappStatus().official_api_configured) {
    updated.customer_whatsapp=await whatsappSend(db,{orgId:user.org_id,phone:o.customer_phone,
      text:`طلب درة العنب ${o.code}: ${ORDER_STATUS_AR[status]}${status==='cancelled'&&note?' — '+note:''}`})
      .catch(e=>({sent:false,error:e.message}));
  } else if (['confirmed','ready','out_for_delivery','delivered','cancelled'].includes(status)) {
    updated.customer_whatsapp={sent:false,reason:'whatsapp_not_configured',
      manual_link:waLink(o.customer_phone,`طلب درة العنب ${o.code}: ${ORDER_STATUS_AR[status]}`),
      note:'واتساب الرسمي غير مفعّل؛ الرابط اليدوي موسوم ولا يُرسل تلقائياً'};
  }
  updated.customer_push=await push.sendStoreOrderStatus(db,
    {org_id:user.org_id,code:o.code,customer_phone:o.customer_phone,status})
    .catch(e=>({sent:0,error:e.message}));
  return updated;
}
async function trackOrder(db,code,token) {
  const o=await db.prepare('SELECT id FROM orders WHERE code=? AND tracking_token=?').get(String(code||'').trim().toUpperCase(),String(token||''));
  if(!o) throw err('طلب غير موجود أو رابط تتبع غير صالح','NOT_FOUND');
  const full=await getOrder(db,o.id);
  const raw=await db.prepare('SELECT delivery_code,rating_token FROM orders WHERE id=?').get(o.id);
  const settings=await getSettings(db,full.org_id);
  const courierLocation=await delivery.customerCourierLocation(db,full,settings);
  // Honest ETA label: scheduled slot is a commitment, everything else is
  // labelled an estimate from the kitchen target — never a promise.
  const prepMin=Number(settings.kds_target_minutes||20);
  const etaLabel=full.status==='delivered'?'تم التسليم — بالعافية'
    :full.status==='cancelled'?'الطلب ملغي'
    :full.scheduled_slot?`موعدك المجدول: ${full.scheduled_slot.replace('T',' ')}`
    :full.status==='out_for_delivery'
      ?(full.delivery_eta_minutes?`المندوب في الطريق — نحو ${Math.round(full.delivery_eta_minutes)} دقيقة قيادة تقديرية من الفرع`
        :'المندوب في الطريق إليك')
    :full.status==='ready'?(full.fulfillment==='delivery'?'طلبك جاهز وبانتظار المندوب':'طلبك جاهز للاستلام من الفرع')
    :full.status==='preparing'?`طلبك يُجهّز الآن — التجهيز المستهدف نحو ${prepMin} دقيقة تقديرياً`
    :`استلمنا طلبك — التجهيز المستهدف نحو ${prepMin} دقيقة تقديرياً بعد التأكيد`;
  const courierName=full.courier_name||full.courier_profile_name||null;
  const steps=[['new','استُلم طلبك'],['confirmed','تأكد الطلب'],['preparing','يُجهّز الآن'],
    ['ready',full.fulfillment==='delivery'?'جاهز وبانتظار المندوب':'جاهز للاستلام'],
    ['out_for_delivery','مع المندوب في الطريق'],['delivered','تم التسليم']];
  const stepIdx=steps.findIndex(([k])=>k===full.status);
  const nextStep=full.status==='cancelled'?'الطلب ملغي — تواصل مع المتجر إن احتجت بديلاً'
    :full.status==='delivered'?'تم التسليم — قيّم طلبك إن رغبت'
    :full.status==='out_for_delivery'?'جهّز رمز تأكيد التسليم للمندوب'
    :full.status==='ready'?(full.fulfillment==='delivery'?'سيخرج طلبك مع المندوب قريباً':'استلم طلبك من الفرع برمز التسليم')
    :'سنحدّث الحالة هنا ونرسل إشعاراً إن فعّلته';
  const mapNote=courierLocation?'خريطة موقع مندوب طلبك ظاهرة أسفل الحالة'
    :full.status!=='out_for_delivery'?'خريطة المندوب تظهر عند خروج الطلب للتوصيل'
    :settings.customer_location_tracking_enabled!=='1'?'تتبع موقع المندوب على الخريطة غير مفعّل من الإدارة بعد'
    :'المندوب لم يشارك موقعه بعد أو الموقع قديم؛ الحالة والإشعارات تعمل';
  return { code:full.code,status:full.status,status_ar:full.status_ar,branch:full.branch,items:full.items,
    courier_label:courierName?('مندوب طلبك: '+String(courierName).split(' ')[0]):null,
    tracking_steps:steps.map(([key,label],i)=>({key,label,state:full.status==='cancelled'?'cancelled':i<stepIdx?'done':i===stepIdx?'now':'next'})),
    next_step_ar:nextStep,map_note:mapNote,
    refresh_seconds:full.status==='out_for_delivery'?15:30,
    created_at:full.created_at,updated_at:full.updated_at,eta_label:etaLabel,
    whatsapp_link:waLink(branchWhatsapp(settings,full.branch_id),`مرحباً، أستفسر عن طلبي ${full.code}`),
    total_sar:full.total_sar,total_complete:full.total_complete,payment_status:full.payment_status,
    delivery_code:raw.delivery_code,fulfillment:full.fulfillment,delivery_zone:full.delivery_zone,
    delivery_fee:full.delivery_fee,delivery_fee_reason:full.delivery_fee_reason||null,delivery_near:full.delivery_near,delivery_distance_km:full.delivery_distance_km,delivery_eta_minutes:full.delivery_eta_minutes,delivery_needs_confirmation:full.delivery_needs_confirmation,subtotal_sar:full.subtotal_sar,discount_sar:full.discount_sar,
    coupon_code:full.coupon_code,scheduled_slot:full.scheduled_slot,
    courier_location:courierLocation,
    courier_whatsapp_link:await delivery.customerCourierWhatsapp(db,full,settings),
    customer_neighborhood:full.customer_neighborhood||null,
    rating_link:full.status==='delivered'?`/store?rate=${full.code}&token=${raw.rating_token}`:null,
    events:full.events.map(e=>({to_status:e.to_status,status_ar:ORDER_STATUS_AR[e.to_status],created_at:e.created_at})) };
}

/* ---------- WhatsApp layer (links live; official API gated on credentials) ---------- */
function waLink(number,text){ return number?`https://wa.me/${String(number).replace(/\D/g,'')}?text=${encodeURIComponent(text)}`:null; }
function orderSummaryText(o){
  const lines=o.items.map(i=>`- ${i.product_name}: ${i.qty} ${i.unit}${i.unit_price!==null?` × ${i.unit_price} ر.س`:''}`).join('\n');
  const extra=[o.scheduled_slot?`الفتحة: ${o.scheduled_slot.replace('T',' ')}`:null,
    o.discount_sar?`خصم: ${o.discount_sar} ر.س${o.coupon_code?' ('+o.coupon_code+')':''}`:null,
    o.fulfillment==='delivery'?(o.delivery_fee?`رسوم توصيل: ${o.delivery_fee} ر.س`:'التوصيل: مجاني'):null,
    o.delivery_fee_reason||null].filter(Boolean).join('\n');
  return `طلب درة العنب ${o.code} (${o.branch})\n${lines}\n${extra?extra+'\n':''}${o.total_complete?`الإجمالي: ${o.total_sar} ر.س`:'الإجمالي يُؤكد عند تأكيد الطلب'}\nالعميل: ${o.customer_name} ${o.customer_phone}${o.customer_address?'\nالعنوان: '+o.customer_address:''}`;
}
const whatsappOrderLink=(number,o)=>waLink(number,orderSummaryText(o));
/* Telnyx (owner-approved coexistence provider, 2026-12-21) takes precedence
 * when its API key is set; otherwise the direct Meta Graph path is used;
 * with neither, only wa.me links work and we say so honestly. */
function whatsappStatus(env=process.env){
  const telnyx=Boolean(env.TELNYX_API_KEY);
  const meta=Boolean(env.WHATSAPP_TOKEN&&env.WHATSAPP_PHONE_NUMBER_ID);
  const configured=telnyx||meta;
  return { official_api_configured:configured,
    provider:telnyx?'telnyx':(meta?'meta':null),
    telnyx_configured:telnyx,
    telnyx_webhook_configured:Boolean(env.TELNYX_PUBLIC_KEY),
    mode:configured?'official_api':'wa_me_links_only',
    note:telnyx?'واتساب الرسمي مهيأ عبر Telnyx (coexistence)'
      :meta?'WhatsApp Business API مهيأ ببيانات اعتماد'
      :'غير مفعّل حياً: روابط wa.me فقط حتى يربط أبو مانع واتساب الأعمال (Telnyx: TELNYX_API_KEY وTELNYX_PUBLIC_KEY، أو Meta: WHATSAPP_TOKEN وWHATSAPP_PHONE_NUMBER_ID وWHATSAPP_VERIFY_TOKEN)' };
}
/** Verify a Telnyx webhook signature (Ed25519 over `${timestamp}|${rawBody}`,
 * 5-minute replay window). TELNYX_PUBLIC_KEY is the base64 raw public key
 * from Mission Control (PEM also accepted). Never throws. */
function telnyxVerifyWebhook(rawBody,headers={},env=process.env,nowMs=Date.now()){
  if(!env.TELNYX_PUBLIC_KEY) return { ok:false,reason:'not_configured' };
  const signature=headers['telnyx-signature-ed25519'];
  const timestamp=String(headers['telnyx-timestamp']||'');
  if(!signature||!/^\d+$/.test(timestamp)) return { ok:false,reason:'missing_signature' };
  const tsMs=timestamp.length>11?Number(timestamp):Number(timestamp)*1000;
  if(!Number.isFinite(tsMs)||Math.abs(nowMs-tsMs)>5*60*1000) return { ok:false,reason:'stale_timestamp' };
  try{
    const keyText=String(env.TELNYX_PUBLIC_KEY).trim();
    const keyObject=keyText.includes('BEGIN')
      ? crypto.createPublicKey(keyText)
      : crypto.createPublicKey({key:Buffer.concat([
          Buffer.from('302a300506032b6570032100','hex'),
          Buffer.from(keyText,'base64')]),format:'der',type:'spki'});
    const ok=crypto.verify(null,Buffer.from(`${timestamp}|${rawBody}`,'utf8'),
      keyObject,Buffer.from(String(signature),'base64'));
    return ok?{ok:true}:{ok:false,reason:'bad_signature'};
  }catch(e){ return { ok:false,reason:'bad_signature' }; }
}
async function whatsappMonthlyUsed(db,orgId){
  const month=now().slice(0,7);
  const row=await db.prepare(`SELECT COUNT(*) c FROM whatsapp_messages
    WHERE org_id=? AND direction='out' AND status IN ('sent','delivered','read')
    AND substr(created_at,1,7)=?`).get(orgId,month);
  return { month, used:Number(row?.c||0) };
}
/** Send via the configured official provider (Telnyx first, else Meta Graph)
 * only when credentials exist and the owner-set monthly cap allows it;
 * otherwise a clear not-sent result with a wa.me fallback — never a fake
 * "sent". `template` (optional) = {name,language,vars} for outside the
 * 24-hour window; `text` is always the rendered body kept in the log. */
async function whatsappSend(db,{orgId,phone,text,template=null,limitOverride=null},env=process.env,fetchImpl=fetch){
  const st=whatsappStatus(env);
  let to=String(phone||'').replace(/\D/g,'');
  if(to.startsWith('00'))to=to.slice(2);
  if(to.startsWith('0'))to='966'+to.slice(1);
  const log=async(status,providerId=null)=>
    db.prepare('INSERT INTO whatsapp_messages(org_id,direction,phone,body,status,provider_id,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(orgId,'out',to||phone,text,status,providerId,now());
  if(!st.official_api_configured){
    await log('not_configured');
    return { sent:false,reason:'whatsapp_not_configured',note:st.note,wa_me_link:waLink(to,text) };
  }
  const settings=await getSettings(db,orgId);
  const limit=limitOverride!=null?Number(limitOverride):Number(settings.whatsapp_monthly_limit||100);
  const {used}=await whatsappMonthlyUsed(db,orgId);
  if(used>=limit){
    await log('monthly_limit');
    return { sent:false,reason:'monthly_limit',used,monthly_limit:limit,
      note:'بلغت رسائل واتساب الرسمية الحد الشهري المضبوط في الإعدادات؛ الرابط اليدوي فقط.',
      wa_me_link:waLink(to,text) };
  }
  let providerId=null,error=null,ok=false;
  try{
    if(st.provider==='telnyx'){
      const from=String(env.TELNYX_WHATSAPP_FROM||settings.whatsapp_number||'').replace(/\D/g,'');
      if(from.length<9){
        await log('not_configured');
        return { sent:false,reason:'telnyx_from_missing',used,monthly_limit:limit,
          note:'رقم واتساب المتجر غير مضبوط في الإعدادات أو TELNYX_WHATSAPP_FROM؛ لا إرسال عبر Telnyx.',
          wa_me_link:waLink(to,text) };
      }
      const whatsapp_message=template
        ? {type:'template',template:{name:template.name,language:{code:template.language||'ar'},
            ...(template.vars?.length?{components:[{type:'body',
              parameters:template.vars.map(v=>({type:'text',text:String(v)}))}]}:{})}}
        : {type:'text',text:{body:text}};
      const payload={from:`+${from}`,to:`+${to}`,whatsapp_message};
      if(env.TELNYX_MESSAGING_PROFILE_ID)payload.messaging_profile_id=env.TELNYX_MESSAGING_PROFILE_ID;
      if(env.TELNYX_WEBHOOK_URL)payload.webhook_url=env.TELNYX_WEBHOOK_URL;
      const r=await fetchImpl('https://api.telnyx.com/v2/messages/whatsapp',{
        method:'POST',headers:{Authorization:`Bearer ${env.TELNYX_API_KEY}`,'Content-Type':'application/json'},
        body:JSON.stringify(payload)});
      const data=await r.json().catch(()=>({}));
      providerId=data.data?.id||null;
      ok=Boolean(r.ok&&providerId);
      if(!ok)error=data.errors?.[0]?.detail||data.errors?.[0]?.title||r.status;
    }else{
      const body=template
        ? {messaging_product:'whatsapp',to,type:'template',template:{name:template.name,
            language:{code:template.language||'ar'},
            components:template.vars?.length?[{type:'body',
              parameters:template.vars.map(v=>({type:'text',text:String(v)}))}]:[]}}
        : {messaging_product:'whatsapp',to,type:'text',text:{body:text}};
      const r=await fetchImpl(`https://graph.facebook.com/v21.0/${env.WHATSAPP_PHONE_NUMBER_ID}/messages`,{
        method:'POST',headers:{Authorization:`Bearer ${env.WHATSAPP_TOKEN}`,'Content-Type':'application/json'},
        body:JSON.stringify(body)});
      const data=await r.json().catch(()=>({}));
      providerId=data.messages?.[0]?.id||null;
      ok=Boolean(r.ok&&providerId);
      if(!ok)error=data.error?.message||r.status;
    }
  }catch(e){ error=e.message; }
  await log(ok?'sent':'failed',providerId);
  return { sent:ok,provider:st.provider,provider_id:providerId,
    used:used+(ok?1:0),monthly_limit:limit,error:ok?null:error,
    ...(ok?{}:{wa_me_link:waLink(to,text)}) };
}
async function whatsappWebhookVerify(query,env=process.env){
  if(!env.WHATSAPP_VERIFY_TOKEN) return { ok:false,reason:'not_configured' };
  return query['hub.mode']==='subscribe'&&query['hub.verify_token']===env.WHATSAPP_VERIFY_TOKEN
    ? { ok:true,challenge:query['hub.challenge'] } : { ok:false,reason:'bad_token' };
}
async function whatsappWebhookReceive(db,payload){
  const oid=await orgId(db); let stored=0;
  for (const entry of payload?.entry||[]) for (const change of entry.changes||[])
    for (const m of change.value?.messages||[]) {
      await db.prepare('INSERT INTO whatsapp_messages(org_id,direction,phone,body,status,provider_id,created_at) VALUES(?,?,?,?,?,?,?)')
        .run(oid,'in',m.from||null,m.text?.body||m.type||'', 'received',m.id||null,now()); stored++; }
  return { stored };
}

/* ---------- daily closing report (shareable) ---------- */
async function dayReport(db,user,branchId,date=mv.today()){
  const view=await mv.dayView(db,user,branchId,date);
  const settings=await getSettings(db,user.org_id);
  const lines=view.lines.filter(l=>l.available||l.received||l.waste_total)
    .map(l=>`- ${l.product_name}: متاح ${l.available}، مباع ${l.sold??'—'}، هدر ${l.waste_total}، متبقٍ ${l.closing_remaining??'—'} ${l.unit}`).join('\n');
  const text=`تقرير إغلاق درة العنب — ${view.day.branch} ${date} (${view.day.status_ar})\n${lines}\nالإجمالي: مستلم ${view.totals.received}، مباع ${view.totals.sold}، هدر ${view.totals.waste}، متبقٍ ${view.totals.remaining}`;
  const esc=s=>String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
  const rows=view.lines.map(l=>`<tr><td>${esc(l.product_name)}</td><td>${l.available}</td><td>${l.sold??'—'}</td><td>${l.waste_total}</td><td>${l.closing_remaining??'—'}</td><td>${esc(l.unit)}</td></tr>`).join('');
  const html=`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>تقرير إغلاق ${esc(view.day.branch)} ${date}</title><style>body{font-family:system-ui,Tahoma,sans-serif;margin:20px;color:#111}table{width:100%;border-collapse:collapse}td,th{border:1px solid #ccc;padding:8px;text-align:right}@media print{button{display:none}}</style></head><body><h2>تقرير إغلاق درة العنب — ${esc(view.day.branch)}</h2><p>${date} · ${esc(view.day.status_ar)}</p><table><tr><th>المنتج</th><th>المتاح</th><th>المباع</th><th>الهدر</th><th>المتبقي</th><th>الوحدة</th></tr>${rows}</table><p>الإجمالي: مستلم ${view.totals.received}، مباع ${view.totals.sold}، هدر ${view.totals.waste}، متبقٍ ${view.totals.remaining}</p><button onclick="window.print()">حفظ PDF / طباعة</button></body></html>`;
  const svgRows=view.lines.slice(0,12).map((l,i)=>`<text x="560" y="${110+i*34}" text-anchor="end" font-size="20">${esc(l.product_name)}: مباع ${l.sold??'—'} · هدر ${l.waste_total} · متبقٍ ${l.closing_remaining??'—'}</text>`).join('');
  const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="${150+Math.min(12,view.lines.length)*34}" font-family="Tahoma,sans-serif"><rect width="100%" height="100%" fill="#0f172a"/><text x="560" y="45" text-anchor="end" fill="#fff" font-size="26" font-weight="bold">إغلاق ${esc(view.day.branch)} — ${date}</text><g fill="#e2e8f0">${svgRows}</g></svg>`;
  return { branch:view.day.branch,date,status_ar:view.day.status_ar,totals:view.totals,text,html,svg,
    whatsapp_link:waLink(branchWhatsapp(settings,branchId),text) };
}

/* ---------- barcode lookup ---------- */
async function scanLookup(db,user,code){
  const c=String(code||'').trim(); if(!c) throw err('رمز المسح فارغ');
  const product=await db.prepare('SELECT * FROM products WHERE org_id=? AND barcode=?').get(user.org_id,c);
  if(product) return { kind:'product',product };
  const transfer=await db.prepare('SELECT * FROM transfers WHERE org_id=? AND code=?').get(user.org_id,c.toUpperCase());
  if(transfer) return { kind:'transfer',transfer };
  const order=await db.prepare('SELECT id FROM orders WHERE org_id=? AND code=?').get(user.org_id,c.toUpperCase());
  if(order) return { kind:'order',order:await getOrder(db,order.id) };
  throw err('رمز غير معروف؛ أدخله يدوياً أو اربط باركود المنتج من إدارة المنتجات','NOT_FOUND');
}

module.exports={ ORDER_STATUS_AR,raiseAlert,getSettings,setSettings,checkAlerts,listAlerts,ackAlert,branchAvailability,branchHours,branchConfig,branchWhatsapp,assertWorkHours,
  forecastV2,saveForecastDecision,weeklyComparison,todayNow,createCourier,listCouriers,
  storeCatalog,createOrder,getOrder,listOrders,transitionOrder,trackOrder,
  orgId,orgBySlug,growth,waLink,orderSummaryText,whatsappOrderLink,whatsappStatus,whatsappSend,
  telnyxVerifyWebhook,whatsappMonthlyUsed,
  whatsappWebhookVerify,whatsappWebhookReceive,dayReport,scanLookup,addDays };
