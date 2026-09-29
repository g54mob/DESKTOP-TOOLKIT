const { app, BrowserWindow, ipcMain, screen, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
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
// State -- one source of truth lives here in main. The control window and the
// overlays only render it: they read it at load and stay in step through the
// 'dimmer:state' broadcast. opacity / redTint are clamped to [0, 0.8]; the
// booleans are coerced. opacity, redTint and coverTaskbar persist to
// settings.json in DATA_DIR (writable when packaged -- __dirname inside an
// app.asar is not); `enabled` always starts true and is never saved.
// ---------------------------------------------------------------------------
const DATA_DIR = app.isPackaged ? app.getPath('userData') : __dirname;
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const LEVEL_MAX = 0.8;

const state = { opacity: 0.25, redTint: 0, enabled: true, coverTaskbar: true };

const clampLevel = (v) => Math.min(LEVEL_MAX, Math.max(0, v));

function loadSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      if (Number.isFinite(parsed.opacity)) state.opacity = clampLevel(parsed.opacity);
      if (Number.isFinite(parsed.redTint)) state.redTint = clampLevel(parsed.redTint);
      if ('coverTaskbar' in parsed) state.coverTaskbar = !!parsed.coverTaskbar;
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
      coverTaskbar: state.coverTaskbar,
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

// Native SetWindowPos with SWP_NOREDRAW: re-asserts z-order WITHOUT the
// repaint that Electron's moveTop() triggers (that once-a-second repaint
// was the visible UI flicker). Falls back to moveTop() if koffi can't load
// or a call ever returns false.
//
// getNativeWindowHandle() returns the HWND inside a Buffer, and koffi passes
// a Buffer's DATA ADDRESS to a pointer parameter -- never the handle stored
// in it -- so the HWND parameters are declared intptr_t and handed the
// numeric value (a BigInt on 64-bit Windows).
let nativeRaise = null;
try {
  const koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  const setWindowPos = user32.func('bool __stdcall SetWindowPos(intptr_t hwnd, intptr_t insertAfter, int x, int y, int cx, int cy, uint32 flags)');
  // HWND_TOP(0); SWP_NOSIZE|SWP_NOMOVE|SWP_NOREDRAW|SWP_NOACTIVATE|SWP_NOOWNERZORDER
  const RAISE_FLAGS = 0x0001 | 0x0002 | 0x0008 | 0x0010 | 0x0200;
  nativeRaise = (win) => {
    const buf = win.getNativeWindowHandle();
    const hwnd = buf.length >= 8 ? buf.readBigInt64LE(0) : BigInt(buf.readInt32LE(0));
    return setWindowPos(hwnd, BigInt(0), 0, 0, 0, 0, RAISE_FLAGS);
  };
} catch (err) {
  console.error('[ScreenDimmer] koffi unavailable, using moveTop() fallback:', err.message);
}

let nativeRaiseFailed = false;
const raiseToTop = (win) => {
  if (nativeRaise && !nativeRaiseFailed) {
    if (nativeRaise(win)) return;
    nativeRaiseFailed = true;
    console.error('[ScreenDimmer] SetWindowPos returned false, using moveTop() fallback.');
  }
  win.moveTop();
};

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
// the display set or the cover-taskbar setting changes.
const overlays = new Map(); // display.id -> BrowserWindow
let controlWindow = null;

function overlayBounds(display) {
  return state.coverTaskbar ? display.bounds : display.workArea;
}

function applyOverlayBounds(win, display) {
  const { x, y, width, height } = overlayBounds(display);
  win.setBounds({ x, y, width, height });
  win.setAlwaysOnTop(true, state.coverTaskbar ? 'screen-saver' : 'pop-up-menu');
}

function applyOverlayVisibility(win) {
  if (state.enabled) {
    if (!win.isVisible()) win.show();
  } else if (win.isVisible()) {
    win.hide();
  }
}

function createOverlayWindow(display) {
  const { x, y, width, height } = overlayBounds(display);

  const win = new BrowserWindow({
    x: x,
    y: y,
    width: width,
    height: height,
    icon: iconPath,
    transparent: true,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false,
    hasShadow: false,
    resizable: false,
    movable: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.setIgnoreMouseEvents(true);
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
    win.moveTop();
  };
  bringToFront();
  win.on('show', bringToFront);
  win.on('restore', bringToFront);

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

  // Windows merges ALL top-most windows (across processes) into one band
  // where the most recently clicked window wins -- Electron's level names
  // only order windows within this process. Since the overlays are
  // focusable:false they never get activated, so another app's top-most
  // window (e.g. clear-view) would pop ABOVE the dim layer once clicked.
  // Re-assert the stack order every second: overlays above everything,
  // control panel above the overlays. Uses the native SWP_NOREDRAW raise
  // (see above) so the re-assert causes no repaint, hence no flicker;
  // setAlwaysOnTop()/moveTop() here would flash the UI every second.
  setInterval(() => {
    for (const win of overlays.values()) {
      if (!win.isDestroyed() && win.isVisible()) raiseToTop(win);
    }
    if (controlWindow && !controlWindow.isDestroyed() && controlWindow.isVisible()) {
      raiseToTop(controlWindow);
    }
  }, 1000);
});

function broadcastState() {
  const snapshot = { opacity: state.opacity, redTint: state.redTint, enabled: state.enabled, coverTaskbar: state.coverTaskbar };
  for (const win of overlays.values()) {
    if (!win.isDestroyed()) win.webContents.send('dimmer:state', snapshot);
  }
  if (controlWindow && !controlWindow.isDestroyed()) {
    controlWindow.webContents.send('dimmer:state', snapshot);
  }
}

ipcMain.handle('dimmer:get-state', () => ({
  opacity: state.opacity,
  redTint: state.redTint,
  enabled: state.enabled,
  coverTaskbar: state.coverTaskbar,
}));

// Mutating messages are accepted from the control window only -- the
// overlays are displays for the state, never a source of it.
const fromControl = (event) =>
  !!controlWindow && !controlWindow.isDestroyed() && event.sender === controlWindow.webContents;

ipcMain.on('dimmer:set-state', (event, patch) => {
  if (!fromControl(event) || !patch || typeof patch !== 'object') return;
  let enabledChanged = false;
  let boundsChanged = false;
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
  if ('coverTaskbar' in patch) {
    const v = !!patch.coverTaskbar;
    if (v !== state.coverTaskbar) { state.coverTaskbar = v; boundsChanged = true; }
  }
  if (boundsChanged) {
    syncOverlays();
  } else if (enabledChanged) {
    for (const win of overlays.values()) {
      if (!win.isDestroyed()) applyOverlayVisibility(win);
    }
  }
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
