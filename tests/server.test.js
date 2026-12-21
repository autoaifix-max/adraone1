'use strict';
/* HTTP handler tests over a real local socket (SQLite in-memory):
 * cookie + Bearer auth, security headers, login rate limit, attachment
 * bytes served from the database. */
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
for (const k of ['DATABASE_URL','POSTGRES_URL','NEON_DATABASE_URL','POSTGRES_PRISMA_URL','VERCEL','NODE_ENV']) delete process.env[k];
const { openDb } = require('../src/db');
const { seed } = require('../src/seed');
const { createHandler } = require('../src/server');
const { createLoginLimiter } = require('../src/ratelimit');

let server, base, db;
before(async () => {
  db = openDb(':memory:'); await seed(db, process.env, { enforceWorkHours:false });
  server = http.createServer(createHandler({ db, limiter: createLoginLimiter({ max: 3 }) }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server.close(); await db.close(); });

const post = (path, body, headers = {}) => fetch(base + path, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
});

test('login sets HttpOnly cookie; cookie and Bearer both authenticate; headers present', async () => {
  const r = await post('/api/login', { email: 'admin@durat.local', password: 'adra-admin-change-me' });
  assert.equal(r.status, 200);
  const cookie = r.headers.get('set-cookie');
  assert.match(cookie, /adra_session=/); assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Lax/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
  const { token, user } = await r.json();
  assert.ok(token); assert.equal(user.branches.length, 3);
  const viaCookie = await fetch(base + '/api/me', { headers: { Cookie: cookie.split(';')[0] } });
  assert.equal(viaCookie.status, 200);
  const viaBearer = await fetch(base + '/api/me', { headers: { Authorization: 'Bearer ' + token } });
  assert.equal(viaBearer.status, 200);
  assert.equal((await fetch(base + '/api/me')).status, 401);
});

test('login rate limit returns 429 after repeated failures', async () => {
  for (let i = 0; i < 3; i++)
    assert.equal((await post('/api/login', { email: 'fakhriyah@durat.local', password: 'wrong' })).status, 401);
  const blocked = await post('/api/login', { email: 'fakhriyah@durat.local', password: 'adra-fakhriyah-change-me' });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
});

test('attachment upload stored in DB and served back branch-scoped', async () => {
  const loginRes = await post('/api/login', { email: 'admin@durat.local', password: 'adra-admin-change-me' });
  const { token, user } = await loginRes.json();
  const auth = { Authorization: 'Bearer ' + token };
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7]);
  const up = await post(`/api/branches/${user.branches[0].id}/day/attachment`,
    { filename: 'close.png', mime: 'image/png', data_base64: png.toString('base64') }, auth);
  assert.equal(up.status, 201);
  const { id } = await up.json();
  const got = await fetch(`${base}/api/attachments/${id}`, { headers: auth });
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.ok(Buffer.from(await got.arrayBuffer()).equals(png));
  assert.equal((await fetch(`${base}/api/attachments/${id}`)).status, 401);
});
