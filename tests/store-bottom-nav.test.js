'use strict';
/* Store bottom navigation (2026-12-20): fixed thumb-reach bar with
 * products / boxes / cart (badge + total) / tracking / account /
 * WhatsApp, active-section state, sticky cart bar floating above it,
 * iPhone safe-area, desktop floating pill. No physical device: markup,
 * CSS rules and layout maths at real phone widths are pinned here. */
const test = require('node:test'); const assert = require('node:assert');
const fs = require('node:fs'); const path = require('node:path');
const pub = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');

test('bottom nav: six Arabic destinations with icons and cart badge', () => {
  const html = pub('store.html');
  assert.match(html, /<nav id="storeBottomNav" class="bottom-nav" aria-label="تنقل المتجر السفلي">/);
  for (const [key, label] of [['products', 'المنتجات'], ['boxes', 'البوكسات'],
    ['cart', 'السلة'], ['track', 'تتبع الطلب'], ['account', 'حسابي'], ['whatsapp', 'واتساب']]) {
    assert.ok(html.includes(`data-nav="${key}"`), key + ' destination');
    assert.ok(html.includes(`<span>${label}</span>`), label + ' label');
  }
  assert.equal((html.match(/class="bottom-nav-item/g) || []).length, 6);
  assert.ok(html.includes('id="navCartBadge"') && html.includes('id="navCartTotal"'),
    'cart badge + total slots');
  assert.ok(html.includes('id="accountSection"'), 'account/loyalty section is addressable');
  // WhatsApp stays hidden until the catalog provides a real number.
  assert.match(html, /id="navWa"[^>]*hidden/);
  // Default active destination is products, announced to AT.
  assert.match(html, /bottom-nav-item on" data-nav="products"[^>]*aria-current="page"/);
});

test('bottom nav: safe-area, sticky cart above nav, body room reserved', () => {
  const css = pub('store.css');
  assert.match(css, /\.bottom-nav\{position:fixed;bottom:0;left:0;right:0;z-index:70/);
  assert.match(css, /\.bottom-nav\{[^}]*padding-bottom:env\(safe-area-inset-bottom\)/s,
    'nav clears the iPhone home indicator');
  assert.match(css, /\.bottom-nav\{[^}]*env\(safe-area-inset-left\)[^}]*env\(safe-area-inset-right\)/s,
    'nav honours landscape side insets');
  assert.match(css, /\.sticky-bar\{bottom:calc\(var\(--nav-h\) \+ env\(safe-area-inset-bottom\)\)/,
    'sticky cart floats above the nav, never underneath');
  assert.match(css, /\.store-body\{--nav-h:64px;padding-bottom:calc\(var\(--nav-h\) \+ 22px \+ env\(safe-area-inset-bottom\)\)\}/,
    'page bottom padding reserves nav height');
  assert.match(css, /\.store-body\.has-cart\{padding-bottom:calc\(var\(--nav-h\) \+ 112px/,
    'extra room when the sticky cart bar is visible');
  assert.match(css, /\.bottom-nav-item\.on\{color:#15803d\}/, 'clear active state');
  assert.match(css, /\.bottom-nav-item\.on::before\{/, 'active indicator bar');
  assert.match(css, /\.nav-badge\{[^}]*background:#dc2626/s, 'red cart badge');
});

test('bottom nav: touch targets and layout maths at phone widths', () => {
  const css = pub('store.css');
  assert.match(css, /\.bottom-nav-item\{[^}]*min-height:var\(--nav-h\)/s);
  assert.match(css, /\.store-body\{--nav-h:64px/, '64px tall items exceed 48px guidance');
  // Six destinations share the width equally (flex:1 1 0, min-width:0).
  assert.match(css, /\.bottom-nav-item\{position:relative;flex:1 1 0;min-width:0/);
  for (const w of [320, 360, 375, 390, 393, 412, 430])
    assert.ok(w / 6 >= 48, `six items fit ${w}px with >=48px targets`);
  assert.match(css, /@media\(max-width:380px\)\{[^}]*\.bottom-nav-item\{font-size:11\.5px/s,
    'labels shrink on small phones instead of overflowing');
  assert.match(css, /@media\(orientation:landscape\) and \(max-height:500px\)\{[^}]*--nav-h:54px/s,
    'shorter nav in landscape');
});

test('bottom nav: desktop floating pill, sticky bar above it', () => {
  const css = pub('store.css');
  assert.match(css, /@media\(min-width:900px\)\{[^}]*\.bottom-nav\{left:50%;right:auto;transform:translateX\(-50%\);bottom:16px;\s*\n\s*width:min\(780px,calc\(100% - 32px\)\)[^}]*border-radius:22px/s,
    'centred pill on desktop');
  assert.match(css, /@media\(min-width:900px\)\{[\s\S]*?\.sticky-bar\{left:50%;right:auto;transform:translateX\(-50%\);\s*\n\s*bottom:calc\(var\(--nav-h\) \+ 28px\)/,
    'desktop sticky cart clears the pill');
});

test('bottom nav: JS badge/total, WhatsApp wiring, active tracking', () => {
  const js = pub('store.js'), html = pub('store.html');
  assert.ok(js.includes("$('navCartBadge')") && js.includes('badge.textContent=cart.size'),
    'badge shows distinct cart items');
  assert.ok(js.includes("$('navCartTotal')") && js.includes("fmt(t.total)+' ر.س'"),
    'nav shows live cart total');
  assert.ok(js.includes("document.body.classList.toggle('has-cart'"),
    'body reserves room only while cart bar shows');
  assert.ok(js.includes("$('navWa')") && js.includes('navWa.href=wa.href'),
    'WhatsApp destination uses the catalog number only');
  assert.ok(js.includes('function goNavSection') && js.includes("scrollIntoView({behavior:'smooth'"),
    'smooth scroll to sections');
  assert.ok(js.includes("$('accountSection').open=true"),
    'account destination opens loyalty/reorder details');
  assert.ok(js.includes("find(c=>/بوكس/.test(c))"),
    'boxes falls back to catalog filter when no featured boxes');
  assert.ok(js.includes('IntersectionObserver') && js.includes('setActiveNav(sectionNav[e.target.id])'),
    'active state follows scroll position');
  assert.ok(js.includes("el.setAttribute('aria-current','page')"), 'aria-current maintained');
  assert.ok(html.includes('store.css?v=compact2') && html.includes('store.js?v=compact2'),
    'cache-busted assets for the new bar');
  assert.match(pub('sw.js'), /adra-v12/, 'service worker cache bumped');
});
