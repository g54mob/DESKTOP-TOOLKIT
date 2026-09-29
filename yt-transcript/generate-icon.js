/**
 * generate-icon.js
 * Creates the YT Transcript application icon (PNG files + a Windows .ico bundle).
 *
 * Design: indigo rounded-rectangle background (matching the app's UI accent
 *         colour) with a white play-triangle on the left morphing into three
 *         horizontal text bars on the right -- "video in, transcript out".
 */

const { PNG } = require("pngjs");
const fs = require("fs");
const path = require("path");

// -- Colour palette (matches index.html's accent gradient) -------------------
const BG_TOP = { r: 0x7b, g: 0x8a, b: 0xff }; // #7b8aff
const BG_BOT = { r: 0x5a, g: 0x6a, b: 0xff }; // #5a6aff
const FG = { r: 0xff, g: 0xff, b: 0xff };       // white

// -- Helpers ---------------------------------------------------------------
function lerp(a, b, t) {
  return a + (b - a) * t;
}
function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}

// Signed distance to a rounded rectangle centred at (cx,cy)
// with half-sizes (hw,hh) and corner radius cr.
function sdRoundedRect(px, py, cx, cy, hw, hh, cr) {
  const qx = Math.abs(px - cx) - hw + cr;
  const qy = Math.abs(py - cy) - hh + cr;
  const outside = Math.sqrt(Math.max(qx, 0) ** 2 + Math.max(qy, 0) ** 2) - cr;
  const inside = Math.min(Math.max(qx, qy), 0) - cr;
  return outside + inside;
}

// Signed distance from point (px,py) to a triangle defined by vertices.
// Negative = inside.
function sdTriangle(px, py, v0, v1, v2) {
  const d0 = edgeSign(px, py, v0, v1);
  const d1 = edgeSign(px, py, v1, v2);
  const d2 = edgeSign(px, py, v2, v0);
  const inside = (d0 >= 0 && d1 >= 0 && d2 >= 0) || (d0 <= 0 && d1 <= 0 && d2 <= 0);
  if (inside) {
    return -Math.min(
      distToSegment(px, py, v0, v1),
      distToSegment(px, py, v1, v2),
      distToSegment(px, py, v2, v0)
    );
  }
  return Math.min(
    distToSegment(px, py, v0, v1),
    distToSegment(px, py, v1, v2),
    distToSegment(px, py, v2, v0)
  );
}

function edgeSign(px, py, a, b) {
  return (b[0] - a[0]) * (py - a[1]) - (b[1] - a[1]) * (px - a[0]);
}

function distToSegment(px, py, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  let t = lenSq === 0 ? 0 : clamp01(((px - a[0]) * dx + (py - a[1]) * dy) / lenSq);
  const projX = a[0] + t * dx, projY = a[1] + t * dy;
  return Math.sqrt((px - projX) ** 2 + (py - projY) ** 2);
}

// Signed distance to a capsule (line segment with radius) -- used for the
// rounded text bars.
function sdCapsule(px, py, a, b, r) {
  return distToSegment(px, py, a, b) - r;
}

// -- Generate one PNG buffer at the given size -------------------------------
function createIconPng(size) {
  const png = new PNG({ width: size, height: size });
  const cx = size / 2;
  const cy = size / 2;

  // Rounded-rect background parameters
  const halfW = size * 0.42;
  const halfH = size * 0.42;
  const cornerR = size * 0.18;

  // Play triangle (left side), pointing right
  const triH = size * 0.19;
  const t0 = [size * 0.22, cy - triH];
  const t1 = [size * 0.22, cy + triH];
  const t2 = [size * 0.42, cy];

  // Three horizontal "transcript line" capsules (right side), decreasing width
  const barR = size * 0.035;
  const barX = size * 0.50;
  const bars = [
    { y: cy - size * 0.15, x2: size * 0.82 },
    { y: cy, x2: size * 0.78 },
    { y: cy + size * 0.15, x2: size * 0.70 },
  ];

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;

      // -- background shape ------------------------------------------
      const bgDist = sdRoundedRect(x, y, cx, cy, halfW, halfH, cornerR);
      if (bgDist > 1) {
        png.data[idx] = 0;
        png.data[idx + 1] = 0;
        png.data[idx + 2] = 0;
        png.data[idx + 3] = 0;
        continue;
      }
      const bgAlpha = clamp01(1 - bgDist);

      // subtle diagonal gradient
      const gradT = clamp01((y - (cy - halfH)) / (2 * halfH));
      let r = Math.round(lerp(BG_TOP.r, BG_BOT.r, gradT));
      let g = Math.round(lerp(BG_TOP.g, BG_BOT.g, gradT));
      let b = Math.round(lerp(BG_TOP.b, BG_BOT.b, gradT));

      // -- play triangle ---------------------------------------------
      const triDist = sdTriangle(x, y, t0, t1, t2);
      let fgAlpha = clamp01(1 - triDist);

      // -- transcript bars -------------------------------------------
      for (const bar of bars) {
        const d = sdCapsule(x, y, [barX, bar.y], [bar.x2, bar.y], barR);
        fgAlpha = Math.max(fgAlpha, clamp01(1 - d));
      }

      if (fgAlpha > 0) {
        r = Math.round(lerp(r, FG.r, fgAlpha));
        g = Math.round(lerp(g, FG.g, fgAlpha));
        b = Math.round(lerp(b, FG.b, fgAlpha));
      }

      png.data[idx] = r;
      png.data[idx + 1] = g;
      png.data[idx + 2] = b;
      png.data[idx + 3] = Math.round(bgAlpha * 255);
    }
  }

  return PNG.sync.write(png);
}

// -- Build Windows .ico ---------------------------------------------------
function buildIco(pngBuffers) {
  const count = pngBuffers.length;
  const headerSize = 6;
  const entrySize = 16;
  const dirSize = headerSize + entrySize * count;

  let offset = dirSize;
  const offsets = pngBuffers.map((buf) => {
    const o = offset;
    offset += buf.length;
    return o;
  });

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
    ico.writeUInt8(0, base + 2);
    ico.writeUInt8(0, base + 3);
    ico.writeUInt16LE(1, base + 4);
    ico.writeUInt16LE(32, base + 6);
    ico.writeUInt32LE(buf.length, base + 8);
    ico.writeUInt32LE(offsets[i], base + 12);

    buf.copy(ico, offsets[i]);
  });

  return ico;
}

// -- Main -----------------------------------------------------------------
const assetsDir = path.join(__dirname, "assets");
if (!fs.existsSync(assetsDir)) fs.mkdirSync(assetsDir);

const sizes = [16, 32, 48, 64, 128, 256];
const pngBuffers = [];

sizes.forEach((s) => {
  const buf = createIconPng(s);
  pngBuffers.push(buf);
  fs.writeFileSync(path.join(assetsDir, `icon-${s}.png`), buf);
  console.log(`  wrote assets/icon-${s}.png`);
});

fs.copyFileSync(
  path.join(assetsDir, "icon-256.png"),
  path.join(assetsDir, "icon.png")
);
console.log("  wrote assets/icon.png");

const ico = buildIco(pngBuffers);
fs.writeFileSync(path.join(assetsDir, "icon.ico"), ico);
console.log("  wrote assets/icon.ico");

console.log("\nDone! Icon files are in the assets/ folder.");
