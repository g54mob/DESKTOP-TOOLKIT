/**
 * generate-icon.js
 * Creates the NoteStash application icon (PNG files + a Windows .ico bundle).
 *
 * Design: a chunky retro-Windows window rendered in the app's dark palette --
 *         a hard-cornered 3D-beveled frame (light top-left, shadow
 *         bottom-right), a red title bar, and a sunken "screen" well holding
 *         a little paper note with red ruled lines.
 *
 * The bevel is drawn on exact pixel boundaries with no anti-aliasing, the way
 * the originals were. Detail is dropped at small sizes so the silhouette
 * still reads in a 16px taskbar slot.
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
const PAPER     = { r: 0xe8, g: 0xe8, b: 0xe0 };
const PAPER_SH  = { r: 0x9a, g: 0x9a, b: 0x92 };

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
      const a = alpha === undefined ? 1 : Math.max(0, Math.min(1, alpha));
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

function fillRect(cv, x0, y0, x1, y1, c) {
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) cv.set(x, y, c, 1);
  }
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
  const ix0 = x0 + inset, iy0 = y0 + inset;
  const ix1 = x1 - inset, iy1 = y1 - inset;

  // 2. Title bar -- only where there's room for it to read as one
  const hasTitle = size >= 48;
  let screenTop = iy0;
  if (hasTitle) {
    const tpad = band;
    const tx0 = ix0 + tpad, tx1 = ix1 - tpad;
    const ty0 = iy0 + tpad;
    const ty1 = ty0 + Math.max(2, Math.round((iy1 - iy0) * 0.19));
    // Flat fill, matching the app's flat title bar
    fillRect(cv, tx0, ty0, tx1, ty1, ACCENT_DK);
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

  // 4. Paper note, centred in the screen well
  const gx0 = sx0 + screenBand, gy0 = sy0 + screenBand;
  const gx1 = sx1 - screenBand, gy1 = sy1 - screenBand;
  const w = gx1 - gx0 + 1, h = gy1 - gy0 + 1;
  const cx = gx0 + w / 2, cy = gy0 + h / 2;

  const pw = Math.max(2, Math.round(w * 0.52));
  const ph = Math.max(2, Math.round(h * 0.68));
  const px0 = Math.round(cx - pw / 2), px1 = px0 + pw - 1;
  const py0 = Math.round(cy - ph / 2), py1 = py0 + ph - 1;

  fillRect(cv, px0, py0, px1, py1, PAPER);

  // Dog-eared top-right corner, once there are pixels for it
  if (pw >= 10 && ph >= 10) {
    const ear = Math.max(2, Math.round(pw * 0.22));
    for (let i = 0; i < ear; i++) {
      for (let j = 0; j < ear - i; j++) {
        cv.set(px1 - i, py0 + j, SCREEN, 1);
      }
    }
    // Shade the fold's lower edge
    for (let i = 0; i < ear; i++) cv.set(px1 - i, py0 + ear - i, PAPER_SH, 1);
  }

  // Ruled lines in the accent colour -- dropped when the paper is too small
  // for them to read as lines (needs >= 8px tall paper).
  if (ph >= 8 && pw >= 6) {
    const linePad = Math.max(1, Math.round(pw * 0.14));
    const lx0 = px0 + linePad, lx1 = px1 - linePad;
    const lines = 3;
    const span = ph - linePad * 2;
    for (let n = 0; n < lines; n++) {
      const ly = py0 + linePad + Math.round((span * (n + 0.5)) / lines);
      // Last line is shorter, the way a half-finished note looks
      const end = n === lines - 1 ? lx0 + Math.round((lx1 - lx0) * 0.6) : lx1;
      for (let x = lx0; x <= end; x++) cv.set(x, ly, ACCENT, 1);
    }
  }

  return PNG.sync.write(cv.png);
}

// -- UI glyphs ---------------------------------------------------------------
// Tiny hard-edged pixel glyphs used by in-app buttons (sidebar actions etc.).
// No emoji, no font glyphs -- these are drawn here and referenced as
// assets/glyph-*.png with image-rendering: pixelated.

const GLYPH_INK = { r: 0xa8, g: 0xa8, b: 0xa8 }; // --text-dim

function createCopyGlyph() {
  // Clipboard: outlined board, clip on top, two accent ruled lines
  const cv = makeCanvas(16);
  for (let y = 2; y <= 14; y++) { cv.set(4, y, GLYPH_INK); cv.set(11, y, GLYPH_INK); }
  for (let x = 4; x <= 11; x++) { cv.set(x, 2, GLYPH_INK); cv.set(x, 14, GLYPH_INK); }
  fillRect(cv, 6, 0, 9, 2, GLYPH_INK);          // clip
  for (let x = 6; x <= 9; x++) { cv.set(x, 7, ACCENT); cv.set(x, 10, ACCENT); }
  return PNG.sync.write(cv.png);
}

function createRenameGlyph() {
  // Pencil: 2px-thick diagonal body, accent tip at the lower left
  const cv = makeCanvas(16);
  for (let k = 0; k <= 9; k++) {
    const x = 4 + k, y = 11 - k;
    cv.set(x, y, GLYPH_INK);
    cv.set(x + 1, y, GLYPH_INK);
    cv.set(x, y + 1, GLYPH_INK);
  }
  fillRect(cv, 2, 12, 3, 13, ACCENT);           // tip
  fillRect(cv, 13, 1, 14, 2, GLYPH_INK);        // eraser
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

// Title-bar logo (referenced from index.html as assets/logo.png)
fs.copyFileSync(
  path.join(assetsDir, "icon-32.png"),
  path.join(assetsDir, "logo.png")
);
console.log("  wrote assets/logo.png");

fs.writeFileSync(path.join(assetsDir, "glyph-copy.png"), createCopyGlyph());
console.log("  wrote assets/glyph-copy.png");

fs.writeFileSync(path.join(assetsDir, "glyph-rename.png"), createRenameGlyph());
console.log("  wrote assets/glyph-rename.png");

const ico = buildIco(pngBuffers);
fs.writeFileSync(path.join(assetsDir, "icon.ico"), ico);
console.log("  wrote assets/icon.ico");

console.log("\nDone! Icon files are in the assets/ folder.");
