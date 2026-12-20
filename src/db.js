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
const NO_ID_TABLES = new Set(['sessions', 'user_branches', 'settings']);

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
  CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES organizations(id), email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('owner','branch_manager','courier','order_receiver','branch_supervisor','accountant_readonly')), password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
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
  CREATE TABLE IF NOT EXISTS customers(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,phone TEXT NOT NULL,name TEXT,points_balance INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,phone));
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
  CREATE TABLE IF NOT EXISTS restaurant_drafts(id INTEGER PRIMARY KEY,org_id INTEGER NOT NULL,created_by INTEGER,brief TEXT NOT NULL,draft_json TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','created')),created_org_id INTEGER,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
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
  const userCols={active_org_id:'INTEGER',active:"INTEGER NOT NULL DEFAULT 1",courier_status:"TEXT NOT NULL DEFAULT 'available'",courier_max_active:"INTEGER NOT NULL DEFAULT 3",courier_zone:'TEXT',location_sharing:"INTEGER NOT NULL DEFAULT 0",location_lat:'REAL',location_lng:'REAL',location_accuracy:'REAL',location_updated_at:'TEXT',location_order_id:'INTEGER'};
  for (const [c,t] of Object.entries(userCols)) if (!cols('users').includes(c)) raw.exec(`ALTER TABLE users ADD COLUMN ${c} ${t}`);
  const orderCols={fulfillment:"TEXT NOT NULL DEFAULT 'pickup'",delivery_zone:'TEXT',delivery_fee:'REAL NOT NULL DEFAULT 0',
    subtotal_sar:'REAL',discount_sar:'REAL NOT NULL DEFAULT 0',coupon_code:'TEXT',scheduled_slot:'TEXT',
    customer_id:'INTEGER',loyalty_redeemed:'INTEGER NOT NULL DEFAULT 0',loyalty_earned:'INTEGER NOT NULL DEFAULT 0',rating_token:'TEXT',customer_neighborhood:'TEXT',assigned_at:'TEXT',picked_up_at:'TEXT',delivery_failure_reason:'TEXT',delivery_failed_at:'TEXT',rejection_reason:'TEXT',customer_lat:'REAL',customer_lng:'REAL',courier_profile_id:'INTEGER'};
  for (const [c,t] of Object.entries(orderCols)) if (!cols('orders').includes(c)) raw.exec(`ALTER TABLE orders ADD COLUMN ${c} ${t}`);
  const usersSql = (raw.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get()||{}).sql||'';
  if (!usersSql.includes("'order_receiver'")) {
    raw.exec(`PRAGMA foreign_keys=OFF;
      CREATE TABLE users_new(id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES organizations(id), email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('owner','branch_manager','courier','order_receiver','branch_supervisor','accountant_readonly')), password_hash TEXT NOT NULL, created_at TEXT NOT NULL, phone TEXT);
      INSERT INTO users_new(id,org_id,email,name,role,password_hash,created_at,phone) SELECT id,org_id,email,name,role,password_hash,created_at,phone FROM users;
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
  CREATE TABLE IF NOT EXISTS users(id BIGSERIAL PRIMARY KEY, org_id BIGINT NOT NULL REFERENCES organizations(id), email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('owner','branch_manager','courier','order_receiver','branch_supervisor','accountant_readonly')), password_hash TEXT NOT NULL, created_at TEXT NOT NULL);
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
  CREATE TABLE IF NOT EXISTS customers(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,phone TEXT NOT NULL,name TEXT,points_balance BIGINT NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(org_id,phone));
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
  CREATE TABLE IF NOT EXISTS restaurant_drafts(id BIGSERIAL PRIMARY KEY,org_id BIGINT NOT NULL,created_by BIGINT,brief TEXT NOT NULL,draft_json TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','created')),created_org_id BIGINT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);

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
  ALTER TABLE products ADD COLUMN IF NOT EXISTS waste_limit_pct DOUBLE PRECISION;
  ALTER TABLE products ADD COLUMN IF NOT EXISTS barcode TEXT;
  ALTER TABLE products ADD COLUMN IF NOT EXISTS min_qty DOUBLE PRECISION;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT;
  ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
  ALTER TABLE users ADD CONSTRAINT users_role_check CHECK(role IN ('owner','branch_manager','courier','order_receiver','branch_supervisor','accountant_readonly'));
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
