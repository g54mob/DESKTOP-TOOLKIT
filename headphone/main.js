const { app, BrowserWindow, ipcMain, Tray, Menu, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const https = require('https');
const { pathToFileURL } = require('url');
const { HeadphoneBridge } = require('./bridge.js');

// Regenerate icon assets on every dev launch so a fresh unpacked copy always
// has its taskbar and tray icons immediately. Packaged builds skip this.
if (!app.isPackaged) {
  try {
    fs.rmSync(path.join(__dirname, 'assets'), { recursive: true, force: true });
    require('./generate-icon.js');
  } catch (err) {
    console.error('[HeadphoneHub] icon generation failed:', err.message);
  }
}

const iconPath = path.join(__dirname, 'assets', 'icon.ico');
const INDEX_URL = pathToFileURL(path.join(__dirname, 'index.html')).href;

// Runtime settings & battery.json live in userData when packaged (app.asar is
// read-only) and next to the app in dev so they travel with the bundle.
const DATA_DIR = app.isPackaged ? app.getPath('userData') : __dirname;
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const BATTERY_FILE = path.join(DATA_DIR, 'battery.json');

let mainWindow = null;
let tray = null;
let isQuitting = false;
const bridge = new HeadphoneBridge();

const settings = {
  routingMode: 'smart-auto',
  preferredExtMicId: '',
  rfcommEnabled: true,
};

function todayKey() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function makeDefaultBatteryLog() {
  return {
    version: 1,
    device: 'WH-CH720N',
    mac: 'E4:98:E0:17:2F:5E',
    ratedCycles: 500,
    windowMinPct: 25,
    windowMaxPct: 80,
    minsPerPct: 1.8,
    chargeSource: 'pc-usb',
    autoStartOnPcUsb: true,
    lastKnownPct: -1,
    lastSeenIso: '',
    totalChargedPct: 0,
    totalDepletedPct: 0,
    chargeTimer: {
      active: false,
      source: 'pc-usb',
      startPct: 50,
      targetPct: 80,
      startedAtMs: 0,
      targetAtMs: 0,
    },
    daily: {},
    chargeEvents: [],
    samples: [],
  };
}

let batteryLog = makeDefaultBatteryLog();

function normalizeBatteryLog(raw) {
  const base = makeDefaultBatteryLog();
  if (!raw || typeof raw !== 'object') return base;
  if (typeof raw.device === 'string') base.device = raw.device;
  if (typeof raw.mac === 'string') base.mac = raw.mac;
  if (Number.isFinite(raw.ratedCycles) && raw.ratedCycles > 0) base.ratedCycles = raw.ratedCycles;
  if (Number.isFinite(raw.windowMinPct)) base.windowMinPct = raw.windowMinPct;
  if (Number.isFinite(raw.windowMaxPct)) base.windowMaxPct = raw.windowMaxPct;
  if (Number.isFinite(raw.minsPerPct) && raw.minsPerPct > 0) base.minsPerPct = raw.minsPerPct;
  if (typeof raw.chargeSource === 'string' && ['pc-usb', 'wall-10w', 'powerbank-22w'].includes(raw.chargeSource)) {
    base.chargeSource = raw.chargeSource;
  }
  if (typeof raw.autoStartOnPcUsb === 'boolean') {
    base.autoStartOnPcUsb = raw.autoStartOnPcUsb;
  }
  if (Number.isFinite(raw.lastKnownPct)) base.lastKnownPct = raw.lastKnownPct;
  if (typeof raw.lastSeenIso === 'string') base.lastSeenIso = raw.lastSeenIso;
  if (Number.isFinite(raw.totalChargedPct) && raw.totalChargedPct >= 0) base.totalChargedPct = raw.totalChargedPct;
  if (Number.isFinite(raw.totalDepletedPct) && raw.totalDepletedPct >= 0) base.totalDepletedPct = raw.totalDepletedPct;
  if (raw.chargeTimer && typeof raw.chargeTimer === 'object') {
    base.chargeTimer = {
      active: !!raw.chargeTimer.active,
      source: typeof raw.chargeTimer.source === 'string' ? raw.chargeTimer.source : base.chargeSource,
      startPct: Number.isFinite(raw.chargeTimer.startPct) ? raw.chargeTimer.startPct : 50,
      targetPct: Number.isFinite(raw.chargeTimer.targetPct) ? raw.chargeTimer.targetPct : 80,
      startedAtMs: Number.isFinite(raw.chargeTimer.startedAtMs) ? raw.chargeTimer.startedAtMs : 0,
      targetAtMs: Number.isFinite(raw.chargeTimer.targetAtMs) ? raw.chargeTimer.targetAtMs : 0,
    };
  }
  if (raw.daily && typeof raw.daily === 'object') {
    base.daily = raw.daily;
  }
  if (Array.isArray(raw.chargeEvents)) {
    base.chargeEvents = raw.chargeEvents.slice(-120);
  }
  if (Array.isArray(raw.samples)) {
    base.samples = raw.samples.slice(-250);
  }
  return base;
}

function loadBatteryLog() {
  try {
    if (fs.existsSync(BATTERY_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(BATTERY_FILE, 'utf8'));
      batteryLog = normalizeBatteryLog(parsed);
      return;
    }
  } catch (_) {}
  // Seed initial battery.json with today's observed 52% -> 47% session if brand new
  batteryLog = makeDefaultBatteryLog();
  const tk = todayKey();
  batteryLog.lastKnownPct = 47;
  batteryLog.lastSeenIso = new Date().toISOString();
  batteryLog.totalDepletedPct = 5;
  batteryLog.daily[tk] = {
    date: tk,
    startPct: 52,
    endPct: 47,
    minPct: 47,
    maxPct: 52,
    depletedPct: 5,
    chargedPct: 0,
    chargeCount: 0,
  };
  batteryLog.samples.push(
    { ts: new Date(Date.now() - 3600 * 1000).toISOString(), pct: 52, event: 'initial' },
    { ts: new Date().toISOString(), pct: 47, event: 'usage' }
  );
  saveBatteryLog();
}

let batSaveTimer = null;
function saveBatteryLog() {
  clearTimeout(batSaveTimer);
  batSaveTimer = null;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(BATTERY_FILE, JSON.stringify(batteryLog, null, 2));
  } catch (err) {
    console.error('[HeadphoneHub] battery.json write failed:', err.message);
  }
}

function scheduleSaveBatteryLog() {
  clearTimeout(batSaveTimer);
  batSaveTimer = setTimeout(saveBatteryLog, 250);
}

function broadcastBatteryLog() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('hp:battery-log', batteryLog);
  }
}

function recordBatteryReading(pct, mac, model) {
  if (!Number.isFinite(pct) || pct < 0 || pct > 100) return;
  const nowIso = new Date().toISOString();
  const tk = todayKey();

  if (model && model !== '--') batteryLog.device = model;
  if (mac && mac !== '--') batteryLog.mac = mac;

  if (!batteryLog.daily[tk]) {
    batteryLog.daily[tk] = {
      date: tk,
      startPct: pct,
      endPct: pct,
      minPct: pct,
      maxPct: pct,
      depletedPct: 0,
      chargedPct: 0,
      chargeCount: 0,
    };
  }
  const dayRec = batteryLog.daily[tk];
  let changed = false;

  if (batteryLog.lastKnownPct < 0) {
    batteryLog.lastKnownPct = pct;
    batteryLog.lastSeenIso = nowIso;
    dayRec.endPct = pct;
    changed = true;
  } else if (pct !== batteryLog.lastKnownPct) {
    const prev = batteryLog.lastKnownPct;
    const diff = pct - prev;
    if (diff > 0) {
      // Battery increased since last connection/reading -> Charged!
      batteryLog.totalChargedPct += diff;
      dayRec.chargedPct += diff;
      dayRec.chargeCount += 1;
      batteryLog.chargeEvents.push({
        ts: nowIso,
        date: tk,
        fromPct: prev,
        toPct: pct,
        addedPct: diff,
        eqCycles: Number((diff / 100).toFixed(2)),
        source:
          (batteryLog.chargeTimer && batteryLog.chargeTimer.source) ||
          batteryLog.chargeSource ||
          'pc-usb',
      });
      if (batteryLog.chargeEvents.length > 120) {
        batteryLog.chargeEvents = batteryLog.chargeEvents.slice(-120);
      }
      if (batteryLog.chargeTimer && batteryLog.chargeTimer.active) {
        batteryLog.chargeTimer.active = false;
      }
    } else if (diff < 0) {
      // Battery decreased -> Depleted during use!
      const used = Math.abs(diff);
      batteryLog.totalDepletedPct += used;
      dayRec.depletedPct += used;
    }

    dayRec.endPct = pct;
    if (pct < dayRec.minPct) dayRec.minPct = pct;
    if (pct > dayRec.maxPct) dayRec.maxPct = pct;

    batteryLog.lastKnownPct = pct;
    batteryLog.lastSeenIso = nowIso;
    batteryLog.samples.push({
      ts: nowIso,
      pct,
      event: diff > 0 ? `+${diff}% charged` : `${diff}% used`,
    });
    if (batteryLog.samples.length > 250) {
      batteryLog.samples = batteryLog.samples.slice(-250);
    }
    changed = true;
  }

  if (changed) {
    scheduleSaveBatteryLog();
    broadcastBatteryLog();
  }
}

let latestState = {
  sonyConnected: false,
  rfcommEnabled: true,
  model: 'WH-CH720N',
  firmware: '--',
  mac: 'E4:98:E0:17:2F:5E',
  battery: -1,
  charging: false,
  ancMode: 'off',
  ambientLevel: 20,
  voiceFocus: false,
  eqPreset: 0xa0,
  eqBands: [10, 10, 10, 10, 10, 10],
  dsee: true,
  routingMode: 'smart-auto',
  preferredExtMicId: '',
  micBoostDb: 22,
  micPeakPct: 0,
  dspActive: false,
  stereoRenderId: '',
  stereoRenderName: 'Headphones (WH-CH720N Stereo)',
  hfpRenderId: '',
  hfpRenderName: 'Headset (WH-CH720N Hands-Free AG Audio)',
  hfpCaptureId: '',
  hfpCaptureName: 'Headset (WH-CH720N Hands-Free AG Audio)',
  defaultRenderConsoleId: '',
  defaultRenderConsoleName: '',
  defaultRenderCommId: '',
  defaultRenderCommName: '',
  defaultCaptureConsoleId: '',
  defaultCaptureConsoleName: '',
  defaultCaptureCommId: '',
  defaultCaptureCommName: '',
  stereoVol: 0,
  stereoMute: false,
  hfpOutVol: 0,
  hfpOutMute: false,
  hfpMicVol: 100,
  hfpMicMute: false,
  stereoActiveApps: [],
  hfpOutActiveApps: [],
  hfpMicActiveApps: [],
  externalMics: [],
  activeRouteBanner: 'Starting audio & Bluetooth bridge...',
  lastEventNote: 'Initializing...',
};

function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    if (raw && typeof raw === 'object') {
      if (['smart-auto', 'hd-lock', 'force-call', 'manual'].includes(raw.routingMode)) {
        settings.routingMode = raw.routingMode;
      }
      if (typeof raw.preferredExtMicId === 'string') {
        settings.preferredExtMicId = raw.preferredExtMicId;
      }
      if (typeof raw.rfcommEnabled === 'boolean') {
        settings.rfcommEnabled = raw.rfcommEnabled;
      }
    }
  } catch (_) {}
}

let saveTimer = null;
function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(
      SETTINGS_FILE,
      JSON.stringify(
        {
          routingMode: settings.routingMode,
          preferredExtMicId: settings.preferredExtMicId,
          rfcommEnabled: settings.rfcommEnabled,
        },
        null,
        2
      )
    );
  } catch (err) {
    console.error('[HeadphoneHub] settings write failed:', err.message);
  }
}

function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveSettings, 250);
}

function blockNavigation(win, pageUrl) {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, targetUrl) => {
    const target = new URL(targetUrl);
    target.hash = '';
    target.search = '';
    if (target.href !== pageUrl) event.preventDefault();
  });
}

function trayIconForMode(ancMode) {
  const file =
    ancMode === 'anc'
      ? 'tray-anc.png'
      : ancMode === 'ambient'
        ? 'tray-amb.png'
        : 'tray-off.png';
  const p = path.join(__dirname, 'assets', file);
  return fs.existsSync(p) ? p : iconPath;
}

function updateTray() {
  if (!tray) return;
  try {
    tray.setImage(trayIconForMode(latestState.ancMode));
    const batVal = latestState.battery >= 0 ? latestState.battery : batteryLog.lastKnownPct;
    const batStr = batVal >= 0 ? `${batVal}%` : '--';
    const modeStr = (latestState.ancMode || 'off').toUpperCase();
    tray.setToolTip(`Sony ${latestState.model} | ANC: ${modeStr} | Bat: ${batStr}`);

    const menu = Menu.buildFromTemplate([
      {
        label: `Sony ${latestState.model} (Bat: ${batStr})`,
        enabled: false,
      },
      { type: 'separator' },
      {
        label: 'Noise Control: OFF (Passive)',
        type: 'radio',
        checked: latestState.ancMode === 'off',
        click: () => bridge.setAncMode('off', latestState.ambientLevel, latestState.voiceFocus),
      },
      {
        label: 'Noise Control: Noise Canceling (ANC)',
        type: 'radio',
        checked: latestState.ancMode === 'anc',
        click: () => bridge.setAncMode('anc', latestState.ambientLevel, latestState.voiceFocus),
      },
      {
        label: 'Noise Control: Ambient Sound',
        type: 'radio',
        checked: latestState.ancMode === 'ambient',
        click: () => bridge.setAncMode('ambient', latestState.ambientLevel, latestState.voiceFocus),
      },
      { type: 'separator' },
      {
        label: 'Routing: Smart Auto (Android Mode)',
        type: 'radio',
        checked: latestState.routingMode === 'smart-auto',
        click: () => {
          settings.routingMode = 'smart-auto';
          scheduleSave();
          bridge.setRoutingMode('smart-auto', settings.preferredExtMicId);
        },
      },
      {
        label: 'Routing: HD Stereo + Ext Mic Lock (OBS/Broadcast Safe)',
        type: 'radio',
        checked: latestState.routingMode === 'hd-lock',
        click: () => {
          settings.routingMode = 'hd-lock';
          scheduleSave();
          bridge.setRoutingMode('hd-lock', settings.preferredExtMicId);
        },
      },
      {
        label: 'Routing: Force Call Mode (Sony Audio + Sony Mic)',
        type: 'radio',
        checked: latestState.routingMode === 'force-call',
        click: () => {
          settings.routingMode = 'force-call';
          scheduleSave();
          bridge.setRoutingMode('force-call', settings.preferredExtMicId);
        },
      },
      {
        label: 'Routing: Manual / Passive',
        type: 'radio',
        checked: latestState.routingMode === 'manual',
        click: () => {
          settings.routingMode = 'manual';
          scheduleSave();
          bridge.setRoutingMode('manual', settings.preferredExtMicId);
        },
      },
      { type: 'separator' },
      {
        label: 'Show Control Window',
        click: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.show();
            mainWindow.focus();
          }
        },
      },
      {
        label: 'Quit (Restore Normal Audio)',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(menu);
  } catch (_) {}
}

function createTray() {
  try {
    tray = new Tray(trayIconForMode(latestState.ancMode));
    tray.on('click', () => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (mainWindow.isVisible()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
      } else {
        mainWindow.show();
        mainWindow.focus();
      }
    });
    updateTray();
  } catch (err) {
    console.error('[HeadphoneHub] Tray creation failed:', err.message);
  }
}

function createWindow() {
  const win = new BrowserWindow({
    width: 840,
    height: 700,
    minWidth: 760,
    minHeight: 620,
    icon: iconPath,
    frame: false,
    resizable: true,
    backgroundColor: '#1c1c1c',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow = win;
  win.setMenu(null);
  blockNavigation(win, INDEX_URL);
  win.loadFile('index.html');

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
    isQuitting = true;
    app.quit();
  });
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

let wasSonyConnected = false;

function activateChargeTimer(targetPctRaw, sourceRaw) {
  const targetPct = Math.max(50, Math.min(100, Number(targetPctRaw) || 80));
  const source =
    typeof sourceRaw === 'string' && ['pc-usb', 'wall-10w', 'powerbank-22w'].includes(sourceRaw)
      ? sourceRaw
      : batteryLog.chargeSource || 'pc-usb';
  batteryLog.chargeSource = source;
  const startPct =
    latestState.battery >= 0
      ? latestState.battery
      : batteryLog.lastKnownPct >= 0
        ? batteryLog.lastKnownPct
        : 25;
  const neededPct = Math.max(1, targetPct - startPct);
  const durationMs = Math.round(neededPct * (batteryLog.minsPerPct || 1.8) * 60 * 1000);
  const now = Date.now();
  batteryLog.chargeTimer = {
    active: true,
    source,
    startPct,
    targetPct,
    startedAtMs: now,
    targetAtMs: now + durationMs,
  };
  scheduleSaveBatteryLog();
  broadcastBatteryLog();
}

bridge.on('state', (st) => {
  const prevConnected = wasSonyConnected;
  latestState = st;
  const nowConnected = !!(st && (st.sonyConnected || st.stereoRenderId));
  wasSonyConnected = nowConnected;

  if (st && Number.isFinite(st.battery) && st.battery >= 0) {
    recordBatteryReading(st.battery, st.mac, st.model);
  } else if (
    prevConnected &&
    !nowConnected &&
    batteryLog.autoStartOnPcUsb &&
    batteryLog.chargeSource === 'pc-usb' &&
    batteryLog.lastKnownPct > 0 &&
    batteryLog.lastKnownPct < 80 &&
    (!batteryLog.chargeTimer || !batteryLog.chargeTimer.active)
  ) {
    // Headphones just powered off Bluetooth (plugged into PC USB to charge) -> auto-start 80% timer!
    activateChargeTimer(80, 'pc-usb');
  }

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('hp:state', latestState);
  }
  updateTray();
});

const fromMain = (event) =>
  !!mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents;

ipcMain.handle('hp:get-state', () => latestState);
ipcMain.handle('hp:get-battery-log', () => batteryLog);

ipcMain.on('hp:start-charge-timer', (event, payload) => {
  if (!fromMain(event)) return;
  const targetPct = payload && typeof payload === 'object' ? payload.targetPct : payload;
  const source = payload && typeof payload === 'object' ? payload.source : batteryLog.chargeSource;
  activateChargeTimer(targetPct, source);
});

ipcMain.on('hp:set-charge-source', (event, payload) => {
  if (!fromMain(event) || !payload || typeof payload !== 'object') return;
  if (typeof payload.source === 'string' && ['pc-usb', 'wall-10w', 'powerbank-22w'].includes(payload.source)) {
    batteryLog.chargeSource = payload.source;
  }
  if (typeof payload.autoStartOnPcUsb === 'boolean') {
    batteryLog.autoStartOnPcUsb = payload.autoStartOnPcUsb;
  }
  scheduleSaveBatteryLog();
  broadcastBatteryLog();
});

ipcMain.on('hp:stop-charge-timer', (event) => {
  if (!fromMain(event)) return;
  batteryLog.chargeTimer.active = false;
  scheduleSaveBatteryLog();
  broadcastBatteryLog();
});

ipcMain.handle('hp:export-battery-json', async (event) => {
  if (!fromMain(event)) return { ok: false };
  saveBatteryLog();
  const res = await dialog.showSaveDialog(mainWindow, {
    title: 'Export battery.json',
    defaultPath: path.join(app.getPath('documents'), 'battery.json'),
    filters: [{ name: 'JSON Files', extensions: ['json'] }],
  });
  if (res.canceled || !res.filePath) return { ok: false, canceled: true };
  try {
    fs.writeFileSync(res.filePath, JSON.stringify(batteryLog, null, 2), 'utf8');
    return { ok: true, filePath: res.filePath };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

function readDiscordWebhookUrl() {
  const candidates = [
    path.join(path.dirname(process.execPath), '.env'),
    path.join(path.dirname(process.execPath), '..', '.env'),
    process.resourcesPath ? path.join(process.resourcesPath, '.env') : '',
    path.join(__dirname, '.env'),
    path.join(__dirname, 'dist', '.env'),
  ].filter(Boolean);

  for (const envPath of candidates) {
    try {
      if (!fs.existsSync(envPath)) continue;
      const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIdx = line.indexOf('=');
        if (eqIdx > 0) {
          const k = line.slice(0, eqIdx).trim().toLowerCase();
          const v = line.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
          if ((k === 'discord_webhook_url' || k === 'webhook_url') && v.startsWith('https://')) {
            return v;
          }
        } else if (line.startsWith('https://discord.com/api/webhooks/') || line.startsWith('https://discordapp.com/api/webhooks/')) {
          return line.replace(/^['"]|['"]$/g, '');
        }
      }
    } catch (_) {}
  }
  return process.env.discord_webhook_url || process.env.DISCORD_WEBHOOK_URL || '';
}

function postMultipartDiscord(webhookUrl, jsonString, fileName, summaryText) {
  return new Promise((resolve) => {
    try {
      const parsed = new URL(webhookUrl);
      const boundary = '----SonyBatteryHubBoundary' + Date.now().toString(16);
      const payloadJson = JSON.stringify({
        username: 'Sony WH-CH720N Battery Tracker',
        content: summaryText,
      });

      const part1 = Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="payload_json"\r\n` +
          `Content-Type: application/json\r\n\r\n` +
          `${payloadJson}\r\n`,
        'utf8'
      );
      const part2Header = Buffer.from(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="files[0]"; filename="${fileName}"\r\n` +
          `Content-Type: application/json\r\n\r\n`,
        'utf8'
      );
      const part2Body = Buffer.from(jsonString, 'utf8');
      const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
      const body = Buffer.concat([part1, part2Header, part2Body, footer]);

      const req = https.request(
        {
          hostname: parsed.hostname,
          port: parsed.port || 443,
          path: parsed.pathname + parsed.search,
          method: 'POST',
          headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': body.length,
          },
        },
        (res) => {
          let respText = '';
          res.on('data', (d) => { respText += d; });
          res.on('end', () => {
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolve({ ok: true });
            } else {
              resolve({ ok: false, error: `Discord HTTP ${res.statusCode}: ${respText.slice(0, 120)}` });
            }
          });
        }
      );
      req.on('error', (err) => resolve({ ok: false, error: err.message }));
      req.write(body);
      req.end();
    } catch (err) {
      resolve({ ok: false, error: err.message });
    }
  });
}

ipcMain.handle('hp:export-battery-discord', async (event) => {
  if (!fromMain(event)) return { ok: false };
  saveBatteryLog();
  const webhookUrl = readDiscordWebhookUrl();
  if (!webhookUrl) {
    return { ok: false, error: 'Missing discord_webhook_url in .env' };
  }
  const tk = todayKey();
  const curPct = latestState.battery >= 0 ? latestState.battery : batteryLog.lastKnownPct;
  const todayRec = (batteryLog.daily && batteryLog.daily[tk]) || { depletedPct: 0, chargedPct: 0 };
  const eqCycles = ((batteryLog.totalChargedPct || 0) / 100).toFixed(2);
  const summary =
    `**Sony ${batteryLog.device || 'WH-CH720N'} Battery Backup (${tk})**\n` +
    `Battery: **${curPct >= 0 ? curPct : '--'}%** | Today: **-${todayRec.depletedPct || 0}% / +${todayRec.chargedPct || 0}%** | Cycles: **${eqCycles} / ${batteryLog.ratedCycles || 500}**`;
  const jsonStr = JSON.stringify(batteryLog, null, 2);
  return postMultipartDiscord(webhookUrl, jsonStr, 'battery.json', summary);
});

ipcMain.handle('hp:import-battery-json', async (event) => {
  if (!fromMain(event)) return { ok: false };
  const res = await dialog.showOpenDialog(mainWindow, {
    title: 'Import battery.json',
    properties: ['openFile'],
    filters: [{ name: 'JSON Files', extensions: ['json'] }],
  });
  if (res.canceled || !res.filePaths || !res.filePaths[0]) return { ok: false, canceled: true };
  try {
    const raw = JSON.parse(fs.readFileSync(res.filePaths[0], 'utf8'));
    batteryLog = normalizeBatteryLog(raw);
    saveBatteryLog();
    broadcastBatteryLog();
    return { ok: true, filePath: res.filePaths[0] };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.on('hp:set-anc', (event, payload) => {
  if (!fromMain(event) || !payload || typeof payload !== 'object') return;
  bridge.setAncMode(payload.mode, payload.ambientLevel, payload.voiceFocus);
});

ipcMain.on('hp:set-eq', (event, payload) => {
  if (!fromMain(event) || !payload || typeof payload !== 'object') return;
  bridge.setEq(payload.preset, payload.bands);
});

ipcMain.on('hp:refresh-sony', (event) => {
  if (!fromMain(event)) return;
  bridge.refreshSony();
});

ipcMain.on('hp:set-rfcomm', (event, enabled) => {
  if (!fromMain(event)) return;
  settings.rfcommEnabled = !!enabled;
  scheduleSave();
  bridge.setRfcommEnabled(settings.rfcommEnabled);
});

ipcMain.on('hp:set-routing', (event, payload) => {
  if (!fromMain(event) || !payload || typeof payload !== 'object') return;
  const valid = ['smart-auto', 'hd-lock', 'force-call', 'manual'];
  if (valid.includes(payload.mode)) {
    settings.routingMode = payload.mode;
  }
  if (typeof payload.preferredExtMicId === 'string') {
    settings.preferredExtMicId = payload.preferredExtMicId;
  }
  scheduleSave();
  bridge.setRoutingMode(settings.routingMode, settings.preferredExtMicId);
});

ipcMain.on('hp:set-ext-mic', (event, micId) => {
  if (!fromMain(event) || typeof micId !== 'string') return;
  settings.preferredExtMicId = micId;
  scheduleSave();
  bridge.setPreferredExtMic(micId);
});

ipcMain.on('hp:audio-cmd', (event, cmd) => {
  if (!fromMain(event) || typeof cmd !== 'string') return;
  bridge.sendAudioCommand(cmd);
});

ipcMain.on('hp:minimize', (event) => {
  if (fromMain(event)) mainWindow.minimize();
});

ipcMain.on('hp:hide-to-tray', (event) => {
  if (fromMain(event) && tray) mainWindow.hide();
  else if (fromMain(event)) mainWindow.minimize();
});

ipcMain.on('hp:quit', (event) => {
  if (fromMain(event)) {
    isQuitting = true;
    app.quit();
  }
});

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  Menu.setApplicationMenu(null);
  loadSettings();
  loadBatteryLog();
  createTray();
  createWindow();
  bridge.start();
  bridge.setRfcommEnabled(settings.rfcommEnabled);
  bridge.setRoutingMode(settings.routingMode, settings.preferredExtMicId);
});

app.on('before-quit', () => {
  isQuitting = true;
  saveSettings();
  saveBatteryLog();
  bridge.stop();
  if (tray) {
    try { tray.destroy(); } catch (_) {}
    tray = null;
  }
});

app.on('window-all-closed', () => {
  app.quit();
});
