/**
 * png-pixels.js -- is a PNG's alpha channel actually doing anything?
 *
 * The header says whether a channel EXISTS; only the pixels say whether it is
 * used. The app answers that from the decoded bitmap when you click a texture
 * (renderer.js analyseAlpha); asset-report.js needs the same answer for a
 * whole folder without Chromium, so this decodes PNG with zlib alone and
 * produces the SAME fields with the SAME sampling (at most ~4 M texels,
 * evenly strided in raster order), so a report and the HUD agree.
 *
 * PNG only: it is what texture exporters write. JPEG has no alpha; GIF, WebP
 * and BMP are left unmeasured (null) rather than guessed.
 *
 * CLI-only -- the packaged app never requires this file.
 */

const zlib = require("zlib");

const PIXEL_SCAN_MAX = 32 * 1024 * 1024; // same cap as the texture pane
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

/** Undo the per-row filters of one (sub)image in place; returns its rows. */
function unfilter(data, at, rowBytes, rows, bpp) {
  const out = [];
  let prev = null;
  for (let y = 0; y < rows; y++) {
    const type = data[at];
    const row = data.subarray(at + 1, at + 1 + rowBytes);
    if (row.length < rowBytes) throw new Error("PNG image data is truncated");
    for (let i = 0; i < rowBytes; i++) {
      const a = i >= bpp ? row[i - bpp] : 0;
      const b = prev ? prev[i] : 0;
      const c = prev && i >= bpp ? prev[i - bpp] : 0;
      switch (type) {
        case 0: break;
        case 1: row[i] = (row[i] + a) & 255; break;
        case 2: row[i] = (row[i] + b) & 255; break;
        case 3: row[i] = (row[i] + ((a + b) >> 1)) & 255; break;
        case 4: row[i] = (row[i] + paeth(a, b, c)) & 255; break;
        default: throw new Error("bad PNG filter type " + type);
      }
    }
    out.push(row);
    prev = row;
    at += 1 + rowBytes;
  }
  return { rows: out, next: at };
}

/**
 * Alpha facts for a PNG buffer, or null when there is nothing to measure
 * (no alpha source, over the pixel cap, or not a PNG).
 */
function pngAlpha(buf) {
  if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  let width = 0, height = 0, depth = 0, ct = 0, interlace = 0;
  let trns = null;
  const idat = [];
  for (let o = 8; o + 8 <= buf.length;) {
    const len = buf.readUInt32BE(o);
    const type = buf.toString("ascii", o + 4, o + 8);
    const body = buf.subarray(o + 8, o + 8 + len);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      depth = body[8];
      ct = body[9];
      interlace = body[12];
    } else if (type === "tRNS") trns = Buffer.from(body);
    else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
    o += 12 + len;
  }
  const channels = CHANNELS[ct];
  if (!channels || !width || !height || !idat.length) return null;
  const hasAlpha = ct === 4 || ct === 6 || trns !== null;
  if (!hasAlpha || width * height > PIXEL_SCAN_MAX) return null;

  const data = zlib.inflateSync(Buffer.concat(idat));
  const bitsPerPixel = channels * depth;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const sixteen = depth === 16;
  const maxSample = (1 << depth) - 1;
  const key = trns && (ct === 0 || ct === 2)
    ? (ct === 0 ? [trns.readUInt16BE(0)] : [trns.readUInt16BE(0), trns.readUInt16BE(2), trns.readUInt16BE(4)])
    : null;

  /** Raw sample `s` of pixel `x` in an unfiltered row. */
  const sample = (row, x, s) => {
    const idx = x * channels + s;
    if (sixteen) return (row[idx * 2] << 8) | row[idx * 2 + 1];
    if (depth === 8) return row[idx];
    const bit = idx * depth;
    return (row[bit >> 3] >> (8 - depth - (bit & 7))) & maxSample;
  };
  const alphaOf = (row, x) => {
    if (ct === 6) return sixteen ? Math.round(sample(row, x, 3) / 257) : sample(row, x, 3);
    if (ct === 4) return sixteen ? Math.round(sample(row, x, 1) / 257) : sample(row, x, 1);
    if (ct === 3) {
      const i = sample(row, x, 0);
      return i < trns.length ? trns[i] : 255;
    }
    for (let s = 0; s < channels; s++) if (sample(row, x, s) !== key[s]) return 255;
    return 0;
  };

  // The app strides over texels in raster order; so does this, so both look
  // at the same texels (Adam7 files are walked in full -- they are rare and
  // their pass order is not raster order).
  const texels = width * height;
  const stride = interlace ? 1 : Math.max(1, Math.floor(texels / 4e6));
  let min = 255, clear = 0, partial = 0, seen = 0;
  const visit = (v) => {
    if (v < min) min = v;
    if (v === 0) clear++;
    else if (v < 255) partial++;
    seen++;
  };

  if (!interlace) {
    const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
    const { rows } = unfilter(data, 0, rowBytes, height, bpp);
    for (let t = 0; t < texels; t += stride) visit(alphaOf(rows[Math.floor(t / width)], t % width));
  } else {
    const passes = [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]];
    let at = 0;
    for (const [x0, y0, dx, dy] of passes) {
      const w = Math.ceil((width - x0) / dx);
      const h = Math.ceil((height - y0) / dy);
      if (w <= 0 || h <= 0) continue;
      const res = unfilter(data, at, Math.ceil((w * bitsPerPixel) / 8), h, bpp);
      at = res.next;
      for (const row of res.rows) for (let x = 0; x < w; x++) visit(alphaOf(row, x));
    }
  }

  return {
    alphaMin: min,
    alphaUsed: min < 255,
    alphaBinary: min < 255 && partial === 0,
    transparentPct: seen ? (clear / seen) * 100 : 0,
    partialPct: seen ? (partial / seen) * 100 : 0,
  };
}

module.exports = { pngAlpha, PIXEL_SCAN_MAX };
