const {
  app,
  BrowserWindow,
  ipcMain,
  clipboard,
  shell,
  dialog,
  nativeImage,
} = require("electron");
const path = require("path");
const fs = require("fs");
const fsp = require("fs/promises");
const { pathToFileURL } = require("url");

// Regenerate the icon assets on every dev launch. This way a fresh copy of
// the project (e.g. without the assets/ folder) always gets the proper
// taskbar icon the moment `npx electron .` runs. Packaged builds skip this --
// the generator isn't shipped and the icon is baked into the exe.
if (!app.isPackaged) {
  try {
    fs.rmSync(path.join(__dirname, "assets"), { recursive: true, force: true });
    require("./generate-icon.js");
  } catch (err) {
    console.error("[NoteStash] icon generation failed:", err.message);
  }
}

// ---------------------------------------------------------------------------
// Note storage
//
// A PROFILE is just a folder named "history" somewhere on disk. Every note is
// one file inside the active profile's folder:
//   text  note -> <profile>/<name>.<text ext>
//   image note -> <profile>/<name>.<image ext>
// Sidebar order lives in <profile>/index.json (the only non-note file there).
// The default profile is the history/ folder in the DATA DIR, and the profile
// registry (list + last-active) lives in profiles.json there too, so the app
// reopens on whichever profile was active when it last exited.
// The data dir is the project folder in dev (so notes travel with pack.js)
// and the writable per-user folder when packaged -- __dirname inside an
// app.asar is a read-only virtual filesystem, so writing there crashes.
// ---------------------------------------------------------------------------

const DATA_DIR = app.isPackaged ? app.getPath("userData") : __dirname;
const DEFAULT_HISTORY_DIR = path.join(DATA_DIR, "history");
const PROFILES_FILE = path.join(DATA_DIR, "profiles.json");

// Extensions recognised when scanning a profile folder. New notes are always
// created as .txt / .png; the wider lists exist so files dropped into a
// history folder by hand (or by another tool) show up and stay editable.
const TEXT_EXTS = [
  ".txt", ".md", ".log", ".json", ".csv", ".tsv", ".xml", ".yaml", ".yml",
  ".ini", ".cfg", ".html", ".css", ".js", ".ts", ".py", ".sql", ".sh",
  ".bat", ".ps1",
];
const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".ico", ".svg"];

const TYPE_BY_EXT = {};
for (const ext of TEXT_EXTS) TYPE_BY_EXT[ext] = "text";
for (const ext of IMAGE_EXTS) TYPE_BY_EXT[ext] = "image";

// Extension used when CREATING a note of each type.
const CREATE_EXT = { text: ".txt", image: ".png" };

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
};

// -- Profile registry ----------------------------------------------------------

let profileRegistry = null; // { profiles: [{id, label, path}], active: id }

// A profile is usable when its folder exists -- or at least its parent does,
// so a profile picked on a drive that went away is flagged instead of being
// silently created somewhere unexpected.
function reachable(p) {
  return fs.existsSync(p.path) || fs.existsSync(path.dirname(p.path));
}

function loadProfiles() {
  if (profileRegistry) return profileRegistry;
  try {
    const parsed = JSON.parse(fs.readFileSync(PROFILES_FILE, "utf8"));
    if (parsed && Array.isArray(parsed.profiles) && typeof parsed.active === "string") {
      profileRegistry = parsed;
    }
  } catch (_) {
    /* missing or corrupt registry -- rebuilt below */
  }
  if (!profileRegistry) {
    profileRegistry = { profiles: [], active: "default" };
  }
  // Entries without a string id/path are registry debris, not profiles.
  profileRegistry.profiles = profileRegistry.profiles.filter(
    (p) => p && typeof p.id === "string" && typeof p.path === "string"
  );
  // The default profile always means THIS machine's history dir: the registry
  // file travels between machines (pack.js) and absolute paths do not.
  const defaultProfile = profileRegistry.profiles.find((p) => p.id === "default");
  if (defaultProfile) {
    defaultProfile.path = DEFAULT_HISTORY_DIR;
  } else {
    profileRegistry.profiles.unshift({
      id: "default",
      label: "default",
      path: DEFAULT_HISTORY_DIR,
    });
  }
  if (!profileRegistry.profiles.some((p) => p.id === profileRegistry.active)) {
    profileRegistry.active = "default";
  }
  // Booting onto a profile whose folder is gone (e.g. a registry written on
  // another machine) would make every list call fail -- fall back to default
  // in memory only, without touching the file.
  const active = profileRegistry.profiles.find((p) => p.id === profileRegistry.active);
  if (active && !reachable(active)) {
    profileRegistry.active = "default";
  }
  return profileRegistry;
}

let profilesWriteChain = Promise.resolve();
function saveProfiles() {
  const snapshot = JSON.stringify(profileRegistry, null, 2);
  profilesWriteChain = profilesWriteChain
    .then(() => fsp.writeFile(PROFILES_FILE, snapshot, "utf8"))
    .catch((err) => console.error("[NoteStash] profiles write failed:", err.message));
  return profilesWriteChain;
}

function activeProfile() {
  const reg = loadProfiles();
  return reg.profiles.find((p) => p.id === reg.active) || reg.profiles[0];
}

function historyDir() {
  return activeProfile().path;
}

function fileFor(name, ext) {
  return path.join(historyDir(), name + ext);
}

// -- Sidebar order manifest (per profile) ---------------------------------------

async function readOrder() {
  try {
    const parsed = JSON.parse(await fsp.readFile(path.join(historyDir(), "index.json"), "utf8"));
    if (Array.isArray(parsed)) return parsed.filter((n) => typeof n === "string");
  } catch (_) {
    /* missing or corrupt manifest -- treated as empty */
  }
  return [];
}

let orderWriteChain = Promise.resolve();
function writeOrder(order) {
  const file = path.join(historyDir(), "index.json");
  orderWriteChain = orderWriteChain
    .then(() => fsp.writeFile(file, JSON.stringify(order, null, 2), "utf8"))
    .catch((err) => console.error("[NoteStash] order write failed:", err.message));
  return orderWriteChain;
}

// Everything in the active profile that is a note file, merged with the saved
// order: manifest entries first (missing files pruned), then strays by mtime.
async function listNotes() {
  const dir = historyDir();
  await fsp.mkdir(dir, { recursive: true });
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const notes = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    // The order manifest is app machinery, never a note.
    if (entry.name.toLowerCase() === "index.json") continue;
    const ext = path.extname(entry.name).toLowerCase();
    const type = TYPE_BY_EXT[ext];
    if (!type) continue;
    const full = path.join(dir, entry.name);
    const stat = await fsp.stat(full);
    notes.push({
      name: path.basename(entry.name, path.extname(entry.name)),
      ext,
      type,
      size: stat.size,
      mtime: stat.mtimeMs,
    });
  }
  const order = await readOrder();
  const byName = new Map(notes.map((n) => [n.name, n]));
  const sorted = [];
  for (const name of order) {
    if (byName.has(name)) {
      sorted.push(byName.get(name));
      byName.delete(name);
    }
  }
  const strays = [...byName.values()].sort((a, b) => b.mtime - a.mtime);
  return sorted.concat(strays);
}

async function findNote(name) {
  const notes = await listNotes();
  return notes.find((n) => n.name === name) || null;
}

function uniqueName(base, names) {
  const taken = new Set(names.map((n) => n.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; ; i++) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

// Windows-legal, cross-extension-unique note names. Returns an error string,
// or null when the name is usable.
function validateName(name, ignoreName) {
  if (typeof name !== "string") return "Name must be text.";
  const cleaned = name.trim();
  if (!cleaned) return "Name cannot be empty.";
  if (/[\\/:*?"<>|]/.test(cleaned) || /[\x00-\x1f]/.test(cleaned)) {
    return 'Name cannot contain \\ / : * ? " < > | or control characters.';
  }
  if (cleaned.length > 80) return "Name is too long (max 80 characters).";
  if (/^[. ]+|[. ]+$/.test(cleaned)) {
    return "Name cannot start or end with a dot or space.";
  }
  if (ignoreName && cleaned.toLowerCase() === ignoreName.toLowerCase()) return null;
  for (const ext of Object.keys(TYPE_BY_EXT)) {
    if (fs.existsSync(path.join(historyDir(), cleaned + ext))) {
      return "A note with that name already exists.";
    }
  }
  return null;
}

// -- Undo / redo ----------------------------------------------------------------
//
// App-level history for DESTRUCTIVE file operations, per active profile:
//   overwrite -- an image paste replaced a file that already had content
//   delete    -- a note file was removed
// (Plain text typing is covered by the textarea's own native undo; snapshotting
// every debounced auto-save would flood this stack.)
// Entries carry before/after byte snapshots so redo can re-apply the forward
// operation. Cleared on profile switch.

let undoStack = [];
let redoStack = [];
const MAX_UNDO = 50;

function pushUndo(entry) {
  undoStack.push(entry);
  if (undoStack.length > MAX_UNDO) undoStack.shift();
  redoStack = [];
}

ipcMain.handle("history:undo", async () => {
  const entry = undoStack.pop();
  if (!entry) return { ok: false, error: "Nothing to undo." };
  try {
    if (entry.kind === "overwrite") {
      if (entry.beforeExt && entry.beforeExt !== entry.ext) {
        // The paste normalised to .png and deleted the original file: undo
        // removes the .png (it may already be gone) and puts the old bytes
        // back under their own extension.
        try { await fsp.unlink(fileFor(entry.name, entry.ext)); } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
        await fsp.writeFile(fileFor(entry.name, entry.beforeExt), entry.before || "");
      } else {
        await fsp.writeFile(fileFor(entry.name, entry.ext), entry.before || "");
      }
    } else if (entry.kind === "delete") {
      // A new note may have taken the freed name meanwhile -- restoring over
      // it would silently overwrite its content. Restore under a free name
      // instead, and remember it so redo deletes the right file.
      const originalName = entry.name;
      const notes = await listNotes();
      entry.name = uniqueName(entry.name, notes.map((n) => n.name));
      await fsp.writeFile(fileFor(entry.name, entry.ext), entry.before || "");
      const order = await readOrder();
      if (!order.includes(entry.name)) {
        order.splice(Math.min(entry.orderIndex, order.length), 0, entry.name);
        await writeOrder(order);
      }
      redoStack.push(entry);
      return {
        ok: true,
        name: entry.name,
        message: entry.name === originalName
          ? `Restored "${entry.name}".`
          : `Restored "${originalName}" as "${entry.name}".`,
      };
    }
    redoStack.push(entry);
    return {
      ok: true,
      name: entry.name,
      message: `Reverted "${entry.name}".`,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("history:redo", async () => {
  const entry = redoStack.pop();
  if (!entry) return { ok: false, error: "Nothing to redo." };
  try {
    if (entry.kind === "overwrite") {
      if (entry.beforeExt && entry.beforeExt !== entry.ext) {
        // Inverse of the undo above: drop the restored original-extension
        // file, write the .png the paste produced.
        try { await fsp.unlink(fileFor(entry.name, entry.beforeExt)); } catch (err) {
          if (err.code !== "ENOENT") throw err;
        }
        await fsp.writeFile(fileFor(entry.name, entry.ext), entry.after || "");
      } else {
        await fsp.writeFile(fileFor(entry.name, entry.ext), entry.after || "");
      }
    } else if (entry.kind === "delete") {
      await fsp.unlink(fileFor(entry.name, entry.ext));
      const order = await readOrder();
      await writeOrder(order.filter((n) => n !== entry.name));
    }
    undoStack.push(entry);
    return {
      ok: true,
      name: entry.name,
      message: entry.kind === "delete" ? `Re-deleted "${entry.name}".` : `Re-applied "${entry.name}".`,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// -- IPC: profiles ----------------------------------------------------------------

ipcMain.handle("profiles:list", () => {
  const reg = loadProfiles();
  return {
    profiles: reg.profiles.map((p) => ({ ...p, missing: !reachable(p) })),
    active: reg.active,
  };
});

ipcMain.handle("profiles:switch", async (_event, id) => {
  const reg = loadProfiles();
  const profile = reg.profiles.find((p) => p.id === id);
  if (!profile) return { ok: false, error: "Unknown profile." };
  // A profile whose folder is gone is reported, never created and never
  // switched to -- mkdir'ing a mistyped or moved path would split the notes.
  if (!reachable(profile)) {
    return { ok: false, missing: true, error: "Folder not found: " + profile.path };
  }
  reg.active = id;
  undoStack = [];
  redoStack = [];
  await fsp.mkdir(profile.path, { recursive: true });
  await saveProfiles();
  return { ok: true, profile };
});

// Pick a folder. The leaf MUST be named "history": if the chosen folder is
// not, a "history" folder is created/used inside it.
ipcMain.handle("profiles:add", async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const picked = await dialog.showOpenDialog(win, {
    title: "Choose a history folder (or a parent to create one in)",
    properties: ["openDirectory", "createDirectory"],
  });
  if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };

  let dir = picked.filePaths[0];
  if (path.basename(dir).toLowerCase() !== "history") {
    dir = path.join(dir, "history");
  }

  const reg = loadProfiles();
  const existing = reg.profiles.find(
    (p) => p.path.toLowerCase() === dir.toLowerCase()
  );
  if (existing) {
    reg.active = existing.id;
    undoStack = [];
    redoStack = [];
    await saveProfiles();
    return { ok: true, profile: existing, alreadyHad: true };
  }

  await fsp.mkdir(dir, { recursive: true });
  const parent = path.basename(path.dirname(dir));
  const profile = {
    id: "p" + Date.now().toString(36),
    label: parent ? parent + "\\history" : dir,
    path: dir,
  };
  reg.profiles.push(profile);
  reg.active = profile.id;
  undoStack = [];
  redoStack = [];
  await saveProfiles();
  return { ok: true, profile };
});

// Removes the profile from the list only -- files on disk are never touched.
ipcMain.handle("profiles:remove", async (_event, id) => {
  const reg = loadProfiles();
  if (id === "default") return { ok: false, error: "The default profile cannot be removed." };
  const i = reg.profiles.findIndex((p) => p.id === id);
  if (i < 0) return { ok: false, error: "Unknown profile." };
  reg.profiles.splice(i, 1);
  if (reg.active === id) {
    reg.active = "default";
    undoStack = [];
    redoStack = [];
  }
  await saveProfiles();
  return { ok: true, active: reg.active };
});

// -- IPC: notes -------------------------------------------------------------------

ipcMain.handle("notes:list", () => listNotes());

ipcMain.handle("notes:create", async (_event, type) => {
  const ext = CREATE_EXT[type];
  if (!ext) return { ok: false, error: "Unknown note type." };
  const notes = await listNotes();
  const base = type === "image" ? "image" : "note";
  const name = uniqueName(base, notes.map((n) => n.name));
  try {
    await fsp.writeFile(fileFor(name, ext), "", "utf8");
    const order = await readOrder();
    order.unshift(name);
    await writeOrder(order);
    return { ok: true, name, ext, path: fileFor(name, ext) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("notes:readText", async (_event, name) => {
  const note = await findNote(name);
  if (!note) return { ok: false, error: "Note not found." };
  try {
    return { ok: true, content: await fsp.readFile(fileFor(note.name, note.ext), "utf8") };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Auto-save writes are serialised through one chain (like writeOrder) so two
// writes racing the same file cannot interleave their bytes.
let textWriteChain = Promise.resolve();
ipcMain.handle("notes:writeText", (_event, { name, content } = {}) => {
  if (typeof content !== "string") return { ok: false, error: "Nothing to save." };
  textWriteChain = textWriteChain
    .then(async () => {
      const note = await findNote(name);
      if (!note) return { ok: false, error: "Note not found." };
      try {
        await fsp.writeFile(fileFor(note.name, note.ext), content, "utf8");
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    })
    .catch((err) => ({ ok: false, error: err.message }));
  return textWriteChain;
});

// The renderer hands over a data: URL built from the pasted image blob (or the
// native clipboard reader). It is re-encoded through nativeImage so the file
// on disk is always a real PNG, whatever flavour the clipboard carried.
ipcMain.handle("notes:writeImage", async (_event, { name, dataUrl } = {}) => {
  const match = /^data:image\/[a-z0-9+.-]+;base64,(.+)$/i.exec(dataUrl || "");
  if (!match) return { ok: false, error: "No image data received." };
  const note = await findNote(name);
  if (!note) return { ok: false, error: "Note not found." };
  try {
    const image = nativeImage.createFromBuffer(Buffer.from(match[1], "base64"));
    if (image.isEmpty()) return { ok: false, error: "Clipboard data was not an image." };

    // Snapshot whatever is about to be discarded so Ctrl+Z can bring it back.
    let before = null;
    try {
      before = await fsp.readFile(fileFor(note.name, note.ext));
    } catch (_) { /* no previous file */ }

    // The note keeps its own extension only if it is already a PNG; pasted
    // content is normalised to PNG, so a .jpg/.gif/... note's content moves
    // into a fresh .png under the same name and the stale file is removed.
    let ext = note.ext;
    if (ext !== ".png") {
      try { await fsp.unlink(fileFor(note.name, note.ext)); } catch (_) { /* noop */ }
      ext = ".png";
    }
    const png = image.toPNG();
    await fsp.writeFile(fileFor(note.name, ext), png);

    const replaced = !!(before && before.length);
    if (replaced) {
      // beforeExt records where the old bytes lived: undo must put them back
      // under that extension and remove the .png this write produced.
      pushUndo({ kind: "overwrite", name: note.name, ext, beforeExt: note.ext, before, after: png });
    }
    return { ok: true, replaced, ext };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("notes:readImage", async (_event, name) => {
  const note = await findNote(name);
  if (!note) return { ok: false, error: "Note not found." };
  try {
    const buf = await fsp.readFile(fileFor(note.name, note.ext));
    const mime = MIME_BY_EXT[note.ext] || "application/octet-stream";
    return { ok: true, dataUrl: `data:${mime};base64,` + buf.toString("base64") };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Native clipboard fallback for the paste handler: apps like PowerPoint put
// pictures on the clipboard only in native formats (DIB/EMF) that the
// renderer's ClipboardEvent never surfaces. clipboard.readImage() decodes
// those. Returns a PNG data URL shaped exactly like notes:writeImage wants.
ipcMain.handle("clipboard:readImage", () => {
  const image = clipboard.readImage();
  if (image.isEmpty()) {
    return { ok: false, error: "No readable image on the clipboard." };
  }
  return { ok: true, dataUrl: image.toDataURL() };
});

ipcMain.handle("notes:rename", async (_event, { oldName, newName } = {}) => {
  const note = await findNote(oldName);
  if (!note) return { ok: false, error: "Note not found." };
  const problem = validateName(newName, oldName);
  if (problem) return { ok: false, error: problem };
  const cleaned = newName.trim();
  try {
    await fsp.rename(fileFor(oldName, note.ext), fileFor(cleaned, note.ext));
    const order = await readOrder();
    const i = order.indexOf(oldName);
    if (i >= 0) order[i] = cleaned;
    await writeOrder(order);
    // Undo/redo entries point at file names too -- follow the rename so an
    // undo restores (or redo deletes) the file under its new name.
    for (const e of undoStack) { if (e.name === oldName) e.name = cleaned; }
    for (const e of redoStack) { if (e.name === oldName) e.name = cleaned; }
    return { ok: true, name: cleaned, path: fileFor(cleaned, note.ext) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("notes:delete", async (_event, name) => {
  const note = await findNote(name);
  if (!note) return { ok: false, error: "Note not found." };
  try {
    // Snapshot bytes + sidebar slot so Ctrl+Z can restore the note exactly.
    let before = null;
    try {
      before = await fsp.readFile(fileFor(note.name, note.ext));
    } catch (_) { /* file vanished mid-delete */ }
    const order = await readOrder();
    const orderIndex = order.indexOf(note.name);

    await fsp.unlink(fileFor(note.name, note.ext));
    await writeOrder(order.filter((n) => n !== note.name));
    pushUndo({
      kind: "delete",
      name: note.name,
      ext: note.ext,
      before,
      orderIndex: orderIndex < 0 ? 0 : orderIndex,
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("notes:reorder", async (_event, names) => {
  if (!Array.isArray(names)) return { ok: false, error: "Bad order." };
  await writeOrder(names.filter((n) => typeof n === "string"));
  return { ok: true };
});

ipcMain.handle("notes:pathFor", async (_event, name) => {
  const note = await findNote(name);
  if (!note) return { ok: false, error: "Note not found." };
  return { ok: true, path: fileFor(note.name, note.ext) };
});

// The whole point of the app: drop the absolute file path on the clipboard so
// it can be pasted straight into an LLM CLI prompt.
ipcMain.handle("notes:copyPath", async (_event, name) => {
  const note = await findNote(name);
  if (!note) return { ok: false, error: "Note not found." };
  const full = fileFor(note.name, note.ext);
  clipboard.writeText(full);
  return { ok: true, path: full };
});

// Right-click "Copy Image": push the note's pixels onto the clipboard as a
// real native image (not a file reference), so it pastes anywhere a copied
// picture would. SVG and other vector notes may not decode -- reported back.
ipcMain.handle("notes:copyImage", async (_event, name) => {
  const note = await findNote(name);
  if (!note || note.type !== "image") return { ok: false, error: "Image note not found." };
  try {
    const image = nativeImage.createFromPath(fileFor(note.name, note.ext));
    if (image.isEmpty()) return { ok: false, error: "Image file could not be decoded." };
    clipboard.writeImage(image);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Right-click "Copy All Text": the whole note file onto the clipboard. The
// renderer flushes any pending auto-save first so the copy isn't stale.
ipcMain.handle("notes:copyText", async (_event, name) => {
  const note = await findNote(name);
  if (!note || note.type !== "text") return { ok: false, error: "Text note not found." };
  try {
    clipboard.writeText(await fsp.readFile(fileFor(note.name, note.ext), "utf8"));
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle("notes:reveal", async (_event, name) => {
  const note = await findNote(name);
  if (note) shell.showItemInFolder(fileFor(note.name, note.ext));
  return { ok: !!note };
});

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------

const INDEX_URL = pathToFileURL(path.join(__dirname, "index.html")).href;
let mainWindow = null;

// Set once the renderer has flushed its pending save and answered back --
// until then the 'close' event is vetoed so no keystroke is ever lost.
const closeAllowed = new Set();

function createWindow() {
  const win = new BrowserWindow({
    width: 1060,
    height: 660,
    minWidth: 200, // below 300px the UI collapses to a sidebar-only strip
    minHeight: 320,
    frame: false,
    title: "NoteStash",
    icon: path.join(__dirname, "assets", "icon.ico"),
    backgroundColor: "#1c1c1c",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
    autoHideMenuBar: true,
  });
  mainWindow = win;

  // A dropped file or stray link must never replace the app UI.
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, targetUrl) => {
    const target = new URL(targetUrl);
    target.hash = "";
    target.search = "";
    if (target.href !== INDEX_URL) event.preventDefault();
  });

  // The renderer may hold a debounced auto-save; closing must wait for the
  // flush, so the first 'close' is vetoed and the page is asked to flush and
  // answer. If the answer never comes, destroy the window after 2 s rather
  // than trapping the user.
  let closeRequested = false;
  win.on("close", (event) => {
    if (closeAllowed.has(win)) return;
    event.preventDefault();
    if (!closeRequested) {
      closeRequested = true;
      win.webContents.send("app:before-close");
      setTimeout(() => {
        if (!win.isDestroyed()) win.destroy();
      }, 2000);
    }
  });
  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });

  win.loadFile("index.html");
  return win;
}

// Right-click on the title bar toggles always-on-top (e.g. keep the stash
// floating above a browser while snipping screenshots into it).
ipcMain.handle("win:is-always-on-top", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  return { ok: !!win, onTop: win ? win.isAlwaysOnTop() : false };
});

ipcMain.handle("win:toggle-always-on-top", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return { ok: false };
  const flag = !win.isAlwaysOnTop();
  win.setAlwaysOnTop(flag);
  return { ok: true, onTop: flag };
});

ipcMain.on("win:minimize", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win) win.minimize();
});

// The title-bar X asks for a close the same way the OS would: this goes
// through the 'close' veto, which bounces it back to the renderer for the
// save flush. (A renderer-side window.close() skips 'close' entirely.)
ipcMain.on("win:request-close", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win) win.close();
});

ipcMain.on("win:close", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  // The renderer only sends this after its save flush, so this close is
  // allowed through the veto in the 'close' handler.
  closeAllowed.add(win);
  win.close();
});

ipcMain.on("win:toggle-maximize", (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  if (win.isMaximized()) win.unmaximize();
  else win.maximize();
});

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------

// One instance only: a second launch would share the userData profile and
// fight over the same history folder and index.json. Focus the running
// window and let the second copy quit.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  // A storage failure must never take the window down with it -- an
  // uncaught throw here becomes an unhandled rejection and the app dies
  // silently (that was the packaged .exe crash).
  try {
    fs.mkdirSync(historyDir(), { recursive: true });
  } catch (err) {
    console.error("[NoteStash] history dir init failed:", err.message);
  }
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
