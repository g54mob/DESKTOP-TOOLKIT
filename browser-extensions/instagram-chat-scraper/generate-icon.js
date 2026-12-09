/**
 * generate-icon.js
 * Renders the extension icons into assets/ (icon16/32/48/128.png).
 *
 * Design: a rounded square in Instagram's purple -> orange diagonal gradient
 * holding a white speech bubble with a downward "export" arrow cut out of it.
 * Supersampled 4x4 per pixel so edges stay clean at 16 px.
 *
 * Dependency-free: a minimal PNG encoder over Node's zlib.
 * Run: node generate-icon.js   (also wired as the "prebuild" script)
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const OUT_DIR = path.join(__dirname, "assets");
const SIZES = [16, 32, 48, 128];
const SS = 4;

// Gradient stops, bottom-left -> top-right.
const STOPS = [
  [0.0, [0xfe, 0xda, 0x75]],
  [0.25, [0xfa, 0x7e, 0x1e]],
  [0.5, [0xd6, 0x29, 0x76]],
  [0.75, [0x96, 0x2f, 0xbf]],
  [1.0, [0x4f, 0x5b, 0xd5]],
];

function gradient(t) {
  t = Math.max(0, Math.min(1, t));
  for (let i = 1; i < STOPS.length; i++) {
    const [t1, c1] = STOPS[i];
    const [t0, c0] = STOPS[i - 1];
    if (t <= t1) {
      const k = (t - t0) / (t1 - t0);
      return c0.map((v, j) => v + (c1[j] - v) * k);
    }
  }
  return STOPS[STOPS.length - 1][1];
}

function sdRoundRect(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - (hw - r);
  const qy = Math.abs(py - cy) - (hh - r);
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

// Point-in-triangle via edge signs.
function inTri(px, py, a, b, c) {
  const s = (p, q, r) => (p[0] - r[0]) * (q[1] - r[1]) - (q[0] - r[0]) * (p[1] - r[1]);
  const p = [px, py];
  const d1 = s(p, a, b);
  const d2 = s(p, b, c);
  const d3 = s(p, c, a);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

// Shape sampled in unit space (0..1). Returns [r,g,b,a] in 0..255 / 0..1.
function sample(u, v, size) {
  if (sdRoundRect(u, v, 0.5, 0.5, 0.5, 0.5, 0.22) > 0) return null;
  const g = gradient((u + (1 - v)) / 2);
  // Small sizes get a bigger bubble and a bolder arrow so the glyph survives
  // the toolbar's 16/32 px; 48+ keep the finer proportions.
  const k = size <= 16 ? 2 : size <= 32 ? 1 : 0;
  const bw = [0.3, 0.33, 0.36][k];
  const bh = [0.23, 0.25, 0.27][k];

  // Speech bubble: rounded body + tail at bottom-left.
  const body = sdRoundRect(u, v, 0.5, 0.46, bw, bh, [0.13, 0.12, 0.1][k]) <= 0;
  const tail = inTri(u, v, [0.25, 0.6], [0.42, 0.68], [0.18, 0.86]);
  if (!(body || tail)) return [g[0], g[1], g[2], 1];

  // Download arrow cut out of the bubble (shows the gradient through it).
  const stemW = [0.055, 0.075, 0.095][k];
  const stem = Math.abs(u - 0.5) <= stemW && v >= [0.29, 0.27, 0.25][k] && v <= 0.5;
  const hw = [0.14, 0.17, 0.21][k];
  const head = inTri(u, v, [0.5 - hw, 0.45], [0.5 + hw, 0.45], [0.5, [0.61, 0.63, 0.66][k]]);
  if (stem || head) return [g[0], g[1], g[2], 1];
  return [255, 255, 255, 1];
}

// 16 px is drawn by hand on the pixel grid: B = bubble (white), A = arrow
// (gradient shows through), . = background gradient, space = transparent.
const ICON16 = [
  "  ............  ",
  " .............. ",
  "..BBBBBBBBBBBB..",
  "..BBBBBAABBBBB..",
  "..BBBBBAABBBBB..",
  "..BBBBBAABBBBB..",
  "..BBBBBAABBBBB..",
  "..BBBAAAAAABBB..",
  "..BBBBAAAABBBB..",
  "..BBBBBAABBBBB..",
  "..BBBBBBBBBBBB..",
  "..BBBBBBBBBBBB..",
  "..BBB...........",
  "..BB............",
  " .B............ ",
  "  ............  ",
];

function render16() {
  const px = Buffer.alloc(16 * 16 * 4);
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const ch = ICON16[y][x];
      if (ch === " ") continue;
      // Rounded bubble corners: knock out the four outer corner pixels.
      const corner = ch === "B" && (x === 2 || x === 13) && (y === 2 || y === 11) && !(x === 2 && y === 11);
      const c = ch === "B" && !corner ? [255, 255, 255] : gradient(((x + 0.5) / 16 + (1 - (y + 0.5) / 16)) / 2);
      const i = (y * 16 + x) * 4;
      px[i] = Math.round(c[0]);
      px[i + 1] = Math.round(c[1]);
      px[i + 2] = Math.round(c[2]);
      px[i + 3] = 255;
    }
  }
  return px;
}

function render(size) {
  if (size === 16) return render16();
  const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const s = sample((x + (sx + 0.5) / SS) / size, (y + (sy + 0.5) / SS) / size, size);
          if (!s) continue;
          r += s[0]; g += s[1]; b += s[2]; a += 1;
        }
      }
      const i = (y * size + x) * 4;
      if (a > 0) {
        px[i] = Math.round(r / a);
        px[i + 1] = Math.round(g / a);
        px[i + 2] = Math.round(b / a);
        px[i + 3] = Math.round((a / (SS * SS)) * 255);
      }
    }
  }
  return px;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function encodePng(size, rgba) {
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const size of SIZES) {
  fs.writeFileSync(path.join(OUT_DIR, `icon${size}.png`), encodePng(size, render(size)));
}
console.log(`[instagram-chat-scraper] icons written: ${SIZES.map((s) => `icon${s}.png`).join(", ")}`);
