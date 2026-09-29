/**
 * generate-icon.js
 * Creates the MarkdownView application icon (assets/icon.ico).
 *
 * Design: a chunky retro-Windows document window rendered in the app's own
 * palette -- a hard-cornered 3D-beveled frame (light top-left, shadow
 * bottom-right), a red gradient title bar, and a sunken "page" well holding
 * red markdown text lines (bright heading, muted body).
 *
 * The bevel is drawn on exact pixel boundaries with no anti-aliasing, the way
 * the originals were. Detail is dropped at small sizes so the silhouette
 * still reads in a 16px taskbar slot.
 *
 * Dependency-free: writes a BMP-in-ICO bundle with plain Buffer math, so it
 * runs even before `npm install`.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// -- Colour palette (mirrors the :root CSS variables) ------------------
const FACE      = { r: 0x3a, g: 0x3a, b: 0x3a }; // --face
const HI_OUTER  = { r: 0x73, g: 0x73, b: 0x73 }; // --hi-outer
const HI_INNER  = { r: 0x4f, g: 0x4f, b: 0x4f }; // --hi-inner
const SH_INNER  = { r: 0x1f, g: 0x1f, b: 0x1f }; // --sh-inner
const SH_OUTER  = { r: 0x00, g: 0x00, b: 0x00 }; // --sh-outer
const SCREEN    = { r: 0x10, g: 0x10, b: 0x10 }; // sunken page well
const ACCENT    = { r: 0xff, g: 0x44, b: 0x44 }; // --accent (heading line)
const ACCENT_DK = { r: 0x7a, g: 0x14, b: 0x14 }; // --accent-dk (title bar start)
const BODY_LINE = { r: 0xa0, g: 0x48, b: 0x48 }; // muted red, body text lines

// -- Helpers -----------------------------------------------------------
const lerp = (a, b, t) => a + (b - a) * t;
const clamp01 = (v) => Math.max(0, Math.min(1, v));

function mixColor(a, b, t) {
  return {
    r: Math.round(lerp(a.r, b.r, t)),
    g: Math.round(lerp(a.g, b.g, t)),
    b: Math.round(lerp(a.b, b.b, t)),
  };
}

// -- Canvas (RGBA, top-down rows) ---------------------------------------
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
 * `raised` picks the light source: true = light top-left (button/window face),
 * false = light bottom-right (a sunken well).
 * `pal` overrides the grayscale bevel palette (e.g. red-tinted for the save
 * icon's floppy body).
 */
function bevelRect(cv, x0, y0, x1, y1, bands, band, raised, face, pal) {
  const p = pal || { hiO: HI_OUTER, hiI: HI_INNER, shI: SH_INNER, shO: SH_OUTER };
  const outerLight = raised ? p.hiO : p.shO;
  const outerDark  = raised ? p.shO : p.hiO;
  const innerLight = raised ? p.hiI : p.shI;
  const innerDark  = raised ? p.shI : p.hiI;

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

// -- One icon ------------------------------------------------------------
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

  const inset = bands * band;
  const ix0 = x0 + inset, iy0 = y0 + inset;
  const ix1 = x1 - inset, iy1 = y1 - inset;

  // 2. Red title bar -- only where there's room for it to read as one
  const hasTitle = size >= 48;
  let pageTop = iy0;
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
    pageTop = ty1 + Math.max(1, Math.round(size / 64));
  }

  // 3. Sunken page well. Below 24px the bevel costs more pixels than the
  //    depth cue is worth, so the page just fills the frame.
  const pad = hasTitle ? band : Math.max(1, Math.round(size / 48));
  const sx0 = ix0 + pad, sx1 = ix1 - pad;
  const sy0 = hasTitle ? pageTop : iy0 + pad;
  const sy1 = iy1 - pad;
  const screenBand = size >= 24 ? Math.max(1, Math.round(size / 48)) : 0;
  bevelRect(cv, sx0, sy0, sx1, sy1, 1, screenBand, false, SCREEN);

  // 4. Markdown text lines, centred-ish in the page: a bright red heading
  //    line, then muted red body lines. Below 24px, drop to a single red
  //    heading bar so the icon still reads "red document".
  const gx0 = sx0 + screenBand, gy0 = sy0 + screenBand;
  const gx1 = sx1 - screenBand, gy1 = sy1 - screenBand;
  const w = gx1 - gx0 + 1, h = gy1 - gy0 + 1;

  const padX = Math.max(1, Math.round(w * 0.10));
  const lx0 = Math.round(gx0 + padX);

  if (size >= 24) {
    const lineH = Math.max(1, Math.round(size * 0.07));
    const pitch = Math.max(lineH + 1, Math.round(size * 0.16));
    const firstY = Math.round(gy0 + h * 0.18);
    const lines = [
      { wf: 0.62, c: ACCENT },
      { wf: 0.92, c: BODY_LINE },
      { wf: 0.78, c: BODY_LINE },
      { wf: 0.86, c: BODY_LINE },
    ];
    lines.forEach((ln, idx) => {
      const ly0 = firstY + idx * pitch;
      const lx1 = Math.round(lx0 + (w - 2 * padX) * ln.wf);
      for (let y = ly0; y < ly0 + lineH && y <= gy1; y++) {
        for (let x = lx0; x <= lx1 && x <= gx1; x++) cv.set(x, y, ln.c, 1);
      }
    });
  } else {
    // Tiny sizes: one bold red bar, vertically centred in the page.
    const barH = Math.max(1, Math.round(h * 0.22));
    const by0 = Math.round(gy0 + (h - barH) / 2);
    const bx1 = Math.round(lx0 + (w - 2 * padX) * 0.8);
    for (let y = by0; y < by0 + barH; y++) {
      for (let x = lx0; x <= bx1; x++) cv.set(x, y, ACCENT, 1);
    }
  }

  return cv.data;
}

// -- Save icon: a red retro floppy ---------------------------------------
const RED_FACE = { r: 0xc7, g: 0x34, b: 0x34 };
const RED_PAL = {
  hiO: { r: 0xff, g: 0x8a, b: 0x8a },
  hiI: { r: 0xe0, g: 0x52, b: 0x52 },
  shI: { r: 0x7a, g: 0x14, b: 0x14 },
  shO: { r: 0x3d, g: 0x05, b: 0x05 },
};
const SILVER_FACE = { r: 0xb8, g: 0xb8, b: 0xb8 };
const SILVER_PAL = {
  hiO: { r: 0xff, g: 0xff, b: 0xff },
  hiI: { r: 0xdf, g: 0xdf, b: 0xdf },
  shI: { r: 0x80, g: 0x80, b: 0x80 },
  shO: { r: 0x1a, g: 0x1a, b: 0x1a },
};
const LABEL_FACE = { r: 0xe8, g: 0xe8, b: 0xe8 };

function createSaveIcon(size) {
  const cv = makeCanvas(size);
  const m = Math.max(1, Math.round(size * 0.05));
  const x0 = m, y0 = m, x1 = size - 1 - m, y1 = size - 1 - m;
  const clip = Math.round(size * 0.17);      // clipped top-right corner
  const band = Math.max(1, Math.round(size / 40));
  const bands = 2;

  // 1. Red body with a raised bevel
  bevelRect(cv, x0, y0, x1, y1, bands, band, true, RED_FACE, RED_PAL);

  // 2. Clip the top-right corner (a 3.5" floppy hallmark): erase the
  //    diagonal triangle, then paint a dark edge along the cut.
  for (let y = y0; y < y0 + clip; y++) {
    const xLine = x1 - clip + (y - y0);
    for (let x = xLine + 1; x <= x1; x++) {
      const i = (y * size + x) * 4;
      cv.data[i] = cv.data[i + 1] = cv.data[i + 2] = cv.data[i + 3] = 0;
    }
    for (let t = 0; t < band && xLine - t >= x0; t++) {
      cv.set(xLine - t, y, RED_PAL.shO, 1);
    }
  }

  // 3. Metal shutter across the top half, with its dark read slot
  const shX0 = x0 + Math.round(size * 0.10), shX1 = x1 - Math.round(size * 0.24);
  const shY0 = y0 + Math.round(size * 0.07), shY1 = y0 + Math.round(size * 0.42);
  bevelRect(cv, shX0, shY0, shX1, shY1, 1, band, true, SILVER_FACE, SILVER_PAL);
  const slotW = Math.max(2, Math.round(size * 0.06));
  const slotX1 = shX1 - Math.max(2, Math.round(size * 0.08));
  const slotX0 = slotX1 - slotW;
  for (let y = shY0 + band + 1; y < shY1 - band; y++) {
    for (let x = slotX0; x <= slotX1; x++) cv.set(x, y, SILVER_PAL.shO, 1);
  }

  // 4. Paper label at the bottom, with two red rule lines
  const lbX0 = x0 + Math.round(size * 0.12), lbX1 = x1 - Math.round(size * 0.12);
  const lbY0 = y0 + Math.round(size * 0.58), lbY1 = y1 - Math.round(size * 0.08);
  bevelRect(cv, lbX0, lbY0, lbX1, lbY1, 1, band, true, LABEL_FACE, SILVER_PAL);
  const lineH = Math.max(1, Math.round(size * 0.045));
  const inX0 = lbX0 + band + Math.max(1, Math.round(size * 0.05));
  const inX1 = lbX1 - band - Math.max(1, Math.round(size * 0.05));
  [
    { wf: 0.85, y: lbY0 + Math.round((lbY1 - lbY0) * 0.30) },
    { wf: 0.60, y: lbY0 + Math.round((lbY1 - lbY0) * 0.62) },
  ].forEach(ln => {
    const lx1 = Math.round(inX0 + (inX1 - inX0) * ln.wf);
    for (let y = ln.y; y < ln.y + lineH && y < lbY1 - band; y++) {
      for (let x = inX0; x <= lx1; x++) cv.set(x, y, ACCENT, 1);
    }
  });

  return cv.data;
}

// -- Download icon: red arrow dropping into a gray beveled tray -----------
function createDownloadIcon(size) {
  const cv = makeCanvas(size);
  const m = Math.max(1, Math.round(size * 0.06));
  const x0 = m, x1 = size - 1 - m, y0 = m, y1 = size - 1 - m;
  const cx = size / 2;
  const band = Math.max(1, Math.round(size / 40));

  // Arrow: shaft then a hard-edged triangular head (flat top, pointed tip).
  const shaftW = Math.max(2, Math.round(size * 0.16));
  const shaftTop = y0 + Math.round(size * 0.02);
  const headTop = y0 + Math.round(size * 0.40);
  const headBottom = y0 + Math.round(size * 0.66);
  const headHalf = Math.round(size * 0.27);

  for (let y = shaftTop; y <= headBottom; y++) {
    if (y < headTop) {
      const sx0 = Math.round(cx - shaftW / 2), sx1 = Math.round(cx + shaftW / 2) - 1;
      for (let x = sx0; x <= sx1; x++) cv.set(x, y, ACCENT, 1);
    } else {
      const t = (y - headTop) / Math.max(1, headBottom - headTop);
      const half = Math.max(1, Math.round(headHalf * (1 - t)));
      for (let x = Math.round(cx) - half; x <= Math.round(cx) + half; x++) cv.set(x, y, ACCENT, 1);
    }
  }

  // Tray: two posts + bottom bar, gray raised bevel like the window chrome.
  const trayY0 = y0 + Math.round(size * 0.74);
  const postW = Math.max(2, Math.round(size * 0.11));
  const barH = Math.max(2, Math.round(size * 0.11));
  bevelRect(cv, x0, trayY0, x0 + postW - 1, y1, 1, band, true, FACE);
  bevelRect(cv, x1 - postW + 1, trayY0, x1, y1, 1, band, true, FACE);
  bevelRect(cv, x0, y1 - barH + 1, x1, y1, 1, band, true, FACE);

  return cv.data;
}

// -- Folder icon: red retro manila folder ---------------------------------
function createFolderIcon(size) {
  const cv = makeCanvas(size);
  const m = Math.max(1, Math.round(size * 0.06));
  const x0 = m, x1 = size - 1 - m;
  const band = Math.max(1, Math.round(size / 40));
  const tabW = Math.round((x1 - x0) * 0.42);
  const tabH = Math.max(2, Math.round(size * 0.14));
  const top = m + Math.round(size * 0.10);
  const bottom = size - 1 - m;
  const bodyY0 = top + tabH;

  // Back panel (dark red) -- shows as the folder opening above the front flap
  bevelRect(cv, x0, top, x1, bottom, 1, band, true, RED_PAL.shI, RED_PAL);
  // Tab, raised, top-left
  bevelRect(cv, x0, top, x0 + tabW, bodyY0, 1, band, true, RED_FACE, RED_PAL);
  // Front body, brighter red
  bevelRect(cv, x0, bodyY0, x1, bottom, 2, band, true, RED_FACE, RED_PAL);

  return cv.data;
}

// -- File icon: dark page, folded corner, red text lines -------------------
const PAGE_DK = { r: 0x2f, g: 0x2f, b: 0x2f }; // --paper

function createFileIcon(size) {
  const cv = makeCanvas(size);
  const m = Math.max(1, Math.round(size * 0.10));
  const x0 = m, x1 = size - 1 - m, y0 = m, y1 = size - 1 - m;
  const fold = Math.round(size * 0.20);
  const band = Math.max(1, Math.round(size / 40));

  bevelRect(cv, x0, y0, x1, y1, 1, band, true, PAGE_DK, SILVER_PAL);

  // Folded top-right corner: erase the triangle, paint a gray edge on the cut
  for (let y = y0; y < y0 + fold; y++) {
    const xLine = x1 - fold + (y - y0);
    for (let x = xLine + 1; x <= x1; x++) {
      const i = (y * size + x) * 4;
      cv.data[i] = cv.data[i + 1] = cv.data[i + 2] = cv.data[i + 3] = 0;
    }
    for (let t = 0; t < band && xLine - t >= x0; t++) {
      cv.set(xLine - t, y, SILVER_PAL.shI, 1);
    }
  }

  // Red text lines
  const lineH = Math.max(1, Math.round(size * 0.05));
  const pitch = Math.max(lineH + 1, Math.round(size * 0.13));
  const lx0 = x0 + Math.round(size * 0.16);
  const lxMax = x1 - Math.round(size * 0.16);
  const firstY = y0 + fold + Math.round(size * 0.10);
  [0.55, 0.72, 0.62].forEach((wf, idx) => {
    const ly0 = firstY + idx * pitch;
    const lx1 = Math.round(lx0 + (lxMax - lx0) * wf);
    for (let y = ly0; y < ly0 + lineH && y <= y1 - band; y++) {
      for (let x = lx0; x <= lx1; x++) cv.set(x, y, ACCENT, 1);
    }
  });

  return cv.data;
}

// -- Bundle + pin icons: dark-red archive and retro pushpin ----------------
function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq === 0 ? 0 : clamp01(((px - ax) * dx + (py - ay) * dy) / lenSq);
  const qx = ax + t * dx, qy = ay + t * dy;
  return Math.sqrt((px - qx) ** 2 + (py - qy) ** 2);
}

function createBundleIcon(size) {
  const cv = makeCanvas(size);
  const scale = size / 64;
  const at = value => Math.round(value * scale);
  const fillRect = (x0, y0, x1, y1, color) => {
    for (let y = at(y0); y <= at(y1); y++) for (let x = at(x0); x <= at(x1); x++) cv.set(x, y, color, 1);
  };
  const band = Math.max(1, at(2));

  const pages = [
    { x: 18, y: 4, w: 31, h: 34, color: PAGE_DK },
    { x: 13, y: 8, w: 34, h: 34, color: { r: 0xc5, g: 0xb3, b: 0xb2 } },
    { x: 9, y: 12, w: 37, h: 34, color: { r: 0xe5, g: 0xe1, b: 0xdc } },
  ];
  for (const page of pages) {
    bevelRect(cv, at(page.x), at(page.y), at(page.x + page.w), at(page.y + page.h), 1, band, true, page.color, SILVER_PAL);
    fillRect(page.x + 6, page.y + 8, page.x + page.w - 7, page.y + 10, ACCENT_DK);
    fillRect(page.x + 6, page.y + 15, page.x + page.w - 11, page.y + 16, BODY_LINE);
    fillRect(page.x + 6, page.y + 21, page.x + page.w - 14, page.y + 22, BODY_LINE);
  }

  bevelRect(cv, at(5), at(25), at(58), at(59), 2, band, true, ACCENT_DK, RED_PAL);
  bevelRect(cv, at(3), at(21), at(60), at(32), 2, band, true, ACCENT, RED_PAL);
  fillRect(7, 29, 56, 33, RED_PAL.shO);
  fillRect(29, 23, 35, 57, RED_PAL.hiO);
  fillRect(31, 23, 33, 57, ACCENT);

  bevelRect(cv, at(23), at(37), at(41), at(51), 1, band, true, PAGE_DK, SILVER_PAL);
  fillRect(27, 40, 37, 42, ACCENT_DK);
  fillRect(27, 45, 34, 47, BODY_LINE);
  fillRect(27, 50, 37, 51, RED_PAL.shO);

  fillRect(9, 55, 22, 58, RED_PAL.shO);
  fillRect(42, 55, 55, 58, RED_PAL.shO);
  return cv.data;
}

function createExtractIcon(size) {
  const cv = makeCanvas(size);
  const margin = Math.max(2, Math.round(size * 0.06));
  const band = Math.max(1, Math.round(size / 40));
  const folderTop = Math.round(size * 0.48);
  bevelRect(cv, margin, folderTop, size - 1 - margin, size - 1 - margin, 2, band, true, RED_FACE, RED_PAL);
  const tabW = Math.round(size * 0.30);
  const tabH = Math.max(2, Math.round(size * 0.10));
  bevelRect(cv, margin, folderTop - tabH, margin + tabW, folderTop + band, 1, band, true, RED_FACE, RED_PAL);

  const cx = Math.floor(size / 2);
  const shaftW = Math.max(2, Math.round(size * 0.13));
  const shaftTop = margin;
  const headTop = Math.round(size * 0.30);
  const headBottom = Math.round(size * 0.58);
  for (let y = shaftTop; y < headTop; y++) {
    for (let x = cx - Math.floor(shaftW / 2); x <= cx + Math.floor(shaftW / 2); x++) cv.set(x, y, ACCENT, 1);
  }
  const headHalf = Math.round(size * 0.24);
  for (let y = headTop; y <= headBottom; y++) {
    const ratio = (y - headTop) / Math.max(1, headBottom - headTop);
    const half = Math.max(1, Math.round(headHalf * (1 - ratio)));
    for (let x = cx - half; x <= cx + half; x++) cv.set(x, y, ACCENT, 1);
  }
  return cv.data;
}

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
  const line = (x1, y1, x2, y2, color, width = 1) => {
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
  const fillPoly = (points, color) => {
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
    fillPoly(points, fill);
    for (let i = 0; i < points.length; i++) line(points[i][0], points[i][1], points[(i + 1) % points.length][0], points[(i + 1) % points.length][1], black);
  };

  if (type === 'default' || type === 'copy' || type === 'help') {
    polygon([[1, 1], [1, 24], [7, 18], [12, 29], [16, 27], [11, 17], [20, 17]], black);
    fillPoly([[3, 4], [3, 20], [7, 15], [12, 26], [13, 25], [9, 15], [16, 15]], white);
    line(4, 5, 4, 16, white);
    if (type === 'copy') {
      outlinedRect(17, 15, 29, 29, white);
      outlinedRect(14, 12, 26, 25, white);
      line(18, 17, 22, 17, red, 2);
      line(20, 15, 20, 19, red, 2);
    }
    if (type === 'help') {
      outlinedRect(19, 3, 24, 7, white);
      outlinedRect(23, 5, 27, 11, white);
      outlinedRect(20, 10, 25, 15, white);
      fillRect(21, 11, 24, 14, red);
      outlinedRect(21, 18, 24, 21, red);
    }
    if (type === 'default') fillRect(10, 24, 12, 26, red);
    return cv.data;
  }

  if (type === 'pointer') {
    outlinedRect(10, 1, 15, 17);
    outlinedRect(15, 8, 20, 18);
    outlinedRect(20, 10, 25, 19);
    outlinedRect(24, 13, 29, 21);
    polygon([[10, 13], [7, 10], [3, 10], [2, 13], [8, 21], [11, 24]], white);
    polygon([[7, 14], [28, 14], [28, 22], [24, 29], [11, 29], [7, 23]], white);
    line(15, 10, 15, 16, black);
    line(20, 12, 20, 17, black);
    line(24, 15, 24, 19, black);
    fillRect(11, 27, 23, 29, red);
    return cv.data;
  }

  if (type === 'text') {
    outlinedRect(6, 2, 25, 6, white);
    outlinedRect(14, 5, 18, 26, white);
    outlinedRect(6, 25, 25, 29, white);
    fillRect(15, 6, 17, 25, red);
    return cv.data;
  }

  if (type === 'resize') {
    polygon([[1, 16], [9, 8], [9, 13], [14, 13], [14, 19], [9, 19], [9, 24]], white);
    polygon([[30, 16], [22, 8], [22, 13], [17, 13], [17, 19], [22, 19], [22, 24]], white);
    fillRect(10, 15, 21, 17, red);
    line(10, 14, 21, 14, black);
    line(10, 18, 21, 18, black);
    return cv.data;
  }

  if (type === 'grab') {
    outlinedRect(5, 7, 9, 20);
    outlinedRect(9, 3, 13, 18);
    outlinedRect(13, 1, 17, 18);
    outlinedRect(17, 4, 21, 19);
    outlinedRect(21, 8, 25, 20);
    polygon([[5, 15], [25, 15], [27, 20], [24, 29], [10, 29], [5, 22]], white);
    line(9, 16, 9, 20, black);
    line(13, 16, 13, 20, black);
    line(17, 16, 17, 20, black);
    line(21, 16, 21, 20, black);
    fillRect(10, 27, 23, 29, red);
    return cv.data;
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
    return cv.data;
  }

  if (type === 'wait') {
    outlinedRect(7, 2, 24, 6, white);
    outlinedRect(7, 25, 24, 29, white);
    polygon([[9, 6], [22, 6], [20, 13], [17, 16], [20, 19], [22, 25], [9, 25], [11, 19], [14, 16], [11, 13]], white);
    fillPoly([[11, 7], [20, 7], [18, 12], [16, 14], [14, 12]], red);
    fillPoly([[16, 18], [20, 23], [11, 23]], red);
    fillRect(15, 14, 17, 18, red);
    return cv.data;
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
    line(7, 7, 25, 25, black, 6);
    line(7, 7, 25, 25, red, 3);
    return cv.data;
  }

  return cv.data;
}

function createPinIcon(size) {
  const cv = makeCanvas(size);
  const cx = size * 0.40, cy = size * 0.32, r = size * 0.26;
  const band = Math.max(1, Math.round(size / 32));

  // Needle: thick diagonal from under the head down to the bottom-right
  const nx0 = cx + r * 0.4, ny0 = cy + r * 0.4;
  const nx1 = size * 0.82, ny1 = size * 0.90;
  const nw = Math.max(2, Math.round(size * 0.07));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (distToSegment(x + 0.5, y + 0.5, nx0, ny0, nx1, ny1) <= nw / 2) {
        cv.set(x, y, RED_PAL.shI, 1);
      }
    }
  }

  // Head: circle with a bevel-lit rim (light top-left, shadow bottom-right)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d > r) continue;
      let c = ACCENT;
      if (d > r - band) c = (dx + dy < 0) ? RED_PAL.hiO : RED_PAL.shO;
      else if (d > r - 2 * band) c = (dx + dy < 0) ? RED_PAL.hiI : RED_PAL.shI;
      cv.set(x, y, c, 1);
    }
  }

  // Specular highlight, top-left of the head
  const hx = cx - r * 0.35, hy = cy - r * 0.35, hr = Math.max(1.5, r * 0.28);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x + 0.5 - hx, dy = y + 0.5 - hy;
      if (Math.sqrt(dx * dx + dy * dy) <= hr) cv.set(x, y, RED_PAL.hiO, 1);
    }
  }

  return cv.data;
}

// -- build BMP-in-ICO data (BITMAPINFOHEADER + pixels + AND mask) -------
// BMP pixel data is BGRA with bottom-up rows; the canvas is RGBA top-down.
function buildBMP(size, rgba) {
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

  for (let row = 0; row < size; row++) {
    const srcY = size - 1 - row; // flip to bottom-up
    for (let x = 0; x < size; x++) {
      const s = (srcY * size + x) * 4;
      const d = hdrSize + (row * size + x) * 4;
      buf[d]     = rgba[s + 2]; // B
      buf[d + 1] = rgba[s + 1]; // G
      buf[d + 2] = rgba[s];     // R
      buf[d + 3] = rgba[s + 3]; // A
    }
  }
  // AND mask stays zeroed (alpha channel handles transparency)
  return buf;
}

// -- assemble ICO --------------------------------------------------------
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

// -- minimal PNG encoder (truecolor+alpha, filter 0) ---------------------
// Used for assets/logo.png (the in-app header / landing-page badge).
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

// -- main ----------------------------------------------------------------
const assetsDir = path.join(__dirname, 'assets');
fs.rmSync(assetsDir, { recursive: true, force: true });
fs.mkdirSync(assetsDir);

const ico = createICO([16, 32, 48, 64, 256]);
const outPath = path.join(assetsDir, 'icon.ico');
fs.writeFileSync(outPath, ico);
console.log('Created', outPath, `(${ico.length} bytes)`);

// In-app logo (header badge + landing hero) -- same art, PNG with alpha.
const logoPath = path.join(assetsDir, 'logo.png');
const logo = encodePng(256, createIcon(256));
fs.writeFileSync(logoPath, logo);
console.log('Created', logoPath, `(${logo.length} bytes)`);

// Save button icon -- red retro floppy, PNG with alpha.
const savePath = path.join(assetsDir, 'save.png');
const save = encodePng(64, createSaveIcon(64));
fs.writeFileSync(savePath, save);
console.log('Created', savePath, `(${save.length} bytes)`);

// Download button icon -- red arrow into a gray tray, PNG with alpha.
const dlPath = path.join(assetsDir, 'download.png');
const dl = encodePng(64, createDownloadIcon(64));
fs.writeFileSync(dlPath, dl);
console.log('Created', dlPath, `(${dl.length} bytes)`);

// Folder + file icons (landing page, sidebar tree, context menus).
const folderPath = path.join(assetsDir, 'folder.png');
const folder = encodePng(64, createFolderIcon(64));
fs.writeFileSync(folderPath, folder);
console.log('Created', folderPath, `(${folder.length} bytes)`);

const filePath = path.join(assetsDir, 'file.png');
const file = encodePng(64, createFileIcon(64));
fs.writeFileSync(filePath, file);
console.log('Created', filePath, `(${file.length} bytes)`);

const bundlePath = path.join(assetsDir, 'bundle.png');
const bundle = encodePng(64, createBundleIcon(64));
fs.writeFileSync(bundlePath, bundle);
console.log('Created', bundlePath, `(${bundle.length} bytes)`);

const extractPath = path.join(assetsDir, 'extract.png');
const extract = encodePng(64, createExtractIcon(64));
fs.writeFileSync(extractPath, extract);
console.log('Created', extractPath, `(${extract.length} bytes)`);

for (const cursorName of ['default', 'pointer', 'text', 'resize', 'grab', 'grabbing', 'copy', 'wait', 'blocked', 'help']) {
  const cursorPath = path.join(assetsDir, 'cursor-' + cursorName + '.png');
  const cursor = encodePng(32, createCursorIcon(cursorName, 32));
  fs.writeFileSync(cursorPath, cursor);
  console.log('Created', cursorPath, `(${cursor.length} bytes)`);
}

// Pin icon (file tabs + tab context menu) -- red pushpin, PNG with alpha.
const pinPath = path.join(assetsDir, 'pin.png');
const pin = encodePng(16, createPinIcon(16));
fs.writeFileSync(pinPath, pin);
console.log('Created', pinPath, `(${pin.length} bytes)`);
