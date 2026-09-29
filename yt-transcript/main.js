const { app, BrowserWindow, ipcMain, dialog, clipboard, net } = require("electron");
const path = require("path");
const fs = require("fs/promises");
const fsSync = require("fs");
const { getTranscriptMarkdown } = require("./lib/transcript");

// Regenerate the icon assets on every dev launch so a fresh copy of the
// project always gets the proper taskbar icon the moment `npx electron .`
// runs. Packaged builds skip this -- the generator isn't shipped with them.
if (!app.isPackaged) {
  try {
    fsSync.rmSync(path.join(__dirname, "assets"), { recursive: true, force: true });
    require("./generate-icon.js");
  } catch (err) {
    console.error("[yt-transcript] icon generation failed:", err.message);
  }
}

function sanitizeFileName(name) {
  const cleaned = (name || "transcript").replace(/[\\/:*?"<>|]+/g, " ").trim();
  return cleaned.slice(0, 80) || "transcript";
}

function createWindow() {
  const win = new BrowserWindow({
    width: 900,
    height: 760,
    minWidth: 640,
    minHeight: 480,
    title: "YT Transcript",
    icon: path.join(__dirname, "assets", "icon.ico"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
    autoHideMenuBar: true,
  });

  win.loadFile("index.html");
  return win;
}

// ---------------------------------------------------------------------------
// IPC handlers
// ---------------------------------------------------------------------------

ipcMain.handle("transcript:fetch", async (_event, url) => {
  try {
    // Use Electron's net.fetch (Chromium's network stack) rather than Node's
    // built-in fetch so the app respects the OS proxy/certificate settings
    // (important on corporate networks with TLS-inspecting proxies).
    const result = await getTranscriptMarkdown(url, { fetchImpl: net.fetch });
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});

ipcMain.handle("clipboard:copy", (_event, text) => {
  clipboard.writeText(text || "");
  return { ok: true };
});

ipcMain.handle("file:save", async (_event, { suggestedName, content }) => {
  const win = BrowserWindow.getFocusedWindow();
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: "Save Transcript",
    defaultPath: `${sanitizeFileName(suggestedName)}.md`,
    filters: [{ name: "Markdown", extensions: ["md"] }],
  });

  if (canceled || !filePath) return { ok: false, canceled: true };

  await fs.writeFile(filePath, content, "utf8");
  return { ok: true, filePath };
});

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
