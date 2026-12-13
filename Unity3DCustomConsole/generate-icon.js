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
 * Outputs: assets/icon.ico (16..256) and assets/icon-256.png with the raised
 * frame baked in (see frameOf), assets/logo.png
 * (20 px toolbar, plus 30/40 px for 1.5x/2x displays), assets/logo-96.png
 * (empty-state hero, plus 144/192 px) -- each drawn at its own size, so the
 * pixelated rendering rule never upscales a bitmap -- and the retro cursors
 * assets/cursor-{default,pointer,text}.png (32 px, the same pixel art as
 * markdown-viewer / general-utils), referenced from theme.json; and the in-app
 * pixel icons assets/ico-<name>[@1.25x|@1.5x|@2x].png (see ICONS), coloured
 * from theme.json.
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

// -- Palette (background mirrors theme.json --bg) ------------------------------
const BODY = [0x1c, 0x1c, 0x1c];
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

// -- In-app pixel icons (toolbar, level gutter, checkbox, tab close) ---------------
// One char per pixel, "." = clear. Colours are read from theme.json, so an icon
// can never drift from the chrome it sits in. Monochrome glyphs (clear, follow,
// gear, search, x) carry no outline, like the text beside them; coloured icons
// get the black outline Win95 icons had. Every icon is written at 1x, 1.25x,
// 1.5x and 2x for srcset / image-set: 1x and 2x are exact pixel copies, the two
// fractional scales are area-sampled (pixel art cannot land on half pixels, and
// nearest-neighbour would make one stroke 1 px and its twin 2 px).
function readTheme() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(__dirname, "theme.json"), "utf8"));
    return (parsed && parsed.dark) || {};
  } catch (err) {
    return {};
  }
}
const THEME = readTheme();

function themeRgb(name, fallback) {
  const v = typeof THEME[name] === "string" ? THEME[name].trim() : "";
  const h = /^#[0-9a-f]{6}$/i.test(v) ? v.slice(1) : fallback;
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));

const INK = {
  k: themeRgb("--sh-outer", "000000"),
  w: themeRgb("--text-bright", "e4d8d7"),
  t: themeRgb("--text", "c5b3b2"),
  g: themeRgb("--text-dim", "a8a8a8"),
  m: themeRgb("--text-muted", "7d7d7d"),
  r: themeRgb("--accent", "ff4444"),
  y: themeRgb("--warn-fg", "e8b44c"),
  e: themeRgb("--err-fg", "ff6b6b"),
  f: themeRgb("--fav", "f2c94c"),
  b: themeRgb("--tok-link", "8fb4d9"),
  W: themeRgb("--on-accent", "ffffff"),
};
INK.u = mix(INK.f, INK.k, 0.08);
INK.U = mix(INK.f, INK.k, 0.38);

const ICONS = {
  // level icons: the toolbar's level toggles and the row gutter share them
  "lvl-log": [
    "............",
    "............",
    "gg..gggggggg",
    "gg..gggggggg",
    "............",
    "............",
    "gg..gggggg..",
    "gg..gggggg..",
    "............",
    "............",
    "gg..ggggggg.",
    "gg..ggggggg.",
  ],
  "lvl-warn": [
    "............",
    ".....kk.....",
    "....kyyk....",
    "....kyyk....",
    "...kykkyk...",
    "...kykkyk...",
    "..kyykkyyk..",
    "..kyykkyyk..",
    ".kyyyyyyyyk.",
    ".kyyykkyyyk.",
    "kyyyyyyyyyyk",
    "kkkkkkkkkkkk",
  ],
  "lvl-error": [
    "...kkkkkk...",
    ".kkeeeeeekk.",
    ".keeeeeeeek.",
    "keeWWeeWWeek",
    "keeeWWWWeeek",
    "keeeeWWeeeek",
    "keeeeWWeeeek",
    "keeeWWWWeeek",
    "keeWWeeWWeek",
    ".keeeeeeeek.",
    ".kkeeeeeekk.",
    "...kkkkkk...",
  ],
  // toolbar
  clear: [
    "....tttt....",
    "..tttttttt..",
    ".ttt....ttt.",
    ".tttt....tt.",
    "tt.ttt....tt",
    "tt..ttt...tt",
    "tt...ttt..tt",
    "tt....ttt.tt",
    ".tt....tttt.",
    ".ttt....ttt.",
    "..tttttttt..",
    "....tttt....",
  ],
  follow: [
    "....tttt....",
    "....tttt....",
    "....tttt....",
    "....tttt....",
    ".tttttttttt.",
    "..tttttttt..",
    "...tttttt...",
    "....tttt....",
    ".....tt.....",
    "............",
    "tttttttttttt",
    "tttttttttttt",
  ],
  fav: [
    ".....kk.....",
    "....kffk....",
    "....kffk....",
    "kkkkkffkkkkk",
    "kffffffffffk",
    ".kffffffffk.",
    "..kffffffk..",
    "..kffffffk..",
    ".kfffkkfffk.",
    ".kffk..kffk.",
    "kffk....kffk",
    "kkk......kkk",
  ],
  // Stop loops: a stop-sign octagon with the media "stop" square (Clear is an outline ring with a
  // slash, so the two never read alike icon-only), grey at rest; "stop-on" (red) while a stop is pending
  stop: [
    "...kkkkkk...",
    "..kmmmmmmk..",
    ".kmmmmmmmmk.",
    "kmmmmmmmmmmk",
    "kmmmWWWWmmmk",
    "kmmmWWWWmmmk",
    "kmmmWWWWmmmk",
    "kmmmWWWWmmmk",
    "kmmmmmmmmmmk",
    ".kmmmmmmmmk.",
    "..kmmmmmmk..",
    "...kkkkkk...",
  ],
  "stop-on": [
    "...kkkkkk...",
    "..krrrrrrk..",
    ".krrrrrrrrk.",
    "krrrrrrrrrrk",
    "krrrWWWWrrrk",
    "krrrWWWWrrrk",
    "krrrWWWWrrrk",
    "krrrWWWWrrrk",
    "krrrrrrrrrrk",
    ".krrrrrrrrk.",
    "..krrrrrrk..",
    "...kkkkkk...",
  ],
  save: [
    "kkkkkkkkkkk.",
    "kbkggggggkbk",
    "kbkgkkgggkbk",
    "kbkgkkgggkbk",
    "kbbkkkkkkbbk",
    "kbbbbbbbbbbk",
    "kbkkkkkkkkbk",
    "kbkwwwwwwkbk",
    "kbkwkkkkwkbk",
    "kbkwwwwwwkbk",
    "kbkwwwwwwkbk",
    "kkkkkkkkkkkk",
  ],
  load: [
    "............",
    "kkkkk.......",
    "kUUUUkkkkkk.",
    "kUUUUUUUUUUk",
    "kkkkkkkkkkkk",
    "kuuuuuuuuuuk",
    "kuuuuuuuuuuk",
    "kuuuuuuuuuuk",
    "kuuuuuuuuuuk",
    "kuuuuuuuuuuk",
    "kkkkkkkkkkkk",
    "............",
  ],
  gear: [
    ".....tt.....",
    ".tt.tttt.tt.",
    ".tttttttttt.",
    "..tttttttt..",
    ".tttt..tttt.",
    "tttt....tttt",
    "tttt....tttt",
    ".tttt..tttt.",
    "..tttttttt..",
    ".tttttttttt.",
    ".tt.tttt.tt.",
    ".....tt.....",
  ],
  search: [
    "..mmmm......",
    ".mmmmmm.....",
    "mm....mm....",
    "mm....mm....",
    "mm....mm....",
    "mm....mm....",
    ".mmmmmm.....",
    "..mmmmmm....",
    "......mmm...",
    ".......mmm..",
    "........mmm.",
    ".........mm.",
  ],
  // tab close and the mirror checkbox's tick
  x: [
    "tt....tt",
    ".tt..tt.",
    "..tttt..",
    "...tt...",
    "...tt...",
    "..tttt..",
    ".tt..tt.",
    "tt....tt",
  ],
  check: [
    ".........",
    ".......ww",
    "......www",
    "w....www.",
    "ww..www..",
    "wwwwww...",
    ".wwww....",
    "..ww.....",
    ".........",
  ],
};
const ICON_SCALES = [[1, ""], [1.25, "@1.25x"], [1.5, "@1.5x"], [2, "@2x"]];

// Area-weighted resample of a pixel grid: output pixel (x, y) covers grid cells
// [x / scale, (x + 1) / scale); colour is the coverage-weighted mean of the inked
// cells, alpha their share of the pixel.
function renderGrid(grid, scale) {
  const n = grid.length;
  const size = Math.round(n * scale);
  const px = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const gx0 = x / scale, gx1 = (x + 1) / scale, gy0 = y / scale, gy1 = (y + 1) / scale;
      let r = 0, g = 0, b = 0, a = 0;
      for (let gy = Math.floor(gy0); gy < Math.min(n, Math.ceil(gy1 - 1e-9)); gy++) {
        for (let gx = Math.floor(gx0); gx < Math.min(n, Math.ceil(gx1 - 1e-9)); gx++) {
          const ink = INK[grid[gy][gx]];
          if (!ink) continue;
          const cover = (Math.min(gx1, gx + 1) - Math.max(gx0, gx)) * (Math.min(gy1, gy + 1) - Math.max(gy0, gy));
          r += ink[0] * cover;
          g += ink[1] * cover;
          b += ink[2] * cover;
          a += cover;
        }
      }
      const i = (y * size + x) * 4;
      if (a > 0) {
        px[i] = Math.round(r / a);
        px[i + 1] = Math.round(g / a);
        px[i + 2] = Math.round(b / a);
      }
      px[i + 3] = Math.round(Math.min(1, a * scale * scale) * 255);
    }
  }
  return { size, px };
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
for (const [name, grid] of Object.entries(ICONS)) {
  if (grid.some((row) => row.length !== grid.length)) throw new Error("icon " + name + " is not square");
  for (const [scale, suffix] of ICON_SCALES) {
    const out = renderGrid(grid, scale);
    fs.writeFileSync(path.join(outDir, "ico-" + name + suffix + ".png"), encodePng(out.size, out.px));
  }
}
