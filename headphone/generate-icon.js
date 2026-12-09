/**
 * generate-icon.js
 * Creates the Sony WH-CH720N Hub application icons:
 *   - assets/icon.ico (16, 32, 48, 64, 256)
 *   - assets/logo.png (128x128)
 *   - assets/tray-anc.png, assets/tray-amb.png, assets/tray-off.png (32x32)
 *
 * Design: a chunky retro-Windows 3D-beveled dark frame around a sunken black
 * well holding pixel-crisp over-ear headphones with acoustic wave arcs.
 * Dependency-free: raw Buffer BMP-in-ICO + minimal PNG encoder.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const FACE     = { r: 0x3a, g: 0x3a, b: 0x3a };
const HI_OUTER = { r: 0x73, g: 0x73, b: 0x73 };
const HI_INNER = { r: 0x4f, g: 0x4f, b: 0x4f };
const SH_INNER = { r: 0x1f, g: 0x1f, b: 0x1f };
const SH_OUTER = { r: 0x00, g: 0x00, b: 0x00 };
const SCREEN   = { r: 0x12, g: 0x12, b: 0x12 };

const RED      = { r: 0xff, g: 0x44, b: 0x44 };
const RED_DK   = { r: 0x9e, g: 0x1c, b: 0x1c };
const AMBER    = { r: 0xff, g: 0xb8, b: 0x6c };
const GREEN    = { r: 0x5c, g: 0xc4, b: 0x7a };
const BLUE     = { r: 0x6c, g: 0xb6, b: 0xff };
const SILVER   = { r: 0xd8, g: 0xd0, b: 0xcf };
const GRAY     = { r: 0x88, g: 0x88, b: 0x88 };

const clamp01 = (v) => Math.max(0, Math.min(1, v));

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

function bevelRect(cv, x0, y0, x1, y1, bands, band, raised, face) {
  const outerLight = raised ? HI_OUTER : SH_OUTER;
  const outerDark  = raised ? SH_OUTER : HI_OUTER;
  const innerLight = raised ? HI_INNER : SH_INNER;
  const innerDark  = raised ? SH_INNER : HI_INNER;

  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dl = x - x0;
      const dt = y - y0;
      const dr = x1 - x;
      const db = y1 - y;
      const depth = Math.min(dl, dt, dr, db);
      if (depth >= bands * band) {
        cv.set(x, y, face, 1);
        continue;
      }
      const topLeft = Math.min(dl, dt) <= Math.min(dr, db);
      const ring = Math.floor(depth / band);
      let c;
      if (ring === 0) c = topLeft ? outerLight : outerDark;
      else c = topLeft ? innerLight : innerDark;
      cv.set(x, y, c, 1);
    }
  }
}

function createIcon(size, accentColor) {
  const accent = accentColor || RED;
  const cv = makeCanvas(size);

  const margin = size >= 32 ? Math.round(size * 0.045) : 0;
  const x0 = margin;
  const y0 = margin;
  const x1 = size - 1 - margin;
  const y1 = size - 1 - margin;

  const band = Math.max(1, Math.round(size / 40));
  const bands = size >= 32 ? 2 : 1;

  // 1. Beveled outer frame
  bevelRect(cv, x0, y0, x1, y1, bands, band, true, FACE);

  // 2. Sunken dark well
  const inset = bands * band;
  const pad = Math.max(1, Math.round(size / 48));
  const sx0 = x0 + inset + pad;
  const sy0 = y0 + inset + pad;
  const sx1 = x1 - inset - pad;
  const sy1 = y1 - inset - pad;
  const screenBand = size >= 24 ? Math.max(1, Math.round(size / 48)) : 0;
  bevelRect(cv, sx0, sy0, sx1, sy1, 1, screenBand, false, SCREEN);

  const gx0 = sx0 + screenBand;
  const gy0 = sy0 + screenBand;
  const gx1 = sx1 - screenBand;
  const gy1 = sy1 - screenBand;
  const w = gx1 - gx0 + 1;
  const h = gy1 - gy0 + 1;
  const cx = gx0 + w / 2;
  const cy = gy0 + h * 0.54;

  // 3. Headband arc (upper semicircle connecting the two earcups)
  const arcR = Math.max(3, Math.round(Math.min(w, h) * 0.30));
  const arcThick = Math.max(2, Math.round(size * 0.075));
  const arcCy = gx0 + h * 0.46;

  for (let y = gy0; y <= Math.round(arcCy + band); y++) {
    for (let x = gx0; x <= gx1; x++) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - arcCy;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d >= arcR - arcThick / 2 && d <= arcR + arcThick / 2) {
        cv.set(x, y, dy < -arcR * 0.55 ? accent : SILVER, 1);
      }
    }
  }

  // 4. Left & right earcups (vertical rounded-pixel blocks)
  const cupW = Math.max(2, Math.round(w * 0.14));
  const cupH = Math.max(4, Math.round(h * 0.30));
  const cupY0 = Math.round(cy - cupH * 0.35);
  const cupY1 = cupY0 + cupH;
  const leftX1 = Math.round(cx - arcR + arcThick * 0.45);
  const leftX0 = leftX1 - cupW;
  const rightX0 = Math.round(cx + arcR - arcThick * 0.45);
  const rightX1 = rightX0 + cupW;

  for (let y = cupY0; y <= cupY1; y++) {
    for (let x = leftX0; x <= leftX1; x++) {
      const isEdge = x === leftX0 || y === cupY0 || y === cupY1;
      cv.set(x, y, isEdge ? RED_DK : accent, 1);
    }
    for (let x = rightX0; x <= rightX1; x++) {
      const isEdge = x === rightX1 || y === cupY0 || y === cupY1;
      cv.set(x, y, isEdge ? RED_DK : accent, 1);
    }
  }

  // Inner cushion bars on earcups
  if (size >= 24) {
    const cushW = Math.max(1, Math.round(cupW * 0.32));
    for (let y = cupY0 + 1; y <= cupY1 - 1; y++) {
      for (let x = leftX1 + 1; x <= leftX1 + cushW; x++) cv.set(x, y, SILVER, 1);
      for (let x = rightX0 - cushW; x <= rightX0 - 1; x++) cv.set(x, y, SILVER, 1);
    }
  }

  // 5. Center equalizer / ANC wave bars inside the headphone arch
  if (size >= 24) {
    const barW = Math.max(1, Math.round(size * 0.045));
    const gap = Math.max(1, Math.round(size * 0.035));
    const heights = [0.12, 0.22, 0.15];
    const totalW = heights.length * barW + (heights.length - 1) * gap;
    const startX = Math.round(cx - totalW / 2);
    const baseCy = Math.round(cupY0 + cupH * 0.52);

    for (let b = 0; b < heights.length; b++) {
      const bx0 = startX + b * (barW + gap);
      const bh = Math.max(2, Math.round(h * heights[b]));
      for (let y = baseCy - Math.floor(bh / 2); y <= baseCy + Math.ceil(bh / 2); y++) {
        for (let x = bx0; x < bx0 + barW; x++) {
          cv.set(x, y, b === 1 ? AMBER : SILVER, 1);
        }
      }
    }
  }

  return cv.data;
}

function rgbaTopDownToBgra(buf, size) {
  const out = Buffer.alloc(size * size * 4);
  for (let row = 0; row < size; row++) {
    const srcY = size - 1 - row;
    for (let x = 0; x < size; x++) {
      const s = (srcY * size + x) * 4;
      const d = (row * size + x) * 4;
      out[d]     = buf[s + 2];
      out[d + 1] = buf[s + 1];
      out[d + 2] = buf[s];
      out[d + 3] = buf[s + 3];
    }
  }
  return out;
}

function buildBMP(size, rgba) {
  const pixels = rgbaTopDownToBgra(rgba, size);
  const hdrSize = 40;
  const rowBytes = size * 4;
  const maskRowBytes = Math.ceil(size / 32) * 4;
  const maskSize = maskRowBytes * size;
  const dataLen = hdrSize + (rowBytes * size) + maskSize;
  const buf = Buffer.alloc(dataLen);

  buf.writeUInt32LE(40,      0);
  buf.writeInt32LE(size,     4);
  buf.writeInt32LE(size * 2, 8);
  buf.writeUInt16LE(1,      12);
  buf.writeUInt16LE(32,     14);
  buf.writeUInt32LE(0,      16);
  buf.writeUInt32LE(rowBytes * size + maskSize, 20);

  pixels.copy(buf, hdrSize, 0, rowBytes * size);
  return buf;
}

function createICO(sizes) {
  const images = sizes.map((s) => {
    const px = createIcon(s, RED);
    return { size: s, data: buildBMP(s, px) };
  });

  const hdr = Buffer.alloc(6);
  hdr.writeUInt16LE(0, 0);
  hdr.writeUInt16LE(1, 2);
  hdr.writeUInt16LE(images.length, 4);

  const dirBuf = Buffer.alloc(16 * images.length);
  let offset = 6 + dirBuf.length;

  images.forEach((img, i) => {
    const p = i * 16;
    dirBuf.writeUInt8(img.size >= 256 ? 0 : img.size, p);
    dirBuf.writeUInt8(img.size >= 256 ? 0 : img.size, p + 1);
    dirBuf.writeUInt8(0, p + 2);
    dirBuf.writeUInt8(0, p + 3);
    dirBuf.writeUInt16LE(1, p + 4);
    dirBuf.writeUInt16LE(32, p + 6);
    dirBuf.writeUInt32LE(img.data.length, p + 8);
    dirBuf.writeUInt32LE(offset, p + 12);
    offset += img.data.length;
  });

  return Buffer.concat([hdr, dirBuf, ...images.map((i) => i.data)]);
}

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
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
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

const assetsDir = path.join(__dirname, 'assets');
if (!fs.existsSync(assetsDir)) fs.mkdirSync(assetsDir, { recursive: true });

const ico = createICO([16, 32, 48, 64, 256]);
const icoPath = path.join(assetsDir, 'icon.ico');
fs.writeFileSync(icoPath, ico);

const logoPath = path.join(assetsDir, 'logo.png');
fs.writeFileSync(logoPath, encodePng(128, createIcon(128, RED)));

// Tray state icons (ANC = Green, Ambient = Blue, Off = Gray)
fs.writeFileSync(path.join(assetsDir, 'tray-anc.png'), encodePng(32, createIcon(32, GREEN)));
fs.writeFileSync(path.join(assetsDir, 'tray-amb.png'), encodePng(32, createIcon(32, BLUE)));
fs.writeFileSync(path.join(assetsDir, 'tray-off.png'), encodePng(32, createIcon(32, GRAY)));

console.log('[HeadphoneHub] Generated icons in', assetsDir);
