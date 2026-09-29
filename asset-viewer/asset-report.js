/**
 * asset-report.js -- one asset in, pictures and numbers out.
 *
 *   node asset-report.js -i "path/to/model.glb" -o "path/to/output"
 *
 * WHAT IT IS FOR
 *
 * Answering "what IS this asset" without opening a window: the dimensions,
 * the triangle and vertex counts, the pivot offset, the units, the import
 * warnings -- printed to the terminal for a person or a language model to
 * read -- plus rendered views of the same model written as PNGs, so whoever
 * is reading the numbers can also see the thing.
 *
 * Every number comes from the SAME readers the app uses (inspect.js, obj.js,
 * fbx.js), so a report and the app's HUD cannot disagree. The pictures come
 * from the app's own viewport, driven over CDP the way tools/shoot.js drives
 * it, because rendering needs a GPU context and a Babylon scene -- there is
 * no honest way to produce "what it looks like" from Node alone.
 *
 * OPTIONS
 *
 *   -i  <file>      the asset: .glb .gltf .obj .fbx (also .png/.wav/... for
 *                   numbers only)
 *   -o  <path>      output folder, or a .png/.json file. Default: a folder
 *                   named after the asset, beside it.
 *   -views <list>   comma-separated view presets, or "none".
 *                   Default: iso,front,right,top
 *                   Available: iso iso2 front back left right top bottom low
 *   -size <px>      square edge of each rendered view (default 1024)
 *   -sheet          also write the six-view labelled contact sheet
 *   -json           also write the report as JSON next to the images
 *   -grid           keep the ground grid in the renders (off by default, so a
 *                   view is only the asset)
 *   -no-render      numbers only: no Electron, no images, instant
 *   -quiet          suppress the human-readable block (use with -json)
 *   -port <n>       CDP port for the render pass (default 9333)
 *
 * HIERARCHY (-tree)
 *
 *   -tree           print the node tree: each node's local position, rotation
 *                   and scale, its own mesh (triangles, materials) and its own
 *                   world-space size. glTF only has a real tree; OBJ/FBX list
 *                   their draw parts flat.
 *   -depth <n>      deepest level printed (default 8)
 *   -max-nodes <n>  lines printed per asset (default 300)
 *   -no-collapse    keep repeated siblings ("Label x33" is the default)
 *
 * FOLDER MODE: -i <folder>
 *
 * Every asset under the folder (same walk and skip list as the app's library),
 * numbers only unless -sheet. One summary line per file on stdout, plus the
 * tree under each with -tree. Rows come from library-rows.js, the same code as
 * the app's Export > report, so the columns match it exactly.
 *
 *   -json           write JSONL, one row per file   (<folder>_assets.jsonl)
 *                   -- empty columns are dropped from JSONL rows
 *   -csv            write CSV                        (<folder>_assets.csv)
 *   -o <file>       the extension picks the format: .jsonl .csv .json (the
 *                   app's report shape) or .txt (the stdout text); "-" streams
 *                   JSONL (CSV with -csv) to stdout instead
 *   -kind <list>    only these kinds: mesh,image,audio,font
 *   -sheet          texture contact sheet(s): every image as a labelled tile,
 *                   -per-sheet <n> (default 100) per PNG, -cell <px> (128).
 *                   Drawn by the app, so it launches Electron.
 *
 * PNG textures with an alpha channel are decoded (png-pixels.js) to say
 * whether the alpha is actually used: unused / cutout / blended.
 *
 * From WSL, anything that needs the app re-runs itself on the Windows side
 * (see "WSL bridge"); printed paths are then Windows paths.
 *
 * EXIT CODE is 1 when the asset could not be read, so a script can branch on
 * it; a render failure alone still prints the numbers and exits 0. Folder mode
 * exits 0 even when some files are unreadable -- their rows say readable: no.
 */

const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn, spawnSync, execFileSync } = require("child_process");

const APP_DIR = __dirname;
const {
  inspectAsset, inspectAll, walk, kindFor, readGltfJson, gltfNodeTree, GLTF_EXTS, MAX_FILES,
} = require("./inspect.js");
const objFormat = require("./obj.js");
const fbxFormat = require("./fbx.js");
const LibraryRows = require("./library-rows.js");
const { pngAlpha } = require("./png-pixels.js");

const DEFAULT_VIEWS = ["iso", "front", "right", "top"];
const ALL_VIEWS = [
  "iso", "iso2", "front", "back", "left", "right", "top", "bottom", "low",
];

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = {
    input: null,
    output: null,
    views: DEFAULT_VIEWS.slice(),
    // Shaded, not the app's shaded-wireframe default: the question a report
    // answers is "what does this asset look like", and on anything dense the
    // wireframe overlay covers the surface it is drawn on.
    mode: "shaded",
    size: 1024,
    sheet: false,
    json: false,
    grid: false,
    render: true,
    quiet: false,
    port: 9333,
    csv: false,
    tree: false,
    depth: 8,
    maxNodes: 300,
    collapse: true,
    kinds: null,
    perSheet: 100,
    cell: 128,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    // Both -x and --x, because both get typed.
    switch (a.replace(/^--/, "-")) {
      case "-i": case "-in": case "-input": out.input = next(); break;
      case "-o": case "-out": case "-output": out.output = next(); break;
      case "-views": case "-view": out.views = parseViews(next()); break;
      case "-mode": out.mode = parseMode(next()); break;
      case "-size": out.size = Math.max(64, parseInt(next(), 10) || 1024); break;
      case "-sheet": out.sheet = true; break;
      case "-json": out.json = true; break;
      case "-grid": out.grid = true; break;
      case "-no-render": case "-norender": out.render = false; break;
      case "-quiet": out.quiet = true; break;
      case "-port": out.port = parseInt(next(), 10) || out.port; break;
      case "-csv": out.csv = true; break;
      case "-tree": out.tree = true; break;
      case "-depth": out.depth = Math.max(1, parseInt(next(), 10) || out.depth); break;
      case "-max-nodes": case "-maxnodes": out.maxNodes = Math.max(1, parseInt(next(), 10) || out.maxNodes); break;
      case "-no-collapse": case "-nocollapse": out.collapse = false; break;
      case "-kind": case "-kinds": out.kinds = parseKinds(next()); break;
      case "-per-sheet": out.perSheet = Math.max(1, parseInt(next(), 10) || out.perSheet); break;
      case "-cell": out.cell = Math.max(48, parseInt(next(), 10) || out.cell); break;
      case "-h": case "-help": out.help = true; break;
      default:
        // A bare path is the input, so `node asset-report.js model.glb` works.
        if (!a.startsWith("-") && !out.input) out.input = a;
        break;
    }
  }
  return out;
}

function parseViews(value) {
  if (!value) return [];
  const list = String(value).toLowerCase() === "none"
    ? []
    : String(value).split(",").map((v) => v.trim()).filter(Boolean);
  const bad = list.filter((v) => ALL_VIEWS.indexOf(v) === -1);
  if (bad.length) {
    throw new Error(
      "unknown view(s): " + bad.join(", ") + "\n  available: " + ALL_VIEWS.join(" ")
    );
  }
  return list;
}

const KINDS = ["mesh", "image", "audio", "font"];

function parseKinds(value) {
  const list = String(value || "").toLowerCase().split(",").map((v) => v.trim()).filter(Boolean)
    .map((v) => ({ meshes: "mesh", images: "image", textures: "image", texture: "image", sound: "audio" }[v] || v));
  const bad = list.filter((v) => KINDS.indexOf(v) === -1);
  if (bad.length || !list.length) throw new Error("-kind takes " + KINDS.join(",") + " (got " + value + ")");
  return new Set(list);
}

function parseMode(value) {
  const map = {
    shaded: "shaded",
    wire: "wireframe",
    wireframe: "wireframe",
    shadedwire: "shadedWire",
    both: "shadedWire",
  };
  const mode = map[String(value || "").toLowerCase()];
  if (!mode) throw new Error("unknown -mode: use shaded, wire or shadedwire");
  return mode;
}

function usage() {
  process.stdout.write([
    "",
    "asset-report -- render an asset and report what it is",
    "",
    "  node asset-report.js -i \"model.glb\" -o \"out\"",
    "",
    "  -i <file>      .glb .gltf .obj .fbx  (any asset for numbers only)",
    "  -o <path>      output folder, or a .png / .json file",
    "  -views <list>  " + DEFAULT_VIEWS.join(",") + " by default; \"none\" to skip",
    "                 (" + ALL_VIEWS.join(" ") + ")",
    "  -mode <m>      shaded (default) | wire | shadedwire",
    "  -size <px>     edge of each view, default 1024",
    "  -sheet         also write the six-view labelled contact sheet",
    "  -json          also write the report as JSON",
    "  -grid          keep the ground grid in the renders",
    "  -no-render     numbers only, no Electron",
    "  -quiet         no human-readable block",
    "",
    "  -tree          node tree: local pos/rot/scale, mesh, materials, size",
    "  -depth <n>     tree depth limit (default 8)",
    "  -max-nodes <n> tree lines per asset (default 300)",
    "  -no-collapse   do not fold repeated siblings into \"Name xN\"",
    "",
    "  node asset-report.js -i \"folder\" [-json | -csv | -o out.jsonl|.csv|.json|.txt|-] [-tree]",
    "                 folder mode: every asset below, one row each",
    "  -kind <list>   only mesh,image,audio,font",
    "  -sheet         texture contact sheet PNG(s) (-per-sheet 100, -cell 128)",
    "",
  ].join("\n") + "\n");
}

// ---------------------------------------------------------------------------
// The numbers
// ---------------------------------------------------------------------------

/**
 * Everything the readers can say about the file, including the facts that only
 * come from reading the geometry (an FBX's exact triangle count, the bounding
 * box of a format whose scan does not measure one).
 */
async function describe(file, stat, withTree) {
  const asset = await inspectAsset(file, stat || (await fsp.stat(file)));
  const ext = path.extname(file).toLowerCase();
  if (asset.kind === "image" && asset.ok && ext === ".png" && asset.image.alpha) {
    // The header says the channel exists; the pixels say whether it is used.
    try {
      const facts = pngAlpha(await fsp.readFile(file));
      if (facts) {
        Object.assign(asset.image, facts);
        LibraryRows.mergeDerivedWarnings(asset.image);
      }
    } catch (err) {
      asset.image.warnings.unshift({ level: "err", text: "Pixel data does not decode: " + err.message });
    }
  }
  if (asset.kind !== "mesh" || !asset.ok) return asset;

  if (GLTF_EXTS.includes(ext)) {
    if (withTree) {
      // A second header read: inspectAsset keeps the numbers, not the document.
      try {
        asset.tree = { nodes: gltfNodeTree((await readGltfJson(file)).json) };
      } catch (err) {
        asset.tree = { nodes: [], note: "hierarchy unreadable: " + err.message };
      }
    }
    return asset;
  }

  // The scan is header-only for these; the geometry read is what measures
  // them, and it is the same call the app makes when you click the asset.
  try {
    const geometry = ext === ".obj"
      ? await objFormat.read(file, () => true)
      : fbxFormat.read(await fsp.readFile(file));
    applyGeometry(asset.mesh, geometry);
    if (withTree) {
      asset.tree = {
        nodes: geometry.parts.map(partNode),
        note: ext === ".obj"
          ? "flat: OBJ has no hierarchy -- one part per group x material, world metres"
          : "flat: FBX mesh parts, baked to world metres, Y up",
      };
    }
  } catch (err) {
    asset.mesh.readError = err.message;
    (asset.mesh.warnings = asset.mesh.warnings || []).unshift({
      level: "err",
      text: "Geometry could not be read: " + err.message,
    });
    if (withTree) asset.tree = { nodes: [], note: "geometry unreadable" };
  }
  return asset;
}

/** AABB over one or more flat xyz arrays, or null when there are no points. */
function boundsOf(arrays) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (const p of arrays) {
    for (let i = 0; i < p.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        if (p[i + k] < min[k]) min[k] = p[i + k];
        if (p[i + k] > max[k]) max[k] = p[i + k];
      }
    }
  }
  if (min[0] === Infinity) return null;
  return {
    bboxMin: min,
    bboxMax: max,
    size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    center: [(max[0] + min[0]) / 2, (max[1] + min[1]) / 2, (max[2] + min[2]) / 2],
  };
}

/** An OBJ/FBX draw part in the same shape gltfNodeTree() gives a node. */
function partNode(part, index) {
  const name = part.name || "part#" + index;
  const mesh = {
    name,
    triangles: part.triangles !== undefined ? part.triangles : Math.floor(part.vertexCount / 3),
    vertices: part.vertexCount,
    materials: part.material && part.material.name ? [part.material.name] : [],
  };
  return { name, index, mesh: Object.assign(mesh, boundsOf([part.positions]) || {}), children: [] };
}

/** Fold a geometry read into the mesh summary: exact counts and a real box. */
function applyGeometry(mesh, geometry) {
  mesh.triangles = geometry.triangles;
  mesh.exactTriangles = true;
  mesh.parts = geometry.parts.length;
  if (geometry.converted) mesh.converted = geometry.converted;
  if (geometry.mtlFound !== undefined) mesh.mtlFound = geometry.mtlFound;

  const box = boundsOf(geometry.parts.map((p) => p.positions));
  if (!box) return;

  mesh.drawVertices = geometry.parts.reduce((n, p) => n + p.vertexCount, 0);
  Object.assign(mesh, box);
  mesh.maxDim = Math.max(mesh.size[0], mesh.size[1], mesh.size[2]);
  mesh.pivotDist = Math.sqrt(
    mesh.center[0] ** 2 + mesh.center[1] ** 2 + mesh.center[2] ** 2
  );
  mesh.measured = true;
}

// -- Formatting (mirrors the app's HUD, so the two read the same) ------------

function fmtLen(v) {
  if (!isFinite(v)) return "-";
  const a = Math.abs(v);
  const u = a >= 1 ? { s: 1, n: "m", d: 3 }
    : a >= 0.01 ? { s: 100, n: "cm", d: 2 }
      : { s: 1000, n: "mm", d: 1 };
  let text = (v * u.s).toFixed(u.d);
  if (text.indexOf(".") !== -1) text = text.replace(/0+$/, "").replace(/\.$/, "");
  return (text === "-0" ? "0" : text) + " " + u.n;
}

function fmtCount(n) {
  return typeof n === "number" ? n.toLocaleString("en-US") : "-";
}

function fmtBytes(n) {
  if (n < 1024) return n + " B";
  if (n < 1048576) return (n / 1024).toFixed(1) + " KB";
  return (n / 1048576).toFixed(2) + " MB";
}

/** Same wording as the HUD's alpha row (renderer.js alphaSummary). */
function alphaText(m) {
  if (!m.alpha) return "none (opaque format)";
  if (m.alphaUsed === undefined) return "present (pixels not measured)";
  if (!m.alphaUsed) return "present but unused (all 255)";
  const bits = [Math.round(m.transparentPct) + "% clear"];
  bits.push(m.partialPct >= 0.5 ? Math.round(m.partialPct) + "% partial" : "hard edges");
  return "in use (" + (m.alphaBinary ? "cutout" : "blended") + ") - " + bits.join(", ");
}

function fmtTime(s) {
  if (!isFinite(s)) return "-";
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  return m + ":" + (rest < 10 ? "0" : "") + rest.toFixed(2);
}

/**
 * The report as lines of `key: value`.
 *
 * Deliberately flat and label-first: it is read by people scanning for one
 * number and by models that do better with explicit keys than with prose.
 */
function reportLines(asset) {
  const rows = [];
  const add = (k, v) => rows.push([k, v]);
  add("file", asset.name);
  add("path", asset.path);
  add("kind", asset.kind || "unsupported");
  add("size on disk", fmtBytes(asset.size));
  add("readable", asset.ok ? "yes" : "NO -- " + (asset.error || "unknown"));

  const m = asset.mesh;
  if (m) {
    add("format", m.format + (m.fbxVersion ? " " + m.fbxVersion + (m.fbxBinary ? " binary" : " ASCII") : "") +
      (m.gltfVersion ? " " + m.gltfVersion : ""));
    if (m.size) {
      add("dimensions W x H x D", m.size.map(fmtLen).join("  x  "));
      add("dimensions (metres)", m.size.map((v) => v.toFixed(6)).join(", "));
      add("bbox min", m.bboxMin.map((v) => v.toFixed(6)).join(", "));
      add("bbox max", m.bboxMax.map((v) => v.toFixed(6)).join(", "));
      add("centre", m.center.map((v) => v.toFixed(6)).join(", "));
      add("longest dimension", fmtLen(m.maxDim));
    }
    if (m.pivotDist !== undefined) add("pivot offset from origin", fmtLen(m.pivotDist));
    add("triangles", (m.exactTriangles === false ? "~" : "") + fmtCount(m.triangles));
    add("vertices", fmtCount(m.vertices));
    if (m.drawVertices) add("vertices after de-indexing", fmtCount(m.drawVertices));
    if (m.faces !== undefined) {
      add("faces", fmtCount(m.faces) +
        (m.quads || m.ngons ? "  (" + (m.quads || 0) + " quads, " + (m.ngons || 0) + " n-gons)" : "  (all triangles)"));
    }
    if (m.meshes !== undefined) add("meshes", String(m.meshes));
    if (m.parts !== undefined) add("draw parts", String(m.parts));
    if (m.materials !== undefined) add("materials", String(m.materials));
    if (m.mtllib) add("material library", m.mtllib + (m.mtlFound === false ? "  (MISSING)" : m.mtlFound ? "  (found)" : ""));
    if (m.textures !== undefined) add("textures / images", m.textures + " / " + m.images);
    if (m.animations !== undefined) add("animations / skins", m.animations + " / " + m.skins);
    if (m.converted) add("file units", m.converted.unitName + " -> metres, up " + m.converted.upAxis);
    if (m.unbakedTransforms !== undefined) {
      add("node transforms", m.unbakedTransforms === 0 ? "baked" : m.unbakedTransforms + " unbaked");
    }
    if (m.attributes) add("attributes", m.attributes.join(" "));
    if (m.generator) add("generator", m.generator);
  }

  const image = asset.image;
  if (image) {
    add("format", image.format + " " + (image.colorName || ""));
    add("dimensions", image.width + " x " + image.height + " px");
    add("bit depth", image.bitDepth + " bit/channel");
    add("alpha", alphaText(image));
    add("power of two", image.pot ? "yes" : "no");
    add("block compression", image.blockAligned ? "usable" : "blocked (not x4)");
    add("VRAM RGBA32 + mips", fmtBytes(image.vramMipBytes));
  }

  const audio = asset.audio;
  if (audio) {
    add("codec", audio.codec || "-");
    add("duration", audio.duration ? fmtTime(audio.duration) : "-");
    add("sample rate", audio.sampleRate ? audio.sampleRate + " Hz" : "-");
    add("channels", audio.channels ? String(audio.channels) : "-");
  }

  const font = asset.font;
  if (font) {
    add("container", font.container + (font.container !== font.flavor ? " (" + font.flavor + " inside)" : ""));
    add("family / style", (font.family || "-") + " / " + (font.subfamily || "-"));
    add("outlines", font.outlines || "-");
    add("glyphs", fmtCount(font.glyphs));
    add("code points", fmtCount(font.codepoints));
    if (font.asciiMissing !== undefined) {
      add("basic latin", font.symbol ? "symbol font" : font.asciiMissing ? "missing " + font.asciiMissing + " of 95" : "complete");
    }
    if (font.scripts) add("scripts", font.scripts.join(", ") || "none detected");
    if (font.variable) {
      add("variable axes", font.axes.map((a) => a.tag.trim() + " " + a.min + "-" + a.max + " (" + a.def + ")").join(", "));
    }
    if (font.embedding) add("embedding", font.embedding);
    if (font.version) add("version", font.version);
  }
  return rows;
}

function printReport(asset, renders, shapedTree) {
  const rows = reportLines(asset);
  const width = rows.reduce((a, r) => Math.max(a, r[0].length), 0);
  const out = [""];
  const rule = Math.max(4, 64 - asset.name.length);
  out.push("=== " + asset.name + " " + "=".repeat(rule));
  for (const [k, v] of rows) out.push("  " + k.padEnd(width) + " : " + v);

  const warnings = LibraryRows.warningsOf(asset);
  if (warnings.length) {
    out.push("");
    out.push("  import checklist (" + warnings.length + ")");
    for (const w of warnings) {
      out.push("    [" + w.level.toUpperCase().padEnd(4) + "] " + w.text);
    }
  }
  if (shapedTree) {
    out.push("");
    out.push("  hierarchy  " + treeHeadline(shapedTree));
    out.push("    " + TREE_LEGEND);
    for (const line of treeLines(shapedTree.nodes, 4)) out.push(line);
  }
  if (renders && renders.length) {
    out.push("");
    out.push("  rendered " + renders.length + " image(s)");
    for (const r of renders) out.push("    " + r.view.padEnd(6) + " " + r.file);
  }
  out.push("");
  process.stdout.write(out.join("\n") + "\n");
}

// ---------------------------------------------------------------------------
// The hierarchy (-tree)
// ---------------------------------------------------------------------------

const TREE_LEGEND =
  "local TRS in the file's space (glTF: metres, right-handed, +Y up); " +
  "rot = Euler deg in Unity order (Z, X, Y); identity parts omitted; " +
  "[...] = the node's own mesh, size = its world AABB";

/** Unity's "Name (3)" and Blender's "Name.003" are the same thing repeated. */
function baseName(name) {
  return String(name).replace(/\s*\(\d+\)$/, "").replace(/\.\d{3}$/, "") || String(name);
}

const round6 = (v) => (typeof v === "number" ? Math.round(v * 1e6) / 1e6 : v);
const round3v = (a) => (Array.isArray(a) ? a.map(round6) : a);

/**
 * Apply the depth and node-count limits and fold repeated siblings.
 *
 * Siblings with the same base name and the same mesh-or-not become ONE entry
 * with `count`, showing the first member's values and the range its members'
 * positions span -- a scene's 33 UI labels are one line, not 33. What is cut
 * is counted, never silently dropped.
 */
function shapeTree(roots, opts) {
  const sizes = new Map();
  const countAll = (n) => {
    if (!sizes.has(n)) sizes.set(n, 1 + n.children.reduce((s, c) => s + countAll(c), 0));
    return sizes.get(n);
  };
  let budget = opts.maxNodes;
  let hidden = 0;
  let limitHit = false;

  const groups = (list) => {
    if (!opts.collapse) return list.map((n) => [n]);
    const byKey = new Map();
    for (const n of list) {
      const key = baseName(n.name) + "\u0000" + (n.mesh ? "m" : "");
      if (!byKey.has(key)) byKey.set(key, []);
      byKey.get(key).push(n);
    }
    return Array.from(byKey.values());
  };

  const shape = (list, depth) => {
    const out = [];
    for (const members of groups(list)) {
      if (budget <= 0) {
        hidden += members.reduce((s, n) => s + countAll(n), 0);
        limitHit = true;
        continue;
      }
      budget--;
      const n = members[0];
      const item = { name: members.length > 1 ? baseName(n.name) : n.name, index: n.index };
      if (members.length > 1) {
        item.count = members.length;
        hidden += members.slice(1).reduce((s, m) => s + countAll(m), 0);
        if (members.every((m) => m.translation)) {
          const lo = members[0].translation.slice();
          const hi = members[0].translation.slice();
          for (const m of members) {
            for (let k = 0; k < 3; k++) {
              lo[k] = Math.min(lo[k], m.translation[k]);
              hi[k] = Math.max(hi[k], m.translation[k]);
            }
          }
          item.posRange = [round3v(lo), round3v(hi)];
        }
      }
      for (const key of ["translation", "euler", "rotation", "scale"]) {
        if (n[key]) item[key] = round3v(n[key]);
      }
      if (n.worldScale && n.scale && !isAll(n.worldScale.map((v, k) => v - n.scale[k]), 0)) {
        item.worldScale = round3v(n.worldScale);
      }
      for (const key of ["matrix", "camera", "skin", "extras", "extensions"]) {
        if (n[key] !== undefined) item[key] = n[key];
      }
      if (n.mesh) {
        const m = Object.assign({}, n.mesh);
        for (const key of ["bboxMin", "bboxMax", "size", "center"]) if (m[key]) m[key] = round3v(m[key]);
        item.mesh = m;
      }
      if (n.children.length) {
        if (depth + 1 >= opts.depth) {
          item.belowDepth = countAll(n) - 1;
          hidden += item.belowDepth;
        } else {
          item.children = shape(n.children, depth + 1);
        }
      }
      out.push(item);
    }
    return out;
  };

  const nodes = shape(roots, 0);
  const total = roots.reduce((s, n) => s + countAll(n), 0);
  return { total, hidden, limitHit, nodes };
}

function fmtNum(v) {
  let s = (Math.round(v * 1e4) / 1e4).toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
  if (s === "-0") s = "0";
  return s;
}
const fmtVec = (a) => "(" + a.map(fmtNum).join(", ") + ")";
const isAll = (a, v) => !a || a.every((x) => Math.abs(x - v) < 1e-6);

function treeHeadline(shaped) {
  return shaped.total + " node(s)" +
    (shaped.hidden ? ", " + shaped.hidden + " folded or cut" : "") +
    (shaped.note ? "  -- " + shaped.note : "");
}

/** One indented line per shaped node. */
function treeLines(nodes, indent) {
  const lines = [];
  const walkLines = (list, depth) => {
    for (const n of list) {
      const bits = [n.name + (n.count ? " x" + n.count : "")];
      const tags = ["camera", "skin", "matrix"].filter((k) => n[k]);
      if (tags.length) bits.push("<" + tags.join(" ") + ">");
      if (n.translation && !isAll(n.translation, 0)) {
        bits.push("pos " + fmtVec(n.translation) + (n.count ? " (first)" : ""));
      }
      if (n.posRange && !isAll(n.posRange[0].map((v, k) => v - n.posRange[1][k]), 0)) {
        bits.push("pos range " + fmtVec(n.posRange[0]) + ".." + fmtVec(n.posRange[1]));
      }
      if (n.euler && !isAll(n.euler, 0)) bits.push("rot " + fmtVec(n.euler));
      if (n.scale && !isAll(n.scale, 1)) bits.push("scl " + fmtVec(n.scale));
      // A mesh-less node's world scale is the only size hint a collider gets.
      if (!n.mesh && n.worldScale) bits.push("world scl " + fmtVec(n.worldScale));
      if (n.mesh) {
        const m = n.mesh;
        const inner = [];
        if (m.name !== n.name) inner.push("mesh " + m.name);
        inner.push(fmtCount(m.triangles) + " tris");
        if (m.materials.length) inner.push("mat " + m.materials.join(", "));
        if (m.size) inner.push("size " + m.size.map(fmtLen).join(" x ") + " at " + fmtVec(m.center));
        bits.push("[" + inner.join("  ") + "]");
      }
      if (n.extras && Object.keys(n.extras).length) bits.push("extras{" + Object.keys(n.extras).join(",") + "}");
      if (n.extensions && n.extensions.length) bits.push("ext{" + n.extensions.join(",") + "}");
      lines.push(" ".repeat(indent + depth * 2) + bits.join("  "));
      if (n.children) walkLines(n.children, depth + 1);
      if (n.belowDepth) lines.push(" ".repeat(indent + (depth + 1) * 2) + "... " + n.belowDepth + " below depth limit");
    }
  };
  walkLines(nodes, 0);
  return lines;
}

/** The tree payload a report carries: shaped, with the reader's note. */
function treeFor(asset, args) {
  if (!asset.tree) return null;
  const shaped = shapeTree(asset.tree.nodes, args);
  if (asset.tree.note) shaped.note = asset.tree.note;
  if (shaped.limitHit) {
    shaped.note = (shaped.note ? shaped.note + "; " : "") + "node limit " + args.maxNodes + " reached (-max-nodes)";
  }
  return shaped;
}

// ---------------------------------------------------------------------------
// The pictures: drive the app's own viewport over CDP
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        try {
          resolve(JSON.parse(body));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(2000, () => req.destroy(new Error("timeout")));
  });
}

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
  }
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.onopen = () => resolve();
      this.ws.onerror = (e) => reject(new Error("CDP socket error: " + (e && e.message)));
      this.ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (!msg.id || !this.pending.has(msg.id)) return;
        const { resolve: ok, reject: no, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        msg.error ? no(new Error(msg.error.message)) : ok(msg.result);
      };
    });
  }
  send(method, params) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    return new Promise((resolve, reject) => {
      // Cleared on reply: a live 180 s timer per call would hold the process
      // open for three minutes after the last one (folder mode does not exit()).
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error("CDP timeout on " + method));
        }
      }, 180000);
      this.pending.set(id, { resolve, reject, timer });
    });
  }
  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression, awaitPromise: true, returnByValue: true,
    });
    if (res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error((d.exception && d.exception.description) || d.text);
    }
    return res.result ? res.result.value : undefined;
  }
  close() {
    try {
      this.ws.close();
    } catch (_) {
      /* already gone */
    }
  }
}

function electronBinary() {
  for (const c of [
    path.join(APP_DIR, "node_modules", "electron", "dist", "electron.exe"),
    path.join(APP_DIR, "node_modules", "electron", "dist", "electron"),
  ]) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error("electron not found -- run npm install in asset-viewer first");
}

/**
 * Start the app, hand `work(cdp)` a scriptable page, and always clean up.
 *
 * The app is started on its own temp profile. Its settings.json is saved and
 * put back afterwards: a report is a read-only operation as far as the user's
 * window layout and last-opened folder are concerned.
 */
async function withApp(args, work) {
  const settingsFile = path.join(APP_DIR, "settings.json");
  const savedSettings = await fsp.readFile(settingsFile, "utf8").catch(() => null);
  const userDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "assetreport-"));
  // When the WSL bridge runs this file under electron.exe-as-Node, the flag
  // must not reach the app, or it too would start as plain Node.
  const env = Object.assign({}, process.env);
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(
    electronBinary(),
    [APP_DIR, "--remote-debugging-port=" + args.port, "--user-data-dir=" + userDataDir],
    { cwd: APP_DIR, stdio: ["ignore", "pipe", "pipe"], env }
  );
  const noise = [];
  child.stdout.on("data", (d) => noise.push(String(d)));
  child.stderr.on("data", (d) => noise.push(String(d)));

  let cdp = null;
  try {
    const deadline = Date.now() + 40000;
    let page = null;
    for (;;) {
      try {
        const list = await getJson("http://127.0.0.1:" + args.port + "/json/list");
        page = list.find((t) => t.type === "page" && /index\.html/.test(t.url));
      } catch (_) {
        /* devtools endpoint not up yet */
      }
      if (page) break;
      if (Date.now() > deadline) throw new Error("the app did not start");
      await sleep(200);
    }
    cdp = new CDP(page.webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send("Runtime.enable");
    for (;;) {
      if (await cdp.eval("!!window.__assetViewer")) break;
      if (Date.now() > deadline) throw new Error("the app never became scriptable");
      await sleep(200);
    }
    return await work(cdp);
  } finally {
    if (cdp) cdp.close();
    child.kill();
    await sleep(500);
    await fsp.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
    // Put the user's settings back exactly as they were.
    if (savedSettings !== null) {
      await fsp.writeFile(settingsFile, savedSettings, "utf8").catch(() => {});
    }
    if (process.env.ASSET_REPORT_DEBUG && noise.length) {
      process.stderr.write(noise.join(""));
    }
  }
}

/** Render the requested views of one asset: open its folder, select it. */
function renderViews(file, args, writePng) {
  return withApp(args, async (cdp) => {
    const written = [];
    const folder = path.dirname(path.resolve(file));
    const base = path.basename(file);
    await cdp.eval(
      "(async () => { const v = window.__assetViewer;" +
      " await v.openFolder(" + JSON.stringify(folder) + ");" +
      " return v.settle(60000); })()"
    );
    const picked = await cdp.eval(
      "(async () => { const v = window.__assetViewer;" +
      " const hit = await v.select(" + JSON.stringify(base) + ");" +
      " if (!hit) return null; await v.settle(120000);" +
      " v.normalize(); return JSON.stringify(v.state().meshFacts || {}); })()"
    );
    if (!picked) throw new Error("the app could not select " + base);

    const opts = JSON.stringify({
      width: args.size, height: args.size, grid: args.grid, mode: args.mode,
    });
    for (const view of args.views) {
      const dataUrl = await cdp.eval(
        "window.__assetViewer.captureView(" + JSON.stringify(view) + ", " + opts + ")"
      );
      if (!dataUrl) throw new Error("capture returned nothing for view " + view);
      written.push({ view, file: await writePng(view, dataUrl) });
    }
    // The sheet inherits the display mode, so it is set even when no
    // individual views were asked for.
    if (args.sheet && !args.views.length) {
      await cdp.eval("window.__assetViewer.captureView(null, " + opts + ")");
    }
    if (args.sheet) {
      const sheet = await cdp.eval("window.__assetViewer.captureSheet()");
      if (sheet) written.push({ view: "sheet", file: await writePng("sheet", sheet) });
    }
    return written;
  });
}

/**
 * Folder contact sheets: every image, `perSheet` to a page, each tile
 * labelled with its name and the numbers this run measured. The app draws
 * (Chromium decodes every listed format); this decides pages and labels.
 */
function renderImageSheets(root, images, args, base) {
  return withApp(args, async (cdp) => {
    await cdp.eval("window.__assetViewer.openFolder(" + JSON.stringify(root) + ")");
    const pages = Math.ceil(images.length / args.perSheet);
    const cols = Math.ceil(Math.sqrt(Math.min(args.perSheet, images.length)));
    const written = [];
    for (let p = 0; p < pages; p++) {
      const slice = images.slice(p * args.perSheet, (p + 1) * args.perSheet);
      const items = slice.map((a) => ({
        rel: a.rel,
        label: a.name.replace(/\.[^.]+$/, ""),
        note: !a.ok ? "unreadable" : a.image.width + "x" + a.image.height + " " + a.ext.slice(1) +
          (a.image.alpha ? " " + (LibraryRows.alphaUse(a.image) || "alpha") : ""),
      }));
      const title = path.basename(root) + "   " + (p * args.perSheet + 1) + "-" +
        (p * args.perSheet + slice.length) + " of " + images.length +
        (pages > 1 ? "   sheet " + (p + 1) + "/" + pages : "");
      const dataUrl = await cdp.eval("window.__assetViewer.imageSheet(" +
        JSON.stringify({ items, cols, cell: args.cell, title }) + ")");
      if (!dataUrl) throw new Error("the app returned no sheet for page " + (p + 1));
      const file = base + "_sheet" + (pages > 1 ? "_" + String(p + 1).padStart(2, "0") : "") + ".png";
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"));
      written.push(file);
    }
    return written;
  });
}

// ---------------------------------------------------------------------------
// Output layout
// ---------------------------------------------------------------------------

/**
 * Where things get written.
 *
 * `-o` is a folder unless it names a .png or .json file; a single .png with
 * several views would silently keep only the last one, so that combination
 * collapses the view list to one.
 */
function planOutput(args, asset) {
  const stem = path.basename(asset.name).replace(/\.[^.]+$/, "").replace(/[^\w.-]+/g, "_") || "asset";
  const target = args.output
    ? path.resolve(args.output)
    : path.join(path.dirname(path.resolve(asset.path)), stem + "_report");
  const ext = path.extname(target).toLowerCase();

  if (ext === ".png") {
    return { dir: path.dirname(target), single: target, stem, json: args.json ? target.replace(/\.png$/i, ".json") : null };
  }
  if (ext === ".json") {
    return { dir: path.dirname(target), single: null, stem, json: target, onlyJson: true };
  }
  return { dir: target, single: null, stem, json: args.json ? path.join(target, stem + ".json") : null };
}

// ---------------------------------------------------------------------------
// Folder mode
// ---------------------------------------------------------------------------

/** One line per asset: the numbers you would scan a whole project for. */
function summaryLine(a) {
  const bits = [a.rel];
  if (!a.ok) {
    bits.push("UNREADABLE -- " + (a.error || "unknown"));
  } else if (a.mesh) {
    const m = a.mesh;
    if (m.size) bits.push(m.size.map(fmtLen).join(" x "));
    bits.push((m.exactTriangles === false ? "~" : "") + fmtCount(m.triangles) + " tris");
    if (m.pivotDist !== undefined) bits.push("pivot " + fmtLen(m.pivotDist) + " off-centre");
  } else if (a.image) {
    bits.push(a.image.width + " x " + a.image.height + " px", (a.image.format + " " + (a.image.colorName || "")).trim(),
      "alpha " + (!a.image.alpha ? "none" : LibraryRows.alphaUse(a.image) || "present (not measured)"));
  } else if (a.audio) {
    bits.push(a.audio.codec || "-", fmtTime(a.audio.duration), (a.audio.sampleRate || "-") + " Hz",
      (a.audio.channels || "-") + " ch");
  } else if (a.font) {
    bits.push((a.font.family || "-") + " / " + (a.font.subfamily || "-"), fmtCount(a.font.glyphs) + " glyphs");
  }
  const warnings = LibraryRows.warningsOf(a);
  const worst = LibraryRows.worstLevel(warnings);
  if (worst !== "ok") {
    const first = warnings.find((w) => w.level === worst);
    bits.push("[" + worst.toUpperCase() + ": " + first.text +
      (warnings.length > 1 ? " +" + (warnings.length - 1) : "") + "]");
  }
  return bits.join("   ");
}

/**
 * Where folder-mode rows go: { format, target } with target null for stdout,
 * or null when only the stdout text was asked for.
 */
function planFolderOutput(root, args) {
  if (args.output === "-") return { format: args.csv ? "csv" : "jsonl", target: null };
  if (args.output) {
    const target = path.resolve(args.output);
    const format = {
      ".csv": "csv", ".jsonl": "jsonl", ".ndjson": "jsonl", ".json": "json", ".txt": "txt",
    }[path.extname(target).toLowerCase()];
    if (!format) throw new Error("-o in folder mode needs .jsonl .csv .json or .txt (or - for stdout)");
    return { format, target };
  }
  if (!args.csv && !args.json) return null;
  const format = args.csv ? "csv" : "jsonl";
  return { format, target: path.join(path.dirname(root), path.basename(root) + "_assets." + format) };
}

async function reportFolder(root, args) {
  let plan;
  try {
    plan = planFolderOutput(root, args);
  } catch (err) {
    process.stderr.write("asset-report: " + err.message + "\n");
    return 2;
  }

  const found = [];
  await walk(root, 0, found);
  const files = args.kinds ? found.filter((f) => args.kinds.has(kindFor(f))) : found;
  const assets = await inspectAll(files, (f, stat) => describe(f, stat, args.tree));
  for (const a of assets) a.rel = path.relative(root, a.path).split(path.sep).join("/");
  assets.sort((a, b) => a.rel.localeCompare(b.rel, undefined, { numeric: true }));
  const truncated = found.length >= MAX_FILES;

  const trees = assets.map((a) => treeFor(a, args));
  const counts = {};
  for (const a of assets) counts[a.kind] = (counts[a.kind] || 0) + 1;
  const unreadable = assets.filter((a) => !a.ok).length;

  const text = [
    "=== " + root,
    "  " + assets.length + " asset(s): " +
      Object.keys(counts).map((k) => counts[k] + " " + k).join(" / ") +
      (unreadable ? "   " + unreadable + " unreadable" : "") +
      (truncated ? "   (TRUNCATED at " + MAX_FILES + " files)" : ""),
  ];
  if (args.tree) text.push("  tree: " + TREE_LEGEND);
  text.push("");
  assets.forEach((a, i) => {
    text.push(summaryLine(a));
    if (trees[i]) {
      text.push("  hierarchy  " + treeHeadline(trees[i]));
      text.push(...treeLines(trees[i].nodes, 4));
    }
  });
  const textOut = text.join("\n") + "\n";

  const rowsOf = () => assets.map((a, i) => {
    const row = LibraryRows.rowFor(a);
    if (trees[i]) row.tree = trees[i];
    return row;
  });
  let body = null;
  if (plan && plan.format === "txt") body = textOut;
  else if (plan && plan.format === "csv") body = LibraryRows.toCsv(assets.map(LibraryRows.rowFor));
  else if (plan && plan.format === "jsonl") {
    // Empty columns dropped: an audio row should not carry 30 blank mesh and
    // texture fields. CSV and .json keep every column (the app's shape).
    const compact = (r) => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== ""));
    body = rowsOf().map((r) => JSON.stringify(compact(r)) + "\n").join("");
  }
  else if (plan && plan.format === "json") {
    body = JSON.stringify({ root, generated: new Date().toISOString(), assets: rowsOf() }, null, 2);
  }

  // Sheets sit next to the rows file when there is one, else beside the folder.
  let sheets = [];
  const images = assets.filter((a) => a.kind === "image");
  if (args.sheet && !images.length) process.stderr.write("asset-report: -sheet: no images in this folder\n");
  if (args.sheet && images.length) {
    const base = plan && plan.target
      ? plan.target.replace(/\.[^.\\/]+$/, "")
      : path.join(path.dirname(root), path.basename(root));
    try {
      sheets = await renderImageSheets(root, images, args, base);
    } catch (err) {
      process.stderr.write("asset-report: contact sheet failed: " + err.message + "\n");
    }
  }

  if (plan && !plan.target) {
    process.stdout.write(body);
    return 0;
  }
  if (!args.quiet && !(plan && plan.format === "txt")) process.stdout.write(textOut);
  if (plan) {
    await fsp.mkdir(path.dirname(plan.target), { recursive: true });
    await fsp.writeFile(plan.target, body, "utf8");
    if (!args.quiet) {
      process.stdout.write("\n  " + plan.format + "  " + plan.target + "  (" + assets.length + " rows)\n");
    }
  }
  if (!args.quiet) for (const s of sheets) process.stdout.write("  sheet  " + s + "\n");
  return 0;
}

// ---------------------------------------------------------------------------
// WSL bridge
//
// From WSL the app is a Windows electron.exe: it cannot open /mnt/... paths,
// its CDP port on the Windows loopback is unreachable under NAT networking,
// and killing it from Linux orphans its process tree. So a run that needs the
// app re-runs THIS file on the Windows side, with electron.exe acting as
// Node, and path arguments translated by wslpath. Numbers-only runs never
// bridge. Set ASSET_REPORT_NO_BRIDGE=1 to opt out.
// ---------------------------------------------------------------------------

const VALUE_FLAGS = new Set([
  "-i", "-in", "-input", "-o", "-out", "-output", "-views", "-view", "-mode", "-size", "-port",
  "-depth", "-max-nodes", "-maxnodes", "-kind", "-kinds", "-per-sheet", "-cell",
]);
const PATH_FLAGS = new Set(["-i", "-in", "-input", "-o", "-out", "-output"]);

function windowsElectronFromWsl() {
  if (process.platform !== "linux" || !/microsoft/i.test(os.release()) || process.env.ASSET_REPORT_NO_BRIDGE) {
    return null;
  }
  const exe = path.join(APP_DIR, "node_modules", "electron", "dist", "electron.exe");
  return fs.existsSync(exe) ? exe : null;
}

function bridgeToWindows(exe, argv) {
  const toWin = (p) => execFileSync("wslpath", ["-w", path.resolve(p)]).toString().trim();
  const out = [];
  let bare = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const flag = a.replace(/^--/, "-");
    if (VALUE_FLAGS.has(flag) && i + 1 < argv.length) {
      const v = argv[++i];
      out.push(a, PATH_FLAGS.has(flag) && v !== "-" ? toWin(v) : v);
    } else if (!a.startsWith("-") && !bare) {
      bare = true;
      out.push(toWin(a));
    } else {
      out.push(a);
    }
  }
  const res = spawnSync(exe, [toWin(__filename)].concat(out), {
    stdio: "inherit",
    env: Object.assign({}, process.env, {
      ELECTRON_RUN_AS_NODE: "1",
      WSLENV: [process.env.WSLENV, "ELECTRON_RUN_AS_NODE"].filter(Boolean).join(":"),
    }),
  });
  if (res.error) {
    process.stderr.write("asset-report: could not start Windows electron from WSL: " + res.error.message + "\n");
    return 1;
  }
  return res.status === null ? 1 : res.status;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write("asset-report: " + err.message + "\n");
    process.exit(2);
  }
  if (args.help || !args.input) {
    usage();
    process.exit(args.input ? 0 : 2);
  }

  const file = path.resolve(args.input);
  const isFolder = fs.existsSync(file) && fs.statSync(file).isDirectory();
  const needsApp = isFolder
    ? args.sheet
    : args.render && kindFor(file) === "mesh" && args.views.length > 0 && !/\.json$/i.test(args.output || "");
  const winElectron = needsApp && windowsElectronFromWsl();
  if (winElectron) {
    process.exitCode = bridgeToWindows(winElectron, process.argv.slice(2));
    return;
  }
  if (isFolder) {
    // exitCode, not exit(): a Windows pipe is async, and exit() would cut off
    // a large JSONL stream mid-write.
    process.exitCode = await reportFolder(file, args);
    return;
  }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    process.stderr.write("asset-report: no such file: " + file + "\n");
    process.exit(1);
  }
  if (!kindFor(file)) {
    process.stderr.write(
      "asset-report: " + path.extname(file) + " is not an asset this app reads.\n" +
      "  meshes .glb .gltf .obj .fbx   textures .png .jpg .jpeg .webp .gif .bmp\n" +
      "  audio  .ogg .wav .mp3 .m4a .flac .aac .opus\n"
    );
    process.exit(1);
  }

  const asset = await describe(file, null, args.tree);
  const tree = treeFor(asset, args);
  const plan = planOutput(args, asset);

  // Renders need a mesh with geometry; anything else is a numbers-only report.
  const canRender = args.render && asset.kind === "mesh" && asset.ok &&
    !plan.onlyJson && args.views.length > 0;
  if (plan.single && args.views.length > 1) {
    args.views = args.views.slice(0, 1);
  }

  let renders = [];
  if (canRender) {
    await fsp.mkdir(plan.dir, { recursive: true });
    const writePng = async (view, dataUrl) => {
      const target = plan.single && view !== "sheet"
        ? plan.single
        : path.join(plan.dir, plan.stem + "_" + view + ".png");
      const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
      await fsp.writeFile(target, bytes);
      return target;
    };
    try {
      renders = await renderViews(file, args, writePng);
    } catch (err) {
      process.stderr.write("asset-report: render failed: " + err.message + "\n");
    }
  }

  if (!args.quiet) printReport(asset, renders, tree);

  if (plan.json) {
    await fsp.mkdir(path.dirname(plan.json), { recursive: true });
    const payload = {
      generated: new Date().toISOString(),
      file: asset.path,
      name: asset.name,
      kind: asset.kind,
      bytes: asset.size,
      readable: asset.ok,
      error: asset.error,
      mesh: asset.mesh,
      image: asset.image,
      audio: asset.audio,
      warnings: LibraryRows.warningsOf(asset),
      renders: renders.map((r) => ({ view: r.view, file: r.file })),
    };
    if (tree) payload.tree = tree;
    await fsp.writeFile(plan.json, JSON.stringify(payload, null, 2), "utf8");
    if (!args.quiet) process.stdout.write("  json     " + plan.json + "\n\n");
  }

  process.exit(asset.ok ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write("asset-report: " + (err && err.stack ? err.stack : err) + "\n");
  process.exit(1);
});
