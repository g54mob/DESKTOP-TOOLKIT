/**
 * generate-icon.js
 * Creates the General.Utils application icon (assets/icon.ico) and in-app
 * pixel-art assets (logo.png, yt.png, hub.png, save.png, download.png,
 * copy.png, devin.png, and the 10 retro cursor PNGs).
 *
 * Design: a chunky retro-Windows utility workbench window rendered in the
 * markdown-viewer dark/red bevel palette -- a hard-cornered 3D-beveled frame,
 * red gradient title bar, and a sunken workspace well holding a 2x2 grid of
 * utility modules (play triangle, transcript lines, terminal prompt, sliders).
 *
 * Dependency-free: writes BMP-in-ICO and PNG bundles with plain Buffer + zlib.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// -- Colour palette (mirrors theme.json dark variables) ----------------
const FACE      = { r: 0x3a, g: 0x3a, b: 0x3a }; // --face
const FACE_LO   = { r: 0x30, g: 0x30, b: 0x30 }; // --face-lo
const HI_OUTER  = { r: 0x73, g: 0x73, b: 0x73 }; // --hi-outer
const HI_INNER  = { r: 0x4f, g: 0x4f, b: 0x4f }; // --hi-inner
const SH_INNER  = { r: 0x1f, g: 0x1f, b: 0x1f }; // --sh-inner
const SH_OUTER  = { r: 0x00, g: 0x00, b: 0x00 }; // --sh-outer
const SCREEN    = { r: 0x12, g: 0x12, b: 0x12 }; // sunken well
const ACCENT    = { r: 0xff, g: 0x44, b: 0x44 }; // --accent
const ACCENT_DK = { r: 0x7a, g: 0x14, b: 0x14 }; // --accent-dk
const BODY_LINE = { r: 0xa8, g: 0x52, b: 0x52 }; // muted red lines
const WHITE     = { r: 0xf2, g: 0xf2, b: 0xf2 };
const DIM_TEXT  = { r: 0xb8, g: 0xb8, b: 0xb8 };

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
const PAGE_DK    = { r: 0x2f, g: 0x2f, b: 0x2f };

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

function fillRect(cv, x0, y0, x1, y1, color) {
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) cv.set(x, y, color, 1);
  }
}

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
      const topLeft = Math.min(dl, dt) <= Math.min(dr, db);
      const ring = Math.floor(depth / band);
      let c;
      if (ring === 0) c = topLeft ? outerLight : outerDark;
      else            c = topLeft ? innerLight : innerDark;
      cv.set(x, y, c, 1);
    }
  }
}

function drawPlayTriangle(cv, x0, y0, x1, y1, color) {
  const cy = (y0 + y1) / 2;
  const halfH = Math.max(1, (y1 - y0) / 2);
  for (let y = Math.round(y0); y <= Math.round(y1); y++) {
    const t = Math.min(1, Math.abs(y - cy) / halfH);
    const maxX = Math.round(x0 + (x1 - x0) * (1 - t));
    for (let x = Math.round(x0); x <= maxX; x++) {
      cv.set(x, y, color, 1);
    }
  }
}

// -- Main App Icon: Retro Window with 2x2 Utility Workbench ------------
function createIcon(size) {
  const cv = makeCanvas(size);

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

  // 2. Red title bar
  const hasTitle = size >= 32;
  let pageTop = iy0;
  if (hasTitle) {
    const tpad = band;
    const tx0 = ix0 + tpad, tx1 = ix1 - tpad;
    const ty0 = iy0 + tpad;
    const ty1 = ty0 + Math.max(2, Math.round((iy1 - iy0) * 0.18));
    for (let y = ty0; y <= ty1; y++) {
      for (let x = tx0; x <= tx1; x++) {
        cv.set(x, y, mixColor(ACCENT_DK, ACCENT, (x - tx0) / Math.max(1, tx1 - tx0)), 1);
      }
    }
    if (size >= 64) {
      const boxH = Math.max(3, Math.round((ty1 - ty0 + 1) * 0.55));
      const boxPad = Math.max(1, Math.round((ty1 - ty0 + 1) * 0.22));
      const bx1 = tx1 - boxPad, bx0 = bx1 - boxH + 1;
      const by0 = ty0 + boxPad, by1 = by0 + boxH - 1;
      bevelRect(cv, bx0, by0, bx1, by1, 1, Math.max(1, Math.round(size / 128)), true, FACE);
    }
    pageTop = ty1 + Math.max(1, Math.round(size / 64));
  }

  // 3. Sunken workspace well
  const pad = hasTitle ? band : Math.max(1, Math.round(size / 48));
  const sx0 = ix0 + pad, sx1 = ix1 - pad;
  const sy0 = hasTitle ? pageTop : iy0 + pad;
  const sy1 = iy1 - pad;
  const screenBand = size >= 24 ? Math.max(1, Math.round(size / 48)) : 0;
  bevelRect(cv, sx0, sy0, sx1, sy1, 1, screenBand, false, SCREEN);

  const gx0 = sx0 + screenBand, gy0 = sy0 + screenBand;
  const gx1 = sx1 - screenBand, gy1 = sy1 - screenBand;
  const w = gx1 - gx0 + 1, h = gy1 - gy0 + 1;

  if (size >= 32) {
    // 2x2 utility grid inside the workspace
    const innerPad = Math.max(1, Math.round(w * 0.08));
    const gap = Math.max(2, Math.round(w * 0.06));
    const cellW = Math.floor((w - 2 * innerPad - gap) / 2);
    const cellH = Math.floor((h - 2 * innerPad - gap) / 2);
    const cBand = Math.max(1, Math.round(size / 64));

    const c0x = gx0 + innerPad;
    const c1x = c0x + cellW + gap;
    const r0y = gy0 + innerPad;
    const r1y = r0y + cellH + gap;

    // Top-left tile: YT / Play badge (active red)
    bevelRect(cv, c0x, r0y, c0x + cellW - 1, r0y + cellH - 1, 1, cBand, true, RED_FACE, RED_PAL);
    const px0 = c0x + Math.round(cellW * 0.30);
    const px1 = c0x + Math.round(cellW * 0.74);
    const py0 = r0y + Math.round(cellH * 0.24);
    const py1 = r0y + Math.round(cellH * 0.76);
    drawPlayTriangle(cv, px0, py0, px1, py1, WHITE);

    // Top-right tile: Transcript text lines
    bevelRect(cv, c1x, r0y, c1x + cellW - 1, r0y + cellH - 1, 1, cBand, true, PAGE_DK);
    const lineH = Math.max(1, Math.round(cellH * 0.14));
    const lx0 = c1x + Math.round(cellW * 0.18);
    const lxMax = c1x + cellW - 1 - Math.round(cellW * 0.18);
    [0.85, 0.65, 0.78].forEach((wf, idx) => {
      const ly = r0y + Math.round(cellH * (0.24 + idx * 0.24));
      const lx1 = Math.round(lx0 + (lxMax - lx0) * wf);
      fillRect(cv, lx0, ly, lx1, Math.min(r0y + cellH - 1 - cBand, ly + lineH - 1), idx === 0 ? ACCENT : DIM_TEXT);
    });

    // Bottom-left tile: Terminal / Code utility
    bevelRect(cv, c0x, r1y, c0x + cellW - 1, r1y + cellH - 1, 1, cBand, true, PAGE_DK);
    const tyMid = r1y + Math.round(cellH * 0.50);
    const txStart = c0x + Math.round(cellW * 0.22);
    const txEnd = c0x + Math.round(cellW * 0.46);
    drawPlayTriangle(cv, txStart, tyMid - Math.max(1, Math.round(cellH * 0.18)), txEnd, tyMid + Math.max(1, Math.round(cellH * 0.18)), ACCENT);
    fillRect(cv, c0x + Math.round(cellW * 0.52), tyMid + Math.round(cellH * 0.12), c0x + Math.round(cellW * 0.78), tyMid + Math.round(cellH * 0.12) + lineH - 1, WHITE);

    // Bottom-right tile: Sliders / Controls utility
    bevelRect(cv, c1x, r1y, c1x + cellW - 1, r1y + cellH - 1, 1, cBand, true, FACE_LO);
    [0.34, 0.66].forEach((yf, idx) => {
      const sy = r1y + Math.round(cellH * yf);
      const sxA = c1x + Math.round(cellW * 0.18);
      const sxB = c1x + cellW - 1 - Math.round(cellW * 0.18);
      fillRect(cv, sxA, sy, sxB, sy + Math.max(1, cBand) - 1, SH_OUTER);
      const knobX = Math.round(lerp(sxA, sxB, idx === 0 ? 0.35 : 0.68));
      const kw = Math.max(1, Math.round(cellW * 0.12));
      fillRect(cv, knobX - kw, sy - kw, knobX + kw, sy + kw, ACCENT);
    });
  } else {
    // 16px: bold play triangle on left + two red bars on right
    const py0 = gy0 + Math.max(1, Math.round(h * 0.20));
    const py1 = gy1 - Math.max(1, Math.round(h * 0.20));
    const px0 = gx0 + Math.max(1, Math.round(w * 0.12));
    const px1 = gx0 + Math.round(w * 0.45);
    drawPlayTriangle(cv, px0, py0, px1, py1, ACCENT);
    const bx0 = gx0 + Math.round(w * 0.55);
    const bx1 = gx1 - Math.max(1, Math.round(w * 0.12));
    fillRect(cv, bx0, py0, bx1, py0 + 1, WHITE);
    fillRect(cv, bx0, py1 - 1, bx1, py1, BODY_LINE);
  }

  return cv.data;
}

// -- YT Transcript icon: red screen + play triangle + caption lines -------
function createYtIcon(size) {
  const cv = makeCanvas(size);
  const m = Math.max(1, Math.round(size * 0.08));
  const x0 = m, x1 = size - 1 - m;
  const y0 = m + Math.round(size * 0.08), y1 = size - 1 - m - Math.round(size * 0.08);
  const band = Math.max(1, Math.round(size / 36));

  bevelRect(cv, x0, y0, x1, y1, 2, band, true, RED_FACE, RED_PAL);

  // Play triangle on left
  const triX0 = x0 + Math.round((x1 - x0) * 0.16);
  const triX1 = x0 + Math.round((x1 - x0) * 0.44);
  const triY0 = y0 + Math.round((y1 - y0) * 0.24);
  const triY1 = y0 + Math.round((y1 - y0) * 0.76);
  drawPlayTriangle(cv, triX0, triY0, triX1, triY1, WHITE);

  // Three horizontal caption bars on right
  const barX0 = x0 + Math.round((x1 - x0) * 0.52);
  const barMax = x1 - Math.round((x1 - x0) * 0.14);
  const barH = Math.max(2, Math.round(size * 0.07));
  [
    { yf: 0.28, wf: 1.0 },
    { yf: 0.48, wf: 0.82 },
    { yf: 0.68, wf: 0.65 },
  ].forEach(b => {
    const by = y0 + Math.round((y1 - y0) * b.yf);
    const bx1 = Math.round(barX0 + (barMax - barX0) * b.wf);
    fillRect(cv, barX0, by, bx1, by + barH - 1, WHITE);
  });

  return cv.data;
}

// -- IG Reel icon: retro beveled camera/reel badge + lens + play/captions --
function createIgIcon(size) {
  const cv = makeCanvas(size);
  const m = Math.max(1, Math.round(size * 0.08));
  const x0 = m, x1 = size - 1 - m;
  const y0 = m, y1 = size - 1 - m;
  const band = Math.max(1, Math.round(size / 36));

  bevelRect(cv, x0, y0, x1, y1, 2, band, true, RED_FACE, RED_PAL);

  // Top clapper/reel stripe inside badge
  const inX0 = x0 + 2 * band + 2, inX1 = x1 - 2 * band - 2;
  const inY0 = y0 + 2 * band + 2;
  const inY1 = inY0 + Math.max(3, Math.round((y1 - y0) * 0.16));
  fillRect(cv, inX0, inY0, inX1, inY1, ACCENT_DK);

  // Diagonal clapper ticks on top stripe
  const tickW = Math.max(2, Math.round(size * 0.06));
  for (let i = 0; i < 3; i++) {
    const tx = inX0 + Math.round((i + 0.35) * ((inX1 - inX0) / 3.2));
    fillRect(cv, tx, inY0 + 1, Math.min(inX1 - 1, tx + tickW), inY1 - 1, WHITE);
  }

  // Camera viewfinder dot at top-right below stripe
  const dotSize = Math.max(2, Math.round(size * 0.06));
  const dotX = inX1 - dotSize - Math.max(1, Math.round(size * 0.04));
  const dotY = inY1 + Math.max(2, Math.round(size * 0.05));
  fillRect(cv, dotX, dotY, dotX + dotSize, dotY + dotSize, WHITE);

  // Center circular lens ring with play triangle inside
  const cx = (x0 + x1) / 2;
  const cy = y0 + Math.round((y1 - y0) * 0.58);
  const rOuter = Math.round(size * 0.23);
  const rInner = Math.round(size * 0.16);
  for (let y = Math.floor(cy - rOuter - 1); y <= Math.ceil(cy + rOuter + 1); y++) {
    for (let x = Math.floor(cx - rOuter - 1); x <= Math.ceil(cx + rOuter + 1); x++) {
      const d = Math.sqrt((x - cx) ** 2 + (y - cy) ** 2);
      if (d <= rOuter && d >= rInner) {
        cv.set(x, y, WHITE, 1);
      } else if (d < rInner) {
        cv.set(x, y, SCREEN, 1);
      }
    }
  }

  const triX0 = Math.round(cx - rInner * 0.36);
  const triX1 = Math.round(cx + rInner * 0.52);
  const triY0 = Math.round(cy - rInner * 0.48);
  const triY1 = Math.round(cy + rInner * 0.48);
  drawPlayTriangle(cv, triX0, triY0, triX1, triY1, ACCENT);

  return cv.data;
}

// -- Video File (.mp4/.mkv) icon: retro film frame + waveform/captions ----
function createVideoIcon(size) {
  const cv = makeCanvas(size);
  const m = Math.max(1, Math.round(size * 0.06));
  const x0 = m, x1 = size - 1 - m;
  const y0 = m + Math.round(size * 0.06), y1 = size - 1 - m - Math.round(size * 0.06);
  const band = Math.max(1, Math.round(size / 36));

  // Outer raised frame
  bevelRect(cv, x0, y0, x1, y1, 2, band, true, FACE);

  // Top red film/clapper header strip with sprocket holes
  const hdrY0 = y0 + 2 * band;
  const hdrY1 = hdrY0 + Math.round((y1 - y0) * 0.22);
  fillRect(cv, x0 + 2 * band, hdrY0, x1 - 2 * band, hdrY1, ACCENT_DK);
  const holeW = Math.max(2, Math.round(size * 0.07));
  const holeH = Math.max(2, Math.round((hdrY1 - hdrY0) * 0.52));
  const holeY = hdrY0 + Math.round((hdrY1 - hdrY0 - holeH) / 2);
  for (let i = 0; i < 4; i++) {
    const hx = x0 + 3 * band + Math.round(i * ((x1 - x0 - 6 * band - holeW) / 3));
    fillRect(cv, hx, holeY, hx + holeW, holeY + holeH, WHITE);
  }

  // Sunken dark viewport well below header
  const wellX0 = x0 + 2 * band, wellX1 = x1 - 2 * band;
  const wellY0 = hdrY1 + band, wellY1 = y1 - 2 * band;
  bevelRect(cv, wellX0, wellY0, wellX1, wellY1, 1, band, false, SCREEN);

  // Play triangle on left + caption lines at bottom-right inside well
  const triX0 = wellX0 + Math.round((wellX1 - wellX0) * 0.14);
  const triX1 = wellX0 + Math.round((wellX1 - wellX0) * 0.42);
  const triY0 = wellY0 + Math.round((wellY1 - wellY0) * 0.20);
  const triY1 = wellY0 + Math.round((wellY1 - wellY0) * 0.80);
  drawPlayTriangle(cv, triX0, triY0, triX1, triY1, ACCENT);

  const barX0 = wellX0 + Math.round((wellX1 - wellX0) * 0.50);
  const barMax = wellX1 - Math.round((wellX1 - wellX0) * 0.12);
  const barH = Math.max(2, Math.round(size * 0.06));
  [
    { yf: 0.26, wf: 0.95, c: WHITE },
    { yf: 0.50, wf: 0.78, c: ACCENT },
    { yf: 0.72, wf: 0.88, c: DIM_TEXT },
  ].forEach(b => {
    const by = wellY0 + Math.round((wellY1 - wellY0) * b.yf);
    const bx1 = Math.round(barX0 + (barMax - barX0) * b.wf);
    fillRect(cv, barX0, by, bx1, by + barH - 1, b.c);
  });

  return cv.data;
}

// -- X.com icon: dark beveled badge + crisp white/red X monogram ----------
function createXIcon(size) {
  const cv = makeCanvas(size);
  const m = Math.max(1, Math.round(size * 0.08));
  const x0 = m, x1 = size - 1 - m;
  const y0 = m, y1 = size - 1 - m;
  const band = Math.max(1, Math.round(size / 36));

  bevelRect(cv, x0, y0, x1, y1, 2, band, true, SCREEN);

  const pad = Math.round(size * 0.23);
  const ax0 = pad, ay0 = pad;
  const ax1 = size - 1 - pad, ay1 = size - 1 - pad;
  const span = Math.max(1, ay1 - ay0);
  const stroke = Math.max(2, Math.round(size * 0.095));

  for (let y = ay0; y <= ay1; y++) {
    const t = (y - ay0) / span;
    const cx1 = ax0 + t * (ax1 - ax0);
    const cx2 = ax1 - t * (ax1 - ax0);
    for (let x = ax0; x <= ax1; x++) {
      if (Math.abs(x - cx1) <= stroke * 0.65) {
        cv.set(x, y, WHITE, 1);
      } else if (Math.abs(x - cx2) <= stroke * 0.48) {
        cv.set(x, y, ACCENT, 1);
      }
    }
  }

  return cv.data;
}

// -- Hub / Grid icon: 2x2 raised beveled tiles ----------------------------
function createHubIcon(size) {
  const cv = makeCanvas(size);
  const m = Math.max(2, Math.round(size * 0.10));
  const gap = Math.max(2, Math.round(size * 0.08));
  const band = Math.max(1, Math.round(size / 40));
  const span = size - 2 * m;
  const cell = Math.floor((span - gap) / 2);

  const coords = [
    { x: m, y: m, active: true },
    { x: m + cell + gap, y: m, active: false },
    { x: m, y: m + cell + gap, active: false },
    { x: m + cell + gap, y: m + cell + gap, active: false },
  ];

  coords.forEach(c => {
    if (c.active) {
      bevelRect(cv, c.x, c.y, c.x + cell - 1, c.y + cell - 1, 2, band, true, RED_FACE, RED_PAL);
    } else {
      bevelRect(cv, c.x, c.y, c.x + cell - 1, c.y + cell - 1, 2, band, true, FACE);
    }
  });

  return cv.data;
}

// -- Copy icon: two overlapping retro pages with red lines ----------------
function createCopyIcon(size) {
  const cv = makeCanvas(size);
  const band = Math.max(1, Math.round(size / 40));
  const w = Math.round(size * 0.56);
  const h = Math.round(size * 0.66);

  const backX0 = Math.round(size * 0.12), backY0 = Math.round(size * 0.08);
  const frontX0 = Math.round(size * 0.30), frontY0 = Math.round(size * 0.24);

  bevelRect(cv, backX0, backY0, backX0 + w, backY0 + h, 1, band, true, FACE, SILVER_PAL);
  bevelRect(cv, frontX0, frontY0, frontX0 + w, frontY0 + h, 1, band, true, PAGE_DK, SILVER_PAL);

  const lineH = Math.max(1, Math.round(size * 0.05));
  const lx0 = frontX0 + Math.round(w * 0.18);
  const lxMax = frontX0 + w - Math.round(w * 0.18);
  [0.26, 0.48, 0.70].forEach((yf, idx) => {
    const ly = frontY0 + Math.round(h * yf);
    const lx1 = Math.round(lx0 + (lxMax - lx0) * (idx === 0 ? 0.65 : 0.90));
    fillRect(cv, lx0, ly, lx1, ly + lineH - 1, idx === 0 ? ACCENT : BODY_LINE);
  });

  return cv.data;
}

// -- Save icon: a red retro floppy ---------------------------------------
function createSaveIcon(size) {
  const cv = makeCanvas(size);
  const m = Math.max(1, Math.round(size * 0.05));
  const x0 = m, y0 = m, x1 = size - 1 - m, y1 = size - 1 - m;
  const clip = Math.round(size * 0.17);
  const band = Math.max(1, Math.round(size / 40));
  const bands = 2;

  bevelRect(cv, x0, y0, x1, y1, bands, band, true, RED_FACE, RED_PAL);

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

  const shX0 = x0 + Math.round(size * 0.10), shX1 = x1 - Math.round(size * 0.24);
  const shY0 = y0 + Math.round(size * 0.07), shY1 = y0 + Math.round(size * 0.42);
  bevelRect(cv, shX0, shY0, shX1, shY1, 1, band, true, SILVER_FACE, SILVER_PAL);
  const slotW = Math.max(2, Math.round(size * 0.06));
  const slotX1 = shX1 - Math.max(2, Math.round(size * 0.08));
  const slotX0 = slotX1 - slotW;
  for (let y = shY0 + band + 1; y < shY1 - band; y++) {
    for (let x = slotX0; x <= slotX1; x++) cv.set(x, y, SILVER_PAL.shO, 1);
  }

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

  const trayY0 = y0 + Math.round(size * 0.74);
  const postW = Math.max(2, Math.round(size * 0.11));
  const barH = Math.max(2, Math.round(size * 0.11));
  bevelRect(cv, x0, trayY0, x0 + postW - 1, y1, 1, band, true, FACE);
  bevelRect(cv, x1 - postW + 1, trayY0, x1, y1, 1, band, true, FACE);
  bevelRect(cv, x0, y1 - barH + 1, x1, y1, 1, band, true, FACE);

  return cv.data;
}

// -- Devin Sessions icon: terminal window + chat lines + database drum ----
function createDevinIcon(size) {
  const cv = makeCanvas(size);
  const band = Math.max(1, Math.round(size / 40));
  const m = Math.max(1, Math.round(size * 0.04));

  // Terminal window (raised frame, red title strip, sunken screen)
  const wx0 = m, wy0 = m + Math.round(size * 0.02);
  const wx1 = size - 1 - m - Math.round(size * 0.10), wy1 = size - 1 - m - Math.round(size * 0.16);
  bevelRect(cv, wx0, wy0, wx1, wy1, 2, band, true, FACE);
  const tY0 = wy0 + 2 * band, tY1 = tY0 + Math.max(3, Math.round(size * 0.11));
  fillRect(cv, wx0 + 2 * band, tY0, wx1 - 2 * band, tY1, ACCENT_DK);
  const dot = Math.max(1, Math.round(size * 0.04));
  for (let i = 0; i < 3; i++) {
    const dx = wx1 - 2 * band - Math.round(size * 0.05) - i * (dot + Math.max(1, Math.round(size * 0.035)));
    const dy = tY0 + Math.round((tY1 - tY0 - dot) / 2);
    fillRect(cv, dx - dot + 1, dy, dx, dy + dot - 1, i === 0 ? WHITE : DIM_TEXT);
  }
  const sx0 = wx0 + 2 * band, sx1 = wx1 - 2 * band;
  const sy0 = tY1 + band, sy1 = wy1 - 2 * band;
  bevelRect(cv, sx0, sy0, sx1, sy1, 1, band, false, SCREEN);

  // ">" prompt chevron (accent) + chat transcript lines
  const sw = sx1 - sx0, sh = sy1 - sy0;
  const chX = sx0 + Math.round(sw * 0.10);
  const chY = sy0 + Math.round(sh * 0.16);
  const chH = Math.max(4, Math.round(sh * 0.30));
  const stroke = Math.max(2, Math.round(size * 0.05));
  for (let y = 0; y <= chH; y++) {
    const t = 1 - Math.abs(y - chH / 2) / (chH / 2);
    const x = chX + Math.round(t * chH * 0.55);
    fillRect(cv, x, chY + y, x + stroke - 1, chY + y, ACCENT);
  }
  const lineH = Math.max(2, Math.round(size * 0.05));
  const lx0 = chX + Math.round(chH * 0.55) + stroke + Math.round(sw * 0.08);
  fillRect(cv, lx0, chY + Math.round(chH / 2) - Math.floor(lineH / 2), lx0 + Math.round(sw * 0.30), chY + Math.round(chH / 2) - Math.floor(lineH / 2) + lineH - 1, WHITE);
  [
    { yf: 0.66, x0f: 0.10, wf: 0.62, c: BODY_LINE },
    { yf: 0.82, x0f: 0.10, wf: 0.44, c: DIM_TEXT },
  ].forEach((b) => {
    const by = sy0 + Math.round(sh * b.yf);
    const bx0 = sx0 + Math.round(sw * b.x0f);
    fillRect(cv, bx0, by, bx0 + Math.round(sw * b.wf), by + lineH - 1, b.c);
  });

  // Database drum (silver cylinder with two ring seams), bottom-right
  const cw = Math.round(size * 0.42);
  const cx0 = size - 1 - m - cw, cx1 = size - 1 - m;
  const ccx = (cx0 + cx1) / 2, rx = cw / 2;
  const ry = Math.max(2, Math.round(size * 0.07));
  const cTop = size - 1 - m - Math.round(size * 0.44), cBot = size - 1 - m - ry;
  const SILVER_DK = { r: 0x7c, g: 0x7c, b: 0x7c };
  const SILVER_HI = { r: 0xe6, g: 0xe6, b: 0xe6 };
  const inEllipse = (x, y, cy) => ((x - ccx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1;
  for (let y = cTop - ry - 1; y <= cBot + ry + 1; y++) {
    for (let x = cx0 - 1; x <= cx1 + 1; x++) {
      const inBody = (x >= cx0 && x <= cx1 && y >= cTop && y <= cBot) || inEllipse(x, y, cBot);
      const inTop = inEllipse(x, y, cTop);
      if (!inBody && !inTop) continue;
      // 1-px black outline where a neighbour falls outside the drum
      const outside = (xx, yy) => !(((xx >= cx0 && xx <= cx1 && yy >= cTop && yy <= cBot) || inEllipse(xx, yy, cBot)) || inEllipse(xx, yy, cTop));
      if (outside(x - 1, y) || outside(x + 1, y) || outside(x, y - 1) || outside(x, y + 1)) {
        cv.set(x, y, SH_OUTER, 1);
        continue;
      }
      if (inTop) {
        cv.set(x, y, y < cTop ? SILVER_HI : LABEL_FACE, 1);
        continue;
      }
      // Body shading: lighter on the left, darker on the right
      const t = (x - cx0) / Math.max(1, cx1 - cx0);
      cv.set(x, y, mixColor(SILVER_HI, SILVER_DK, t), 1);
    }
  }
  // top-ellipse rim + two seams (lower halves of ellipses) in dark grey
  const seams = [cTop, cTop + Math.round((cBot - cTop) / 2), cBot];
  seams.forEach((cy, idx) => {
    for (let x = Math.ceil(cx0 + 1); x <= Math.floor(cx1 - 1); x++) {
      const dy = ry * Math.sqrt(Math.max(0, 1 - ((x - ccx) / rx) ** 2));
      const y = Math.round(cy + dy);
      cv.set(x, y, idx === 0 ? SILVER_DK : SH_INNER, 1);
    }
  });
  // red accent dot on the drum (the "live" session)
  const ad = Math.max(2, Math.round(size * 0.05));
  const adx = Math.round(cx1 - rx * 0.55), ady = Math.round(cTop + (cBot - cTop) * 0.30);
  fillRect(cv, adx, ady, adx + ad - 1, ady + ad - 1, ACCENT);

  return cv.data;
}

// -- Retro Cursor Icons (10 states, matching markdown-viewer) ------------
function createCursorIcon(type, size) {
  const cv = makeCanvas(size);
  const black = SH_OUTER;
  const white = WHITE;
  const red = ACCENT;
  const fillR = (x1, y1, x2, y2, color) => fillRect(cv, x1, y1, x2, y2, color);
  const outlinedRect = (x1, y1, x2, y2, fill = white) => {
    fillR(x1, y1, x2, y2, black);
    if (x2 - x1 > 1 && y2 - y1 > 1) fillR(x1 + 1, y1 + 1, x2 - 1, y2 - 1, fill);
  };
  const line = (x1, y1, x2, y2, color, width = 1) => {
    let x = x1, y = y1;
    const dx = Math.abs(x2 - x1), sx = x1 < x2 ? 1 : -1;
    const dy = -Math.abs(y2 - y1), sy = y1 < y2 ? 1 : -1;
    let error = dx + dy;
    while (true) {
      const half = Math.floor(width / 2);
      fillR(x - half, y - half, x + half, y + half, color);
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
    for (let i = 0; i < points.length; i++) {
      line(points[i][0], points[i][1], points[(i + 1) % points.length][0], points[(i + 1) % points.length][1], black);
    }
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
      fillR(21, 11, 24, 14, red);
      outlinedRect(21, 18, 24, 21, red);
    }
    if (type === 'default') fillR(10, 24, 12, 26, red);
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
    fillR(11, 27, 23, 29, red);
    return cv.data;
  }

  if (type === 'text') {
    outlinedRect(6, 2, 25, 6, white);
    outlinedRect(14, 5, 18, 26, white);
    outlinedRect(6, 25, 25, 29, white);
    fillR(15, 6, 17, 25, red);
    return cv.data;
  }

  if (type === 'resize') {
    polygon([[1, 16], [9, 8], [9, 13], [14, 13], [14, 19], [9, 19], [9, 24]], white);
    polygon([[30, 16], [22, 8], [22, 13], [17, 13], [17, 19], [22, 19], [22, 24]], white);
    fillR(10, 15, 21, 17, red);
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
    fillR(10, 27, 23, 29, red);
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
    fillR(11, 26, 23, 28, red);
    return cv.data;
  }

  if (type === 'wait') {
    outlinedRect(7, 2, 24, 6, white);
    outlinedRect(7, 25, 24, 29, white);
    polygon([[9, 6], [22, 6], [20, 13], [17, 16], [20, 19], [22, 25], [9, 25], [11, 19], [14, 16], [11, 13]], white);
    fillPoly([[11, 7], [20, 7], [18, 12], [16, 14], [14, 12]], red);
    fillPoly([[16, 18], [20, 23], [11, 23]], red);
    fillR(15, 14, 17, 18, red);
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

// -- BMP-in-ICO + PNG encoders -------------------------------------------
function buildBMP(size, rgba) {
  const hdrSize = 40;
  const rowBytes = size * 4;
  const maskRowBytes = Math.ceil(size / 32) * 4;
  const maskSize = maskRowBytes * size;
  const dataLen = hdrSize + (rowBytes * size) + maskSize;
  const buf = Buffer.alloc(dataLen);

  buf.writeUInt32LE(40,          0);
  buf.writeInt32LE(size,         4);
  buf.writeInt32LE(size * 2,     8);
  buf.writeUInt16LE(1,          12);
  buf.writeUInt16LE(32,         14);
  buf.writeUInt32LE(0,          16);
  buf.writeUInt32LE(rowBytes * size + maskSize, 20);

  for (let row = 0; row < size; row++) {
    const srcY = size - 1 - row;
    for (let x = 0; x < size; x++) {
      const s = (srcY * size + x) * 4;
      const d = hdrSize + (row * size + x) * 4;
      buf[d]     = rgba[s + 2];
      buf[d + 1] = rgba[s + 1];
      buf[d + 2] = rgba[s];
      buf[d + 3] = rgba[s + 3];
    }
  }
  return buf;
}

function createICO(sizes) {
  const images = sizes.map(s => {
    const px = createIcon(s);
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
  ihdr[8] = 8; ihdr[9] = 6;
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

// -- Main ----------------------------------------------------------------
const assetsDir = path.join(__dirname, 'assets');
fs.rmSync(assetsDir, { recursive: true, force: true });
fs.mkdirSync(assetsDir, { recursive: true });

const ico = createICO([16, 32, 48, 64, 256]);
fs.writeFileSync(path.join(assetsDir, 'icon.ico'), ico);

const writePng = (name, size, rgba) => {
  fs.writeFileSync(path.join(assetsDir, name), encodePng(size, rgba));
};

writePng('logo.png', 256, createIcon(256));
writePng('yt.png', 64, createYtIcon(64));
writePng('ig.png', 64, createIgIcon(64));
writePng('x.png', 64, createXIcon(64));
writePng('video.png', 64, createVideoIcon(64));
writePng('hub.png', 64, createHubIcon(64));
writePng('copy.png', 64, createCopyIcon(64));
writePng('save.png', 64, createSaveIcon(64));
writePng('download.png', 64, createDownloadIcon(64));
writePng('devin.png', 64, createDevinIcon(64));

for (const cursorName of ['default', 'pointer', 'text', 'resize', 'grab', 'grabbing', 'copy', 'wait', 'blocked', 'help']) {
  writePng('cursor-' + cursorName + '.png', 32, createCursorIcon(cursorName, 32));
}

console.log('[GeneralUtils] generated assets in', assetsDir);
