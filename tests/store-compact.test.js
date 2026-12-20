'use strict';
/* Compact store cards (2026-12-20): Abu Mane' — bottom nav fits, but
 * item cards were too wide/tall. Dense 3-column phone grid (2 under
 * 360px), featured boxes 2-across, ~50px art, compressed type, every
 * tap target still >=48px, price/unit/minimum/availability readable,
 * no horizontal overflow. Bottom nav rules are pinned unchanged in
 * store-bottom-nav.test.js. No physical device: CSS rules + layout
 * maths + a box-model visible-items estimate are pinned here. */
const test = require('node:test'); const assert = require('node:assert');
const fs = require('node:fs'); const path = require('node:path');
const pub = f => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');

test('compact: dense grid — 3 columns on phones, 2 under 360px, boxes 2-across', () => {
  const css = pub('store.css');
  const compact = css.slice(css.indexOf('Compact product cards'));
  assert.match(compact, /\.product-grid\{grid-template-columns:repeat\(3,1fr\);gap:6px\}/,
    'three product columns on phones');
  assert.match(compact, /@media\(max-width:359px\)\{\s*\n\s*\.product-grid\{grid-template-columns:repeat\(2,1fr\)/,
    'two columns only on very small phones');
  assert.match(compact, /\.featured-grid\{grid-template-columns:repeat\(2,1fr\);gap:8px\}/,
    'featured boxes balanced 2-across, not one full-width card');
  assert.match(compact, /#catalogSection,#featuredSection\{padding:10px 8px\}/,
    'section padding compressed so columns get the width');
});

test('compact: smaller art/type/padding, price and minimum stay readable', () => {
  const css = pub('store.css'), js = pub('store.js');
  const compact = css.slice(css.indexOf('Compact product cards'));
  assert.match(compact, /\.p-art\{height:50px\}/, 'art 86px -> 50px');
  assert.match(compact, /\.featured-grid \.p-art\{height:62px\}/, 'box art 62px');
  assert.match(compact, /\.p-body\{padding:6px 3px 7px;gap:2px\}/);
  assert.match(compact, /\.p-body h3\{font-size:13\.5px;line-height:1\.25/);
  assert.match(compact, /-webkit-line-clamp:2/, 'name/meta clamp to two lines');
  assert.match(compact, /\.p-price\{font-size:16px/, 'price still prominent');
  assert.match(compact, /\.p-meta\{font-size:11px/, 'unit/minimum still legible');
  assert.match(compact, /\.p-avail\{font-size:11px[^}]*white-space:nowrap/s);
  // Short labels so narrow cards do not wrap into tall stacks; the
  // minimum stays in the meta line and in the add button aria-label.
  assert.ok(js.includes('>إضافة للسلة</button>'), 'short add label');
  assert.ok(js.includes('يبدأ بـ${min}'), 'minimum announced on add');
  assert.ok(js.includes('حد أدنى ${p.min_qty}'), 'minimum visible in meta');
  assert.ok(js.includes("text:'يُؤكد عند الطلب'"), 'short availability label');
  assert.ok(js.includes('متوفر: ${fmt(a.remaining_est)}'), 'short stock label');
});

test('compact: every tap target stays >=48px in the dense grid', () => {
  const css = pub('store.css');
  const compact = css.slice(css.indexOf('Compact product cards'));
  assert.match(compact, /\.add-btn\{min-height:48px/, 'add button 48px tall');
  assert.match(compact, /\.product-grid \.stepper button\{width:48px;height:48px/,
    'qty +/- buttons full 48px');
  assert.match(compact, /\.product-grid \.stepper input\{position:absolute;left:50%;top:50%;\s*\n\s*transform:translate\(-50%,-50%\);width:38px;height:38px;min-height:38px;\s*\n\s*padding:0;font-size:16px/,
    'qty field is a centred pill, 16px so iOS does not zoom');
  assert.match(compact, /\.quick-row button\{min-height:48px/, 'quick +10/+20 stay 48px');
  assert.match(compact, /\.featured-grid \.stepper button\{width:48px;height:48px/);
  assert.match(compact, /\.cat-chip\{padding:8px 14px;font-size:15px\}/,
    'category chips keep their 48px min-height from the base rule');
  assert.match(css, /\.cat-chip\{[^}]*min-height:48px/s);
});

test('compact: layout maths fits 320-430px without horizontal overflow', () => {
  // Overhead: main inline padding 6*2 + section padding 8*2 = 28px.
  // Card inner width = column - body padding 3*2 - borders 3px.
  const layout = w => {
    const cols = w < 360 ? 2 : 3;
    const col = (w - 28 - (cols - 1) * 6) / cols;
    const inner = col - 9;
    const featuredCol = (w - 28 - 8) / 2;
    return { cols, col, inner, featuredCol };
  };
  for (const w of [320, 360, 375, 390, 393, 412, 430]) {
    const { cols, inner, featuredCol } = layout(w);
    assert.ok(inner >= 96, `${w}px: 48+48 stepper buttons fit inner ${inner.toFixed(1)}px`);
    assert.ok(featuredCol - 16 - 3 >= 96 + 12,
      `${w}px: featured stepper + qty field fit`);
    assert.equal(cols, w < 360 ? 2 : 3);
  }
  // Exact columns at the widths Abu Mane' cares about.
  assert.ok(Math.abs(layout(360).col - 106.7) < 0.1);
  assert.ok(Math.abs(layout(390).col - 116.7) < 0.1);
  assert.ok(Math.abs(layout(430).col - 130) < 0.1);
});

test('compact: visible items per phone screen roughly double (box model)', () => {
  // Browsing state (add button shown), typical 2-line name.
  // Before: art 86 + body padding 22 + name 21.6 + meta 18.9 +
  // price 26.6 + availability 18.2 + gaps 20 + actions 62 = ~275px,
  // 2 columns, gap 10. After: art 50 + padding 13 + name 33.8 +
  // meta 14.3 (1 line) + price 19.2 + availability 14.3 + gaps 8 +
  // actions 51 = ~204px, 3 columns, gap 6. Usable height = typical
  // viewport minus the 64px bottom nav. Estimate, not a device claim.
  const beforeH = 275, afterH = 204;
  const visible = (viewportH, cardH, gap, cols) =>
    Math.floor((viewportH - 64 + gap) / (cardH + gap)) * cols;
  const cases = [[360, 740, 4, 9], [390, 844, 4, 9], [430, 932, 6, 12]];
  for (const [w, h, before, after] of cases) {
    assert.equal(visible(h, beforeH, 10, 2), before, `${w}px before`);
    assert.equal(visible(h, afterH, 6, 3), after, `${w}px after`);
    assert.ok(after >= before * 2, `${w}px at least doubles`);
  }
});

test('compact: cache-busted assets, bottom nav untouched', () => {
  const html = pub('store.html'), css = pub('store.css');
  assert.ok(html.includes('store.css?v=compact1') && html.includes('store.js?v=compact1'));
  assert.match(pub('sw.js'), /adra-v11/, 'service worker cache bumped');
  // The nav Abu Mane' approved keeps its exact geometry.
  assert.match(css, /\.store-body\{--nav-h:64px;padding-bottom:calc\(var\(--nav-h\) \+ 22px/);
  assert.match(css, /\.bottom-nav-item\{position:relative;flex:1 1 0;min-width:0;min-height:var\(--nav-h\)/);
  assert.match(css, /\.sticky-bar\{bottom:calc\(var\(--nav-h\) \+ env\(safe-area-inset-bottom\)\)/);
});
