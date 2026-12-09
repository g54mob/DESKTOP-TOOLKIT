/**
 * generate-icon.js
 * Renders the Unity3DCustomConsole icon set into assets/ with no dependencies
 * (Node zlib for PNG deflate, a hand-built ICO container around PNG frames).
 *
 * Design (user reference, 2026-12-09): minimal -- a full-bleed dark square, the
 * white 2017-2021 Unity cube in the upper middle and a red bar under it (the
 * console line). Sizes <= 40 px (16..32 ico frames, the 20/30/40 toolbar logo)
 * enlarge both so they stay legible; every srcset set falls on one side of that
 * line. Every shape is drawn from normalised coordinates with supersampling (8x8
 * up to 64 px, 4x4 above), so each size is rendered natively, not scaled.
 *
 * Outputs: assets/icon.ico (16..256), assets/icon-256.png, assets/logo.png
 * (20 px toolbar, plus 30/40 px for 1.5x/2x displays), assets/logo-96.png
 * (empty-state hero, plus 144/192 px) -- each drawn at its own size, so the
 * pixelated rendering rule never upscales a bitmap.
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

// -- Palette (background mirrors theme.json --bg) ------------------------------
const BODY = [0x1b, 0x1c, 0x1f];
const CUBE = [0xf2, 0xf3, 0xf5];
const BAR = [0xef, 0x2b, 0x2b];

// -- Unity cube, 2017-2021 mark ------------------------------------------------
// Rings of simple-icons 5.0.0 icons/unity.svg (CC0, 24x24 viewBox, all straight
// segments): the outline, then the three face cut-outs. Filled even-odd.
const CUBE_RINGS = [
  [[24, 9.533], [21.374, 0], [11.57, 2.555], [10.12, 5.045], [7.175, 5.023], [0, 12],
    [7.176, 18.978], [10.119, 18.955], [11.573, 21.445], [21.373, 23.999], [24, 14.47], [22.508, 12]],
  [[10.356, 5.445], [17.855, 3.571], [13.551, 10.822], [4.94, 10.822]],
  [[10.356, 18.555], [4.94, 13.18], [13.55, 13.18], [17.855, 20.431]],
  [[19.954, 19.251], [15.647, 12.001], [19.954, 4.748], [22.033, 12]],
];

// -- Shapes in unit space ([0,1] x [0,1]) -------------------------------------
// Even-odd ray cast over every ring, the cube placed at (ox, oy) with side s.
function inCube(x, y, ox, oy, s) {
  const u = ((x - ox) / s) * 24;
  const v = ((y - oy) / s) * 24;
  if (u < 0 || u > 24 || v < 0 || v > 24) return false;
  let inside = false;
  for (const ring of CUBE_RINGS) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const p = ring[i];
      const q = ring[j];
      if (p[1] > v !== q[1] > v && u < ((q[0] - p[0]) * (v - p[1])) / (q[1] - p[1]) + p[0]) inside = !inside;
    }
  }
  return inside;
}

// Layers drawn in order; later layers cover earlier ones. Positions measured on
// the 256 px reference: cube 50..186 x 36..168; the bar is wider and lower (31..225 x 192..215).
function layers(size) {
  const small = size <= 40;
  const L = [{ color: BODY, hit: () => true }];
  if (small) {
    L.push({ color: CUBE, hit: (x, y) => inCube(x, y, 0.13, 0.06, 0.66) });
    L.push({ color: BAR, hit: (x, y) => x >= 0.07 && x <= 0.93 && y >= 0.8 && y <= 0.94 });
    return L;
  }
  L.push({ color: CUBE, hit: (x, y) => inCube(x, y, 0.195, 0.135, 0.53) });
  L.push({ color: BAR, hit: (x, y) => x >= 0.12 && x <= 0.88 && y >= 0.75 && y <= 0.84 });
  return L;
}

function render(size) {
  const px = Buffer.alloc(size * size * 4);
  const L = layers(size);
  const SS = size <= 64 ? 8 : 4;
  for (let py = 0; py < size; py++) {
    for (let pxl = 0; pxl < size; pxl++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (pxl + (sx + 0.5) / SS) / size;
          const y = (py + (sy + 0.5) / SS) / size;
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
