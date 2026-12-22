'use strict';
/** Unified async data layer for ADRA.
 *
 * One interface everywhere: db.prepare(sql) -> { get, all, run } (all async),
 * SQL written once with `?` placeholders.
 *  - Local/dev: SQLite via node:sqlite (no DATABASE_URL).
 *  - Production (Vercel + Neon): Postgres via `pg` when DATABASE_URL (or a
 *    Neon/Vercel alias) is present. `?` -> `$n`, INSERT ... ON CONFLICT DO
 *    NOTHING works on both engines, lastInsertRowid comes from RETURNING id,
 *    changes from rowCount.
 *  - Production without DATABASE_URL is a fatal error: never silently fall
 *    back to SQLite on a serverless filesystem (ephemeral, per-instance).
 *
 * Schema is created on connect (idempotent CREATE TABLE IF NOT EXISTS);
 * every query awaits db.ready() first, so callers never race migration.
 */
const fs = require('node:fs');
const path = require('node:path');

const now = () => new Date().toISOString();

/* ---------------- engine selection ---------------- */
// Neon/Vercel integration env names, pooled first (serverless-friendly).
const DATABASE_URL_VARS = ['DATABASE_URL', 'POSTGRES_URL', 'NEON_DATABASE_URL', 'POSTGRES_PRISMA_URL'];
function databaseUrl(env = process.env) {
  for (const name of DATABASE_URL_VARS) if (env[name]) return env[name];
  return null;
}
function isProduction(env = process.env) {
  return env.VERCEL === '1' || env.NODE_ENV === 'production';
}
/** Returns 'postgres' | 'sqlite'; throws in production without a database URL. */
function resolveEngine(env = process.env) {
  if (databaseUrl(env)) return 'postgres';
  if (isProduction(env)) {
    throw new Error(
      'ADRA: DATABASE_URL غير مضبوط في بيئة الإنتاج (Vercel/NODE_ENV=production). ' +
      'لن يتم استخدام SQLite على serverless لأنه غير دائم. اضبط DATABASE_URL ' +
      '(أو POSTGRES_URL من تكامل Neon في Vercel) ثم أعد النشر.');
  }
  return 'sqlite';
}

/* ---------------- SQL translation (SQLite dialect -> Postgres) ---------------- */
// Tables without an `id` column: RETURNING id must not be appended for these.
const NO_ID_TABLES = new Set(['sessions', 'user_branches', 'settings', 'org_subscriptions', 'push_vapid_keys', 'user_labs']);

/** Replace `?` placeholders with $1..$n, skipping '...' and "..." literals. */
function convertPlaceholders(sql) {
  let out = ''; let n = 0; let quote = null;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (quote) {
      out += c;
      if (c === quote) {
        if (sql[i + 1] === quote) { out += sql[++i]; } else quote = null;
      }
    } else if (c === "'" || c === '"') { quote = c; out += c; }
    else if (c === '?') out += '$' + (++n);
    else out += c;
  }
  return out;
}

/** Full translation for Postgres: placeholders, INSERT OR IGNORE, RETURNING id. */
function toPostgresSql(sql) {
  let s = String(sql).trim().replace(/;\s*$/, '');
  let conflict = '';
  if (/^insert\s+or\s+ignore\s+into\b/i.test(s)) {
    s = s.replace(/^insert\s+or\s+ignore\s+into\b/i, 'INSERT INTO');
    conflict = ' ON CONFLICT DO NOTHING';
  }
  const insert = s.match(/^insert\s+into\s+"?(\w+)"?/i);
  let returning = '';
  if (insert && !NO_ID_TABLES.has(insert[1].toLowerCase()) && !/\breturning\b/i.test(s)) {
    returning = ' RETURNING id';
  }
  return convertPlaceholders(s) + conflict + returning;
}

const bind = args => args.map(a => (a === undefined ? null : a));

/* ---------------- SQLite engine ---------------- */
const SQLITE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS organizations(id INTEGER PRIMARY KEY, name TEXT NOT NULL, slug TEXT UNIQUE NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS branches(id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES organizations(id), name_ar TEXT NOT NULL, name_en TEXT NOT NULL, city TEXT NOT NULL, slug TEXT NOT NULL, UNIQUE(org_id, slug));
  CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES organizations(id), email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('owner','branch_manager','courier','order_receiver','branch_supervisor','accountant_readonly','lab_manager','purchasing_manager')), password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS user_branches(user_id INTEGER NOT NULL REFERENCES users(id), branch_id INTEGER NOT NULL REFERENCES branches(id), PRIMARY KEY(user_id, branch_id));
  CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS imports(id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL, source TEXT NOT NULL, filename TEXT, rows_total INTEGER NOT NULL, rows_inserted INTEGER NOT NULL, rows_duplicate INTEGER NOT NULL, rows_rejected INTEGER NOT NULL, imported_by INTEGER, imported_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sales_orders(id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL, branch_id INTEGER NOT NULL REFERENCES branches(id), external_id TEXT NOT NULL, order_at TEXT NOT NULL, total_sar REAL NOT NULL, items_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'completed', ready_at TEXT, courier_assigned_at TEXT, source TEXT NOT NULL, import_id INTEGER REFERENCES imports(id), UNIQUE(branch_id, external_id));
  CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL, branch_id INTEGER, agent TEXT NOT NULL, intent TEXT NOT NULL, status TEXT NOT NULL, input TEXT, output TEXT, error TEXT, created_by INTEGER, created_at TEXT NOT NULL, finished_at TEXT);
  CREATE TABLE IF NOT EXISTS approvals(id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL, branch_id INTEGER, kind TEXT NOT NULL, title TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')), requested_by INTEGER, decided_by INTEGER, created_at TEXT NOT NULL, decided_at TEXT);
  CREATE TABLE IF NOT EXISTS audit_log(id INTEGER PRIMARY KEY, org_id INTEGER, user_id INTEGER, action TEXT NOT NULL, entity TEXT, details TEXT, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS cost_events(id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL, branch_id INTEGER, agent TEXT, task_id INTEGER, kind TEXT NOT NULL CHECK(kind IN ('tokens','voice_seconds','api_calls')), quantity REAL NOT NULL DEFAULT 0, cost_sar REAL NOT NULL DEFAULT 0, provider TEXT NOT NULL DEFAULT 'local', created_at TEXT NOT NULL);
  -- Quantity movement + daily closing (independent of POS/accounting; quantities only)
  CREATE TABLE IF NOT EXISTS products(id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES organizations(id),
    name TEXT NOT NULL, unit TEXT NOT NULL DEFAULT 'حبة', category TEXT NOT NULL DEFAULT 'عام',
    sort_order INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, created_by INTEGER,
    reference_price REAL, notes TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id,name));
  CREATE TABLE IF NOT EXISTS branch_days(id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL, branch_id INTEGER NOT NULL REFERENCES branches(id),
    date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'not_started' CHECK(status IN ('not_started','receiving','ready','closed')),
    opened_by INTEGER, opened_at TEXT, closed_by INTEGER, closed_at TEXT, note TEXT, created_at TEXT NOT NULL,
    UNIQUE(branch_id,date));
  CREATE TABLE IF NOT EXISTS day_lines(id INTEGER PRIMARY KEY, day_id INTEGER NOT NULL REFERENCES branch_days(id),
    product_id INTEGER NOT NULL REFERENCES products(id), carryover REAL NOT NULL DEFAULT 0,
    received REAL NOT NULL DEFAULT 0, received_source TEXT, received_at TEXT, received_note TEXT,
    closing_remaining REAL, waste_damaged REAL NOT NULL DEFAULT 0, waste_broken REAL NOT NULL DEFAULT 0,
    waste_burnt REAL NOT NULL DEFAULT 0, waste_unfit REAL NOT NULL DEFAULT 0, waste_internal REAL NOT NULL DEFAULT 0,
    waste_adjustment REAL NOT NULL DEFAULT 0, adjustment_reason TEXT, entered_by INTEGER, updated_at TEXT NOT NULL,
    UNIQUE(day_id,product_id));
  CREATE TABLE IF NOT EXISTS transfers(id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, org_id INTEGER NOT NULL,
    from_branch_id INTEGER NOT NULL REFERENCES branches(id), to_branch_id INTEGER NOT NULL REFERENCES branches(id),
    product_id INTEGER NOT NULL REFERENCES products(id), qty_sent REAL NOT NULL, qty_received REAL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','cancelled')),
    sent_by INTEGER, sent_at TEXT NOT NULL, sent_date TEXT NOT NULL, confirmed_by INTEGER, confirmed_at TEXT,
    received_date TEXT, note TEXT, idempotency_key TEXT UNIQUE);
  -- Attachment bytes live IN the database (BLOB here, BYTEA on Postgres):
  -- the local disk is not durable on Vercel. path column is legacy metadata only.
  CREATE TABLE IF NOT EXISTS attachments(id INTEGER PRIMARY KEY, day_id INTEGER NOT NULL REFERENCES branch_days(id),
    filename TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, path TEXT, data BLOB,
    uploaded_by INTEGER, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS day_corrections(id INTEGER PRIMARY KEY, day_id INTEGER NOT NULL REFERENCES branch_days(id),
    line_id INTEGER NOT NULL REFERENCES day_lines(id), field TEXT NOT NULL, old_value REAL, new_value REAL,
    reason TEXT NOT NULL, user_id INTEGER NOT NULL, created_at TEXT NOT NULL);

  CREATE TABLE IF NOT EXISTS settings(org_id INTEGER NOT NULL,key TEXT NOT NULL,value TEXT,PRIMARY KEY(org_id,key));
  CREATE TABLE IF NOT EXISTS alerts(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,branch_id INTEGER,kind TEXT NOT NULL,level INTEGER NOT NULL DEFAULT 1,title TEXT NOT NULL,details TEXT,dedupe_key TEXT UNIQUE NOT NULL,status TEXT NOT NULL DEFAULT 'open',created_at TEXT NOT NULL,acked_by INTEGER,acked_at TEXT);
  CREATE TABLE IF NOT EXISTS orders(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,branch_id INTEGER NOT NULL REFERENCES branches(id),code TEXT UNIQUE NOT NULL,channel TEXT NOT NULL DEFAULT 'store',customer_name TEXT NOT NULL,customer_phone TEXT NOT NULL,customer_address TEXT,note TEXT,status TEXT NOT NULL DEFAULT 'new',courier_id INTEGER REFERENCES users(id),total_sar REAL,total_complete INTEGER NOT NULL DEFAULT 0,payment_status TEXT NOT NULL DEFAULT 'unpaid',tracking_token TEXT NOT NULL,delivery_code TEXT NOT NULL,created_by INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,delivered_at TEXT);
  CREATE TABLE IF NOT EXISTS order_items(id INTEGER PRIMARY KEY,order_id INTEGER NOT NULL REFERENCES orders(id),product_id INTEGER NOT NULL REFERENCES products(id),product_name TEXT NOT NULL,unit TEXT NOT NULL,qty REAL NOT NULL,unit_price REAL);
  CREATE TABLE IF NOT EXISTS order_events(id INTEGER PRIMARY KEY,order_id INTEGER NOT NULL REFERENCES orders(id),actor_id INTEGER,actor_label TEXT,from_status TEXT,to_status TEXT NOT NULL,note TEXT,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS forecast_decisions(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,branch_id INTEGER NOT NULL,product_id INTEGER NOT NULL,target_date TEXT NOT NULL,suggested_qty REAL,approved_qty REAL NOT NULL,decided_by INTEGER,created_at TEXT NOT NULL,UNIQUE(branch_id,product_id,target_date));
  CREATE TABLE IF NOT EXISTS whatsapp_messages(id INTEGER PRIMARY KEY,org_id INTEGER,direction TEXT NOT NULL,phone TEXT,body TEXT,status TEXT NOT NULL,provider_id TEXT,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS coupons(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,code TEXT NOT NULL,name TEXT,kind TEXT NOT NULL CHECK(kind IN ('percent','fixed','free_delivery')),value REAL NOT NULL DEFAULT 0,min_subtotal REAL NOT NULL DEFAULT 0,max_uses INTEGER,used_count INTEGER NOT NULL DEFAULT 0,per_phone_limit INTEGER,starts_at TEXT,expires_at TEXT,active INTEGER NOT NULL DEFAULT 1,created_by INTEGER,created_at TEXT NOT NULL,UNIQUE(org_id,code));
  CREATE TABLE IF NOT EXISTS customers(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,phone TEXT NOT NULL,name TEXT,points_balance INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,home_branch_id INTEGER,city TEXT,source TEXT,consent_source TEXT,consent_at TEXT,UNIQUE(org_id,phone));
  CREATE TABLE IF NOT EXISTS customer_addresses(id INTEGER PRIMARY KEY,customer_id INTEGER NOT NULL REFERENCES customers(id),label TEXT NOT NULL DEFAULT 'المنزل',address TEXT NOT NULL,zone TEXT,created_at TEXT NOT NULL,UNIQUE(customer_id,label,address));
  CREATE TABLE IF NOT EXISTS loyalty_ledger(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,customer_id INTEGER NOT NULL REFERENCES customers(id),order_id INTEGER,kind TEXT NOT NULL,points INTEGER NOT NULL,note TEXT,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS order_feedback(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id),branch_id INTEGER NOT NULL,courier_id INTEGER,rating INTEGER CHECK(rating BETWEEN 1 AND 5),complaint TEXT,status TEXT NOT NULL DEFAULT 'open',created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS delivery_proofs(id INTEGER PRIMARY KEY,order_id INTEGER NOT NULL REFERENCES orders(id),courier_id INTEGER,kind TEXT NOT NULL,filename TEXT,mime TEXT,data BLOB,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS smart_proposals(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,branch_id INTEGER,kind TEXT NOT NULL,title TEXT NOT NULL,payload_json TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','executed')),result_json TEXT,created_by INTEGER,decided_by INTEGER,created_at TEXT NOT NULL,decided_at TEXT);
  CREATE TABLE IF NOT EXISTS prep_orders(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,target_date TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','approved')),note TEXT,created_by INTEGER,approved_by INTEGER,created_at TEXT NOT NULL,approved_at TEXT,UNIQUE(org_id,target_date));
  CREATE TABLE IF NOT EXISTS prep_order_lines(id INTEGER PRIMARY KEY,prep_order_id INTEGER NOT NULL REFERENCES prep_orders(id),branch_id INTEGER NOT NULL,product_id INTEGER NOT NULL,suggested_qty REAL,approved_qty REAL,basis_json TEXT,UNIQUE(prep_order_id,branch_id,product_id));
  CREATE TABLE IF NOT EXISTS product_costs(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,product_id INTEGER NOT NULL,unit_cost REAL NOT NULL,packaging_cost REAL NOT NULL DEFAULT 0,updated_by INTEGER,updated_at TEXT NOT NULL,UNIQUE(org_id,product_id));
  CREATE TABLE IF NOT EXISTS photo_reviews(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,branch_id INTEGER,kind TEXT NOT NULL,attachment_id INTEGER,delivery_proof_id INTEGER,order_id INTEGER,checklist_json TEXT NOT NULL,auto_flags_json TEXT,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','needs_review','approved','rejected')),reviewer_id INTEGER,review_note TEXT,created_by INTEGER,created_at TEXT NOT NULL,reviewed_at TEXT);

  CREATE TABLE IF NOT EXISTS pos_sales(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,branch_id INTEGER NOT NULL REFERENCES branches(id),code TEXT UNIQUE NOT NULL,sale_date TEXT NOT NULL,payment_method TEXT NOT NULL CHECK(payment_method IN ('cash','card','on_pickup')),total_sar REAL NOT NULL,tendered_sar REAL,change_sar REAL,customer_name TEXT,customer_phone TEXT,note TEXT,created_by INTEGER,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS pos_sale_items(id INTEGER PRIMARY KEY,sale_id INTEGER NOT NULL REFERENCES pos_sales(id),product_id INTEGER NOT NULL REFERENCES products(id),product_name TEXT NOT NULL,unit TEXT NOT NULL,qty REAL NOT NULL,unit_price REAL NOT NULL);
  CREATE TABLE IF NOT EXISTS factory_orders(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,branch_id INTEGER NOT NULL REFERENCES branches(id),code TEXT UNIQUE NOT NULL,status TEXT NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','preparing','dispatched','received','cancelled')),note TEXT,needed_date TEXT,created_by INTEGER,received_date TEXT,received_by INTEGER,received_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS factory_order_items(id INTEGER PRIMARY KEY,factory_order_id INTEGER NOT NULL REFERENCES factory_orders(id),product_id INTEGER NOT NULL REFERENCES products(id),product_name TEXT NOT NULL,unit TEXT NOT NULL,qty_requested REAL NOT NULL,qty_received REAL);
  CREATE TABLE IF NOT EXISTS export_runs(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,format TEXT NOT NULL,period_from TEXT,period_to TEXT,rows_count INTEGER NOT NULL DEFAULT 0,created_by INTEGER,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS courier_profiles(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,user_id INTEGER REFERENCES users(id),name TEXT NOT NULL,phone TEXT NOT NULL,zone TEXT,branch_ids_json TEXT NOT NULL DEFAULT '[]',active INTEGER NOT NULL DEFAULT 1,status TEXT NOT NULL DEFAULT 'available',max_active INTEGER NOT NULL DEFAULT 5,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,phone));
  CREATE TABLE IF NOT EXISTS ai_executions(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,kind TEXT NOT NULL,payload_json TEXT,result_json TEXT,rollback_json TEXT,status TEXT NOT NULL DEFAULT 'executed',reason TEXT,source TEXT,created_by INTEGER,created_at TEXT NOT NULL,rolled_back_at TEXT);
  CREATE TABLE IF NOT EXISTS notifications(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,user_id INTEGER,branch_id INTEGER,order_id INTEGER,kind TEXT NOT NULL,title TEXT NOT NULL,body TEXT,status TEXT NOT NULL DEFAULT 'open',dedupe_key TEXT UNIQUE,created_at TEXT NOT NULL,acked_at TEXT);
  CREATE TABLE IF NOT EXISTS courier_shifts(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,courier_id INTEGER NOT NULL REFERENCES users(id),started_at TEXT NOT NULL,ended_at TEXT,start_status TEXT,end_note TEXT);
  CREATE TABLE IF NOT EXISTS courier_actions(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,courier_id INTEGER NOT NULL,client_key TEXT NOT NULL,kind TEXT NOT NULL,order_id INTEGER,result_json TEXT,created_at TEXT NOT NULL,UNIQUE(courier_id,client_key));
  CREATE TABLE IF NOT EXISTS push_vapid_keys(org_id INTEGER PRIMARY KEY,public_key TEXT NOT NULL,private_key TEXT NOT NULL,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS push_subscriptions(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,user_id INTEGER NOT NULL REFERENCES users(id),endpoint TEXT UNIQUE NOT NULL,p256dh TEXT NOT NULL,auth TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS restaurant_drafts(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,created_by INTEGER,brief TEXT NOT NULL,draft_json TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','created')),created_org_id INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);

  CREATE TABLE IF NOT EXISTS org_subscriptions(org_id INTEGER PRIMARY KEY REFERENCES organizations(id),plan_code TEXT NOT NULL DEFAULT 'starter',status TEXT NOT NULL DEFAULT 'trial' CHECK(status IN ('trial','active','past_due','cancelled')),trial_ends_at TEXT,current_period_end TEXT,limits_json TEXT NOT NULL DEFAULT '{}',created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS subscription_invoices(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL REFERENCES organizations(id),code TEXT UNIQUE NOT NULL,plan_code TEXT NOT NULL,amount_sar REAL NOT NULL,status TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed','issued','paid','void')),period_from TEXT,period_to TEXT,due_at TEXT,created_by INTEGER,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS menu_imports(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,created_by INTEGER,source_type TEXT NOT NULL,filename TEXT,status TEXT NOT NULL DEFAULT 'preview',rows_json TEXT NOT NULL DEFAULT '[]',missing_json TEXT NOT NULL DEFAULT '[]',note TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS payment_attempts(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,order_id INTEGER REFERENCES orders(id),provider TEXT NOT NULL,method TEXT NOT NULL,amount_sar REAL NOT NULL,status TEXT NOT NULL DEFAULT 'created',provider_ref TEXT,checkout_url TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS whatsapp_templates(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,template_key TEXT NOT NULL,name TEXT NOT NULL,category TEXT NOT NULL DEFAULT 'utility',language TEXT NOT NULL DEFAULT 'ar',body TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','ready_for_meta','approved','rejected')),monthly_limit INTEGER NOT NULL DEFAULT 100,cost_per_message_sar REAL,created_by INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,template_key));
  CREATE TABLE IF NOT EXISTS owner_reports(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,report_date TEXT NOT NULL,body TEXT NOT NULL,metrics_json TEXT NOT NULL,created_by INTEGER,created_at TEXT NOT NULL,UNIQUE(org_id,report_date));
  CREATE TABLE IF NOT EXISTS platform_jobs(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,kind TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'completed',details_json TEXT,content TEXT,created_by INTEGER,created_at TEXT NOT NULL,finished_at TEXT);

  CREATE TABLE IF NOT EXISTS conversation_sessions(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,channel TEXT NOT NULL,phone TEXT NOT NULL,branch_id INTEGER,customer_name TEXT,customer_address TEXT,fulfillment TEXT NOT NULL DEFAULT 'pickup',cart_json TEXT NOT NULL DEFAULT '[]',state TEXT NOT NULL DEFAULT 'building',transcript TEXT,last_reply TEXT,order_id INTEGER,misses INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,channel,phone));
  CREATE TABLE IF NOT EXISTS voice_calls(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,provider TEXT,external_id TEXT,phone TEXT,status TEXT NOT NULL DEFAULT 'simulated',transcript TEXT,summary TEXT,handoff_reason TEXT,order_id INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS kds_tickets(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,order_id INTEGER NOT NULL UNIQUE,branch_id INTEGER NOT NULL,station TEXT NOT NULL DEFAULT 'المطبخ',priority INTEGER NOT NULL DEFAULT 50,status TEXT NOT NULL DEFAULT 'queued',due_at TEXT,started_at TEXT,ready_at TEXT,assigned_user_id INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ingredients(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,name TEXT NOT NULL,unit TEXT NOT NULL DEFAULT 'كجم',unit_cost REAL,supplier TEXT,active INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,name));
  CREATE TABLE IF NOT EXISTS recipe_lines(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,product_id INTEGER NOT NULL,ingredient_id INTEGER NOT NULL,qty REAL NOT NULL,waste_pct REAL NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,product_id,ingredient_id));
  CREATE TABLE IF NOT EXISTS ingredient_stock(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,branch_id INTEGER NOT NULL,ingredient_id INTEGER NOT NULL,qty REAL NOT NULL DEFAULT 0,reorder_point REAL NOT NULL DEFAULT 0,updated_at TEXT NOT NULL,UNIQUE(org_id,branch_id,ingredient_id));
  CREATE TABLE IF NOT EXISTS ingredient_moves(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,branch_id INTEGER NOT NULL,ingredient_id INTEGER NOT NULL,qty_delta REAL NOT NULL,kind TEXT NOT NULL,source_type TEXT,source_id INTEGER,note TEXT,created_by INTEGER,created_at TEXT NOT NULL,UNIQUE(org_id,source_type,source_id,branch_id,ingredient_id,kind));
  CREATE TABLE IF NOT EXISTS purchase_orders(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,branch_id INTEGER,supplier TEXT,status TEXT NOT NULL DEFAULT 'proposed',lines_json TEXT NOT NULL DEFAULT '[]',total_sar REAL,note TEXT,created_by INTEGER,approved_by INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS supplier_invoices(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,branch_id INTEGER,supplier TEXT,invoice_no TEXT,status TEXT NOT NULL DEFAULT 'draft',source_type TEXT NOT NULL,rows_json TEXT NOT NULL DEFAULT '[]',missing_json TEXT NOT NULL DEFAULT '[]',note TEXT,created_by INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS labor_shifts(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,branch_id INTEGER NOT NULL,user_id INTEGER,staff_name TEXT NOT NULL,role_label TEXT,shift_date TEXT NOT NULL,start_time TEXT NOT NULL,end_time TEXT NOT NULL,hourly_cost REAL,status TEXT NOT NULL DEFAULT 'draft',basis_json TEXT,created_by INTEGER,approved_by INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS attendance(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,shift_id INTEGER,user_id INTEGER,staff_name TEXT,clock_in_at TEXT,clock_out_at TEXT,note TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS api_keys(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,name TEXT NOT NULL,prefix TEXT NOT NULL,key_hash TEXT UNIQUE NOT NULL,scopes_json TEXT NOT NULL DEFAULT '[]',active INTEGER NOT NULL DEFAULT 1,last_used_at TEXT,created_by INTEGER,created_at TEXT NOT NULL,revoked_at TEXT);
  CREATE TABLE IF NOT EXISTS dynamic_offers(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,product_id INTEGER,title TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'percent',discount_value REAL NOT NULL,base_price REAL,proposed_price REAL,reason TEXT,status TEXT NOT NULL DEFAULT 'proposed',coupon_id INTEGER,starts_at TEXT,expires_at TEXT,created_by INTEGER,approved_by INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS abandoned_carts(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,branch_id INTEGER,phone TEXT NOT NULL,customer_name TEXT,source TEXT NOT NULL DEFAULT 'store',items_json TEXT NOT NULL DEFAULT '[]',total_sar REAL,consent INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT 'open',reminded_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS customer_reviews(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,customer_id INTEGER,order_id INTEGER,source TEXT NOT NULL DEFAULT 'store',rating INTEGER,body TEXT,status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS integrations(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,kind TEXT NOT NULL,provider TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'inactive',config_json TEXT NOT NULL DEFAULT '{}',last_sync_at TEXT,note TEXT,created_by INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,kind,provider));
  CREATE TABLE IF NOT EXISTS integration_events(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,kind TEXT NOT NULL,provider TEXT NOT NULL,external_id TEXT,status TEXT NOT NULL,payload_json TEXT,result_json TEXT,created_at TEXT NOT NULL,UNIQUE(org_id,provider,external_id,kind));
  CREATE TABLE IF NOT EXISTS trial_clients(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL REFERENCES organizations(id),restaurant_name TEXT NOT NULL,activity TEXT,city TEXT,contact_name TEXT,contact_phone TEXT,contact_email TEXT,plan_code TEXT NOT NULL DEFAULT 'growth',plan_price_sar REAL NOT NULL DEFAULT 299,stage TEXT NOT NULL DEFAULT 'lead' CHECK(stage IN ('lead','contacted','demo','trial_active','trial_ending','converted','lost')),payment_blocker TEXT NOT NULL DEFAULT 'none' CHECK(payment_blocker IN ('none','price','no_payment_method','needs_invoice','needs_approval','timing','no_response','other')),note TEXT,trial_start_date TEXT,trial_ends_at TEXT,next_followup_at TEXT,created_by INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS trial_followups(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL REFERENCES organizations(id),trial_client_id INTEGER NOT NULL REFERENCES trial_clients(id),note TEXT NOT NULL,stage_after TEXT,payment_blocker TEXT,next_followup_at TEXT,created_by INTEGER,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS product_images(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL REFERENCES organizations(id),product_id INTEGER NOT NULL REFERENCES products(id),mime TEXT NOT NULL,filename TEXT NOT NULL,size INTEGER NOT NULL,data BLOB NOT NULL,created_by INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,product_id));
  CREATE INDEX IF NOT EXISTS idx_trial_clients_org_followup ON trial_clients(org_id,next_followup_at);
  CREATE INDEX IF NOT EXISTS idx_trial_followups_client ON trial_followups(trial_client_id,id);
  CREATE INDEX IF NOT EXISTS idx_product_images_org ON product_images(org_id,product_id);
  CREATE TABLE IF NOT EXISTS product_videos(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL REFERENCES organizations(id),product_id INTEGER NOT NULL REFERENCES products(id),mime TEXT NOT NULL,filename TEXT NOT NULL,size INTEGER NOT NULL,data BLOB NOT NULL,created_by INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,product_id));

  CREATE TABLE IF NOT EXISTS marketing_campaigns(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,branch_id INTEGER,city TEXT,product_id INTEGER,title TEXT NOT NULL,channel TEXT NOT NULL DEFAULT 'whatsapp' CHECK(channel IN ('whatsapp','instagram','store','sms')),audience TEXT NOT NULL DEFAULT 'all_consented',goal TEXT,budget_sar REAL,spent_sar REAL NOT NULL DEFAULT 0,message TEXT,coupon_code TEXT,coupon_kind TEXT,coupon_value REAL,coupon_min_subtotal REAL NOT NULL DEFAULT 0,coupon_max_uses INTEGER,max_messages INTEGER NOT NULL DEFAULT 100,sent_count INTEGER NOT NULL DEFAULT 0,scheduled_at TEXT,ends_at TEXT,status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','approved','scheduled','running','paused','completed','cancelled')),baseline_json TEXT,created_by INTEGER,approved_by INTEGER,approved_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS marketing_automations(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,branch_id INTEGER,trigger_key TEXT NOT NULL,title TEXT NOT NULL,channel TEXT NOT NULL DEFAULT 'whatsapp',audience TEXT NOT NULL DEFAULT 'all_consented',message TEXT NOT NULL,coupon_code TEXT,delay_days INTEGER NOT NULL DEFAULT 0,inactivity_days INTEGER NOT NULL DEFAULT 30,max_per_customer INTEGER NOT NULL DEFAULT 3,cooldown_days INTEGER NOT NULL DEFAULT 14,monthly_limit INTEGER NOT NULL DEFAULT 200,cost_per_message_sar REAL,status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','active','paused')),last_run_at TEXT,created_by INTEGER,approved_by INTEGER,approved_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS marketing_messages(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,campaign_id INTEGER,automation_id INTEGER,customer_id INTEGER,phone TEXT NOT NULL,channel TEXT NOT NULL,body TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'queued',dedupe_key TEXT UNIQUE NOT NULL,cost_sar REAL,created_at TEXT NOT NULL,sent_at TEXT);
  CREATE TABLE IF NOT EXISTS marketing_optouts(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,phone TEXT NOT NULL,channel TEXT NOT NULL DEFAULT 'all',reason TEXT,created_at TEXT NOT NULL,UNIQUE(org_id,phone,channel));
  CREATE INDEX IF NOT EXISTS idx_marketing_campaigns_org ON marketing_campaigns(org_id,status);
  CREATE INDEX IF NOT EXISTS idx_marketing_messages_org ON marketing_messages(org_id,created_at);
  CREATE INDEX IF NOT EXISTS idx_orders_branch_status ON orders(branch_id,status,created_at);
  CREATE INDEX IF NOT EXISTS idx_orders_org_created ON orders(org_id,created_at);
  CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
  CREATE INDEX IF NOT EXISTS idx_transfers_to ON transfers(to_branch_id,received_date);
  CREATE INDEX IF NOT EXISTS idx_transfers_from ON transfers(from_branch_id,sent_date);
  CREATE TABLE IF NOT EXISTS store_incentive_events(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,incentive_key TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('view','click','dismiss','order','coupon')),order_code TEXT,coupon_code TEXT,created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_incentive_events_org ON store_incentive_events(org_id,incentive_key,kind);
  CREATE TABLE IF NOT EXISTS store_incentive_events(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,incentive_key TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('view','click','dismiss','order','coupon')),order_code TEXT,coupon_code TEXT,created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_incentive_events_org ON store_incentive_events(org_id,incentive_key,kind);
  CREATE TABLE IF NOT EXISTS store_push_subscriptions(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,phone TEXT NOT NULL,order_code TEXT,endpoint TEXT UNIQUE NOT NULL,p256dh TEXT NOT NULL,auth TEXT NOT NULL,consent_order_status BIGINT NOT NULL DEFAULT 1,consent_marketing BIGINT NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS store_push_subscriptions(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,phone TEXT NOT NULL,order_code TEXT,endpoint TEXT UNIQUE NOT NULL,p256dh TEXT NOT NULL,auth TEXT NOT NULL,consent_order_status INTEGER NOT NULL DEFAULT 1,consent_marketing INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS owner_goals(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,branch_id INTEGER NOT NULL,period TEXT NOT NULL CHECK(period IN ('daily','weekly')),metric TEXT NOT NULL,target REAL NOT NULL,created_by INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,branch_id,period,metric));
  CREATE TABLE IF NOT EXISTS store_funnel_events(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,event TEXT NOT NULL CHECK(event IN ('visit','cart','checkout_start','order','cancelled','cart_abandoned')),session_hash TEXT,branch_id INTEGER,reason TEXT,cart_value REAL,items_count INTEGER,order_code TEXT,created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_store_funnel_org ON store_funnel_events(org_id,event,created_at);
  CREATE TABLE IF NOT EXISTS owner_decisions(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,kind TEXT NOT NULL,ref_id INTEGER,title TEXT NOT NULL,decision TEXT NOT NULL,result_json TEXT,before_json TEXT,decided_by INTEGER,created_at TEXT NOT NULL);

  CREATE TABLE IF NOT EXISTS day_financials(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,branch_id INTEGER NOT NULL,day_id INTEGER NOT NULL UNIQUE,date TEXT NOT NULL,cash_sales REAL NOT NULL DEFAULT 0,card_sales REAL NOT NULL DEFAULT 0,other_sales REAL NOT NULL DEFAULT 0,variance_note TEXT,report_text TEXT,owner_notified_at TEXT,whatsapp_status TEXT,whatsapp_link TEXT,entered_by INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS day_expenses(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,branch_id INTEGER NOT NULL,day_id INTEGER NOT NULL,date TEXT NOT NULL,category TEXT NOT NULL,amount REAL NOT NULL,reason TEXT NOT NULL,payment_method TEXT NOT NULL DEFAULT 'cash',source_type TEXT,source_id INTEGER,receipt_filename TEXT,receipt_mime TEXT,receipt_data BLOB,created_by INTEGER,created_at TEXT NOT NULL,UNIQUE(org_id,source_type,source_id));
  CREATE TABLE IF NOT EXISTS labs(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,lab_key TEXT NOT NULL,name_ar TEXT NOT NULL,city TEXT,active INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,lab_key));
  CREATE TABLE IF NOT EXISTS user_labs(org_id INTEGER NOT NULL,user_id INTEGER NOT NULL,lab_key TEXT NOT NULL,PRIMARY KEY(user_id,lab_key));
  CREATE TABLE IF NOT EXISTS lab_production(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,lab_key TEXT NOT NULL,date TEXT NOT NULL,product_id INTEGER NOT NULL,qty_produced REAL NOT NULL DEFAULT 0,note TEXT,entered_by INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,lab_key,date,product_id));
  CREATE TABLE IF NOT EXISTS suppliers(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,name TEXT NOT NULL,phone TEXT,note TEXT,active INTEGER NOT NULL DEFAULT 1,created_by INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,name));
  CREATE TABLE IF NOT EXISTS purchase_order_items(id INTEGER PRIMARY KEY,purchase_order_id INTEGER NOT NULL,ingredient_id INTEGER,ingredient_name TEXT NOT NULL,unit TEXT NOT NULL DEFAULT 'كجم',qty_ordered REAL NOT NULL,unit_price REAL NOT NULL DEFAULT 0,qty_received REAL NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS purchase_receipts(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,purchase_order_id INTEGER NOT NULL,branch_id INTEGER,lab_key TEXT,invoice_no TEXT,total_sar REAL,note TEXT,received_by INTEGER,received_at TEXT NOT NULL,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS purchase_receipt_items(id INTEGER PRIMARY KEY,receipt_id INTEGER NOT NULL,purchase_order_item_id INTEGER NOT NULL,ingredient_id INTEGER,ingredient_name TEXT NOT NULL,unit TEXT NOT NULL,qty_received REAL NOT NULL,unit_price REAL NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS material_stock(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,location_key TEXT NOT NULL,branch_id INTEGER,lab_key TEXT,ingredient_id INTEGER NOT NULL,qty REAL NOT NULL DEFAULT 0,reorder_point REAL NOT NULL DEFAULT 0,updated_at TEXT NOT NULL,UNIQUE(org_id,location_key,ingredient_id));
  CREATE TABLE IF NOT EXISTS material_moves(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,location_key TEXT NOT NULL,branch_id INTEGER,lab_key TEXT,ingredient_id INTEGER NOT NULL,qty_delta REAL NOT NULL,kind TEXT NOT NULL,source_type TEXT,source_id INTEGER,note TEXT,created_by INTEGER,created_at TEXT NOT NULL,UNIQUE(org_id,source_type,source_id,location_key,ingredient_id,kind));
  CREATE INDEX IF NOT EXISTS idx_day_financials_branch_date ON day_financials(branch_id,date);
  CREATE INDEX IF NOT EXISTS idx_day_expenses_branch_date ON day_expenses(branch_id,date);
  CREATE INDEX IF NOT EXISTS idx_factory_lab_date ON factory_orders(org_id,needed_date);
  CREATE INDEX IF NOT EXISTS idx_purchase_org_status ON purchase_orders(org_id,status);
`;

function migrateSqlite(raw) {
  raw.exec(SQLITE_SCHEMA);
  // Columns added after first release, for pre-existing local databases.
  const cols = t => raw.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name);
  if (!cols('products').includes('reference_price')) raw.exec('ALTER TABLE products ADD COLUMN reference_price REAL');
  if (!cols('products').includes('notes')) raw.exec('ALTER TABLE products ADD COLUMN notes TEXT');
  if (!cols('attachments').includes('data')) raw.exec('ALTER TABLE attachments ADD COLUMN data BLOB');
  if (!cols('products').includes('waste_limit_pct')) raw.exec('ALTER TABLE products ADD COLUMN waste_limit_pct REAL');
  if (!cols('products').includes('barcode')) raw.exec('ALTER TABLE products ADD COLUMN barcode TEXT');
  if (!cols('products').includes('min_qty')) raw.exec('ALTER TABLE products ADD COLUMN min_qty REAL');
  if (!cols('users').includes('phone')) raw.exec('ALTER TABLE users ADD COLUMN phone TEXT');
  const userCols={active_org_id:'INTEGER',active:"INTEGER NOT NULL DEFAULT 1",courier_status:"TEXT NOT NULL DEFAULT 'available'",courier_max_active:"INTEGER NOT NULL DEFAULT 3",courier_zone:'TEXT',location_sharing:"INTEGER NOT NULL DEFAULT 0",location_lat:'REAL',location_lng:'REAL',location_accuracy:'REAL',location_updated_at:'TEXT',location_order_id:'INTEGER',must_change_password:"INTEGER NOT NULL DEFAULT 0"};
  for (const [c,t] of Object.entries(userCols)) if (!cols('users').includes(c)) raw.exec(`ALTER TABLE users ADD COLUMN ${c} ${t}`);
  const orderCols={fulfillment:"TEXT NOT NULL DEFAULT 'pickup'",delivery_zone:'TEXT',delivery_fee:'REAL NOT NULL DEFAULT 0',
    subtotal_sar:'REAL',discount_sar:'REAL NOT NULL DEFAULT 0',coupon_code:'TEXT',scheduled_slot:'TEXT',
    customer_id:'INTEGER',loyalty_redeemed:'INTEGER NOT NULL DEFAULT 0',loyalty_earned:'INTEGER NOT NULL DEFAULT 0',rating_token:'TEXT',customer_neighborhood:'TEXT',payment_method:'TEXT',payment_provider:'TEXT',payment_ref:'TEXT',external_ref:'TEXT',integration_provider:'TEXT',assigned_at:'TEXT',picked_up_at:'TEXT',delivery_failure_reason:'TEXT',delivery_failed_at:'TEXT',rejection_reason:'TEXT',customer_lat:'REAL',customer_lng:'REAL',courier_profile_id:'INTEGER',delivery_fee_reason:'TEXT',delivery_near:'INTEGER',delivery_distance_km:'REAL',delivery_eta_minutes:'REAL',delivery_proximity_source:'TEXT',delivery_needs_confirmation:"INTEGER NOT NULL DEFAULT 0"};
  for (const [c,t] of Object.entries(orderCols)) if (!cols('orders').includes(c)) raw.exec(`ALTER TABLE orders ADD COLUMN ${c} ${t}`);
  const customerCols={home_branch_id:'INTEGER',city:'TEXT',source:'TEXT',consent_source:'TEXT',consent_at:'TEXT',marketing_consent:"INTEGER NOT NULL DEFAULT 0",whatsapp_consent:"INTEGER NOT NULL DEFAULT 0",preferred_channel:'TEXT',tags_json:"TEXT NOT NULL DEFAULT '[]'",last_seen_at:'TEXT',birthday_md:'TEXT',occasion_date:'TEXT',occasion_label:'TEXT'};
  for (const [c,t] of Object.entries(customerCols)) if (!cols('customers').includes(c)) raw.exec(`ALTER TABLE customers ADD COLUMN ${c} ${t}`);
  if (!cols('marketing_campaigns').includes('city')) raw.exec('ALTER TABLE marketing_campaigns ADD COLUMN city TEXT');
  if (!cols('conversation_sessions').includes('delivery_near'))
    raw.exec('ALTER TABLE conversation_sessions ADD COLUMN delivery_near INTEGER');
  const posCols={customer_id:'INTEGER'};
  for (const [c,t] of Object.entries(posCols)) if (!cols('pos_sales').includes(c)) raw.exec(`ALTER TABLE pos_sales ADD COLUMN ${c} ${t}`);
  const extraCols={
    factory_orders:{lab_key:'TEXT',lab_name:'TEXT',production_date:'TEXT',dispatched_at:'TEXT',dispatched_by:'INTEGER',driver_name:'TEXT',receiver_name:'TEXT',dispatch_note:'TEXT'},
    factory_order_items:{qty_dispatched:'REAL'},
    purchase_orders:{code:'TEXT',supplier_id:'INTEGER',lab_key:'TEXT',destination_type:"TEXT NOT NULL DEFAULT 'branch'",destination_label:'TEXT',needed_date:'TEXT',approved_at:'TEXT',ordered_at:'TEXT',received_at:'TEXT',received_by:'INTEGER',invoice_no:'TEXT',payment_status:"TEXT NOT NULL DEFAULT 'unpaid'",paid_at:'TEXT',paid_method:'TEXT'},
    supplier_invoices:{purchase_order_id:'INTEGER',total_sar:'REAL',filename:'TEXT',mime:'TEXT',data:'BLOB',received_by:'INTEGER',received_at:'TEXT'}
  };
  for(const [t,map] of Object.entries(extraCols)) for(const [c,ty] of Object.entries(map))
    if(!cols(t).includes(c)) raw.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${ty}`);
  const usersSql = (raw.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get()||{}).sql||'';
  if (!usersSql.includes("'lab_manager'")) {
    const known=['id','org_id','email','name','role','password_hash','created_at','phone','active_org_id','active','courier_status','courier_max_active','courier_zone','location_sharing','location_lat','location_lng','location_accuracy','location_updated_at','location_order_id','must_change_password'];
    const common=known.filter(c=>cols('users').includes(c));
    raw.exec(`PRAGMA foreign_keys=OFF;
      CREATE TABLE users_new(id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES organizations(id), email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('owner','branch_manager','courier','order_receiver','branch_supervisor','accountant_readonly','lab_manager','purchasing_manager')), password_hash TEXT NOT NULL, created_at TEXT NOT NULL, phone TEXT, active_org_id INTEGER, active INTEGER NOT NULL DEFAULT 1, courier_status TEXT NOT NULL DEFAULT 'available', courier_max_active INTEGER NOT NULL DEFAULT 3, courier_zone TEXT, location_sharing INTEGER NOT NULL DEFAULT 0, location_lat REAL, location_lng REAL, location_accuracy REAL, location_updated_at TEXT, location_order_id INTEGER, must_change_password INTEGER NOT NULL DEFAULT 0);
      INSERT INTO users_new(${common.join(',')}) SELECT ${common.join(',')} FROM users;
      DROP TABLE users; ALTER TABLE users_new RENAME TO users; PRAGMA foreign_keys=ON;`);
  }
}

function createSqliteDb(dbPath) {
  const { DatabaseSync } = require('node:sqlite');
  const p = dbPath || process.env.ADRA_DB || path.join(__dirname, '..', 'data', 'adra.db');
  if (p !== ':memory:') fs.mkdirSync(path.dirname(p), { recursive: true });
  const raw = new DatabaseSync(p);
  raw.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
  migrateSqlite(raw);
  const db = {
    engine: 'sqlite',
    raw, // escape hatch for local backup (VACUUM INTO) only
    ready: async () => db,
    prepare(sql) {
      return {
        get: async (...args) => raw.prepare(sql).get(...bind(args)),
        all: async (...args) => raw.prepare(sql).all(...bind(args)),
        run: async (...args) => {
          const r = raw.prepare(sql).run(...bind(args));
          return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
        },
      };
    },
    exec: async sql => { raw.exec(sql); },
    close: async () => { raw.close(); },
  };
  return db;
}

/* ---------------- Postgres engine (Neon) ---------------- */
// Parallel schema: BIGSERIAL ids, BIGINT foreign keys, DOUBLE PRECISION for
// quantities, BYTEA for attachment bytes.
const POSTGRES_SCHEMA = `
  CREATE TABLE IF NOT EXISTS organizations(id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL, slug TEXT UNIQUE NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS branches(id BIGSERIAL PRIMARY KEY, org_id BIGINT NOT NULL REFERENCES organizations(id), name_ar TEXT NOT NULL, name_en TEXT NOT NULL, city TEXT NOT NULL, slug TEXT NOT NULL, UNIQUE(org_id, slug));
  CREATE TABLE IF NOT EXISTS users(id BIGSERIAL PRIMARY KEY, org_id BIGINT NOT NULL REFERENCES organizations(id), email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('owner','branch_manager','courier','order_receiver','branch_supervisor','accountant_readonly','lab_manager','purchasing_manager')), password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS user_branches(user_id BIGINT NOT NULL REFERENCES users(id), branch_id BIGINT NOT NULL REFERENCES branches(id), PRIMARY KEY(user_id, branch_id));
  CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id), expires_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS imports(id BIGSERIAL PRIMARY KEY, org_id BIGINT NOT NULL, source TEXT NOT NULL, filename TEXT, rows_total BIGINT NOT NULL, rows_inserted BIGINT NOT NULL, rows_duplicate BIGINT NOT NULL, rows_rejected BIGINT NOT NULL, imported_by BIGINT, imported_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sales_orders(id BIGSERIAL PRIMARY KEY, org_id BIGINT NOT NULL, branch_id BIGINT NOT NULL REFERENCES branches(id), external_id TEXT NOT NULL, order_at TEXT NOT NULL, total_sar DOUBLE PRECISION NOT NULL, items_json TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'completed', ready_at TEXT, courier_assigned_at TEXT, source TEXT NOT NULL, import_id BIGINT REFERENCES imports(id), UNIQUE(branch_id, external_id));
  CREATE TABLE IF NOT EXISTS tasks(id BIGSERIAL PRIMARY KEY, org_id BIGINT NOT NULL, branch_id BIGINT, agent TEXT NOT NULL, intent TEXT NOT NULL, status TEXT NOT NULL, input TEXT, output TEXT, error TEXT, created_by BIGINT, created_at TEXT NOT NULL, finished_at TEXT);
  CREATE TABLE IF NOT EXISTS approvals(id BIGSERIAL PRIMARY KEY, org_id BIGINT NOT NULL, branch_id BIGINT, kind TEXT NOT NULL, title TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')), requested_by BIGINT, decided_by BIGINT, created_at TEXT NOT NULL, decided_at TEXT);
  CREATE TABLE IF NOT EXISTS audit_log(id BIGSERIAL PRIMARY KEY, org_id BIGINT, user_id BIGINT, action TEXT NOT NULL, entity TEXT, details TEXT, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS cost_events(id BIGSERIAL PRIMARY KEY, org_id BIGINT NOT NULL, branch_id BIGINT, agent TEXT, task_id BIGINT, kind TEXT NOT NULL CHECK(kind IN ('tokens','voice_seconds','api_calls')), quantity DOUBLE PRECISION NOT NULL DEFAULT 0, cost_sar DOUBLE PRECISION NOT NULL DEFAULT 0, provider TEXT NOT NULL DEFAULT 'local', created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS products(id BIGSERIAL PRIMARY KEY, org_id BIGINT NOT NULL REFERENCES organizations(id),
    name TEXT NOT NULL, unit TEXT NOT NULL DEFAULT 'حبة', category TEXT NOT NULL DEFAULT 'عام',
    sort_order BIGINT NOT NULL DEFAULT 0, active BIGINT NOT NULL DEFAULT 1, created_by BIGINT,
    reference_price DOUBLE PRECISION, notes TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(org_id,name));
  CREATE TABLE IF NOT EXISTS branch_days(id BIGSERIAL PRIMARY KEY, org_id BIGINT NOT NULL, branch_id BIGINT NOT NULL REFERENCES branches(id),
    date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'not_started' CHECK(status IN ('not_started','receiving','ready','closed')),
    opened_by BIGINT, opened_at TEXT, closed_by BIGINT, closed_at TEXT, note TEXT, created_at TEXT NOT NULL,
    UNIQUE(branch_id,date));
  CREATE TABLE IF NOT EXISTS day_lines(id BIGSERIAL PRIMARY KEY, day_id BIGINT NOT NULL REFERENCES branch_days(id),
    product_id BIGINT NOT NULL REFERENCES products(id), carryover DOUBLE PRECISION NOT NULL DEFAULT 0,
    received DOUBLE PRECISION NOT NULL DEFAULT 0, received_source TEXT, received_at TEXT, received_note TEXT,
    closing_remaining DOUBLE PRECISION, waste_damaged DOUBLE PRECISION NOT NULL DEFAULT 0, waste_broken DOUBLE PRECISION NOT NULL DEFAULT 0,
    waste_burnt DOUBLE PRECISION NOT NULL DEFAULT 0, waste_unfit DOUBLE PRECISION NOT NULL DEFAULT 0, waste_internal DOUBLE PRECISION NOT NULL DEFAULT 0,
    waste_adjustment DOUBLE PRECISION NOT NULL DEFAULT 0, adjustment_reason TEXT, entered_by BIGINT, updated_at TEXT NOT NULL,
    UNIQUE(day_id,product_id));
  CREATE TABLE IF NOT EXISTS transfers(id BIGSERIAL PRIMARY KEY, code TEXT UNIQUE NOT NULL, org_id BIGINT NOT NULL,
    from_branch_id BIGINT NOT NULL REFERENCES branches(id), to_branch_id BIGINT NOT NULL REFERENCES branches(id),
    product_id BIGINT NOT NULL REFERENCES products(id), qty_sent DOUBLE PRECISION NOT NULL, qty_received DOUBLE PRECISION,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','cancelled')),
    sent_by BIGINT, sent_at TEXT NOT NULL, sent_date TEXT NOT NULL, confirmed_by BIGINT, confirmed_at TEXT,
    received_date TEXT, note TEXT, idempotency_key TEXT UNIQUE);
  CREATE TABLE IF NOT EXISTS attachments(id BIGSERIAL PRIMARY KEY, day_id BIGINT NOT NULL REFERENCES branch_days(id),
    filename TEXT NOT NULL, mime TEXT NOT NULL, size BIGINT NOT NULL, path TEXT, data BYTEA,
    uploaded_by BIGINT, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS day_corrections(id BIGSERIAL PRIMARY KEY, day_id BIGINT NOT NULL REFERENCES branch_days(id),
    line_id BIGINT NOT NULL REFERENCES day_lines(id), field TEXT NOT NULL, old_value DOUBLE PRECISION, new_value DOUBLE PRECISION,
    reason TEXT NOT NULL, user_id BIGINT NOT NULL, created_at TEXT NOT NULL);
  ALTER TABLE products ADD COLUMN IF NOT EXISTS reference_price DOUBLE PRECISION;
  ALTER TABLE products ADD COLUMN IF NOT EXISTS notes TEXT;
  ALTER TABLE attachments ADD COLUMN IF NOT EXISTS data BYTEA;

  CREATE TABLE IF NOT EXISTS settings(org_id BIGINT NOT NULL,key TEXT NOT NULL,value TEXT,PRIMARY KEY(org_id,key));
  CREATE TABLE IF NOT EXISTS alerts(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,branch_id BIGINT,kind TEXT NOT NULL,level BIGINT NOT NULL DEFAULT 1,title TEXT NOT NULL,details TEXT,dedupe_key TEXT UNIQUE NOT NULL,status TEXT NOT NULL DEFAULT 'open',created_at TEXT NOT NULL,acked_by BIGINT,acked_at TEXT);
  CREATE TABLE IF NOT EXISTS orders(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,branch_id BIGINT NOT NULL REFERENCES branches(id),code TEXT UNIQUE NOT NULL,channel TEXT NOT NULL DEFAULT 'store',customer_name TEXT NOT NULL,customer_phone TEXT NOT NULL,customer_address TEXT,note TEXT,status TEXT NOT NULL DEFAULT 'new',courier_id BIGINT REFERENCES users(id),total_sar DOUBLE PRECISION,total_complete BIGINT NOT NULL DEFAULT 0,payment_status TEXT NOT NULL DEFAULT 'unpaid',tracking_token TEXT NOT NULL,delivery_code TEXT NOT NULL,created_by BIGINT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,delivered_at TEXT);
  CREATE TABLE IF NOT EXISTS order_items(id BIGSERIAL PRIMARY KEY,order_id BIGINT NOT NULL REFERENCES orders(id),product_id BIGINT NOT NULL REFERENCES products(id),product_name TEXT NOT NULL,unit TEXT NOT NULL,qty DOUBLE PRECISION NOT NULL,unit_price DOUBLE PRECISION);
  CREATE TABLE IF NOT EXISTS order_events(id BIGSERIAL PRIMARY KEY,order_id BIGINT NOT NULL REFERENCES orders(id),actor_id BIGINT,actor_label TEXT,from_status TEXT,to_status TEXT NOT NULL,note TEXT,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS forecast_decisions(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,branch_id BIGINT NOT NULL,product_id BIGINT NOT NULL,target_date TEXT NOT NULL,suggested_qty DOUBLE PRECISION,approved_qty DOUBLE PRECISION NOT NULL,decided_by BIGINT,created_at TEXT NOT NULL,UNIQUE(branch_id,product_id,target_date));
  CREATE TABLE IF NOT EXISTS whatsapp_messages(id BIGSERIAL PRIMARY KEY,org_id BIGINT,direction TEXT NOT NULL,phone TEXT,body TEXT,status TEXT NOT NULL,provider_id TEXT,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS coupons(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,code TEXT NOT NULL,name TEXT,kind TEXT NOT NULL CHECK(kind IN ('percent','fixed','free_delivery')),value DOUBLE PRECISION NOT NULL DEFAULT 0,min_subtotal DOUBLE PRECISION NOT NULL DEFAULT 0,max_uses BIGINT,used_count BIGINT NOT NULL DEFAULT 0,per_phone_limit BIGINT,starts_at TEXT,expires_at TEXT,active BIGINT NOT NULL DEFAULT 1,created_by BIGINT,created_at TEXT NOT NULL,UNIQUE(org_id,code));
  CREATE TABLE IF NOT EXISTS customers(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,phone TEXT NOT NULL,name TEXT,points_balance BIGINT NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,home_branch_id BIGINT,city TEXT,source TEXT,consent_source TEXT,consent_at TEXT,UNIQUE(org_id,phone));
  CREATE TABLE IF NOT EXISTS customer_addresses(id BIGSERIAL PRIMARY KEY,customer_id BIGINT NOT NULL REFERENCES customers(id),label TEXT NOT NULL DEFAULT 'المنزل',address TEXT NOT NULL,zone TEXT,created_at TEXT NOT NULL,UNIQUE(customer_id,label,address));
  CREATE TABLE IF NOT EXISTS loyalty_ledger(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,customer_id BIGINT NOT NULL REFERENCES customers(id),order_id BIGINT,kind TEXT NOT NULL,points BIGINT NOT NULL,note TEXT,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS order_feedback(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,order_id BIGINT NOT NULL UNIQUE REFERENCES orders(id),branch_id BIGINT NOT NULL,courier_id BIGINT,rating BIGINT CHECK(rating BETWEEN 1 AND 5),complaint TEXT,status TEXT NOT NULL DEFAULT 'open',created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS delivery_proofs(id BIGSERIAL PRIMARY KEY,order_id BIGINT NOT NULL REFERENCES orders(id),courier_id BIGINT,kind TEXT NOT NULL,filename TEXT,mime TEXT,data BYTEA,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS smart_proposals(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,branch_id BIGINT,kind TEXT NOT NULL,title TEXT NOT NULL,payload_json TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','executed')),result_json TEXT,created_by BIGINT,decided_by BIGINT,created_at TEXT NOT NULL,decided_at TEXT);
  CREATE TABLE IF NOT EXISTS prep_orders(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,target_date TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','approved')),note TEXT,created_by BIGINT,approved_by BIGINT,created_at TEXT NOT NULL,approved_at TEXT,UNIQUE(org_id,target_date));
  CREATE TABLE IF NOT EXISTS prep_order_lines(id BIGSERIAL PRIMARY KEY,prep_order_id BIGINT NOT NULL REFERENCES prep_orders(id),branch_id BIGINT NOT NULL,product_id BIGINT NOT NULL,suggested_qty DOUBLE PRECISION,approved_qty DOUBLE PRECISION,basis_json TEXT,UNIQUE(prep_order_id,branch_id,product_id));
  CREATE TABLE IF NOT EXISTS product_costs(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,product_id BIGINT NOT NULL,unit_cost DOUBLE PRECISION NOT NULL,packaging_cost DOUBLE PRECISION NOT NULL DEFAULT 0,updated_by BIGINT,updated_at TEXT NOT NULL,UNIQUE(org_id,product_id));
  CREATE TABLE IF NOT EXISTS photo_reviews(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,branch_id BIGINT,kind TEXT NOT NULL,attachment_id BIGINT,delivery_proof_id BIGINT,order_id BIGINT,checklist_json TEXT NOT NULL,auto_flags_json TEXT,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','needs_review','approved','rejected')),reviewer_id BIGINT,review_note TEXT,created_by BIGINT,created_at TEXT NOT NULL,reviewed_at TEXT);

  CREATE TABLE IF NOT EXISTS pos_sales(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,branch_id BIGINT NOT NULL REFERENCES branches(id),code TEXT UNIQUE NOT NULL,sale_date TEXT NOT NULL,payment_method TEXT NOT NULL CHECK(payment_method IN ('cash','card','on_pickup')),total_sar DOUBLE PRECISION NOT NULL,tendered_sar DOUBLE PRECISION,change_sar DOUBLE PRECISION,customer_name TEXT,customer_phone TEXT,note TEXT,created_by BIGINT,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS pos_sale_items(id BIGSERIAL PRIMARY KEY,sale_id BIGINT NOT NULL REFERENCES pos_sales(id),product_id BIGINT NOT NULL REFERENCES products(id),product_name TEXT NOT NULL,unit TEXT NOT NULL,qty DOUBLE PRECISION NOT NULL,unit_price DOUBLE PRECISION NOT NULL);
  CREATE TABLE IF NOT EXISTS factory_orders(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,branch_id BIGINT NOT NULL REFERENCES branches(id),code TEXT UNIQUE NOT NULL,status TEXT NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','preparing','dispatched','received','cancelled')),note TEXT,needed_date TEXT,created_by BIGINT,received_date TEXT,received_by BIGINT,received_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS factory_order_items(id BIGSERIAL PRIMARY KEY,factory_order_id BIGINT NOT NULL REFERENCES factory_orders(id),product_id BIGINT NOT NULL REFERENCES products(id),product_name TEXT NOT NULL,unit TEXT NOT NULL,qty_requested DOUBLE PRECISION NOT NULL,qty_received DOUBLE PRECISION);
  CREATE TABLE IF NOT EXISTS export_runs(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,format TEXT NOT NULL,period_from TEXT,period_to TEXT,rows_count BIGINT NOT NULL DEFAULT 0,created_by BIGINT,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS courier_profiles(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,user_id BIGINT REFERENCES users(id),name TEXT NOT NULL,phone TEXT NOT NULL,zone TEXT,branch_ids_json TEXT NOT NULL DEFAULT '[]',active BIGINT NOT NULL DEFAULT 1,status TEXT NOT NULL DEFAULT 'available',max_active BIGINT NOT NULL DEFAULT 5,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,phone));
  CREATE TABLE IF NOT EXISTS ai_executions(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,kind TEXT NOT NULL,payload_json TEXT,result_json TEXT,rollback_json TEXT,status TEXT NOT NULL DEFAULT 'executed',reason TEXT,source TEXT,created_by BIGINT,created_at TEXT NOT NULL,rolled_back_at TEXT);
  CREATE TABLE IF NOT EXISTS notifications(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,user_id BIGINT,branch_id BIGINT,order_id BIGINT,kind TEXT NOT NULL,title TEXT NOT NULL,body TEXT,status TEXT NOT NULL DEFAULT 'open',dedupe_key TEXT UNIQUE,created_at TEXT NOT NULL,acked_at TEXT);
  CREATE TABLE IF NOT EXISTS courier_shifts(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,courier_id BIGINT NOT NULL REFERENCES users(id),started_at TEXT NOT NULL,ended_at TEXT,start_status TEXT,end_note TEXT);
  CREATE TABLE IF NOT EXISTS courier_actions(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,courier_id BIGINT NOT NULL,client_key TEXT NOT NULL,kind TEXT NOT NULL,order_id BIGINT,result_json TEXT,created_at TEXT NOT NULL,UNIQUE(courier_id,client_key));
  CREATE TABLE IF NOT EXISTS push_vapid_keys(org_id BIGINT PRIMARY KEY,public_key TEXT NOT NULL,private_key TEXT NOT NULL,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS push_subscriptions(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,user_id BIGINT NOT NULL REFERENCES users(id),endpoint TEXT UNIQUE NOT NULL,p256dh TEXT NOT NULL,auth TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS restaurant_drafts(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,created_by BIGINT,brief TEXT NOT NULL,draft_json TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','created')),created_org_id BIGINT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);

  CREATE TABLE IF NOT EXISTS org_subscriptions(org_id BIGINT PRIMARY KEY REFERENCES organizations(id),plan_code TEXT NOT NULL DEFAULT 'starter',status TEXT NOT NULL DEFAULT 'trial' CHECK(status IN ('trial','active','past_due','cancelled')),trial_ends_at TEXT,current_period_end TEXT,limits_json TEXT NOT NULL DEFAULT '{}',created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS subscription_invoices(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL REFERENCES organizations(id),code TEXT UNIQUE NOT NULL,plan_code TEXT NOT NULL,amount_sar DOUBLE PRECISION NOT NULL,status TEXT NOT NULL DEFAULT 'proposed' CHECK(status IN ('proposed','issued','paid','void')),period_from TEXT,period_to TEXT,due_at TEXT,created_by BIGINT,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS menu_imports(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,created_by BIGINT,source_type TEXT NOT NULL,filename TEXT,status TEXT NOT NULL DEFAULT 'preview',rows_json TEXT NOT NULL DEFAULT '[]',missing_json TEXT NOT NULL DEFAULT '[]',note TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS payment_attempts(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,order_id BIGINT REFERENCES orders(id),provider TEXT NOT NULL,method TEXT NOT NULL,amount_sar DOUBLE PRECISION NOT NULL,status TEXT NOT NULL DEFAULT 'created',provider_ref TEXT,checkout_url TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS whatsapp_templates(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,template_key TEXT NOT NULL,name TEXT NOT NULL,category TEXT NOT NULL DEFAULT 'utility',language TEXT NOT NULL DEFAULT 'ar',body TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','ready_for_meta','approved','rejected')),monthly_limit BIGINT NOT NULL DEFAULT 100,cost_per_message_sar DOUBLE PRECISION,created_by BIGINT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,template_key));
  CREATE TABLE IF NOT EXISTS owner_reports(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,report_date TEXT NOT NULL,body TEXT NOT NULL,metrics_json TEXT NOT NULL,created_by BIGINT,created_at TEXT NOT NULL,UNIQUE(org_id,report_date));
  CREATE TABLE IF NOT EXISTS platform_jobs(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,kind TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'completed',details_json TEXT,content TEXT,created_by BIGINT,created_at TEXT NOT NULL,finished_at TEXT);

  CREATE TABLE IF NOT EXISTS conversation_sessions(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,channel TEXT NOT NULL,phone TEXT NOT NULL,branch_id BIGINT,customer_name TEXT,customer_address TEXT,fulfillment TEXT NOT NULL DEFAULT 'pickup',cart_json TEXT NOT NULL DEFAULT '[]',state TEXT NOT NULL DEFAULT 'building',transcript TEXT,last_reply TEXT,order_id BIGINT,misses BIGINT NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,channel,phone));
  CREATE TABLE IF NOT EXISTS voice_calls(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,provider TEXT,external_id TEXT,phone TEXT,status TEXT NOT NULL DEFAULT 'simulated',transcript TEXT,summary TEXT,handoff_reason TEXT,order_id BIGINT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS kds_tickets(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,order_id BIGINT NOT NULL UNIQUE,branch_id BIGINT NOT NULL,station TEXT NOT NULL DEFAULT 'المطبخ',priority BIGINT NOT NULL DEFAULT 50,status TEXT NOT NULL DEFAULT 'queued',due_at TEXT,started_at TEXT,ready_at TEXT,assigned_user_id BIGINT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ingredients(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,name TEXT NOT NULL,unit TEXT NOT NULL DEFAULT 'كجم',unit_cost DOUBLE PRECISION,supplier TEXT,active BIGINT NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,name));
  CREATE TABLE IF NOT EXISTS recipe_lines(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,product_id BIGINT NOT NULL,ingredient_id BIGINT NOT NULL,qty DOUBLE PRECISION NOT NULL,waste_pct DOUBLE PRECISION NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,product_id,ingredient_id));
  CREATE TABLE IF NOT EXISTS ingredient_stock(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,branch_id BIGINT NOT NULL,ingredient_id BIGINT NOT NULL,qty DOUBLE PRECISION NOT NULL DEFAULT 0,reorder_point DOUBLE PRECISION NOT NULL DEFAULT 0,updated_at TEXT NOT NULL,UNIQUE(org_id,branch_id,ingredient_id));
  CREATE TABLE IF NOT EXISTS ingredient_moves(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,branch_id BIGINT NOT NULL,ingredient_id BIGINT NOT NULL,qty_delta DOUBLE PRECISION NOT NULL,kind TEXT NOT NULL,source_type TEXT,source_id BIGINT,note TEXT,created_by BIGINT,created_at TEXT NOT NULL,UNIQUE(org_id,source_type,source_id,branch_id,ingredient_id,kind));
  CREATE TABLE IF NOT EXISTS purchase_orders(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,branch_id BIGINT,supplier TEXT,status TEXT NOT NULL DEFAULT 'proposed',lines_json TEXT NOT NULL DEFAULT '[]',total_sar DOUBLE PRECISION,note TEXT,created_by BIGINT,approved_by BIGINT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS supplier_invoices(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,branch_id BIGINT,supplier TEXT,invoice_no TEXT,status TEXT NOT NULL DEFAULT 'draft',source_type TEXT NOT NULL,rows_json TEXT NOT NULL DEFAULT '[]',missing_json TEXT NOT NULL DEFAULT '[]',note TEXT,created_by BIGINT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS labor_shifts(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,branch_id BIGINT NOT NULL,user_id BIGINT,staff_name TEXT NOT NULL,role_label TEXT,shift_date TEXT NOT NULL,start_time TEXT NOT NULL,end_time TEXT NOT NULL,hourly_cost DOUBLE PRECISION,status TEXT NOT NULL DEFAULT 'draft',basis_json TEXT,created_by BIGINT,approved_by BIGINT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS attendance(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,shift_id BIGINT,user_id BIGINT,staff_name TEXT,clock_in_at TEXT,clock_out_at TEXT,note TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS api_keys(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,name TEXT NOT NULL,prefix TEXT NOT NULL,key_hash TEXT UNIQUE NOT NULL,scopes_json TEXT NOT NULL DEFAULT '[]',active BIGINT NOT NULL DEFAULT 1,last_used_at TEXT,created_by BIGINT,created_at TEXT NOT NULL,revoked_at TEXT);
  CREATE TABLE IF NOT EXISTS dynamic_offers(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,product_id BIGINT,title TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'percent',discount_value DOUBLE PRECISION NOT NULL,base_price DOUBLE PRECISION,proposed_price DOUBLE PRECISION,reason TEXT,status TEXT NOT NULL DEFAULT 'proposed',coupon_id BIGINT,starts_at TEXT,expires_at TEXT,created_by BIGINT,approved_by BIGINT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS abandoned_carts(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,branch_id BIGINT,phone TEXT NOT NULL,customer_name TEXT,source TEXT NOT NULL DEFAULT 'store',items_json TEXT NOT NULL DEFAULT '[]',total_sar DOUBLE PRECISION,consent BIGINT NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT 'open',reminded_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS customer_reviews(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,customer_id BIGINT,order_id BIGINT,source TEXT NOT NULL DEFAULT 'store',rating BIGINT,body TEXT,status TEXT NOT NULL DEFAULT 'pending',created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS integrations(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,kind TEXT NOT NULL,provider TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'inactive',config_json TEXT NOT NULL DEFAULT '{}',last_sync_at TEXT,note TEXT,created_by BIGINT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,kind,provider));
  CREATE TABLE IF NOT EXISTS integration_events(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,kind TEXT NOT NULL,provider TEXT NOT NULL,external_id TEXT,status TEXT NOT NULL,payload_json TEXT,result_json TEXT,created_at TEXT NOT NULL,UNIQUE(org_id,provider,external_id,kind));
  CREATE TABLE IF NOT EXISTS trial_clients(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL REFERENCES organizations(id),restaurant_name TEXT NOT NULL,activity TEXT,city TEXT,contact_name TEXT,contact_phone TEXT,contact_email TEXT,plan_code TEXT NOT NULL DEFAULT 'growth',plan_price_sar DOUBLE PRECISION NOT NULL DEFAULT 299,stage TEXT NOT NULL DEFAULT 'lead' CHECK(stage IN ('lead','contacted','demo','trial_active','trial_ending','converted','lost')),payment_blocker TEXT NOT NULL DEFAULT 'none' CHECK(payment_blocker IN ('none','price','no_payment_method','needs_invoice','needs_approval','timing','no_response','other')),note TEXT,trial_start_date TEXT,trial_ends_at TEXT,next_followup_at TEXT,created_by BIGINT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS trial_followups(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL REFERENCES organizations(id),trial_client_id BIGINT NOT NULL REFERENCES trial_clients(id),note TEXT NOT NULL,stage_after TEXT,payment_blocker TEXT,next_followup_at TEXT,created_by BIGINT,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS product_images(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL REFERENCES organizations(id),product_id BIGINT NOT NULL REFERENCES products(id),mime TEXT NOT NULL,filename TEXT NOT NULL,size BIGINT NOT NULL,data BYTEA NOT NULL,created_by BIGINT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,product_id));
  CREATE INDEX IF NOT EXISTS idx_trial_clients_org_followup ON trial_clients(org_id,next_followup_at);
  CREATE INDEX IF NOT EXISTS idx_trial_followups_client ON trial_followups(trial_client_id,id);
  CREATE INDEX IF NOT EXISTS idx_product_images_org ON product_images(org_id,product_id);
  CREATE TABLE IF NOT EXISTS product_videos(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL REFERENCES organizations(id),product_id BIGINT NOT NULL REFERENCES products(id),mime TEXT NOT NULL,filename TEXT NOT NULL,size BIGINT NOT NULL,data BYTEA NOT NULL,created_by BIGINT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,product_id));

  CREATE TABLE IF NOT EXISTS marketing_campaigns(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,branch_id BIGINT,city TEXT,product_id BIGINT,title TEXT NOT NULL,channel TEXT NOT NULL DEFAULT 'whatsapp' CHECK(channel IN ('whatsapp','instagram','store','sms')),audience TEXT NOT NULL DEFAULT 'all_consented',goal TEXT,budget_sar DOUBLE PRECISION,spent_sar DOUBLE PRECISION NOT NULL DEFAULT 0,message TEXT,coupon_code TEXT,coupon_kind TEXT,coupon_value DOUBLE PRECISION,coupon_min_subtotal DOUBLE PRECISION NOT NULL DEFAULT 0,coupon_max_uses BIGINT,max_messages BIGINT NOT NULL DEFAULT 100,sent_count BIGINT NOT NULL DEFAULT 0,scheduled_at TEXT,ends_at TEXT,status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','approved','scheduled','running','paused','completed','cancelled')),baseline_json TEXT,created_by BIGINT,approved_by BIGINT,approved_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS marketing_automations(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,branch_id BIGINT,trigger_key TEXT NOT NULL,title TEXT NOT NULL,channel TEXT NOT NULL DEFAULT 'whatsapp',audience TEXT NOT NULL DEFAULT 'all_consented',message TEXT NOT NULL,coupon_code TEXT,delay_days BIGINT NOT NULL DEFAULT 0,inactivity_days BIGINT NOT NULL DEFAULT 30,max_per_customer BIGINT NOT NULL DEFAULT 3,cooldown_days BIGINT NOT NULL DEFAULT 14,monthly_limit BIGINT NOT NULL DEFAULT 200,cost_per_message_sar DOUBLE PRECISION,status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','active','paused')),last_run_at TEXT,created_by BIGINT,approved_by BIGINT,approved_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS marketing_messages(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,campaign_id BIGINT,automation_id BIGINT,customer_id BIGINT,phone TEXT NOT NULL,channel TEXT NOT NULL,body TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'queued',dedupe_key TEXT UNIQUE NOT NULL,cost_sar DOUBLE PRECISION,created_at TEXT NOT NULL,sent_at TEXT);
  CREATE TABLE IF NOT EXISTS marketing_optouts(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,phone TEXT NOT NULL,channel TEXT NOT NULL DEFAULT 'all',reason TEXT,created_at TEXT NOT NULL,UNIQUE(org_id,phone,channel));
  CREATE INDEX IF NOT EXISTS idx_marketing_campaigns_org ON marketing_campaigns(org_id,status);
  CREATE INDEX IF NOT EXISTS idx_marketing_messages_org ON marketing_messages(org_id,created_at);
  CREATE INDEX IF NOT EXISTS idx_orders_branch_status ON orders(branch_id,status,created_at);
  CREATE INDEX IF NOT EXISTS idx_orders_org_created ON orders(org_id,created_at);
  CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
  CREATE INDEX IF NOT EXISTS idx_transfers_to ON transfers(to_branch_id,received_date);
  CREATE INDEX IF NOT EXISTS idx_transfers_from ON transfers(from_branch_id,sent_date);

  CREATE TABLE IF NOT EXISTS owner_goals(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,branch_id BIGINT NOT NULL,period TEXT NOT NULL CHECK(period IN ('daily','weekly')),metric TEXT NOT NULL,target DOUBLE PRECISION NOT NULL,created_by BIGINT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,branch_id,period,metric));
  CREATE TABLE IF NOT EXISTS store_funnel_events(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,event TEXT NOT NULL CHECK(event IN ('visit','cart','checkout_start','order','cancelled','cart_abandoned')),session_hash TEXT,branch_id BIGINT,reason TEXT,cart_value DOUBLE PRECISION,items_count BIGINT,order_code TEXT,created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_store_funnel_org ON store_funnel_events(org_id,event,created_at);
  CREATE TABLE IF NOT EXISTS owner_decisions(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,kind TEXT NOT NULL,ref_id BIGINT,title TEXT NOT NULL,decision TEXT NOT NULL,result_json TEXT,before_json TEXT,decided_by BIGINT,created_at TEXT NOT NULL);
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS fulfillment TEXT NOT NULL DEFAULT 'pickup';
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_zone TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_fee DOUBLE PRECISION NOT NULL DEFAULT 0;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS subtotal_sar DOUBLE PRECISION;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_sar DOUBLE PRECISION NOT NULL DEFAULT 0;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS coupon_code TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS scheduled_slot TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_id BIGINT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS loyalty_redeemed BIGINT NOT NULL DEFAULT 0;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS loyalty_earned BIGINT NOT NULL DEFAULT 0;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS rating_token TEXT;

  ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_neighborhood TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS assigned_at TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS picked_up_at TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_failure_reason TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_failed_at TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS rejection_reason TEXT;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS active_org_id BIGINT;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS active BIGINT NOT NULL DEFAULT 1;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BIGINT NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS courier_status TEXT NOT NULL DEFAULT 'available';
  ALTER TABLE users ADD COLUMN IF NOT EXISTS courier_max_active BIGINT NOT NULL DEFAULT 3;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS courier_zone TEXT;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS location_sharing BIGINT NOT NULL DEFAULT 0;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS location_lat DOUBLE PRECISION;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS location_lng DOUBLE PRECISION;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS location_accuracy DOUBLE PRECISION;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS location_updated_at TEXT;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS location_order_id BIGINT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_lat DOUBLE PRECISION;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS customer_lng DOUBLE PRECISION;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS courier_profile_id BIGINT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_fee_reason TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_near BIGINT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_distance_km DOUBLE PRECISION;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_eta_minutes DOUBLE PRECISION;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_proximity_source TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_needs_confirmation BIGINT NOT NULL DEFAULT 0;
  ALTER TABLE conversation_sessions ADD COLUMN IF NOT EXISTS delivery_near BIGINT;
  ALTER TABLE products ADD COLUMN IF NOT EXISTS waste_limit_pct DOUBLE PRECISION;
  ALTER TABLE products ADD COLUMN IF NOT EXISTS barcode TEXT;
  ALTER TABLE products ADD COLUMN IF NOT EXISTS min_qty DOUBLE PRECISION;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_provider TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_ref TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS external_ref TEXT;
  ALTER TABLE orders ADD COLUMN IF NOT EXISTS integration_provider TEXT;
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS marketing_consent BIGINT NOT NULL DEFAULT 0;
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS whatsapp_consent BIGINT NOT NULL DEFAULT 0;
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS preferred_channel TEXT;
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS tags_json TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS last_seen_at TEXT;
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS birthday_md TEXT;
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS occasion_date TEXT;
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS occasion_label TEXT;
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS home_branch_id BIGINT;
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS city TEXT;
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS source TEXT;
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS consent_source TEXT;
  ALTER TABLE customers ADD COLUMN IF NOT EXISTS consent_at TEXT;
  ALTER TABLE marketing_campaigns ADD COLUMN IF NOT EXISTS city TEXT;
  ALTER TABLE pos_sales ADD COLUMN IF NOT EXISTS customer_id BIGINT;

  CREATE TABLE IF NOT EXISTS day_financials(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,branch_id BIGINT NOT NULL,day_id BIGINT NOT NULL UNIQUE,date TEXT NOT NULL,cash_sales DOUBLE PRECISION NOT NULL DEFAULT 0,card_sales DOUBLE PRECISION NOT NULL DEFAULT 0,other_sales DOUBLE PRECISION NOT NULL DEFAULT 0,variance_note TEXT,report_text TEXT,owner_notified_at TEXT,whatsapp_status TEXT,whatsapp_link TEXT,entered_by BIGINT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS day_expenses(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,branch_id BIGINT NOT NULL,day_id BIGINT NOT NULL,date TEXT NOT NULL,category TEXT NOT NULL,amount DOUBLE PRECISION NOT NULL,reason TEXT NOT NULL,payment_method TEXT NOT NULL DEFAULT 'cash',source_type TEXT,source_id BIGINT,receipt_filename TEXT,receipt_mime TEXT,receipt_data BYTEA,created_by BIGINT,created_at TEXT NOT NULL,UNIQUE(org_id,source_type,source_id));
  CREATE TABLE IF NOT EXISTS labs(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,lab_key TEXT NOT NULL,name_ar TEXT NOT NULL,city TEXT,active BIGINT NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,lab_key));
  CREATE TABLE IF NOT EXISTS user_labs(org_id BIGINT NOT NULL,user_id BIGINT NOT NULL,lab_key TEXT NOT NULL,PRIMARY KEY(user_id,lab_key));
  CREATE TABLE IF NOT EXISTS lab_production(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,lab_key TEXT NOT NULL,date TEXT NOT NULL,product_id BIGINT NOT NULL,qty_produced DOUBLE PRECISION NOT NULL DEFAULT 0,note TEXT,entered_by BIGINT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,lab_key,date,product_id));
  CREATE TABLE IF NOT EXISTS suppliers(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,name TEXT NOT NULL,phone TEXT,note TEXT,active BIGINT NOT NULL DEFAULT 1,created_by BIGINT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,name));
  CREATE TABLE IF NOT EXISTS purchase_order_items(id BIGSERIAL PRIMARY KEY,purchase_order_id BIGINT NOT NULL,ingredient_id BIGINT,ingredient_name TEXT NOT NULL,unit TEXT NOT NULL DEFAULT 'كجم',qty_ordered DOUBLE PRECISION NOT NULL,unit_price DOUBLE PRECISION NOT NULL DEFAULT 0,qty_received DOUBLE PRECISION NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS purchase_receipts(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,purchase_order_id BIGINT NOT NULL,branch_id BIGINT,lab_key TEXT,invoice_no TEXT,total_sar DOUBLE PRECISION,note TEXT,received_by BIGINT,received_at TEXT NOT NULL,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS purchase_receipt_items(id BIGSERIAL PRIMARY KEY,receipt_id BIGINT NOT NULL,purchase_order_item_id BIGINT NOT NULL,ingredient_id BIGINT,ingredient_name TEXT NOT NULL,unit TEXT NOT NULL,qty_received DOUBLE PRECISION NOT NULL,unit_price DOUBLE PRECISION NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS material_stock(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,location_key TEXT NOT NULL,branch_id BIGINT,lab_key TEXT,ingredient_id BIGINT NOT NULL,qty DOUBLE PRECISION NOT NULL DEFAULT 0,reorder_point DOUBLE PRECISION NOT NULL DEFAULT 0,updated_at TEXT NOT NULL,UNIQUE(org_id,location_key,ingredient_id));
  CREATE TABLE IF NOT EXISTS material_moves(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,location_key TEXT NOT NULL,branch_id BIGINT,lab_key TEXT,ingredient_id BIGINT NOT NULL,qty_delta DOUBLE PRECISION NOT NULL,kind TEXT NOT NULL,source_type TEXT,source_id BIGINT,note TEXT,created_by BIGINT,created_at TEXT NOT NULL,UNIQUE(org_id,source_type,source_id,location_key,ingredient_id,kind));
  CREATE INDEX IF NOT EXISTS idx_day_financials_branch_date ON day_financials(branch_id,date);
  CREATE INDEX IF NOT EXISTS idx_day_expenses_branch_date ON day_expenses(branch_id,date);
  CREATE INDEX IF NOT EXISTS idx_factory_lab_date ON factory_orders(org_id,needed_date);
  CREATE INDEX IF NOT EXISTS idx_purchase_org_status ON purchase_orders(org_id,status);

  ALTER TABLE factory_orders ADD COLUMN IF NOT EXISTS lab_key TEXT;
  ALTER TABLE factory_orders ADD COLUMN IF NOT EXISTS lab_name TEXT;
  ALTER TABLE factory_orders ADD COLUMN IF NOT EXISTS production_date TEXT;
  ALTER TABLE factory_orders ADD COLUMN IF NOT EXISTS dispatched_at TEXT;
  ALTER TABLE factory_orders ADD COLUMN IF NOT EXISTS dispatched_by BIGINT;
  ALTER TABLE factory_orders ADD COLUMN IF NOT EXISTS driver_name TEXT;
  ALTER TABLE factory_orders ADD COLUMN IF NOT EXISTS receiver_name TEXT;
  ALTER TABLE factory_orders ADD COLUMN IF NOT EXISTS dispatch_note TEXT;
  ALTER TABLE factory_order_items ADD COLUMN IF NOT EXISTS qty_dispatched DOUBLE PRECISION;
  ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS code TEXT;
  ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS supplier_id BIGINT;
  ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS lab_key TEXT;
  ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS destination_type TEXT NOT NULL DEFAULT 'branch';
  ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS destination_label TEXT;
  ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS needed_date TEXT;
  ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS approved_at TEXT;
  ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS ordered_at TEXT;
  ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS received_at TEXT;
  ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS received_by BIGINT;
  ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS invoice_no TEXT;
  ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'unpaid';
  ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS paid_at TEXT;
  ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS paid_method TEXT;
  ALTER TABLE supplier_invoices ADD COLUMN IF NOT EXISTS purchase_order_id BIGINT;
  ALTER TABLE supplier_invoices ADD COLUMN IF NOT EXISTS total_sar DOUBLE PRECISION;
  ALTER TABLE supplier_invoices ADD COLUMN IF NOT EXISTS filename TEXT;
  ALTER TABLE supplier_invoices ADD COLUMN IF NOT EXISTS mime TEXT;
  ALTER TABLE supplier_invoices ADD COLUMN IF NOT EXISTS data BYTEA;
  ALTER TABLE supplier_invoices ADD COLUMN IF NOT EXISTS received_by BIGINT;
  ALTER TABLE supplier_invoices ADD COLUMN IF NOT EXISTS received_at TEXT;
  ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
  ALTER TABLE users ADD CONSTRAINT users_role_check CHECK(role IN ('owner','branch_manager','courier','order_receiver','branch_supervisor','accountant_readonly','lab_manager','purchasing_manager'));
`;

/** Wrap a pg Pool (or a mock with query/end) in the unified interface. */
function createPostgresDb(pool, { migrate = true } = {}) {
  let readyPromise = null;
  const db = {
    engine: 'postgres',
    pool,
    ready() {
      if (!readyPromise) {
        readyPromise = (async () => {
          if (migrate) await pool.query(POSTGRES_SCHEMA);
          return db;
        })();
        // Allow a later retry if the first connection attempt failed.
        readyPromise.catch(() => { readyPromise = null; });
      }
      return readyPromise;
    },
    prepare(sql) {
      const text = toPostgresSql(sql);
      const query = async args => { await db.ready(); return pool.query(text, bind(args)); };
      return {
        get: async (...args) => (await query(args)).rows[0],
        all: async (...args) => (await query(args)).rows,
        run: async (...args) => {
          const r = await query(args);
          const id = r.rows && r.rows[0] ? r.rows[0].id : null;
          return {
            changes: r.rowCount ?? 0,
            lastInsertRowid: id === null || id === undefined ? 0 : Number(id),
          };
        },
      };
    },
    exec: async sql => { await db.ready(); await pool.query(sql); },
    close: async () => { if (pool.end) await pool.end(); },
  };
  return db;
}

function createPgPool(connectionString) {
  const { Pool, types } = require('pg');
  // BIGINT (oid 20) and NUMERIC (1700) as JS numbers: ids/counts/sums in this
  // app stay far below 2^53, and callers expect numbers like SQLite returns.
  types.setTypeParser(20, v => (v === null ? null : Number(v)));
  types.setTypeParser(1700, v => (v === null ? null : Number(v)));
  const sslMode = (connectionString.match(/[?&]sslmode=([^&]+)/) || [])[1];
  let ssl;
  if (sslMode === 'disable') ssl = false;
  else if (sslMode || /\.neon\.tech\b/.test(connectionString)) {
    // Neon requires TLS. verify-full/ca keep certificate verification;
    // plain sslmode=require (Neon default) encrypts without CA pinning,
    // matching pg's historical handling of that mode.
    ssl = { rejectUnauthorized: sslMode === 'verify-full' || sslMode === 'verify-ca' };
  }
  return new Pool({
    connectionString,
    ssl,
    max: 3, // serverless: keep per-instance connections small, Neon pools upstream
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 10000,
  });
}

/**
 * Open the database. Explicit path (or ':memory:') forces local SQLite —
 * used by tests/backup. Otherwise the engine is chosen from the environment.
 */
function openDb(dbPath, env = process.env) {
  if (dbPath) return createSqliteDb(dbPath);
  if (resolveEngine(env) === 'postgres') return createPostgresDb(createPgPool(databaseUrl(env)));
  return createSqliteDb(null);
}

module.exports = {
  openDb, now, isProduction, databaseUrl, resolveEngine,
  // exported for unit tests of the Postgres layer (mock pool, no live Neon)
  createPostgresDb, createSqliteDb, toPostgresSql, convertPlaceholders,
  POSTGRES_SCHEMA, SQLITE_SCHEMA,
};
