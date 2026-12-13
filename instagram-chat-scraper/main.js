// main.js -- Instagram Chat Scraper main process.
//
// One window: the app's own UI (index.html) with Instagram embedded in a
// <webview> on the persist:instagram partition, so you sign in once and stay
// signed in. Main owns everything that matters:
//   - the webview's security (sandboxed, no preload, no Node, partition and
//     navigation pinned to Instagram/Facebook, permissions denied);
//   - the scrape: a DevTools observer learns Instagram's own GraphQL request
//     templates (lib/gql.js TemplateBook); lib/agent.js, injected into an
//     ISOLATED world of the Instagram page, replays them with new variables;
//     lib/gql.js pages and normalises; lib/records.js writes the .txt;
//     lib/analyze.js analyses. lib/agent.js also reads the page text for
//     chats GraphQL cannot see (end-to-end encrypted);
//   - every file write. The renderer never names a path: exports go to the
//     folder chosen in a native picker, and "open"/"show" act on run ids.
// Runtime data (settings, history, cached runs) lives in userData when
// packaged and next to the app in dev; runs/ and history.json are gitignored.

"use strict";

const { app, BrowserWindow, ipcMain, session, shell, dialog, Menu } = require("electron");
const fs = require("fs");
const path = require("path");
const R = require("./lib/records.js");
const A = require("./lib/analyze.js");
const G = require("./lib/gql.js");

class ScrapeError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code || "error";
  }
}

const PKG = require("./package.json");
const TOOL = "Instagram Chat Scraper " + PKG.version;
const PARTITION = "persist:instagram";
const IG_HOME = "https://www.instagram.com/";
const IG_INBOX = "https://www.instagram.com/direct/inbox/";
const AGENT_WORLD = 1201;
const HISTORY_MAX = 40;
const RUN_ID = /^run-\d{8}-\d{6}(-\d+)?$/;
const THREAD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const EXPORT_FORMATS = ["json", "csv", "html"];

// -- Command line (test harness only; never persisted) --------------------------
function argValue(name) {
  const hit = process.argv.find((a) => a.startsWith("--" + name + "="));
  return hit ? hit.slice(name.length + 3) : null;
}
const argData = argValue("igcs-data");
const argSize = /^(\d{3,4})x(\d{3,4})$/.exec(argValue("igcs-size") || "");

const dataDir = argData ? path.resolve(argData) : app.isPackaged ? app.getPath("userData") : __dirname;
const settingsFile = path.join(dataDir, "settings.json");
const historyFile = path.join(dataDir, "history.json");
const runsDir = path.join(dataDir, "runs");

if (!app.isPackaged) {
  try {
    fs.rmSync(path.join(__dirname, "assets"), { recursive: true, force: true });
    require("./generate-icon.js");
  } catch (err) {
    console.error("[igcs] icon generation failed:", err.message);
  }
}

const AGENT_SRC = [
  fs.readFileSync(path.join(__dirname, "lib", "records.js"), "utf8"),
  fs.readFileSync(path.join(__dirname, "lib", "agent.js"), "utf8"),
];

// -- JSON files ------------------------------------------------------------------
function readJson(file, fallback) {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    return v && typeof v === "object" ? v : fallback;
  } catch (err) {
    return fallback;
  }
}

function writeJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value, null, 2));
  } catch (err) {
    console.error("[igcs] write failed:", file, err.message);
  }
}

function readSettings() {
  const s = readJson(settingsFile, {});
  return Array.isArray(s) ? {} : s;
}

function writeSettings(patch) {
  writeJson(settingsFile, Object.assign(readSettings(), patch));
}

function defaultOutDir() {
  return path.join(app.getPath("documents"), "Instagram Chat Scraper");
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch (err) {
    return false;
  }
}

function outDir() {
  const s = readSettings().outDir;
  return typeof s === "string" && path.isAbsolute(s) && isDir(s) ? s : defaultOutDir();
}

function readHistory() {
  const h = readJson(historyFile, []);
  return Array.isArray(h) ? h.filter((e) => e && RUN_ID.test(e.id)) : [];
}

function writeHistory(list) {
  writeJson(historyFile, list.slice(0, HISTORY_MAX));
}

function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch (err) {
    return false;
  }
}

function historyForRenderer() {
  return readHistory().map((e) => Object.assign({}, e, {
    files: Object.fromEntries(Object.entries(e.files || {}).map(([k, f]) => [k, { name: path.basename(f), missing: !exists(f) }])),
    folder: e.files && e.files.txt ? path.dirname(e.files.txt) : "",
    cached: exists(path.join(runsDir, e.id + ".json")),
  }));
}

// -- Instagram partition -----------------------------------------------------------
let igSession = null;
let ig = null; // the webview's webContents
let win = null;
let viewer = null; // { id, fbid, username, fullName } learned from Instagram's own answers

// -- Learning from the page --------------------------------------------------------
// A DevTools observer on the webview (webContents.debugger, invisible to the
// page) records Instagram's own GraphQL requests as replay templates, and
// reads a few of its answers: the inbox list and who is signed in. Requests
// the app itself sends are recognised by body and never become templates.
const book = new G.TemplateBook();
const ownBodies = new Set();
let inboxCache = null; // { threads, viewer, hasMore, at }
let focusChat = readSettings().igFocus !== false; // hide Instagram's left side while a chat is open (default on)

// A full page load forgets the agent (and the hidden list), so focus is
// re-applied after every load; in-page navigation is handled by the agent.
async function reapplyFocus() {
  if (!focusChat) return;
  try {
    await agentEval("IGAgent.focusChat(true)");
  } catch (err) {
    // page mid-load: the next load event retries
  }
}
const WATCH_OPS = new Set([G.OPS.inbox, G.OPS.thread, "IGDThreadListHeaderAccountSwitcherOffMsysQuery"]);
const watched = new Map(); // requestId -> op

function learnViewer(v) {
  if (!v) return;
  const next = Object.assign({}, viewer || {});
  for (const k of ["id", "fbid", "username", "fullName"]) if (v[k]) next[k] = String(v[k]);
  const changed = JSON.stringify(next) !== JSON.stringify(viewer);
  viewer = next;
  if (changed) scheduleIgState();
}

function onPageAnswer(op, text) {
  const json = G.parseGqlText(text);
  if (!json || !json.data) return;
  if (op === G.OPS.inbox) {
    const res = G.readInbox(json);
    inboxCache = { threads: res.threads, hasMore: res.hasMore, at: Date.now() };
    learnViewer(res.viewer);
    if (win && !win.isDestroyed()) win.webContents.send("ig:inbox", { threads: res.threads, viewer, hasMore: res.hasMore });
  } else if (op === G.OPS.thread) {
    const t = G.threadNodeOf(json);
    if (t && t.viewer) learnViewer({ id: t.viewer.id || t.viewer_id, fbid: t.viewer.interop_messaging_user_fbid, username: t.viewer.username, fullName: t.viewer.full_name });
  } else if (json.data.viewer && json.data.viewer.xdt_user) {
    const u = json.data.viewer.xdt_user;
    learnViewer({ id: u.id, username: u.username });
  }
}

function attachObserver(wc) {
  const dbg = wc.debugger;
  try {
    if (!dbg.isAttached()) dbg.attach("1.3");
  } catch (err) {
    console.error("[igcs] cannot observe the Instagram tab:", err.message);
    return;
  }
  dbg.on("message", (e, method, params) => {
    if (method === "Network.requestWillBeSent") {
      const r = params.request;
      if (r.method !== "POST" || !/\/api\/graphql\/?(\?|$)/.test(r.url)) return;
      const take = (postData) => {
        if (!postData || ownBodies.has(postData)) return;
        const t = book.record({ url: r.url, method: r.method, headers: r.headers, postData });
        if (t && WATCH_OPS.has(t.op)) watched.set(params.requestId, t.op);
      };
      if (r.postData) take(r.postData);
      else if (r.hasPostData) dbg.sendCommand("Network.getRequestPostData", { requestId: params.requestId }).then((x) => take(x.postData)).catch(() => {});
    } else if (method === "Network.loadingFinished" && watched.has(params.requestId)) {
      const op = watched.get(params.requestId);
      watched.delete(params.requestId);
      dbg.sendCommand("Network.getResponseBody", { requestId: params.requestId })
        .then((b) => onPageAnswer(op, b.base64Encoded ? Buffer.from(b.body, "base64").toString("utf8") : b.body))
        .catch(() => {});
    } else if (method === "Network.loadingFailed") watched.delete(params.requestId);
  });
  dbg.on("detach", () => {
    setTimeout(() => {
      if (!wc.isDestroyed() && ig === wc) attachObserver(wc);
    }, 2000);
  });
  dbg.sendCommand("Network.enable", { maxPostDataSize: 262144 }).catch((err) => console.error("[igcs] Network.enable failed:", err.message));
}

// Sends one replayed GraphQL request from inside the page.
async function agentPost(path, body, headers) {
  ownBodies.add(body);
  if (ownBodies.size > 200) ownBodies.delete(ownBodies.values().next().value);
  return agentEval("IGAgent.post(" + JSON.stringify(path) + "," + JSON.stringify(body) + "," + JSON.stringify(headers) + ")");
}

async function waitFor(test, ms, step) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (test()) return true;
    if (job.state === "running" && job.cancel) throw new ScrapeError("Cancelled", "cancelled");
    await sleep(step || 250);
  }
  return test();
}

// The page shows us its current templates (and the inbox) when it loads
// Messages. Used when the app needs them and has not seen them yet.
async function ensureTemplates(why) {
  if (book.ready()) return;
  if (!ig || ig.isDestroyed()) throw new ScrapeError("The Instagram tab is not ready yet", "tab");
  if (why) why("Opening Messages so Instagram shows its current request format");
  ig.loadURL("https://www.instagram.com/direct/inbox/");
  if (!(await waitFor(() => book.ready(), 25000))) throw new ScrapeError("Instagram's Messages page did not load. Check the Instagram tab (a security check may be waiting).", "template");
}

// Wheel-scrolls the open chat until the page itself asks for older messages,
// which teaches the book the current IGDMessageListOffMsysQuery.
async function learnMessageList(threadFbid) {
  const before = book.byOp.get(G.OPS.messages);
  await openThreadInTab(threadFbid);
  for (let i = 0; i < 12; i++) {
    checkCancel();
    const pt = await agentEval("(() => { const els = [...document.querySelectorAll('[role=\"main\"] div, div')].filter((e) => /(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 50 && e.getBoundingClientRect().left > 200); els.sort((a, b) => b.scrollHeight - a.scrollHeight); const b = els[0] && els[0].getBoundingClientRect(); return b ? { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) } : null; })()").catch(() => null);
    if (pt) {
      for (let k = 0; k < 4; k++) {
        await ig.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseWheel", x: pt.x, y: pt.y, deltaX: 0, deltaY: -1200 }).catch(() => {});
        await sleep(120);
      }
    }
    await sleep(900);
    const now = book.byOp.get(G.OPS.messages);
    if (now && now !== before) return true;
  }
  return false;
}

function isInstagramUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (u.hostname === "instagram.com" || u.hostname.endsWith(".instagram.com"));
  } catch (err) {
    return false;
  }
}

// Sign-in can pass through Facebook (Continue with Facebook, Accounts Center).
function isAllowedNavigation(url) {
  if (isInstagramUrl(url)) return true;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (u.hostname === "facebook.com" || u.hostname.endsWith(".facebook.com"));
  } catch (err) {
    return false;
  }
}

function openExternal(url) {
  try {
    const u = new URL(url);
    if (u.protocol === "https:" || u.protocol === "http:") shell.openExternal(u.href);
  } catch (err) {
    // not a URL
  }
}

function setupSession() {
  igSession = session.fromPartition(PARTITION);
  // A Chrome UA built from the engine we run (never a pinned version: the
  // Sec-CH-UA hints come from the real engine and must agree with it). Without
  // this the UA carries "Electron/xx", which Instagram may treat as unsupported.
  const chrome = process.versions.chrome || "130.0.0.0";
  igSession.setUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/" + chrome + " Safari/537.36");
  const allowed = new Set(["clipboard-sanitized-write", "fullscreen"]);
  igSession.setPermissionRequestHandler((wc, permission, cb) => cb(allowed.has(permission)));
  igSession.setPermissionCheckHandler((wc, permission) => allowed.has(permission));
  igSession.cookies.on("changed", (e, cookie) => {
    if (cookie && /instagram\.com$/.test(cookie.domain || "") && (cookie.name === "sessionid" || cookie.name === "ds_user_id")) scheduleIgState();
  });
}

async function cookieState() {
  try {
    const list = await igSession.cookies.get({ url: IG_HOME });
    const get = (n) => (list.find((c) => c.name === n) || {}).value || "";
    const viewerId = get("ds_user_id");
    return { signedIn: !!(get("sessionid") && viewerId), viewerId };
  } catch (err) {
    return { signedIn: false, viewerId: "" };
  }
}

async function agentEval(expr) {
  if (!ig || ig.isDestroyed()) throw new ScrapeError("The Instagram tab is not ready yet", "tab");
  if (!isInstagramUrl(ig.getURL())) throw new ScrapeError("The Instagram tab is not on instagram.com", "tab");
  const ready = await ig.executeJavaScriptInIsolatedWorld(AGENT_WORLD, [{ code: "typeof IGAgent !== 'undefined' && IGAgent.version === 5" }]);
  if (!ready) await ig.executeJavaScriptInIsolatedWorld(AGENT_WORLD, AGENT_SRC.map((code) => ({ code: code + "\n;0;" })));
  return ig.executeJavaScriptInIsolatedWorld(AGENT_WORLD, [{ code: expr }]);
}

let igStateTimer = null;
function scheduleIgState() {
  clearTimeout(igStateTimer);
  igStateTimer = setTimeout(pushIgState, 150);
}

async function igState() {
  const c = await cookieState();
  if (!c.signedIn || (viewer && viewer.id !== c.viewerId)) viewer = c.signedIn ? viewer : null;
  const st = { signedIn: c.signedIn, viewerId: c.viewerId, viewer: viewer && viewer.id === c.viewerId ? viewer : null, url: "", threadId: "", title: "", e2ee: false, loading: false };
  if (ig && !ig.isDestroyed()) {
    st.url = ig.getURL();
    st.loading = ig.isLoading();
    st.canBack = ig.navigationHistory ? ig.navigationHistory.canGoBack() : false;
    st.canForward = ig.navigationHistory ? ig.navigationHistory.canGoForward() : false;
    if (isInstagramUrl(st.url) && !st.loading) {
      try {
        const info = await agentEval("IGAgent.info()");
        Object.assign(st, { threadId: info.threadId, title: info.title, e2ee: info.e2ee });
      } catch (err) {
        // page mid-navigation: the next event will refresh
      }
    } else if (isInstagramUrl(st.url)) {
      const m = /\/direct\/(?:e2ee\/)?t\/([^/?#]+)/.exec(st.url);
      if (m) st.threadId = decodeURIComponent(m[1]);
    }
  }
  return st;
}

async function pushIgState() {
  if (!win || win.isDestroyed()) return;
  const st = await igState();
  if (win && !win.isDestroyed()) win.webContents.send("ig:state", st);
}

function hookGuest(wc) {
  ig = wc;
  attachObserver(wc);
  wc.setWindowOpenHandler(({ url }) => {
    if (isInstagramUrl(url)) wc.loadURL(url);
    else openExternal(url);
    return { action: "deny" };
  });
  wc.on("will-navigate", (e, url) => {
    if (!isAllowedNavigation(url)) {
      e.preventDefault();
      openExternal(url);
    }
  });
  wc.on("will-redirect", (e, url) => {
    if (!isAllowedNavigation(url)) e.preventDefault();
  });
  for (const ev of ["did-navigate", "did-navigate-in-page", "did-finish-load", "did-stop-loading", "page-title-updated"]) wc.on(ev, scheduleIgState);
  wc.on("did-finish-load", reapplyFocus);
  wc.on("did-start-loading", scheduleIgState);
  wc.on("render-process-gone", (e, details) => {
    console.error("[igcs] Instagram tab crashed:", details.reason);
    scheduleIgState();
  });
  wc.on("destroyed", () => {
    if (ig === wc) ig = null;
  });
}

// -- Window ----------------------------------------------------------------------
function readTheme() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, "theme.json"), "utf8")).dark || {};
  } catch (err) {
    console.error("[igcs] theme.json unreadable:", err.message);
    return {};
  }
}

function createWindow() {
  const settings = readSettings();
  const bounds = settings.bounds && typeof settings.bounds === "object" ? settings.bounds : {};
  const useSaved = !argSize && !argData;
  const theme = readTheme();
  win = new BrowserWindow({
    width: argSize ? parseInt(argSize[1], 10) : useSaved && Number.isInteger(bounds.width) ? bounds.width : 1360,
    height: argSize ? parseInt(argSize[2], 10) : useSaved && Number.isInteger(bounds.height) ? bounds.height : 860,
    x: useSaved && Number.isInteger(bounds.x) ? bounds.x : undefined,
    y: useSaved && Number.isInteger(bounds.y) ? bounds.y : undefined,
    useContentSize: !!argSize,
    minWidth: 1040,
    minHeight: 660,
    backgroundColor: theme["--bg"] || "#1c1c1c",
    title: "Instagram Chat Scraper",
    icon: path.join(__dirname, "assets", "icon.ico"),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
      backgroundThrottling: false,
    },
  });
  if (useSaved && settings.maximized) win.maximize();
  Menu.setApplicationMenu(null);
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  // The <webview> is the only guest this page may create, and it is pinned:
  // Instagram URL, our partition, sandboxed, no preload, no Node.
  win.webContents.on("will-attach-webview", (e, wp, params) => {
    if (!isInstagramUrl(params.src) || params.partition !== PARTITION) {
      e.preventDefault();
      return;
    }
    delete wp.preload;
    delete wp.preloadURL;
    Object.assign(wp, { nodeIntegration: false, nodeIntegrationInSubFrames: false, contextIsolation: true, sandbox: true, webSecurity: true, allowRunningInsecureContent: false, backgroundThrottling: false });
  });
  win.webContents.on("did-attach-webview", (e, wc) => hookGuest(wc));
  win.on("close", () => {
    if (!argData && !argSize) writeSettings({ bounds: win.getNormalBounds(), maximized: win.isMaximized() });
    if (job.state === "running") job.cancel = true;
  });
  win.on("closed", () => {
    win = null;
  });
  win.loadFile(path.join(__dirname, "index.html"));
}

// -- Scrape job --------------------------------------------------------------------
const job = {
  id: 0, state: "idle", phase: "", method: "", pages: 0, fetched: 0, kept: 0, oldestMs: null, fraction: null,
  startedAt: 0, finishedAt: 0, error: "", code: "", log: [], cancel: false, target: null, range: null, runId: "",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function publicJob() {
  return {
    id: job.id, state: job.state, phase: job.phase, method: job.method, pages: job.pages, fetched: job.fetched,
    kept: job.kept, events: job.events || 0, oldestMs: job.oldestMs, fraction: job.fraction, startedAt: job.startedAt, finishedAt: job.finishedAt,
    error: job.error, code: job.code, log: job.log.slice(-10), target: job.target, range: job.range, runId: job.runId,
  };
}

function jobLog(msg) {
  const d = new Date();
  job.log.push(String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0") + ":" + String(d.getSeconds()).padStart(2, "0") + "  " + msg);
  if (job.log.length > 80) job.log.shift();
}

let progressTimer = null;
function pushProgress(now) {
  const send = () => {
    progressTimer = null;
    if (win && !win.isDestroyed()) win.webContents.send("scrape:progress", publicJob());
  };
  if (now) {
    clearTimeout(progressTimer);
    send();
  } else if (!progressTimer) progressTimer = setTimeout(send, 120);
}

function checkCancel() {
  if (job.cancel) throw new ScrapeError("Cancelled", "cancelled");
}

function stamp(d) {
  const p = (n) => String(n).padStart(2, "0");
  return "" + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

// Never overwrite: base.txt -> base_1.txt -> ... and the analysis file follows
// the same suffix, so a pair always belongs together.
function freePair(dir, base, writeAnalysis) {
  for (let i = 0; ; i++) {
    const b = i ? base + "_" + i : base;
    const txt = path.join(dir, b + ".txt");
    const ana = path.join(dir, b + "_analysis.txt");
    if (!exists(txt) && (!writeAnalysis || !exists(ana))) return { base: b, txt, analysis: writeAnalysis ? ana : null };
  }
}

function freeFile(dir, base, ext) {
  for (let i = 0; ; i++) {
    const f = path.join(dir, (i ? base + "_" + i : base) + "." + ext);
    if (!exists(f)) return f;
  }
}

function writeText(file, text) {
  // BOM: Notepad and Excel then read emoji and non-Latin text as UTF-8.
  fs.writeFileSync(file, "\uFEFF" + text, "utf8");
}

async function openThreadInTab(threadId) {
  if (!ig || ig.isDestroyed()) throw new ScrapeError("The Instagram tab is not ready yet", "tab");
  const want = "https://www.instagram.com/direct/t/" + encodeURIComponent(threadId) + "/";
  let info = null;
  try {
    info = await agentEval("IGAgent.info()");
  } catch (err) {
    info = null;
  }
  if (!info || info.threadId !== threadId) {
    jobLog("Opening the chat in the Instagram tab");
    await ig.loadURL(want).catch(() => {});
  }
  // Wait for the chat column (composer or rows) to be on screen.
  for (let i = 0; i < 40; i++) {
    checkCancel();
    await sleep(500);
    try {
      info = await agentEval("IGAgent.info()");
      if (info.threadId) {
        const ready = await agentEval("!!document.querySelector('[role=\"main\"] [role=\"textbox\"], [aria-label*=\"messages in conversation\" i], [role=\"main\"] [role=\"row\"]')");
        if (ready) break;
      }
    } catch (err) {
      // still loading
    }
  }
  await sleep(1200);
  return info;
}

async function runDom(req, b, nowMs) {
  const info = await openThreadInTab(req.target.threadId);
  if (!info || !info.threadId) throw new ScrapeError("Couldn't open the chat in the Instagram tab", "tab");
  const viewerName = (viewer && viewer.username) || "you";
  const started = await agentEval("IGAgent.domStart(" + JSON.stringify({ fromMs: b.fromMs, nowMs, viewerName }) + ")");
  if (!started || !started.ok) throw new ScrapeError((started && started.error) || "Couldn't start reading the page", "dom");
  jobLog("Reading the chat by scrolling the page");
  for (;;) {
    await sleep(500);
    if (job.cancel) {
      await agentEval("IGAgent.domCancel()").catch(() => {});
      throw new ScrapeError("Cancelled", "cancelled");
    }
    let st;
    try {
      st = await agentEval("IGAgent.domStatus()");
    } catch (err) {
      throw new ScrapeError("The Instagram tab reloaded while reading -- try again", "dom");
    }
    if (st.state === "idle") throw new ScrapeError("The Instagram tab reloaded while reading -- try again", "dom");
    job.phase = st.phase;
    job.fetched = st.count;
    job.kept = st.count;
    job.oldestMs = st.oldestMs;
    job.fraction = b.fromMs && st.oldestMs ? Math.max(0, Math.min(1, (nowMs - st.oldestMs) / Math.max(1, nowMs - b.fromMs))) : null;
    pushProgress();
    if (st.state === "done") break;
    if (st.state === "cancelled") throw new ScrapeError("Cancelled", "cancelled");
    if (st.state === "error") throw new ScrapeError(st.error || "Reading the page failed", "dom");
  }
  const res = await agentEval("IGAgent.domResult()");
  if (!res || !Array.isArray(res.messages)) throw new ScrapeError("The page reader returned nothing", "dom");
  if (!res.meta.title) res.meta.title = req.target.title || "";
  return res;
}

async function runJob(req) {
  const nowMs = Date.now();
  const b = R.rangeBounds(req.range);
  Object.assign(job, {
    id: job.id + 1, state: "running", phase: "Starting", method: "", pages: 0, fetched: 0, kept: 0, oldestMs: null,
    fraction: null, startedAt: nowMs, finishedAt: 0, error: "", code: "", log: [], cancel: false, events: 0,
    target: req.target, range: { from: b.from, to: b.to }, runId: "",
  });
  jobLog("Scraping \"" + (req.target.title || req.target.threadId) + "\" from " + R.rangeLabel(req.range));
  pushProgress(true);
  try {
    const c = await cookieState();
    if (!c.signedIn) throw new ScrapeError("You are not signed in. Sign in on the Instagram tab first.", "auth");
    let result = null;
    if (req.method !== "dom") {
      job.method = "api";
      try {
        job.phase = "Preparing";
        pushProgress(true);
        await ensureTemplates((p) => {
          job.phase = p;
          jobLog(p);
          pushProgress(true);
        });
        const run = () => G.scrapeThreadGql({
          book, post: agentPost, threadFbid: req.target.threadId, range: req.range, nowMs, sleep,
          isCancelled: () => job.cancel, log: jobLog, viewer,
          onProgress: (p) => {
            Object.assign(job, { phase: p.phase, pages: p.pages, fetched: p.fetched, kept: p.kept, oldestMs: p.oldestMs, fraction: p.fraction });
            pushProgress();
          },
        });
        jobLog("Reading through Instagram's data (GraphQL)");
        try {
          result = await run();
        } catch (err) {
          // A stale doc id for the older-pages query: let the page show us the
          // current one by scrolling the chat once, then try again.
          if ((err.code === "doc" || err.code === "gql" || err.code === "parse") && !book.has(G.OPS.messages)) {
            jobLog("Older-messages query needs refreshing (" + err.message + ") -- learning it from the page");
            job.phase = "Learning Instagram's current request format";
            pushProgress(true);
            if (!(await learnMessageList(req.target.threadId))) throw err;
            result = await run();
          } else throw err;
        }
        if (result.meta.viewer) learnViewer({ username: result.meta.viewer });
      } catch (err) {
        if (err.code === "cancelled" || err.code === "auth" || err.code === "rate" || req.method === "api") throw new ScrapeError(err.message, err.code);
        jobLog("Instagram data failed: " + err.message + " -- switching to page text");
        result = null;
      }
    }
    if (!result) {
      job.method = "dom";
      job.pages = 0;
      job.phase = "Opening the chat to read its page text";
      pushProgress(true);
      result = await runDom(req, b, nowMs);
    }
    checkCancel();

    let messages = R.filterByRange(result.messages, req.range, nowMs);
    if (!req.includeMedia) messages = R.stripMedia(messages);
    if (!messages.length) {
      throw new ScrapeError("No messages between " + (b.from || "the beginning") + " and " + (b.to || "now") + " in this chat.", "empty");
    }
    // "messages" never include admin events ("X added to a collection") --
    // the same definition lib/analyze.js uses, so every count on screen agrees.
    const events = messages.filter((m) => m.type === "action_log").length;
    const msgCount = messages.length - events;
    const meta = Object.assign({}, result.meta, {
      range: { from: b.from, to: b.to },
      method: job.method,
      exported_at: new Date(nowMs).toISOString(),
      message_count: msgCount,
      event_count: events,
      tool: TOOL,
    });
    if (!meta.viewer && viewer) meta.viewer = viewer.username;
    job.phase = "Writing files";
    pushProgress(true);

    const analysis = A.analyze(messages, meta, { nowMs });
    const dir = outDir();
    fs.mkdirSync(dir, { recursive: true });
    const pair = freePair(dir, R.exportBaseName(meta, req.range, nowMs), req.writeAnalysis);
    writeText(pair.txt, R.toTXT(meta, messages));
    if (pair.analysis) writeText(pair.analysis, A.reportText(analysis));

    let id = "run-" + stamp(new Date(nowMs));
    for (let i = 1; exists(path.join(runsDir, id + ".json")); i++) id = "run-" + stamp(new Date(nowMs)) + "-" + i;
    writeJson(path.join(runsDir, id + ".json"), { meta, messages });
    const files = { txt: pair.txt };
    if (pair.analysis) files.analysis = pair.analysis;
    const entry = {
      id, title: meta.title, threadId: meta.thread_id, range: meta.range, count: msgCount, events, method: meta.method,
      createdAt: nowMs, files, participants: meta.participants, viewer: meta.viewer || "",
    };
    writeHistory([entry].concat(readHistory().filter((e) => e.id !== id)));

    job.state = "done";
    job.phase = "Saved " + path.basename(pair.txt);
    job.kept = msgCount;
    job.events = events;
    job.fraction = 1;
    job.runId = id;
    jobLog("Saved " + msgCount + " messages" + (events ? " (+" + events + " events)" : "") + " to " + pair.txt);
    if (pair.analysis) jobLog("Analysis written to " + path.basename(pair.analysis));
  } catch (err) {
    const cancelled = err.code === "cancelled";
    job.state = cancelled ? "cancelled" : "error";
    job.error = cancelled ? "" : err.message;
    job.code = err.code || "error";
    job.phase = cancelled ? "Cancelled" : "Failed";
    jobLog(cancelled ? "Cancelled" : "Error: " + err.message);
    if (!err.code || err.code === "error") console.error("[igcs] scrape failed:", err);
  } finally {
    job.finishedAt = Date.now();
    pushProgress(true);
  }
}

function validateStart(req) {
  if (!req || typeof req !== "object") return "bad request";
  const t = req.target;
  if (!t || typeof t !== "object" || typeof t.threadId !== "string" || !THREAD_ID.test(t.threadId)) return "Pick a conversation first";
  if (t.v2Id !== undefined && t.v2Id !== "" && (typeof t.v2Id !== "string" || !THREAD_ID.test(t.v2Id))) return "bad thread id";
  if (t.title !== undefined && (typeof t.title !== "string" || t.title.length > 300)) return "bad title";
  if (!["auto", "api", "dom"].includes(req.method)) return "bad method";
  const err = R.validateRange(req.range, Date.now());
  if (err) return err;
  return null;
}

// -- Runs (history) -----------------------------------------------------------------
function findRun(id) {
  if (typeof id !== "string" || !RUN_ID.test(id)) return null;
  return readHistory().find((e) => e.id === id) || null;
}

function loadRunData(id) {
  const data = readJson(path.join(runsDir, id + ".json"), null);
  return data && data.meta && Array.isArray(data.messages) ? data : null;
}

// -- IPC -------------------------------------------------------------------------------
ipcMain.on("get-theme", (e) => {
  e.returnValue = readTheme();
});

ipcMain.handle("app:init", async () => {
  const s = readSettings();
  return {
    version: PKG.version,
    settings: {
      method: ["auto", "api", "dom"].includes(s.method) ? s.method : "auto",
      includeMedia: s.includeMedia !== false,
      writeAnalysis: s.writeAnalysis !== false,
      preset: typeof s.preset === "string" ? s.preset : "30",
      inboxCollapsed: s.inboxCollapsed === true,
      igFocus: s.igFocus !== false,
      range: s.range && typeof s.range === "object" ? { from: String(s.range.from || ""), to: String(s.range.to || "") } : null,
    },
    outDir: outDir(),
    outDirIsDefault: outDir() === defaultOutDir(),
    history: historyForRenderer(),
    ig: await igState(),
    job: publicJob(),
    dataDir: app.isPackaged ? "userData" : "app folder",
  };
});

ipcMain.handle("app:set-settings", (e, patch) => {
  if (!patch || typeof patch !== "object") return false;
  const clean = {};
  if (["auto", "api", "dom"].includes(patch.method)) clean.method = patch.method;
  if (typeof patch.includeMedia === "boolean") clean.includeMedia = patch.includeMedia;
  if (typeof patch.writeAnalysis === "boolean") clean.writeAnalysis = patch.writeAnalysis;
  if (typeof patch.inboxCollapsed === "boolean") clean.inboxCollapsed = patch.inboxCollapsed;
  if (typeof patch.preset === "string" && patch.preset.length < 12) clean.preset = patch.preset;
  if (patch.range && typeof patch.range === "object" && !R.validateRange(patch.range, Date.now())) clean.range = { from: String(patch.range.from || ""), to: String(patch.range.to || "") };
  writeSettings(clean);
  return true;
});

ipcMain.handle("out:pick", async () => {
  const res = await dialog.showOpenDialog(win, { title: "Folder for chat exports", defaultPath: outDir(), properties: ["openDirectory", "createDirectory"] });
  if (res.canceled || !res.filePaths[0] || !isDir(res.filePaths[0])) return { ok: false, outDir: outDir() };
  writeSettings({ outDir: res.filePaths[0] });
  return { ok: true, outDir: outDir() };
});

ipcMain.handle("out:open", async () => {
  const dir = outDir();
  fs.mkdirSync(dir, { recursive: true });
  const err = await shell.openPath(dir);
  return { ok: !err, error: err };
});

ipcMain.handle("ig:state", () => igState());

ipcMain.handle("ig:inbox", async (e, refresh) => {
  try {
    const c = await cookieState();
    if (!c.signedIn) return { ok: false, code: "auth", error: "Not signed in" };
    if (inboxCache && !refresh && Date.now() - inboxCache.at < 5 * 60000) return { ok: true, viewer, threads: inboxCache.threads, hasMore: inboxCache.hasMore };
    if (book.has(G.OPS.inbox)) {
      const res = await G.call(book, agentPost, G.OPS.inbox, book.variablesOf(G.OPS.inbox));
      const inbox = G.readInbox(res.json);
      inboxCache = { threads: inbox.threads, hasMore: inbox.hasMore, at: Date.now() };
      learnViewer(inbox.viewer);
      return { ok: true, viewer, threads: inbox.threads, hasMore: inbox.hasMore };
    }
    // Not seen yet: let the page load Messages; its own answer fills the cache.
    const since = inboxCache ? inboxCache.at : 0;
    if (ig && !ig.isDestroyed()) ig.loadURL("https://www.instagram.com/direct/inbox/");
    if (await waitFor(() => inboxCache && inboxCache.at > since, 25000)) return { ok: true, viewer, threads: inboxCache.threads, hasMore: inboxCache.hasMore };
    return { ok: false, code: "timeout", error: "Instagram's Messages page did not answer. Check the Instagram tab." };
  } catch (err) {
    return { ok: false, code: err.code || "error", error: err.message };
  }
});

ipcMain.handle("ig:goto", async (e, where) => {
  if (!ig || ig.isDestroyed()) return false;
  if (where === "inbox") ig.loadURL(IG_INBOX);
  else if (where === "home") ig.loadURL(IG_HOME);
  else if (where && typeof where === "object" && typeof where.threadId === "string" && THREAD_ID.test(where.threadId)) {
    ig.loadURL("https://www.instagram.com/direct/t/" + encodeURIComponent(where.threadId) + "/");
  } else return false;
  return true;
});

ipcMain.handle("ig:focus", async (e, on) => {
  focusChat = on === true;
  writeSettings({ igFocus: focusChat });
  try {
    return await agentEval("IGAgent.focusChat(" + (focusChat ? "true" : "false") + ")");
  } catch (err) {
    return { on: focusChat, hidden: false };
  }
});

ipcMain.handle("ig:nav", (e, what) => {
  if (!ig || ig.isDestroyed()) return false;
  const h = ig.navigationHistory;
  if (what === "back" && h.canGoBack()) h.goBack();
  else if (what === "forward" && h.canGoForward()) h.goForward();
  else if (what === "reload") ig.reload();
  else if (what === "stop") ig.stop();
  return true;
});

ipcMain.handle("ig:sign-out", async () => {
  if (job.state === "running") return { ok: false, error: "A scrape is running" };
  await igSession.clearStorageData();
  await igSession.clearCache();
  viewer = null;
  if (ig && !ig.isDestroyed()) ig.loadURL(IG_HOME);
  scheduleIgState();
  return { ok: true };
});

ipcMain.handle("scrape:start", (e, req) => {
  if (job.state === "running") return { ok: false, error: "A scrape is already running" };
  const err = validateStart(req);
  if (err) return { ok: false, error: err };
  runJob({
    target: { threadId: req.target.threadId, v2Id: req.target.v2Id || "", title: String(req.target.title || "") },
    method: req.method, range: { from: String(req.range.from || ""), to: String(req.range.to || "") },
    includeMedia: req.includeMedia !== false, writeAnalysis: req.writeAnalysis !== false,
  });
  return { ok: true, job: publicJob() };
});

ipcMain.handle("scrape:cancel", () => {
  if (job.state === "running") job.cancel = true;
  return publicJob();
});

ipcMain.handle("scrape:status", () => publicJob());

ipcMain.handle("run:list", () => historyForRenderer());

ipcMain.handle("run:load", (e, id) => {
  const entry = findRun(id);
  if (!entry) return { ok: false, error: "unknown run" };
  const data = loadRunData(id);
  if (!data) return { ok: false, error: "This run's cached data is gone (the .txt files are untouched)." };
  const nowMs = Date.parse(data.meta.exported_at) || Date.now();
  return {
    ok: true,
    id,
    meta: data.meta,
    analysis: A.analyze(data.messages, data.meta, { nowMs }),
    transcript: R.toTXT(data.meta, data.messages),
    files: historyForRenderer().find((h) => h.id === id).files,
  };
});

ipcMain.handle("run:open", async (e, id, kind) => {
  const entry = findRun(id);
  if (!entry) return { ok: false, error: "unknown run" };
  const files = entry.files || {};
  if (kind === "folder") {
    const f = files.txt;
    if (f && exists(f)) shell.showItemInFolder(f);
    else if (f && isDir(path.dirname(f))) await shell.openPath(path.dirname(f));
    else return { ok: false, error: "The export folder is gone" };
    return { ok: true };
  }
  const f = files[kind];
  if (typeof f !== "string" || !exists(f)) return { ok: false, error: "That file is gone" };
  const err = await shell.openPath(f);
  return { ok: !err, error: err };
});

ipcMain.handle("run:export", (e, id, format) => {
  const entry = findRun(id);
  if (!entry || !EXPORT_FORMATS.includes(format)) return { ok: false, error: "bad request" };
  const data = loadRunData(id);
  if (!data) return { ok: false, error: "This run's cached data is gone" };
  const dir = entry.files && entry.files.txt ? path.dirname(entry.files.txt) : outDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    const base = entry.files && entry.files.txt ? path.basename(entry.files.txt, ".txt") : R.exportBaseName(data.meta, data.meta.range);
    const file = freeFile(dir, base, R.FORMATS[format].ext);
    const text = R.FORMATS[format].build(data.meta, data.messages);
    fs.writeFileSync(file, text, "utf8");
    entry.files = Object.assign({}, entry.files, { [format]: file });
    writeHistory(readHistory().map((h) => (h.id === id ? entry : h)));
    return { ok: true, name: path.basename(file) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("run:forget", (e, id) => {
  const entry = findRun(id);
  if (!entry) return { ok: false };
  try {
    fs.rmSync(path.join(runsDir, id + ".json"), { force: true });
  } catch (err) {
    // already gone
  }
  writeHistory(readHistory().filter((h) => h.id !== id));
  return { ok: true };
});

// -- Lifecycle -----------------------------------------------------------------------
// A persistent partition can be held by one process only: a second copy would
// run on a cookie jar that never persists. So: one instance, focus it.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.whenReady().then(() => {
    setupSession();
    createWindow();
  });
  app.on("window-all-closed", () => app.quit());
}
