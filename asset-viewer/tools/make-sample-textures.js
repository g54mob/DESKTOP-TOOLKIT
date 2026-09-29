/**
 * make-sample-textures.js -- write the sample texture set into samples/Textures.
 *
 * WHY THIS EXISTS
 *
 * The texture half of the app needs something to show, and samples/ is a local
 * folder that never travels (it is in .gitignore, and binaries do not survive
 * the pack.js bundle either). So the samples are GENERATED, the same way the
 * icons are: run this once on a fresh copy and the library has textures again.
 *
 * The set is chosen to exercise the import checklist rather than to look
 * pretty: one clean power-of-two albedo, a cutout with hard alpha, a soft
 * graded alpha, a normal map, a non-power-of-two UI element, one that is not
 * a multiple of four either, and one whose alpha channel is pure waste. Every
 * warning renderImageHud can raise has a file here that raises it.
 *
 *   node tools/make-sample-textures.js
 */

const fs = require("fs");
const path = require("path");
const { PNG } = require("pngjs");

const OUT_DIR = path.resolve(__dirname, "..", "samples", "Textures");

// Deterministic noise: the same files every run, so a screenshot taken today
// can be compared with one taken next month.
let seed = 0x2ec4c4;
function rnd() {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 0x100000000;
}

function makePng(width, height, fill) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const c = fill(x, y);
      png.data[i] = clamp(c[0]);
      png.data[i + 1] = clamp(c[1]);
      png.data[i + 2] = clamp(c[2]);
      png.data[i + 3] = clamp(c.length > 3 ? c[3] : 255);
    }
  }
  return png;
}

function clamp(v) {
  return Math.max(0, Math.min(255, Math.round(v)));
}

/**
 * colorType is explicit on purpose. pngjs keeps an RGBA bitmap internally and
 * writes colour type 6 unless told otherwise, so an "opaque" texture would
 * still ship a full alpha channel -- and the set would then have no file that
 * exercises the no-alpha path (or an honest one that does not waste a quarter
 * of its memory). 2 = RGB, 6 = RGBA.
 */
function write(name, png, colorType) {
  const file = path.join(OUT_DIR, name);
  fs.writeFileSync(file, PNG.sync.write(png, { colorType }));
  const bytes = fs.statSync(file).size;
  console.log(
    "  wrote samples/Textures/" + name.padEnd(32) +
    png.width + "x" + png.height + "  " + (colorType === 2 ? "RGB " : "RGBA") +
    "  " + (bytes / 1024).toFixed(1) + " KB"
  );
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

// -- 1. Crate albedo: 512 square, opaque, tiling planks ----------------------

function crate() {
  const size = 512;
  const grain = new Float32Array(size * size);
  for (let i = 0; i < grain.length; i++) grain[i] = rnd();
  return makePng(size, size, (x, y) => {
    const plank = Math.floor(y / 64);
    const gap = y % 64 < 3 || x % 512 < 2;
    const g = grain[y * size + x];
    const streak = Math.sin((x + plank * 37) * 0.08 + g * 1.5) * 8;
    let base = [124 + streak, 86 + streak * 0.7, 52 + streak * 0.4];
    if (gap) base = [38, 26, 18];
    // Iron bands down both sides, with rivets.
    const band = x < 46 || x > size - 47;
    if (band) {
      const shade = 96 + Math.sin(y * 0.4) * 6 + g * 10;
      base = [shade, shade * 1.02, shade * 1.06];
      const rx = x < 46 ? 23 : size - 24;
      const ry = Math.round((y - 32) / 64) * 64 + 32;
      const d = Math.hypot(x - rx, y - ry);
      if (d < 7) {
        const lit = 150 + (7 - d) * 9 - (x - rx) * 2 - (y - ry) * 2;
        base = [lit, lit * 1.02, lit * 1.05];
      }
    }
    return [base[0] + g * 10 - 5, base[1] + g * 10 - 5, base[2] + g * 10 - 5];
  });
}

// -- 2. Leaf: cutout alpha, hard edges (0 or 255) ----------------------------

function leaf() {
  const size = 256;
  return makePng(size, size, (x, y) => {
    const u = (x / size) * 2 - 1;
    const v = (y / size) * 2 - 1;
    // Pointed ellipse, so the silhouette reads as foliage and not as a blob.
    const shape = (u * u) / 0.36 + (v * v) / 0.92 + Math.abs(v) * 0.25;
    const inside = shape < 1;
    if (!inside) return [0, 0, 0, 0];
    // A midrib with side veins fanning off it, rather than a sine wave: this
    // is test data, but a leaf that does not read as a leaf is a bad test of
    // a texture viewer.
    const rib = Math.sin(v * 1.2) * 0.03;
    const side = (v * 5.5 + Math.abs(u - rib) * 4.5) % 1;
    const vein = Math.abs(u - rib) < 0.022 ||
      (Math.abs(u - rib) > 0.03 && (side < 0.055 || side > 0.945));
    const lit = 0.55 + 0.45 * (1 - shape);
    const g = 120 + 90 * lit;
    return vein
      ? [74 * lit, 108 * lit, 52 * lit, 255]
      : [46 + 40 * lit, g, 44 + 30 * lit, 255];
  });
}

// -- 3. Smoke puff: graded alpha ---------------------------------------------

function smoke() {
  const size = 256;
  return makePng(size, size, (x, y) => {
    const u = (x / size) * 2 - 1;
    const v = (y / size) * 2 - 1;
    const d = Math.hypot(u, v);
    const puff =
      0.62 +
      Math.sin(Math.atan2(v, u) * 5 + d * 4) * 0.06 +
      Math.sin(Math.atan2(v, u) * 9) * 0.035;
    const a = (1 - smoothstep(puff * 0.45, puff, d)) * 235;
    const light = 150 + 70 * (1 - d) + rnd() * 12;
    return [light * 0.92, light * 0.95, light, a];
  });
}

// -- 4. Normal map: 1024 square, tangent space -------------------------------

function normalMap() {
  const size = 1024;
  const height = (x, y) => {
    const cell = 128;
    const cx = Math.floor(x / cell) * cell + cell / 2;
    const cy = Math.floor(y / cell) * cell + cell / 2;
    const d = Math.hypot(x - cx, y - cy) / (cell * 0.42);
    const dome = d < 1 ? Math.cos(d * Math.PI * 0.5) : 0;
    const groove = Math.max(0, 1 - Math.abs(((x + y) % 64) - 32) / 6) * 0.15;
    return dome * 0.8 - groove;
  };
  return makePng(size, size, (x, y) => {
    // Central differences, the same way any baker builds a normal from height.
    const dx = height(x + 1, y) - height(x - 1, y);
    const dy = height(x, y + 1) - height(x, y - 1);
    const strength = 2.2;
    const nx = -dx * strength;
    const ny = -dy * strength;
    const nz = 1;
    const len = Math.hypot(nx, ny, nz);
    return [((nx / len) * 0.5 + 0.5) * 255, ((ny / len) * 0.5 + 0.5) * 255, ((nz / len) * 0.5 + 0.5) * 255];
  });
}

// -- 5. UI badge: non-power-of-two, still a multiple of four -----------------

function uiBadge() {
  const w = 300;
  const h = 180;
  return makePng(w, h, (x, y) => {
    const r = 26;
    const dx = Math.max(r - x, x - (w - 1 - r), 0);
    const dy = Math.max(r - y, y - (h - 1 - r), 0);
    const d = Math.hypot(dx, dy);
    if (d > r) return [0, 0, 0, 0];
    const edge = 1 - smoothstep(r - 2.5, r, d);
    const border = d > r - 5 || x < 4 || y < 4 || x > w - 5 || y > h - 5;
    const grad = y / h;
    if (border) return [46 + 40 * grad, 196 - 40 * grad, 196 - 30 * grad, 255 * edge];
    const face = 34 + 26 * (1 - grad);
    return [face, face + 6, face + 8, 235 * edge];
  });
}

// -- 6. Scorch decal: neither a power of two NOR a multiple of four ----------

function scorch() {
  const w = 130;
  const h = 70;
  return makePng(w, h, (x, y) => {
    const u = (x / w) * 2 - 1;
    const v = (y / h) * 2 - 1;
    const d = Math.hypot(u, v * 1.15) + Math.sin(Math.atan2(v, u) * 7) * 0.08;
    const a = (1 - smoothstep(0.35, 1, d)) * 225;
    const soot = 26 + rnd() * 26 + (1 - d) * 18;
    return [soot * 1.1, soot * 0.92, soot * 0.8, a];
  });
}

// -- 7. Icon with a wasted alpha channel -------------------------------------

function wastedAlphaIcon() {
  const size = 64;
  return makePng(size, size, (x, y) => {
    // A gear, drawn opaque on an opaque background: RGBA, but every texel is
    // alpha 255 -- exactly the waste the texture panel calls out.
    const u = x - 31.5;
    const v = y - 31.5;
    const d = Math.hypot(u, v);
    const teeth = 20 + Math.cos(Math.atan2(v, u) * 8) * 4;
    const body = d < teeth;
    const bore = d < 7;
    if (bore) return [26, 32, 34, 255];
    if (body) {
      const lit = 150 + (teeth - d) * 3 - v * 1.4;
      return [lit * 0.72, lit * 0.86, lit * 0.9, 255];
    }
    return [18, 22, 24, 255];
  });
}

// -- Main --------------------------------------------------------------------

fs.mkdirSync(OUT_DIR, { recursive: true });

// RGB where the texture is genuinely opaque, RGBA where the alpha channel is
// carrying something -- plus the one deliberate offender at the end.
write("Crate_Albedo_512.png", crate(), 2);
write("Metal_Normal_1024.png", normalMap(), 2);
write("Foliage_Leaf_cutout_256.png", leaf(), 6);
write("Smoke_Soft_256.png", smoke(), 6);
write("UI_Badge_300x180.png", uiBadge(), 6);
write("Decal_Scorch_130x70.png", scorch(), 6);
write("Icon_Gear_wasted_alpha_64.png", wastedAlphaIcon(), 6);

console.log("\nDone. Seven sample textures in samples/Textures.");
