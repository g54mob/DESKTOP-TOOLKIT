const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  shell,
  clipboard,
  nativeImage,
} = require("electron");
const path = require("path");
const os = require("os");
const fs = require("fs");
const fsp = require("fs/promises");
const crypto = require("crypto");
const chokidar = require("chokidar");

const {
  inspectAsset, kindFor, GLTF_EXTS, walk, inspectAll, SKIP_DIRS, MAX_DEPTH, MAX_FILES,
  MESH_EXTS, IMAGE_EXTS, AUDIO_EXTS, FONT_EXTS,
} = require("./inspect.js");
const { exportForUnity } = require("./glb-export.js");
const objFormat = require("./obj.js");
const fbxFormat = require("./fbx.js");
const fontFormat = require("./font.js");

// Regenerate the binary assets on every dev launch, so a fresh copy of the
// project (which never carries binaries through the pack.js bundle) has a
// proper taskbar icon, logo and cursor set the moment `npx electron .` runs.
// Packaged builds skip this: prebuild wrote them into app.asar, and assets/
// there is read-only.
if (!app.isPackaged) {
  try {
    fs.rmSync(path.join(__dirname, "assets"), { recursive: true, force: true });
    require("./generate-icon.js");
  } catch (err) {
    console.error("[AssetViewer] asset generation failed:", err.message);
  }
}

// The palette the preloads synchronously ask for at startup (theme-bootstrap.js
// applies it before first paint). Read from disk on every launch, so an edit
// to theme.json plus a relaunch is the whole theming workflow -- dark only.
ipcMain.on("get-theme", (e) => {
  try {
    e.returnValue = JSON.parse(fs.readFileSync(path.join(__dirname, "theme.json"), "utf8"));
  } catch {
    e.returnValue = { dark: {} };
  }
});

// ---------------------------------------------------------------------------
// Storage
//
// Thumbnails, waveform peaks and window state are RUNTIME data, so in a
// packaged build they must live in the per-user folder: __dirname is inside
// app.asar, a read-only virtual filesystem, and writing there throws. In dev
// they sit next to the project so they travel with the source bundle.
// ---------------------------------------------------------------------------

const DATA_DIR = app.isPackaged ? app.getPath("userData") : __dirname;
const CACHE_DIR = path.join(DATA_DIR, "cache");
const THUMB_DIR = path.join(CACHE_DIR, "thumbs");
const PEAK_DIR = path.join(CACHE_DIR, "peaks");
const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");

// The demo corpus that ships next to the source. It is READ ONLY as far as
// this app is concerned, so it may live under __dirname even when packaged.
// It is also optional: samples/ is gitignored and never travels in the pack.js
// bundle, so a fresh copy of the project has no samples at all and the app
// must open to a useful empty state rather than an error.
const SAMPLES_DIR = path.join(__dirname, "samples");

for (const dir of [CACHE_DIR, THUMB_DIR, PEAK_DIR]) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    console.error("[AssetViewer] could not create " + dir + ":", err.message);
  }
}

// SKIP_DIRS / MAX_DEPTH / MAX_FILES, walk() and inspectAll() live in
// inspect.js so the asset-report.js batch mode scans exactly like the library.

let mainWindow = null;
let watcher = null;
// The renderer may only read bytes from inside the folder the user opened.
// Without this a compromised renderer could ask for any file on disk.
let currentRoot = null;

// -- Settings ----------------------------------------------------------------

// Memory is the source of truth, NOT the file. Re-reading the file on every
// save loses updates: window resize/move fire in bursts, and a save that read
// the file before an earlier queued write landed would happily write the stale
// value back on top of it. That is how an open folder gets forgotten between
// one drag of the window edge and the next.
let settingsCache = null;

function loadSettings() {
  if (settingsCache) return settingsCache;
  try {
    settingsCache = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")) || {};
  } catch (_) {
    settingsCache = {};
  }
  return settingsCache;
}

let settingsChain = Promise.resolve();
function flushSettings() {
  const snapshot = JSON.stringify(loadSettings(), null, 2);
  settingsChain = settingsChain
    .then(() => fsp.writeFile(SETTINGS_FILE, snapshot, "utf8"))
    .catch((err) => console.error("[AssetViewer] settings write failed:", err.message));
  return settingsChain;
}

function saveSettings(patch) {
  Object.assign(loadSettings(), patch);
  return flushSettings();
}

// Bounds change continuously while dragging; coalesce them so one resize does
// not queue a hundred writes.
let boundsTimer = null;
function saveBoundsSoon(bounds) {
  Object.assign(loadSettings(), { bounds });
  if (boundsTimer) clearTimeout(boundsTimer);
  boundsTimer = setTimeout(() => {
    boundsTimer = null;
    flushSettings();
  }, 400);
}

// -- Scanning ----------------------------------------------------------------

function isDir(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch (_) {
    return false;
  }
}

// -- Recent folders (the home page) ------------------------------------------
//
// The app opens on a home page listing the folders opened before, instead of
// re-opening the last one: a large tree (a whole Unity project) should be a
// choice, not a launch-time cost. Main owns the list -- it is written from a
// SUCCESSFUL scan only, so every entry is a folder that really was opened,
// and app:set-settings refuses to let the renderer write it.

const RECENT_MAX = 12;

function storedRecents() {
  const s = loadSettings();
  if (Array.isArray(s.recentFolders)) {
    return s.recentFolders.filter((r) => r && typeof r.path === "string" && r.path);
  }
  // Never written yet: seed from the single lastFolder older versions kept,
  // so an upgrade does not open on an empty history. Once the list exists
  // (even empty, after Clear or forgetting every row) this never runs again.
  if (typeof s.lastFolder === "string" && s.lastFolder && path.resolve(s.lastFolder) !== SAMPLES_DIR) {
    return [{ path: s.lastFolder, name: path.basename(s.lastFolder) || s.lastFolder, ts: 0 }];
  }
  return [];
}

function rememberFolder(root, assets, truncated) {
  // The bundled samples have their own tile on the home page.
  if (root === SAMPLES_DIR) return;
  const counts = { mesh: 0, image: 0, audio: 0, font: 0 };
  for (const a of assets) if (counts[a.kind] !== undefined) counts[a.kind]++;
  const entry = {
    path: root,
    name: path.basename(root) || root,
    ts: Date.now(),
    counts,
    total: assets.length,
    truncated: !!truncated,
  };
  const known = storedRecents();
  const rest = known.filter((r) => r.path.toLowerCase() !== root.toLowerCase());
  // A folder that held nothing is not worth a row -- unless it already has
  // one, in which case the row is updated to say it is empty now.
  if (!assets.length && rest.length === known.length) return;
  return [entry].concat(rest).slice(0, RECENT_MAX);
}

async function dirExists(target) {
  try {
    return (await fsp.stat(target)).isDirectory();
  } catch (_) {
    return false;
  }
}

function isInsideRoot(target) {
  if (!currentRoot) return false;
  const rel = path.relative(currentRoot, path.resolve(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

// Bumped whenever the thumbnail renderer's look changes: the cache is keyed by
// content, so without a version in the key a folder would keep serving
// thumbnails drawn by the previous version of the renderer forever.
const CACHE_VERSION = "v6";

function cacheKey(assetPath, mtimeMs, size) {
  return crypto
    .createHash("sha1")
    .update(CACHE_VERSION + "|" + assetPath + "|" + mtimeMs + "|" + size)
    .digest("hex");
}

// -- Watching ----------------------------------------------------------------

function stopWatching() {
  if (watcher) {
    watcher.close().catch(() => {});
    watcher = null;
  }
}

function startWatching(dir) {
  stopWatching();
  // Only the tree shape is watched here; the renderer decides what to re-read.
  watcher = chokidar.watch(dir, {
    ignored: (p) => SKIP_DIRS.has(path.basename(p)),
    ignoreInitial: true,
    depth: MAX_DEPTH,
    awaitWriteFinish: { stabilityThreshold: 400, pollInterval: 100 },
  });

  let pending = null;
  const nudge = () => {
    if (pending) clearTimeout(pending);
    // Re-exports often land as a burst of writes; collapse them into one
    // refresh so the grid does not thrash.
    pending = setTimeout(() => {
      pending = null;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("assets:changed");
      }
    }, 500);
  };

  watcher.on("add", nudge).on("unlink", nudge).on("change", nudge);
  watcher.on("error", (err) =>
    console.error("[AssetViewer] watcher error:", err && err.message)
  );
}

// -- IPC: the narrow surface the renderer is allowed to use ------------------
//
// Everything filesystem-shaped lives behind these handlers. The renderer never
// sees a path it did not get from listAssets, never builds a file:// URL, and
// never touches fs -- which is what lets the same renderer run against an HTTP
// backend later without changing a line of view code.

ipcMain.handle("assets:pick-folder", async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Choose an asset folder",
    properties: ["openDirectory"],
    defaultPath: loadSettings().lastFolder || undefined,
  });
  if (result.canceled || !result.filePaths.length) return null;
  return result.filePaths[0];
});

ipcMain.handle("assets:list", async (_evt, dir) => {
  if (typeof dir !== "string" || !dir) return { ok: false, error: "no folder given" };
  const root = path.resolve(dir);
  let stat;
  try {
    stat = await fsp.stat(root);
  } catch (err) {
    return { ok: false, error: err.message };
  }
  if (!stat.isDirectory()) return { ok: false, error: "not a folder" };

  currentRoot = root;
  const files = [];
  await walk(root, 0, files);
  const assets = await inspectAll(files);
  for (const a of assets) {
    a.rel = path.relative(root, a.path).split(path.sep).join("/");
    a.key = cacheKey(a.path, a.mtimeMs || 0, a.size || 0);
  }
  assets.sort((a, b) => a.rel.localeCompare(b.rel, undefined, { numeric: true }));

  const truncated = files.length >= MAX_FILES;
  const recentFolders = rememberFolder(root, assets, truncated);
  saveSettings(recentFolders ? { lastFolder: root, recentFolders } : { lastFolder: root });
  startWatching(root);

  return { ok: true, root, assets, truncated };
});

ipcMain.handle("assets:read-bytes", async (_evt, assetPath) => {
  if (typeof assetPath !== "string" || !isInsideRoot(assetPath)) {
    throw new Error("refused: path outside the open folder");
  }
  const buf = await fsp.readFile(assetPath);
  // Transferred as a Uint8Array; the renderer wraps it in a Blob so no URL is
  // ever built from these filenames (they contain dots and spaces).
  return new Uint8Array(buf);
});

/**
 * Geometry for a format Babylon cannot load: .obj and .fbx, parsed here and
 * handed over as typed arrays.
 *
 * Parsing in the MAIN process rather than the renderer is deliberate:
 *
 *   - The FBX reader needs zlib to inflate its arrays, which the renderer
 *     only has asynchronously and awkwardly.
 *   - An OBJ names its .mtl in its own contents, so reading materials means
 *     opening a second file chosen by the first -- a filesystem decision, and
 *     the renderer is never given one. The path is checked against the open
 *     folder here, exactly like every other read.
 *   - It is the same code the library scan already uses, so the numbers in
 *     the HUD and the geometry on screen cannot disagree.
 */
ipcMain.handle("assets:read-mesh", async (_evt, assetPath) => {
  if (typeof assetPath !== "string" || !isInsideRoot(assetPath)) {
    throw new Error("refused: path outside the open folder");
  }
  const ext = path.extname(assetPath).toLowerCase();
  if (ext === ".obj") {
    return objFormat.read(assetPath, (mtlPath) => isInsideRoot(mtlPath));
  }
  if (ext === ".fbx") {
    return fbxFormat.read(await fsp.readFile(assetPath));
  }
  throw new Error("refused: " + ext + " is not read as geometry here");
});

ipcMain.handle("assets:reveal", async (_evt, assetPath) => {
  if (!isInsideRoot(assetPath)) return false;
  shell.showItemInFolder(assetPath);
  return true;
});

ipcMain.handle("assets:copy-path", async (_evt, assetPath) => {
  if (!isInsideRoot(assetPath)) return false;
  clipboard.writeText(assetPath);
  return true;
});

/**
 * Every table of one font, for the font you click. The scan skips the tables
 * of a WOFF2 over font.js's budget (they sit behind one Brotli stream); this
 * is where they are read, the way an FBX is measured on load.
 */
ipcMain.handle("assets:read-font", async (_evt, assetPath) => {
  if (typeof assetPath !== "string" || !isInsideRoot(assetPath)) {
    throw new Error("refused: path outside the open folder");
  }
  const stat = await fsp.stat(assetPath);
  return fontFormat.scan(assetPath, stat.size, true);
});

// -- Drag out ------------------------------------------------------------------
//
// A card dragged out of the library becomes a real file drop on whatever is
// under the cursor -- an Explorer folder, the Unity Project window, a DCC.
// What arrives is what Unity wants, decided HERE rather than by the renderer:
//
//   .glb / .gltf   exported to OBJ + MTL with the default Unity settings
//                  (pivot kept, dead attributes stripped, scale 1 -- the same
//                  as "Export to Unity - keep pivot") into a temp folder, and
//                  those two files are dropped
//   .obj           the file itself, plus the .mtl it names if that is present
//   .fbx           the file itself: Unity imports FBX natively, and the
//                  exporter only rebuilds glTF
//   audio, texture,
//   font           the file itself, byte for byte
//
// Electron starts the OS drag with COPY | LINK only (never MOVE), so dropping
// on an Explorer folder copies; a library file can never be moved out of the
// folder by a drag. The exported OBJ lives under the OS temp directory -- not
// next to the app, which is read-only once packaged -- and is keyed by the
// source's content key, so a second drag of an unchanged asset reuses it.

const DRAG_ROOT = path.join(os.tmpdir(), "AssetViewer-drag");
// One folder per running copy, so a second window never deletes the files the
// first one is in the middle of dropping.
const DRAG_DIR = path.join(DRAG_ROOT, String(process.pid));
const DRAG_ICON_MAX = 512 * 1024;
const dragJobs = new Map();

// Earlier sessions' exports, swept at start rather than at quit (a drop target
// may still be copying when the app closes) and only once they are a day old.
try {
  for (const name of fs.readdirSync(DRAG_ROOT)) {
    const dir = path.join(DRAG_ROOT, name);
    if (Date.now() - fs.statSync(dir).mtimeMs > 24 * 3600 * 1000) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
} catch (_) {
  /* nothing there yet, or in use -- harmless */
}

/** The .mtl an .obj names, when it exists inside the open folder. */
async function objCompanions(objPath) {
  const fh = await fsp.open(objPath, "r");
  try {
    const head = Buffer.alloc(65536);
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    const m = /^mtllib[ \t]+(.+?)[ \t]*$/m.exec(head.toString("utf8", 0, bytesRead));
    if (!m) return [];
    const mtl = path.resolve(path.dirname(objPath), m[1]);
    return isInsideRoot(mtl) && fs.existsSync(mtl) ? [mtl] : [];
  } finally {
    await fh.close();
  }
}

/** Files to drop for one asset: { files, converted }. */
async function dragFilesFor(assetPath) {
  const ext = path.extname(assetPath).toLowerCase();
  if (ext === ".obj") return { files: [assetPath].concat(await objCompanions(assetPath)), converted: false };
  if (!GLTF_EXTS.includes(ext)) return { files: [assetPath], converted: false };

  const stat = await fsp.stat(assetPath);
  const key = cacheKey(assetPath, stat.mtimeMs, stat.size);
  const cached = dragJobs.get(key);
  if (cached) {
    const files = await cached.catch(() => null);
    // A drop target that took the file away (a move into a Unity project on
    // the same drive) leaves a stale entry; rebuild rather than drop nothing.
    if (files && files.every((f) => fs.existsSync(f))) return { files, converted: true };
    dragJobs.delete(key);
  }
  const job = (async () => {
    const dir = path.join(DRAG_DIR, key.slice(0, 16));
    await fsp.mkdir(dir, { recursive: true });
    const dest = path.join(dir, safeStem(path.basename(assetPath)) + ".obj");
    const info = await exportForUnity(assetPath, dest, { pivot: "keep", strip: true, scale: 1 });
    return info.written;
  })();
  dragJobs.set(key, job);
  job.catch(() => dragJobs.delete(key));
  return { files: await job, converted: true };
}

function dragIcon(dataUrl) {
  const prefix = "data:image/png;base64,";
  if (typeof dataUrl === "string" && dataUrl.startsWith(prefix) && dataUrl.length < DRAG_ICON_MAX) {
    const img = nativeImage.createFromDataURL(dataUrl);
    if (!img.isEmpty()) return img.resize({ width: 72, height: 72, quality: "best" });
  }
  return nativeImage.createFromPath(path.join(__dirname, "assets", "icon-64.png"));
}

/** Warm the temp OBJ before the drag gesture, so the drop is instant. */
ipcMain.handle("drag:prepare", async (_evt, assetPath) => {
  if (typeof assetPath !== "string" || !isInsideRoot(assetPath)) {
    throw new Error("refused: path outside the open folder");
  }
  const { files, converted } = await dragFilesFor(assetPath);
  const sizes = await Promise.all(files.map((f) => fsp.stat(f).then((s) => s.size)));
  return { files: files.map((f) => path.basename(f)), sizes, converted };
});

/**
 * Start the OS drag. Resolves when the drop (or cancel) is over, because
 * startDrag runs the native drag loop.
 */
ipcMain.handle("drag:start", async (evt, { assetPath, icon }) => {
  if (typeof assetPath !== "string" || !isInsideRoot(assetPath)) {
    throw new Error("refused: path outside the open folder");
  }
  const started = Date.now();
  const { files, converted } = await dragFilesFor(assetPath);
  evt.sender.startDrag(files.length === 1
    ? { file: files[0], icon: dragIcon(icon) }
    : { files, icon: dragIcon(icon) });
  return { files: files.map((f) => path.basename(f)), converted, prepMs: Date.now() - started };
});

/** Strip a display name down to something safe to hand to the filesystem. */
function safeStem(name) {
  return String(name || "asset")
    .replace(/^\.+/, "")
    .replace(/\.(glb|gltf)$/i, "")
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .slice(0, 96) || "asset";
}

/**
 * The exporter bakes transforms by walking a glTF document (see
 * glb-export.js), so it can only re-export glTF sources. An .obj or .fbx is
 * viewable and measurable here, but exporting one would mean a second
 * transform-baking implementation per format -- so it is refused out loud
 * rather than half-done.
 */
function assertExportable(assetPath) {
  const ext = path.extname(assetPath).toLowerCase();
  if (!GLTF_EXTS.includes(ext)) {
    throw new Error(
      "Export for Unity reads glTF only. " + ext.toUpperCase().slice(1) +
      " files can be viewed and measured, but not re-exported."
    );
  }
}

ipcMain.handle("assets:export-unity", async (_evt, { assetPath, pivot, strip, scale, format }) => {
  if (typeof assetPath !== "string" || !isInsideRoot(assetPath)) {
    throw new Error("refused: path outside the open folder");
  }
  assertExportable(assetPath);
  const wantGlb = format === "glb";
  const base = safeStem(path.basename(assetPath));
  const result = await dialog.showSaveDialog(mainWindow, {
    title: "Export for Unity",
    defaultPath: path.join(
      loadSettings().lastExportDir || path.dirname(assetPath),
      base + "_unity." + (wantGlb ? "glb" : "obj")
    ),
    // OBJ first: Unity 6 imports it natively and 1:1. GLB is offered second
    // for projects that already have glTFast or UnityGLTF installed, since
    // Unity has no built-in glTF importer.
    filters: wantGlb
      ? [
          { name: "glTF binary - needs glTFast/UnityGLTF", extensions: ["glb"] },
          { name: "Wavefront OBJ - Unity native", extensions: ["obj"] },
        ]
      : [
          { name: "Wavefront OBJ - Unity native", extensions: ["obj"] },
          { name: "glTF binary - needs glTFast/UnityGLTF", extensions: ["glb"] },
        ],
  });
  if (result.canceled || !result.filePath) return null;

  const info = await exportForUnity(assetPath, result.filePath, {
    pivot: pivot || "keep",
    strip: strip !== false,
    scale: scale,
  });
  saveSettings({ lastExportDir: path.dirname(result.filePath) });
  return info;
});

/**
 * Batch export: one folder pick, then every requested mesh is written with the
 * same options. Progress is streamed so a 40-asset run does not look hung, and
 * a single failure never aborts the rest -- the caller gets a per-asset report.
 */
ipcMain.handle("assets:export-batch", async (_evt, { paths, pivot, strip, scale, format }) => {
  if (!Array.isArray(paths) || !paths.length) return null;
  for (const p of paths) {
    if (typeof p !== "string" || !isInsideRoot(p)) {
      throw new Error("refused: path outside the open folder");
    }
    assertExportable(p);
  }

  const picked = await dialog.showOpenDialog(mainWindow, {
    title: "Choose a destination folder for " + paths.length + " asset(s)",
    properties: ["openDirectory", "createDirectory"],
    defaultPath: loadSettings().lastExportDir || undefined,
  });
  if (picked.canceled || !picked.filePaths.length) return null;
  const destDir = picked.filePaths[0];

  const ext = format === "glb" ? ".glb" : ".obj";
  const results = [];
  for (let i = 0; i < paths.length; i++) {
    const src = paths[i];
    const dest = path.join(destDir, safeStem(path.basename(src)) + "_unity" + ext);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("export:progress", {
        index: i,
        total: paths.length,
        name: path.basename(src),
      });
    }
    try {
      const info = await exportForUnity(src, dest, {
        pivot: pivot || "keep",
        strip: strip !== false,
        scale: scale,
      });
      results.push({ ok: true, src, destPath: info.destPath, triangles: info.triangles, outBytes: info.outBytes });
    } catch (err) {
      results.push({ ok: false, src, error: err.message });
    }
  }
  saveSettings({ lastExportDir: destDir });
  return { destDir, results };
});

/** Write a viewport capture or contact sheet. Only PNG data URLs are accepted. */
ipcMain.handle("assets:save-image", async (_evt, { dataUrl, suggestName }) => {
  const prefix = "data:image/png;base64,";
  if (typeof dataUrl !== "string" || !dataUrl.startsWith(prefix)) {
    throw new Error("refused: not a PNG data URL");
  }
  const result = await dialog.showSaveDialog(mainWindow, {
    title: "Save image",
    defaultPath: path.join(
      loadSettings().lastImageDir || app.getPath("pictures"),
      safeStem(suggestName) + ".png"
    ),
    filters: [{ name: "PNG image", extensions: ["png"] }],
  });
  if (result.canceled || !result.filePath) return null;

  const buf = Buffer.from(dataUrl.slice(prefix.length), "base64");
  await fsp.writeFile(result.filePath, buf);
  saveSettings({ lastImageDir: path.dirname(result.filePath) });
  return { destPath: result.filePath, bytes: buf.length };
});

/**
 * Write raw bytes the renderer produced -- today that is a WAV cropped out of
 * the waveform selection.
 *
 * Deliberately NOT a general "write this file there": the renderer hands over
 * bytes and a suggested name, the user picks the destination in a native
 * dialog, and the only extension this will write is one of the formats listed
 * below. A renderer bug therefore cannot choose a path or a file type.
 */
const SAVE_BYTES_KINDS = {
  wav: { title: "Save audio", name: "WAV audio", ext: "wav", dir: "lastAudioDir", base: "music" },
  png: { title: "Save image", name: "PNG image", ext: "png", dir: "lastImageDir", base: "pictures" },
};
const SAVE_BYTES_MAX = 512 * 1024 * 1024;

/**
 * The standing destination for audio crops, if the user has set one.
 *
 * Kept as a setting rather than asked for every time, because cropping is
 * something you do ten times in a row into the same folder. Validated on
 * every use: a folder on a drive that is no longer there must fall back to
 * asking, not fail the write.
 */
function resolveCropDir() {
  const dir = loadSettings().cropDir;
  return typeof dir === "string" && dir && isDir(dir) ? dir : null;
}

/**
 * A free filename in `dir`.
 *
 * Crop names carry their time range, so the same range cropped twice would
 * otherwise overwrite the first file silently -- which is the one outcome an
 * asset tool must never produce.
 */
async function freeDestination(dir, stem, ext) {
  for (let n = 0; n < 1000; n++) {
    const candidate = path.join(dir, stem + (n ? "_" + n : "") + "." + ext);
    try {
      await fsp.access(candidate);
    } catch (_) {
      return candidate;                       // does not exist: take it
    }
  }
  throw new Error("could not find a free filename in " + dir);
}

ipcMain.handle("assets:save-bytes", async (_evt, { bytes, suggestName, kind, useStoredDir }) => {
  const spec = SAVE_BYTES_KINDS[kind];
  if (!spec) throw new Error("refused: unknown file kind");
  const buf = Buffer.from(bytes || []);
  if (!buf.length) throw new Error("refused: no bytes");
  if (buf.length > SAVE_BYTES_MAX) throw new Error("refused: over the 512 MB write cap");

  // The renderer asks to use "the stored folder"; it never names a path. Main
  // resolves which folder that is, so the write target is always one the user
  // chose in a native dialog (or one inside the open asset folder -- see the
  // cropDir guard in app:set-settings).
  const storedDir = useStoredDir && kind === "wav" ? resolveCropDir() : null;
  if (storedDir) {
    const destPath = await freeDestination(storedDir, safeStem(suggestName), spec.ext);
    await fsp.writeFile(destPath, buf);
    return { destPath, bytes: buf.length, viaDialog: false, dir: storedDir };
  }

  const result = await dialog.showSaveDialog(mainWindow, {
    title: spec.title,
    defaultPath: path.join(
      loadSettings()[spec.dir] || app.getPath(spec.base),
      safeStem(suggestName) + "." + spec.ext
    ),
    filters: [{ name: spec.name, extensions: [spec.ext] }],
  });
  if (result.canceled || !result.filePath) return null;

  await fsp.writeFile(result.filePath, buf);
  saveSettings({ [spec.dir]: path.dirname(result.filePath) });
  return { destPath: result.filePath, bytes: buf.length, viaDialog: true };
});

/** Choose the standing crop destination. A native picker, so any folder goes. */
ipcMain.handle("audio:pick-crop-dir", async () => {
  const current = resolveCropDir();
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Choose where audio crops are written",
    properties: ["openDirectory", "createDirectory"],
    defaultPath: current || currentRoot || undefined,
  });
  if (result.canceled || !result.filePaths.length) return { dir: current };
  await saveSettings({ cropDir: result.filePaths[0] });
  return { dir: result.filePaths[0] };
});

/** Back to asking every time. */
ipcMain.handle("audio:clear-crop-dir", async () => {
  await saveSettings({ cropDir: null });
  return { dir: null };
});

/** Write the library report. The extension the user picks selects the writer. */
ipcMain.handle("assets:save-text", async (_evt, { text, suggestName, kind }) => {
  if (typeof text !== "string") throw new Error("refused: no text");
  const isJson = kind === "json";
  const result = await dialog.showSaveDialog(mainWindow, {
    title: "Save report",
    defaultPath: path.join(
      loadSettings().lastReportDir || app.getPath("documents"),
      safeStem(suggestName) + (isJson ? ".json" : ".csv")
    ),
    filters: isJson
      ? [{ name: "JSON", extensions: ["json"] }]
      : [{ name: "CSV spreadsheet", extensions: ["csv"] }],
  });
  if (result.canceled || !result.filePath) return null;
  await fsp.writeFile(result.filePath, text, "utf8");
  saveSettings({ lastReportDir: path.dirname(result.filePath) });
  return { destPath: result.filePath, bytes: Buffer.byteLength(text) };
});

ipcMain.handle("cache:get-thumb", async (_evt, key) => {
  if (!/^[a-f0-9]{40}$/.test(String(key))) return null;
  try {
    return await fsp.readFile(path.join(THUMB_DIR, key + ".txt"), "utf8");
  } catch (_) {
    return null;
  }
});

/**
 * Every key that has a cached tile, from one directory listing. The renderer
 * used to ask get-thumb once per asset, in sequence, before it could render
 * anything; this answers "which are cached" in a single round trip.
 */
ipcMain.handle("cache:thumb-keys", async () => {
  try {
    const names = await fsp.readdir(THUMB_DIR);
    return names.filter((n) => /^[a-f0-9]{40}\.txt$/.test(n)).map((n) => n.slice(0, 40));
  } catch (_) {
    return [];
  }
});

ipcMain.handle("cache:put-thumb", async (_evt, { key, dataUrl }) => {
  if (!/^[a-f0-9]{40}$/.test(String(key))) return false;
  if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) return false;
  try {
    await fsp.writeFile(path.join(THUMB_DIR, key + ".txt"), dataUrl, "utf8");
    return true;
  } catch (_) {
    return false;
  }
});

ipcMain.handle("cache:get-peaks", async (_evt, key) => {
  if (!/^[a-f0-9]{40}$/.test(String(key))) return null;
  try {
    return JSON.parse(await fsp.readFile(path.join(PEAK_DIR, key + ".json"), "utf8"));
  } catch (_) {
    return null;
  }
});

ipcMain.handle("cache:put-peaks", async (_evt, { key, peaks }) => {
  if (!/^[a-f0-9]{40}$/.test(String(key))) return false;
  try {
    await fsp.writeFile(path.join(PEAK_DIR, key + ".json"), JSON.stringify(peaks), "utf8");
    return true;
  } catch (_) {
    return false;
  }
});

/**
 * How many assets the bundled samples hold. samples/ is gitignored and
 * regenerated by tools/make-sample-*.js, so a fresh copy can have the folder
 * with nothing in it -- and a Samples tile that opens an empty library is a
 * dead end. Only the file names are walked; nothing is inspected.
 */
async function samplesCount() {
  if (!isDir(SAMPLES_DIR)) return 0;
  const files = [];
  await walk(SAMPLES_DIR, 0, files);
  return files.length;
}

ipcMain.handle("app:folders", async () => ({
  samplesDir: isDir(SAMPLES_DIR) ? SAMPLES_DIR : null,
  samplesCount: await samplesCount(),
  // What the library lists, for the home page -- straight from the lists
  // kindFor() decides with, so the page cannot advertise a format it skips.
  kinds: { mesh: MESH_EXTS, image: IMAGE_EXTS, audio: AUDIO_EXTS, font: FONT_EXTS },
  scan: { skip: Array.from(SKIP_DIRS), maxFiles: MAX_FILES, maxDepth: MAX_DEPTH },
  // Validated here rather than trusted from settings.json: the folder may
  // have been deleted, or the project copied to another machine.
  cropDir: resolveCropDir(),
}));

/**
 * The home page's history, newest first. Each entry is checked against the
 * disk here (a drive that is gone, a folder deleted since), so the page can
 * say "not found" up front instead of failing when the row is clicked.
 */
async function recentList() {
  const list = storedRecents();
  const exists = await Promise.all(list.map((r) => dirExists(r.path)));
  return list.map((r, i) => Object.assign({}, r, {
    missing: !exists[i],
    open: !!currentRoot && r.path.toLowerCase() === currentRoot.toLowerCase(),
  }));
}

ipcMain.handle("app:recent-folders", () => recentList());

ipcMain.handle("app:forget-folder", async (_evt, dir) => {
  if (typeof dir !== "string" || !dir) return recentList();
  const key = dir.toLowerCase();
  await saveSettings({ recentFolders: storedRecents().filter((r) => r.path.toLowerCase() !== key) });
  return recentList();
});

ipcMain.handle("app:clear-recent", async () => {
  // lastFolder goes too: it is the folder picker's starting point, and a
  // cleared history should not keep pointing at the last place visited.
  await saveSettings({ recentFolders: [], lastFolder: null });
  return recentList();
});

ipcMain.handle("app:get-settings", async () => loadSettings());

/**
 * Settings are renderer-writable EXCEPT for the crop destination.
 *
 * cropDir is a write target. Every other write in this app goes to a path the
 * user picked in a native dialog, and letting the renderer store any path it
 * liked would quietly undo that. So a renderer-supplied cropDir is accepted
 * only when it is inside the open asset folder -- putting a crop next to the
 * clip it came from, which is a normal thing to want -- and anywhere else has
 * to come from audio:pick-crop-dir, which is a native picker.
 */
ipcMain.handle("app:set-settings", async (_evt, patch) => {
  const clean = Object.assign({}, patch || {});
  // Written by main from successful scans only (see rememberFolder).
  delete clean.recentFolders;
  if ("cropDir" in clean) {
    const dir = clean.cropDir;
    const allowed = dir === null ||
      (typeof dir === "string" && isDir(dir) && isInsideRoot(dir));
    if (!allowed) delete clean.cropDir;
  }
  await saveSettings(clean);
  return true;
});

ipcMain.handle("win:is-maximized", () => !!mainWindow && mainWindow.isMaximized());
ipcMain.on("win:minimize", () => mainWindow && mainWindow.minimize());
ipcMain.on("win:close", () => mainWindow && mainWindow.close());
ipcMain.on("win:toggle-maximize", () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});

// -- Window ------------------------------------------------------------------

function createWindow() {
  const saved = loadSettings().bounds || {};
  mainWindow = new BrowserWindow({
    width: saved.width || 1280,
    height: saved.height || 800,
    x: saved.x,
    y: saved.y,
    minWidth: 720,
    minHeight: 480,
    frame: false,
    title: "AssetViewer",
    icon: path.join(__dirname, "assets", "icon.ico"),
    backgroundColor: "#1c1c1c",
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
    autoHideMenuBar: true,
  });

  mainWindow.loadFile("index.html");
  mainWindow.once("ready-to-show", () => mainWindow.show());

  const persistBounds = () => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMaximized()) return;
    saveBoundsSoon(mainWindow.getNormalBounds());
  };
  mainWindow.on("resize", persistBounds);
  mainWindow.on("move", persistBounds);

  const sendMaximized = () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("win:maximized", mainWindow.isMaximized());
    }
  };
  mainWindow.on("maximize", sendMaximized);
  mainWindow.on("unmaximize", sendMaximized);

  mainWindow.on("closed", () => {
    mainWindow = null;
    stopWatching();
  });
}

app.whenReady().then(createWindow);

app.on("window-all-closed", () => {
  stopWatching();
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
