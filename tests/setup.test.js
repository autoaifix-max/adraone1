'use strict';
const test = require('node:test'); const assert = require('node:assert');
const { openDb } = require('../src/db');
const { seed, needsSetup, completeSetup } = require('../src/seed');
const { login } = require('../src/auth');
const strong = { ADRA_ADMIN_PASSWORD: 'admin-strong-pass-1', ADRA_FAKHRIYAH_PASSWORD: 'fakhriyah-strong-1', ADRA_QADISIYAH_PASSWORD: 'qadisiyah-strong-1' };
test('setup: production seed without env passwords opens first-run setup, no defaults', async () => {
  const db = openDb(':memory:'); await db.ready();
  const r = await seed(db, { VERCEL: '1' });
  assert.equal(r.needsSetup, true); assert.equal(await needsSetup(db), true);
  assert.equal(await login(db, 'admin@durat.local', 'adra-admin-change-me'), null);
  await assert.rejects(() => completeSetup(db, { ...strong, ADRA_ADMIN_PASSWORD: 'short' }), /12/);
  await completeSetup(db, strong);
  assert.equal(await needsSetup(db), false);
  assert.ok(await login(db, 'admin@durat.local', strong.ADRA_ADMIN_PASSWORD));
  assert.ok(await login(db, 'fakhriyah@durat.local', strong.ADRA_FAKHRIYAH_PASSWORD));
  await assert.rejects(() => completeSetup(db, strong), /مقفل/);
  await db.close();
});
