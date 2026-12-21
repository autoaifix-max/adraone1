'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const pub = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');

test('mobile: every surface has safe-area viewport, Apple PWA meta, splash and install guidance', () => {
  for (const f of ['index.html', 'store.html', 'courier.html', 'customer.html', 'landing.html']) {
    const html = pub(f);
    assert.match(html, /viewport-fit=cover/, f);
    assert.match(html, /apple-mobile-web-app-capable/, f);
    assert.match(html, /apple-touch-startup-image/, f);
    assert.match(html, /apple-touch-icon/, f);
    assert.match(html, /mobile\.js\?v=mobile1/, f);
  }
  for (const f of ['index.html', 'courier.html', 'customer.html', 'landing.html'])
    assert.match(pub(f), /data-install-app=/, f);
  const mobile = pub('mobile.js');
  assert.match(mobile, /beforeinstallprompt/);
  assert.match(mobile, /إضافة إلى الشاشة الرئيسية/);
  assert.match(mobile, /تثبيت التطبيق/);
  assert.doesNotMatch(mobile, /requestPermission|getCurrentPosition|getUserMedia/,
    'permissions stay behind explicit app buttons');
});

test('mobile: manifests are installable per surface with maskable icons', () => {
  for (const f of ['manifest.webmanifest', 'store-manifest.webmanifest',
    'courier-manifest.webmanifest', 'customer-manifest.webmanifest']) {
    const m = JSON.parse(pub(f));
    assert.equal(m.display, 'standalone', f);
    assert.ok(m.id && m.scope && m.start_url, f);
    assert.ok(m.icons.some(i => i.sizes === '192x192'), f);
    assert.ok(m.icons.some(i => i.sizes === '512x512' && i.purpose === 'maskable'), f);
  }
});

test('mobile: CSS prevents iOS zoom, horizontal page scroll and small touch targets', () => {
  const style = pub('style.css'), courier = pub('courier.css'), store = pub('store.css');
  for (const css of [style, courier, store]) {
    assert.match(css, /overflow-x:clip/);
    assert.match(css, /safe-area-inset-bottom/);
    assert.match(css, /font-size:16px/);
    assert.match(css, /min-height:48px/);
  }
  assert.match(style, /table\.mobile-card-table/);
  assert.match(style, /@media\(max-width:359px\)/);
  assert.match(style, /@media\(min-width:641px\) and \(max-width:1023px\)/);
  assert.match(store, /grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/,
    'store keeps exactly two full cards per mobile row');
  assert.match(store, /#storeBottomNav\{position:fixed/);
  assert.match(courier, /\.big\{width:100%/);
});

test('mobile: shared enhancer labels tables and sets keyboards/camera capture', () => {
  const mobile = pub('mobile.js');
  assert.match(mobile, /mobile-card-table/);
  assert.match(mobile, /data-label/);
  assert.match(mobile, /inputmode.*decimal/);
  assert.match(mobile, /capture.*environment/);
  assert.match(mobile, /visualViewport/);
  assert.match(mobile, /MutationObserver/);
});

test('mobile: service workers ship the new asset versions', () => {
  assert.match(pub('sw.js'), /adra-v29/);
  assert.match(pub('sw.js'), /store11/);
  assert.match(pub('sw.js'), /mobile\.js\?v=mobile1/);
  assert.match(pub('courier-sw.js'), /adra-courier-v7/);
  assert.match(pub('courier-sw.js'), /courier4/);
  assert.match(pub('courier-sw.js'), /mobile\.js\?v=mobile1/);
});
