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
 * EXIT CODE is 1 when the asset could not be read, so a script can branch on
 * it; a render failure alone still prints the numbers and exits 0.
 */

const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

const APP_DIR = __dirname;
const { inspectAsset, kindFor, GLTF_EXTS } = require("./inspect.js");
const objFormat = require("./obj.js");
const fbxFormat = require("./fbx.js");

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
async function describe(file) {
  const stat = await fsp.stat(file);
  const asset = await inspectAsset(file, stat);
  const ext = path.extname(file).toLowerCase();

  if (asset.kind === "mesh" && asset.ok && !GLTF_EXTS.includes(ext)) {
    // The scan is header-only for these; the geometry read is what measures
    // them, and it is the same call the app makes when you click the asset.
    try {
      const geometry = ext === ".obj"
        ? await objFormat.read(file, () => true)
        : fbxFormat.read(await fsp.readFile(file));
      applyGeometry(asset.mesh, geometry);
    } catch (err) {
      asset.mesh.readError = err.message;
      (asset.mesh.warnings = asset.mesh.warnings || []).unshift({
        level: "err",
        text: "Geometry could not be read: " + err.message,
      });
    }
  }
  return asset;
}

/** Fold a geometry read into the mesh summary: exact counts and a real box. */
function applyGeometry(mesh, geometry) {
  mesh.triangles = geometry.triangles;
  mesh.exactTriangles = true;
  mesh.parts = geometry.parts.length;
  if (geometry.converted) mesh.converted = geometry.converted;
  if (geometry.mtlFound !== undefined) mesh.mtlFound = geometry.mtlFound;

  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let vertices = 0;
  for (const part of geometry.parts) {
    vertices += part.vertexCount;
    const p = part.positions;
    for (let i = 0; i < p.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        if (p[i + k] < min[k]) min[k] = p[i + k];
        if (p[i + k] > max[k]) max[k] = p[i + k];
      }
    }
  }
  if (min[0] === Infinity) return;

  mesh.drawVertices = vertices;
  mesh.bboxMin = min;
  mesh.bboxMax = max;
  mesh.size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  mesh.center = [(max[0] + min[0]) / 2, (max[1] + min[1]) / 2, (max[2] + min[2]) / 2];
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
    add("alpha", image.alpha ? "present" : "none");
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

function printReport(asset, renders) {
  const rows = reportLines(asset);
  const width = rows.reduce((a, r) => Math.max(a, r[0].length), 0);
  const out = [""];
  const rule = Math.max(4, 64 - asset.name.length);
  out.push("=== " + asset.name + " " + "=".repeat(rule));
  for (const [k, v] of rows) out.push("  " + k.padEnd(width) + " : " + v);

  const warnings = (asset.mesh && asset.mesh.warnings) ||
    (asset.image && asset.image.warnings) || (asset.font && asset.font.warnings) ||
    asset.warnings || [];
  if (warnings.length) {
    out.push("");
    out.push("  import checklist (" + warnings.length + ")");
    for (const w of warnings) {
      out.push("    [" + w.level.toUpperCase().padEnd(4) + "] " + w.text);
    }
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
        const { resolve: ok, reject: no } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? no(new Error(msg.error.message)) : ok(msg.result);
      };
    });
  }
  send(method, params) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error("CDP timeout on " + method));
        }
      }, 180000);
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
 * Render the requested views of one asset.
 *
 * The app is started on its own temp profile, pointed at the asset's folder,
 * and told to select that one file. Its settings.json is saved and put back
 * afterwards: a report is a read-only operation as far as the user's window
 * layout and last-opened folder are concerned.
 */
async function renderViews(file, args, writePng) {
  const settingsFile = path.join(APP_DIR, "settings.json");
  const savedSettings = await fsp.readFile(settingsFile, "utf8").catch(() => null);
  const userDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "assetreport-"));
  const child = spawn(
    electronBinary(),
    [APP_DIR, "--remote-debugging-port=" + args.port, "--user-data-dir=" + userDataDir],
    { cwd: APP_DIR, stdio: ["ignore", "pipe", "pipe"] }
  );
  const noise = [];
  child.stdout.on("data", (d) => noise.push(String(d)));
  child.stderr.on("data", (d) => noise.push(String(d)));

  const written = [];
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
  return written;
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

  const asset = await describe(file);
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

  if (!args.quiet) printReport(asset, renders);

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
      warnings: (asset.mesh && asset.mesh.warnings) ||
        (asset.image && asset.image.warnings) || asset.warnings || [],
      renders: renders.map((r) => ({ view: r.view, file: r.file })),
    };
    await fsp.writeFile(plan.json, JSON.stringify(payload, null, 2), "utf8");
    if (!args.quiet) process.stdout.write("  json     " + plan.json + "\n\n");
  }

  process.exit(asset.ok ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write("asset-report: " + (err && err.stack ? err.stack : err) + "\n");
  process.exit(1);
});
