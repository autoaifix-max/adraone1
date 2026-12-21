'use strict';
/* إعادة تصميم متجر الجوال (2026-12-20) من لقطة أبو مانع:
 * بطاقات مبتورة أفقياً وصفحة أوسع من الشاشة وشريط تنقل مختفٍ.
 * توجيهه: عمودان فقط على الجوال، بطاقتان كاملتان في الصف،
 * شريط سفلي ظاهر دائماً، ولا تمرير أفقي. */
const test = require('node:test'); const assert = require('node:assert');
const fs = require('node:fs'); const path = require('node:path');
const pub = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');

test('redesign: store CSS independent from admin style.css', () => {
  const html = pub('store.html');
  assert.ok(!html.includes('style.css'), 'admin CSS not loaded by store');
  assert.ok(html.includes('store.css?v=store10') && html.includes('store.js?v=store10'));
  assert.match(html, /<nav id="storeBottomNav"/);
  assert.ok(!html.includes('id="bottomNav"'));
});

test('redesign: no horizontal scroll or clipping at phone widths', () => {
  const css = pub('store.css');
  assert.match(css, /html,body\{width:100%;max-width:100%;overflow-x:clip\}/);
  assert.match(css, /\*\{box-sizing:border-box\}/);
  // Grid tracks can shrink below content: the clipping root cause.
  assert.match(css, /\.product-grid,\.featured-grid\{[^}]*grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/s);
  assert.match(css, /\.p-card\{[^}]*min-width:0;max-width:100%/s);
  assert.match(css, /\.stepper input\{flex:1 1 0;min-width:0/);
  // Box maths: two full cards fit 320-430px with padding+gap.
  for (const w of [320, 360, 390, 430]) {
    const card = (w - 20 - 24 - 10) / 2; // main pad + card pad + gap
    assert.ok(card >= 130, `${w}px card ${card}px`);
    assert.ok(2 * card + 10 + 24 + 20 <= w, `${w}px row fits exactly`);
  }
});

test('redesign: exactly two columns on phones, more only wider', () => {
  const css = pub('store.css');
  const phone = css.slice(0, css.indexOf('@media(min-width:641px)'));
  assert.ok(!/repeat\(3/.test(phone), 'no 3 columns on phones');
  assert.match(css, /@media\(min-width:641px\)\{[^}]*\.product-grid\{grid-template-columns:repeat\(3,minmax\(0,1fr\)\)\}/s);
  assert.match(css, /@media\(min-width:900px\)\{[^}]*\.product-grid\{grid-template-columns:repeat\(4,minmax\(0,1fr\)\)\}/s);
});

test('redesign: bottom nav always visible, never collapses', () => {
  const css = pub('store.css'), js = pub('store.js'), html = pub('store.html');
  assert.match(css, /#storeBottomNav\{position:fixed;left:0;right:0;bottom:0;z-index:90;width:100%/);
  assert.match(css, /display:flex;align-items:stretch;transform:none;visibility:visible;opacity:1/);
  assert.ok(!css.includes('checkout-active'), 'no checkout collapse in CSS');
  assert.ok(!js.includes('checkout-active'), 'no checkout collapse in JS');
  for (const label of ['المنتجات', 'البوكسات', 'السلة', 'تتبع الطلب', 'حسابي', 'واتساب'])
    assert.ok(html.includes(label), label);
  // Content and sticky cart clear the nav; safe-area respected.
  assert.match(css, /\.sticky-bar\{[^}]*bottom:calc\(var\(--nav-h\) \+ env\(safe-area-inset-bottom\)\)/s);
  assert.match(css, /padding-bottom:calc\(var\(--nav-h\) \+ 18px \+ env\(safe-area-inset-bottom\)\)/);
  assert.match(css, /scroll-margin-bottom:calc\(var\(--nav-h\) \+ 110px\)/);
});

test('redesign: clean compact card, readable Arabic, 48px targets', () => {
  const css = pub('store.css');
  assert.match(css, /\.p-art\{position:relative;height:64px/);
  assert.match(css, /\.p-art \.art-tag\{display:none\}/);
  assert.match(css, /\.p-body h3\{[^}]*font-size:15\.5px/s);
  assert.match(css, /\.add-btn\{width:100%;min-height:50px/);
  assert.match(css, /\.stepper button\{width:48px;height:50px/);
  assert.match(css, /input,select,textarea\{[^}]*font-size:16px/s, 'no iOS focus zoom');
  assert.match(css, /\.bottom-nav-item\{[^}]*min-height:var\(--nav-h\)/s);
});

test('redesign: fresh assets reach the phone (cache v13)', () => {
  const sw = pub('sw.js');
  assert.match(sw, /const C = 'adra-v25';/);
  assert.ok(sw.includes("'store.css?v=store10'") && sw.includes("'store.js?v=store10'"));
  assert.match(sw, /cache: 'no-cache'/);
});
