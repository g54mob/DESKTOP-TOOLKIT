const { app, BrowserWindow, ipcMain, screen, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { pathToFileURL } = require('url');

// Regenerate the icon assets on every dev launch so a fresh copy of the
// project always gets the proper taskbar icon the moment `npx electron .`
// runs. Packaged builds skip this -- the generator isn't shipped with them.
if (!app.isPackaged) {
  try {
    fs.rmSync(path.join(__dirname, 'assets'), { recursive: true, force: true });
    require('./generate-icon.js');
  } catch (err) {
    console.error('[ScreenDimmer] icon generation failed:', err.message);
  }
}

const iconPath = path.join(__dirname, 'assets', 'icon.ico');
const INDEX_URL = pathToFileURL(path.join(__dirname, 'index.html')).href;
const OVERLAY_URL = pathToFileURL(path.join(__dirname, 'overlay.html')).href;

// A file dropped from Explorer (or a stray link) must never replace the app
// UI: deny window.open outright and veto every navigation away from the page
// the window was loaded with.
function blockNavigation(win, pageUrl) {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, targetUrl) => {
    const target = new URL(targetUrl);
    target.hash = '';
    target.search = '';
    if (target.href !== pageUrl) event.preventDefault();
  });
}

// ---------------------------------------------------------------------------
// State -- one source of truth lives here in main. The control window only
// renders it: it reads it at load and stays in step through the
// 'dimmer:state' broadcast. opacity / redTint are clamped to [0, 0.8]; the
// boolean is coerced. opacity and redTint persist to settings.json in
// DATA_DIR (writable when packaged -- __dirname inside an app.asar is not);
// `enabled` always starts true and is never saved.
// ---------------------------------------------------------------------------
const DATA_DIR = app.isPackaged ? app.getPath('userData') : __dirname;
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const LEVEL_MAX = 0.8;

const state = { opacity: 0.25, redTint: 0, enabled: true };

const clampLevel = (v) => Math.min(LEVEL_MAX, Math.max(0, v));

function loadSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      if (Number.isFinite(parsed.opacity)) state.opacity = clampLevel(parsed.opacity);
      if (Number.isFinite(parsed.redTint)) state.redTint = clampLevel(parsed.redTint);
    }
  } catch (_) {
    /* missing or corrupt settings -- the defaults stand */
  }
}

let saveTimer = null;
function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify({
      opacity: state.opacity,
      redTint: state.redTint,
    }, null, 2));
  } catch (err) {
    console.error('[ScreenDimmer] settings write failed:', err.message);
  }
}
// Debounced: a dragged slider would otherwise rewrite the file on every tick.
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveSettings, 250);
}

// Screen capture. Every window of this app is excluded from capture
// (PrintScreen, Snipping Tool, OBS display capture, Teams/Zoom sharing):
// the dim is for the person at the monitor, not for the recording.
// setContentProtection() maps to WDA_EXCLUDEFROMCAPTURE, which only exists
// from Windows 10 2004 (build 19041); older builds treat it as WDA_MONITOR
// and would record the overlay as a solid BLACK screen -- so it is off there.
const EXCLUDE_FROM_CAPTURE = process.platform === 'win32'
  && Number(os.release().split('.')[2]) >= 19041;

// Native z-order helpers (koffi -> user32/dwmapi). Fall back to moveTop()
// if koffi can't load or a call ever fails.
//
// getNativeWindowHandle() returns the HWND inside a Buffer, and koffi passes
// a Buffer's DATA ADDRESS to a pointer parameter -- never the handle stored
// in it -- so the HWND parameters are declared intptr_t and handed the
// numeric value (a BigInt on 64-bit Windows).
const hwndOf = (win) => {
  const buf = win.getNativeWindowHandle();
  return buf.length >= 8 ? buf.readBigInt64LE(0) : BigInt(buf.readInt32LE(0));
};

let native = null;
try {
  const koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  const dwmapi = koffi.load('dwmapi.dll');
  const getWindow = user32.func('intptr_t __stdcall GetWindow(intptr_t hwnd, uint32 cmd)');
  const isWindowVisible = user32.func('bool __stdcall IsWindowVisible(intptr_t hwnd)');
  const beginDefer = user32.func('intptr_t __stdcall BeginDeferWindowPos(int count)');
  const deferPos = user32.func('intptr_t __stdcall DeferWindowPos(intptr_t hdwp, intptr_t hwnd, intptr_t insertAfter, int x, int y, int cx, int cy, uint32 flags)');
  const endDefer = user32.func('bool __stdcall EndDeferWindowPos(intptr_t hdwp)');
  const getAffinity = user32.func('bool __stdcall GetWindowDisplayAffinity(intptr_t hwnd, _Out_ uint32_t *affinity)');
  const isWindow = user32.func('bool __stdcall IsWindow(intptr_t hwnd)');
  const dwmGetAttr = dwmapi.func('int32 __stdcall DwmGetWindowAttribute(intptr_t hwnd, uint32 attr, _Out_ uint32_t *value, uint32 size)');
  const GW_HWNDPREV = 3;
  const DWMWA_CLOAKED = 14;
  // SWP_NOSIZE|SWP_NOMOVE|SWP_NOREDRAW|SWP_NOACTIVATE|SWP_NOOWNERZORDER
  const STACK_FLAGS = 0x0001 | 0x0002 | 0x0008 | 0x0010 | 0x0200;

  // Visible to the user: shown and not cloaked (a suspended UWP app or a
  // window on another virtual desktop is "visible" but never drawn).
  const isShown = (hwnd) => {
    if (!isWindowVisible(hwnd)) return false;
    const cloaked = [0];
    return dwmGetAttr(hwnd, DWMWA_CLOAKED, cloaked, 4) !== 0 || cloaked[0] === 0;
  };

  // Windows that stay above us even straight after a restack. They live in a
  // higher z-order band than any ordinary top-most window (the Clock app's
  // "keep on top" mini view, Explorer's 1x1 ThumbnailDeviceHelperWnd) and
  // cannot be beaten without UIAccess, so they are ignored rather than
  // fought every second, forever.
  const outOfReach = new Set();

  native = {
    // The first window that breaks `order` (top first) as the top of the
    // z-order, or null when the order is already right: walking up from the
    // last window meets our windows in sequence and nothing else the user
    // can see.
    blocker(order) {
      let i = order.length - 1;
      let hwnd = order[i--];
      for (let guard = 0; guard < 1024; guard++) {
        hwnd = BigInt(getWindow(hwnd, GW_HWNDPREV));
        if (hwnd === 0n) return i < 0 ? null : order[i];
        if (i >= 0 && hwnd === order[i]) { i--; continue; }
        if (outOfReach.has(hwnd)) continue;
        if (order.includes(hwnd) || isShown(hwnd)) return hwnd;
      }
      return order[0];
    },
    markOutOfReach(hwnd) {
      for (const h of outOfReach) if (!isWindow(h)) outOfReach.delete(h);
      outOfReach.add(hwnd);
    },
    // One atomic DeferWindowPos batch: order[0] to HWND_TOP, each following
    // window directly below the previous one. No intermediate state where an
    // overlay sits above the control panel ever reaches the screen.
    restack(order) {
      let hdwp = beginDefer(order.length);
      let after = 0n;
      for (const hwnd of order) {
        if (!hdwp) return false;
        hdwp = deferPos(hdwp, hwnd, after, 0, 0, 0, 0, STACK_FLAGS);
        after = hwnd;
      }
      return !!hdwp && endDefer(hdwp);
    },
    affinity(hwnd) {
      const out = [0];
      return getAffinity(hwnd, out) ? out[0] : -1;
    },
  };
} catch (err) {
  console.error('[ScreenDimmer] koffi unavailable, using moveTop() fallback:', err.message);
}

// One instance only: a second launch would share the userData profile (the
// locked GPUCache / "Unable to move the cache" errors) and stack a second
// invisible overlay with its own re-assert loop.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (controlWindow && !controlWindow.isDestroyed()) {
      if (controlWindow.isMinimized()) controlWindow.restore();
      controlWindow.show();
      controlWindow.focus();
    }
  });
}

// One overlay per display, keyed by display.id. syncOverlays() is the only
// place overlays are created or destroyed: it runs at startup and whenever
// the display set changes. Each overlay covers its WHOLE display, taskbar
// included, at the 'screen-saver' level.
const overlays = new Map(); // display.id -> BrowserWindow
let controlWindow = null;

// The overlay is ONE uniform colour at ONE window-level alpha, not a
// transparent page. Stacking the dim layer (black, a) and the tint layer
// (rgb(255,40,0), r) over the screen gives exactly
//   alpha = 1 - (1 - a)(1 - r),  colour = rgb(255,40,0) * r / alpha
// which is what an opaque window at setOpacity(alpha) paints. Why not
// `transparent: true`: Chromium renders those through UpdateLayeredWindow
// (per-pixel alpha, re-uploaded by the CPU on every repaint), which
// Windows 10 refuses to exclude from capture (SetWindowDisplayAffinity
// silently stays WDA_NONE), and that CPU-fed full-screen layer is the
// flicker-prone path. A constant-alpha (LWA_ALPHA) window is blended by DWM
// with no further involvement from us.
// alpha tops out at 1 - 0.2 * 0.2 = 0.96, so the window never counts as
// opaque to other apps' occlusion checks (Chromium stops painting windows
// it believes are fully covered).
function overlayLook() {
  const alpha = 1 - (1 - state.opacity) * (1 - state.redTint);
  const k = alpha > 0 ? state.redTint / alpha : 0;
  const hex = (v) => Math.round(v).toString(16).padStart(2, '0');
  return { color: `#${hex(255 * k)}${hex(40 * k)}00`, alpha };
}

// Per-overlay record of what was last applied, so a repeated sync (e.g. a
// spurious display-metrics-changed from any app broadcasting a settings
// change) touches nothing: every redundant setBounds() is a window move,
// every redundant setBackgroundColor() a repaint.
const applied = new WeakMap(); // BrowserWindow -> { color, alpha }

function appliedOf(win) {
  let rec = applied.get(win);
  if (!rec) applied.set(win, (rec = {}));
  return rec;
}

function applyOverlayLook(win) {
  const rec = appliedOf(win);
  const { color, alpha } = overlayLook();
  if (rec.color !== color) { win.setBackgroundColor(color); rec.color = color; }
  if (rec.alpha !== alpha) { win.setOpacity(alpha); rec.alpha = alpha; }
}

function applyOverlayBounds(win, display) {
  const { x, y, width, height } = display.bounds;
  const cur = win.getBounds();
  if (cur.x !== x || cur.y !== y || cur.width !== width || cur.height !== height) {
    win.setBounds({ x, y, width, height });
  }
}

function applyOverlayVisibility(win) {
  if (state.enabled) {
    if (!win.isVisible()) win.showInactive();
  } else if (win.isVisible()) {
    win.hide();
  }
}

// Exclude a window from screen capture and say so if Windows did not take it.
// Chromium only applies the affinity once the window is shown, so a hidden
// window is checked on its first 'show'.
function excludeFromCapture(win, label) {
  if (!EXCLUDE_FROM_CAPTURE) return;
  win.setContentProtection(true);
  if (!native) return;
  const check = () => {
    if (win.isDestroyed()) return;
    const affinity = native.affinity(hwndOf(win));
    if (affinity !== 0x11) {
      console.error(`[ScreenDimmer] ${label}: capture exclusion not applied (affinity ${affinity}).`);
    }
  };
  if (win.isVisible()) check(); else win.once('show', check);
}

function createOverlayWindow(display) {
  const { x, y, width, height } = display.bounds;
  const { color } = overlayLook();

  const win = new BrowserWindow({
    x: x,
    y: y,
    width: width,
    height: height,
    icon: iconPath,
    transparent: false,
    backgroundColor: color,
    frame: false,
    // No WS_THICKFRAME: no resize border and no show/hide window animation
    // on toggle (transparent windows used to get this implicitly).
    thickFrame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false,
    hasShadow: false,
    resizable: false,
    movable: false,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // setOpacity() makes it an LWA_ALPHA layered window, setIgnoreMouseEvents()
  // adds WS_EX_TRANSPARENT (click-through), and content protection goes on
  // the finished window -- the order the capture check was verified with.
  appliedOf(win).color = color;
  applyOverlayLook(win);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setIgnoreMouseEvents(true);
  excludeFromCapture(win, 'overlay');
  blockNavigation(win, OVERLAY_URL);
  win.loadFile('overlay.html');
  // Mixed-DPI: the real geometry is only settled once the page is up, so the
  // bounds are applied again on did-finish-load (the same pattern the single
  // primary-display overlay used).
  win.webContents.once('did-finish-load', () => {
    if (!win.isDestroyed()) applyOverlayBounds(win, display);
  });
  return win;
}

function syncOverlays() {
  const seen = new Set();
  for (const display of screen.getAllDisplays()) {
    seen.add(display.id);
    let win = overlays.get(display.id);
    if (!win || win.isDestroyed()) {
      win = createOverlayWindow(display);
      overlays.set(display.id, win);
    }
    applyOverlayBounds(win, display);
    applyOverlayVisibility(win);
  }
  for (const [id, win] of overlays) {
    if (!seen.has(id)) {
      if (!win.isDestroyed()) win.destroy();
      overlays.delete(id);
    }
  }
  restack();
}

// Windows merges ALL top-most windows (across processes) into one band
// where the most recently raised window wins -- Electron's level names only
// order windows within this process. The overlays are focusable:false and
// never get activated, so another app's top-most window (e.g. clear-view, a
// tooltip, a taskbar thumbnail) pops ABOVE the dim layer. restack() puts
// the control panel on top and the overlays directly beneath it.
//
// Two rules keep this from flickering:
// - Nothing is moved while the order is already right (the common case),
//   so the once-a-second re-assert costs a few GetWindow calls and no
//   z-order change at all.
// - When it does move, it is ONE DeferWindowPos batch. Raising the windows
//   one by one put every overlay above the control panel for a moment, and
//   any DWM frame composed in that gap showed the panel dimmed.
let nativeStackFailed = false;
function restack() {
  const wins = [controlWindow, ...overlays.values()].filter((w) =>
    w && !w.isDestroyed() && w.isVisible() && !w.isMinimized());
  if (!wins.length) return;
  if (native && !nativeStackFailed) {
    const order = wins.map(hwndOf);
    if (native.blocker(order) === null) return;
    if (native.restack(order)) {
      const still = native.blocker(order);
      if (still !== null && !order.includes(still)) native.markOutOfReach(still);
      return;
    }
    nativeStackFailed = true;
    console.error('[ScreenDimmer] DeferWindowPos failed, using moveTop() fallback.');
  }
  for (let i = wins.length - 1; i >= 0; i--) wins[i].moveTop();
}

function createControlWindow() {
  const win = new BrowserWindow({
    width: 380,
    height: 650,
    icon: iconPath,
    alwaysOnTop: true,
    frame: false,
    resizable: false,
    transparent: false,
    backgroundColor: '#1c1c1c',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  controlWindow = win;

  // The overlay sits at 'screen-saver' level, so the control window must
  // match it -- at the default 'floating' level it stayed *behind* the dim
  // overlay and looked hidden when restored from the taskbar.
  const bringToFront = () => {
    if (win.isDestroyed()) return;
    win.setAlwaysOnTop(true, 'screen-saver');
    restack();
  };
  bringToFront();
  win.on('show', bringToFront);
  win.on('restore', bringToFront);
  excludeFromCapture(win, 'control window');

  win.setMenu(null);
  blockNavigation(win, INDEX_URL);
  win.loadFile('index.html');

  // Closing the control window must quit the whole app: window-all-closed
  // never fires while the click-through overlays stay open, so a taskbar
  // "Close window" otherwise left the screen dimmed with no UI while the
  // timers went on poking a destroyed window.
  win.on('closed', () => {
    if (controlWindow === win) controlWindow = null;
    app.quit();
  });

  // Shrink-wrap the window to exactly what the UI needs (resizable is off,
  // so a fixed size would either clip content or leave dead space).
  // NB: documentElement.scrollHeight can never be smaller than the viewport,
  // so it always reported the initial 650px -- measure the container instead.
  win.webContents.once('did-finish-load', async () => {
    const h = await win.webContents.executeJavaScript(
      "document.querySelector('.app-container').getBoundingClientRect().height"
    );
    if (h > 0 && !win.isDestroyed()) win.setContentSize(380, Math.ceil(h));
  });

  // Mouse-only control: swallow every keystroke so no key or accelerator
  // (Space, arrows, Ctrl+R, Ctrl+W, F5, devtools, ...) can change the overlay.
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' || input.type === 'keyUp' || input.type === 'char') {
      e.preventDefault();
    }
  });
}

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  Menu.setApplicationMenu(null);
  loadSettings();
  syncOverlays();
  createControlWindow();

  screen.on('display-added', syncOverlays);
  screen.on('display-removed', syncOverlays);
  screen.on('display-metrics-changed', syncOverlays);

  // Re-assert the stack order every second (see restack()).
  setInterval(restack, 1000);
});

// Only the control page renders state; the overlays are painted by main
// (applyOverlayLook) and have no renderer logic at all.
function broadcastState() {
  const snapshot = { opacity: state.opacity, redTint: state.redTint, enabled: state.enabled };
  if (controlWindow && !controlWindow.isDestroyed()) {
    controlWindow.webContents.send('dimmer:state', snapshot);
  }
}

ipcMain.handle('dimmer:get-state', () => ({
  opacity: state.opacity,
  redTint: state.redTint,
  enabled: state.enabled,
}));

// Mutating messages are accepted from the control window only -- the
// overlays are displays for the state, never a source of it.
const fromControl = (event) =>
  !!controlWindow && !controlWindow.isDestroyed() && event.sender === controlWindow.webContents;

ipcMain.on('dimmer:set-state', (event, patch) => {
  if (!fromControl(event) || !patch || typeof patch !== 'object') return;
  let enabledChanged = false;
  if ('opacity' in patch) {
    const v = Number(patch.opacity);
    if (Number.isFinite(v)) state.opacity = clampLevel(v);
  }
  if ('redTint' in patch) {
    const v = Number(patch.redTint);
    if (Number.isFinite(v)) state.redTint = clampLevel(v);
  }
  if ('enabled' in patch) {
    const v = !!patch.enabled;
    if (v !== state.enabled) { state.enabled = v; enabledChanged = true; }
  }
  for (const win of overlays.values()) {
    if (win.isDestroyed()) continue;
    applyOverlayLook(win);
    if (enabledChanged) applyOverlayVisibility(win);
  }
  if (enabledChanged) restack();
  broadcastState();
  scheduleSave();
});

ipcMain.on('dimmer:minimize', (event) => {
  if (fromControl(event)) controlWindow.minimize();
});

ipcMain.on('dimmer:quit', (event) => {
  if (fromControl(event)) app.quit();
});

// Last word on the way out: a debounced save still pending when quit is
// requested is flushed synchronously here.
app.on('before-quit', saveSettings);

app.on('window-all-closed', () => {
  app.quit();
});
