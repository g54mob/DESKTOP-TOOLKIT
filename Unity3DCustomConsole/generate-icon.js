/**
 * generate-icon.js
 * Renders the Unity3DCustomConsole icon set into assets/ with no dependencies
 * (Node zlib for PNG deflate, a hand-built ICO container around PNG frames).
 *
 * Design: a dark console window -- rounded frame, an accent title strip, and
 * three "tree rows" (disclosure triangle + coloured bar) indented one level
 * per row, the way an expanded object reads in the app. Every shape is drawn
 * from normalised coordinates with 4x4 supersampling, so each size is rendered
 * natively instead of being scaled from one bitmap.
 *
 * Outputs: assets/icon.ico (16..256), assets/icon-256.png, assets/logo.png
 * (20 px toolbar, plus 30/40 px for 1.5x/2x displays), assets/logo-96.png
 * (empty-state hero, plus 144/192 px) -- each drawn at its own size, so the
 * pixelated rendering rule never upscales a bitmap.
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

// -- Palette (mirrors theme.json dark tokens) ---------------------------------
const FRAME = [0x20, 0x22, 0x27];
const FRAME_EDGE = [0x45, 0x47, 0x4e];
const TITLE = [0x7a, 0xa2, 0xf7];
const TRI = [0xd7, 0xd9, 0xde];
const ROW = [[0xc7, 0x92, 0xea], [0xf0, 0xa3, 0x6c], [0x9d, 0x93, 0xff]];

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
  const small = size <= 24;
  const edge = Math.max(1 / size, 0.045);
  const L = [];
  L.push({ color: FRAME_EDGE, hit: (x, y) => inRoundRect(x, y, 0.03, 0.03, 0.97, 0.97, 0.16) });
  L.push({ color: FRAME, hit: (x, y) => inRoundRect(x, y, 0.03 + edge, 0.03 + edge, 0.97 - edge, 0.97 - edge, 0.16 - edge) });
  L.push({ color: TITLE, hit: (x, y) => y <= 0.24 && inRoundRect(x, y, 0.03 + edge, 0.03 + edge, 0.97 - edge, 0.97 - edge, 0.16 - edge) });
  const rows = small ? [0.42, 0.62, 0.82] : [0.40, 0.58, 0.76];
  const height = small ? 0.12 : 0.09;
  rows.forEach((cy, i) => {
    const indent = 0.13 + i * (small ? 0.12 : 0.1);
    const triW = small ? 0.11 : 0.08;
    L.push({ color: TRI, hit: (x, y) => inTriangle(x, y, [indent, cy - height * 0.8], [indent, cy + height * 0.8], [indent + triW, cy]) });
    const barX0 = indent + triW + (small ? 0.05 : 0.04);
    const barX1 = 0.86 - (small ? 0 : i * 0.08);
    L.push({ color: ROW[i], hit: (x, y) => inRoundRect(x, y, barX0, cy - height / 2, barX1, cy + height / 2, height / 2) });
  });
  return L;
}

function render(size) {
  const px = Buffer.alloc(size * size * 4);
  const L = layers(size);
  const SS = 4;
  for (let py = 0; py < size; py++) {
    for (let pxl = 0; pxl < size; pxl++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (pxl + (sx + 0.5) / SS) / size;
          const y = (py + (sy + 0.5) / SS) / size;
          let hit = null;
          for (const layer of L) if (layer.hit(x, y)) hit = layer.color;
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
const frames = [16, 24, 32, 48, 64, 128, 256].map((size) => ({ size, png: encodePng(size, render(size)) }));
fs.writeFileSync(path.join(outDir, "icon.ico"), encodeIco(frames));
fs.writeFileSync(path.join(outDir, "icon-256.png"), frames[frames.length - 1].png);
fs.writeFileSync(path.join(outDir, "logo.png"), encodePng(20, render(20)));
fs.writeFileSync(path.join(outDir, "logo-30.png"), encodePng(30, render(30)));
fs.writeFileSync(path.join(outDir, "logo-40.png"), encodePng(40, render(40)));
fs.writeFileSync(path.join(outDir, "logo-96.png"), encodePng(96, render(96)));
fs.writeFileSync(path.join(outDir, "logo-144.png"), encodePng(144, render(144)));
fs.writeFileSync(path.join(outDir, "logo-192.png"), encodePng(192, render(192)));
