/* global AssetViewer3D */

/**
 * renderer.js -- UI, library grid, diagnostics HUD and audio transport.
 *
 * This file never touches the filesystem. Everything comes through
 * window.assetHost (see preload.js), which is a four-verb surface:
 * listAssets / readAssetBytes / thumb+peak cache / watch. Keeping the
 * boundary that narrow is what would let the same view code run against an
 * HTTP backend during shader work without changing anything here.
 */

(function () {
"use strict";

const host = window.assetHost;
const { Viewer, ThumbRenderer, niceStep } = window.AssetViewer3D;

const $ = (id) => document.getElementById(id);

// The mesh formats the Unity exporter can re-export. The others are
// view-and-measure only; the dialog and the context menu both check this so
// neither offers what main.js will refuse.
const GLTF_EXTS = [".glb", ".gltf"];

// -- Type --------------------------------------------------------------------
// A 2D canvas context does not inherit the page's font, so the gizmo, the
// waveform and the contact sheet have to name the face themselves. The stack
// comes from the theme (--font-mono), so DOM and canvas text always match.
const MONO = themeVar("--font-mono");
// Consolas advances every glyph by 1126/2048 em; used to size label boxes.
const MONO_ADVANCE = 0.55;

const el = {
  grid: $("grid"),
  libcount: $("libcount"),
  thumbstat: $("thumbstat"),
  search: $("search"),
  filter: $("filter"),
  canvas: $("canvas3d"),
  empty: $("empty"),
  emptymsg: $("emptymsg"),
  audiopane: $("audiopane"),
  wave: $("wave"),
  viewbadge: $("viewbadge"),
  viewhelp: $("viewhelp"),
  titlepath: $("titlepath"),
  gizmo: $("gizmo"),
  scalebar: $("scalebar"),
  scalebarBar: $("scalebar-bar"),
  scalebarTxt: $("scalebar-txt"),
  anno: $("anno"),
  measurepanel: $("measurepanel"),
  measurerows: $("measurerows"),
  measurehint: $("measurehint"),
  hudTitle: $("hud-title"),
  hudPath: $("hud-path"),
  hudRows: $("hud-rows"),
  hudAttrs: $("hud-attrs"),
  audioname: $("audioname"),
  audiochips: $("audiochips"),
  selinfo: $("a-selinfo"),
  imagepane: $("imagepane"),
  imgcanvas: $("imgcanvas"),
  imgname: $("imgname"),
  imgchips: $("imgchips"),
  imgzoom: $("imgzoom"),
  imgtext: $("imgtext"),
  imgswatch: $("imgswatch"),
  fontpane: $("fontpane"),
  fontname: $("fontname"),
  fontchips: $("fontchips"),
  fontwell: $("fontwell"),
  hudWarns: $("hud-warns"),
  stLeft: $("st-left"),
  stRight: $("st-right"),
  times: $("times"),
  vol: $("vol"),
};

let viewer = null;
let thumbs = null;
let assets = [];
let filtered = [];
let selected = null;
let root = null;
let samplesDir = null;
let scanToken = 0;
let layoutList = false;
let thumbsBusy = false;

// -- Formatting --------------------------------------------------------------

/**
 * ONE length formatter for the whole UI, with trailing zeros trimmed.
 *
 * "grid 50.00 cm / major 2.500 m" is three decimals of noise on two round
 * numbers, and having a second implementation in inspect.js meant the HUD row
 * said 11.555 m while the warning directly underneath it said 11.55 m. Unit is
 * chosen by magnitude; keep inspect.js's copy in step with this one.
 */
function unitFor(v) {
  const a = Math.abs(v);
  if (!isFinite(a) || a >= 1) return { scale: 1, suffix: "m", dp: 3 };
  if (a >= 0.01) return { scale: 100, suffix: "cm", dp: 2 };
  return { scale: 1000, suffix: "mm", dp: 1 };
}

function trimNum(n, dp) {
  let s = n.toFixed(dp);
  if (s.indexOf(".") !== -1) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s === "-0" ? "0" : s;
}

function fmtLen(v) {
  if (!isFinite(v)) return "-";
  const u = unitFor(v);
  return trimNum(v * u.scale, u.dp) + " " + u.suffix;
}

/**
 * Three lengths in a SINGLE unit, chosen from the largest of them. Per-value
 * unit switching ("dx 25.199 m  dy 52.92 cm  dz 6.775 m") defeats the only
 * reason to put three numbers on one line, which is to compare them.
 */
function fmtTriple(x, y, z) {
  const u = unitFor(Math.max(Math.abs(x), Math.abs(y), Math.abs(z)));
  // Non-breaking space before the unit: on a proxy thumbnail this string is
  // allowed to wrap, and a line ending in a lone "m" read as a stray letter.
  return (
    [x, y, z].map((v) => trimNum(v * u.scale, u.dp)).join("  \u00D7  ") + "\u00A0" + u.suffix
  );
}

/** A value in the unit that a reference length would have picked. */
function fmtLenLike(v, ref) {
  const u = unitFor(ref);
  return trimNum(v * u.scale, u.dp);
}

function unitNameFor(ref) {
  return unitFor(ref).suffix;
}

function fmtBytes(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / 1024 / 1024).toFixed(2) + " MB";
}

function fmtTime(s) {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  return m + ":" + (rest < 10 ? "0" : "") + rest.toFixed(2);
}

function fmtCount(n) {
  return (n || 0).toLocaleString("en-US");
}

/**
 * A count for a card: "707.5k", "1.31M". A card is ~20 characters wide and
 * "1,310,290 tris" beside "82.47 MB" wrapped both onto two lines; the exact
 * figure is one click away in the HUD.
 */
function fmtCountShort(n) {
  n = n || 0;
  if (n < 100000) return fmtCount(n);
  if (n < 1e6) return trimNum(n / 1000, 1) + "k";
  return trimNum(n / 1e6, 2) + "M";
}

/** Linear amplitude as dBFS, the unit an audio person actually thinks in. */
function dbfs(amp) {
  if (!(amp > 0)) return "silent";
  return (20 * Math.log10(Math.min(1, amp))).toFixed(1) + " dBFS";
}

/** Auto fly speed spans ~0.02 to ~30 m/s, so fixed 2dp would round small
 *  assets to a meaningless 0.02 or straight to zero. */
function fmtSpeed(v) {
  if (v >= 10) return v.toFixed(1);
  if (v >= 1) return v.toFixed(2);
  return v.toFixed(3);
}

function worstLevel(warnings) {
  return LibraryRows.worstLevel(warnings);
}

function setStatus(left, right) {
  if (left !== undefined) el.stLeft.textContent = left;
  // On the home page the right-hand cell belongs to the history count, so a
  // message on the left never leaves it as an empty groove.
  if (right === null && homeOpen()) right = homeItems.length + " recent";
  if (right !== undefined) el.stRight.textContent = right === null ? "" : right;
}

// -- Library -----------------------------------------------------------------

async function openFolder(dir) {
  if (!dir) return;
  // Opening is always a way out of the home page; a same-folder return keeps
  // the library exactly as it was (see below).
  hideHome();
  const token = ++scanToken;
  // A rescan of the folder already open (F5, or the watcher reacting to a crop
  // or a re-export landing in it) must not look like opening a new one: the
  // asset you are working on stays selected and loaded, and the library stays
  // where you had scrolled it. Clearing the selection here used to deselect a
  // clip a second after you cropped it, because the crop itself is a new file.
  const same = !!root && dir === root;
  const scrollTop = el.grid.scrollTop;
  if (!same) {
    setStatus("Scanning " + dir + " ...", null);
    el.grid.innerHTML = "";
  }

  const res = await host.listAssets(dir);
  if (token !== scanToken) return;

  if (!res.ok) {
    el.emptymsg.textContent = "Could not read that folder: " + res.error;
    // The grid was cleared for the new folder; the one still open behind
    // the home page (Esc goes back to it) gets its cards back.
    if (root) applyFilter();
    // Back to the list, so the next pick is one click away rather than a
    // library with nothing in it.
    await showHome();
    setStatus("Could not open " + dir + ": " + res.error, null);
    return;
  }

  // Unchanged files (same content key = same path, mtime and size) keep the
  // object they already had, with everything a load learned about them:
  // measured bounds, decoded thumbnail, merged pixel warnings.
  const known = new Map(same ? assets.map((a) => [a.key, a]) : []);
  root = res.root;
  assets = res.assets.map((a) => known.get(a.key) || a);
  el.titlepath.textContent = root + (samplesDir && root === samplesDir ? "   [samples]" : "");

  const keep = same && selected ? assets.find((a) => a.path === selected.path) || null : null;
  applyFilter();
  // Gone, or rewritten on disk (a re-export): the old facts are stale, so the
  // new object is loaded. The same object is left exactly as it is.
  if (keep !== selected) selectAsset(keep);
  if (same) el.grid.scrollTop = scrollTop;

  const counts = kindCounts(assets);
  // A same-folder rescan leaves the status line alone: it usually follows an
  // action ("Wrote ...crop.wav") whose confirmation is the thing to read.
  if (!same) {
    setStatus(
      root,
      counts.mesh + " mesh / " + counts.image + " tex / " + counts.audio + " audio" +
        (counts.font ? " / " + counts.font + " font" : "") +
        (res.truncated ? " (truncated)" : "")
    );
  }
  renderEmptySummary(counts, res.truncated);

  queueThumbs(token);
}

// -- Home --------------------------------------------------------------------
//
// What the app opens on: the folders opened before, newest first, plus Open
// Folder and Samples -- markdown-viewer's landing page. Nothing is scanned
// until a row is chosen, so launching never pays for a big tree (a whole
// Unity project) you did not ask for. The history itself is main's: it is
// written from successful scans, and this side only reads, forgets or clears.

let homeItems = [];
let homeStatus = null;      // status line to put back when home closes
let homeMissedChange = false; // the watcher fired while home was up
let clearArmedAt = 0;       // when Clear was armed; a click within CLEAR_ARM_MS confirms
let clearTimer = 0;
let samplesCount = 0;
const CLEAR_ARM_MS = 5000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function homeOpen() {
  return document.body.classList.contains("home");
}

async function showHome() {
  closeContextMenu();
  // A clip playing behind a page you cannot see it on is just noise.
  if (playing) pauseAudio();
  if (!homeOpen()) {
    homeStatus = [el.stLeft.textContent, el.stRight.textContent];
    document.body.classList.add("home");
  }
  await renderHome();
  homeIdleStatus();
}

/** The status line the home page rests on; any stale message is replaced. */
function homeIdleStatus() {
  setStatus(root ? "Home  \u00B7  Esc returns to " + root : "Home  \u00B7  pick a folder to begin", null);
}

function hideHome() {
  if (!homeOpen()) return;
  document.body.classList.remove("home");
  if (homeStatus) setStatus(homeStatus[0], homeStatus[1]);
  homeStatus = null;
}

/** Esc, or the row of the folder that is already open: no rescan needed. */
function backToLibrary() {
  if (!root) return;
  hideHome();
  if (homeMissedChange) {
    homeMissedChange = false;
    openFolder(root);
  }
}

/** One unit style throughout: "just now", "5 min ago", "3 hr ago", "2 days ago", "13 Sep 2026". */
function fmtAgo(ts) {
  if (!ts) return "earlier";
  const min = Math.max(0, (Date.now() - ts) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return Math.floor(min) + " min ago";
  const h = Math.floor(min / 60);
  if (h < 24) return h + " hr ago";
  const d = Math.floor(h / 24);
  if (d < 7) return d + (d === 1 ? " day ago" : " days ago");
  const t = new Date(ts);
  return t.getDate() + " " + MONTHS[t.getMonth()] + " " + t.getFullYear();
}

/** `items` is the list main just returned from a forget/clear, if any. */
async function renderHome(items) {
  try {
    homeItems = items || await host.recentFolders();
  } catch (err) {
    console.error("[AssetViewer] recent folders unavailable:", err && err.message);
    homeItems = [];
  }
  const list = $("home-list");
  list.textContent = "";
  $("home-count").textContent = homeItems.length
    ? homeItems.length + (homeItems.length === 1 ? " folder" : " folders")
    : "";
  disarmClear();
  $("home-clear").disabled = !homeItems.length;

  if (!homeItems.length) {
    const empty = document.createElement("div");
    empty.className = "rf-empty";
    const icon = document.createElement("img");
    icon.src = "assets/folder.png";
    icon.alt = "";
    const b = document.createElement("b");
    // True in both cases: with a folder open, it is simply not listed yet.
    b.textContent = root ? "History cleared" : "No folders opened yet";
    const line = document.createElement("span");
    line.textContent = "Folders you open are listed here, newest first, with what they held.";
    empty.appendChild(icon);
    empty.appendChild(b);
    empty.appendChild(line);
    list.appendChild(empty);
  }
  for (const item of homeItems) list.appendChild(recentRow(item));
  if (homeItems.length && homeItems.length < 6) {
    const more = document.createElement("div");
    more.className = "rf-more";
    more.textContent = "Every folder you open is added at the top of this list.";
    list.appendChild(more);
  }

  // An empty samples folder would open an empty library: say so instead.
  const samplesOpen = !!samplesDir && root === samplesDir;
  const samplesTile = $("home-samples");
  samplesTile.disabled = !samplesOpen && (!samplesDir || !samplesCount);
  $("home-samples-hint").textContent = samplesOpen
    ? "Open now \u00B7 Esc returns"
    : !samplesDir ? "No samples folder next to the app"
      : !samplesCount ? "No sample assets yet"
        : fmtCount(samplesCount) + " bundled demo assets";
  samplesTile.title = samplesDir && !samplesCount
    ? "asset-viewer/samples is empty - the tools/make-sample-*.js scripts generate the demo corpus"
    : samplesDir || "";
  renderHomeFoot();
}

/**
 * "What it reads": main's own extension lists and scan limits (the ones
 * kindFor() and walk() use), so this cannot drift from what a scan does.
 */
function renderHomeKinds(kinds, scan) {
  const box = $("home-kinds");
  box.textContent = "";
  if (!kinds) return;
  const add = (label, text, cls) => {
    const row = document.createElement("div");
    if (cls) row.className = cls;
    const k = document.createElement("span");
    k.className = "k";
    k.textContent = label;
    const x = document.createElement("span");
    x.className = "x";
    x.textContent = text;
    row.appendChild(k);
    row.appendChild(x);
    box.appendChild(row);
  };
  for (const [label, exts] of [["Meshes", kinds.mesh], ["Textures", kinds.image], ["Audio", kinds.audio], ["Fonts", kinds.font]]) {
    if (exts && exts.length) add(label, exts.join(" "));
  }
  // A Unity project's Library/ and Temp/ are bigger than its Assets/; saying
  // they are skipped answers "why is this not listed" before it is asked.
  if (scan) {
    add("Skips", scan.skip.join(" "), "rule");
    add("Limit", fmtCount(scan.maxFiles) + " files \u00B7 " + scan.maxDepth + " folders deep");
  }
  const note = document.createElement("span");
  note.className = "note";
  note.textContent = "Opening a folder reads headers only; a file's contents load when you select it.";
  box.appendChild(note);
}

function renderHomeFoot() {
  const foot = $("home-foot");
  foot.textContent = "";
  const hint = (keys, text) => {
    const s = document.createElement("span");
    for (const k of keys) {
      const kbd = document.createElement("kbd");
      kbd.textContent = k;
      s.appendChild(kbd);
    }
    s.appendChild(document.createTextNode(" " + text));
    foot.appendChild(s);
  };
  if (homeItems.length) {
    hint(["\u2191", "\u2193"], "choose");
    hint(["Enter"], "open");
    hint(["Del"], "forget");
  }
  if (root) {
    const name = root.split(/[\\/]/).filter(Boolean).pop() || root;
    hint(["Esc"], "back to " + name);
  }
  const spring = document.createElement("span");
  spring.className = "spring";
  foot.appendChild(spring);
  const back = document.createElement("span");
  back.textContent = "the AssetViewer logo returns here";
  foot.appendChild(back);
}

function recentRow(item) {
  const row = document.createElement("div");
  row.className = "rf" + (item.missing ? " missing" : "");
  row.tabIndex = 0;
  row.setAttribute("role", "button");
  row.dataset.path = item.path;
  row.title = item.missing
    ? item.path + "\nNot found - drive disconnected, folder moved or deleted?"
    : "Open " + item.path;

  const icon = document.createElement("img");
  icon.src = "assets/folder.png";
  icon.alt = "";
  row.appendChild(icon);

  const info = document.createElement("div");
  info.className = "rf-info";
  const name = document.createElement("div");
  name.className = "rf-name";
  name.textContent = item.name || item.path;
  const where = document.createElement("div");
  where.className = "rf-path";
  where.textContent = item.path;
  info.appendChild(name);
  info.appendChild(where);
  // What the folder held at its last scan -- the summary you want before
  // deciding whether to open a 1,200-texture dump.
  if (item.counts) {
    const line = document.createElement("div");
    line.className = "rf-counts";
    const c = item.counts;
    const bits = [
      [c.mesh, c.mesh === 1 ? " mesh" : " meshes"],
      [c.image, c.image === 1 ? " texture" : " textures"],
      [c.audio, " audio"],
      [c.font, c.font === 1 ? " font" : " fonts"],
    ].filter((b) => b[0]);
    if (!bits.length) bits.push([0, " assets"]);
    if (item.truncated) bits.push([null, "list truncated"]);
    bits.forEach(([n, label], i) => {
      if (i) {
        const sep = document.createElement("span");
        sep.className = "dot";
        sep.textContent = "\u00B7";
        line.appendChild(sep);
      }
      if (n !== null) {
        const num = document.createElement("b");
        num.textContent = fmtCount(n);
        line.appendChild(num);
      }
      line.appendChild(document.createTextNode(label));
    });
    line.title = line.textContent;
    info.appendChild(line);
  }
  row.appendChild(info);

  const meta = document.createElement("div");
  meta.className = "rf-meta";
  if (item.open || item.missing) {
    const tag = document.createElement("span");
    tag.className = "rf-tag " + (item.missing ? "missing" : "open");
    tag.textContent = item.missing ? "not found" : "open";
    meta.appendChild(tag);
  }
  const when = document.createElement("span");
  when.textContent = fmtAgo(item.ts);
  if (item.ts) when.title = new Date(item.ts).toLocaleString("en-GB");
  meta.appendChild(when);
  row.appendChild(meta);

  const del = document.createElement("button");
  del.className = "rf-del";
  del.textContent = "\u2715";
  del.title = "Remove from this list (the folder itself is not touched)";
  del.addEventListener("click", (e) => {
    e.stopPropagation();
    forgetRecent(item.path);
  });
  row.appendChild(del);

  row.addEventListener("click", () => openRecent(item));
  row.addEventListener("keydown", (e) => {
    if (e.target !== row) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openRecent(item);
    } else if (e.key === "Delete") {
      e.preventDefault();
      forgetRecent(item.path);
    }
  });
  return row;
}

async function openRecent(item) {
  if (item.open && root) {
    backToLibrary();
    return;
  }
  if (item.missing) {
    // The drive may have come back since the list was drawn; ask again
    // before saying no.
    await renderHome();
    const now = homeItems.find((r) => r.path === item.path);
    if (!now || now.missing) {
      // The row already shows the path; the status line says what to do.
      setStatus("Folder not found - reconnect its drive, or remove the row", null);
      // The answer belongs where the click was, not only in the status bar.
      const tag = $("home-list").querySelector('.rf[data-path="' + cssEscape(item.path) + '"] .rf-tag');
      if (tag) {
        tag.classList.add("flash");
        setTimeout(() => tag.classList.remove("flash"), 900);
      }
      return;
    }
  }
  await openFolder(item.path);
}

async function forgetRecent(dir) {
  const rows = Array.from($("home-list").querySelectorAll(".rf"));
  const at = rows.findIndex((r) => r.dataset.path === dir);
  await renderHome(await host.forgetFolder(dir));
  homeIdleStatus();
  // Keep the keyboard where it was, so Del, Del, Del walks down the list.
  const next = $("home-list").querySelectorAll(".rf");
  if (next.length) next[Math.min(Math.max(at, 0), next.length - 1)].focus();
}

function disarmClear() {
  if (clearTimer) clearTimeout(clearTimer);
  clearTimer = 0;
  clearArmedAt = 0;
  const b = $("home-clear");
  b.textContent = "Clear";
  b.classList.remove("armed");
}

/**
 * Two clicks: the history is the one thing on this page that costs work to
 * rebuild. The window is judged by the clock at the second click, not by a
 * timer having fired, so a busy app cannot swallow the confirmation.
 */
async function clearRecentClick() {
  if (!clearArmedAt || Date.now() - clearArmedAt > CLEAR_ARM_MS) {
    disarmClear();
    clearArmedAt = Date.now();
    const b = $("home-clear");
    b.textContent = "Clear all?";
    b.classList.add("armed");
    clearTimer = setTimeout(disarmClear, CLEAR_ARM_MS);
    return;
  }
  disarmClear();
  await renderHome(await host.clearRecent());
  setStatus("Recent folders cleared", null);
}

/**
 * A folder dragged from Explorer onto the home page opens, the way
 * markdown-viewer's drop zone does. Everywhere else a drop is simply
 * swallowed: Chromium's default for a dropped file is to NAVIGATE the window
 * to it, which would throw the whole app away.
 */
function wireHomeDrop() {
  const hasFiles = (e) => !!e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files");
  let depth = 0;
  const clear = () => {
    depth = 0;
    document.body.classList.remove("home-drag");
  };
  document.addEventListener("dragenter", (e) => {
    if (!homeOpen() || !hasFiles(e)) return;
    depth++;
    document.body.classList.add("home-drag");
  });
  document.addEventListener("dragleave", () => {
    if (depth && --depth === 0) clear();
  });
  document.addEventListener("dragover", (e) => {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = homeOpen() && hasFiles(e) ? "copy" : "none";
  });
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    clear();
    if (!homeOpen() || !hasFiles(e)) return;
    const items = Array.from(e.dataTransfer.items || []);
    const entry = items.length === 1 && items[0].webkitGetAsEntry ? items[0].webkitGetAsEntry() : null;
    const file = e.dataTransfer.files[0];
    if (items.length !== 1 || !file || (entry && !entry.isDirectory)) {
      setStatus("Drop one folder - files are opened from inside the library", null);
      return;
    }
    const dir = host.droppedPath(file);
    if (dir) openFolder(dir);
    else setStatus("Could not read the dropped folder's path", null);
  });
}

/** Up/Down walk the rows the way they walk the library. */
function homeKey(e) {
  if (e.key === "Escape") {
    e.preventDefault();
    backToLibrary();
    return;
  }
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
  const rows = Array.from($("home-list").querySelectorAll(".rf"));
  if (!rows.length) return;
  e.preventDefault();
  const cur = rows.indexOf(document.activeElement);
  let i;
  if (e.key === "Home") i = 0;
  else if (e.key === "End") i = rows.length - 1;
  else if (cur === -1) i = e.key === "ArrowDown" ? 0 : rows.length - 1;
  else i = Math.max(0, Math.min(rows.length - 1, cur + (e.key === "ArrowDown" ? 1 : -1)));
  rows[i].focus();
  rows[i].scrollIntoView({ block: "nearest" });
}

/** One place that knows how to count a library by kind. */
function kindCounts(list) {
  const out = { mesh: 0, audio: 0, image: 0, font: 0 };
  for (const a of list) if (out[a.kind] !== undefined) out[a.kind]++;
  return out;
}

/** The empty stage's headline and per-kind chips for the folder just scanned. */
function renderEmptySummary(counts, truncated) {
  el.emptymsg.textContent = assets.length
    ? "Select an asset from the library."
    : "No meshes, textures, audio or fonts found in that folder.";
  const box = $("emptystats");
  box.textContent = "";
  const flagged = assets.filter((a) =>
    warningsOf(a).some((w) => w.level === "err" || w.level === "warn")
  ).length;
  const chips = [
    [counts.mesh, counts.mesh === 1 ? " mesh" : " meshes"],
    [counts.image, counts.image === 1 ? " texture" : " textures"],
    [counts.audio, " audio"],
    [counts.font, counts.font === 1 ? " font" : " fonts"],
    [flagged, " flagged", "flag"],
  ];
  for (const [n, label, cls] of chips) {
    if (!n) continue;
    const s = document.createElement("span");
    s.textContent = fmtCount(n) + label;
    if (cls) s.className = cls;
    box.appendChild(s);
  }
  if (truncated) {
    const s = document.createElement("span");
    s.className = "flag";
    s.textContent = "list truncated";
    box.appendChild(s);
  }
}

/** Every warning list in the app, whichever kind produced it. */
function warningsOf(a) {
  return LibraryRows.warningsOf(a);
}

function applyFilter() {
  const q = el.search.value.trim().toLowerCase();
  const mode = el.filter.value;

  filtered = assets.filter((a) => {
    if (q && a.rel.toLowerCase().indexOf(q) === -1) return false;
    if (mode === "mesh") return a.kind === "mesh";
    if (mode === "audio") return a.kind === "audio";
    if (mode === "image") return a.kind === "image";
    if (mode === "font") return a.kind === "font";
    if (mode === "flagged") {
      return warningsOf(a).some((x) => x.level === "err" || x.level === "warn");
    }
    return true;
  });

  renderGrid();
  el.libcount.textContent =
    filtered.length === assets.length
      ? assets.length + " assets"
      : filtered.length + " of " + assets.length;
}

/**
 * Group the library by folder, geometry folders first.
 *
 * A flat alphabetical list of a game-asset tree opens on AudioClips, which is
 * forty identical music glyphs -- so the first thing the library shows is the
 * one thing it cannot preview, and the meshes are below the fold. Grouping also
 * gives each folder a per-kind count, which is the summary you actually want
 * when you point this at someone else's asset dump.
 */
function groupFiltered() {
  const map = new Map();
  for (const a of filtered) {
    const slash = a.rel.lastIndexOf("/");
    const folder = slash === -1 ? "(root)" : a.rel.slice(0, slash);
    if (!map.has(folder)) map.set(folder, []);
    map.get(folder).push(a);
  }
  const groups = Array.from(map, (entry) => {
    const counts = kindCounts(entry[1]);
    return {
      folder: entry[0],
      items: entry[1],
      meshes: counts.mesh,
      audio: counts.audio,
      images: counts.image,
      fonts: counts.font,
    };
  });
  groups.sort((a, b) => {
    const am = a.meshes > 0 ? 0 : 1;
    const bm = b.meshes > 0 ? 0 : 1;
    return am - bm || a.folder.localeCompare(b.folder, undefined, { numeric: true });
  });
  return groups;
}

function groupHeader(group) {
  const head = document.createElement("div");
  head.className = "ghead";
  const name = document.createElement("span");
  name.textContent = group.folder;
  name.title = group.folder;
  const count = document.createElement("span");
  count.className = "n";
  const bits = [];
  if (group.meshes) bits.push(group.meshes + " mesh");
  if (group.images) bits.push(group.images + " tex");
  if (group.audio) bits.push(group.audio + " audio");
  if (group.fonts) bits.push(group.fonts + " font");
  count.textContent = bits.join(" / ");
  head.appendChild(name);
  head.appendChild(count);
  return head;
}

function assetCard(a) {
  const card = document.createElement("div");
  card.className = "card" + (a.kind === "audio" || a.kind === "font" ? " " + a.kind : "") +
    (selected && selected.path === a.path ? " sel" : "");
  card.dataset.path = a.path;
  // The CARD is what drags, never the thumbnail inside it: a dragged <img>
  // would drop a PNG of the tile instead of the asset.
  card.draggable = true;

  const thumb = document.createElement("div");
  thumb.className = "thumb";
  if (a.thumb) {
    thumb.appendChild(thumbImg(a.thumb));
  } else if (a.kind === "font") {
    const g = document.createElement("span");
    g.className = "glyph aa";
    g.textContent = "Aa";
    thumb.appendChild(g);
  } else {
    if (a.kind === "mesh" && a.mesh && a.mesh.size && !thumbnailWorthIt(a)) {
      // A merged level is skipped on purpose (70 MB through a throwaway Babylon
      // scene is not worth a 192 px tile), but an empty grey square reads as a
      // failure. Draw the asset's real width:height proportion as an outlined
      // box with its dimensions, which is most of what the thumbnail would have
      // told you anyway.
      const w = a.mesh.size[0] || 1;
      const h = a.mesh.size[1] || 1;
      const proxy = document.createElement("span");
      proxy.className = "proxy";
      const tall = w >= h;
      const pct = 58;
      proxy.style.height = (tall ? (pct * h) / w : pct) + "%";
      proxy.style.width = (tall ? pct : (pct * w) / h) + "%";
      thumb.appendChild(proxy);
      const sub = document.createElement("span");
      sub.className = "sub";
      sub.textContent = fmtTriple(a.mesh.size[0], a.mesh.size[1], a.mesh.size[2]);
      thumb.appendChild(sub);
    } else {
      const g = document.createElement("span");
      g.className = "glyph";
      // Cube for meshes, note for audio, hatched square for a texture whose
      // pixels have not been decoded yet.
      g.textContent = a.kind === "audio" ? "\u266B" : a.kind === "image" ? "\u25A6" : "\u2B1B";
      thumb.appendChild(g);
    }
  }
  card.appendChild(thumb);

  const nm = document.createElement("div");
  nm.className = "nm";
  nm.textContent = a.name;
  nm.title = a.rel;
  card.appendChild(nm);

  const meta = document.createElement("div");
  meta.className = "meta";
  const figures = cardFigures(a);
  const primary = document.createElement("span");
  primary.textContent = figures.primary;
  const kind = document.createElement("span");
  kind.className = "kind";
  kind.textContent = figures.secondary;
  meta.appendChild(primary);
  meta.appendChild(kind);
  card.appendChild(meta);

  const warnings = warningsOf(a);
  const level = worstLevel(warnings);
  if (level !== "ok") {
    const dot = document.createElement("span");
    dot.className = "dot " + level;
    dot.title = warnings.map((w) => w.text).join("\n");
    card.appendChild(dot);
  }

  card.addEventListener("click", () => selectAsset(a));
  card.addEventListener("dblclick", () => host.reveal(a.path));
  card.addEventListener("pointerdown", (e) => {
    if (e.button === 0) warmDrag(a);
  });
  card.addEventListener("dragstart", (e) => {
    e.preventDefault();
    dragOut(a);
  });
  card.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    selectAsset(a);
    openContextMenu(e.clientX, e.clientY, a);
  });
  return card;
}

/**
 * The two numbers on a card.
 *
 * The second one is whatever you reach for next: how big the thing is in the
 * world for a mesh, how heavy the file is otherwise. A format whose dimensions
 * are not known until it is opened (FBX, a large OBJ) says so with a dash
 * rather than printing a confident zero.
 */
function cardFigures(a) {
  if (a.kind === "mesh" && a.mesh) {
    const m = a.mesh;
    const tris = m.triangles
      ? (m.exactTriangles === false ? "~" : "") + fmtCountShort(m.triangles) + " tris"
      : fmtCountShort(m.vertices || 0) + " verts";
    return {
      primary: tris,
      secondary: m.measured && m.maxDim ? fmtLen(m.maxDim) : fmtBytes(a.size),
    };
  }
  if (a.kind === "audio" && a.audio && a.audio.duration) {
    return { primary: fmtTime(a.audio.duration), secondary: fmtBytes(a.size) };
  }
  if (a.kind === "image" && a.image) {
    return {
      primary: a.image.width + "\u00D7" + a.image.height,
      secondary: fmtBytes(a.size),
    };
  }
  if (a.kind === "font" && a.font) {
    return {
      primary: a.font.glyphs ? fmtCountShort(a.font.glyphs) + " glyphs" : a.font.container,
      secondary: fmtBytes(a.size),
    };
  }
  return { primary: fmtBytes(a.size), secondary: fmtBytes(a.size) };
}

// -- Drag out ----------------------------------------------------------------
//
// A card dragged onto Explorer or the Unity Project window drops a real file.
// Main decides what that file is (a glTF becomes OBJ + MTL with the default
// Unity export settings; audio, textures, fonts, .obj and .fbx drop as
// themselves) -- see the Drag out section of main.js.

// The OBJ export has to exist before the OS drag can start, so small glTFs
// are exported the moment the button goes down: by the time the pointer has
// travelled far enough to count as a drag, the files are waiting. Big ones
// are exported on the drag itself instead; doing a 70 MB level on every
// click would stall the main process for a click that was never a drag.
const DRAG_WARM_MAX = 8 * 1024 * 1024;

function warmDrag(a) {
  if (a.kind !== "mesh" || !a.ok || !GLTF_EXTS.includes(a.ext) || a.size > DRAG_WARM_MAX) return;
  host.prepareDrag(a.path).catch(() => {});
}

async function dragOut(a) {
  if (!a.ok) {
    setStatus("Cannot drag " + a.name + ": " + (a.error || "unreadable"));
    return;
  }
  const converts = a.kind === "mesh" && GLTF_EXTS.includes(a.ext);
  if (converts) setStatus("Exporting " + a.name + " to OBJ for the drop ...", null);
  try {
    const res = await host.startDrag(a.path, a.thumb || null);
    setStatus(
      "Drag: " + res.files.join(" + ") +
        (res.converted ? "  (OBJ exported from " + a.ext.slice(1).toUpperCase() + " - pivot kept, scale 1)" : ""),
      null
    );
  } catch (err) {
    setStatus("Drag failed: " + (err && err.message));
  }
}

function thumbImg(src) {
  const img = document.createElement("img");
  img.src = src;
  img.draggable = false;
  return img;
}

/** Rewrite one card's figures in place, after a load filled them in. */
function updateCardMeta(a) {
  const card = el.grid.querySelector('[data-path="' + cssEscape(a.path) + '"]');
  if (!card) return;
  const spans = card.querySelectorAll(".meta span");
  if (spans.length < 2) return;
  const figures = cardFigures(a);
  spans[0].textContent = figures.primary;
  spans[1].textContent = figures.secondary;
}

function renderGrid() {
  el.grid.className = layoutList ? "list" : "";
  const frag = document.createDocumentFragment();
  const groups = groupFiltered();
  const showHeads = groups.length > 1;

  for (const group of groups) {
    if (showHeads) frag.appendChild(groupHeader(group));
    for (const a of group.items) frag.appendChild(assetCard(a));
  }

  el.grid.innerHTML = "";
  el.grid.appendChild(frag);
}

/**
 * The card an arrow key lands on, in the order the library is DRAWN.
 *
 * `filtered` is scan order, but the grid is grouped by folder with geometry
 * first, so stepping through `filtered` jumped between folders on screen. The
 * DOM is the drawn order by definition. In the grid, Up/Down pick the nearest
 * card in the next row by column; rows are found by position because every
 * folder header restarts the columns.
 */
function neighbourCard(key) {
  const cards = Array.from(el.grid.querySelectorAll(".card"));
  if (!cards.length) return null;
  if (key === "Home") return cards[0];
  if (key === "End") return cards[cards.length - 1];
  const cur = selected ? cards.findIndex((c) => c.dataset.path === selected.path) : -1;
  if (cur === -1) return cards[0];

  const forward = key === "ArrowDown" || key === "ArrowRight";
  if (layoutList || key === "ArrowLeft" || key === "ArrowRight") {
    return cards[Math.max(0, Math.min(cards.length - 1, cur + (forward ? 1 : -1)))];
  }
  const r = cards[cur].getBoundingClientRect();
  let best = null;
  let bestDy = Infinity;
  let bestDx = Infinity;
  for (const c of cards) {
    const q = c.getBoundingClientRect();
    const dy = forward ? q.top - r.top : r.top - q.top;
    if (dy < 2) continue;
    const dx = Math.abs(q.left - r.left);
    if (dy < bestDy - 1 || (Math.abs(dy - bestDy) <= 1 && dx < bestDx)) {
      best = c;
      bestDy = dy;
      bestDx = dx;
    }
  }
  return best || cards[cur];
}

// -- Thumbnails --------------------------------------------------------------
//
// Cached to disk by content key (path + mtime + size), so a folder only pays
// the render cost once. The queue is drained one asset at a time between
// frames; the grid is fully usable the whole time because every card already
// has its real numbers from the header scan.

// A merged scene can be 80 MB / 800k triangles. Reading that over IPC and
// pushing it through a throwaway Babylon scene at startup, for every such file
// in the folder, is enough to take the renderer down -- and a 160px thumbnail
// of a whole level is not worth it anyway. Those get the glyph; the real
// numbers are already on the card from the header scan.
const THUMB_MAX_BYTES = 24 * 1024 * 1024;
const THUMB_MAX_TRIS = 400000;

// A 16k x 16k texture is a quarter of a gigabyte once Chromium has it as
// RGBA; that is not worth a 192 px tile either.
const THUMB_MAX_PIXELS = 64 * 1024 * 1024;

function thumbnailWorthIt(a) {
  if (a.size > THUMB_MAX_BYTES) return false;
  if (a.mesh && a.mesh.triangles > THUMB_MAX_TRIS) return false;
  if (a.image && a.image.pixels > THUMB_MAX_PIXELS) return false;
  return true;
}

/**
 * Texture thumbnails go through the browser decoder, not the Babylon scene:
 * a texture already IS a picture, so the tile is just a downscale of it, and
 * that is cheap enough to do for a whole folder.
 */
async function renderImageThumb(bytes, ext, size, header) {
  const blob = new Blob([bytes], { type: mimeFor(ext) });
  // With the header's dimensions known, the decoder downscales while it
  // decodes (off the main thread), instead of handing a full 4k bitmap to a
  // 2D canvas to shrink on the UI thread -- that drawImage was the 60-90 ms
  // long task per texture.
  const w = header && header.width;
  const h = header && header.height;
  const s = w && h ? Math.min(1, size / Math.max(w, h)) : 1;
  const bmp = s < 1
    ? await createImageBitmap(blob, {
        resizeWidth: Math.max(1, Math.round(w * s)),
        resizeHeight: Math.max(1, Math.round(h * s)),
        resizeQuality: "high",
      })
    : await createImageBitmap(blob);
  try {
    const scale = Math.min(1, size / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(bmp.width * scale));
    c.height = Math.max(1, Math.round(bmp.height * scale));
    const ctx = c.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    // PNG, not JPEG: a texture tile that silently loses its alpha would be a
    // lie about the asset, and these are 192 px.
    return c.toDataURL("image/png");
  } finally {
    bmp.close();
  }
}

/**
 * A font tile: "Aa" set in the font itself, with a smaller line under it.
 *
 * The letters are chosen from what the font actually covers, so a symbol or
 * a CJK-only font does not get a tile of the fallback face's "Aa" -- which
 * would be a picture of a different font with this one's name under it.
 */
async function renderFontThumb(bytes, info, size) {
  const ranges = (info && info.ranges) || null;
  const pick = (want, count) => {
    if (!ranges) return want;
    const kept = Array.from(want).filter((ch) => hasCodepoint(ranges, ch.codePointAt(0)));
    if (kept.length >= count) return kept.join("");
    const out = [];
    for (const [lo, hi] of ranges) {
      for (let cp = Math.max(lo, 0x21); cp <= hi && out.length < count; cp++) {
        // Controls and blanks (a symbol font's U+F020 is its space) would
        // leave the tile empty or off-centre.
        if ((cp >= 0x7f && cp <= 0xa0) || cp === 0xf020 || cp === 0x3000) continue;
        out.push(String.fromCodePoint(cp));
      }
      if (out.length >= count) break;
    }
    return out.join("");
  };
  const hero = pick("Aa", 2);
  const sub = pick("Rg 123", 4);

  const face = new FontFace("AVThumb" + (++fontSeq), bytes);
  await face.load();
  document.fonts.add(face);
  try {
    const c = document.createElement("canvas");
    c.width = size;
    c.height = size;
    const ctx = c.getContext("2d");
    const grad = ctx.createLinearGradient(0, 0, 0, size);
    grad.addColorStop(0, themeVar("--thumb-grad-1"));
    grad.addColorStop(1, themeVar("--thumb-grad-2"));
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    const family = '"' + face.family + '"';
    // Shrink the hero until it fits: a wide display face at a fixed size
    // runs off both edges of the tile.
    let px = Math.round(size * 0.46);
    ctx.font = px + "px " + family;
    const w = ctx.measureText(hero).width;
    if (w > size * 0.82) px = Math.max(12, Math.floor(px * (size * 0.82) / w));
    ctx.font = px + "px " + family;
    ctx.fillStyle = themeVar("--specimen");
    ctx.fillText(hero, size / 2, size * 0.6);
    ctx.font = Math.round(size * 0.12) + "px " + family;
    ctx.fillStyle = themeVar("--text-muted");
    ctx.fillText(sub, size / 2, size * 0.84);
    return c.toDataURL("image/png");
  } finally {
    document.fonts.delete(face);
  }
}

/** Binary search a sorted [[lo, hi], ...] code point list (font.js's shape). */
function hasCodepoint(ranges, cp) {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < ranges[mid][0]) hi = mid - 1;
    else if (cp > ranges[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

function mimeFor(ext) {
  return {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".bmp": "image/bmp",
  }[ext] || "application/octet-stream";
}

// Cached tiles are read back this many at a time, alongside rendering.
const THUMB_CACHE_READERS = 6;

/**
 * Fill every card's tile: cached ones from disk, the rest rendered.
 *
 * Which tiles are cached is ONE directory listing (cache:thumb-keys), so
 * rendering starts at once instead of after a sequential IPC round trip per
 * asset (2,378 of them before the first render, on a 2,690-file folder).
 * Cached tiles then stream in from a small pool while the renderer works,
 * and the renderer reads the NEXT asset's bytes while it draws this one, so
 * the GPU is never waiting on the disk.
 */
async function queueThumbs(token) {
  thumbsBusy = false;
  const want = assets.filter((a) =>
    (a.kind === "mesh" || a.kind === "image" || a.kind === "font") && a.ok && !a.thumb
  );
  if (!want.length) {
    el.thumbstat.textContent = "";
    return;
  }
  const have = new Set(await host.thumbKeys());
  if (token !== scanToken) return;

  const cached = [];
  const pending = [];
  let skipped = 0;
  for (const a of want) {
    if (have.has(a.key)) cached.push(a);
    else if (thumbnailWorthIt(a)) pending.push(a);
    else skipped++;
  }
  if (skipped) console.info("[AssetViewer] skipped " + skipped + " oversized thumbnail(s)");
  if (!pending.length && !cached.length) {
    el.thumbstat.textContent = "";
    return;
  }
  // In the order the grid DRAWS them (grouped by folder, meshes first), so
  // the library fills from the top down instead of in scan order.
  const drawn = new Map();
  el.grid.querySelectorAll(".card").forEach((c, i) => drawn.set(c.dataset.path, i));
  // Assets the current filter hides have no card and go last.
  const at = (a) => (drawn.has(a.path) ? drawn.get(a.path) : drawn.size);
  const byDrawn = (x, y) => at(x) - at(y);
  cached.sort(byDrawn);
  pending.sort(byDrawn);

  const loadCached = async () => {
    for (let i = 0; i < cached.length; i += THUMB_CACHE_READERS) {
      const batch = cached.slice(i, i + THUMB_CACHE_READERS);
      const urls = await Promise.all(batch.map((a) => host.getThumb(a.key)));
      if (token !== scanToken) return;
      batch.forEach((a, j) => {
        // A cache file that vanished since the listing is simply drawn.
        if (urls[j]) {
          a.thumb = urls[j];
          updateCardThumb(a);
        } else if (thumbnailWorthIt(a)) {
          pending.push(a);
        }
      });
    }
  };

  // Three sources, one tile: texture bytes go through the browser decoder,
  // glTF bytes through Babylon's loader, and .obj/.fbx through the
  // main-process readers that hand back plain geometry.
  const fetchSource = (a) => (GEOMETRY_EXTS.includes(a.ext)
    ? host.readMeshData(a.path)
    : host.readAssetBytes(a.path)).catch((err) => ({ error: err }));

  // One cursor over `pending`, which loadCached() may still append to: each
  // asset is attempted exactly once, a failure included.
  let cursor = 0;
  const renderPending = async () => {
    let prefetched = null;
    let prefetchedAt = -1;
    while (cursor < pending.length) {
      if (token !== scanToken) return;
      const i = cursor++;
      const a = pending[i];
      el.thumbstat.textContent = "thumbs " + i + "/" + pending.length;
      const source = await (prefetchedAt === i ? prefetched : fetchSource(a));
      if (cursor < pending.length) {
        prefetchedAt = cursor;
        prefetched = fetchSource(pending[cursor]);
      }
      if (token !== scanToken) return;
      try {
        if (source && source.error) throw source.error;
        if (a.kind === "mesh" && !thumbs) thumbs = new ThumbRenderer(192);
        const dataUrl = a.kind === "image"
          ? await renderImageThumb(source, a.ext, 192, a.image)
          : a.kind === "font"
            ? await renderFontThumb(source, a.font, 192)
            : await thumbs.render(source, a.ext);
        if (token !== scanToken) return;
        if (dataUrl) {
          a.thumb = dataUrl;
          updateCardThumb(a);
          host.putThumb(a.key, dataUrl);
        }
      } catch (err) {
        console.warn("[AssetViewer] thumbnail failed for", a.rel, err && err.message);
      }
      // Yield so clicks and scrolling stay responsive while the queue drains.
      await new Promise((r) => setTimeout(r, 0));
    }
  };

  thumbsBusy = true;
  // Both run together; a cache file that turned out to be gone is appended
  // to `pending`, and a second pass picks up anything appended after the
  // renderer had already run dry.
  await Promise.all([loadCached(), renderPending()]);
  if (token !== scanToken) return;
  await renderPending();
  if (token !== scanToken) return;
  thumbsBusy = false;
  el.thumbstat.textContent = "";
}

function updateCardThumb(a) {
  const card = el.grid.querySelector('[data-path="' + cssEscape(a.path) + '"]');
  if (!card) return;
  const holder = card.querySelector(".thumb");
  if (!holder) return;
  holder.innerHTML = "";
  holder.appendChild(thumbImg(a.thumb));
}

function cssEscape(s) {
  return s.replace(/["\\]/g, "\\$&");
}

// -- Context menu ------------------------------------------------------------

let ctxAsset = null;

function openContextMenu(x, y, a) {
  ctxAsset = a;
  const menu = $("ctxmenu");
  $("ctx-name").textContent = a.name;

  // Export only makes sense for a glTF that parsed cleanly: the exporter
  // rewrites a glTF document, and an .obj/.fbx has no such document.
  const canExport = exportable(a);
  for (const item of menu.querySelectorAll('.item[data-act^="export"]')) {
    item.classList.toggle("disabled", !canExport);
    item.title = canExport
      ? ""
      : a.kind === "mesh"
        ? "Export reads glTF only - " + a.ext.slice(1).toUpperCase() + " is view-and-measure here"
        : "";
  }

  menu.style.display = "block";
  // Measure first, then flip if the menu would run off screen.
  const rect = menu.getBoundingClientRect();
  menu.style.left = Math.min(x, window.innerWidth - rect.width - 4) + "px";
  menu.style.top = Math.min(y, window.innerHeight - rect.height - 4) + "px";
}

function closeContextMenu() {
  $("ctxmenu").style.display = "none";
  ctxAsset = null;
}

async function runExport(pivot) {
  const a = ctxAsset;
  if (!a) return;
  closeContextMenu();
  setStatus("Exporting " + a.name + " ...", null);
  try {
    const info = await host.exportForUnity({
      assetPath: a.path,
      pivot: pivot,
      strip: true,
      scale: 1,
      format: "obj",
    });
    if (!info) {
      setStatus(a.rel, null);
      return;
    }
    const dims = info.size.map((v) => fmtLen(v)).join(" x ");
    setStatus(
      "Exported " + info.format.toUpperCase() + ": " + info.destPath
        + (info.written.length > 1 ? "  (+ .mtl)" : ""),
      fmtBytes(info.outBytes) + "  " + dims + "  " + fmtCount(info.triangles) + " tris"
    );
    if (info.dropped.length) {
      console.info("[AssetViewer] dropped dead attributes:", info.dropped.join(", "));
    }
  } catch (err) {
    setStatus("Export failed: " + (err && err.message));
  }
}

function wireContextMenu() {
  const menu = $("ctxmenu");
  menu.addEventListener("click", (e) => {
    const item = e.target.closest(".item");
    if (!item || item.classList.contains("disabled") || !ctxAsset) return;
    const a = ctxAsset;
    switch (item.dataset.act) {
      case "reveal": closeContextMenu(); host.reveal(a.path); break;
      case "copy":
        closeContextMenu();
        host.copyPath(a.path);
        setStatus("Copied path: " + a.path, null);
        break;
      case "export-keep": runExport("keep"); break;
      case "export-center": runExport("center"); break;
      case "export-base": runExport("base"); break;
      case "export-dlg": closeContextMenu(); openExportDlg(); break;
      default: closeContextMenu();
    }
  });

  // Any click, scroll, resize or Escape dismisses it.
  document.addEventListener("pointerdown", (e) => {
    if (!menu.contains(e.target)) closeContextMenu();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeContextMenu();
  });
  el.grid.addEventListener("scroll", closeContextMenu);
  window.addEventListener("resize", closeContextMenu);
  window.addEventListener("blur", closeContextMenu);
}

// -- Selection ---------------------------------------------------------------

async function selectAsset(a) {
  selected = a;
  stopAudio();

  for (const card of el.grid.querySelectorAll(".card")) {
    const isSel = !!a && card.dataset.path === a.path;
    card.classList.toggle("sel", isSel);
    // Keyboard navigation and scripted selection can both land on a card that
    // is scrolled out of view, or half-cut at the edge of the scroller.
    if (isSel) card.scrollIntoView({ block: "nearest" });
  }

  if (!a) {
    showPane("empty");
    showViewportChrome(false);
    if (viewer) viewer.clear();
    renderHud(null);
    return;
  }

  renderHud(a);

  if (a.kind === "mesh") {
    showPane("mesh");
    await loadMesh(a);
  } else if (a.kind === "audio") {
    showViewportChrome(false);
    if (viewer) viewer.clear();
    showPane("audio");
    await loadAudio(a);
  } else if (a.kind === "image") {
    showViewportChrome(false);
    if (viewer) viewer.clear();
    showPane("image");
    await loadTexture(a);
  } else if (a.kind === "font") {
    showViewportChrome(false);
    if (viewer) viewer.clear();
    showPane("font");
    await loadFont(a);
  } else {
    showPane("empty");
  }
}

/**
 * Exactly one preview surface is visible at a time.
 *
 * Three kinds of asset now share the stage, and "hide the other one" written
 * at each call site is how a .png ended up drawn behind a stale waveform.
 */
function showPane(which) {
  el.empty.style.display = which === "empty" ? "flex" : "none";
  el.audiopane.style.display = which === "audio" ? "flex" : "none";
  el.imagepane.style.display = which === "image" ? "flex" : "none";
  el.fontpane.style.display = which === "font" ? "flex" : "none";
  if (which !== "image") disposeTexture();
  if (which !== "font") disposeFont();
}

/** The 3D chrome only makes sense while a mesh is on screen. */
function showViewportChrome(on) {
  // Shade/colour/overlay/view controls all act on the 3D viewport. Leaving them
  // live while a .ogg is selected invites a click that appears to do nothing.
  $("toolbar2").classList.toggle("dim", !on);
  el.viewbadge.style.display = on ? "flex" : "none";
  el.viewhelp.style.display = on ? "block" : "none";
  el.gizmo.style.display = on ? "block" : "none";
  el.scalebar.style.display = on ? "block" : "none";
  if (!on) {
    el.measurepanel.style.display = "none";
    el.anno.innerHTML = "";
    annoPool.length = 0;
  }
}

/** glTF is read by Babylon from bytes; OBJ and FBX arrive already parsed. */
const GEOMETRY_EXTS = [".obj", ".fbx"];

async function loadMesh(a) {
  if (!viewer) viewer = new Viewer(el.canvas);
  setStatus("Loading " + a.name + " ...");
  const t0 = performance.now();
  try {
    let bounds;
    if (GEOMETRY_EXTS.includes(a.ext)) {
      const data = await host.readMeshData(a.path);
      if (selected !== a) return;
      bounds = await viewer.loadGeometry(data);
      if (selected !== a) return;
      // The reader knows things the header scan could not: the exact triangle
      // count behind a compressed FBX array, whether the .mtl it named was
      // actually there, what the units were converted from.
      applyGeometryFacts(a, data);
    } else {
      const bytes = await host.readAssetBytes(a.path);
      if (selected !== a) return;
      bounds = await viewer.load(bytes, a.ext);
      if (selected !== a) return;
    }
    // A format that could not be measured during the scan gets its dimensions
    // from the geometry that is now on screen, the same way a texture's alpha
    // and an audio clip's peak arrive after decoding.
    if (bounds && a.mesh && !a.mesh.measured) applyMeasuredBounds(a, bounds);
    // ONE redraw, after every late fact has landed. Doing it inside the
    // measuring step instead meant a small OBJ -- already measured by the
    // scan, so never re-measured -- kept the panel it was given before the
    // load, and its missing .mtl was found but never shown.
    if (a.mesh) refreshAssetPanels(a);
    showPane("mesh");
    showViewportChrome(true);
    updateViewBadge();
    updateOverlays();
    const ms = Math.round(performance.now() - t0);
    setStatus(a.rel, "load " + ms + " ms");
  } catch (err) {
    setStatus("Load failed: " + (err && err.message));
    showPane("empty");
    el.emptymsg.textContent = "Could not load " + a.name + ": " + (err && err.message);
  }
}

/** Facts only the full read could establish, folded into the asset. */
function applyGeometryFacts(a, data) {
  if (!a.mesh || !data) return;
  if (typeof data.triangles === "number" && data.triangles > 0) {
    a.mesh.triangles = data.triangles;
    a.mesh.exactTriangles = true;
  }
  if (data.parts) a.mesh.parts = data.parts.length;
  if (data.format === "OBJ") {
    a.mesh.mtlFound = data.mtlFound;
    if (data.mtllib && !data.mtlFound) {
      pushWarning(a.mesh, {
        level: "warn",
        derived: true,
        text: "Material library " + data.mtllib + " is named by this OBJ but is not next to it - the colours are missing, not grey by choice",
      });
    }
  }
  if (data.converted) a.mesh.converted = data.converted;
}

/**
 * Dimensions measured from the loaded geometry.
 *
 * The bounds come back in VIEWPORT space, which is mirrored on Z against the
 * file (see the __root__ note in viewer.js). Size is unsigned and the pivot
 * distance is a length, so both survive the mirror unchanged -- but the raw
 * centre would not, which is why only these three are taken.
 */
function applyMeasuredBounds(a, bounds) {
  const size = [
    Math.abs(bounds.size.x), Math.abs(bounds.size.y), Math.abs(bounds.size.z),
  ];
  a.mesh.size = size;
  a.mesh.maxDim = Math.max(size[0], size[1], size[2]);
  a.mesh.pivotDist = Math.sqrt(
    bounds.center.x ** 2 + bounds.center.y ** 2 + bounds.center.z ** 2
  );
  a.mesh.measured = true;
  a.mesh.measuredOnLoad = true;

  if (a.mesh.maxDim > 100) {
    pushWarning(a.mesh, {
      level: "warn",
      derived: true,
      text: "Very large (" + fmtLen(a.mesh.maxDim) + ") once measured - check the export units",
    });
  }
  if (a.mesh.maxDim > 0 && a.mesh.pivotDist / a.mesh.maxDim > 0.5) {
    pushWarning(a.mesh, {
      level: "warn",
      derived: true,
      text: "Pivot far off-centre (" + fmtLen(a.mesh.pivotDist) + " from origin)",
    });
  }
}

/** Repaint everything that shows an asset's numbers, after they changed. */
function refreshAssetPanels(a) {
  if (selected === a) renderHud(a);
  updateCardMeta(a);
  updateCardFlags(a);
}

/** Add a warning once, keeping the worst-first order the panels rely on. */
function pushWarning(mesh, warning) {
  const order = { err: 0, warn: 1, info: 2 };
  mesh.warnings = (mesh.warnings || []).filter((w) => w.text !== warning.text);
  mesh.warnings.push(warning);
  mesh.warnings.sort((x, y) => order[x.level] - order[y.level]);
}

/**
 * Two lines rather than one long one: the first says what you are looking at
 * (mode, colour source, projection), the second what the picture MEANS (grid
 * spacing, handedness). Cramming both into a single run of interpuncts is how
 * the grid size ended up being the thing nobody ever read.
 */
function updateViewBadge() {
  if (!viewer) return;
  const modeName = { shaded: "SHADED", wireframe: "WIREFRAME", shadedWire: "SHADED WIRE" };
  const colorName = {
    single: "clay", material: "file materials", attribute: "vertex color",
    random: "random per mesh", orientation: "ORIENTATION blue=front red=back",
  };
  // The headline must describe WHAT IS ON SCREEN. Above the triangle budget the
  // wireframe twin is suppressed, so a headline of "SHADED WIRE" told the user
  // they were looking at topology when they were looking at a silhouette -- on
  // 4 of the 10 sample assets. Say the effective mode, and say why.
  const suppressed = !!viewer.wireSuppressed;
  const effective = suppressed ? "shaded" : viewer.mode;
  for (const id of ["m-both", "m-wire"]) {
    $(id).classList.toggle("unavail", suppressed);
    $(id).title = suppressed
      ? "Unavailable above 300,000 triangles - the overlay would cover the surface"
      : $(id).dataset.tip || $(id).title;
  }

  el.viewbadge.innerHTML = "";
  const chip = (text, cls, strong) => {
    const d = document.createElement("div");
    d.className = "chip" + (cls ? " " + cls : "");
    if (strong) {
      const b = document.createElement("b");
      b.textContent = strong;
      d.appendChild(b);
      d.appendChild(document.createTextNode(text));
    } else {
      d.textContent = text;
    }
    el.viewbadge.appendChild(d);
  };

  chip(
    "  \u00B7  " + (colorName[viewer.colorMode] || viewer.colorMode) +
      "  \u00B7  " + (viewer.projection === "ortho" ? "ORTHO" : "persp"),
    "",
    modeName[effective] || effective
  );

  const second = [];
  if (viewer.showGrid && viewer.gridStep) {
    second.push(
      "grid " + fmtLen(viewer.gridStep) + " / major " + fmtLen(viewer.gridMajorStep)
    );
  }
  second.push("Y up, left-handed (Unity)");
  chip(second.join("  \u00B7  "), "alt");

  if (suppressed) {
    chip(
      "wireframe unavailable: " + fmtCount(viewer.triangleCount) + " tris exceeds the " +
        fmtCount(300000) + " overlay budget",
      "alt warnchip"
    );
  }
}

// -- Viewport overlays -------------------------------------------------------
//
// Everything in here is DOM or 2D canvas drawn on top of the WebGL viewport,
// redrawn from viewer.onAfterRender so it can never drift out of step with the
// geometry it annotates. Doing it this way rather than in the 3D scene keeps
// labels crisp at any zoom, keeps them a constant size on screen, and costs no
// GPU work on an 800k-triangle asset.

/**
 * Corner orientation gizmo.
 *
 * On a symmetrical clay asset there is otherwise nothing in the picture that
 * says which way round you are looking, and "is the front of this prop +Z or
 * -Z" is a question you have to answer before you can place it in Unity. The
 * canvas is drawn at 2x and displayed at 1x so the discs stay sharp.
 */
function drawGizmo() {
  const c = el.gizmo;
  const ctx = c.getContext("2d");
  const cx = c.width / 2;
  const cy = c.height / 2;
  const len = c.width * 0.33;
  ctx.clearRect(0, 0, c.width, c.height);

  ctx.fillStyle = themeVar("--veil-soft");
  ctx.beginPath();
  ctx.arc(cx, cy, c.width * 0.46, 0, Math.PI * 2);
  ctx.fill();

  const axes = viewer.gizmoAxes();
  const defs = [
    { key: "x", label: "X", color: themeRgb("--axis-x") },
    { key: "y", label: "Y", color: themeRgb("--axis-y") },
    { key: "z", label: "Z", color: themeRgb("--axis-z") },
  ];
  const pts = [];
  for (const d of defs) {
    const a = axes[d.key];
    pts.push({ label: d.label, color: d.color, positive: true,
      x: cx + a.x * len, y: cy + a.y * len, depth: a.depth });
    pts.push({ label: d.label, color: d.color, positive: false,
      x: cx - a.x * len, y: cy - a.y * len, depth: -a.depth });
  }
  // The scene is left-handed, so view-space +Z points AWAY from the camera:
  // larger depth is farther, and must be drawn first to be overlapped.
  pts.sort((p, q) => q.depth - p.depth);

  ctx.lineCap = "round";
  // 0.145 of the canvas: Consolas' caps are 0.644 em, so at this size the axis
  // letters fill their dot without spilling over its edge.
  ctx.font = "bold " + Math.round(c.width * 0.145) + "px " + MONO;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  for (const p of pts) {
    const alpha = p.positive ? 0.95 : 0.4;
    ctx.strokeStyle = "rgba(" + p.color + "," + alpha + ")";
    ctx.lineWidth = p.positive ? 3 : 2;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();

    if (p.positive) {
      ctx.fillStyle = "rgb(" + p.color + ")";
      ctx.beginPath();
      ctx.arc(p.x, p.y, c.width * 0.085, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = themeVar("--gizmo-ink");
      ctx.fillText(p.label, p.x, p.y + 1);
    } else {
      ctx.fillStyle = themeVar("--veil-deep");
      ctx.strokeStyle = "rgba(" + p.color + ",0.55)";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(p.x, p.y, c.width * 0.05, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }
}

/**
 * Map-style scale bar.
 *
 * The grid already encodes scale, but only if you know its spacing; this turns
 * "how big is the thing on my screen" into a direct read. In perspective it is
 * only exact at the pivot depth, which is why it says so -- and why the Ortho
 * toggle exists next to it.
 */
function drawScaleBar() {
  const wpp = viewer.worldPerPixel(viewer.camera.target);
  if (!isFinite(wpp) || wpp <= 0) return;
  const nice = niceStep(wpp * 90);
  const px = Math.max(20, Math.min(260, Math.round(nice / wpp)));
  el.scalebarBar.style.width = px + "px";
  el.scalebarTxt.textContent =
    fmtLen(nice) + (viewer.projection === "ortho" ? "" : "  \u00B7  at pivot");
}

// Annotation nodes are pooled: the measure labels are repositioned on every
// rendered frame, and rebuilding the subtree each time would churn the DOM
// during an orbit for no reason.
const annoPool = [];
let annoUsed = 0;

function annoNode(cls) {
  let n = annoPool[annoUsed];
  if (!n) {
    n = document.createElement("div");
    annoPool[annoUsed] = n;
    el.anno.appendChild(n);
  }
  annoUsed++;
  n.className = cls;
  n.style.display = "block";
  // MUST clear the text. A pooled node that was a dimension label last frame
  // and is a 7px dot this frame keeps its old string, which then overflows the
  // dot and paints a phantom "W 75.31 cm" in the middle of the viewport -- with
  // no bounding box on screen to explain where it came from.
  n.textContent = "";
  return n;
}

function annoDot(world, pending) {
  const p = viewer.projectToScreen(world);
  if (!p) return null;
  const n = annoNode("dot2" + (pending ? " pending" : ""));
  n.style.left = p.x + "px";
  n.style.top = p.y + "px";
  return p;
}

// Placed label boxes for the current frame, in screen space. Used to push a new
// label clear of ones already down, and clear of the scale bar.
let annoBoxes = [];

/**
 * Keep a label inside the viewport and off whatever is already there.
 *
 * #anno clips to the viewport, so a label that projects near an edge used to be
 * sliced down to fragments -- a tag reading just "cm" floating at the frame
 * border. And two dimensions of the same size (28.60 cm twice on a square
 * section) landed 15 px apart, overprinting each other into one unreadable
 * smear. Clamp first, then push vertically until the box is clear.
 */
function placeLabel(x, y, wide, tall) {
  const vw = el.canvas.clientWidth || 1;
  const vh = el.canvas.clientHeight || 1;
  const halfW = wide / 2;
  const halfH = tall / 2;
  let px = Math.max(halfW + 4, Math.min(vw - halfW - 4, x));
  let py = Math.max(halfH + 4, Math.min(vh - halfH - 4, y));

  const hits = (cy) =>
    annoBoxes.some(
      (b) =>
        Math.abs(b.x - px) < (b.w + wide) / 2 + 2 &&
        Math.abs(b.y - cy) < (b.h + tall) / 2 + 2
    );

  if (!hits(py)) {
    annoBoxes.push({ x: px, y: py, w: wide, h: tall });
    return { x: px, y: py };
  }
  for (let step = 1; step <= 8; step++) {
    for (const dir of [-1, 1]) {
      const cy = py + dir * step * (tall + 3);
      if (cy < halfH + 4 || cy > vh - halfH - 4) continue;
      if (!hits(cy)) {
        annoBoxes.push({ x: px, y: cy, w: wide, h: tall });
        return { x: px, y: cy };
      }
    }
  }
  annoBoxes.push({ x: px, y: py, w: wide, h: tall });
  return { x: px, y: py };
}

/** dy nudges the label off the line it belongs to, so a span label and the
 *  axis-leg label that starts at the same point do not print on top of
 *  each other. */
function annoTag(world, text, cls, dy) {
  const p = viewer.projectToScreen(world);
  if (!p) return null;
  const n = annoNode("tag2" + (cls ? " " + cls : ""));
  n.textContent = text;
  // .tag2 is var(--fs-sm) = 11px, and every Consolas glyph is 0.55 em
  // wide, so the box is about 6 px per character plus the 12px of padding.
  const spot = placeLabel(p.x, p.y + (dy || 0), text.length * 11 * MONO_ADVANCE + 12, 18);
  n.style.left = spot.x + "px";
  n.style.top = spot.y + "px";
  return spot;
}

function midpoint(a, b) {
  return a.add(b).scale(0.5);
}

function drawAnnotations() {
  annoUsed = 0;
  const V = BABYLON.Vector3;
  // Reserve every piece of fixed viewport chrome, so a projected label can
  // never be printed on top of it or beside it where the two read as one fact
  // ("5 cm   30.01 cm" in the bottom-left corner was the scale bar and a
  // dimension pretending to be a pair).
  const vw = el.canvas.clientWidth || 1;
  const vh = el.canvas.clientHeight || 1;
  annoBoxes = [];
  const reserve = (x, y, w, h) => annoBoxes.push({ x, y, w, h });
  if (el.viewbadge.style.display !== "none") {
    const r = el.viewbadge.getBoundingClientRect();
    reserve(10 + r.width / 2, 10 + r.height / 2, r.width + 16, r.height + 14);
  }
  if (el.measurepanel.style.display !== "none") {
    const r = el.measurepanel.getBoundingClientRect();
    reserve(10 + r.width / 2, 76 + r.height / 2, r.width + 16, r.height + 12);
  }
  if (el.scalebar.style.display !== "none") reserve(90, vh - 24, 300, 52);
  if (el.viewhelp.style.display !== "none") reserve(vw - 170, vh - 18, 340, 34);

  // -- Measurements ---------------------------------------------------------
  const list = viewer.measurementList();
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    annoDot(m.a, false);
    annoDot(m.b, false);
    annoTag(midpoint(m.a, m.b), "#" + (i + 1) + "  " + fmtLen(m.distance), "", -13);
    // Per-axis legs are only labelled for the newest measurement: on five
    // overlapping rulers the numbers become the clutter they were meant to
    // replace.
    if (i === list.length - 1) annotateLegs(m);
  }

  if (viewer.pendingPoint) {
    annoDot(viewer.pendingPoint, true);
    if (viewer.hoverPoint) {
      const d = V.Distance(viewer.pendingPoint, viewer.hoverPoint);
      annoDot(viewer.hoverPoint, true);
      annoTag(midpoint(viewer.pendingPoint, viewer.hoverPoint), fmtLen(d), "");
    }
  }

  if (viewer.showBounds && viewer.bounds) drawDimensions();

  for (let i = annoUsed; i < annoPool.length; i++) annoPool[i].style.display = "none";
}

/**
 * Bounding-box dimensions, placed so they mean something.
 *
 * Three rules, each from a way the naive version failed:
 *  - An axis pointing nearly along the view has no readable extent on screen,
 *    so its label is noise: "D 28.60 cm" in a front elevation was always
 *    dumped in a corner with nothing to attach it to. Those are dropped.
 *  - Labels go on the midpoint of an edge that is actually FACING the camera,
 *    chosen per axis, rather than always on the min corner.
 *  - When the box is small on screen, three chips are bigger than the subject,
 *    so they collapse into one W x H x D chip above it.
 */
function drawDimensions() {
  const V = BABYLON.Vector3;
  const b = viewer.bounds;
  const fwd = viewer.camera.target.subtract(viewer.camera.position);
  if (fwd.lengthSquared() < 1e-12) return;
  fwd.normalize();

  // How big is the box on screen? Project all eight corners.
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let c = 0; c < 8; c++) {
    const p = viewer.projectToScreen(
      new V(c & 1 ? b.max.x : b.min.x, c & 2 ? b.max.y : b.min.y, c & 4 ? b.max.z : b.min.z)
    );
    if (!p) continue;
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y);
    maxY = Math.max(maxY, p.y);
  }
  const screenSpan = Math.hypot(maxX - minX, maxY - minY);

  const dims = fmtTriple(b.size.x, b.size.y, b.size.z);
  if (!isFinite(screenSpan) || screenSpan < 230) {
    annoTag(b.center, dims, "dim", -Math.max(18, (maxY - minY) / 2 + 14));
    return;
  }

  // Pick, per axis, the edge whose other two coordinates face the camera, so
  // the label sits on a visible edge rather than behind the model.
  const nearX = fwd.x > 0 ? b.min.x : b.max.x;
  const nearY = fwd.y > 0 ? b.min.y : b.max.y;
  const nearZ = fwd.z > 0 ? b.min.z : b.max.z;
  const midX = (b.min.x + b.max.x) / 2;
  const midY = (b.min.y + b.max.y) / 2;
  const midZ = (b.min.z + b.max.z) / 2;

  // cos(12 degrees) = 0.978: any axis more edge-on than that is unreadable.
  const readable = (component) => Math.abs(component) < 0.978;
  if (readable(fwd.x)) {
    annoTag(new V(midX, nearY, nearZ), "W " + fmtLen(b.size.x), "dim ax-x", 14);
  }
  if (readable(fwd.y)) {
    annoTag(new V(nearX, midY, nearZ), "H " + fmtLen(b.size.y), "dim ax-y", 0);
  }
  if (readable(fwd.z)) {
    annoTag(new V(nearX, nearY, midZ), "D " + fmtLen(b.size.z), "dim ax-z", 14);
  }
}

/** Label the axis-aligned staircase, skipping legs too short to matter. */
function annotateLegs(m) {
  const V = BABYLON.Vector3;
  const c1 = new V(m.b.x, m.a.y, m.a.z);
  const c2 = new V(m.b.x, m.b.y, m.a.z);
  const floor = m.distance * 0.02;
  const unit = " " + unitNameFor(m.distance);
  if (m.dx > floor) annoTag(midpoint(m.a, c1), fmtLenLike(m.dx, m.distance) + unit, "ax-x", 12);
  if (m.dy > floor) annoTag(midpoint(c1, c2), fmtLenLike(m.dy, m.distance) + unit, "ax-y", 12);
  if (m.dz > floor) annoTag(midpoint(c2, m.b), fmtLenLike(m.dz, m.distance) + unit, "ax-z", 12);
}

/** The measure readout. Driven by onMeasureChange, not by the frame loop. */
function renderMeasurePanel() {
  if (!viewer) return;
  const list = viewer.measurementList();
  const show = viewer.measureMode || list.length > 0;
  el.measurepanel.style.display = show ? "block" : "none";
  if (!show) return;

  el.measurerows.innerHTML = "";
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    const wrap = document.createElement("div");
    const top = document.createElement("div");
    top.className = "mrow";
    const n = document.createElement("span");
    n.className = "n";
    n.textContent = "#" + (i + 1);
    const d = document.createElement("span");
    d.className = "d";
    d.textContent = fmtLen(m.distance);
    top.appendChild(n);
    top.appendChild(d);

    // All three legs in the span's own unit, with the unit stated once.
    const axes = document.createElement("div");
    axes.className = "axes";
    const ax = (cls, label, value) => {
      const s = document.createElement("span");
      s.className = cls;
      s.textContent = label + " " + fmtLenLike(value, m.distance);
      axes.appendChild(s);
    };
    ax("x", "dx", m.dx);
    ax("y", "dy", m.dy);
    ax("z", "dz", m.dz);
    const unit = document.createElement("span");
    unit.className = "unit";
    unit.textContent = unitNameFor(m.distance);
    axes.appendChild(unit);

    wrap.appendChild(top);
    wrap.appendChild(axes);
    el.measurerows.appendChild(wrap);
  }

  el.measurehint.textContent = !viewer.measureMode
    ? "Measure is off - the readings above are kept."
    : viewer.pendingPoint
      ? "Click the second point. Esc cancels."
      : list.length
        ? "Click two points for another span. Ctrl+Z undo, Esc clear."
        : "Click a surface point to start." +
          (viewer.measureSnap ? " Snapping to nearest vertex." : "");
}

function updateOverlays() {
  if (!viewer || el.gizmo.style.display === "none") return;
  drawGizmo();
  drawScaleBar();
  drawAnnotations();
}

// -- HUD ---------------------------------------------------------------------

function row(k, v, cls) {
  const d = document.createElement("div");
  d.className = "row";
  const kk = document.createElement("span");
  kk.className = "k";
  kk.textContent = k;
  const vv = document.createElement("span");
  vv.className = "v" + (cls ? " " + cls : "");
  vv.textContent = v;
  // The value is clipped to one line, so the full text has to live somewhere.
  vv.title = v;
  d.appendChild(kk);
  d.appendChild(vv);
  return d;
}

function renderHud(a) {
  el.hudRows.innerHTML = "";
  el.hudAttrs.innerHTML = "";
  el.hudWarns.innerHTML = "";

  if (!a) {
    el.hudTitle.textContent = "Nothing selected";
    el.hudPath.textContent = "";
    return;
  }

  el.hudTitle.textContent = a.name + (a.hidden ? "   [hidden file]" : "");
  el.hudPath.textContent = a.rel;

  if (!a.ok) {
    el.hudRows.appendChild(row("Status", "unreadable", "bad"));
    el.hudRows.appendChild(row("Error", a.error || "unknown"));
    return;
  }

  if (a.kind === "mesh" && a.mesh) renderMeshHud(a.mesh, a);
  else if (a.kind === "audio") renderAudioHud(a);
  else if (a.kind === "image" && a.image) renderImageHud(a.image, a);
  else if (a.kind === "font" && a.font) renderFontHud(a.font, a);
}

function renderMeshHud(m, a) {
  const rows = el.hudRows;
  const format = m.format || "glTF";

  const dimRow = m.size
    ? row("Dimensions (W\u00D7H\u00D7D)", fmtTriple(m.size[0], m.size[1], m.size[2]))
    : row("Dimensions (W\u00D7H\u00D7D)", "measured when opened");
  dimRow.classList.add("wide");
  rows.appendChild(dimRow);
  if (m.pivotDist !== undefined) {
    rows.appendChild(
      row(
        "Pivot offset",
        fmtLen(m.pivotDist),
        m.maxDim > 0 && m.pivotDist / m.maxDim > 0.5 ? "bad" : ""
      )
    );
  }
  rows.appendChild(
    row(
      "Triangles",
      m.triangles
        ? (m.exactTriangles === false ? "~" : "") + fmtCount(m.triangles)
        : "-"
    )
  );
  rows.appendChild(row("Vertices", fmtCount(m.vertices)));

  // Only glTF answers all of these; OBJ and FBX each have their own row set.
  if (format === "glTF") {
    rows.appendChild(row("Meshes / primitives", m.meshes + " / " + m.primitives));
    rows.appendChild(row("Materials", String(m.materials)));
    rows.appendChild(row("Textures / images", m.textures + " / " + m.images));
    rows.appendChild(row("Animations / skins", m.animations + " / " + m.skins));
    rows.appendChild(
      row("Node transforms", m.unbakedTransforms === 0 ? "baked" : m.unbakedTransforms + " unbaked")
    );
    rows.appendChild(row("Format", "glTF " + m.gltfVersion));
  } else if (format === "OBJ") {
    rows.appendChild(row("Faces", fmtCount(m.faces) +
      (m.quads || m.ngons
        ? "  (" + [m.quads ? m.quads + " quad" : null, m.ngons ? m.ngons + " n-gon" : null]
          .filter(Boolean).join(", ") + ")"
        : "  (all triangles)")));
    rows.appendChild(row("Groups / objects", String(m.groups)));
    rows.appendChild(row("Materials used", m.materials ? String(m.materials) : "none"));
    rows.appendChild(
      row("Material library", m.mtllib
        ? m.mtllib + (m.mtlFound === false ? "  (MISSING)" : m.mtlFound ? "  (found)" : "")
        : "none", m.mtlFound === false ? "bad" : "")
    );
    rows.appendChild(row("Format", "Wavefront OBJ (text)"));
  } else if (format === "FBX") {
    rows.appendChild(row("Meshes", String(m.meshes) + (m.nurbs ? "  (+" + m.nurbs + " NURBS)" : "")));
    rows.appendChild(row("Nodes", String(m.models)));
    rows.appendChild(row("Materials", String(m.materials)));
    rows.appendChild(row("Textures / embedded", m.textures + " / " + m.images));
    rows.appendChild(row("Animation / deformers", m.animations + " / " + m.skins));
    rows.appendChild(
      row("File units", m.converted
        ? m.converted.unitName + " -> metres  (up " + m.converted.upAxis + ")"
        : m.unitName + "  (up " + m.upAxis + ")")
    );
    rows.appendChild(row("Format", "FBX " + m.fbxVersion + (m.fbxBinary ? " binary" : " ASCII"),
      m.fbxBinary ? "" : "bad"));
  }

  rows.appendChild(row("File size", fmtBytes(a.size)));
  if (m.extensionsUsed) {
    rows.appendChild(
      row("Extensions", m.extensionsUsed.length ? m.extensionsUsed.join(", ") : "none")
    );
  }
  if (m.generator) {
    const genRow = row("Generator", m.generator);
    genRow.classList.add("wide");
    rows.appendChild(genRow);
  }

  // Vertex attribute checklist -- the fastest way to spot an asset that will
  // import but can never be textured or lit properly.
  const standard = ["POSITION", "NORMAL", "TANGENT", "TEXCOORD_0", "TEXCOORD_1", "COLOR_0", "JOINTS_0", "WEIGHTS_0"];
  for (const key of standard) {
    const has = m.attributes.indexOf(key) !== -1;
    // Only show the optional ones when present; always show the critical three.
    const critical = key === "POSITION" || key === "NORMAL" || key === "TEXCOORD_0";
    if (!has && !critical) continue;
    const chip = document.createElement("span");
    chip.className = "chip " + (has ? "yes" : "no");
    chip.textContent = (has ? "\u2713 " : "\u2717 ") + key;
    el.hudAttrs.appendChild(chip);
  }

  renderWarnings(m.warnings);
}

function renderAudioHud(a) {
  const rows = el.hudRows;
  const info = a.audio || {};
  rows.appendChild(row("Duration", info.duration ? fmtTime(info.duration) : "-"));
  rows.appendChild(row("Codec", info.codec || a.ext.replace(".", "").toUpperCase()));
  // kHz here too: the chip row above the waveform says 44.1 kHz, and the same
  // number written as 44100 Hz two panels away just looks like a different fact.
  rows.appendChild(
    row("Sample rate", info.sampleRate ? (info.sampleRate / 1000).toFixed(1) + " kHz" : "-")
  );
  rows.appendChild(
    row("Channels", info.channels ? (info.channels === 1 ? "1 (mono)" : info.channels + " (stereo)") : "-")
  );
  rows.appendChild(row("File size", fmtBytes(a.size)));
  if (info.decodedRate && info.sampleRate && info.decodedRate !== info.sampleRate) {
    rows.appendChild(
      row("Playback (resampled)", (info.decodedRate / 1000).toFixed(1) + " kHz")
    );
  }

  if (info.peak !== undefined) {
    rows.appendChild(
      row(
        "Peak level",
        (info.peak >= 0.999 ? "0.0 dBFS (full scale)" : dbfs(info.peak)),
        info.peak >= 0.999 ? "bad" : ""
      )
    );
  }

  const warnings = [];
  if (info.peak >= 0.999) {
    warnings.push({
      level: "warn",
      text: "Peaks at 0 dBFS - anything mixed on top of this will clip; leave 3-6 dB of headroom",
    });
  }
  if (/loop(ing)?/i.test(a.name)) {
    warnings.push({
      level: "info",
      text: "Name suggests a loop - enable Loop and listen for a click at the seam",
    });
  }
  if (info.sampleRate && info.sampleRate < 44100) {
    warnings.push({
      level: "info",
      text: "Low sample rate (" + (info.sampleRate / 1000) + " kHz) - fine for ambience, thin for detailed SFX",
    });
  }
  if (info.channels === 2) {
    warnings.push({
      level: "warn",
      text: "Stereo - Unity downmixes to mono for 3D spatialised sources, so half this file is wasted unless it stays 2D",
    });
  }
  renderWarnings(warnings);
}

/**
 * The texture panel.
 *
 * Written to answer the three questions you open a texture to answer: what
 * will the importer do with it (dimensions, power of two, block alignment),
 * what will it cost (file bytes vs VRAM bytes), and is the alpha channel
 * actually carrying anything. The last one needs the pixels, so it appears
 * the moment the decode finishes.
 */
function renderImageHud(m, a) {
  const rows = el.hudRows;
  const dimRow = row("Dimensions", m.width + " \u00D7 " + m.height + " px", m.pot ? "" : "bad");
  dimRow.classList.add("wide");
  rows.appendChild(dimRow);
  rows.appendChild(row("Format", m.format + " " + (m.colorName || "")));
  rows.appendChild(row("Bit depth", m.bitDepth + " bit/channel"));
  rows.appendChild(row("Aspect", m.square ? "1:1 (square)" : m.aspect.toFixed(3) + " : 1"));
  rows.appendChild(row("Power of two", m.pot ? "yes" : "no", m.pot ? "good" : "bad"));
  rows.appendChild(
    row("Block compression", m.blockAligned ? "usable (x4)" : "blocked (not x4)",
      m.blockAligned ? "good" : "bad")
  );
  rows.appendChild(row("Alpha channel", alphaSummary(m), m.alpha && !m.alphaUsed ? "bad" : ""));
  rows.appendChild(row("File size", fmtBytes(a.size)));
  rows.appendChild(row("Bytes per pixel", m.bytesPerPixel.toFixed(2) + " B"));
  // The number that decides whether a texture fits in a budget: on the GPU it
  // is not the compressed file, it is width x height x 4 (plus the mip chain).
  rows.appendChild(row("VRAM RGBA32 + mips", fmtBytes(m.vramMipBytes)));
  if (m.animated) rows.appendChild(row("Frames", "animated (first frame imported)"));

  for (const chip of [
    { on: m.pot, label: "POT" },
    { on: m.blockAligned, label: "x4" },
    { on: m.square, label: "SQUARE" },
    { on: !!m.alpha, label: "ALPHA" },
  ]) {
    const c = document.createElement("span");
    c.className = "chip " + (chip.on ? "yes" : "no");
    c.textContent = (chip.on ? "\u2713 " : "\u2717 ") + chip.label;
    el.hudAttrs.appendChild(c);
  }

  renderWarnings(m.warnings);
}

/**
 * The findings the header cannot produce, folded into the asset's own warning
 * list once its pixels have been read.
 *
 * They go into `a.image.warnings` rather than staying local to the panel, so
 * the library dot, the flagged filter and the exported report all agree with
 * what the panel says. A texture nobody has opened keeps its header-only
 * verdict -- decoding a whole folder to find out would defeat the scan.
 */
function mergeDerivedWarnings(m) {
  // library-rows.js, so asset-report.js words the same findings identically.
  LibraryRows.mergeDerivedWarnings(m);
}

/** Repaint one card's flag dot in place, without rebuilding the whole grid. */
function updateCardFlags(a) {
  const card = el.grid.querySelector('[data-path="' + cssEscape(a.path) + '"]');
  if (!card) return;
  const warnings = warningsOf(a);
  const level = worstLevel(warnings);
  const existing = card.querySelector(".dot");
  if (level === "ok") {
    if (existing) existing.remove();
    return;
  }
  const dot = existing || card.appendChild(document.createElement("span"));
  dot.className = "dot " + level;
  dot.title = warnings.map((w) => w.text).join("\n");
}

function alphaSummary(m) {
  if (!m.alpha) return "none (opaque format)";
  if (m.alphaUsed === undefined) return "present";
  if (!m.alphaUsed) return "present but unused (all 255)";
  const bits = [Math.round(m.transparentPct) + "% clear"];
  if (m.partialPct >= 0.5) bits.push(Math.round(m.partialPct) + "% partial");
  else bits.push("hard edges");
  return "in use - " + bits.join(", ");
}

function renderWarnings(warnings) {
  el.hudWarns.innerHTML = "";
  for (const w of warnings || []) {
    const d = document.createElement("div");
    d.className = "warn-item " + w.level;
    const tag = document.createElement("span");
    tag.className = "tag";
    tag.textContent = w.level === "err" ? "FAIL" : w.level === "warn" ? "WARN" : "INFO";
    const msg = document.createElement("span");
    msg.className = "msg";
    msg.textContent = w.text;
    d.appendChild(tag);
    d.appendChild(msg);
    el.hudWarns.appendChild(d);
  }
}

// -- Textures ----------------------------------------------------------------
//
// A texture viewer is not an image viewer: the questions are "what is in the
// alpha channel", "what does this texel actually contain" and "is this 1:1 or
// am I looking at a resample". So this draws with nearest-neighbour above 100%,
// puts a checkerboard behind transparency, isolates single channels, and reads
// out the texel under the cursor. Everything is drawn by hand into a canvas
// rather than shown as an <img>, because an <img> can do none of that.

// 32 megapixels is 128 MB of RGBA. Above that the pixels are left on the GPU
// side: the texture still displays, but the eyedropper and channel isolation
// (which both need a CPU copy) switch off rather than allocating half a gig.
const PIXEL_SCAN_MAX = 32 * 1024 * 1024;
const ZOOM_MIN = 0.02;
const ZOOM_MAX = 64;

let imgBitmap = null;
let imgData = null;              // 1:1 ImageData: eyedropper + channel source
let imgChannelCanvas = {};       // channel -> greyscale canvas, built on demand
let imgChannel = "rgb";
let imgZoom = 1;
let imgPan = { x: 0, y: 0 };     // top-left of the image, in canvas CSS pixels
let imgChecker = true;
let imgHover = null;             // texel under the cursor
let imgError = null;
let checkerPattern = null;

function disposeTexture() {
  if (imgBitmap) imgBitmap.close();
  imgBitmap = null;
  imgData = null;
  imgChannelCanvas = {};
  imgHover = null;
  imgError = null;
}

/**
 * The readout with nothing under the cursor. It used to be an empty swatch
 * box and a lone "-", which read as a broken control rather than as an
 * invitation to hover.
 */
function idleReadout() {
  el.imgswatch.style.display = "none";
  el.imgtext.textContent = !imgBitmap
    ? ""
    : imgData ? "hover for texel colour" : "hover for texel position";
  el.imgtext.classList.add("idle");
}

async function loadTexture(a) {
  disposeTexture();
  idleReadout();
  renderImageHead(a);
  drawTexture();
  setStatus("Decoding " + a.name + " ...");

  try {
    const bytes = await host.readAssetBytes(a.path);
    if (selected !== a) return;
    const bmp = await createImageBitmap(new Blob([bytes], { type: mimeFor(a.ext) }));
    if (selected !== a) {
      bmp.close();
      return;
    }
    imgBitmap = bmp;

    // The header said how many channels there are; only the pixels can say
    // whether the alpha one is doing anything.
    imgData = readPixels(bmp);
    if (imgData) {
      Object.assign(a.image, analyseAlpha(imgData));
      mergeDerivedWarnings(a.image);
      updateCardFlags(a);
    }
    // A decoder that disagrees with the header means a malformed file, and the
    // pixels are the truth.
    a.image.width = bmp.width;
    a.image.height = bmp.height;

    renderHud(a);
    renderImageHead(a);
    setChannel("rgb");
    fitTexture();
    setImageButtons();
    idleReadout();
    setStatus(a.rel, bmp.width + "\u00D7" + bmp.height + "  " + fmtBytes(a.size));
  } catch (err) {
    // The header parsed but the pixels did not: a truncated or mislabelled
    // file. Say so on the canvas, not only in the status bar.
    imgError = (err && err.message) || "unknown decode error";
    setStatus("Decode failed: " + imgError);
    idleReadout();
    drawTexture();
  }
}

function readPixels(bmp) {
  if (bmp.width * bmp.height > PIXEL_SCAN_MAX) return null;
  const c = document.createElement("canvas");
  c.width = bmp.width;
  c.height = bmp.height;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bmp, 0, 0);
  return ctx.getImageData(0, 0, bmp.width, bmp.height);
}

/**
 * How much of the alpha channel is real.
 *
 * Three answers matter to an importer: unused (every texel 255, so the channel
 * is pure waste), binary (only 0 and 255, so a cutout shader will do), or
 * genuinely graded (needs blending). Big textures are sampled rather than
 * walked -- a 4k texture is 16 M texels and the percentages do not change.
 */
function analyseAlpha(data) {
  const px = data.data;
  const texels = px.length / 4;
  const stride = Math.max(1, Math.floor(texels / 4e6));
  const step = stride * 4;
  let min = 255;
  let clear = 0;
  let partial = 0;
  let seen = 0;
  for (let i = 3; i < px.length; i += step) {
    const v = px[i];
    if (v < min) min = v;
    if (v === 0) clear++;
    else if (v < 255) partial++;
    seen++;
  }
  return {
    alphaMin: min,
    alphaUsed: min < 255,
    alphaBinary: min < 255 && partial === 0,
    transparentPct: seen ? (clear / seen) * 100 : 0,
    partialPct: seen ? (partial / seen) * 100 : 0,
  };
}

/** The strip above the texture: what this file is, before you zoom into it. */
function renderImageHead(a) {
  el.imgname.textContent = a ? a.rel : "-";
  el.imgchips.innerHTML = "";
  if (!a || !a.image) return;
  const m = a.image;
  const chips = [
    { text: m.format },
    { text: m.width + "\u00D7" + m.height },
    { text: m.colorName || "" },
    { text: m.bitDepth + " bit" },
    { text: fmtBytes(a.size) },
  ];
  if (m.alpha) {
    chips.push({
      text: m.alphaUsed === false ? "alpha unused" : m.alphaBinary ? "alpha cutout" : "alpha",
      cls: m.alphaUsed === false ? "clip" : "alphachip",
    });
  }
  if (!m.pot) chips.push({ text: "NPOT", cls: "clip" });
  for (const c of chips) {
    if (!c.text) continue;
    const s = document.createElement("span");
    if (c.cls) s.className = c.cls;
    s.textContent = c.text;
    el.imgchips.appendChild(s);
  }
}

function makeChecker(ctx) {
  if (checkerPattern) return checkerPattern;
  const c = document.createElement("canvas");
  c.width = 16;
  c.height = 16;
  const g = c.getContext("2d");
  g.fillStyle = themeVar("--checker-a");
  g.fillRect(0, 0, 16, 16);
  g.fillStyle = themeVar("--checker-b");
  g.fillRect(0, 0, 8, 8);
  g.fillRect(8, 8, 8, 8);
  checkerPattern = ctx.createPattern(c, "repeat");
  return checkerPattern;
}

/** Greyscale view of one channel, built once per texture and cached. */
function channelCanvas(ch) {
  if (imgChannelCanvas[ch]) return imgChannelCanvas[ch];
  if (!imgData) return imgBitmap;
  const index = { r: 0, g: 1, b: 2, a: 3 }[ch];
  const src = imgData.data;
  const out = new ImageData(imgData.width, imgData.height);
  const dst = out.data;
  for (let i = 0; i < src.length; i += 4) {
    const v = src[i + index];
    dst[i] = v;
    dst[i + 1] = v;
    dst[i + 2] = v;
    dst[i + 3] = 255;
  }
  const c = document.createElement("canvas");
  c.width = out.width;
  c.height = out.height;
  c.getContext("2d").putImageData(out, 0, 0);
  imgChannelCanvas[ch] = c;
  return c;
}

function drawTexture() {
  const canvas = el.imgcanvas;
  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.clientWidth || 600;
  const cssH = canvas.clientHeight || 400;
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);
  ctx.fillStyle = themeVar("--well");
  ctx.fillRect(0, 0, cssW, cssH);

  if (!imgBitmap) {
    ctx.fillStyle = imgError ? themeVar("--err") : themeVar("--text-muted");
    ctx.font = "12px " + MONO;
    ctx.textAlign = "center";
    ctx.fillText(imgError ? "cannot decode: " + imgError : "decoding...", cssW / 2, cssH / 2);
    ctx.restore();
    return;
  }

  const w = imgBitmap.width * imgZoom;
  const h = imgBitmap.height * imgZoom;
  const x = imgPan.x;
  const y = imgPan.y;

  if (imgChecker && imgChannel === "rgb") {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.fillStyle = makeChecker(ctx);
    ctx.fillRect(x, y, w, h);
    ctx.restore();
  }

  // Smoothing OFF above 100%: a magnified texture must show its texels, not a
  // bilinear guess about them -- that is the whole reason to zoom in here.
  ctx.imageSmoothingEnabled = imgZoom < 1;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(imgChannel === "rgb" ? imgBitmap : channelCanvas(imgChannel), x, y, w, h);

  // A dark texture on a dark well needs an edge, or you cannot tell where the
  // image stops and the background starts.
  ctx.strokeStyle = themeVar("--img-edge");
  ctx.lineWidth = 1;
  ctx.strokeRect(x - 0.5, y - 0.5, w + 1, h + 1);

  // Texel grid, once a texel is big enough to own a cell.
  if (imgZoom >= 8) {
    ctx.strokeStyle = themeVar("--texel-grid");
    ctx.beginPath();
    const x0 = Math.max(x, 0);
    const x1 = Math.min(x + w, cssW);
    const y0 = Math.max(y, 0);
    const y1 = Math.min(y + h, cssH);
    for (let tx = Math.max(0, Math.floor((0 - x) / imgZoom)); ; tx++) {
      const px = Math.round(x + tx * imgZoom) + 0.5;
      if (px > x1) break;
      if (px >= x0) {
        ctx.moveTo(px, y0);
        ctx.lineTo(px, y1);
      }
    }
    for (let ty = Math.max(0, Math.floor((0 - y) / imgZoom)); ; ty++) {
      const py = Math.round(y + ty * imgZoom) + 0.5;
      if (py > y1) break;
      if (py >= y0) {
        ctx.moveTo(x0, py);
        ctx.lineTo(x1, py);
      }
    }
    ctx.stroke();
  }

  // The texel under the cursor, so the readout and the picture agree.
  if (imgHover && imgZoom >= 3) {
    ctx.strokeStyle = themeVar("--rule");
    ctx.lineWidth = 1;
    ctx.strokeRect(
      Math.round(x + imgHover.x * imgZoom) - 0.5,
      Math.round(y + imgHover.y * imgZoom) - 0.5,
      Math.max(2, imgZoom) + 1,
      Math.max(2, imgZoom) + 1
    );
  }
  ctx.restore();
}

function updateZoomLabel() {
  const pct = imgZoom >= 1 ? Math.round(imgZoom * 100) : Math.round(imgZoom * 1000) / 10;
  el.imgzoom.textContent = pct + "%";
}

function centreTexture() {
  if (!imgBitmap) return;
  imgPan.x = Math.round((el.imgcanvas.clientWidth - imgBitmap.width * imgZoom) / 2);
  imgPan.y = Math.round((el.imgcanvas.clientHeight - imgBitmap.height * imgZoom) / 2);
}

/**
 * Fit, with one rule: an UPSCALE snaps to a whole multiple.
 *
 * A 64x64 icon blown up by 7.3 to fill the pane is a blurry lie about its
 * texels; at 7 it is the texture, bigger. Downscales are left exact, because
 * there is no honest integer answer there anyway.
 */
function fitTexture() {
  if (!imgBitmap) return;
  const cw = el.imgcanvas.clientWidth || 1;
  const chh = el.imgcanvas.clientHeight || 1;
  const pad = 20;
  const raw = Math.min((cw - pad) / imgBitmap.width, (chh - pad) / imgBitmap.height);
  imgZoom = raw >= 1 ? Math.max(1, Math.floor(raw)) : Math.max(ZOOM_MIN, raw);
  centreTexture();
  drawTexture();
  updateZoomLabel();
}

/** Zoom about a point, so the texel under the cursor stays under the cursor. */
function setZoom(next, ax, ay) {
  if (!imgBitmap) return;
  const z = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, next));
  const px = ax === undefined ? el.imgcanvas.clientWidth / 2 : ax;
  const py = ay === undefined ? el.imgcanvas.clientHeight / 2 : ay;
  const tx = (px - imgPan.x) / imgZoom;
  const ty = (py - imgPan.y) / imgZoom;
  imgZoom = z;
  imgPan.x = px - tx * z;
  imgPan.y = py - ty * z;
  drawTexture();
  updateZoomLabel();
}

function setChannel(ch) {
  // Isolating a channel needs the CPU copy of the pixels; without it the only
  // honest answer is the whole image.
  imgChannel = ch === "rgb" || imgData ? ch : "rgb";
  for (const id of ["i-rgb", "i-r", "i-g", "i-b", "i-a"]) {
    $(id).classList.toggle("on", id === "i-" + imgChannel);
  }
  drawTexture();
}

/** A control that cannot work on this texture must not look like it can. */
function setImageButtons() {
  const noPixels = !imgData;
  for (const id of ["i-r", "i-g", "i-b", "i-a"]) {
    $(id).disabled = noPixels;
  }
  $("i-checker").classList.toggle("on", imgChecker);
}

function textureReadout(evt) {
  if (!imgBitmap) return;
  const rect = el.imgcanvas.getBoundingClientRect();
  const x = evt.clientX - rect.left;
  const y = evt.clientY - rect.top;
  const tx = Math.floor((x - imgPan.x) / imgZoom);
  const ty = Math.floor((y - imgPan.y) / imgZoom);
  const inside = tx >= 0 && ty >= 0 && tx < imgBitmap.width && ty < imgBitmap.height;
  imgHover = inside ? { x: tx, y: ty } : null;

  if (inside) el.imgtext.classList.remove("idle");
  if (!inside) {
    idleReadout();
  } else if (!imgData) {
    el.imgtext.textContent = tx + "," + ty;
    el.imgswatch.style.display = "none";
  } else {
    el.imgswatch.style.display = "";
    const i = (ty * imgData.width + tx) * 4;
    const d = imgData.data;
    const hex = "#" + [d[i], d[i + 1], d[i + 2]]
      .map((v) => v.toString(16).padStart(2, "0")).join("").toUpperCase();
    el.imgswatch.style.background = "rgb(" + d[i] + "," + d[i + 1] + "," + d[i + 2] + ")";
    el.imgtext.textContent =
      String(tx).padStart(5) + "," + String(ty).padEnd(5) + " " + hex +
      "  A" + String(d[i + 3]).padStart(4);
  }
  if (imgZoom >= 3) drawTexture();
}

function wireTexturePane() {
  const canvas = el.imgcanvas;
  let panning = false;
  let panFrom = null;

  canvas.addEventListener("pointerdown", (e) => {
    if (!imgBitmap) return;
    panning = true;
    panFrom = { x: e.clientX - imgPan.x, y: e.clientY - imgPan.y };
    canvas.classList.add("panning");
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (panning && panFrom) {
      imgPan.x = e.clientX - panFrom.x;
      imgPan.y = e.clientY - panFrom.y;
      drawTexture();
    }
    textureReadout(e);
  });
  const endPan = (e) => {
    panning = false;
    canvas.classList.remove("panning");
    if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
  };
  canvas.addEventListener("pointerup", endPan);
  canvas.addEventListener("pointercancel", endPan);
  canvas.addEventListener("pointerleave", () => {
    imgHover = null;
    idleReadout();
    drawTexture();
  });

  canvas.addEventListener("wheel", (e) => {
    if (!imgBitmap) return;
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    // Halve/double steps: powers of two are the only zoom levels at which a
    // texture's texels land on whole pixels.
    const factor = Math.pow(2, -Math.sign(e.deltaY) * 0.5);
    setZoom(imgZoom * factor, e.clientX - rect.left, e.clientY - rect.top);
  }, { passive: false });

  $("i-fit").addEventListener("click", fitTexture);
  $("i-one").addEventListener("click", () => {
    setZoom(1);
    centreTexture();
    drawTexture();
  });
  $("i-in").addEventListener("click", () => setZoom(imgZoom * 2));
  $("i-out").addEventListener("click", () => setZoom(imgZoom / 2));
  $("i-rgb").addEventListener("click", () => setChannel("rgb"));
  $("i-r").addEventListener("click", () => setChannel("r"));
  $("i-g").addEventListener("click", () => setChannel("g"));
  $("i-b").addEventListener("click", () => setChannel("b"));
  $("i-a").addEventListener("click", () => setChannel("a"));
  $("i-checker").addEventListener("click", () => {
    imgChecker = !imgChecker;
    $("i-checker").classList.toggle("on", imgChecker);
    drawTexture();
  });
}

// -- Fonts -------------------------------------------------------------------
//
// The font you click is handed to Chromium whole, as a FontFace built from its
// bytes (no URL, so the CSP's font-src never applies), and the pane is plain
// DOM text set in it -- real shaping, kerning and colour glyphs, not a canvas
// imitation. Everything the importer cares about came from the table scan in
// font.js; the pane's job is the part a table cannot answer: what it LOOKS
// like, and which of your characters it does not have.

const FONT_WATERFALL = [12, 16, 20, 28, 36, 48, 72];
// The grid is DOM, three nodes a cell; a CJK font maps 20k+ code points.
const GLYPH_GRID_MAX = 3000;
const FONT_SAMPLE_DEFAULT = "The quick brown fox jumps over the lazy dog";
const FONT_PARAGRAPH =
  "Sphinx of black quartz, judge my vow. Pack my box with five dozen liquor jugs. " +
  "How vexingly quick daft zebras jump! The five boxing wizards jump quickly. " +
  "Jackdaws love my big sphinx of quartz. 0123456789 (+-=) [$\u20AC\u00A3] {@#&*}";
const FONT_CHARSETS = [
  "ABCDEFGHIJKLMNOPQRSTUVWXYZ",
  "abcdefghijklmnopqrstuvwxyz",
  "0123456789 !\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~",
  // The accented letters a European localisation reaches for first.
  "\u00C0\u00C1\u00C4\u00C7\u00C9\u00CD\u00D1\u00D3\u00D6\u00DA\u00DC \u00E0\u00E1\u00E4\u00E7\u00E9\u00ED\u00F1\u00F3\u00F6\u00FA\u00FC\u00DF \u20AC\u00A3\u00A5\u00A9\u00AE\u00B0\u2026\u201C\u201D",
];
const WEIGHT_NAMES = {
  100: "Thin", 200: "ExtraLight", 300: "Light", 400: "Regular", 500: "Medium",
  600: "SemiBold", 700: "Bold", 800: "ExtraBold", 900: "Black",
};
const WIDTH_NAMES = ["", "UltraCondensed", "ExtraCondensed", "Condensed", "SemiCondensed",
  "Normal", "SemiExpanded", "Expanded", "ExtraExpanded", "UltraExpanded"];

let fontSeq = 0;
let fontFace = null;
let fontError = null;
let fontView = "spec";
let fontAxes = {};

function disposeFont() {
  if (fontFace) document.fonts.delete(fontFace);
  fontFace = null;
  fontError = null;
}

async function loadFont(a) {
  disposeFont();
  fontAxes = {};
  el.fontwell.textContent = "";
  renderFontHead(a);
  renderAxisControls(a.font);
  setStatus("Loading " + a.name + " ...");
  try {
    // A WOFF2 over the scan budget arrives with its header only; its tables
    // are read now, for this one file, and folded back into the library.
    if (a.font && !a.font.measured) {
      const full = await host.readFontFacts(a.path);
      if (selected !== a) return;
      if (full) {
        a.font = full;
        renderHud(a);
        updateCardFlags(a);
        updateCardMeta(a);
        renderFontHead(a);
        renderAxisControls(a.font);
      }
    }
    const bytes = await host.readAssetBytes(a.path);
    if (selected !== a) return;
    const face = new FontFace("AVFont" + (++fontSeq), bytes);
    await face.load();
    if (selected !== a) return;
    document.fonts.add(face);
    fontFace = face;
    drawFont();
    setStatus(a.rel, (a.font && a.font.glyphs ? fmtCount(a.font.glyphs) + " glyphs  " : "") + fmtBytes(a.size));
  } catch (err) {
    if (selected !== a) return;
    fontError = (err && err.message) || "unknown error";
    setStatus("Font failed to load: " + fontError);
    drawFont();
  }
}

/** The strip above the well: what this font is, before you read a word of it. */
function renderFontHead(a) {
  el.fontname.textContent = a ? a.rel : "-";
  el.fontchips.textContent = "";
  const f = a && a.font;
  if (!f) return;
  const chips = [
    { text: f.container },
    { text: [f.family, f.subfamily].filter(Boolean).join(" ") },
    { text: f.glyphs ? fmtCount(f.glyphs) + " glyphs" : "" },
    { text: fmtBytes(a.size) },
  ];
  if (f.variable) chips.push({ text: "variable", cls: "varchip" });
  if (f.container === "WOFF" || f.container === "WOFF2") chips.push({ text: "not Unity-native", cls: "clip" });
  if (f.embedding === "restricted") chips.push({ text: "embedding restricted", cls: "clip" });
  for (const c of chips) {
    if (!c.text) continue;
    const s = document.createElement("span");
    if (c.cls) s.className = c.cls;
    s.textContent = c.text;
    el.fontchips.appendChild(s);
  }
}

/** One slider per visible variation axis; the default instance is where they start. */
function renderAxisControls(f) {
  const box = $("f-axes");
  box.textContent = "";
  if (!f || !f.variable) return;
  for (const ax of f.axes) {
    if (ax.hidden || !(ax.max > ax.min)) continue;
    const label = document.createElement("label");
    label.title = (ax.name || ax.tag) + ": " + trimNum(ax.min, 2) + " to " + trimNum(ax.max, 2) +
      ", default " + trimNum(ax.def, 2);
    const tag = document.createElement("span");
    tag.textContent = ax.tag.trim();
    const input = document.createElement("input");
    input.type = "range";
    input.min = ax.min;
    input.max = ax.max;
    input.step = ax.max - ax.min > 20 ? 1 : 0.1;
    input.value = ax.def;
    const v = document.createElement("span");
    v.className = "v";
    v.textContent = trimNum(ax.def, 1);
    input.addEventListener("input", () => {
      fontAxes[ax.tag] = Number(input.value);
      v.textContent = trimNum(Number(input.value), 1);
      el.fontwell.style.fontVariationSettings = axisSettings();
    });
    label.appendChild(tag);
    label.appendChild(input);
    label.appendChild(v);
    box.appendChild(label);
  }
}

function axisSettings() {
  const parts = Object.keys(fontAxes).map((t) => JSON.stringify(t) + " " + fontAxes[t]);
  return parts.length ? parts.join(", ") : "normal";
}

function hexCode(cp) {
  return "U+" + cp.toString(16).toUpperCase().padStart(4, "0");
}

/**
 * Sample text with every character the font lacks boxed in red. Without this
 * a missing glyph is silently drawn by the fallback face and the specimen
 * shows another font's letter under this font's name.
 */
function specimenText(text, ranges) {
  const frag = document.createDocumentFragment();
  let run = "";
  const flush = () => {
    if (run) frag.appendChild(document.createTextNode(run));
    run = "";
  };
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (!ranges || cp === 0x20 || hasCodepoint(ranges, cp)) {
      run += ch;
      continue;
    }
    flush();
    const s = document.createElement("span");
    s.className = "miss";
    s.textContent = ch;
    s.title = hexCode(cp) + " is not in this font";
    frag.appendChild(s);
  }
  flush();
  return frag;
}

function fontDiv(cls, text) {
  const d = document.createElement("div");
  d.className = cls;
  if (text !== undefined) d.textContent = text;
  return d;
}

function drawFont() {
  const a = selected;
  const well = el.fontwell;
  well.textContent = "";
  if (!a || a.kind !== "font") return;
  if (fontError) {
    well.appendChild(fontDiv("err",
      "Chromium could not load this font (" + fontError + "). The file is damaged, or its tables " +
      "fail the browser's font sanitiser - an engine importer is likely to reject it too."));
    return;
  }
  if (!fontFace) return;
  well.style.fontFamily = '"' + fontFace.family + '"';
  well.style.fontVariationSettings = axisSettings();
  const ranges = a.font && a.font.ranges && a.font.ranges.length ? a.font.ranges : null;
  if (fontView === "glyphs") drawGlyphGrid(well, a.font || {}, ranges);
  else drawSpecimen(well, a.font || {}, ranges);
}

function drawSpecimen(well, f, ranges) {
  const text = $("f-text").value || FONT_SAMPLE_DEFAULT;
  const hero = fontDiv("hero");
  hero.style.fontSize = Number($("f-size").value) + "px";
  hero.appendChild(specimenText(text, ranges));
  well.appendChild(hero);

  if (f.symbol) {
    well.appendChild(fontDiv("note",
      "Symbol font: its glyphs live at U+F020 and up, not on the letters - see the Glyphs view."));
  }

  well.appendChild(fontDiv("sect", "Waterfall"));
  for (const px of FONT_WATERFALL) {
    const r = fontDiv("wf");
    r.appendChild(fontDiv("px", px + "px"));
    const t = fontDiv("t");
    t.style.fontSize = px + "px";
    t.appendChild(specimenText(text, ranges));
    r.appendChild(t);
    well.appendChild(r);
  }

  well.appendChild(fontDiv("sect", "Character set"));
  for (const set of FONT_CHARSETS) {
    const d = fontDiv("charset");
    d.appendChild(specimenText(set, ranges));
    well.appendChild(d);
  }

  well.appendChild(fontDiv("sect", "Paragraph"));
  const p = fontDiv("para");
  p.appendChild(specimenText(FONT_PARAGRAPH, ranges));
  well.appendChild(p);
}

function drawGlyphGrid(well, f, ranges) {
  if (!ranges) {
    well.appendChild(fontDiv("note", "No usable cmap - glyphs cannot be listed by code point."));
    return;
  }
  const cps = [];
  outer:
  for (const [lo, hi] of ranges) {
    for (let cp = lo; cp <= hi; cp++) {
      // Control characters have no visible glyph to show.
      if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) continue;
      cps.push(cp);
      if (cps.length >= GLYPH_GRID_MAX) break outer;
    }
  }
  const total = f.codepoints || cps.length;
  well.appendChild(fontDiv("note",
    fmtCount(total) + " code points mapped" +
      (total > cps.length ? " - showing the first " + fmtCount(cps.length) : "") +
      (f.glyphs && f.glyphs > total
        ? ".  " + fmtCount(f.glyphs) + " glyphs in the file: the rest are ligatures, alternates " +
          "and accents reached through OpenType features, not code points."
        : "")));
  const grid = fontDiv("ggrid");
  for (const cp of cps) {
    const cell = fontDiv("gc");
    cell.title = hexCode(cp);
    const g = document.createElement("span");
    g.className = "g";
    g.textContent = String.fromCodePoint(cp);
    const u = document.createElement("span");
    u.className = "u";
    u.textContent = hexCode(cp);
    cell.appendChild(g);
    cell.appendChild(u);
    grid.appendChild(cell);
  }
  well.appendChild(grid);
}

function setFontView(view) {
  fontView = view === "glyphs" ? "glyphs" : "spec";
  $("f-spec").classList.toggle("on", fontView === "spec");
  $("f-glyphs").classList.toggle("on", fontView === "glyphs");
  drawFont();
}

function wireFontPane() {
  $("f-spec").addEventListener("click", () => setFontView("spec"));
  $("f-glyphs").addEventListener("click", () => setFontView("glyphs"));
  let sampleTimer = 0;
  $("f-text").addEventListener("input", () => {
    if (fontView === "spec") drawFont();
    clearTimeout(sampleTimer);
    sampleTimer = setTimeout(() => host.setSettings({ fontSample: $("f-text").value }), 600);
  });
  $("f-size").addEventListener("input", () => {
    $("f-sizeval").textContent = $("f-size").value + "px";
    const hero = el.fontwell.querySelector(".hero");
    if (hero) hero.style.fontSize = $("f-size").value + "px";
  });
  $("f-size").addEventListener("change", () => host.setSettings({ fontSize: Number($("f-size").value) }));
  $("f-paper").addEventListener("click", () => {
    const on = !el.fontwell.classList.contains("paper");
    el.fontwell.classList.toggle("paper", on);
    $("f-paper").classList.toggle("on", on);
    host.setSettings({ fontPaper: on });
  });
}

/**
 * The font panel: what Unity will make of it (container, outlines, coverage),
 * what it will cost (glyph count), and whether you may ship it (fsType).
 */
function renderFontHud(f, a) {
  const rows = el.hudRows;
  const wide = (r) => {
    r.classList.add("wide");
    rows.appendChild(r);
  };
  wide(row("Family / style", [f.family || "(no family name)", f.subfamily].filter(Boolean).join("  /  "),
    f.family || !f.measured ? "" : "bad"));
  const webFont = f.container === "WOFF" || f.container === "WOFF2";
  rows.appendChild(row("Container",
    f.container + (webFont ? "  (" + f.flavor + " inside)" : ""), webFont ? "bad" : "good"));
  rows.appendChild(row("Outlines", f.outlines || "-", f.outlines === "none" ? "bad" : ""));
  rows.appendChild(row("Glyphs", f.glyphs ? fmtCount(f.glyphs) : "-"));
  rows.appendChild(row("Code points", f.codepoints !== undefined ? fmtCount(f.codepoints) : "-"));
  rows.appendChild(row("Basic Latin",
    f.codepoints === undefined ? "-" : f.symbol ? "symbol font" : f.asciiMissing
      ? "missing " + f.asciiMissing + " of 95" : "complete (95 / 95)",
    f.codepoints === undefined || f.symbol ? "" : f.asciiMissing ? "bad" : "good"));
  rows.appendChild(row("Latin-1 supplement",
    f.latin1Covered !== undefined ? f.latin1Covered + " / 96" : "-",
    f.latin1Covered === 96 ? "good" : ""));
  wide(row("Scripts", f.scripts ? f.scripts.join(", ") || "none detected" : "-"));
  rows.appendChild(row("Weight / width",
    (f.weight ? f.weight + " " + (WEIGHT_NAMES[Math.round(f.weight / 100) * 100] || "") : "-") +
      "  /  " + (WIDTH_NAMES[f.widthClass] || "-")));
  rows.appendChild(row("Slant / spacing",
    (f.italic ? "italic" : "upright") + "  /  " + (f.monospace ? "monospaced" : "proportional")));
  rows.appendChild(row("Units per em", f.unitsPerEm ? String(f.unitsPerEm) : "-"));
  rows.appendChild(row("Kerning / GSUB", (f.kerning ? "yes" : "no") + "  /  " + (f.gsub ? "yes" : "no")));
  rows.appendChild(row("Colour glyphs", f.color || "none"));
  rows.appendChild(row("Embedding",
    f.embedding ? f.embedding + "  (fsType 0x" + f.fsType.toString(16).padStart(4, "0") + ")" : "-",
    f.embedding === "restricted" ? "bad" : ""));
  if (f.variable) {
    wide(row("Variable axes",
      f.axes.filter((x) => !x.hidden).map((x) =>
        x.tag.trim() + " " + trimNum(x.min, 2) + "-" + trimNum(x.max, 2) + " (" + trimNum(x.def, 2) + ")"
      ).join(", ") + (f.instances ? "  -  " + f.instances + " named instances" : "")));
  }
  rows.appendChild(row("Version", f.version || "-"));
  rows.appendChild(row("File size", fmtBytes(a.size)));
  if (f.designer) rows.appendChild(row("Designer", f.designer));
  if (f.manufacturer) rows.appendChild(row("Foundry", f.manufacturer));
  if (f.license || f.licenseUrl) {
    wide(row("Licence", [f.licenseUrl, f.license].filter(Boolean).join("  -  ")));
  }
  if (f.copyright) wide(row("Copyright", f.copyright));

  for (const chip of [
    { on: f.asciiMissing === 0 && !f.symbol, label: "ASCII" },
    { on: f.latin1Covered === 96, label: "LATIN-1" },
    { on: !!f.kerning, label: "KERNING" },
    { on: !webFont, label: "UNITY-NATIVE" },
  ]) {
    const c = document.createElement("span");
    c.className = "chip " + (chip.on ? "yes" : "no");
    c.textContent = (chip.on ? "\u2713 " : "\u2717 ") + chip.label;
    el.hudAttrs.appendChild(c);
  }
  for (const label of [f.variable ? "VARIABLE" : null, f.color ? "COLOUR" : null]) {
    if (!label) continue;
    const c = document.createElement("span");
    c.className = "chip yes";
    c.textContent = "\u2713 " + label;
    el.hudAttrs.appendChild(c);
  }

  renderWarnings(f.warnings);
}

// -- Audio -------------------------------------------------------------------

let audioCtx = null;
let gainNode = null;
let audioBuffer = null;
let audioSource = null;
let audioPeaks = null;
let playing = false;
let loopOn = false;
let playOffset = 0;     // seconds into the buffer where the current source began
let playStartedAt = 0;  // audioCtx.currentTime when it began
let rafId = 0;

// The selection is a range of the clip, dragged out on the waveform. It is
// the thing you crop, and -- with Isolate on -- the only thing that plays.
let audioSel = null;    // { start, end } in seconds
let isolate = true;
// The range the CURRENTLY PLAYING source was started against. Kept separate
// from audioSel because the selection can be edited mid-playback, and the
// playhead maths has to keep describing the source that is actually running.
let playRegion = null;

/** The selection, but only when it is armed and worth playing. */
function activeRegion() {
  if (!isolate || !audioSel || !audioBuffer) return null;
  return audioSel.end - audioSel.start >= 0.005 ? audioSel : null;
}

function ensureAudio() {
  if (!audioCtx) {
    audioCtx = new AudioContext();
    gainNode = audioCtx.createGain();
    gainNode.gain.value = Number(el.vol.value) / 100;
    gainNode.connect(audioCtx.destination);
  }
  return audioCtx;
}

/** The strip above the waveform: what this clip is, before you press play. */
function renderAudioHead(a) {
  el.audioname.textContent = a ? a.rel : "-";
  el.audiochips.innerHTML = "";
  if (!a) return;
  const info = a.audio || {};
  const bits = [
    info.codec || a.ext.replace(".", "").toUpperCase(),
    info.sampleRate ? (info.sampleRate / 1000).toFixed(1) + " kHz" : null,
    info.channels ? (info.channels === 1 ? "mono" : info.channels + " ch") : null,
    info.duration ? fmtTime(info.duration) : null,
    fmtBytes(a.size),
  ];
  for (const b of bits) {
    if (!b) continue;
    const s = document.createElement("span");
    s.textContent = b;
    el.audiochips.appendChild(s);
  }
  // Clipping belongs in the chip row and in the HUD warnings, NOT painted over
  // the waveform's time ruler where it was the most important and least
  // readable sentence on screen.
  if (info.peak >= 0.999) {
    const s = document.createElement("span");
    s.className = "clip";
    s.textContent = "0 dBFS";
    s.title = "Peaks reach full scale - check for clipping";
    el.audiochips.appendChild(s);
  }
}

async function loadAudio(a) {
  ensureAudio();
  stopAudio();
  audioBuffer = null;
  audioPeaks = null;
  // A selection belongs to the clip it was dragged on, never to the next one.
  setSelection(null);
  renderAudioHead(a);
  drawWave();
  setStatus("Decoding " + a.name + " ...");

  try {
    const bytes = await host.readAssetBytes(a.path);
    if (selected !== a) return;
    // decodeAudioData detaches the buffer, so hand it a copy.
    const copy = bytes.slice().buffer;
    audioBuffer = await audioCtx.decodeAudioData(copy);
    if (selected !== a) return;

    // Fill in ONLY what the header parse could not determine. Web Audio
    // resamples to the AudioContext's rate on decode, so audioBuffer
    // .sampleRate is the playback rate, not the file's -- reporting it here
    // would tell you 48 kHz for a 44.1 kHz asset, which is precisely the
    // number you must not get wrong when deciding how to import it.
    const header = a.audio || {};
    a.audio = {
      ...header,
      codec: header.codec,
      sampleRate: header.sampleRate || null,
      channels: header.channels || audioBuffer.numberOfChannels,
      duration: header.duration || audioBuffer.duration,
      decodedRate: audioBuffer.sampleRate,
    };
    renderHud(a);
    renderAudioHead(a);

    const cached = await host.getPeaks(a.key);
    if (selected !== a) return;
    if (cached && cached.min && cached.max && cached.rms) {
      audioPeaks = cached;
    } else {
      audioPeaks = computePeaks(audioBuffer, 1600);
      host.putPeaks(a.key, audioPeaks);
    }

    // Peak level is a property of the clip, so it belongs on the asset and in
    // the diagnostics -- not only in the drawing of it.
    a.audio.peak = Math.max(
      Math.max.apply(null, audioPeaks.max),
      -Math.min.apply(null, audioPeaks.min)
    );
    renderHud(a);
    renderAudioHead(a);

    drawWave();
    updateTimes();
    // The selection controls only become meaningful once there is a decoded
    // clip to select inside of.
    renderSelInfo();
    setStatus(a.rel, "length " + fmtTime(audioBuffer.duration));
  } catch (err) {
    setStatus("Decode failed: " + (err && err.message));
  }
}

/**
 * Min/max envelope per bucket, plus RMS.
 *
 * Peak alone draws a solid block: a 64 s rumble and a 4 s hiss look identical,
 * because both touch their extremes somewhere in every bucket. RMS drawn inside
 * the peak envelope is what shows the actual energy, so you can see where a
 * sound is dense and where it is just occasional spikes -- the same reason
 * every DAW draws both.
 */
function computePeaks(buffer, buckets) {
  const chans = [];
  for (let c = 0; c < buffer.numberOfChannels; c++) chans.push(buffer.getChannelData(c));
  const len = buffer.length;
  const step = Math.max(1, Math.floor(len / buckets));
  const min = new Array(buckets).fill(0);
  const max = new Array(buckets).fill(0);
  const rms = new Array(buckets).fill(0);

  for (let b = 0; b < buckets; b++) {
    const start = b * step;
    const end = Math.min(len, start + step);
    let lo = 0;
    let hi = 0;
    let sum = 0;
    let n = 0;
    for (let i = start; i < end; i++) {
      for (let c = 0; c < chans.length; c++) {
        const v = chans[c][i];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
        sum += v * v;
        n++;
      }
    }
    min[b] = Math.round(lo * 1000) / 1000;
    max[b] = Math.round(hi * 1000) / 1000;
    rms[b] = n ? Math.round(Math.sqrt(sum / n) * 1000) / 1000 : 0;
  }
  return { min, max, rms, buckets };
}

function drawWave() {
  const canvas = el.wave;
  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.clientWidth || 600;
  const cssH = canvas.clientHeight || 150;
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }
  const ctx = canvas.getContext("2d");
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);

  ctx.fillStyle = themeVar("--well");
  ctx.fillRect(0, 0, cssW, cssH);

  const mid = cssH / 2;
  ctx.strokeStyle = themeVar("--wave-grid");
  ctx.beginPath();
  ctx.moveTo(0, mid);
  ctx.lineTo(cssW, mid);
  ctx.stroke();

  // Time ruler. A waveform with no time axis can tell you a sound has a
  // transient but not WHEN, and "is the loop point at 1.2 s or 2.4 s" is the
  // question you open a looping ambience to answer.
  if (audioBuffer && audioBuffer.duration > 0) {
    const dur = audioBuffer.duration;
    const step = niceStep(dur / 8);
    ctx.strokeStyle = themeVar("--wave-grid");
    ctx.fillStyle = themeVar("--wave-label-hi");
    ctx.font = "10px " + MONO;
    ctx.textAlign = "left";
    for (let t = 0; t <= dur + 1e-6; t += step) {
      const x = Math.round((t / dur) * cssW) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, cssH);
      ctx.stroke();
      if (t > 0) ctx.fillText(t.toFixed(step < 1 ? 2 : 1) + "s", x + 3, 11);
    }
  }

  // Amplitude guides, BOTH sides and always labelled. -6 dBFS is where game
  // SFX are usually mixed so the engine has gain left to work with; 0 dBFS is
  // the ceiling. Drawing them asymmetrically (as this did) makes them look like
  // a rendering bug rather than a reference.
  ctx.font = "10px " + MONO;
  ctx.textAlign = "left";
  for (const g of [{ a: 1, label: "0" }, { a: 0.5, label: "-6" }]) {
    for (const sign of [-1, 1]) {
      const y = Math.round(mid - sign * g.a * mid * 0.95) + 0.5;
      ctx.strokeStyle = themeVar("--wave-grid");
      ctx.beginPath();
      ctx.moveTo(26, y);
      ctx.lineTo(cssW, y);
      ctx.stroke();
      ctx.fillStyle = themeVar("--wave-label");
      ctx.fillText(g.label + " dB", 3, y + (sign > 0 ? 9 : -3));
    }
  }

  if (!audioPeaks) {
    ctx.fillStyle = themeVar("--text-muted");
    ctx.font = "12px " + MONO;
    ctx.fillText(audioBuffer ? "no peaks" : "decoding...", 34, mid - 6);
    ctx.restore();
    return;
  }

  const n = audioPeaks.min.length;
  const progress = currentTime() / (audioBuffer ? audioBuffer.duration : 1);
  // Peaks cached by an older version have no RMS band; degrade to peak-only
  // rather than throwing on a stale cache entry.
  const rms = audioPeaks.rms || null;

  for (let x = 0; x < cssW; x++) {
    const b = Math.min(n - 1, Math.floor((x / cssW) * n));
    const played = x / cssW <= progress;
    const y0 = mid - audioPeaks.max[b] * mid * 0.95;
    const y1 = mid - audioPeaks.min[b] * mid * 0.95;
    ctx.strokeStyle = played ? themeVar("--accent-dk") : themeVar("--wave-fill");
    ctx.beginPath();
    ctx.moveTo(x + 0.5, y0);
    ctx.lineTo(x + 0.5, Math.max(y1, y0 + 0.5));
    ctx.stroke();

    if (rms) {
      const r = rms[b] * mid * 0.95;
      ctx.strokeStyle = played ? themeVar("--accent") : themeVar("--wave-line");
      ctx.beginPath();
      ctx.moveTo(x + 0.5, mid - r);
      ctx.lineTo(x + 0.5, mid + r + 0.5);
      ctx.stroke();
    }
  }

  // Zero line on top of the envelope, so silence is unmistakable.
  ctx.strokeStyle = themeVar("--wave-axis");
  ctx.beginPath();
  ctx.moveTo(26, mid + 0.5);
  ctx.lineTo(cssW, mid + 0.5);
  ctx.stroke();

  drawSelection(ctx, cssW, cssH);

  // Playhead
  if (audioBuffer) {
    const px = progress * cssW;
    ctx.strokeStyle = themeVar("--warn");
    ctx.beginPath();
    ctx.moveTo(px + 0.5, 0);
    ctx.lineTo(px + 0.5, cssH);
    ctx.stroke();
  }
  ctx.restore();
}

/**
 * The selected range, drawn by DIMMING everything else.
 *
 * Tinting the selection instead would put a colour cast over the one part of
 * the waveform you are trying to read. Dimming the rest keeps the selected
 * audio at full contrast and still leaves the context visible, which is what
 * you need when you are hunting for the edge of a transient.
 */
function drawSelection(ctx, cssW, cssH) {
  if (!audioBuffer || !audioSel) return;
  const dur = audioBuffer.duration || 1;
  const x0 = Math.max(0, Math.min(cssW, (audioSel.start / dur) * cssW));
  const x1 = Math.max(0, Math.min(cssW, (audioSel.end / dur) * cssW));
  const armed = !!activeRegion();

  ctx.fillStyle = themeVar("--veil");
  ctx.fillRect(0, 0, x0, cssH);
  ctx.fillRect(x1, 0, cssW - x1, cssH);

  // Amber when isolation is armed (this is what will play), grey when the
  // selection is only a crop range.
  const edge = armed ? themeVar("--rule") : themeVar("--text-dim");
  ctx.strokeStyle = edge;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(Math.round(x0) + 0.5, 0);
  ctx.lineTo(Math.round(x0) + 0.5, cssH);
  ctx.moveTo(Math.round(x1) - 0.5, 0);
  ctx.lineTo(Math.round(x1) - 0.5, cssH);
  ctx.stroke();

  // Grab tabs, so the edges look draggable rather than decorative.
  ctx.fillStyle = edge;
  for (const x of [Math.round(x0), Math.round(x1) - 3]) {
    ctx.fillRect(x, 0, 3, 12);
    ctx.fillRect(x, cssH - 12, 3, 12);
  }

  const label = fmtTime(audioSel.start) + " - " + fmtTime(audioSel.end) +
    "   " + (audioSel.end - audioSel.start).toFixed(3) + " s";
  ctx.font = "10px " + MONO;
  const wide = ctx.measureText(label).width + 10;
  if (x1 - x0 > wide + 4) {
    ctx.fillStyle = themeVar("--veil-deep");
    ctx.fillRect(x0 + 4, 4, wide, 15);
    ctx.fillStyle = armed ? themeVar("--rule") : themeVar("--text-dim");
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(label, x0 + 9, 15);
  }
}

function currentTime() {
  if (!audioBuffer) return 0;
  if (!playing) return playOffset;
  const elapsed = audioCtx.currentTime - playStartedAt;
  const lo = playRegion ? playRegion.lo : 0;
  const hi = playRegion ? playRegion.hi : audioBuffer.duration;
  const span = Math.max(0.001, hi - lo);
  // Looping wraps inside the region, not inside the file: with a selection up
  // and Loop on, the playhead has to run the same three seconds over and over.
  if (loopOn) return lo + ((playOffset - lo + elapsed) % span);
  return Math.min(playOffset + elapsed, hi);
}

function updateTimes() {
  const dur = audioBuffer ? audioBuffer.duration : 0;
  el.times.textContent = fmtTime(currentTime()) + " / " + fmtTime(dur);
}

function tick() {
  if (!playing) return;
  drawWave();
  updateTimes();
  const end = playRegion ? playRegion.hi : audioBuffer ? audioBuffer.duration : 0;
  if (!loopOn && audioBuffer && currentTime() >= end - 0.001) {
    stopAudio();
    return;
  }
  rafId = requestAnimationFrame(tick);
}

/**
 * Start playback, honouring the isolated region.
 *
 * With Isolate armed the source still plays the whole buffer -- Web Audio has
 * no "sub-buffer" source -- so the region is enforced two ways: a scheduled
 * stop() at its end for one-shots, and loopStart/loopEnd for loops. That is
 * sample-accurate, where watching the playhead in requestAnimationFrame and
 * stopping late would not be.
 */
function playAudio(fromSeconds) {
  if (!audioBuffer) return;
  stopSourceOnly();
  ensureAudio();
  if (audioCtx.state === "suspended") audioCtx.resume();

  const region = activeRegion();
  const lo = region ? region.start : 0;
  const hi = region ? region.end : audioBuffer.duration;
  let offset = fromSeconds === undefined ? playOffset : fromSeconds;
  // Pressing play with the playhead outside the region (or parked on its very
  // end) means "play the region".
  if (!isFinite(offset) || offset < lo || offset >= hi - 0.001) offset = lo;

  audioSource = audioCtx.createBufferSource();
  audioSource.buffer = audioBuffer;
  audioSource.connect(gainNode);
  if (loopOn) {
    audioSource.loop = true;
    audioSource.loopStart = lo;
    // loopEnd 0 is Web Audio's "to the end of the buffer".
    audioSource.loopEnd = region ? hi : 0;
  }
  audioSource.start(0, offset);
  if (!loopOn && region) audioSource.stop(audioCtx.currentTime + (hi - offset));

  playRegion = { lo, hi };
  playOffset = offset;
  playStartedAt = audioCtx.currentTime;
  playing = true;
  $("a-play").textContent = "\u23F8";
  cancelAnimationFrame(rafId);
  rafId = requestAnimationFrame(tick);
}

/** Re-arm a source that is already running, after loop/isolate/selection moved. */
function restartIfPlaying() {
  if (playing) playAudio(currentTime());
  else drawWave();
}

function stopSourceOnly() {
  if (audioSource) {
    try {
      audioSource.onended = null;
      audioSource.stop();
    } catch (_) {
      /* already stopped */
    }
    audioSource.disconnect();
    audioSource = null;
  }
}

function pauseAudio() {
  if (!playing) return;
  const t = currentTime();
  stopSourceOnly();
  playing = false;
  playOffset = t;
  cancelAnimationFrame(rafId);
  $("a-play").textContent = "\u25B6";
  drawWave();
  updateTimes();
}

function stopAudio() {
  stopSourceOnly();
  playing = false;
  // Park at the start of the isolated region, not at zero: stop-then-play has
  // to repeat what you were auditioning, not jump back to the head of the file.
  const region = activeRegion();
  playOffset = region ? region.start : 0;
  playRegion = null;
  cancelAnimationFrame(rafId);
  const btn = $("a-play");
  if (btn) btn.textContent = "\u25B6";
  drawWave();
  updateTimes();
}

function seekTo(t) {
  if (!audioBuffer) return;
  const clamped = Math.max(0, Math.min(t, audioBuffer.duration));
  if (playing) playAudio(clamped);
  else {
    playOffset = clamped;
    drawWave();
    updateTimes();
  }
}

// -- Selection, isolation and cropping ---------------------------------------

/** Seconds at a pointer event's x, in the waveform's own coordinates. */
function waveTimeAt(evt) {
  if (!audioBuffer) return 0;
  const rect = el.wave.getBoundingClientRect();
  const frac = Math.max(0, Math.min(1, (evt.clientX - rect.left) / rect.width));
  return frac * audioBuffer.duration;
}

function waveXOf(seconds) {
  const rect = el.wave.getBoundingClientRect();
  const dur = audioBuffer ? audioBuffer.duration || 1 : 1;
  return (seconds / dur) * rect.width;
}

function setSelection(start, end) {
  if (start === null || start === undefined || end === undefined) {
    audioSel = null;
  } else {
    const dur = audioBuffer ? audioBuffer.duration : 0;
    const lo = Math.max(0, Math.min(start, end));
    const hi = Math.min(dur, Math.max(start, end));
    // Anything shorter than a couple of milliseconds is a stray click, not a
    // range -- and a zero-length region would schedule a stop() in the past.
    audioSel = hi - lo >= 0.002 ? { start: lo, end: hi } : null;
  }
  renderSelInfo();
  drawWave();
}

function renderSelInfo() {
  const has = !!audioSel;
  el.selinfo.classList.toggle("none", !has);
  if (has) {
    const span = audioSel.end - audioSel.start;
    // The sample count is in the FILE's rate, not the playback rate: it is the
    // number that has to match when the crop lands back in an editor.
    const rate = (selected && selected.audio && selected.audio.sampleRate) ||
      (audioBuffer && audioBuffer.sampleRate) || 0;
    el.selinfo.textContent =
      fmtTime(audioSel.start) + "  to  " + fmtTime(audioSel.end) +
      "   (" + span.toFixed(3) + " s" +
      (rate ? ", " + fmtCount(Math.round(span * rate)) + " samples" : "") + ")";
  } else {
    el.selinfo.textContent = "drag across the waveform to select";
  }
  $("a-crop").disabled = !has;
  $("a-selclear").disabled = !has;
  $("a-selall").disabled = !audioBuffer;
}

/**
 * 16-bit PCM WAV of one range of a buffer.
 *
 * 16-bit rather than float: this is a crop of a game asset, and every engine
 * and editor on earth reads 16-bit PCM without an argument.
 */
function encodeWav(buffer, from, to) {
  const rate = buffer.sampleRate;
  const chans = buffer.numberOfChannels;
  const first = Math.max(0, Math.floor(from * rate));
  const last = Math.min(buffer.length, Math.ceil(to * rate));
  const frames = Math.max(0, last - first);
  const dataBytes = frames * chans * 2;
  const out = new Uint8Array(44 + dataBytes);
  const dv = new DataView(out.buffer);

  const ascii = (offset, text) => {
    for (let i = 0; i < text.length; i++) dv.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, "RIFF");
  dv.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  dv.setUint32(16, 16, true);          // PCM header length
  dv.setUint16(20, 1, true);           // format: PCM
  dv.setUint16(22, chans, true);
  dv.setUint32(24, rate, true);
  dv.setUint32(28, rate * chans * 2, true);
  dv.setUint16(32, chans * 2, true);   // block align
  dv.setUint16(34, 16, true);
  ascii(36, "data");
  dv.setUint32(40, dataBytes, true);

  const channels = [];
  for (let c = 0; c < chans; c++) channels.push(buffer.getChannelData(c));
  let o = 44;
  for (let i = first; i < last; i++) {
    for (let c = 0; c < chans; c++) {
      const v = Math.max(-1, Math.min(1, channels[c][i]));
      dv.setInt16(o, v < 0 ? v * 0x8000 : v * 0x7fff, true);
      o += 2;
    }
  }
  return out;
}

/**
 * The buffer to cut the crop out of, at the FILE's sample rate.
 *
 * Playback decodes through the live AudioContext, which resamples everything
 * to the device rate -- so cropping the playback buffer would quietly write a
 * 48 kHz file out of a 44.1 kHz asset. An OfflineAudioContext at the rate the
 * header reported decodes it again at its native rate; if that fails, the
 * playback buffer is used and the status line says which rate was written.
 */
async function cropSourceBuffer(a) {
  const want = a.audio && a.audio.sampleRate;
  if (!want || !audioBuffer || want === audioBuffer.sampleRate) return audioBuffer;
  try {
    const bytes = await host.readAssetBytes(a.path);
    const ctx = new OfflineAudioContext(1, 1, want);
    return await ctx.decodeAudioData(bytes.slice().buffer);
  } catch (_) {
    return audioBuffer;
  }
}

/**
 * Pointer behaviour on the waveform.
 *
 * Drag makes a selection, click moves the playhead -- the same split every
 * audio editor uses, and the reason the old drag-to-scrub went: you cannot
 * have both on one button, and a range you can crop and isolate is worth more
 * than scrubbing, which a click already approximates. Grabbing within a few
 * pixels of an edge moves THAT edge, so a selection can be trimmed instead of
 * redrawn from scratch.
 */
function wireWaveSelection() {
  const EDGE_PX = 6;
  const DRAG_PX = 3;
  let mode = null;     // "new" | "start" | "end"
  let anchor = 0;      // the edge that stays put
  let downX = 0;
  let moved = false;

  const edgeUnder = (x) => {
    if (!audioSel) return null;
    if (Math.abs(x - waveXOf(audioSel.start)) <= EDGE_PX) return "start";
    if (Math.abs(x - waveXOf(audioSel.end)) <= EDGE_PX) return "end";
    return null;
  };

  el.wave.addEventListener("pointerdown", (e) => {
    if (!audioBuffer) return;
    const rect = el.wave.getBoundingClientRect();
    const x = e.clientX - rect.left;
    el.wave.setPointerCapture(e.pointerId);
    downX = x;
    moved = false;
    const edge = edgeUnder(x);
    if (edge === "start") {
      mode = "start";
      anchor = audioSel.end;
    } else if (edge === "end") {
      mode = "end";
      anchor = audioSel.start;
    } else {
      mode = "new";
      anchor = waveTimeAt(e);
    }
  });

  el.wave.addEventListener("pointermove", (e) => {
    if (!audioBuffer) return;
    const rect = el.wave.getBoundingClientRect();
    const x = e.clientX - rect.left;
    if (!mode) {
      // Tell the user the edge is grabbable before they press the button.
      el.wave.classList.toggle("edge", !!edgeUnder(x));
      return;
    }
    if (!moved && Math.abs(x - downX) < DRAG_PX) return;
    moved = true;
    setSelection(anchor, waveTimeAt(e));
  });

  const finish = (e) => {
    if (!mode) return;
    const wasNew = mode === "new";
    mode = null;
    if (el.wave.hasPointerCapture(e.pointerId)) el.wave.releasePointerCapture(e.pointerId);

    if (wasNew && !moved) {
      // A click. Inside the selection it just repositions the playhead (you
      // are choosing where in the region to start); outside, the selection is
      // what you were done with, so it goes.
      const t = waveTimeAt(e);
      if (audioSel && (t < audioSel.start || t > audioSel.end)) setSelection(null);
      seekTo(t);
      return;
    }
    // A fresh region while the clip is playing should be heard immediately.
    if (playing && activeRegion()) playAudio(audioSel.start);
    else drawWave();
  };
  el.wave.addEventListener("pointerup", finish);
  el.wave.addEventListener("pointercancel", finish);
  el.wave.addEventListener("pointerleave", () => el.wave.classList.remove("edge"));
}

// The standing destination for crops. Null means "ask every time", which is
// what a fresh copy of the app does.
let cropDir = null;

function renderCropDir() {
  const btn = $("a-cropdir");
  btn.classList.toggle("set", !!cropDir);
  if (cropDir) {
    // The tail of the path is what identifies the folder at a glance; the
    // whole thing is in the tooltip, because that is what you check before
    // writing forty files into it.
    const parts = cropDir.replace(/[\\/]+$/, "").split(/[\\/]/);
    btn.textContent = "To: " + parts.slice(-2).join("/");
    btn.title = "Crops are written to " + cropDir +
      "\nClick to choose another folder, shift-click to go back to asking each time.";
  } else {
    btn.textContent = "To: ask each time";
    btn.title = "Every crop opens a save dialog. Click to pick a standing " +
      "folder and write straight into it instead.";
  }
}

/**
 * Write the selection out as a WAV.
 *
 * With a standing folder set, this is one click and no dialog -- the point of
 * the feature, because trimming a folder of SFX means doing it over and over.
 * `ask` (shift-click, or no folder set) forces the save dialog for a one-off.
 */
async function cropSelection(ask) {
  if (!audioBuffer || !audioSel || !selected) return;
  const a = selected;
  const span = audioSel.end - audioSel.start;
  const useStoredDir = !ask && !!cropDir;
  setStatus(
    "Cropping " + span.toFixed(3) + " s from " + a.name +
    (useStoredDir ? " into " + cropDir + " ..." : " ...")
  );
  try {
    const buf = await cropSourceBuffer(a);
    const bytes = encodeWav(buf, audioSel.start, audioSel.end);
    const tag = audioSel.start.toFixed(2).replace(".", "-") + "_" +
      audioSel.end.toFixed(2).replace(".", "-");
    const res = await host.saveBytes(
      bytes, stem(a.name) + "_crop_" + tag, "wav", useStoredDir
    );
    if (!res) {
      setStatus(a.rel, "crop cancelled");
      return;
    }
    setStatus(
      "Wrote " + res.destPath + "  (" + fmtBytes(res.bytes) + ", " +
      (buf.sampleRate / 1000).toFixed(1) + " kHz " +
      (buf.numberOfChannels === 1 ? "mono" : buf.numberOfChannels + " ch") + ")",
      "crop written"
    );
  } catch (err) {
    setStatus("Crop failed: " + (err && err.message));
  }
}

// -- Export, capture and reports ---------------------------------------------
//
// One dialog for everything that leaves the app, because the three things you
// want after inspecting an asset are always the same: the geometry in a form
// Unity accepts, a picture of it for a review, and the numbers as a table.

let exportBusy = false;
// Mirrors settings.lastExportDir so the dialog can say where files will land
// before the picker opens.
let lastExportDir = null;

function expStatus(text) {
  $("exp-status").textContent = text;
}

function exportOpts() {
  const scale = parseFloat($("exp-scale").value);
  return {
    target: $("exp-target").value,
    format: $("exp-format").value,
    pivot: $("exp-pivot").value,
    strip: $("exp-strip").checked,
    scale: isFinite(scale) && scale > 0 ? scale : 1,
  };
}

/**
 * Only glTF sources can be exported.
 *
 * The exporter bakes transforms by walking a glTF document, so re-exporting an
 * .obj or .fbx would need a second and third implementation of that. Main
 * refuses them too (assertExportable); this keeps the dialog from offering
 * what the handler would reject.
 */
function exportable(a) {
  return a.kind === "mesh" && a.ok && GLTF_EXTS.includes(a.ext);
}

function exportTargets(opts) {
  if (opts.target === "one") return exportable(selected) ? [selected] : [];
  return filtered.filter(exportable);
}

/**
 * Spell out what the export will actually do, in the terms the user cares
 * about: where the pivot lands, and how big the thing arrives. Guessing wrong
 * about units is the single most common way an imported asset is wrong, and it
 * is cheap to just show the resulting dimensions before writing the file.
 */
function updateExportNote() {
  const opts = exportOpts();
  const bits = [
    opts.format === "glb" ? "GLB (glTF binary)" : "OBJ + MTL",
    "transforms baked",
    opts.pivot === "keep" ? "pivot kept" : "pivot at " + (opts.pivot === "base" ? "base centre" : "bbox centre"),
    opts.strip ? "dead attributes stripped" : "all attributes kept",
  ];
  const lines = [bits.join("  \u00B7  ")];
  lines.push("Arrives in Unity at position 0, rotation 0, scale 1.");

  const targets = exportTargets(opts);
  if (opts.target === "one" && targets.length && targets[0].mesh) {
    const s = targets[0].mesh.size;
    lines.push(
      "Result: " + fmtTriple(s[0] * opts.scale, s[1] * opts.scale, s[2] * opts.scale) +
      " (W\u00D7H\u00D7D)" + (opts.scale !== 1 ? "   after x" + opts.scale : "")
    );
  } else {
    lines.push(targets.length + " mesh(es) queued, one file each.");
  }
  lines.push("Writes to: " + (lastExportDir || "a folder you pick next"));
  $("exp-note").textContent = lines.join("\n");

  // Say out loud what the chosen container cannot carry. OBJ silently drops
  // vertex colours and the second UV set, and a lightmapped merged scene has
  // both -- finding that out in Unity instead of here is an afternoon lost.
  const warn = [];
  if (opts.format === "obj") {
    const lossy = new Set();
    for (const t of targets) {
      for (const attr of (t.mesh && t.mesh.attributes) || []) {
        if (attr === "COLOR_0" || /^TEXCOORD_[1-9]/.test(attr)) lossy.add(attr);
      }
    }
    if (lossy.size) {
      warn.push(
        "OBJ cannot carry " + Array.from(lossy).sort().join(", ") +
        " - present in this selection. Use GLB if you need them."
      );
    }
  } else {
    warn.push("Unity has no built-in glTF importer: GLB needs glTFast or UnityGLTF.");
  }
  $("exp-warn").textContent = warn.join("\n");
}

function openExportDlg() {
  const meshes = filtered.filter(exportable).length;
  const target = $("exp-target");
  target.options[1].textContent = "All " + meshes + " glTF mesh(es) in the current filter";
  const canOne = exportable(selected);
  target.options[0].disabled = !canOne;
  if (!canOne) target.value = "filtered";
  updateExportNote();
  expStatus(
    canOne
      ? "Ready: " + selected.name
      : selected && selected.kind === "mesh"
        ? selected.ext.slice(1).toUpperCase() + " cannot be re-exported - viewing and measuring only."
        : "Ready."
  );
  $("modalwrap").classList.add("open");
}

function closeExportDlg() {
  $("modalwrap").classList.remove("open");
}

async function runGeometryExport() {
  if (exportBusy) return;
  const opts = exportOpts();
  const targets = exportTargets(opts);
  if (!targets.length) {
    expStatus("Nothing to export - no mesh selected or in the filter.");
    return;
  }

  exportBusy = true;
  try {
    if (targets.length === 1) {
      expStatus("Exporting " + targets[0].name + " ...");
      const info = await host.exportForUnity({
        assetPath: targets[0].path,
        pivot: opts.pivot,
        strip: opts.strip,
        scale: opts.scale,
        format: opts.format,
      });
      if (!info) {
        expStatus("Cancelled.");
        return;
      }
      const dims = fmtTriple(info.size[0], info.size[1], info.size[2]);
      lastExportDir = info.destPath.replace(/[\\/][^\\/]*$/, "");
      updateExportNote();
      expStatus(
        "Wrote " + info.format.toUpperCase() + "  " + fmtBytes(info.outBytes) +
        "  " + fmtCount(info.triangles) + " tris  " + dims + "\n" + info.destPath
      );
      setStatus("Exported " + info.destPath, fmtBytes(info.outBytes));
      if (info.dropped.length) {
        console.info("[AssetViewer] dropped dead attributes:", info.dropped.join(", "));
      }
    } else {
      expStatus("Exporting " + targets.length + " assets ...");
      const res = await host.exportBatch({
        paths: targets.map((t) => t.path),
        pivot: opts.pivot,
        strip: opts.strip,
        scale: opts.scale,
        format: opts.format,
      });
      if (!res) {
        expStatus("Cancelled.");
        return;
      }
      const okCount = res.results.filter((r) => r.ok).length;
      const failed = res.results.filter((r) => !r.ok);
      lastExportDir = res.destDir;
      updateExportNote();
      expStatus(
        "Wrote " + okCount + " of " + res.results.length + " into " + res.destDir +
        (failed.length ? "\nFailed: " + failed.map((f) => f.src.split(/[\\/]/).pop()).join(", ") : "")
      );
      setStatus("Batch export: " + okCount + "/" + res.results.length + " into " + res.destDir);
      for (const f of failed) console.warn("[AssetViewer] export failed:", f.src, f.error);
    }
  } catch (err) {
    expStatus("Export failed: " + (err && err.message));
  } finally {
    exportBusy = false;
  }
}

async function savePng(multiplier) {
  if (!viewer || !selected || selected.kind !== "mesh") {
    expStatus("Select a mesh to capture.");
    return;
  }
  expStatus("Rendering capture ...");
  try {
    const w = Math.round((el.canvas.clientWidth || 1280) * multiplier);
    const h = Math.round((el.canvas.clientHeight || 720) * multiplier);
    const dataUrl = await viewer.capture({ width: w, height: h });
    const res = await host.saveImage(dataUrl, stem(selected.name) + "_" + w + "x" + h);
    expStatus(res ? "Saved " + res.destPath + "  (" + fmtBytes(res.bytes) + ")" : "Cancelled.");
  } catch (err) {
    expStatus("Capture failed: " + (err && err.message));
  }
}

function stem(name) {
  return String(name).replace(/^\.+/, "").replace(/\.[^.]+$/, "").replace(/\s+/g, "_");
}

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("could not decode capture"));
    img.src = dataUrl;
  });
}

/**
 * Six labelled views in one PNG.
 *
 * This is the artefact a reviewer actually wants: a single image that answers
 * silhouette, proportion, orientation and detail density at once. The camera is
 * restored afterwards, so taking a sheet never disturbs where you were looking.
 */
async function saveContactSheet() {
  const sheet = await buildContactSheet((text) => expStatus(text));
  if (!sheet) {
    expStatus("Select a mesh to sheet.");
    return;
  }
  const res = await host.saveImage(sheet, stem(selected.name) + "_sheet");
  expStatus(res ? "Saved " + res.destPath + "  (" + fmtBytes(res.bytes) + ")" : "Cancelled.");
}

/**
 * Six labelled views of the selected mesh with its numbers along the bottom,
 * as one PNG data URL.
 *
 * Separated from the save so the same sheet can be written by the export
 * dialog, or by the command-line reporter (asset-report.js) which needs the
 * picture without a dialog. The camera is put back exactly where it was:
 * making a sheet must not move the user's view.
 */
async function buildContactSheet(onProgress) {
  if (!viewer || !selected || selected.kind !== "mesh" || !viewer.bounds) return null;
  const say = onProgress || (() => undefined);
  const shots = [
    { label: "ISO", view: "iso", fill: 1 },
    { label: "FRONT", view: "front", fill: 1 },
    { label: "RIGHT", view: "right", fill: 1 },
    { label: "TOP", view: "top", fill: 1 },
    { label: "ISO REAR", view: "iso2", fill: 1 },
    { label: "DETAIL x2.2", view: "iso", fill: 2.2 },
  ];

  const cam = viewer.camera;
  const saved = {
    alpha: cam.alpha, beta: cam.beta, radius: cam.radius, target: cam.target.clone(),
  };

  const cellW = 470;
  const cellH = 330;
  const pad = 10;
  const head = 20;
  const cols = 3;
  const rows = 2;
  const footer = 40;
  const sheet = document.createElement("canvas");
  sheet.width = cols * cellW + (cols + 1) * pad;
  sheet.height = rows * (cellH + head) + (rows + 1) * pad + footer;
  const ctx = sheet.getContext("2d");
  ctx.fillStyle = themeVar("--sheet-bg");
  ctx.fillRect(0, 0, sheet.width, sheet.height);

  try {
    for (let i = 0; i < shots.length; i++) {
      const s = shots[i];
      say("Rendering view " + (i + 1) + " / " + shots.length + " (" + s.label + ") ...");
      viewer.setView(s.view);
      viewer.frame(s.fill);
      // Two animation frames: one for Babylon to consume the new camera, one
      // so any effect that had to recompile is ready before the capture.
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const img = await loadImage(await viewer.capture({ width: cellW * 2, height: cellH * 2 }));

      const cx = pad + (i % cols) * (cellW + pad);
      const cy = pad + Math.floor(i / cols) * (cellH + head + pad);
      ctx.fillStyle = themeVar("--stage");
      ctx.fillRect(cx, cy + head, cellW, cellH);
      ctx.drawImage(img, cx, cy + head, cellW, cellH);
      ctx.strokeStyle = themeVar("--hairline");
      ctx.lineWidth = 1;
      ctx.strokeRect(cx + 0.5, cy + head + 0.5, cellW - 1, cellH - 1);

      ctx.fillStyle = themeVar("--accent");
      ctx.font = "bold 13px " + MONO;
      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      ctx.fillText(s.label, cx + 2, cy + 14);
    }

    // Footer: the numbers that make the sheet reviewable on its own.
    const m = selected.mesh || {};
    const dims = (m.size || [0, 0, 0]).map((v) => fmtLen(v)).join(" \u00D7 ");
    ctx.fillStyle = themeVar("--text");
    ctx.font = "bold 14px " + MONO;
    ctx.fillText(selected.name, pad + 2, sheet.height - 22);
    ctx.fillStyle = themeVar("--text-dim");
    ctx.font = "12px " + MONO;
    ctx.fillText(
      dims + "   " + fmtCount(m.triangles) + " tris   " + fmtCount(m.vertices) + " verts   " +
        (m.materials || 0) + " materials   pivot " + fmtLen(m.pivotDist || 0) + " off origin",
      pad + 2, sheet.height - 7
    );
    ctx.textAlign = "right";
    ctx.fillStyle = themeVar("--text-muted");
    ctx.fillText("AssetViewer contact sheet", sheet.width - pad - 2, sheet.height - 7);

    return sheet.toDataURL("image/png");
  } catch (err) {
    say("Contact sheet failed: " + (err && err.message));
    return null;
  } finally {
    cam.alpha = saved.alpha;
    cam.beta = saved.beta;
    cam.radius = saved.radius;
    cam.setTarget(saved.target);
    viewer.updateDepthRange();
    viewer.updateOrtho();
    viewer.rebuildHelpers();
    viewer.requestRender(3);
  }
}

/** Shorten from the middle, so a name keeps both its prefix and its _Suffix. */
function fitMiddle(ctx, text, maxW) {
  if (ctx.measureText(text).width <= maxW) return text;
  let keep = text.length;
  let s = text;
  while (keep > 3 && ctx.measureText(s).width > maxW) {
    keep--;
    const head = Math.ceil(keep / 2);
    s = text.slice(0, head) + "\u2026" + text.slice(text.length - (keep - head));
  }
  return s;
}

/**
 * One page of a folder contact sheet: textures as labelled tiles on a
 * checkerboard (so transparency reads as transparency), as a PNG data URL.
 *
 * Driven by asset-report.js (`-i <folder> -sheet`), which decides the page
 * split and the label text; this only draws. Tiles are decoded from the real
 * files -- the browser decoder, same as the texture pane -- downscaled at
 * decode time, and a small texture is magnified by a WHOLE multiple with
 * smoothing off, like the pane, so no tile shows texels that do not exist.
 */
async function buildImageSheet(opts) {
  const o = opts || {};
  const items = o.items || [];
  const cell = o.cell || 128;
  const cols = Math.max(1, o.cols || Math.ceil(Math.sqrt(items.length)));
  const rows = Math.max(1, Math.ceil(items.length / cols));
  const pad = 8;
  const label = 30;
  const head = 28;
  const sheet = document.createElement("canvas");
  sheet.width = cols * (cell + pad) + pad;
  sheet.height = head + rows * (cell + label + pad) + pad;
  const ctx = sheet.getContext("2d");
  ctx.fillStyle = themeVar("--sheet-bg");
  ctx.fillRect(0, 0, sheet.width, sheet.height);
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  ctx.fillStyle = themeVar("--accent");
  ctx.font = "bold 13px " + MONO;
  ctx.fillText(fitMiddle(ctx, o.title || "", sheet.width - 2 * pad), pad, 19);

  const tile = document.createElement("canvas");
  tile.width = 16;
  tile.height = 16;
  const tg = tile.getContext("2d");
  tg.fillStyle = themeVar("--checker-a");
  tg.fillRect(0, 0, 16, 16);
  tg.fillStyle = themeVar("--checker-b");
  tg.fillRect(0, 0, 8, 8);
  tg.fillRect(8, 8, 8, 8);
  const checker = ctx.createPattern(tile, "repeat");

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const cx = pad + (i % cols) * (cell + pad);
    const cy = head + Math.floor(i / cols) * (cell + label + pad);
    ctx.fillStyle = checker;
    ctx.fillRect(cx, cy, cell, cell);

    const a = assets.find((x) => x.rel === it.rel);
    let failure = a ? null : "not in library";
    if (a) {
      try {
        const bytes = await host.readAssetBytes(a.path);
        const blob = new Blob([bytes], { type: mimeFor(a.ext) });
        const w0 = (a.image && a.image.width) || 0;
        const h0 = (a.image && a.image.height) || 0;
        const fit = w0 && h0 ? Math.min(cell / w0, cell / h0) : 1;
        const bmp = w0 && h0 && fit < 1
          ? await createImageBitmap(blob, {
              resizeWidth: Math.max(1, Math.round(w0 * fit)),
              resizeHeight: Math.max(1, Math.round(h0 * fit)),
              resizeQuality: "high",
            })
          : await createImageBitmap(blob);
        try {
          const up = Math.max(1, Math.floor(Math.min(cell / bmp.width, cell / bmp.height)));
          const dw = bmp.width * up;
          const dh = bmp.height * up;
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(bmp, cx + Math.floor((cell - dw) / 2), cy + Math.floor((cell - dh) / 2), dw, dh);
          ctx.imageSmoothingEnabled = true;
        } finally {
          bmp.close();
        }
      } catch (err) {
        failure = "decode failed";
      }
    }
    if (failure) {
      ctx.fillStyle = themeVar("--err");
      ctx.font = "11px " + MONO;
      ctx.textAlign = "center";
      ctx.fillText(failure, cx + cell / 2, cy + cell / 2);
      ctx.textAlign = "left";
    }
    ctx.strokeStyle = themeVar("--hairline");
    ctx.lineWidth = 1;
    ctx.strokeRect(cx + 0.5, cy + 0.5, cell - 1, cell - 1);

    ctx.font = "11px " + MONO;
    ctx.fillStyle = themeVar("--text");
    ctx.fillText(fitMiddle(ctx, it.label || it.rel, cell), cx, cy + cell + 12);
    ctx.fillStyle = themeVar("--text-muted");
    ctx.fillText(fitMiddle(ctx, it.note || "", cell), cx, cy + cell + 25);
  }
  return sheet.toDataURL("image/png");
}

function csvCell(v) {
  return LibraryRows.csvCell(v);
}

/** Built by library-rows.js, which asset-report.js's folder mode also uses. */
function libraryRows() {
  return assets.map(LibraryRows.rowFor);
}

async function saveReport(kind) {
  if (!assets.length) {
    expStatus("No library to report on.");
    return;
  }
  const rows = libraryRows();
  let text;
  if (kind === "json") {
    text = JSON.stringify({ root, generated: new Date().toISOString(), assets: rows }, null, 2);
  } else {
    text = LibraryRows.toCsv(rows);
  }
  const name = (root || "library").split(/[\\/]/).filter(Boolean).pop() || "library";
  const res = await host.saveText(text, name + "_assets", kind);
  expStatus(res ? "Saved " + res.destPath + "  (" + fmtBytes(res.bytes) + ")" : "Cancelled.");
}

async function saveMeasurements() {
  if (!viewer || !viewer.measurements.length) {
    expStatus("No measurements taken yet - turn on Measure and click two points.");
    return;
  }
  const list = viewer.measurementList();
  const cols = ["n", "asset", "distance_m", "dx_m", "dy_m", "dz_m",
    "ax", "ay", "az", "bx", "by", "bz"];
  const lines = [cols.join(",")];
  list.forEach((m, i) => {
    lines.push([
      i + 1, csvCell(selected ? selected.rel : ""),
      m.distance, m.dx, m.dy, m.dz,
      m.a.x, m.a.y, m.a.z, m.b.x, m.b.y, m.b.z,
    ].join(","));
  });
  const res = await host.saveText(
    lines.join("\r\n") + "\r\n",
    stem(selected ? selected.name : "viewport") + "_measurements",
    "csv"
  );
  expStatus(res ? "Saved " + res.destPath : "Cancelled.");
}

function wireExportDlg() {
  $("btn-export").addEventListener("click", openExportDlg);
  $("exp-close").addEventListener("click", closeExportDlg);
  $("modalwrap").addEventListener("pointerdown", (e) => {
    if (e.target === $("modalwrap")) closeExportDlg();
  });

  for (const id of ["exp-target", "exp-format", "exp-pivot", "exp-strip", "exp-scale"]) {
    $(id).addEventListener("change", updateExportNote);
  }
  $("exp-scale-preset").addEventListener("change", (e) => {
    if (!e.target.value) return;
    $("exp-scale").value = e.target.value;
    e.target.value = "";
    updateExportNote();
  });

  $("exp-run").addEventListener("click", runGeometryExport);
  $("exp-png1").addEventListener("click", () => savePng(1));
  $("exp-png2").addEventListener("click", () => savePng(2));
  $("exp-sheet").addEventListener("click", saveContactSheet);
  $("exp-csv").addEventListener("click", () => saveReport("csv"));
  $("exp-json").addEventListener("click", () => saveReport("json"));
  $("exp-measure").addEventListener("click", saveMeasurements);

  host.onExportProgress((info) => {
    expStatus("Exporting " + (info.index + 1) + " / " + info.total + ": " + info.name);
  });
}

// -- Wiring ------------------------------------------------------------------

function setMode(mode) {
  if (!viewer) return;
  viewer.setMode(mode);
  $("m-shaded").classList.toggle("on", mode === "shaded");
  $("m-both").classList.toggle("on", mode === "shadedWire");
  $("m-wire").classList.toggle("on", mode === "wireframe");
  updateViewBadge();
  host.setSettings({ mode });
}

function toggle(btnId, fn, key) {
  const btn = $(btnId);
  btn.addEventListener("click", () => {
    const on = !btn.classList.contains("on");
    btn.classList.toggle("on", on);
    fn(on);
    if (key) host.setSettings({ [key]: on });
  });
}

/**
 * Library / preview splitter.
 *
 * Pointer capture on the divider, clamped to the library's CSS limits, and the
 * width is persisted. The viewport needs no special handling: the canvas has a
 * ResizeObserver, so Babylon follows the new box by itself.
 */
function wireSplitter() {
  const bar = $("splitter");
  const lib = $("library");
  let dragging = false;

  const apply = (px) => {
    const w = Math.max(190, Math.min(760, Math.round(px)));
    lib.style.flexBasis = w + "px";
    return w;
  };

  bar.addEventListener("pointerdown", (e) => {
    dragging = true;
    bar.classList.add("drag");
    bar.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  bar.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    apply(e.clientX - $("main").getBoundingClientRect().left);
  });
  bar.addEventListener("pointerup", (e) => {
    if (!dragging) return;
    dragging = false;
    bar.classList.remove("drag");
    bar.releasePointerCapture(e.pointerId);
    host.setSettings({ libWidth: parseInt(lib.style.flexBasis, 10) || 304 });
  });
  // Double-click snaps to a width that fits the list-mode table comfortably.
  bar.addEventListener("dblclick", () => {
    host.setSettings({ libWidth: apply(layoutList ? 430 : 304) });
  });
}

function wire() {
  wireContextMenu();
  wireExportDlg();
  wireSplitter();
  $("btn-min").addEventListener("click", () => window.appWindow.minimize());
  $("btn-max").addEventListener("click", () => window.appWindow.toggleMaximize());
  $("btn-close").addEventListener("click", () => window.appWindow.close());

  $("btn-open").addEventListener("click", async () => {
    const dir = await host.pickFolder();
    if (dir) openFolder(dir);
  });
  $("btn-samples").addEventListener("click", () => {
    if (samplesDir) openFolder(samplesDir);
    else setStatus("No samples folder next to the app - use Open Folder.");
  });
  $("btn-refresh").addEventListener("click", () => root && openFolder(root));

  $("btn-logo").addEventListener("click", () => showHome());
  $("btn-home").addEventListener("click", () => showHome());
  $("home-open").addEventListener("click", async () => {
    const dir = await host.pickFolder();
    if (dir) openFolder(dir);
  });
  $("home-samples").addEventListener("click", () => {
    if (!samplesDir) return;
    if (root === samplesDir) backToLibrary();
    else openFolder(samplesDir);
  });
  $("home-clear").addEventListener("click", clearRecentClick);
  wireHomeDrop();

  el.search.addEventListener("input", applyFilter);
  el.filter.addEventListener("change", applyFilter);
  $("btn-layout").addEventListener("click", () => {
    layoutList = !layoutList;
    host.setSettings({ layoutList });
    renderGrid();
  });

  $("m-shaded").addEventListener("click", () => setMode("shaded"));
  $("m-both").addEventListener("click", () => setMode("shadedWire"));
  $("m-wire").addEventListener("click", () => setMode("wireframe"));

  $("colormode").addEventListener("change", (e) => {
    if (!viewer) return;
    viewer.setColorMode(e.target.value);
    updateViewBadge();
    host.setSettings({ colorMode: e.target.value });
  });
  toggle("t-grid", (on) => { if (viewer) { viewer.setGrid(on); updateViewBadge(); } }, "grid");
  toggle("t-bounds", (on) => {
    if (!viewer) return;
    viewer.setBounds(on);
    // The W/H/D labels live in the annotation layer, which only redraws on a
    // rendered frame -- and turning the box off must take its labels with it.
    updateOverlays();
  }, "showBounds");
  toggle("t-measure", (on) => {
    if (!viewer) return;
    viewer.setMeasureMode(on);
    updateOverlays();
  }, "measure");
  toggle("t-snap", (on) => viewer && viewer.setMeasureSnap(on), "measureSnap");
  toggle("t-ortho", (on) => {
    if (!viewer) return;
    viewer.setProjection(on ? "ortho" : "perspective");
    updateViewBadge();
    updateOverlays();
  }, "ortho");

  $("flyspeed").addEventListener("change", (e) => {
    if (!viewer) return;
    const v = viewer.setFlySpeed(parseFloat(e.target.value) || 3);
    e.target.value = fmtSpeed(v);
    host.setSettings({ flySpeed: v });
  });

  $("viewpreset").addEventListener("change", (e) => {
    if (!viewer) return;
    viewer.setView(e.target.value);
    // Re-frame with the preset: framing is view-dependent now, so a front view
    // taken at an iso distance would leave a flat asset small in the middle of
    // the viewport -- the exact thing picking a preset is meant to avoid.
    viewer.frame();
  });
  $("btn-frame").addEventListener("click", () => viewer && viewer.frame());
  $("btn-zoomin").addEventListener("click", () => viewer && viewer.zoomBy(1 / 1.3));
  $("btn-zoomout").addEventListener("click", () => viewer && viewer.zoomBy(1.3));

  $("a-play").addEventListener("click", () => (playing ? pauseAudio() : playAudio()));
  $("a-stop").addEventListener("click", stopAudio);
  $("a-loop").addEventListener("click", () => {
    loopOn = !loopOn;
    $("a-loop").classList.toggle("on", loopOn);
    // Loop mode changes how the running source is scheduled (a one-shot region
    // has a stop() already booked), so it is re-armed rather than patched.
    restartIfPlaying();
    host.setSettings({ loop: loopOn });
  });
  el.vol.addEventListener("input", () => {
    if (gainNode) gainNode.gain.value = Number(el.vol.value) / 100;
    host.setSettings({ volume: Number(el.vol.value) });
  });

  $("a-iso").addEventListener("click", () => {
    isolate = !isolate;
    $("a-iso").classList.toggle("on", isolate);
    restartIfPlaying();
    host.setSettings({ isolate });
  });
  $("a-selall").addEventListener("click", () => {
    if (!audioBuffer) return;
    setSelection(0, audioBuffer.duration);
  });
  $("a-selclear").addEventListener("click", () => setSelection(null));
  $("a-crop").addEventListener("click", (e) => cropSelection(e.shiftKey));
  $("a-cropdir").addEventListener("click", async (e) => {
    const res = e.shiftKey ? await host.clearCropDir() : await host.pickCropDir();
    cropDir = (res && res.dir) || null;
    renderCropDir();
    setStatus(
      cropDir ? "Crops will be written to " + cropDir : "Every crop will ask where to save."
    );
  });

  wireWaveSelection();
  wireTexturePane();
  wireFontPane();

  window.addEventListener("resize", () => {
    if (el.audiopane.style.display === "flex") drawWave();
    if (el.imagepane.style.display === "flex") {
      centreTexture();
      drawTexture();
    }
  });

  window.appWindow.onMaximizedChange(() => {});
  host.onAssetsChanged(() => {
    // Never pull the user off the home page for a file that landed in the
    // folder behind it; the rescan happens on the way back instead.
    if (homeOpen()) homeMissedChange = !!root;
    else if (root) openFolder(root);
  });

  // Ctrl+F from anywhere; Esc in the box clears it, and a second Esc hands the
  // keyboard back to the library so the arrow keys browse again.
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === "f" || e.key === "F") &&
        !$("modalwrap").classList.contains("open") && !homeOpen()) {
      e.preventDefault();
      // The handler below would otherwise read the same key as a bare F and
      // re-frame the viewport (or fit the texture).
      e.stopImmediatePropagation();
      el.search.focus();
      el.search.select();
    }
  });
  el.search.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      if (el.search.value) {
        el.search.value = "";
        applyFilter();
      } else {
        el.search.blur();
      }
    } else if (e.key === "Enter" || e.key === "ArrowDown") {
      // Straight from typing to the first match.
      e.preventDefault();
      el.search.blur();
      const first = neighbourCard("Home");
      const a = first && filtered.find((x) => x.path === first.dataset.path);
      if (a && a !== selected) selectAsset(a);
    }
  });

  document.addEventListener("keydown", (e) => {
    // The home page owns the keyboard while it is up: none of the library or
    // viewport keys below have anything on screen to act on.
    if (homeOpen()) {
      homeKey(e);
      return;
    }
    if (e.target.tagName === "INPUT" || e.target.tagName === "SELECT") return;
    // While flying, WASDQE belong to the camera and F must not re-frame out
    // from under you mid-flight.
    if (viewer && viewer.flying) return;

    // The modal owns the keyboard while it is open.
    if ($("modalwrap").classList.contains("open")) {
      if (e.key === "Escape") closeExportDlg();
      return;
    }
    if (viewer && (e.key === "z" || e.key === "Z") && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      viewer.undoMeasurement();
      updateOverlays();
      return;
    }

    // Kind-specific keys first: a texture and a mesh both want 1/2/3 and F,
    // and whichever pane is on screen is the one that should answer.
    if (selected && selected.kind === "image" && !e.ctrlKey && !e.metaKey) {
      const k = e.key.toLowerCase();
      const handled = {
        f: () => fitTexture(),
        1: () => { setZoom(1); centreTexture(); drawTexture(); },
        0: () => setChannel("rgb"),
        r: () => setChannel("r"),
        g: () => setChannel("g"),
        b: () => setChannel("b"),
        a: () => setChannel("a"),
        c: () => $("i-checker").click(),
        "+": () => setZoom(imgZoom * 2),
        "=": () => setZoom(imgZoom * 2),
        "-": () => setZoom(imgZoom / 2),
      }[k];
      if (handled) {
        e.preventDefault();
        handled();
        return;
      }
    }
    if (selected && selected.kind === "audio") {
      if ((e.key === "a" || e.key === "A") && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        $("a-selall").click();
        return;
      }
      if (e.key === "i" || e.key === "I") {
        $("a-iso").click();
        return;
      }
      if (e.key === "c" || e.key === "C") {
        // Shift+C is "crop, but let me choose the file", matching the
        // shift-click on the button.
        if (audioSel) cropSelection(e.shiftKey);
        return;
      }
      if (e.key === "Escape" && audioSel) {
        setSelection(null);
        return;
      }
    }

    switch (e.key) {
      case "1": setMode("shaded"); break;
      case "2": setMode("shadedWire"); break;
      case "3": setMode("wireframe"); break;
      case "f": case "F": if (viewer) viewer.frame(); break;
      case "g": case "G": $("t-grid").click(); break;
      case "b": case "B": $("t-bounds").click(); break;
      case "m": case "M": $("t-measure").click(); break;
      case "p": case "P": $("t-ortho").click(); break;
      case "e": case "E": openExportDlg(); break;
      case "Escape":
        if (viewer && (viewer.measurements.length || viewer.pendingPoint)) {
          viewer.clearMeasurements();
          updateOverlays();
        }
        break;
      case "l": case "L": $("a-loop").click(); break;
      case "o": case "O": {
        // Quick flip in and out of the orientation overlay, the way Blender's
        // Face Orientation is a one-key overlay rather than a mode change.
        if (!viewer) break;
        const sel = $("colormode");
        sel.value = viewer.colorMode === "orientation" ? "single" : "orientation";
        sel.dispatchEvent(new Event("change"));
        break;
      }
      case "F5": if (root) openFolder(root); break;
      case " ":
        if (selected && selected.kind === "audio") {
          e.preventDefault();
          if (playing) pauseAudio();
          else playAudio();
        }
        break;
      case "ArrowDown": case "ArrowUp": case "ArrowLeft": case "ArrowRight":
      case "Home": case "End": {
        const next = neighbourCard(e.key);
        if (!next) return;
        e.preventDefault();
        const a = filtered.find((x) => x.path === next.dataset.path);
        if (a && a !== selected) selectAsset(a);
        break;
      }
      default: break;
    }
  });
}

async function boot() {
  wire();
  const settings = await host.getSettings();
  const folders = await host.getFolders();
  samplesDir = folders.samplesDir;
  samplesCount = folders.samplesCount || 0;
  renderHomeKinds(folders.kinds, folders.scan);
  // Same rule as the home tile: no button that opens an empty library.
  $("btn-samples").disabled = !samplesDir || !samplesCount;
  if (samplesDir && !samplesCount) $("btn-samples").title = "asset-viewer/samples holds no assets yet";
  // Validated by main, so a crop folder that has since been deleted comes
  // back as null and the button says "ask each time" again.
  cropDir = folders.cropDir || null;
  renderCropDir();

  layoutList = !!settings.layoutList;
  if (typeof settings.libWidth === "number") {
    $("library").style.flexBasis =
      Math.max(210, Math.min(760, settings.libWidth)) + "px";
  }
  lastExportDir = settings.lastExportDir || null;
  loopOn = !!settings.loop;
  $("a-loop").classList.toggle("on", loopOn);
  // Isolation defaults to ON: a selection you cannot hear on its own is only
  // half a selection.
  isolate = settings.isolate === undefined ? true : !!settings.isolate;
  $("a-iso").classList.toggle("on", isolate);
  renderSelInfo();
  if (typeof settings.volume === "number") el.vol.value = settings.volume;
  if (typeof settings.fontSample === "string" && settings.fontSample) $("f-text").value = settings.fontSample;
  if (typeof settings.fontSize === "number") {
    $("f-size").value = settings.fontSize;
    $("f-sizeval").textContent = $("f-size").value + "px";
  }
  el.fontwell.classList.toggle("paper", !!settings.fontPaper);
  $("f-paper").classList.toggle("on", !!settings.fontPaper);

  // Viewer toggles are restored before the first mesh loads so the initial
  // render already matches the user's last session.
  const applyToggle = (id, value, dflt) => {
    const on = value === undefined ? dflt : !!value;
    $(id).classList.toggle("on", on);
    return on;
  };
  const wantGrid = applyToggle("t-grid", settings.grid, true);
  // NOTE: the key is showBounds, not bounds. "bounds" is the window rectangle
  // in the same settings file, and writing a boolean over it used to lose the
  // saved window geometry every time this toggle was clicked.
  const wantBounds = applyToggle("t-bounds", settings.showBounds, false);
  const wantMeasure = applyToggle("t-measure", settings.measure, false);
  const wantSnap = applyToggle("t-snap", settings.measureSnap, true);
  const wantOrtho = applyToggle("t-ortho", settings.ortho, false);
  const wantColor = settings.colorMode || "single";
  $("colormode").value = wantColor;

  viewer = new Viewer(el.canvas);
  viewer.colorMode = wantColor;
  viewer.showGrid = wantGrid;
  viewer.showBounds = wantBounds;
  viewer.measureSnap = wantSnap;
  if (wantOrtho) viewer.setProjection("ortho");
  if (wantMeasure) viewer.setMeasureMode(true);

  // The overlays are redrawn from the render loop, and the measure readout
  // only when a measurement changes -- see the overlay section.
  viewer.onAfterRender = updateOverlays;
  viewer.onMeasureChange = () => {
    renderMeasurePanel();
    updateOverlays();
  };
  viewer.onGridChange = updateViewBadge;
  // Only the pre-first-load value; every model load recomputes it from the
  // asset's longest dimension.
  viewer.flySpeed = typeof settings.flySpeed === "number" ? settings.flySpeed : 3;
  $("flyspeed").value = fmtSpeed(viewer.flySpeed);
  // The wheel trims speed mid-flight, so the field and the help line have to
  // follow the camera rather than only the other way round.
  viewer.onFlyChange = (flying) => {
    $("flyspeed").value = fmtSpeed(viewer.flySpeed);
    el.viewhelp.textContent = flying
      ? "FLY  \u00B7  WASD move  \u00B7  Q/E down/up  \u00B7  Shift x3  \u00B7  wheel speed "
        + fmtSpeed(viewer.flySpeed) + " m/s"
      : "drag orbit  \u00B7  wheel zoom  \u00B7  middle-drag pan  \u00B7  right-drag fly (WASD)";
  };
  viewer.onFlyChange(false);
  if (settings.mode) {
    viewer.mode = settings.mode;
    $("m-shaded").classList.toggle("on", settings.mode === "shaded");
    $("m-both").classList.toggle("on", settings.mode === "shadedWire");
    $("m-wire").classList.toggle("on", settings.mode === "wireframe");
  }
  viewer.rebuildHelpers();
  installAutomationHook();

  // The app opens on the home page, never straight into last session's
  // folder: re-scanning a whole Unity project on every launch is a cost the
  // user should choose, and the recent list makes that choice one click.
  await showHome();
}

/**
 * Scripting surface for the screenshot harness in tools/shoot.js.
 *
 * It drives the SAME code paths the buttons do rather than reaching into the
 * viewer, so a review shot can never be of a state a user cannot reach. It
 * adds no capability the page does not already have.
 */
function installAutomationHook() {
  window.__assetViewer = {
    version: 2,

    // The Export > report rows (library-rows.js), so a harness can diff them
    // against `asset-report.js -i <folder>`.
    reportRows: () => libraryRows(),

    state: () => ({
      root,
      samplesDir,
      home: homeOpen(),
      assets: assets.length,
      filtered: filtered.length,
      selected: selected ? selected.rel : null,
      kind: selected ? selected.kind : null,
      mode: viewer ? viewer.mode : null,
      colorMode: viewer ? viewer.colorMode : null,
      projection: viewer ? viewer.projection : null,
      grid: viewer ? viewer.showGrid : null,
      gridStep: viewer ? viewer.gridStep : null,
      bounds: viewer ? viewer.showBounds : null,
      measure: viewer ? viewer.measureMode : null,
      measurements: viewer ? viewer.measurementList().map((m) => m.distance) : [],
      radius: viewer ? viewer.camera.radius : null,
      thumbsBusy,
      sceneReady: viewer ? viewer.scene.isReady() : false,
      // Audio selection / isolation
      selection: audioSel ? [audioSel.start, audioSel.end] : null,
      isolate,
      loop: loopOn,
      playing,
      playRegion: playRegion ? [playRegion.lo, playRegion.hi] : null,
      playhead: audioBuffer ? currentTime() : null,
      duration: audioBuffer ? audioBuffer.duration : null,
      // What the mesh reader and the measurement actually produced, so a
      // review run asserts the numbers instead of only photographing them.
      meshFacts: selected && selected.mesh
        ? {
            format: selected.mesh.format,
            triangles: selected.mesh.triangles,
            vertices: selected.mesh.vertices,
            size: selected.mesh.size
              ? selected.mesh.size.map((v) => Math.round(v * 1000) / 1000)
              : null,
            measuredOnLoad: !!selected.mesh.measuredOnLoad,
            parts: selected.mesh.parts,
            units: selected.mesh.converted ? selected.mesh.converted.unitName : null,
            mtlFound: selected.mesh.mtlFound,
          }
        : null,
      // Texture viewer
      texture: imgBitmap ? { w: imgBitmap.width, h: imgBitmap.height } : null,
      zoom: imgBitmap ? imgZoom : null,
      channel: imgChannel,
      checker: imgChecker,
      pixelsLoaded: !!imgData,
      // Font pane
      font: selected && selected.font
        ? {
            family: selected.font.family,
            container: selected.font.container,
            glyphs: selected.font.glyphs,
            codepoints: selected.font.codepoints,
            asciiMissing: selected.font.asciiMissing,
            variable: selected.font.variable,
            loaded: !!fontFace,
            error: fontError,
            view: fontView,
            missMarks: el.fontwell.querySelectorAll(".miss").length,
            glyphCells: el.fontwell.querySelectorAll(".gc").length,
          }
        : null,
    }),

    openFolder: (dir) => openFolder(dir),
    openSamples: () => (samplesDir ? openFolder(samplesDir) : Promise.resolve()),
    // The home page, through the same calls as the logo and Esc.
    home: () => showHome(),
    back: () => backToLibrary(),
    homeRows: () => homeItems.map((r) => ({
      name: r.name, path: r.path, missing: !!r.missing, open: !!r.open, total: r.total,
    })),
    list: () => filtered.map((a) => a.rel),

    select: async (needle) => {
      const lower = String(needle).toLowerCase();
      const hit = filtered.find((a) => a.rel.toLowerCase().indexOf(lower) !== -1);
      if (!hit) return null;
      await selectAsset(hit);
      return hit.rel;
    },
    deselect: () => selectAsset(null),
    fontView: (v) => setFontView(v),
    fontAxis: (tag, value) => {
      const input = Array.from($("f-axes").querySelectorAll("label"))
        .find((l) => l.firstChild.textContent === tag);
      if (!input) return false;
      const range = input.querySelector("input");
      range.value = value;
      range.dispatchEvent(new Event("input"));
      return el.fontwell.style.fontVariationSettings;
    },
    /**
     * What a drag of this asset would drop, without starting an OS drag (a
     * native drag loop cannot be driven over CDP). Same main-process path the
     * real drag uses, so the files it names are the files that would land.
     */
    prepareDrag: async (needle) => {
      const lower = String(needle).toLowerCase();
      const hit = assets.find((a) => a.rel.toLowerCase().indexOf(lower) !== -1);
      if (!hit) return null;
      return host.prepareDrag(hit.path);
    },

    setMode: (m) => setMode(m),
    setColor: (c) => {
      $("colormode").value = c;
      $("colormode").dispatchEvent(new Event("change"));
    },
    setView: (preset, fill) => {
      if (!viewer) return;
      $("viewpreset").value = preset;
      viewer.setView(preset);
      if (fill) viewer.frame(fill);
    },
    zoom: (factor) => viewer && viewer.zoomBy(factor),
    frame: (fill) => viewer && viewer.frame(fill),
    click: (id) => $(id) && $(id).click(),

    setLayout: (wantList) => {
      if (!!layoutList !== !!wantList) $("btn-layout").click();
      return layoutList;
    },

    /**
     * Put every toggle back to its documented default.
     *
     * Toggles persist to settings.json, so a run that ends in list layout with
     * ortho on would silently change what the NEXT run photographs. A review
     * pass has to start from a known state to be comparable.
     */
    normalize: () => {
      const s = window.__assetViewer.state();
      window.__assetViewer.setLayout(false);
      if (!s.grid) $("t-grid").click();
      if (s.bounds) $("t-bounds").click();
      if (s.measure) $("t-measure").click();
      if (s.projection === "ortho") $("t-ortho").click();
      if (viewer) viewer.clearMeasurements();
      setMode("shadedWire");
      window.__assetViewer.setColor("single");
      setSelection(null);
      window.__assetViewer.setIsolate(true);
      setChannel("rgb");
      if (!imgChecker) $("i-checker").click();
      setFontView("spec");
      el.filter.value = "all";
      el.search.value = "";
      applyFilter();
      return window.__assetViewer.state();
    },

    /**
     * Measure the widest visible span of the model on a horizontal scan line.
     *
     * Hand-picked screen fractions miss: where the geometry lands depends on
     * the asset and the framing, and a review shot of an EMPTY measure panel is
     * worse than no shot. Scanning for real hits through the real pick path
     * means the screenshot always shows a genuine measurement.
     */
    measureScan: (axis, at) => {
      if (!viewer) return 0;
      const w = el.canvas.clientWidth;
      const h = el.canvas.clientHeight;
      const vertical = axis === "v";
      const base = typeof at === "number" ? at : 0.5;
      // Try the requested line, then a few nearby ones: a single scan line can
      // miss a thin part entirely, and returning 0 would leave the review shot
      // showing an empty ruler.
      for (const offset of [0, 0.05, -0.05, 0.1, -0.1, 0.18, -0.18]) {
        const f = base + offset;
        if (f <= 0.04 || f >= 0.96) continue;
        const fixed = Math.round((vertical ? w : h) * f);
        const hits = [];
        for (let i = 0; i <= 60; i++) {
          const moving = Math.round((vertical ? h : w) * (0.05 + 0.9 * (i / 60)));
          const x = vertical ? fixed : moving;
          const y = vertical ? moving : fixed;
          if (viewer.pickPoint(x, y)) hits.push(moving);
        }
        if (hits.length < 2) continue;
        if (!viewer.measureMode) $("t-measure").click();
        const place = (m) =>
          viewer.placeMeasurePoint(vertical ? fixed : m, vertical ? m : fixed);
        place(hits[0]);
        place(hits[hits.length - 1]);
        updateOverlays();
        return viewer.measurementList().length;
      }
      return 0;
    },

    /** Place a measurement between two canvas fractions, for review shots. */
    measureAt: (ax, ay, bx, by) => {
      if (!viewer) return null;
      const w = el.canvas.clientWidth;
      const h = el.canvas.clientHeight;
      if (!viewer.measureMode) $("t-measure").click();
      viewer.placeMeasurePoint(Math.round(ax * w), Math.round(ay * h));
      viewer.placeMeasurePoint(Math.round(bx * w), Math.round(by * h));
      updateOverlays();
      return viewer.measurementList().length;
    },

    openExport: () => openExportDlg(),
    closeExport: () => closeExportDlg(),

    /**
     * One rendered view of the selected mesh as a PNG data URL, with no UI
     * chrome in it -- the same capture the Save PNG button uses.
     *
     * This is what asset-report.js drives: a headless-ish run that wants the
     * pictures and the numbers, not the window.
     */
    captureView: async (preset, opts) => {
      if (!viewer || !viewer.bounds) return null;
      const o = opts || {};
      if (o.mode) setMode(o.mode);
      if (o.grid !== undefined) viewer.setGrid(!!o.grid);
      if (preset) {
        viewer.setView(preset);
        viewer.frame(o.fill || 1);
      }
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return viewer.capture({ width: o.width || 1024, height: o.height || 1024 });
    },

    /** The six-view labelled contact sheet, as a PNG data URL. */
    captureSheet: () => buildContactSheet(null),

    /** One page of a folder texture sheet: { items: [{ rel, label, note }], cols, cell, title }. */
    imageSheet: (opts) => buildImageSheet(opts),

    /**
     * Raw vertex data of what is on screen, for format checks that a
     * screenshot cannot make -- whether triangle winding agrees with the
     * stored normals, for instance, which looks like "slightly wrong shading"
     * and nothing more.
     */
    meshList: () => {
      if (!viewer) return [];
      return viewer.shadedMeshes.map((m) => ({
        name: m.name,
        positions: Array.from(m.getVerticesData(BABYLON.VertexBuffer.PositionKind) || []),
        normals: Array.from(m.getVerticesData(BABYLON.VertexBuffer.NormalKind) || []),
        indices: Array.from(m.getIndices() || []),
      }));
    },

    /**
     * Audio selection, in fractions of the clip, so a shot list does not have
     * to know how long the sample is. Drives the same setSelection() the
     * pointer drag does.
     */
    selectRange: (fromFrac, toFrac) => {
      if (!audioBuffer) return null;
      const dur = audioBuffer.duration;
      setSelection(fromFrac * dur, toFrac * dur);
      return audioSel ? [audioSel.start, audioSel.end] : null;
    },
    clearSelection: () => setSelection(null),
    setIsolate: (on) => {
      if (!!isolate !== !!on) $("a-iso").click();
      return isolate;
    },
    play: (fromSeconds) => {
      playAudio(fromSeconds);
      return { playing, region: playRegion };
    },
    pause: () => pauseAudio(),
    stop: () => stopAudio(),

    /**
     * Point crops at a folder without touching the native picker.
     *
     * Main only accepts a renderer-chosen crop folder INSIDE the open asset
     * folder (see app:set-settings), so this can aim at samples/ for a test
     * run and nowhere else -- which is exactly the guarantee being asserted.
     */
    setCropDir: async (dir) => {
      await host.setSettings({ cropDir: dir === undefined ? null : dir });
      const folders = await host.getFolders();
      cropDir = folders.cropDir || null;
      renderCropDir();
      return cropDir;
    },

    /** Write the current selection into the standing folder, no dialog. */
    cropToFolder: async () => {
      if (!cropDir) return { error: "no crop folder set" };
      await cropSelection(false);
      return { dir: cropDir, status: el.stLeft.textContent };
    },

    /**
     * Encode the crop WITHOUT writing it anywhere.
     *
     * The dialog path ends in a native file picker no automated run can
     * answer, and the part that can actually be wrong is the WAV the encoder
     * builds -- so the harness checks the bytes here, and checks the WRITE
     * through setCropDir + cropToFolder.
     */
    cropPreview: async () => {
      if (!audioBuffer || !audioSel || !selected) return null;
      const buf = await cropSourceBuffer(selected);
      const bytes = encodeWav(buf, audioSel.start, audioSel.end);
      const dv = new DataView(bytes.buffer);
      const tag = (at) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
      return {
        length: bytes.length,
        riff: tag(0),
        wave: tag(8),
        fmt: tag(12),
        data: tag(36),
        pcm: dv.getUint16(20, true),
        channels: dv.getUint16(22, true),
        sampleRate: dv.getUint32(24, true),
        bits: dv.getUint16(34, true),
        dataBytes: dv.getUint32(40, true),
        seconds: audioSel.end - audioSel.start,
      };
    },

    /** Texture viewer, for the same reason. */
    textureFit: () => {
      fitTexture();
      return imgZoom;
    },
    textureZoom: (z) => {
      setZoom(z);
      return imgZoom;
    },
    textureChannel: (ch) => {
      setChannel(ch);
      return imgChannel;
    },
    textureChecker: (on) => {
      if (!!imgChecker !== !!on) $("i-checker").click();
      return imgChecker;
    },

    /** Resolves once the scan, the thumbnail queue and the scene are all idle. */
    settle: async (timeoutMs) => {
      const deadline = Date.now() + (timeoutMs || 15000);
      for (;;) {
        const ready = !thumbsBusy && (!viewer || viewer.scene.isReady());
        if (ready || Date.now() > deadline) break;
        await new Promise((r) => setTimeout(r, 120));
      }
      // The grid rebuild after a zoom is debounced by ~120 ms. Without waiting
      // it out, a capture can show the grid that was built for the PREVIOUS
      // viewing distance -- which is exactly the bug a review shot should catch
      // rather than create.
      await new Promise((r) => setTimeout(r, 220));
      if (viewer) viewer.requestRender(3);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return true;
    },
  };
}

// Anything thrown during startup must be visible, not swallowed into a blank
// window: the harness and the critic both treat a console error as a failure.
boot().catch((err) => {
  console.error("[AssetViewer] boot failed:", err);
  setStatus("Startup failed: " + (err && err.message));
});

})();
