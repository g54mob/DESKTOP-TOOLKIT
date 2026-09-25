const { app, BrowserWindow, ipcMain, screen, Menu } = require('electron');
const path = require('path');
const fs = require('fs');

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

// Native SetWindowPos with SWP_NOREDRAW: re-asserts z-order WITHOUT the
// repaint that Electron's moveTop() triggers (that once-a-second repaint
// was the visible UI flicker). Falls back to moveTop() if koffi can't load.
let nativeRaise = null;
try {
  const koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  const setWindowPos = user32.func('bool SetWindowPos(void* hwnd, void* insertAfter, int x, int y, int cx, int cy, uint32 flags)');
  // HWND_TOP(0); SWP_NOSIZE|SWP_NOMOVE|SWP_NOREDRAW|SWP_NOACTIVATE|SWP_NOOWNERZORDER
  const RAISE_FLAGS = 0x0001 | 0x0002 | 0x0008 | 0x0010 | 0x0200;
  nativeRaise = (win) => setWindowPos(win.getNativeWindowHandle(), 0, 0, 0, 0, 0, RAISE_FLAGS);
} catch (err) {
  console.error('[ScreenDimmer] koffi unavailable, using moveTop() fallback:', err.message);
}

const raiseToTop = (win) => (nativeRaise ? nativeRaise(win) : win.moveTop());

// One instance only: a second launch would share the userData profile (the
// locked GPUCache / "Unable to move the cache" errors) and stack a second
// invisible overlay with its own re-assert loop.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (controlWindow) {
      if (!controlWindow.isVisible()) controlWindow.show();
      controlWindow.focus();
    }
  });
}

let overlayWindow = null;
let controlWindow = null;
let coverTaskbar = true;

function applyOverlayBounds() {
  if (!overlayWindow) return;
  const display = screen.getPrimaryDisplay();
  const { x, y, width, height } = coverTaskbar ? display.bounds : display.workArea;
  overlayWindow.setBounds({ x, y, width, height });
  overlayWindow.setAlwaysOnTop(true, coverTaskbar ? 'screen-saver' : 'pop-up-menu');
}
function createOverlayWindow() {
  const { x, y, width, height } = screen.getPrimaryDisplay().bounds;

  overlayWindow = new BrowserWindow({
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
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
  });

  overlayWindow.setIgnoreMouseEvents(true);
  overlayWindow.loadFile('overlay.html');
  overlayWindow.webContents.once('did-finish-load', applyOverlayBounds);
}
function createControlWindow() {
  controlWindow = new BrowserWindow({
    width: 380,
    height: 650,
    icon: iconPath,
    alwaysOnTop: true,
    frame: false,
    resizable: false,
    transparent: false,
    backgroundColor: '#1c1c1c',
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
    },
  });

  // The overlay sits at 'screen-saver' level, so the control window must
  // match it -- at the default 'floating' level it stayed *behind* the dim
  // overlay and looked hidden when restored from the taskbar.
  const bringToFront = () => {
    controlWindow.setAlwaysOnTop(true, 'screen-saver');
    controlWindow.moveTop();
  };
  bringToFront();
  controlWindow.on('show', bringToFront);
  controlWindow.on('restore', bringToFront);

  controlWindow.setMenu(null);
  controlWindow.loadFile('index.html');

  // Shrink-wrap the window to exactly what the UI needs (resizable is off,
  // so a fixed size would either clip content or leave dead space).
  // NB: documentElement.scrollHeight can never be smaller than the viewport,
  // so it always reported the initial 650px -- measure the container instead.
  controlWindow.webContents.once('did-finish-load', async () => {
    const h = await controlWindow.webContents.executeJavaScript(
      "document.querySelector('.app-container').getBoundingClientRect().height"
    );
    if (h > 0) controlWindow.setContentSize(380, Math.ceil(h));
  });

  // Mouse-only control: swallow every keystroke so no key or accelerator
  // (Space, arrows, Ctrl+R, Ctrl+W, F5, devtools, ...) can change the overlay.
  controlWindow.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' || input.type === 'keyUp' || input.type === 'char') {
      e.preventDefault();
    }
  });
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  createOverlayWindow();
  createControlWindow();

  screen.on('display-metrics-changed', applyOverlayBounds);
  screen.on('display-added', applyOverlayBounds);
  screen.on('display-removed', applyOverlayBounds);

  // Windows merges ALL top-most windows (across processes) into one band
  // where the most recently clicked window wins -- Electron's level names
  // only order windows within this process. Since the overlay is
  // focusable:false it never gets activated, so another app's top-most
  // window (e.g. clear-view) would pop ABOVE the dim layer once clicked.
  // Re-assert the stack order every second: overlay above everything,
  // control panel above the overlay. Uses the native SWP_NOREDRAW raise
  // (see above) so the re-assert causes no repaint, hence no flicker;
  // setAlwaysOnTop()/moveTop() here would flash the UI every second.
  setInterval(() => {
    if (!overlayWindow) return;
    raiseToTop(overlayWindow);
    if (controlWindow && controlWindow.isVisible()) raiseToTop(controlWindow);
  }, 1000);
});

ipcMain.on('set-opacity', (event, opacity) => {
  if (overlayWindow) {
    overlayWindow.webContents.send('update-opacity', opacity);
  }
});

ipcMain.on('set-red-tint', (event, tint) => {
  if (overlayWindow) {
    overlayWindow.webContents.send('update-red-tint', tint);
  }
});

ipcMain.on('toggle-overlay', (event, enabled) => {
  if (overlayWindow) {
    if (enabled) {
      overlayWindow.show();
    } else {
      overlayWindow.hide();
    }
  }
});

ipcMain.on('toggle-taskbar-coverage', (event, enabled) => {
  coverTaskbar = enabled;
  applyOverlayBounds();
});

ipcMain.on('minimize-app', () => {
  if (controlWindow) {
    controlWindow.minimize();
  }
});

ipcMain.on('quit-app', () => {
  app.quit();
});

app.on('window-all-closed', () => {
  app.quit();
});
