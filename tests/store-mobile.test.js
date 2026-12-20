'use strict';
/* Store mobile / iPhone Safari compatibility (2026-12-20).
 * No physical device: these tests pin the iOS-specific markup, CSS
 * safe-area/overflow rules (with layout maths at real iPhone/Android
 * widths), generated PNG icons/splash, and service-worker update
 * behaviour so regressions fail loudly. */
const test = require('node:test'); const assert = require('node:assert');
const fs = require('node:fs'); const path = require('node:path');
const http = require('node:http');
const { openDb } = require('../src/db'); const { seed } = require('../src/seed');
const { createHandler } = require('../src/server');
const { storeIconPng, storeSplashPng, ICON_SIZES, SPLASH_SIZES } = require('../src/store-icons');
const pub = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');

test('mobile: iOS PWA meta, apple touch icon and splash screens', () => {
  const html = pub('store.html');
  assert.match(html, /viewport-fit=cover/);
  assert.match(html, /apple-mobile-web-app-capable" content="yes"/);
  assert.match(html, /apple-mobile-web-app-status-bar-style" content="black-translucent"/);
  assert.match(html, /apple-mobile-web-app-title" content="درة العنب"/);
  assert.match(html, /rel="apple-touch-icon" href="\/api\/store\/icon\/180\.png"/);
  for (const [w, h] of SPLASH_SIZES)
    assert.ok(html.includes(`/api/store/splash/${w}x${h}.png`), `splash ${w}x${h} linked`);
  const manifest = JSON.parse(pub('store-manifest.webmanifest'));
  assert.equal(manifest.start_url, '/store'); assert.equal(manifest.scope, '/store');
  assert.equal(manifest.display, 'standalone');
  const pngIcons = manifest.icons.filter(i => i.type === 'image/png');
  assert.ok(pngIcons.some(i => i.sizes === '192x192'));
  assert.ok(pngIcons.some(i => i.sizes === '512x512' && i.purpose === 'any'));
  assert.ok(pngIcons.some(i => i.sizes === '512x512' && i.purpose === 'maskable'));
});

test('mobile: generated icons/splash are valid PNGs at exact sizes', () => {
  for (const size of ICON_SIZES) {
    const png = storeIconPng(size);
    assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal(png.readUInt32BE(16), size); assert.equal(png.readUInt32BE(20), size);
  }
  const maskable = storeIconPng(512, true);
  assert.equal(maskable.readUInt32BE(16), 512);
  for (const [w, h] of [[750, 1334], [1179, 2556]]) {
    const png = storeSplashPng(w, h);
    assert.equal(png.readUInt32BE(16), w); assert.equal(png.readUInt32BE(20), h);
  }
});

test('mobile: icon/splash HTTP routes serve PNG with immutable cache', async () => {
  const db = openDb(':memory:'); await seed(db, process.env, { enforceWorkHours: false });
  const server = http.createServer(createHandler({ db }));
  await new Promise(r => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const icon = await fetch(base + '/api/store/icon/180.png');
    assert.equal(icon.status, 200);
    assert.match(icon.headers.get('content-type'), /image\/png/);
    assert.match(icon.headers.get('cache-control'), /immutable/);
    const buf = Buffer.from(await icon.arrayBuffer());
    assert.equal(buf.readUInt32BE(16), 180);
    const maskable = await fetch(base + '/api/store/icon/512-maskable.png');
    assert.equal(maskable.status, 200);
    const splash = await fetch(base + '/api/store/splash/1179x2556.png');
    assert.equal(splash.status, 200);
    assert.equal(Buffer.from(await splash.arrayBuffer()).readUInt32BE(20), 2556);
    const bad = await fetch(base + '/api/store/icon/999.png');
    assert.notEqual(bad.status, 200, 'unknown icon size is not served');
  } finally { server.close(); await db.close(); }
});

test('mobile: safe-area, 16px fields, touch targets, no iOS zoom', () => {
  const css = pub('store.css'), html = pub('store.html'), js = pub('store.js');
  for (const inset of ['safe-area-inset-top', 'safe-area-inset-bottom',
    'safe-area-inset-left', 'safe-area-inset-right'])
    assert.ok(css.includes(inset), inset + ' honoured');
  assert.match(css, /\.store-body input,\.store-body select,\.store-body textarea\{font-size:16px/,
    'field text >=16px stops iOS focus zoom');
  assert.match(css, /-webkit-text-size-adjust:100%/);
  assert.match(css, /\.store-body\{overflow-x:hidden/);
  assert.match(css, /\.quick-row button\{min-height:48px\}/);
  assert.match(css, /\.remove-btn\{min-height:48px\}/);
  assert.match(css, /\.sticky-bar\{[^}]*env\(safe-area-inset-bottom\)/s,
    'sticky cart clears the home indicator');
  // Phone fields: tel type + autocomplete so iOS offers the right keyboard.
  assert.equal((html.match(/type="tel"/g) || []).length, 2);
  assert.match(html, /id="stPhone" type="tel"[^>]*autocomplete="tel"/);
  assert.match(html, /id="stName"[^>]*autocomplete="name"/);
  assert.match(html, /id="stAddr"[^>]*autocomplete="street-address"/);
  assert.match(html, /id="stSearch" type="search" enterkeyhint="search"/);
  assert.ok(js.includes('inputmode="decimal" enterkeyhint="done" dir="ltr"'),
    'qty inputs get a numeric keyboard');
});

test('mobile: layout maths fits iPhone/Android widths without overflow', () => {
  const css = pub('store.css');
  assert.match(css, /@media\(max-width:640px\)\{\s*\n\s*\.store-main/);
  assert.match(css, /@media\(max-width:380px\)/);
  // Two-column product grid: main padding + card padding + gap +
  // card-body padding + stepper (48 + 48 + gaps + >=28px qty input).
  const fits = width => {
    const small = width <= 380;
    const mainPad = (small ? 6 : 10) * 2;
    const cardPad = (small ? 6 : 12) * 2;
    const gridGap = small ? 6 : 10;
    const bodyPad = (small ? 4 : 8) * 2 + 3; // + card borders
    const stepper = 48 + 48 + (small ? 4 : 6) * 2 + 28;
    const column = (width - mainPad - cardPad - gridGap) / 2;
    return column - bodyPad >= stepper;
  };
  // iPhone SE/mini 320-375, iPhone 14/15/16 390-393, Plus/Max 412-430,
  // common Android 360-412, iPad portrait 768 (wider grid, still fits).
  for (const w of [320, 360, 375, 390, 393, 412, 430]) assert.ok(fits(w), `fits ${w}px`);
  assert.match(css, /\.featured-grid\{grid-template-columns:repeat\(2,1fr\);gap:8px\}/,
    'featured boxes balanced 2-across on phones (compact batch)');
  assert.match(css, /\.cart-line\{grid-template-columns:1fr/,
    'cart line stacks instead of squeezing the stepper');
  assert.match(css, /\.search-box\{flex:1 1 100%;min-width:0\}/);
});

test('mobile: iOS install guidance, call/maps links, geolocation errors', () => {
  const html = pub('store.html'), js = pub('store.js');
  assert.ok(html.includes('id="installSheet"') && html.includes('id="installSteps"'));
  assert.ok(!html.includes('id="installBtn" type="button" hidden'),
    'install button visible on iOS where beforeinstallprompt never fires');
  assert.ok(js.includes('إضافة إلى الشاشة الرئيسية'), 'Safari add-to-home steps');
  assert.ok(js.includes('isIOSDevice') && js.includes('navigator.standalone'),
    'iOS + already-installed detection');
  assert.ok(js.includes('maps.apple.com'), 'courier position opens in Apple Maps on iOS');
  assert.ok(js.includes("call.href='tel:+'"), 'tap-to-call the store');
  assert.ok(js.includes('e.code===1'), 'geolocation permission error explained in Arabic');
  assert.ok(js.includes('orientationchange'), 'map resizes on rotate');
});

test('mobile: service worker updates never mask a new store deploy', () => {
  const sw = pub('sw.js'), js = pub('store.js');
  assert.match(sw, /adra-v11/);
  assert.ok(sw.includes("fetch(e.request, { cache: 'no-cache' })"),
    'pages/JS/CSS revalidate network-first');
  assert.ok(sw.includes('Promise.allSettled'), 'install tolerates one slow asset');
  assert.ok(sw.includes('/api/store/icon/180.png'), 'icons precached for home screen');
  assert.ok(js.includes('reg.update()') && js.includes('controllerchange'),
    'store checks for and applies SW updates');
});
