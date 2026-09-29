/**
 * generate-icon.js
 * Creates the Screen Dimmer application icons (assets/icon.ico + logo.png).
 *
 * Design: a chunky retro-Windows window in the app family's palette -- a
 * hard-cornered 3D-beveled gray frame around a sunken black screen, holding
 * a hard-edged amber sun whose right half sits under a dark "dimmed" wash.
 * No anti-aliasing: bevels and the sun are drawn on exact pixel boundaries.
 * Detail (rays) is dropped at small sizes so the glyph still reads at 16px.
 *
 * Dependency-free: raw Buffer BMP-in-ICO + a minimal PNG encoder.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// -- palette (same family as markdown-viewer / clear-view) --------------
const FACE      = { r: 0x3a, g: 0x3a, b: 0x3a };
const HI_OUTER  = { r: 0x73, g: 0x73, b: 0x73 };
const HI_INNER  = { r: 0x4f, g: 0x4f, b: 0x4f };
const SH_INNER  = { r: 0x1f, g: 0x1f, b: 0x1f };
const SH_OUTER  = { r: 0x00, g: 0x00, b: 0x00 };
const SCREEN    = { r: 0x10, g: 0x10, b: 0x10 };
const SUN       = { r: 0xff, g: 0xb8, b: 0x6c }; // amber
const SUN_DK    = { r: 0xb0, g: 0x74, b: 0x30 };
const DIM_WASH  = { r: 0x00, g: 0x00, b: 0x00 };

const clamp01 = (v) => Math.max(0, Math.min(1, v));

// -- canvas (RGBA, top-down rows) ---------------------------------------
function makeCanvas(size) {
  const data = Buffer.alloc(size * size * 4);
  return {
    data,
    size,
    set(x, y, c, alpha) {
      if (x < 0 || y < 0 || x >= size || y >= size) return;
      const i = (y * size + x) * 4;
      const a = alpha === undefined ? 1 : clamp01(alpha);
      if (a <= 0) return;
      const prevA = data[i + 3] / 255;
      const outA = a + prevA * (1 - a);
      data[i]     = Math.round((c.r * a + data[i]     * prevA * (1 - a)) / outA);
      data[i + 1] = Math.round((c.g * a + data[i + 1] * prevA * (1 - a)) / outA);
      data[i + 2] = Math.round((c.b * a + data[i + 2] * prevA * (1 - a)) / outA);
      data[i + 3] = Math.round(outA * 255);
    },
  };
}

/**
 * Fill a rectangle with a classic multi-band bevel.
 * `raised` picks the light source: true = light top-left (window face),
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

// -- one icon (RGBA top-down) --------------------------------------------
function createIcon(size) {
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

  // 2. Sunken screen well filling the frame
  const inset = bands * band;
  const pad = Math.max(1, Math.round(size / 48));
  const sx0 = x0 + inset + pad, sy0 = y0 + inset + pad;
  const sx1 = x1 - inset - pad, sy1 = y1 - inset - pad;
  const screenBand = size >= 24 ? Math.max(1, Math.round(size / 48)) : 0;
  bevelRect(cv, sx0, sy0, sx1, sy1, 1, screenBand, false, SCREEN);

  const gx0 = sx0 + screenBand, gy0 = sy0 + screenBand;
  const gx1 = sx1 - screenBand, gy1 = sy1 - screenBand;
  const w = gx1 - gx0 + 1, h = gy1 - gy0 + 1;
  const cx = gx0 + w / 2, cy = gy0 + h / 2;
  const r = Math.max(2, Math.round(Math.min(w, h) * 0.24));

  // 3. Sun disc -- hard pixel edges, darker 1px rim
  for (let y = gy0; y <= gy1; y++) {
    for (let x = gx0; x <= gx1; x++) {
      const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d <= r) cv.set(x, y, d > r - band ? SUN_DK : SUN, 1);
    }
  }

  // 4. Rays: 8 directions, short hard bars around the disc (>= 24px only)
  if (size >= 24) {
    const rayGap = band * 2;
    const rayLen = Math.max(2, Math.round(size * 0.10));
    const thick = Math.max(1, Math.round(size / 64));
    for (let k = 0; k < 8; k++) {
      const ang = (Math.PI / 4) * k + Math.PI / 8;
      const dirX = Math.cos(ang), dirY = Math.sin(ang);
      for (let t = r + rayGap; t <= r + rayGap + rayLen; t++) {
        const px = Math.round(cx + dirX * t), py = Math.round(cy + dirY * t);
        for (let oy = -thick + 1; oy < thick; oy++) {
          for (let ox = -thick + 1; ox < thick; ox++) {
            cv.set(px + ox, py + oy, SUN, 1);
          }
        }
      }
    }
  }

  // 5. The "dim": a translucent black wash over the right half of the
  //    screen well, sun included.
  const midX = Math.round(cx);
  for (let y = gy0; y <= gy1; y++) {
    for (let x = midX; x <= gx1; x++) {
      cv.set(x, y, DIM_WASH, 0.45);
    }
  }

  return cv.data;
}

// -- RGBA top-down -> BGRA bottom-up (the BMP-in-ICO layout) --------------
function rgbaTopDownToBgra(buf, size) {
  const out = Buffer.alloc(size * size * 4);
  for (let row = 0; row < size; row++) {
    const srcY = size - 1 - row;
    for (let x = 0; x < size; x++) {
      const s = (srcY * size + x) * 4;
      const d = (row * size + x) * 4;
      out[d]     = buf[s + 2]; // B
      out[d + 1] = buf[s + 1]; // G
      out[d + 2] = buf[s];     // R
      out[d + 3] = buf[s + 3]; // A
    }
  }
  return out;
}

// -- build BMP-in-ICO data (BITMAPINFOHEADER + pixels + AND mask) ---------
function buildBMP(size, rgba) {
  const pixels = rgbaTopDownToBgra(rgba, size);
  const hdrSize = 40;
  const rowBytes = size * 4;
  const maskRowBytes = Math.ceil(size / 32) * 4;
  const maskSize = maskRowBytes * size;
  const dataLen = hdrSize + (rowBytes * size) + maskSize;
  const buf = Buffer.alloc(dataLen);

  buf.writeUInt32LE(40,          0);   // biSize
  buf.writeInt32LE(size,         4);   // biWidth
  buf.writeInt32LE(size * 2,     8);   // biHeight (x2 for ICO)
  buf.writeUInt16LE(1,          12);   // biPlanes
  buf.writeUInt16LE(32,         14);   // biBitCount
  buf.writeUInt32LE(0,          16);   // biCompression
  buf.writeUInt32LE(rowBytes * size + maskSize, 20);

  pixels.copy(buf, hdrSize, 0, rowBytes * size);
  // AND mask stays zeroed (alpha channel handles transparency)
  return buf;
}

// -- assemble ICO ----------------------------------------------------------
function createICO(sizes) {
  const images = sizes.map(s => {
    const px = createIcon(s);
    return { size: s, data: buildBMP(s, px) };
  });

  const hdr = Buffer.alloc(6);
  hdr.writeUInt16LE(0, 0); // reserved
  hdr.writeUInt16LE(1, 2); // type = ICO
  hdr.writeUInt16LE(images.length, 4);

  const dirBuf = Buffer.alloc(16 * images.length);
  let offset = 6 + dirBuf.length;

  images.forEach((img, i) => {
    const p = i * 16;
    dirBuf.writeUInt8(img.size >= 256 ? 0 : img.size, p);
    dirBuf.writeUInt8(img.size >= 256 ? 0 : img.size, p + 1);
    dirBuf.writeUInt8(0,  p + 2);
    dirBuf.writeUInt8(0,  p + 3);
    dirBuf.writeUInt16LE(1,  p + 4);
    dirBuf.writeUInt16LE(32, p + 6);
    dirBuf.writeUInt32LE(img.data.length, p + 8);
    dirBuf.writeUInt32LE(offset, p + 12);
    offset += img.data.length;
  });

  return Buffer.concat([hdr, dirBuf, ...images.map(i => i.data)]);
}

// -- minimal PNG encoder (truecolor+alpha, filter 0) ----------------------
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit, RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// -- main ------------------------------------------------------------------
const assetsDir = path.join(__dirname, 'assets');
if (!fs.existsSync(assetsDir)) fs.mkdirSync(assetsDir);

const ico = createICO([16, 32, 48, 64, 256]);
const outPath = path.join(assetsDir, 'icon.ico');
fs.writeFileSync(outPath, ico);
console.log('Created', outPath, `(${ico.length} bytes)`);

// Title-bar logo (same art as the icon), PNG with alpha.
const logoPath = path.join(assetsDir, 'logo.png');
const logo = encodePng(128, createIcon(128));
fs.writeFileSync(logoPath, logo);
console.log('Created', logoPath, `(${logo.length} bytes)`);
