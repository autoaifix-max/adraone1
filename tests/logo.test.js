'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { storeIconPng, storeSplashPng, logoJpeg } = require('../src/store-icons');
const pub = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');

test('real Durat logo ships in store, admin, cashier and courier', () => {
  for (const f of ['store.html', 'index.html', 'courier.html'])
    assert.match(pub(f), /\/api\/brand\/logo\.jpg/, f);
  assert.match(pub('index.html'), /pos-logo/, 'cashier heading logo');
  const jpeg = logoJpeg();
  assert.equal(jpeg[0], 0xff); assert.equal(jpeg[1], 0xd8);
  assert.ok(jpeg.length > 20000, 'real logo bytes');
});

test('PWA icons and splash are logo PNGs at exact sizes', () => {
  for (const size of [180, 192, 512]) {
    const png = storeIconPng(size);
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
  }
  const splash = storeSplashPng(1179, 2556);
  assert.equal(splash.readUInt32BE(16), 1179);
  assert.equal(splash.readUInt32BE(20), 2556);
  for (const f of ['store-manifest.webmanifest', 'courier-manifest.webmanifest', 'manifest.webmanifest']) {
    const m = JSON.parse(pub(f));
    assert.ok(m.icons.some(i => i.src === '/api/store/icon/512.png'), f);
    assert.ok(m.icons.some(i => i.purpose === 'maskable'), f);
  }
});
