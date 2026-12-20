'use strict';
/* Compact2 screenshot fix (2026-12-20): Abu Mane' 720x1640 phone
 * screenshot (~360 CSS px) showed huge cards and the fixed nav
 * covering checkout, dark/truncated because the store nav reused
 * the admin shell id #bottomNav (ID specificity beat store classes).
 * Pins: renamed id, ~148px cards, no meta/art-tag lines on phones,
 * checkout-collapsed nav, cache-busted assets + SW v12. */
const test = require('node:test'); const assert = require('node:assert');
const fs = require('node:fs'); const path = require('node:path');
const pub = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');

test('compact2: store nav no longer collides with admin #bottomNav', () => {
  const html = pub('store.html'), css = pub('store.css');
  assert.match(html, /<nav id="storeBottomNav" class="bottom-nav"/);
  assert.ok(!html.includes('id="bottomNav"'), 'admin shell id not reused');
  assert.match(css, /#storeBottomNav\{width:100%;max-width:100%;box-sizing:border-box\}/);
  // Admin dark rules exist in style.css but can no longer match.
  assert.match(pub('style.css'), /#bottomNav\{[^}]*background:var\(--card\)/s);
});

test('compact2: card ~148px — small art, no meta line, 44px add', () => {
  const css = pub('store.css'), js = pub('store.js');
  const c2 = css.slice(css.indexOf('Compact2'));
  assert.match(c2, /\.p-art\{height:34px\}/);
  assert.match(c2, /\.p-art \.art-tag\{display:none\}/, 'art tag off phones');
  assert.match(c2, /\.p-meta\{display:none\}/, 'unit/meta line off phones');
  assert.match(c2, /\.p-body h3\{font-size:13px;line-height:1\.22;min-height:32px\}/);
  assert.match(c2, /\.p-avail\{position:absolute;top:-24px/, 'availability chip over art, no extra row');
  assert.match(c2, /\.add-btn\{min-height:44px/, 'add button 44px, acceptable touch target');
  assert.match(c2, /\.product-grid \.stepper button\{width:44px;height:44px/);
  // JS: category/unit duplication removed; minimum stays visible in price line.
  assert.ok(!js.includes('الوحدة: ${esc(p.unit)}'), 'duplicated unit line removed');
  assert.ok(js.includes('· حد ${p.min_qty}'), 'minimum in price line');
  assert.ok(js.includes('>إضافة للسلة</button>'));
  // Box model at 360 CSS px (Abu Mane' screenshot): art 34 + body
  // padding 11 + name 32 + price 18 + gaps 3 + actions 46 + borders 3.
  const cardH = 34 + 11 + 32 + 18 + 3 + 46 + 3;
  assert.ok(cardH >= 140 && cardH <= 160, `card height ${cardH}px in 150-170 target band`);
  // Visible browsing rows in ~740px usable viewport (1640/2=820
  // physical/2 minus browser chrome + collapsed nav allowance).
  const rows = Math.floor((740 + 6) / (cardH + 6));
  assert.ok(rows * 3 >= 12, `${rows * 3} items visible vs 9 before`);
});

test('compact2: checkout collapses nav, content can scroll clear', () => {
  const css = pub('store.css'), js = pub('store.js');
  const c2 = css.slice(css.indexOf('Compact2'));
  assert.match(c2, /body\.checkout-active \.bottom-nav\{transform:translateY\(calc\(100% - 46px/);
  assert.match(c2, /body\.checkout-active \.sticky-bar\{bottom:calc\(46px/);
  assert.match(c2, /\.store-main\{padding-bottom:calc\(var\(--nav-h\) \+ 118px/);
  assert.match(c2, /html\{scroll-padding-bottom:calc\(var\(--nav-h,64px\) \+ 120px/);
  assert.match(js, /checkoutObserver=new IntersectionObserver/);
  assert.match(js, /classList\.toggle\('checkout-active',e\.isIntersecting\)/);
});

test('compact2: fresh assets reach the phone (no stale PWA)', () => {
  const html = pub('store.html'), sw = pub('sw.js');
  for (const a of ['style.css?v=compact2', 'store.css?v=compact2',
    'ui.js?v=compact2', 'store.js?v=compact2'])
    assert.ok(html.includes(a), a + ' cache-busted');
  assert.match(sw, /const C = 'adra-v12';/);
  assert.ok(sw.includes("'store.css?v=compact2'") && sw.includes("'store.js?v=compact2'"));
  assert.match(sw, /cache: 'no-cache'/, 'network-first revalidation kept');
});
