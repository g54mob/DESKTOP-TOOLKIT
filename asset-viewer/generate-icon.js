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

// -- Colour palette (mirrors the tokens in theme.json) ------------------------
const FACE      = { r: 0x3a, g: 0x3a, b: 0x3a };
const HI_OUTER  = { r: 0x8c, g: 0x8c, b: 0x8c };
const HI_INNER  = { r: 0x5e, g: 0x5e, b: 0x5e };
const SH_INNER  = { r: 0x1f, g: 0x1f, b: 0x1f };
const SH_OUTER  = { r: 0x00, g: 0x00, b: 0x00 };
const SCREEN    = { r: 0x10, g: 0x10, b: 0x10 };
const ACCENT    = { r: 0xff, g: 0x44, b: 0x44 };
const ACCENT_DK = { r: 0x7a, g: 0x14, b: 0x14 };

// Cube shading: neutral greys now, top lit, then the two side faces falling
// away -- the teal faces went neutral with the rest of the chrome.
const CUBE_TOP   = { r: 0x70, g: 0x70, b: 0x70 };
const CUBE_LEFT  = { r: 0x41, g: 0x41, b: 0x41 };
const CUBE_RIGHT = { r: 0x55, g: 0x55, b: 0x55 };
const WIRE       = { r: 0xff, g: 0x44, b: 0x44 };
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

/**
 * The home page's folder glyphs. A neutral raised folder in the chrome's own
 * greys -- red only on the tab, the way the app keeps red for accents -- so a
 * column of them does not out-shout the folder names beside it, and the
 * shape survives being drawn on the red keyboard-focus row. The badge on the
 * flap says what is inside: a three-tone cube (a folder of assets) or a gold
 * star (the bundled samples). Drawn on the 32-unit grid of the app icon and
 * scaled by whole pixels; every shape keeps a black outline.
 */
const FOLDER_BACK  = { r: 0x26, g: 0x26, b: 0x26 };
const FOLDER_FACE  = { r: 0x5a, g: 0x5a, b: 0x5a };
const FOLDER_LIT   = { r: 0x8c, g: 0x8c, b: 0x8c };
const FOLDER_SHADE = { r: 0x33, g: 0x33, b: 0x33 };
const BADGE_TOP    = { r: 0xd8, g: 0xd8, b: 0xd8 };
const BADGE_LEFT   = { r: 0x6c, g: 0x6c, b: 0x6c };
const BADGE_RIGHT  = { r: 0xa0, g: 0xa0, b: 0xa0 };
const STAR         = { r: 0xff, g: 0xd8, b: 0x66 };

function createFolderPng(size, badge) {
  const cv = makeCanvas(size);
  const s = size / 32;
  const px = (n) => Math.round(n * s);
  const lw = Math.max(1, Math.round(s));
  const outline = (x0, y0, x1, y1) => {
    fillRect(cv, x0, y0, x1, y0 + lw - 1, SH_OUTER);
    fillRect(cv, x0, y1 - lw + 1, x1, y1, SH_OUTER);
    fillRect(cv, x0, y0, x0 + lw - 1, y1, SH_OUTER);
    fillRect(cv, x1 - lw + 1, y0, x1, y1, SH_OUTER);
  };
  const poly = (pts, c) => {
    fillPoly(cv, pts, c);
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      line(cv, a[0], a[1], b[0], b[1], SH_OUTER);
    }
  };

  // Tab (the one red part) and the dark back panel behind the flap.
  fillRect(cv, px(2), px(4), px(13), px(9), ACCENT);
  fillRect(cv, px(2) + lw, px(4) + lw, px(13) - lw, px(4) + 2 * lw - 1, { r: 0xff, g: 0x8a, b: 0x8a });
  outline(px(2), px(4), px(13), px(9));
  fillRect(cv, px(2), px(7), px(29), px(27), FOLDER_BACK);
  outline(px(2), px(7), px(29), px(27));

  // Front flap, lit from the top-left like every raised face in the app.
  const fx0 = px(2), fy0 = px(11), fx1 = px(29), fy1 = px(27);
  fillRect(cv, fx0, fy0, fx1, fy1, FOLDER_FACE);
  fillRect(cv, fx0 + lw, fy0 + lw, fx1 - lw, fy0 + 2 * lw - 1, FOLDER_LIT);
  fillRect(cv, fx0 + lw, fy0 + lw, fx0 + 2 * lw - 1, fy1 - lw, FOLDER_LIT);
  fillRect(cv, fx0 + lw, fy1 - 2 * lw + 1, fx1 - lw, fy1 - lw, FOLDER_SHADE);
  fillRect(cv, fx1 - 2 * lw + 1, fy0 + lw, fx1 - lw, fy1 - lw, FOLDER_SHADE);
  outline(fx0, fy0, fx1, fy1);

  const cx = (fx0 + fx1 + 1) / 2;
  const cy = (fy0 + fy1 + 1) / 2;
  if (badge === "star") {
    const pts = [];
    for (let i = 0; i < 10; i++) {
      const r = (i % 2 ? 2.6 : 6.2) * s;
      const a = -Math.PI / 2 + (i * Math.PI) / 5;
      pts.push([cx + Math.cos(a) * r, cy + 0.6 * s + Math.sin(a) * r]);
    }
    poly(pts, STAR);
  } else {
    // Isometric cube, three clearly separate face values.
    // 4k tall; the flap is 16 units, so 3.1 leaves a unit of face each side.
    const k = 3.1 * s;
    const p = (x, y, z) => [cx + (x - z) * 0.866 * k, cy + ((x + z) * 0.5 - y) * k];
    poly([p(1, 1, 1), p(1, 1, -1), p(1, -1, -1), p(1, -1, 1)], BADGE_RIGHT);
    poly([p(1, 1, 1), p(-1, 1, 1), p(-1, -1, 1), p(1, -1, 1)], BADGE_LEFT);
    poly([p(1, 1, 1), p(1, 1, -1), p(-1, 1, -1), p(-1, 1, 1)], BADGE_TOP);
  }
  return PNG.sync.write(cv.png);
}

/**
 * The ten pixel cursors, ported verbatim from markdown-viewer's
 * generate-icon.js so the whole toolkit shares one cursor set: the same
 * shapes, the same hotspots the --cursor-* tokens name.
 */
function createCursorIcon(type, size) {
  const cv = makeCanvas(size);
  const black = SH_OUTER;
  const white = { r: 0xf2, g: 0xf2, b: 0xf2 };
  const red = ACCENT;
  const fillRect = (x1, y1, x2, y2, color) => {
    for (let y = y1; y <= y2; y++) for (let x = x1; x <= x2; x++) cv.set(x, y, color, 1);
  };
  const outlinedRect = (x1, y1, x2, y2, fill = white) => {
    fillRect(x1, y1, x2, y2, black);
    if (x2 - x1 > 1 && y2 - y1 > 1) fillRect(x1 + 1, y1 + 1, x2 - 1, y2 - 1, fill);
  };
  const cursorLine = (x1, y1, x2, y2, color, width = 1) => {
    let x = x1, y = y1;
    const dx = Math.abs(x2 - x1), sx = x1 < x2 ? 1 : -1;
    const dy = -Math.abs(y2 - y1), sy = y1 < y2 ? 1 : -1;
    let error = dx + dy;
    while (true) {
      const half = Math.floor(width / 2);
      fillRect(x - half, y - half, x + half, y + half, color);
      if (x === x2 && y === y2) break;
      const twice = 2 * error;
      if (twice >= dy) { error += dy; x += sx; }
      if (twice <= dx) { error += dx; y += sy; }
    }
  };
  const fillPolyC = (points, color) => {
    const minX = Math.max(0, Math.min(...points.map(point => point[0])));
    const maxX = Math.min(size - 1, Math.max(...points.map(point => point[0])));
    const minY = Math.max(0, Math.min(...points.map(point => point[1])));
    const maxY = Math.min(size - 1, Math.max(...points.map(point => point[1])));
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        let inside = false;
        for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
          const [xi, yi] = points[i], [xj, yj] = points[j];
          if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
        }
        if (inside) cv.set(x, y, color, 1);
      }
    }
  };
  const polygon = (points, fill) => {
    fillPolyC(points, fill);
    for (let i = 0; i < points.length; i++) cursorLine(points[i][0], points[i][1], points[(i + 1) % points.length][0], points[(i + 1) % points.length][1], black);
  };

  if (type === 'default' || type === 'copy' || type === 'help') {
    polygon([[1, 1], [1, 24], [7, 18], [12, 29], [16, 27], [11, 17], [20, 17]], black);
    fillPolyC([[3, 4], [3, 20], [7, 15], [12, 26], [13, 25], [9, 15], [16, 15]], white);
    cursorLine(4, 5, 4, 16, white);
    if (type === 'copy') {
      outlinedRect(17, 15, 29, 29, white);
      outlinedRect(14, 12, 26, 25, white);
      cursorLine(18, 17, 22, 17, red, 2);
      cursorLine(20, 15, 20, 19, red, 2);
    }
    if (type === 'help') {
      outlinedRect(19, 3, 24, 7, white);
      outlinedRect(23, 5, 27, 11, white);
      outlinedRect(20, 10, 25, 15, white);
      fillRect(21, 11, 24, 14, red);
      outlinedRect(21, 18, 24, 21, red);
    }
    if (type === 'default') fillRect(10, 24, 12, 26, red);
    return cv.png;
  }

  if (type === 'pointer') {
    outlinedRect(10, 1, 15, 17);
    outlinedRect(15, 8, 20, 18);
    outlinedRect(20, 10, 25, 19);
    outlinedRect(24, 13, 29, 21);
    polygon([[10, 13], [7, 10], [3, 10], [2, 13], [8, 21], [11, 24]], white);
    polygon([[7, 14], [28, 14], [28, 22], [24, 29], [11, 29], [7, 23]], white);
    cursorLine(15, 10, 15, 16, black);
    cursorLine(20, 12, 20, 17, black);
    cursorLine(24, 15, 24, 19, black);
    fillRect(11, 27, 23, 29, red);
    return cv.png;
  }

  if (type === 'text') {
    outlinedRect(6, 2, 25, 6, white);
    outlinedRect(14, 5, 18, 26, white);
    outlinedRect(6, 25, 25, 29, white);
    fillRect(15, 6, 17, 25, red);
    return cv.png;
  }

  if (type === 'resize') {
    polygon([[1, 16], [9, 8], [9, 13], [14, 13], [14, 19], [9, 19], [9, 24]], white);
    polygon([[30, 16], [22, 8], [22, 13], [17, 13], [17, 19], [22, 19], [22, 24]], white);
    fillRect(10, 15, 21, 17, red);
    cursorLine(10, 14, 21, 14, black);
    cursorLine(10, 18, 21, 18, black);
    return cv.png;
  }

  if (type === 'grab') {
    outlinedRect(5, 7, 9, 20);
    outlinedRect(9, 3, 13, 18);
    outlinedRect(13, 1, 17, 18);
    outlinedRect(17, 4, 21, 19);
    outlinedRect(21, 8, 25, 20);
    polygon([[5, 15], [25, 15], [27, 20], [24, 29], [10, 29], [5, 22]], white);
    cursorLine(9, 16, 9, 20, black);
    cursorLine(13, 16, 13, 20, black);
    cursorLine(17, 16, 17, 20, black);
    cursorLine(21, 16, 21, 20, black);
    fillRect(10, 27, 23, 29, red);
    return cv.png;
  }

  if (type === 'grabbing') {
    outlinedRect(6, 5, 11, 13);
    outlinedRect(11, 3, 16, 13);
    outlinedRect(16, 4, 21, 13);
    outlinedRect(21, 7, 26, 14);
    polygon([[5, 11], [26, 11], [28, 18], [24, 28], [10, 28], [5, 20]], white);
    outlinedRect(4, 12, 9, 21, white);
    polygon([[7, 13], [22, 17], [21, 22], [8, 19]], red);
    fillRect(11, 26, 23, 28, red);
    return cv.png;
  }

  if (type === 'wait') {
    outlinedRect(7, 2, 24, 6, white);
    outlinedRect(7, 25, 24, 29, white);
    polygon([[9, 6], [22, 6], [20, 13], [17, 16], [20, 19], [22, 25], [9, 25], [11, 19], [14, 16], [11, 13]], white);
    fillPolyC([[11, 7], [20, 7], [18, 12], [16, 14], [14, 12]], red);
    fillPolyC([[16, 18], [20, 23], [11, 23]], red);
    fillRect(15, 14, 17, 18, red);
    return cv.png;
  }

  if (type === 'blocked') {
    const cx = 16, cy = 16;
    for (let y = 1; y < 31; y++) {
      for (let x = 1; x < 31; x++) {
        const distance = Math.sqrt((x - cx) ** 2 + (y - cy) ** 2);
        if (distance >= 12 && distance <= 15) cv.set(x, y, black, 1);
        else if (distance >= 9 && distance < 12) cv.set(x, y, red, 1);
      }
    }
    cursorLine(7, 7, 25, 25, black, 6);
    cursorLine(7, 7, 25, 25, red, 3);
    return cv.png;
  }

  return cv.png;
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

// Home page folder glyphs: 32 px for the recent list, 64 px for the tiles.
fs.writeFileSync(path.join(assetsDir, "folder.png"), createFolderPng(32, "cube"));
fs.writeFileSync(path.join(assetsDir, "folder-64.png"), createFolderPng(64, "cube"));
fs.writeFileSync(path.join(assetsDir, "samples-64.png"), createFolderPng(64, "star"));
console.log("  wrote assets/folder.png, assets/folder-64.png, assets/samples-64.png");

// The ten pixel cursors theme.json's --cursor-* tokens point at.
for (const name of ["default", "pointer", "text", "resize", "grab", "grabbing", "copy", "wait", "blocked", "help"]) {
  const cursor = createCursorIcon(name, 32);
  fs.writeFileSync(path.join(assetsDir, "cursor-" + name + ".png"), PNG.sync.write(cursor));
  console.log("  wrote assets/cursor-" + name + ".png");
}

fs.writeFileSync(path.join(assetsDir, "icon.ico"), buildIco(pngBuffers));
console.log("  wrote assets/icon.ico");

console.log("\nDone! Icon files are in the assets/ folder.");
