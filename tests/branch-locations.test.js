'use strict';
const test = require('node:test'); const assert = require('node:assert');
const { openDb } = require('../src/db');
const { seed, ensureBranchLocations, BRANCH_LOCATIONS } = require('../src/seed');

test('branch locations: owner map links and coordinates seeded, admin values win', async () => {
  const db = openDb(':memory:'); await db.ready();
  const { orgId } = await seed(db, {});
  const branches = await db.prepare('SELECT id,slug FROM branches WHERE org_id=? ORDER BY id').all(orgId);
  const row = await db.prepare("SELECT value FROM settings WHERE org_id=? AND key='branch_settings_json'").get(orgId);
  const cfg = JSON.parse(row.value);
  for (const b of branches.filter(x=>BRANCH_LOCATIONS[x.slug])) {
    assert.equal(cfg[b.id].lat, BRANCH_LOCATIONS[b.slug].lat);
    assert.equal(cfg[b.id].lng, BRANCH_LOCATIONS[b.slug].lng);
    assert.match(cfg[b.id].maps_url, /^https:\/\/maps\.app\.goo\.gl\//);
  }
  // Admin correction is preserved on re-seed.
  cfg[branches[0].id].lat = 26.1; cfg[branches[0].id].lng = 44.0;
  await db.prepare("UPDATE settings SET value=? WHERE org_id=? AND key='branch_settings_json'")
    .run(JSON.stringify(cfg), orgId);
  await ensureBranchLocations(db, orgId);
  const row2 = await db.prepare("SELECT value FROM settings WHERE org_id=? AND key='branch_settings_json'").get(orgId);
  assert.equal(JSON.parse(row2.value)[branches[0].id].lat, 26.1);
  const riyadh=branches.find(b=>b.slug==='riyadh'); assert.ok(riyadh);
  assert.equal(cfg[riyadh.id].maps_url,'https://maps.app.goo.gl/K6NxK68H7zPsdbrP7?g_st=AC');
  assert.equal(cfg[riyadh.id].phone,'0531914993');
  assert.equal(cfg[riyadh.id].whatsapp_number,'966531914993');
  assert.equal(cfg[riyadh.id].manager_name,'أبو مانع');
  await db.close();
});
