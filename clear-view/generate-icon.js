/**
 * generate-icon.js
 * Creates the ClearView application icon (PNG files + a Windows .ico bundle).
 *
 * Design: a chunky retro-Windows window rendered in the app's dark palette --
 *         a hard-cornered 3D-beveled frame (light top-left, shadow
 *         bottom-right), a red title bar, and a sunken "screen" well holding a
 *         red play triangle.
 *
 * The bevel is drawn on exact pixel boundaries with no anti-aliasing, the way
 * the originals were; only the play triangle is smoothed. Detail is dropped at
 * small sizes so the silhouette still reads in a 16px taskbar slot.
 */

const { PNG } = require("pngjs");
const fs = require("fs");
const path = require("path");

// -- Colour palette (mirrors the --face / --hi-* / --sh-* CSS variables) -----
const FACE      = { r: 0x3a, g: 0x3a, b: 0x3a };
const HI_OUTER  = { r: 0x8c, g: 0x8c, b: 0x8c }; // brighter than the UI so the
const HI_INNER  = { r: 0x5e, g: 0x5e, b: 0x5e }; // bevel survives downscaling
const SH_INNER  = { r: 0x1f, g: 0x1f, b: 0x1f };
const SH_OUTER  = { r: 0x00, g: 0x00, b: 0x00 };
const SCREEN    = { r: 0x10, g: 0x10, b: 0x10 };
const ACCENT    = { r: 0xff, g: 0x44, b: 0x44 };
const ACCENT_DK = { r: 0x86, g: 0x16, b: 0x16 };

// -- Helpers -----------------------------------------------------------------
const lerp = (a, b, t) => a + (b - a) * t;
const clamp01 = (v) => Math.max(0, Math.min(1, v));

function mixColor(a, b, t) {
  return {
    r: Math.round(lerp(a.r, b.r, t)),
    g: Math.round(lerp(a.g, b.g, t)),
    b: Math.round(lerp(a.b, b.b, t)),
  };
}

function edgeSign(px, py, a, b) {
  return (b[0] - a[0]) * (py - a[1]) - (b[1] - a[1]) * (px - a[0]);
}

function distToSegment(px, py, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  const t = lenSq === 0 ? 0 : clamp01(((px - a[0]) * dx + (py - a[1]) * dy) / lenSq);
  const projX = a[0] + t * dx, projY = a[1] + t * dy;
  return Math.sqrt((px - projX) ** 2 + (py - projY) ** 2);
}

// Signed distance to a triangle. Negative inside.
function sdTriangle(px, py, v0, v1, v2) {
  const s0 = edgeSign(px, py, v0, v1);
  const s1 = edgeSign(px, py, v1, v2);
  const s2 = edgeSign(px, py, v2, v0);
  const inside = (s0 >= 0 && s1 >= 0 && s2 >= 0) || (s0 <= 0 && s1 <= 0 && s2 <= 0);
  const d = Math.min(
    distToSegment(px, py, v0, v1),
    distToSegment(px, py, v1, v2),
    distToSegment(px, py, v2, v0)
  );
  return inside ? -d : d;
}

// -- Canvas ------------------------------------------------------------------
function makeCanvas(size) {
  const png = new PNG({ width: size, height: size });
  png.data.fill(0);
  return {
    png,
    size,
    set(x, y, c, alpha) {
      if (x < 0 || y < 0 || x >= size || y >= size) return;
      const i = (y * size + x) * 4;
      const a = alpha === undefined ? 1 : clamp01(alpha);
      if (a <= 0) return;
      // Composite over whatever is already there
      const prevA = png.data[i + 3] / 255;
      const outA = a + prevA * (1 - a);
      png.data[i]     = Math.round((c.r * a + png.data[i]     * prevA * (1 - a)) / outA);
      png.data[i + 1] = Math.round((c.g * a + png.data[i + 1] * prevA * (1 - a)) / outA);
      png.data[i + 2] = Math.round((c.b * a + png.data[i + 2] * prevA * (1 - a)) / outA);
      png.data[i + 3] = Math.round(outA * 255);
    },
  };
}

/**
 * Fill a rectangle with a classic multi-band bevel.
 * `raised` picks the light source: true = light top-left (button/window face),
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
      // Mitre the corners: nearest of (left,top) wins over (right,bottom)
      const topLeft = Math.min(dl, dt) <= Math.min(dr, db);
      const ring = Math.floor(depth / band);
      let c;
      if (ring === 0) c = topLeft ? outerLight : outerDark;
      else            c = topLeft ? innerLight : innerDark;
      cv.set(x, y, c, 1);
    }
  }
}

// -- One icon ----------------------------------------------------------------
function createIconPng(size) {
  const cv = makeCanvas(size);

  // A transparent margin helps the icon breathe in a taskbar, but at 16px
  // every pixel counts, so it goes edge to edge.
  const margin = size >= 32 ? Math.round(size * 0.045) : 0;
  const x0 = margin, y0 = margin;
  const x1 = size - 1 - margin, y1 = size - 1 - margin;

  const band = Math.max(1, Math.round(size / 40));
  const bands = size >= 32 ? 2 : 1;

  // 1. Window frame
  bevelRect(cv, x0, y0, x1, y1, bands, band, true, FACE);

  // Interior of the frame
  const inset = bands * band;
  let ix0 = x0 + inset, iy0 = y0 + inset;
  const ix1 = x1 - inset, iy1 = y1 - inset;

  // 2. Title bar -- only where there's room for it to read as one
  const hasTitle = size >= 48;
  let screenTop = iy0;
  if (hasTitle) {
    const tpad = band;
    const tx0 = ix0 + tpad, tx1 = ix1 - tpad;
    const ty0 = iy0 + tpad;
    const ty1 = ty0 + Math.max(2, Math.round((iy1 - iy0) * 0.19));
    for (let y = ty0; y <= ty1; y++) {
      for (let x = tx0; x <= tx1; x++) {
        // Left-to-right gradient, like a Win98 active title bar
        cv.set(x, y, mixColor(ACCENT_DK, ACCENT, (x - tx0) / Math.max(1, tx1 - tx0)), 1);
      }
    }
    // A single window-control box, once there are pixels to spare for it
    if (size >= 64) {
      const boxH = Math.max(3, Math.round((ty1 - ty0 + 1) * 0.55));
      const boxPad = Math.max(1, Math.round((ty1 - ty0 + 1) * 0.22));
      const bx1 = tx1 - boxPad, bx0 = bx1 - boxH + 1;
      const by0 = ty0 + boxPad, by1 = by0 + boxH - 1;
      bevelRect(cv, bx0, by0, bx1, by1, 1, Math.max(1, Math.round(size / 128)), true, FACE);
    }
    screenTop = ty1 + Math.max(1, Math.round(size / 64));
  }

  // 3. Sunken screen well. Below 24px the bevel costs more pixels than the
  //    depth cue is worth, so the screen just fills the frame.
  const pad = hasTitle ? band : Math.max(1, Math.round(size / 48));
  const sx0 = ix0 + pad, sx1 = ix1 - pad;
  const sy0 = hasTitle ? screenTop : iy0 + pad;
  const sy1 = iy1 - pad;
  const screenBand = size >= 24 ? Math.max(1, Math.round(size / 48)) : 0;
  bevelRect(cv, sx0, sy0, sx1, sy1, 1, screenBand, false, SCREEN);

  // 4. Play triangle, centred in the screen
  const gx0 = sx0 + screenBand, gy0 = sy0 + screenBand;
  const gx1 = sx1 - screenBand, gy1 = sy1 - screenBand;
  const w = gx1 - gx0 + 1, h = gy1 - gy0 + 1;
  const cx = gx0 + w / 2, cy = gy0 + h / 2;

  // Below 32px, smoothing just turns the triangle into a pink smudge. Hard
  // pixel edges are both sharper and more faithful to the era, and the shape
  // is scaled up a little to compensate for the lost sub-pixel coverage.
  const smooth = size >= 32;

  // Nudged right: a geometrically centred triangle looks left-heavy because
  // of the pointed side.
  const triH = h * (smooth ? 0.30 : 0.34);
  const triW = w * (smooth ? 0.50 : 0.56);
  const nudge = w * 0.03;
  const v0 = [cx - triW * 0.45 + nudge, cy - triH];
  const v1 = [cx - triW * 0.45 + nudge, cy + triH];
  const v2 = [cx + triW * 0.55 + nudge, cy];

  for (let y = gy0; y <= gy1; y++) {
    for (let x = gx0; x <= gx1; x++) {
      const d = sdTriangle(x + 0.5, y + 0.5, v0, v1, v2);
      const a = smooth ? clamp01(0.5 - d) : (d <= 0 ? 1 : 0);
      if (a > 0) cv.set(x, y, ACCENT, a);
    }
  }

  return PNG.sync.write(cv.png);
}

// -- Build Windows .ico ------------------------------------------------------
// Modern ICO: header + dir-entries, each entry embedding raw PNG data.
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
    ico.writeUInt8(0, base + 2); // colour palette
    ico.writeUInt8(0, base + 3); // reserved
    ico.writeUInt16LE(1, base + 4); // colour planes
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
