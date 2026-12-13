/**
 * generate-icon.js
 * Renders the Instagram Chat Scraper icon set into assets/ with no
 * dependencies (Node zlib for PNG deflate, a hand-built ICO container around
 * PNG frames). Same family as Unity3DCustomConsole: a full-bleed dark square,
 * one white mark and the red bar under it -- here the mark is a chat bubble
 * holding three lines of "text". Sizes <= 40 px enlarge the bubble and drop
 * to two lines so they stay legible. Every shape is drawn from normalised
 * coordinates with supersampling, so each size is rendered natively.
 *
 * Outputs: assets/icon.ico (16..256) and assets/icon-256.png with the raised
 * frame baked in, assets/logo.png (20 px toolbar, plus 30/40 px for 1.5x/2x),
 * assets/logo-96.png (empty-state hero, plus 144/192 px), and the retro
 * cursors assets/cursor-{default,pointer,text}.png referenced from theme.json.
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

// -- Palette (background mirrors theme.json --bg) ------------------------------
const BODY = [0x1c, 0x1c, 0x1c];
const BUBBLE = [0xf2, 0xf3, 0xf5];
const BAR = [0xef, 0x2b, 0x2b];

// -- Shapes in unit space ([0,1] x [0,1]) -------------------------------------
function inRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) * (x - cx) + (y - cy) * (y - cy) <= r * r;
}

function inTriangle(x, y, a, b, c) {
  const s = (p, q, r) => (p[0] - r[0]) * (q[1] - r[1]) - (q[0] - r[0]) * (p[1] - r[1]);
  const pt = [x, y];
  const d1 = s(pt, a, b);
  const d2 = s(pt, b, c);
  const d3 = s(pt, c, a);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

// Layers drawn in order; later layers cover earlier ones.
function layers(size) {
  const small = size <= 40;
  const L = [{ color: BODY, hit: () => true }];
  const box = (x0, y0, x1, y1) => (x, y) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
  if (small) {
    L.push({ color: BUBBLE, hit: (x, y) => inRoundRect(x, y, 0.08, 0.06, 0.92, 0.6, 0.12) || inTriangle(x, y, [0.2, 0.55], [0.2, 0.76], [0.42, 0.55]) });
    L.push({ color: BODY, hit: box(0.22, 0.2, 0.78, 0.28) });
    L.push({ color: BODY, hit: box(0.22, 0.38, 0.62, 0.46) });
    L.push({ color: BAR, hit: box(0.07, 0.82, 0.93, 0.95) });
    return L;
  }
  L.push({ color: BUBBLE, hit: (x, y) => inRoundRect(x, y, 0.15, 0.12, 0.85, 0.6, 0.09) || inTriangle(x, y, [0.26, 0.56], [0.26, 0.72], [0.43, 0.56]) });
  L.push({ color: BODY, hit: box(0.25, 0.22, 0.75, 0.27) });
  L.push({ color: BODY, hit: box(0.25, 0.33, 0.68, 0.38) });
  L.push({ color: BODY, hit: box(0.25, 0.44, 0.56, 0.49) });
  L.push({ color: BAR, hit: box(0.12, 0.76, 0.88, 0.85) });
  return L;
}

// -- Raised frame (index.html --bevel-out around a --face band) -----------------
// The in-app logo gets this frame from CSS (padding + box-shadow), so only the
// desktop icon bakes it in. Proportions of the 96 px logo in its 108 px frame:
// two 1 px bevel rings + a 4 px face band; <= 24 px keeps the outer ring only.
const HI_OUTER = [0x73, 0x73, 0x73];
const HI_INNER = [0x4f, 0x4f, 0x4f];
const SH_INNER = [0x1f, 0x1f, 0x1f];
const SH_OUTER = [0x00, 0x00, 0x00];
const FACE = [0x3a, 0x3a, 0x3a];

function frameOf(size) {
  const w = Math.max(1, Math.round(size / 108));
  const rings = size <= 24 ? 1 : 2;
  const band = size <= 24 ? 0 : Math.max(1, Math.round((size * 4) / 108));
  return { w, rings, margin: w * rings + band };
}

// Shadow sides are listed first in --bevel-out, so they win the corner pixels.
function framePixel(f, size, x, y) {
  const lit = Math.min(x, y);
  const shade = Math.min(size - 1 - x, size - 1 - y);
  if (shade < f.w) return SH_OUTER;
  if (lit < f.w) return HI_OUTER;
  if (f.rings > 1 && shade < 2 * f.w) return SH_INNER;
  if (f.rings > 1 && lit < 2 * f.w) return HI_INNER;
  return Math.min(lit, shade) < f.margin ? FACE : null;
}

function render(size, framed) {
  const px = Buffer.alloc(size * size * 4);
  const L = layers(size);
  const SS = size <= 64 ? 8 : 4;
  const f = framed ? frameOf(size) : { margin: 0 };
  const inner = size - 2 * f.margin;
  for (let py = 0; py < size; py++) {
    for (let pxl = 0; pxl < size; pxl++) {
      const edge = framed && framePixel(f, size, pxl, py);
      if (edge) {
        const i = (py * size + pxl) * 4;
        px[i] = edge[0];
        px[i + 1] = edge[1];
        px[i + 2] = edge[2];
        px[i + 3] = 255;
        continue;
      }
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (pxl - f.margin + (sx + 0.5) / SS) / inner;
          const y = (py - f.margin + (sy + 0.5) / SS) / inner;
          let hit = null;
          for (let k = L.length - 1; k >= 0 && !hit; k--) if (L[k].hit(x, y)) hit = L[k].color;
          if (hit) { r += hit[0]; g += hit[1]; b += hit[2]; a += 1; }
        }
      }
      const i = (py * size + pxl) * 4;
      if (a > 0) {
        px[i] = Math.round(r / a);
        px[i + 1] = Math.round(g / a);
        px[i + 2] = Math.round(b / a);
      }
      px[i + 3] = Math.round((a / (SS * SS)) * 255);
    }
  }
  return px;
}

// -- Retro cursors (32 px, hard pixels, no supersampling) -------------------------
// Black outline, white body, one red accent mark (theme.json --accent).
const CUR_BLACK = [0x00, 0x00, 0x00];
const CUR_WHITE = [0xf2, 0xf2, 0xf2];
const CUR_RED = [0xff, 0x44, 0x44];

function renderCursor(type) {
  const size = 32;
  const px = Buffer.alloc(size * size * 4);
  const fill = (x0, y0, x1, y1, c) => {
    for (let y = Math.max(0, y0); y <= Math.min(size - 1, y1); y++) {
      for (let x = Math.max(0, x0); x <= Math.min(size - 1, x1); x++) {
        const i = (y * size + x) * 4;
        px[i] = c[0];
        px[i + 1] = c[1];
        px[i + 2] = c[2];
        px[i + 3] = 255;
      }
    }
  };
  const box = (x0, y0, x1, y1) => {
    fill(x0, y0, x1, y1, CUR_BLACK);
    fill(x0 + 1, y0 + 1, x1 - 1, y1 - 1, CUR_WHITE);
  };
  const line = (x0, y0, x1, y1, c) => {
    const dx = Math.abs(x1 - x0), sx = x0 < x1 ? 1 : -1;
    const dy = -Math.abs(y1 - y0), sy = y0 < y1 ? 1 : -1;
    let err = dx + dy;
    for (;;) {
      fill(x0, y0, x0, y0, c);
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 >= dy) { err += dy; x0 += sx; }
      if (e2 <= dx) { err += dx; y0 += sy; }
    }
  };
  const poly = (pts, c) => {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        let inside = false;
        for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
          const [xi, yi] = pts[i], [xj, yj] = pts[j];
          if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
        }
        if (inside) fill(x, y, x, y, c);
      }
    }
  };
  const outlined = (pts, c) => {
    poly(pts, c);
    pts.forEach((p, i) => line(p[0], p[1], pts[(i + 1) % pts.length][0], pts[(i + 1) % pts.length][1], CUR_BLACK));
  };
  if (type === "default") {
    outlined([[1, 1], [1, 24], [7, 18], [12, 29], [16, 27], [11, 17], [20, 17]], CUR_BLACK);
    poly([[3, 4], [3, 20], [7, 15], [12, 26], [13, 25], [9, 15], [16, 15]], CUR_WHITE);
    line(4, 5, 4, 16, CUR_WHITE);
    fill(10, 24, 12, 26, CUR_RED);
  } else if (type === "pointer") {
    box(10, 1, 15, 17);
    box(15, 8, 20, 18);
    box(20, 10, 25, 19);
    box(24, 13, 29, 21);
    outlined([[10, 13], [7, 10], [3, 10], [2, 13], [8, 21], [11, 24]], CUR_WHITE);
    outlined([[7, 14], [28, 14], [28, 22], [24, 29], [11, 29], [7, 23]], CUR_WHITE);
    line(15, 10, 15, 16, CUR_BLACK);
    line(20, 12, 20, 17, CUR_BLACK);
    line(24, 15, 24, 19, CUR_BLACK);
    fill(11, 27, 23, 29, CUR_RED);
  } else if (type === "text") {
    box(6, 2, 25, 6);
    box(14, 5, 18, 26);
    box(6, 25, 25, 29);
    fill(15, 6, 17, 25, CUR_RED);
  }
  return px;
}

// -- PNG encoder ----------------------------------------------------------------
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
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(size, rgba) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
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

// -- ICO container (PNG frames, Vista+) ---------------------------------------
function encodeIco(frames) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  const dir = Buffer.alloc(16 * frames.length);
  let offset = 6 + dir.length;
  frames.forEach((f, i) => {
    const o = i * 16;
    dir[o] = f.size >= 256 ? 0 : f.size;
    dir[o + 1] = f.size >= 256 ? 0 : f.size;
    dir.writeUInt16LE(1, o + 4);
    dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(f.png.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += f.png.length;
  });
  return Buffer.concat([header, dir, ...frames.map((f) => f.png)]);
}

const outDir = path.join(__dirname, "assets");
fs.mkdirSync(outDir, { recursive: true });
const frames = [16, 24, 32, 48, 64, 128, 256].map((size) => ({ size, png: encodePng(size, render(size, true)) }));
fs.writeFileSync(path.join(outDir, "icon.ico"), encodeIco(frames));
fs.writeFileSync(path.join(outDir, "icon-256.png"), frames[frames.length - 1].png);
fs.writeFileSync(path.join(outDir, "logo.png"), encodePng(20, render(20)));
fs.writeFileSync(path.join(outDir, "logo-30.png"), encodePng(30, render(30)));
fs.writeFileSync(path.join(outDir, "logo-40.png"), encodePng(40, render(40)));
fs.writeFileSync(path.join(outDir, "logo-96.png"), encodePng(96, render(96)));
fs.writeFileSync(path.join(outDir, "logo-144.png"), encodePng(144, render(144)));
fs.writeFileSync(path.join(outDir, "logo-192.png"), encodePng(192, render(192)));
for (const type of ["default", "pointer", "text"]) fs.writeFileSync(path.join(outDir, "cursor-" + type + ".png"), encodePng(32, renderCursor(type)));
