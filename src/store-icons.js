'use strict';
/* Store PWA icons + iOS splash screens, generated as real PNGs in code.
 * iOS Safari ignores SVG manifest icons for the home screen, and the
 * GitHub snapshot push only carries UTF-8 text, so binary icon files
 * cannot ship in public/. Generating them here keeps apple-touch-icon,
 * manifest PNG icons and apple-touch-startup-image working everywhere
 * (local handler and Vercel) with zero dependencies: a minimal PNG
 * encoder (zlib deflate + CRC32) and a per-pixel leaf motif matching
 * the store hero. Results are cached in-process and by CDN headers. */
const zlib = require('node:zlib');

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
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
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

/* Leaf motif in unit space: rotated ellipses (leaves/rolls) + gold dots
 * on a deep-green diagonal gradient, echoing the store hero art. */
const LEAVES = [
  { x: 0.34, y: 0.52, rx: 0.13, ry: 0.30, rot: -0.45, c: [34, 197, 94] },
  { x: 0.50, y: 0.46, rx: 0.13, ry: 0.32, rot: -0.15, c: [22, 163, 74] },
  { x: 0.66, y: 0.52, rx: 0.13, ry: 0.30, rot: 0.18, c: [21, 128, 61] },
];
const DOTS = [
  { x: 0.38, y: 0.30, r: 0.045 }, { x: 0.52, y: 0.25, r: 0.045 },
  { x: 0.66, y: 0.30, r: 0.045 },
];
function pixel(u, v, pad) {
  // Diagonal gradient #14532d -> #166534 -> #3f6212
  const t = (u + v) / 2;
  let r = 20 + (63 - 20) * t, g = 83 + (98 - 83) * t, b = 45 + (18 - 45) * t;
  // Motif lives inside the padded safe zone (maskable icons need ~20%).
  const mu = (u - pad) / (1 - 2 * pad), mv = (v - pad) / (1 - 2 * pad);
  if (mu >= -0.1 && mu <= 1.1 && mv >= -0.1 && mv <= 1.1) {
    // Soft plate shadow under the leaves.
    const px = (mu - 0.5) / 0.36, py = (mv - 0.84) / 0.07;
    if (px * px + py * py < 1) { r *= 0.55; g *= 0.55; b *= 0.55; }
    for (const leaf of LEAVES) {
      const dx = mu - leaf.x, dy = mv - leaf.y;
      const cos = Math.cos(leaf.rot), sin = Math.sin(leaf.rot);
      const lx = (dx * cos - dy * sin) / leaf.rx;
      const ly = (dx * sin + dy * cos) / leaf.ry;
      const d = lx * lx + ly * ly;
      if (d < 1) {
        // Taper toward the leaf tip and add a centre vein.
        const vein = Math.abs(lx) < 0.10 ? 0.75 : 1;
        const shade = (0.82 + 0.18 * (1 - d)) * vein;
        [r, g, b] = leaf.c.map(c => c * shade);
      }
    }
    for (const dot of DOTS) {
      const dx = mu - dot.x, dy = mv - dot.y;
      if (dx * dx + dy * dy < dot.r * dot.r) { r = 250; g = 204; b = 21; }
    }
  }
  return [r, g, b];
}
function render(width, height, pad) {
  // Compute at most ~640px wide, then nearest-upscale: splash screens
  // are a flat motif, so this is visually identical and ~4x faster.
  const scale = Math.min(1, 640 / width);
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const small = Buffer.alloc(w * h * 4);
  // Splash screens are tall: keep the motif square and centred.
  const side = Math.min(w, h);
  const ox = (w - side) / 2, oy = (h - side) / 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = (x - ox) / side, v = (y - oy) / side;
      const [r, g, b] = pixel(Math.min(1, Math.max(0, u)), Math.min(1, Math.max(0, v)), pad);
      const i = (y * w + x) * 4;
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
/* Square icon; maskable variant keeps the motif in the safe zone. */
function storeIconPng(size, maskable = false) {
  return cached(`icon:${size}:${maskable ? 'm' : 'a'}`,
    () => render(size, size, maskable ? 0.20 : 0.06));
}
function storeSplashPng(width, height) {
  return cached(`splash:${width}x${height}`, () => render(width, height, 0.16));
}
const ICON_SIZES = [180, 192, 512];
const SPLASH_SIZES = [
  [750, 1334], [828, 1792], [1125, 2436], [1170, 2532], [1179, 2556],
  [1242, 2208], [1242, 2688], [1284, 2778], [1290, 2796],
];
module.exports = { storeIconPng, storeSplashPng, ICON_SIZES, SPLASH_SIZES };
