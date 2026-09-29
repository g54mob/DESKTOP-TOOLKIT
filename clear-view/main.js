const {
  app,
  BrowserWindow,
  session,
  ipcMain,
  dialog,
  clipboard,
  net,
  Menu,
  protocol,
} = require("electron");
const path = require("path");
const fs = require("fs");
const fsp = require("fs/promises");
const { getTranscript } = require("./lib/transcript");

const WEBVIEW_PRELOAD = path.join(__dirname, "webview-preload.js");
const YT_PARTITION = "persist:youtube";

// Scheme the ad blocker redirects to when it wants a request to SUCCEED with
// inert content instead of failing. It has to be registered before app ready
// and it has to be its own scheme: Chromium refuses to redirect a network
// request to data: (see the stub section below).
const STUB_SCHEME = "cvstub";

protocol.registerSchemesAsPrivileged([
  {
    scheme: STUB_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      bypassCSP: true,
    },
  },
]);

// ---------------------------------------------------------------------------
// Single instance
// ---------------------------------------------------------------------------
// A second copy points at the same %APPDATA%/clearview profile, and Chromium
// can only hold the cookie DB lock once. The loser silently runs on a cookie
// jar that never persists, so every YouTube page load looks like a brand-new
// visitor -- one of the patterns that gets a session flagged. Hand over to the
// copy that already owns the profile instead.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) app.quit();

// Regenerate the icon assets on every dev launch. This way a fresh copy of
// the project (e.g. without the assets/ folder) always gets the proper
// taskbar icon the moment `npx electron .` runs. Packaged builds skip this --
// the generator isn't shipped and the icon is baked into the exe.
//
// Skipped when we lost the single-instance race: this wipes assets/ before
// rebuilding it, and the copy that is quitting has no business doing that to
// the copy that is running.
if (!app.isPackaged && gotSingleInstanceLock) {
  try {
    fs.rmSync(path.join(__dirname, "assets"), { recursive: true, force: true });
    require("./generate-icon.js");
  } catch (err) {
    console.error("[ClearView] icon generation failed:", err.message);
  }
}

// ---------------------------------------------------------------------------
// History persistence
// ---------------------------------------------------------------------------

// History lives next to the app in dev (so it travels with pack.js) but in
// the writable per-user folder when packaged -- __dirname inside an app.asar
// is a read-only virtual filesystem, so writes there silently fail.
const HISTORY_FILE = path.join(
  app.isPackaged ? app.getPath("userData") : __dirname,
  "history.json"
);
const MAX_HISTORY = 500;

// Cached in memory so the main process never does blocking disk I/O while the
// renderer is waiting on an IPC reply (sync fs calls in the main process stall
// every window, including the webview compositor).
let historyCache = null;
let historyWriteChain = Promise.resolve();

async function readHistory() {
  if (historyCache) return historyCache;
  try {
    historyCache = JSON.parse(await fsp.readFile(HISTORY_FILE, "utf8"));
  } catch (_) {
    historyCache = [];
  }
  if (!Array.isArray(historyCache)) historyCache = [];
  return historyCache;
}

function writeHistory(entries) {
  historyCache = entries;
  // Serialise writes so concurrent adds can't interleave and corrupt the file.
  historyWriteChain = historyWriteChain
    .then(() => fsp.writeFile(HISTORY_FILE, JSON.stringify(entries, null, 2), "utf8"))
    .catch((err) => console.error("[ClearView] history write failed:", err.message));
  return historyWriteChain;
}

ipcMain.handle("history:get", () => readHistory());

ipcMain.handle("history:add", async (_event, entry) => {
  if (!entry || typeof entry.url !== "string") return;
  const list = await readHistory();
  list.unshift(entry);
  if (list.length > MAX_HISTORY) list.length = MAX_HISTORY;
  writeHistory(list);
});

ipcMain.handle("history:clear", () => writeHistory([]));

// ---------------------------------------------------------------------------
// Transcripts
// ---------------------------------------------------------------------------

function sanitizeFileName(name) {
  const cleaned = (name || "transcript").replace(/[\\/:*?"<>|]+/g, " ").trim();
  return cleaned.slice(0, 80) || "transcript";
}

// The youtube-transcript library throws messages carrying its own tag, an
// emoji and the video id. Map the ones we can recognise onto plain wording and
// strip the internals off anything else rather than showing it verbatim.
function friendlyTranscriptError(err) {
  const raw = ((err && err.message) || String(err) || "").trim();
  const message = raw
    .replace(/^\[YoutubeTranscript\]\s*/i, "")
    .replace(/^[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]\s*/u, "")
    .trim();

  if (/transcript is disabled/i.test(message)) {
    return "Captions are turned off for this video, so there's no transcript to show.";
  }
  if (/no transcript(s)? (are )?available/i.test(message)) {
    return "This video doesn't have any captions available.";
  }
  if (/no longer available|video is unavailable/i.test(message)) {
    return "This video is no longer available.";
  }
  if (/too many requests|captcha/i.test(message)) {
    return "YouTube is rate-limiting transcript requests. Try again in a minute.";
  }
  if (/fetch failed|ENOTFOUND|ETIMEDOUT|network/i.test(message)) {
    return "Couldn't reach YouTube to fetch the transcript. Check your connection.";
  }
  if (/valid YouTube video ID/i.test(message)) return message;

  return message.replace(/\s*\([A-Za-z0-9_-]{11}\)\s*$/, "") ||
    "Could not load the transcript for this video.";
}

ipcMain.handle("transcript:fetch", async (_event, url) => {
  try {
    // Electron's net.fetch uses Chromium's network stack, so this respects the
    // OS proxy and certificate store. Node's global fetch bypasses both and
    // fails outright behind a TLS-inspecting corporate proxy.
    const result = await getTranscript(url, { fetchImpl: net.fetch });
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: friendlyTranscriptError(err) };
  }
});

ipcMain.handle("clipboard:copy", (_event, text) => {
  clipboard.writeText(typeof text === "string" ? text : "");
  return { ok: true };
});

// TEMP diagnostic (vid-mode layout): the host page presses F9 and ships back
// a JSON dump gathered inside the YouTube webview.
ipcMain.handle("diag:save", (_event, text) => {
  const diagPath = path.join(app.getPath("userData"), "vidmode-diag.txt");
  fs.writeFileSync(diagPath, String(text));
  console.log("[diag] wrote:", diagPath);
  return diagPath;
});

// Right-click on the header (tab bar / toolbar) pops up a window menu with an
// always-on-top toggle. The level is 'pop-up-menu': one band below the
// screen-dimmer overlay's 'screen-saver', so clear-view floats above every
// normal (and lower-band top-most) window yet still sits UNDER the dim
// overlay and gets dimmed like everything else.
ipcMain.on("window:header-menu", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  const menu = Menu.buildFromTemplate([
    {
      label: "Always on Top",
      type: "checkbox",
      checked: win.isAlwaysOnTop(),
      click: (item) =>
        item.checked ? win.setAlwaysOnTop(true, "pop-up-menu") : win.setAlwaysOnTop(false),
    },
    { type: "separator" },
    // Manual counterparts to the automatic recovery ladder, for when YouTube
    // is being awkward and the user would rather not wait for it to escalate.
    {
      label: "Block Ads (network layer)",
      type: "checkbox",
      checked: adBlockEnabled,
      click: (item) => {
        adBlockEnabled = item.checked;
        event.sender.send("adblock:changed", adBlockEnabled);
      },
    },
    {
      label: "Reset YouTube Session",
      click: () => event.sender.send("youtube:reset-request"),
    },
  ]);
  menu.popup({ window: win });
});

ipcMain.handle("transcript:save", async (event, { suggestedName, content } = {}) => {
  if (typeof content !== "string" || !content) {
    return { ok: false, error: "Nothing to save." };
  }
  const win = BrowserWindow.fromWebContents(event.sender);
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: "Save Transcript",
    defaultPath: `${sanitizeFileName(suggestedName)}.md`,
    filters: [{ name: "Markdown", extensions: ["md"] }],
  });
  if (canceled || !filePath) return { ok: false, canceled: true };

  try {
    await fsp.writeFile(filePath, content, "utf8");
    return { ok: true, filePath };
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
});

// ---------------------------------------------------------------------------
// Layer 1 -- Network-level ad blocking (webRequest.onBeforeRequest)
// ---------------------------------------------------------------------------

// Domains to block entirely (checked against hostname)
const AD_DOMAINS = [
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "googleads.com",
  "googletagservices.com",
  "adservice.google.com",
  "2mdn.net",
  "ad.youtube.com",
  "ads.youtube.com",
];

// Path-based markers (matched against the URL *pathname* only, never the query
// string -- matching the full URL made unrelated requests collateral damage).
const AD_PATH_MARKERS = [
  "/pagead/",
  "/pcs/activeview",
  "/get_midroll_",
  "/api/stats/ads",
  "/api/stats/atr",
];

function shouldBlockRequest(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (_) {
    // data:, blob:, etc. -- never block
    return false;
  }
  const hostname = parsed.hostname;
  if (AD_DOMAINS.some((d) => hostname === d || hostname.endsWith("." + d))) return true;
  if (AD_PATH_MARKERS.some((m) => parsed.pathname.includes(m))) return true;
  // Server-stitched ad tiers on the media CDN.
  if (hostname.endsWith(".googlevideo.com")) {
    const ctier = parsed.searchParams.get("ctier");
    if (ctier === "SA" || ctier === "SR") return true;
    if (parsed.searchParams.has("adformat")) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Inert stubs (cvstub://)
// ---------------------------------------------------------------------------
// Hard-cancelling a request the page is waiting on makes it sit on an error
// path instead of moving on. Worse, a cancelled request surfaces to YouTube's
// own JS as net::ERR_BLOCKED_BY_CLIENT -- a direct, trivially readable "this
// client blocks ads" signal. YouTube answers a flagged client with a full-page
// "Something went wrong. Please try again later.", which survives reloads and
// hits every video, because the flag rides on the signed-out visitor session
// and not on the video.
//
// So: answer with a successful, inert response instead of an error. This used
// to redirect to data: URLs, which NEVER WORKED -- Chromium's
// IsSafeRedirectTarget rejects a redirect from a network scheme to data: for
// every resource type, not just frame navigations, so all three "stubs" were
// silently equivalent to cancel. A privileged scheme of our own is a legal
// redirect target, verified end to end (google_ad_status=1, fetch -> 200).
const PIXEL_GIF = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64"
);

// The real static.doubleclick.net/instream/ad_status.js sets this global, and
// YouTube's ad-block detection reads it. An empty stub left it undefined,
// which is the loudest signal we were sending; defining it is exactly what
// uBlock Origin's neutered ad_status.js does.
const AD_STATUS_JS = "window.google_ad_status=1;";

const STUB_BODIES = {
  "/ad-status.js": [AD_STATUS_JS, "application/javascript"],
  "/empty.js": [";", "application/javascript"],
  "/empty.css": ["", "text/css"],
  "/empty.json": ["{}", "application/json"],
  "/pixel.gif": [PIXEL_GIF, "image/gif"],
  "/empty.txt": ["", "text/plain"],
};

function stubResponse(pathname, origin) {
  const body = STUB_BODIES[pathname] || STUB_BODIES["/empty.txt"];
  const headers = { "content-type": body[1], "cache-control": "no-store" };
  // Credentialed cross-origin fetches reject against a wildcard, and YouTube's
  // pings are credentialed, so echo the caller's origin when there is one.
  if (origin) {
    headers["access-control-allow-origin"] = origin;
    headers["access-control-allow-credentials"] = "true";
  } else {
    headers["access-control-allow-origin"] = "*";
  }
  return new Response(body[0], { status: 200, headers });
}

// Which inert body fits which resource type. Anything absent is cancelled:
// a document needs a real navigation, and feeding an empty 200 to the media
// pipeline is worse than no response at all.
const STUB_FOR_TYPE = {
  script: "/empty.js",
  stylesheet: "/empty.css",
  image: "/pixel.gif",
  imageset: "/pixel.gif",
  font: "/empty.txt",
  xhr: "/empty.json",
  ping: "/empty.json",
  cspReport: "/empty.json",
  other: "/empty.json",
};

function blockResponseFor(url, resourceType) {
  // The detector script gets a body that satisfies it rather than a blank one.
  if (url.includes("/instream/ad_status.js")) {
    return { redirectURL: STUB_SCHEME + "://stub/ad-status.js" };
  }
  const stub = STUB_FOR_TYPE[resourceType];
  return stub
    ? { redirectURL: STUB_SCHEME + "://stub" + stub }
    : { cancel: true };
}

// Network-layer blocking is a liability once YouTube has flagged the session,
// so it can be switched off at runtime (see the recovery ladder in the
// renderer). The webRequest listener stays registered either way -- Electron
// allows only one per event per session and re-registering silently replaces
// it, so the flag is checked inside the handler instead.
let adBlockEnabled = true;

const blockedSessions = new WeakSet();
const stubbedSessions = new WeakSet();

function registerStubProtocol(ses) {
  if (stubbedSessions.has(ses)) return;
  stubbedSessions.add(ses);
  ses.protocol.handle(STUB_SCHEME, (req) => {
    let pathname = "/empty.txt";
    try {
      pathname = new URL(req.url).pathname;
    } catch (_) {}
    return stubResponse(pathname, req.headers.get("origin"));
  });
}

function applyAdBlocking(ses) {
  registerStubProtocol(ses);
  if (blockedSessions.has(ses)) return;
  blockedSessions.add(ses);

  ses.webRequest.onBeforeRequest({ urls: ["*://*/*"] }, (details, cb) => {
    if (!adBlockEnabled) return cb({});
    if (!shouldBlockRequest(details.url)) return cb({});
    cb(blockResponseFor(details.url, details.resourceType));
  });
}

// ---------------------------------------------------------------------------
// Recovery from a flagged YouTube session
// ---------------------------------------------------------------------------
// When YouTube serves its "Something went wrong" page it is answering the
// signed-out visitor identity, not the video -- which is why reloading the
// same page never helps and every video fails until the flag expires. Dropping
// the partition's cookies and storage throws that identity away, so the next
// load starts as a fresh visitor.

ipcMain.handle("youtube:reset-session", async () => {
  const ytSession = session.fromPartition(YT_PARTITION);
  try {
    await ytSession.clearStorageData({
      storages: ["cookies", "localstorage", "indexdb", "serviceworkers", "cachestorage"],
    });
    await ytSession.clearCache();
    return { ok: true };
  } catch (err) {
    console.error("[ClearView] session reset failed:", err.message);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("adblock:get", () => adBlockEnabled);

ipcMain.handle("adblock:set", (_event, enabled) => {
  adBlockEnabled = !!enabled;
  console.log("[ClearView] network ad blocking:", adBlockEnabled ? "on" : "off");
  return adBlockEnabled;
});

// ---------------------------------------------------------------------------
// Window creation
// ---------------------------------------------------------------------------

function createWindow() {
  const ytSession = session.fromPartition(YT_PARTITION);

  applyAdBlocking(session.defaultSession);
  applyAdBlocking(ytSession);

  // Desktop user-agent for the YouTube partition. The version is taken from
  // the Chromium we are actually running on, never hardcoded: the client-hint
  // headers (Sec-CH-UA) are generated from the real engine and cannot be
  // overridden here, so a pinned "Chrome/131" string on a Chromium 134 build
  // announces a UA that disagrees with its own hints -- a fingerprint
  // mismatch no real browser produces.
  const chromeVersion = process.versions.chrome || "134.0.0.0";
  ytSession.setUserAgent(
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) " +
      "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/" +
      chromeVersion +
      " Safari/537.36"
  );

  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    title: "ClearView",
    icon: path.join(__dirname, "assets", "icon.ico"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
    },
    autoHideMenuBar: true,
  });

  // Ensure the webview gets the correct absolute preload path.
  //
  // This MUST be `webPreferences.preload` (an absolute file path). `preloadURL`
  // is not a recognised option in current Electron -- setting it is a silent
  // no-op, which meant the webview preload never ran at all and none of the
  // player-response ad pruning was ever applied.
  win.webContents.on("will-attach-webview", (_event, webPreferences, _params) => {
    // Drop anything set via the HTML attribute (relative paths don't resolve)
    delete webPreferences.preloadURL;
    webPreferences.preload = WEBVIEW_PRELOAD;
  });

  // Security: constrain popup windows from the webview
  win.webContents.on("did-attach-webview", (_event, wvContents) => {
    // While a webview has keyboard focus, the host page never receives
    // keydown. Relay F11/Escape so video mode can still be toggled while
    // watching. Forward-only: don't preventDefault, the video player keeps
    // its own handling (e.g. Esc leaving its native fullscreen).
    wvContents.on("before-input-event", (_e, input) => {
      if (input.type !== "keyDown") return;
      if (input.key === "F11" || input.key === "Escape" || input.key === "F9") {
        win.webContents.send("video-mode:key", input.key);
      }
    });

    wvContents.setWindowOpenHandler(({ url }) => {
      // Allow YouTube links (Google sign-in popups are denied -- OAuth
      // cannot work in embedded Chromium, so the button is hidden too)
      if (url.includes("youtube.com") || url.includes("youtu.be")) {
        return { action: "allow" };
      }
      return { action: "deny" };
    });
  });

  win.loadFile("index.html");
  return win;
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

// Someone double-clicked the launcher again: surface the window we already
// have instead of letting a second copy fight over the profile.
app.on("second-instance", () => {
  const [win] = BrowserWindow.getAllWindows();
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  if (!fs.existsSync(WEBVIEW_PRELOAD)) {
    console.error("[ClearView] missing webview preload:", WEBVIEW_PRELOAD);
  }
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
