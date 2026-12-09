// main.js -- Unity3DCustomConsole main process. Owns the TCP server Unity
// connects to (lib/server.js), batches validated messages to the renderer,
// validates every request the renderer wants to send (lib/protocol.js), and
// does all file I/O (settings, saved sessions) under the data directory:
// userData when packaged, next to the app in dev.

"use strict";

const { app, BrowserWindow, ipcMain, clipboard, Menu } = require("electron");
const fs = require("fs");
const path = require("path");
const { CconServer } = require("./lib/server.js");
const { validateOutbound } = require("./lib/protocol.js");

const DEFAULT_PORT = 47321;
const FLUSH_MS = 16;
const MAX_QUEUE = 500000;
const SESSION_NAME = /^session-[0-9]{8}-[0-9]{6}(-[0-9]+)?\.json$/;
const MAX_SESSION_BYTES = 512 * 1024 * 1024;

// -- Command line (harness / shoot use these; never persisted) -----------------
function argValue(name) {
  const hit = process.argv.find((a) => a.startsWith("--" + name + "="));
  return hit ? hit.slice(name.length + 3) : null;
}
const argPort = parseInt(argValue("ccon-port") || "", 10);
const argData = argValue("ccon-data");
const isHeadless = process.argv.includes("--headless");
const argSize = /^(\d{3,4})x(\d{3,4})$/.exec(argValue("ccon-size") || "");

const dataDir = argData ? path.resolve(argData) : app.isPackaged ? app.getPath("userData") : __dirname;
const settingsFile = path.join(dataDir, "settings.json");
const sessionsDir = path.join(dataDir, "sessions");

if (!app.isPackaged) {
  try {
    fs.rmSync(path.join(__dirname, "assets"), { recursive: true, force: true });
    require("./generate-icon.js");
  } catch (err) {
    console.error("[ccon] icon generation failed:", err.message);
  }
}

// -- Settings ------------------------------------------------------------------
function readSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    return {};
  }
}

function writeSettings(patch) {
  const next = Object.assign(readSettings(), patch);
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify(next, null, 2));
  } catch (err) {
    console.error("[ccon] settings write failed:", err.message);
  }
}

function isValidPort(p) {
  return Number.isInteger(p) && p >= 1024 && p <= 65535;
}

function configuredPort() {
  if (isValidPort(argPort)) return argPort;
  const p = readSettings().port;
  return isValidPort(p) ? p : DEFAULT_PORT;
}

// -- Server -> renderer batching ------------------------------------------------
const server = new CconServer();
const helloByConn = new Map();
let win = null;
let rendererReady = false;
let queue = [];
let flushTimer = null;
let invalidLogged = 0;

function push(ev) {
  if (isHeadless) return;
  if (queue.length >= MAX_QUEUE) queue.shift();
  queue.push(ev);
  if (!flushTimer && rendererReady) flushTimer = setTimeout(flush, FLUSH_MS);
}

function flush() {
  flushTimer = null;
  if (!win || win.isDestroyed() || !rendererReady || queue.length === 0) return;
  const batch = queue;
  queue = [];
  win.webContents.send("ccon:batch", batch);
}

server.on("connect", ({ connId, remote }) => push({ t: "connect", connId, remote }));
server.on("close", ({ connId }) => {
  helloByConn.delete(connId);
  push({ t: "close", connId });
});
server.on("message", ({ connId, msg }) => {
  if (msg.op === "hello") helloByConn.set(connId, msg);
  push({ t: "msg", connId, msg });
});
server.on("invalid", ({ connId, reason }) => {
  if (invalidLogged++ < 50) console.warn("[ccon] ignored line from connection " + connId + ": " + reason);
  push({ t: "invalid", connId, reason });
});

async function startServer(port) {
  const status = await server.start(port);
  push({ t: "server", status });
  return status;
}

// -- Window ----------------------------------------------------------------------
function readTheme() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "theme.json"), "utf8")).dark || {};
  } catch (err) {
    console.error("[ccon] theme.json unreadable:", err.message);
    return {};
  }
}

function createWindow() {
  const settings = readSettings();
  const bounds = settings.bounds && typeof settings.bounds === "object" ? settings.bounds : {};
  const theme = readTheme();
  const useSaved = !argSize && !argData;
  win = new BrowserWindow({
    width: argSize ? parseInt(argSize[1], 10) : useSaved && Number.isInteger(bounds.width) ? bounds.width : 1180,
    height: argSize ? parseInt(argSize[2], 10) : useSaved && Number.isInteger(bounds.height) ? bounds.height : 760,
    x: useSaved && Number.isInteger(bounds.x) ? bounds.x : undefined,
    y: useSaved && Number.isInteger(bounds.y) ? bounds.y : undefined,
    useContentSize: !!argSize,
    minWidth: 640,
    minHeight: 360,
    backgroundColor: theme["--bg"] || "#1b1c1f",
    title: "Unity3D Custom Console",
    icon: path.join(__dirname, "assets", "icon.ico"),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  Menu.setApplicationMenu(null);
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("did-start-loading", () => {
    rendererReady = false;
  });
  win.on("close", () => {
    if (!argData) writeSettings({ bounds: win.getBounds() });
  });
  win.on("closed", () => {
    win = null;
  });
  win.loadFile(path.join(__dirname, "index.html"));
}

// -- IPC -------------------------------------------------------------------------
ipcMain.on("get-theme", (e) => {
  e.returnValue = readTheme();
});

ipcMain.on("ccon:ready", () => {
  rendererReady = true;
  // -> a reloaded renderer must learn about connections that are already open
  const snapshot = [{ t: "server", status: server.status }];
  for (const [connId, hello] of helloByConn) snapshot.push({ t: "msg", connId, msg: hello });
  queue = snapshot.concat(queue.filter((ev) => ev.t !== "server"));
  flush();
});

ipcMain.handle("ccon:send", (e, connId, msg) => {
  if (!Number.isInteger(connId)) return { ok: false, error: "bad connection id" };
  const result = validateOutbound(msg);
  if (!result.ok) return { ok: false, error: result.error };
  return { ok: server.send(connId, result.value) };
});

ipcMain.handle("ccon:get-status", () => Object.assign({}, server.status, { dataDir: app.isPackaged ? "userData" : "app folder" }));

ipcMain.handle("ccon:set-port", async (e, port) => {
  if (!isValidPort(port)) return Object.assign({}, server.status, { error: "port must be 1024-65535" });
  const status = await startServer(port);
  if (status.listening && !isValidPort(argPort)) writeSettings({ port });
  return status;
});

ipcMain.handle("ccon:copy-text", (e, text) => {
  // -> full-depth copies are capped at 32M characters in Unity (plus a short note)
  if (typeof text !== "string" || text.length > 33 * 1024 * 1024) return false;
  clipboard.writeText(text);
  return true;
});

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return "" + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

ipcMain.handle("ccon:session-save", (e, payload) => {
  if (!payload || typeof payload !== "object" || payload.format !== "ccon-session" || !Array.isArray(payload.entries)) return { ok: false, error: "not a session" };
  const text = JSON.stringify(payload);
  if (text.length > MAX_SESSION_BYTES) return { ok: false, error: "session too large" };
  fs.mkdirSync(sessionsDir, { recursive: true });
  // -> main names the file; the renderer never supplies a path
  let name = "session-" + stamp() + ".json";
  for (let i = 1; fs.existsSync(path.join(sessionsDir, name)); i++) name = "session-" + stamp() + "-" + i + ".json";
  fs.writeFileSync(path.join(sessionsDir, name), text);
  return { ok: true, name, bytes: text.length };
});

// The renderer writes savedAt, tab and count before entries, so the first few KB of a
// session file are enough to describe it without parsing a 100k-entry body.
function sessionHead(file) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const text = buf.toString("utf8", 0, n);
    const cut = text.indexOf(',"entries":');
    if (cut < 0) return {};
    const head = JSON.parse(text.slice(0, cut) + "}");
    const tab = head.tab && typeof head.tab === "object" ? head.tab : {};
    return {
      title: typeof tab.title === "string" ? tab.title.slice(0, 120) : "",
      sub: typeof tab.sub === "string" ? tab.sub.slice(0, 60) : "",
      count: Number.isInteger(head.count) ? head.count : undefined,
      savedAt: Number.isFinite(head.savedAt) ? head.savedAt : undefined,
    };
  } catch (err) {
    return {};
  } finally {
    fs.closeSync(fd);
  }
}

ipcMain.handle("ccon:session-list", () => {
  if (!fs.existsSync(sessionsDir)) return [];
  return fs
    .readdirSync(sessionsDir)
    .filter((n) => SESSION_NAME.test(n))
    .map((n) => {
      const file = path.join(sessionsDir, n);
      const st = fs.statSync(file);
      return Object.assign({ name: n, bytes: st.size, mtime: st.mtimeMs }, sessionHead(file));
    })
    .sort((a, b) => b.mtime - a.mtime);
});

ipcMain.handle("ccon:session-delete", (e, name) => {
  if (typeof name !== "string" || !SESSION_NAME.test(name)) return { ok: false, error: "bad session name" };
  const file = path.join(sessionsDir, name);
  if (!fs.existsSync(file)) return { ok: false, error: "missing" };
  fs.unlinkSync(file);
  return { ok: true };
});

ipcMain.handle("ccon:session-load", (e, name) => {
  if (typeof name !== "string" || !SESSION_NAME.test(name)) return { ok: false, error: "bad session name" };
  const file = path.join(sessionsDir, name);
  if (!fs.existsSync(file)) return { ok: false, error: "missing" };
  if (fs.statSync(file).size > MAX_SESSION_BYTES) return { ok: false, error: "session too large" };
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!data || data.format !== "ccon-session" || !Array.isArray(data.entries)) return { ok: false, error: "not a session" };
    return { ok: true, name, data };
  } catch (err) {
    return { ok: false, error: "unreadable: " + err.message.slice(0, 120) };
  }
});

// -- Lifecycle -------------------------------------------------------------------
if (isHeadless) {
  // -> no window and no single-instance lock: an agent's headless viewer may run next to the GUI on another port
  app.whenReady().then(async () => {
    const status = await startServer(configuredPort());
    if (!status.listening) {
      console.error("[ccon] headless: cannot listen on " + status.port + ": " + status.error);
      app.exit(2);
      return;
    }
    const controlPort = parseInt(argValue("ccon-control") || "", 10);
    require("./lib/headless.js").startHeadless({
      server,
      logPath: argValue("ccon-log"),
      controlPort: isValidPort(controlPort) ? controlPort : status.port + 1,
      onQuit: () => {
        server.stop();
        app.quit();
      },
    });
  });
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.whenReady().then(async () => {
    createWindow();
    const status = await startServer(configuredPort());
    // -> the window and agents share Unity's connections: ccon-query works while the user watches
    if (status.listening && !process.argv.includes("--no-ccon-control")) {
      const controlPort = parseInt(argValue("ccon-control") || "", 10);
      require("./lib/headless.js").startHeadless({ server, logPath: argValue("ccon-log"), controlPort: isValidPort(controlPort) ? controlPort : status.port + 1, onQuit: null, isGui: true });
    }
  });
  app.on("window-all-closed", () => {
    server.stop();
    app.quit();
  });
}
