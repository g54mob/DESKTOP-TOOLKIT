/**
 * generate-icon.js
 * Creates the AssetViewer application icon (PNG files + a Windows .ico bundle).
 *
 * Design: the same chunky retro-Windows frame the sibling apps use -- a hard
 *         cornered 3D-beveled face with a teal title bar and a sunken screen
 *         well -- holding an isometric cube drawn the way the app itself
 *         draws meshes: three shaded faces with bright wireframe edges on
 *         top. A small waveform sits under the cube for the audio half.
 *
 * Everything is plotted on exact pixel boundaries with no anti-aliasing. Detail
 * is dropped at small sizes so the silhouette still reads in a 16px slot.
 *
 * Dependency-free apart from pngjs (declared in package.json), because binary
 * assets never travel in the pack.js bundle -- they are regenerated on launch.
 */

const { PNG } = require("pngjs");
const fs = require("fs");
const path = require("path");

// -- Colour palette (mirrors the CSS custom properties in index.html) --------
const FACE      = { r: 0x3a, g: 0x3a, b: 0x3a };
const HI_OUTER  = { r: 0x8c, g: 0x8c, b: 0x8c };
const HI_INNER  = { r: 0x5e, g: 0x5e, b: 0x5e };
const SH_INNER  = { r: 0x1f, g: 0x1f, b: 0x1f };
const SH_OUTER  = { r: 0x00, g: 0x00, b: 0x00 };
const SCREEN    = { r: 0x10, g: 0x14, b: 0x16 };
const ACCENT    = { r: 0x2e, g: 0xc4, b: 0xc4 };
const ACCENT_DK = { r: 0x10, g: 0x5e, b: 0x5e };

// Cube shading: top lit, then the two side faces falling away.
const CUBE_TOP   = { r: 0x47, g: 0x7a, b: 0x86 };
const CUBE_LEFT  = { r: 0x27, g: 0x47, b: 0x50 };
const CUBE_RIGHT = { r: 0x33, g: 0x5e, b: 0x69 };
const WIRE       = { r: 0x8f, g: 0xf0, b: 0xf0 };
const WAVE       = { r: 0xe0, g: 0xa8, b: 0x3c };

// -- Canvas ------------------------------------------------------------------
function makeCanvas(size) {
  const png = new PNG({ width: size, height: size });
  png.data.fill(0);
  return {
    png,
    size,
    set(x, y, c, alpha) {
      x = Math.round(x);
      y = Math.round(y);
      if (x < 0 || y < 0 || x >= size || y >= size) return;
      const i = (y * size + x) * 4;
      const a = alpha === undefined ? 1 : Math.max(0, Math.min(1, alpha));
      if (a <= 0) return;
      const prevA = png.data[i + 3] / 255;
      const outA = a + prevA * (1 - a);
      png.data[i]     = Math.round((c.r * a + png.data[i]     * prevA * (1 - a)) / outA);
      png.data[i + 1] = Math.round((c.g * a + png.data[i + 1] * prevA * (1 - a)) / outA);
      png.data[i + 2] = Math.round((c.b * a + png.data[i + 2] * prevA * (1 - a)) / outA);
      png.data[i + 3] = Math.round(outA * 255);
    },
  };
}

function fillRect(cv, x0, y0, x1, y1, c) {
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) cv.set(x, y, c, 1);
  }
}

/**
 * Fill a rectangle with a classic multi-band bevel.
 * `raised` picks the light source: true = light top-left (a window face),
 * false = light bottom-right (a sunken well).
 */
function bevelRect(cv, x0, y0, x1, y1, bands, band, raised, face) {
  const outerLight = raised ? HI_OUTER : SH_OUTER;
  const outerDark  = raised ? SH_OUTER : HI_OUTER;
  const innerLight = raised ? HI_INNER : SH_INNER;
  const innerDark  = raised ? SH_INNER : HI_INNER;

  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dl = x - x0, dt = y - y0, dr = x1 - x, db = y1 - y;
      const depth = Math.min(dl, dt, dr, db);
      if (depth >= bands * band) {
        cv.set(x, y, face, 1);
        continue;
      }
      const topLeft = Math.min(dl, dt) <= Math.min(dr, db);
      const ring = Math.floor(depth / band);
      let c;
      if (ring === 0) c = topLeft ? outerLight : outerDark;
      else            c = topLeft ? innerLight : innerDark;
      cv.set(x, y, c, 1);
    }
  }
}

// -- Geometry helpers --------------------------------------------------------

function line(cv, x0, y0, x1, y1, c) {
  x0 = Math.round(x0); y0 = Math.round(y0);
  x1 = Math.round(x1); y1 = Math.round(y1);
  const dx = Math.abs(x1 - x0), sx = x0 < x1 ? 1 : -1;
  const dy = -Math.abs(y1 - y0), sy = y0 < y1 ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    cv.set(x0, y0, c, 1);
    if (x0 === x1 && y0 === y1) break;
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy; x0 += sx; }
    if (e2 <= dx) { err += dx; y0 += sy; }
  }
}

/** Even-odd scanline fill of a convex polygon, sampled at pixel centres. */
function fillPoly(cv, pts, c) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const p of pts) {
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
  }
  for (let y = Math.floor(minY); y <= Math.ceil(maxY); y++) {
    for (let x = Math.floor(minX); x <= Math.ceil(maxX); x++) {
      const px = x + 0.5, py = y + 0.5;
      let inside = false;
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const xi = pts[i][0], yi = pts[i][1];
        const xj = pts[j][0], yj = pts[j][1];
        if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
          inside = !inside;
        }
      }
      if (inside) cv.set(x, y, c, 1);
    }
  }
}

/**
 * Draw the isometric cube -- three shaded faces, then bright edges over them.
 * This is the app's "shaded wireframe" display mode in miniature.
 */
function drawCube(cv, cx, cy, scale, withWire) {
  // Unit cube corners projected with a standard 30-degree isometric.
  const proj = (x, y, z) => [
    cx + (x - z) * 0.866 * scale,
    cy + ((x + z) * 0.5 - y) * scale,
  ];

  const top   = [proj(1, 1, 1), proj(1, 1, -1), proj(-1, 1, -1), proj(-1, 1, 1)];
  const right = [proj(1, 1, 1), proj(1, 1, -1), proj(1, -1, -1), proj(1, -1, 1)];
  const front = [proj(1, 1, 1), proj(-1, 1, 1), proj(-1, -1, 1), proj(1, -1, 1)];

  fillPoly(cv, right, CUBE_RIGHT);
  fillPoly(cv, front, CUBE_LEFT);
  fillPoly(cv, top,   CUBE_TOP);

  if (!withWire) return;

  // Silhouette plus the three interior edges meeting at the near corner --
  // the same edge set a wireframe overlay would show from this angle.
  for (const face of [top, right, front]) {
    for (let i = 0; i < face.length; i++) {
      const a = face[i], b = face[(i + 1) % face.length];
      line(cv, a[0], a[1], b[0], b[1], WIRE);
    }
  }
}

/** A small symmetric waveform, standing in for the audio half of the library. */
function drawWave(cv, x0, x1, midY, amp, c) {
  const span = x1 - x0;
  if (span < 4) return;
  for (let x = x0; x <= x1; x++) {
    const t = (x - x0) / span;
    // Two beating sines so the shape reads as an audio burst, not a pure tone.
    const env = Math.sin(Math.PI * t);
    const v = Math.sin(t * Math.PI * 6) * 0.7 + Math.sin(t * Math.PI * 13) * 0.3;
    const h = Math.max(1, Math.round(Math.abs(v) * env * amp));
    for (let d = -h; d <= h; d++) cv.set(x, midY + d, c, 1);
  }
}

// -- Icon composition --------------------------------------------------------

function createIconPng(size) {
  const cv = makeCanvas(size);
  const s = size / 32; // design grid is 32x32
  const px = (n) => Math.round(n * s);

  const pad = size <= 16 ? 0 : px(1);
  const x0 = pad, y0 = pad, x1 = size - 1 - pad, y1 = size - 1 - pad;

  const band = Math.max(1, Math.round(s));
  bevelRect(cv, x0, y0, x1, y1, 2, band, true, FACE);

  const inset = band * 2;
  const ix0 = x0 + inset, iy0 = y0 + inset;
  const ix1 = x1 - inset, iy1 = y1 - inset;

  // Title bar
  const titleH = Math.max(2, px(5));
  fillRect(cv, ix0, iy0, ix1, iy0 + titleH - 1, ACCENT);
  fillRect(cv, ix0, iy0 + titleH - 1, ix1, iy0 + titleH - 1, ACCENT_DK);

  // Sunken screen well
  const wellY0 = iy0 + titleH + (size <= 16 ? 0 : band);
  if (wellY0 < iy1) {
    bevelRect(cv, ix0, wellY0, ix1, iy1, 1, band, false, SCREEN);

    const wx0 = ix0 + band, wy0 = wellY0 + band;
    const wx1 = ix1 - band, wy1 = iy1 - band;
    const ww = wx1 - wx0, wh = wy1 - wy0;

    if (ww > 3 && wh > 3) {
      const showWave = size >= 32;
      // Leave room under the cube for the waveform at larger sizes.
      const cubeH = showWave ? wh * 0.66 : wh;
      const scale = Math.min(ww / 3.9, cubeH / 4.4);
      const cx = wx0 + ww / 2;
      const cy = wy0 + cubeH / 2;
      drawCube(cv, cx, cy, scale, size >= 24);

      if (showWave) {
        const waveY = Math.round(wy0 + wh - Math.max(2, px(3)));
        drawWave(cv, wx0 + px(1), wx1 - px(1), waveY, Math.max(1, px(2)), WAVE);
      }
    }
  }

  return PNG.sync.write(cv.png);
}

// -- ICO container -----------------------------------------------------------

function buildIco(pngBuffers) {
  const count = pngBuffers.length;
  const headerSize = 6;
  const entrySize = 16;
  const offsets = [];
  let offset = headerSize + count * entrySize;
  for (const buf of pngBuffers) {
    offsets.push(offset);
    offset += buf.length;
  }

  const ico = Buffer.alloc(offset);
  ico.writeUInt16LE(0, 0); // reserved
  ico.writeUInt16LE(1, 2); // type = ICO
  ico.writeUInt16LE(count, 4);

  pngBuffers.forEach((buf, i) => {
    const png = PNG.sync.read(buf);
    const w = png.width >= 256 ? 0 : png.width;
    const h = png.height >= 256 ? 0 : png.height;
    const base = headerSize + i * entrySize;

    ico.writeUInt8(w, base + 0);
    ico.writeUInt8(h, base + 1);
    ico.writeUInt8(0, base + 2);  // colour palette
    ico.writeUInt8(0, base + 3);  // reserved
    ico.writeUInt16LE(1, base + 4);  // colour planes
    ico.writeUInt16LE(32, base + 6); // bits per pixel
    ico.writeUInt32LE(buf.length, base + 8);
    ico.writeUInt32LE(offsets[i], base + 12);

    buf.copy(ico, offsets[i]);
  });

  return ico;
}

// -- Main --------------------------------------------------------------------

const assetsDir = path.join(__dirname, "assets");
if (!fs.existsSync(assetsDir)) fs.mkdirSync(assetsDir);

const sizes = [16, 32, 48, 64, 128, 256];
const pngBuffers = [];

sizes.forEach((sz) => {
  const buf = createIconPng(sz);
  pngBuffers.push(buf);
  fs.writeFileSync(path.join(assetsDir, "icon-" + sz + ".png"), buf);
  console.log("  wrote assets/icon-" + sz + ".png");
});

fs.copyFileSync(path.join(assetsDir, "icon-256.png"), path.join(assetsDir, "icon.png"));
console.log("  wrote assets/icon.png");

// Title-bar logo (referenced from index.html as assets/logo.png)
fs.copyFileSync(path.join(assetsDir, "icon-32.png"), path.join(assetsDir, "logo.png"));
console.log("  wrote assets/logo.png");

fs.writeFileSync(path.join(assetsDir, "icon.ico"), buildIco(pngBuffers));
console.log("  wrote assets/icon.ico");

console.log("\nDone! Icon files are in the assets/ folder.");
