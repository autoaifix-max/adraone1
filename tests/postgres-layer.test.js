'use strict';
/* Unit tests for the Postgres data layer with a MOCK pool.
 * NOTE: a live connection to Neon has NOT been tested (no database was
 * created for this task); these tests pin the SQL translation, RETURNING /
 * rowCount mapping, and engine selection only. */
const { test } = require('node:test');
const assert = require('node:assert');
const { createPostgresDb, toPostgresSql, convertPlaceholders, resolveEngine, openDb, POSTGRES_SCHEMA } = require('../src/db');
const { resolveSeedPasswords } = require('../src/seed');
const { createLoginLimiter } = require('../src/ratelimit');
const { sessionCookie, tokenFromCookieHeader } = require('../src/auth');
const { backupDb } = require('../src/backup');

function mockPool(handler) {
  const calls = [];
  return {
    calls,
    async query(text, params) {
      calls.push({ text, params });
      if (text === POSTGRES_SCHEMA) return { rows: [], rowCount: 0 };
      return handler(text, params);
    },
    async end() {},
  };
}

test('pg placeholders: ? -> $n, literals untouched', () => {
  assert.equal(convertPlaceholders('SELECT * FROM t WHERE a=? AND b=?'), 'SELECT * FROM t WHERE a=$1 AND b=$2');
  assert.equal(convertPlaceholders("SELECT '?' , 'it''s ?', ?"), "SELECT '?' , 'it''s ?', $1");
  assert.equal(convertPlaceholders('SELECT * FROM t'), 'SELECT * FROM t');
});

test('pg translation: RETURNING id except sessions/user_branches, ON CONFLICT', () => {
  assert.equal(toPostgresSql('INSERT INTO products(name) VALUES(?)'),
    'INSERT INTO products(name) VALUES($1) RETURNING id');
  assert.equal(toPostgresSql('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)'),
    'INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3)');
  assert.equal(toPostgresSql('INSERT INTO user_branches(user_id,branch_id) VALUES(?,?)'),
    'INSERT INTO user_branches(user_id,branch_id) VALUES($1,$2)');
  assert.equal(toPostgresSql('INSERT OR IGNORE INTO products(name) VALUES(?)'),
    'INSERT INTO products(name) VALUES($1) ON CONFLICT DO NOTHING RETURNING id');
  assert.equal(toPostgresSql('INSERT INTO sales_orders(a) VALUES(?) ON CONFLICT DO NOTHING'),
    'INSERT INTO sales_orders(a) VALUES($1) ON CONFLICT DO NOTHING RETURNING id');
  assert.equal(toPostgresSql('UPDATE t SET a=? WHERE id=?'), 'UPDATE t SET a=$1 WHERE id=$2');
  assert.match(POSTGRES_SCHEMA, /BIGSERIAL/);
  assert.match(POSTGRES_SCHEMA, /DOUBLE PRECISION/);
  assert.match(POSTGRES_SCHEMA, /data BYTEA/);
});

test('pg layer: schema on connect, lastInsertRowid/changes from RETURNING/rowCount', async () => {
  const pool = mockPool((text) => {
    if (text.startsWith('INSERT INTO products')) return { rows: [{ id: '42' }], rowCount: 1 };
    if (text.includes('ON CONFLICT')) return { rows: [], rowCount: 0 }; // conflict: nothing inserted
    if (text.startsWith('SELECT')) return { rows: [{ id: 1, name: 'x' }], rowCount: 1 };
    return { rows: [], rowCount: 3 };
  });
  const db = createPostgresDb(pool);
  assert.equal(db.engine, 'postgres');
  const ins = await db.prepare('INSERT INTO products(name) VALUES(?)').run('ورق عنب');
  assert.deepEqual(ins, { changes: 1, lastInsertRowid: 42 });
  assert.equal(pool.calls[0].text, POSTGRES_SCHEMA); // schema created first, once
  const dup = await db.prepare('INSERT INTO sales_orders(a) VALUES(?) ON CONFLICT DO NOTHING').run(1);
  assert.deepEqual(dup, { changes: 0, lastInsertRowid: 0 });
  const upd = await db.prepare('UPDATE t SET a=? WHERE id=?').run(undefined, 7);
  assert.equal(upd.changes, 3);
  assert.deepEqual(pool.calls.at(-1).params, [null, 7]); // undefined -> null
  assert.equal((await db.prepare('SELECT * FROM t WHERE id=?').get(1)).name, 'x');
  assert.equal((await db.prepare('SELECT * FROM t').all()).length, 1);
  assert.equal(pool.calls.filter(c => c.text === POSTGRES_SCHEMA).length, 1);
  await db.close();
});

test('engine selection: DATABASE_URL/aliases -> postgres, prod without -> fatal', () => {
  assert.equal(resolveEngine({ DATABASE_URL: 'postgres://x' }), 'postgres');
  assert.equal(resolveEngine({ POSTGRES_URL: 'postgres://x' }), 'postgres');
  assert.equal(resolveEngine({ NEON_DATABASE_URL: 'postgres://x' }), 'postgres');
  assert.equal(resolveEngine({}), 'sqlite');
  assert.equal(resolveEngine({ VERCEL: '1', DATABASE_URL: 'postgres://x' }), 'postgres');
  assert.throws(() => resolveEngine({ VERCEL: '1' }), /DATABASE_URL/);
  assert.throws(() => resolveEngine({ NODE_ENV: 'production' }), /DATABASE_URL/);
  assert.throws(() => openDb(null, { VERCEL: '1' }), /DATABASE_URL/);
});

test('seed passwords: production rejects defaults/weak/missing at first creation', () => {
  const strong = { ADRA_ADMIN_PASSWORD: 'admin-strong-pass-1', ADRA_FAKHRIYAH_PASSWORD: 'fakh-strong-pass-1', ADRA_QADISIYAH_PASSWORD: 'qadi-strong-pass-1' };
  assert.deepEqual(resolveSeedPasswords({ VERCEL: '1', ...strong }), strong);
  assert.throws(() => resolveSeedPasswords({ VERCEL: '1' }), /ADRA_ADMIN_PASSWORD/);
  assert.throws(() => resolveSeedPasswords({ NODE_ENV: 'production', ...strong, ADRA_ADMIN_PASSWORD: 'adra-admin-change-me' }), /افتراضية|ضعيفة/);
  assert.throws(() => resolveSeedPasswords({ VERCEL: '1', ...strong, ADRA_QADISIYAH_PASSWORD: 'short' }), /12/);
  // existing org: vars may be absent, but weak values present still rejected
  assert.ok(resolveSeedPasswords({ VERCEL: '1' }, { creating: false }));
  assert.throws(() => resolveSeedPasswords({ VERCEL: '1', ADRA_ADMIN_PASSWORD: 'adra-admin-change-me' }, { creating: false }), /افتراضية|ضعيفة/);
  // local: defaults allowed
  assert.equal(resolveSeedPasswords({}).ADRA_ADMIN_PASSWORD, 'adra-admin-change-me');
});

test('login limiter: 10 failures / 15 min per key, success resets', () => {
  const lim = createLoginLimiter();
  const t0 = 1_000_000;
  for (let i = 0; i < 10; i++) { assert.ok(lim.check('1.2.3.4|a@b.c', t0).allowed); lim.recordFailure('1.2.3.4|a@b.c', t0); }
  const gate = lim.check('1.2.3.4|a@b.c', t0 + 1000);
  assert.equal(gate.allowed, false); assert.ok(gate.retryAfterSeconds > 0);
  assert.ok(lim.check('1.2.3.4|other@b.c', t0).allowed); // per IP+email
  assert.ok(lim.check('1.2.3.4|a@b.c', t0 + 16 * 60 * 1000).allowed); // window passed
  lim.recordFailure('k', t0); lim.recordSuccess('k');
  assert.ok(lim.check('k', t0).allowed);
});

test('session cookie: HttpOnly + SameSite=Lax, Secure only in production', () => {
  const prod = sessionCookie('tok123', { VERCEL: '1' });
  assert.match(prod, /^adra_session=tok123;/);
  assert.match(prod, /HttpOnly/); assert.match(prod, /SameSite=Lax/); assert.match(prod, /Secure/);
  assert.doesNotMatch(sessionCookie('tok123', {}), /Secure/);
  assert.equal(tokenFromCookieHeader('a=1; adra_session=tok123; b=2'), 'tok123');
  assert.equal(tokenFromCookieHeader('a=1'), null);
});

test('backup disabled on Postgres with clear message', async () => {
  const db = createPostgresDb(mockPool(() => ({ rows: [], rowCount: 0 })), { migrate: false });
  await assert.rejects(backupDb(db, '/tmp/never.db'), /SQLite فقط/);
});
