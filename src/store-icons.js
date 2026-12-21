'use strict';
/* Durat Alenab logo PWA icons + iOS splash screens as real PNGs.
 * iOS Safari ignores SVG home-screen icons, and the GitHub snapshot
 * push only carries UTF-8 text, so the real logo ships embedded as a
 * 64-colour palette source (src/logo-data.js) and is composited here
 * onto white with bilinear scaling: emblem (without slogan) for
 * square icons, full logo centred for splash screens. */
const zlib = require('node:zlib');
const { LOGO_JPEG_B64, LOGO_PALETTE, LOGO_W, LOGO_H, LOGO_IDX_B64 } = require('./logo-data');

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++)
    rgba.copy(raw, y * (1 + width * 4) + 1, y * width * 4, (y + 1) * width * 4);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

let logoRgb = null;
function logo() {
  if (!logoRgb) {
    const idx = zlib.inflateSync(Buffer.from(LOGO_IDX_B64, 'base64'));
    logoRgb = Buffer.alloc(LOGO_W * LOGO_H * 3);
    for (let i = 0; i < LOGO_W * LOGO_H; i++) {
      const p = idx[i] * 3;
      logoRgb[i * 3] = LOGO_PALETTE[p];
      logoRgb[i * 3 + 1] = LOGO_PALETTE[p + 1];
      logoRgb[i * 3 + 2] = LOGO_PALETTE[p + 2];
    }
  }
  return logoRgb;
}
/* Bilinear sample of the logo source region [0,sx1]x[0,sy1] at (u,v). */
function sample(u, v, sx1, sy1) {
  const rgb = logo();
  const x = Math.min(sx1 - 1.001, Math.max(0, u * sx1 - 0.5));
  const y = Math.min(sy1 - 1.001, Math.max(0, v * sy1 - 0.5));
  const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
  const at = (xx, yy, c) => rgb[(yy * LOGO_W + xx) * 3 + c];
  const out = [0, 0, 0];
  for (let c = 0; c < 3; c++)
    out[c] = at(x0, y0, c) * (1 - fx) * (1 - fy) + at(x0 + 1, y0, c) * fx * (1 - fy)
      + at(x0, y0 + 1, c) * (1 - fx) * fy + at(x0 + 1, y0 + 1, c) * fx * fy;
  return out;
}
/* White canvas with a logo region fitted inside the given box. */
function render(width, height, regionH, boxW, boxH) {
  // Compute at most ~720px wide, then nearest-upscale (flat logo art).
  const scale = Math.min(1, 720 / width);
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const bw = boxW * scale, bh = boxH * scale;
  const srcAspect = LOGO_W / regionH;
  let dw = bw, dh = dw / srcAspect;
  if (dh > bh) { dh = bh; dw = dh * srcAspect; }
  const ox = (w - dw) / 2, oy = (h - dh) / 2;
  const small = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      let r = 255, g = 255, b = 255;
      if (x >= ox && x < ox + dw && y >= oy && y < oy + dh)
        [r, g, b] = sample((x - ox + 0.5) / dw, (y - oy + 0.5) / dh, LOGO_W, regionH);
      small[i] = r; small[i + 1] = g; small[i + 2] = b; small[i + 3] = 255;
    }
  }
  if (w === width && h === height) return encodePng(width, height, small);
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sy = Math.min(h - 1, Math.floor(y * h / height));
    for (let x = 0; x < width; x++) {
      const sx = Math.min(w - 1, Math.floor(x * w / width));
      small.copy(rgba, (y * width + x) * 4, (sy * w + sx) * 4, (sy * w + sx) * 4 + 4);
    }
  }
  return encodePng(width, height, rgba);
}

const cache = new Map();
function cached(key, make) {
  if (!cache.has(key)) cache.set(key, make());
  return cache.get(key);
}
/* Emblem = logo without the «طازج يومياً» slogan (top ~79.5%). */
const EMBLEM_H = Math.round(LOGO_H * 0.795);
function storeIconPng(size, maskable = false) {
  const pad = maskable ? 0.20 : 0.05;
  return cached(`icon:${size}:${maskable ? 'm' : 'a'}`,
    () => render(size, size, EMBLEM_H, size * (1 - 2 * pad), size * (1 - 2 * pad)));
}
function storeSplashPng(width, height) {
  return cached(`splash:${width}x${height}`,
    () => render(width, height, LOGO_H, width * 0.8, height * 0.62));
}
function logoJpeg() {
  return cached('logo-jpeg', () => Buffer.from(LOGO_JPEG_B64, 'base64'));
}
const ICON_SIZES = [180, 192, 512];
const SPLASH_SIZES = [
  [750, 1334], [828, 1792], [1125, 2436], [1170, 2532], [1179, 2556],
  [1242, 2208], [1242, 2688], [1284, 2778], [1290, 2796],
];
module.exports = { storeIconPng, storeSplashPng, logoJpeg, ICON_SIZES, SPLASH_SIZES };
