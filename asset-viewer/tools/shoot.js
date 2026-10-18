/**
 * shoot.js -- drive the running app over CDP and write review screenshots.
 *
 * WHY THIS EXISTS
 *
 * A viewer is judged by what it looks like, and "it looks fine on my machine"
 * is not a check anyone else can repeat. This launches the real app against the
 * real samples, walks it through a fixed list of viewpoints, zoom levels and
 * tool states, and writes one PNG per state plus a report.json that records
 * every console error and page exception seen along the way. Anyone -- a
 * reviewer, a critic agent, a future me -- can then look at the same pictures
 * and the same error list.
 *
 * HOW IT WORKS (the recipe from AGENTS.md, applied here)
 *
 *   - Electron is started with --remote-debugging-port and its own
 *     --user-data-dir, so it never fights the copy you have open.
 *   - The page is driven through window.__assetViewer, the small scripting hook
 *     renderer.js installs. That hook calls the same functions the buttons do,
 *     so a screenshot can only ever show a state a user could reach.
 *   - Node's global WebSocket speaks CDP directly; no puppeteer dependency for
 *     what amounts to four commands.
 *
 * USAGE
 *   node tools/shoot.js [--tag pass1] [--asset "Generator Gear"] [--port 9223]
 *                       [--out shots] [--keep-open]
 */

const fs = require("fs");
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

const APP_DIR = path.resolve(__dirname, "..");

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = {
    tag: "run",
    asset: "Generator Gear.glb",
    audio: ".ogg",
    texture: "Foliage_Leaf",
    port: 9223,
    out: path.join(APP_DIR, "shots"),
    keepOpen: false,
    // Inside samples/ on purpose: main only accepts a renderer-chosen crop
    // folder within the open asset folder, so this is the one destination a
    // scripted run can aim at without answering a native picker.
    cropDir: path.join(APP_DIR, "samples", "crops"),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--tag") out.tag = next();
    else if (a === "--asset") out.asset = next();
    else if (a === "--audio") out.audio = next();
    else if (a === "--texture") out.texture = next();
    else if (a === "--crop-dir") out.cropDir = path.resolve(next());
    else if (a === "--port") out.port = parseInt(next(), 10) || out.port;
    else if (a === "--out") out.out = path.resolve(next());
    else if (a === "--keep-open") out.keepOpen = true;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Minimal CDP client
// ---------------------------------------------------------------------------

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.onopen = () => resolve();
      this.ws.onerror = (e) => reject(new Error("CDP socket error: " + (e && e.message)));
      this.ws.onmessage = (ev) => this.onMessage(ev.data);
    });
  }

  onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (_) {
      return;
    }
    if (msg.id && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.method + ": " + msg.error.message));
      else resolve(msg.result);
      return;
    }
    const subs = this.listeners.get(msg.method);
    if (subs) for (const cb of subs) cb(msg.params || {});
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
      }, 120000);
    });
  }

  on(method, cb) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(cb);
  }

  /** Evaluate in the page, awaiting promises, and hand back a plain value. */
  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        "page threw: " +
          (res.exceptionDetails.exception && res.exceptionDetails.exception.description
            ? res.exceptionDetails.exception.description
            : res.exceptionDetails.text)
      );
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

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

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

async function waitForTarget(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const list = await getJson("http://127.0.0.1:" + port + "/json/list");
      const page = list.find(
        (t) => t.type === "page" && t.webSocketDebuggerUrl && /index\.html/.test(t.url)
      );
      if (page) return page;
    } catch (_) {
      /* devtools endpoint not up yet */
    }
    if (Date.now() > deadline) throw new Error("no debuggable page appeared on port " + port);
    await sleep(250);
  }
}

function electronBinary() {
  const candidates = [
    path.join(APP_DIR, "node_modules", "electron", "dist", "electron.exe"),
    path.join(APP_DIR, "node_modules", "electron", "dist", "electron"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error("electron binary not found -- run npm install in asset-viewer first");
}

// ---------------------------------------------------------------------------
// The shot list
//
// Deliberately spans viewpoint, zoom, shading mode, projection and tool state:
// a critic cannot judge a viewport from one hero angle, and most of the things
// that go wrong (grid density at distance, labels colliding, ortho framing)
// only show up at the extremes.
// ---------------------------------------------------------------------------

function shotPlan(args) {
  const A = JSON.stringify(args.asset);
  const AUDIO = JSON.stringify(args.audio);
  const TEX = JSON.stringify(args.texture);
  return [
    {
      name: "00-home",
      note: "What the app opens on: recent folders, Open Folder and Samples. Asserts nothing was scanned at launch.",
      script: "(async () => { const v = window.__assetViewer; const s = v.state();" +
        " if (!s.home) throw new Error('launch did not land on the home page');" +
        " if (s.root) throw new Error('launch scanned ' + s.root + ' before anything was chosen');" +
        " await v.home(); return v.homeRows().length + ' recent folder(s)'; })()",
    },
    {
      name: "00-empty-overview",
      note: "Folder open, nothing selected: per-kind summary and the keyboard map.",
      script: "(async () => { const v = window.__assetViewer;" +
        " await v.openSamples(); await v.settle(30000); v.normalize();" +
        " await v.deselect(); await v.settle();" +
        " return document.getElementById('emptystats').textContent; })()",
    },
    {
      name: "01-library-iso-shadedwire",
      note: "Default landing state: samples open, mesh selected, iso, shaded wireframe.",
      script: "(async () => { const v = window.__assetViewer;" +
        " await v.openSamples(); await v.settle(30000);" +
        " await v.select(" + A + "); await v.settle(20000);" +
        // Toggles persist between runs, so every pass starts from defaults.
        " v.normalize(); v.setView('iso', 1);" +
        " return v.settle(); })()",
    },
    {
      name: "02-iso-materials-bounds",
      note: "File materials plus the bounding box and its W/H/D dimension labels.",
      script: "(async () => { const v = window.__assetViewer;" +
        " v.setColor('material'); if (!v.state().bounds) v.click('t-bounds');" +
        " v.setView('iso2', 1); return v.settle(); })()",
    },
    {
      name: "03-front-ortho",
      note: "Orthographic front elevation -- the measurable view.",
      script: "(async () => { const v = window.__assetViewer;" +
        " if (v.state().projection !== 'ortho') v.click('t-ortho');" +
        " v.setView('front', 1); return v.settle(); })()",
    },
    {
      name: "04-top-wire-ortho",
      note: "Top-down wireframe in ortho: grid, axes and topology together.",
      script: "(async () => { const v = window.__assetViewer;" +
        " v.setMode('wireframe'); v.setView('top', 1); return v.settle(); })()",
    },
    {
      name: "05-zoom-detail",
      note: "Close zoom, perspective, shaded: does the grid stay readable up close.",
      script: "(async () => { const v = window.__assetViewer;" +
        " if (v.state().projection === 'ortho') v.click('t-ortho');" +
        " v.setMode('shaded'); v.setView('iso', 1); v.zoom(0.35); return v.settle(); })()",
    },
    {
      name: "06-zoom-wide",
      note: "Pulled well back: the grid must fade rather than end in a hard square.",
      script: "(async () => { const v = window.__assetViewer;" +
        " v.setMode('shadedWire'); v.setView('low', 1); v.zoom(3.2); return v.settle(); })()",
    },
    {
      name: "07-measure",
      note: "Measure tool with two spans, per-axis legs and the readout panel.",
      script: "(async () => { const v = window.__assetViewer;" +
        " if (v.state().bounds) v.click('t-bounds');" +
        " v.setMode('shadedWire'); v.setColor('single'); v.setView('iso', 1); await v.settle();" +
        " const a = v.measureScan('h', 0.5); const b = v.measureScan('v', 0.55);" +
        " await v.settle(); return 'spans ' + a + '/' + b; })()",
    },
    {
      name: "08-orientation-overlay",
      note: "Face orientation overlay: blue front, red back.",
      script: "(async () => { const v = window.__assetViewer;" +
        " if (v.state().bounds) v.click('t-bounds');" +
        " v.setColor('orientation'); v.setView('iso2', 1); return v.settle(); })()",
    },
    {
      name: "09-export-dialog",
      note: "Export dialog over the viewport: options, capture and report sections.",
      script: "(async () => { const v = window.__assetViewer;" +
        " v.setColor('single'); v.openExport(); return v.settle(); })()",
    },
    {
      name: "10-heavy-scene",
      note: "A big merged environment: grid scale, depth range and framing at level scale.",
      script: "(async () => { const v = window.__assetViewer;" +
        " v.closeExport(); const hit = await v.select('Merged');" +
        " if (!hit) return 'no heavy asset'; await v.settle(60000);" +
        " v.setMode('shadedWire'); v.setColor('material'); v.setView('iso', 1);" +
        " return v.settle(30000); })()",
    },
    {
      name: "11-audio-waveform",
      note: "Audio branch: waveform, transport and the import-advice warnings.",
      script: "(async () => { const v = window.__assetViewer;" +
        " const hit = await v.select(" + AUDIO + "); if (!hit) return 'no audio';" +
        " return v.settle(20000); })()",
    },
    {
      // The result string is an assertion, not a caption: it carries the WAV
      // header the crop button would have written, so a broken encoder fails
      // the review run instead of waiting to be noticed in an editor.
      name: "12-audio-selection",
      note: "Drag selection over the waveform: dimmed context, armed edges, crop controls live.",
      script: "(async () => { const v = window.__assetViewer;" +
        " const range = v.selectRange(0.32, 0.64); await v.settle();" +
        " const wav = await v.cropPreview();" +
        " return 'sel ' + range.map(n => n.toFixed(2)).join('-') + '  wav ' + JSON.stringify(wav); })()",
    },
    {
      name: "13-audio-isolation-play",
      note: "Isolation play, looping: the playhead is inside the selection and nothing outside it runs.",
      script: "(async () => { const v = window.__assetViewer;" +
        " v.setIsolate(true); if (!v.state().loop) v.click('a-loop');" +
        " v.play(); await new Promise(r => setTimeout(r, 900));" +
        " const s = v.state(); await v.settle();" +
        " return 'playing=' + s.playing + ' head=' + (s.playhead || 0).toFixed(2) +" +
        " ' region=' + JSON.stringify(s.playRegion); })()",
    },
    {
      // The one shot that WRITES something. The crop folder is aimed at
      // samples/crops (main only accepts a renderer-chosen folder inside the
      // open asset folder), the crop is written with no dialog, and main.js
      // reports back the path it created -- which the runner then checks on
      // disk. The bytes themselves were asserted by shot 12.
      name: "13b-audio-crop-to-folder",
      note: "Crop written straight into the standing folder: no dialog, real file on disk.",
      script: "(async () => { const v = window.__assetViewer;" +
        " v.stop(); const dir = await v.setCropDir(" + JSON.stringify(args.cropDir) + ");" +
        " if (!dir) return 'crop folder refused';" +
        " const first = await v.cropToFolder();" +
        // Twice, same range, on purpose: the second write must not overwrite
        // the first. Silently replacing an exported asset is the one failure
        // that costs work rather than time.
        " const second = await v.cropToFolder();" +
        " await v.settle();" +
        " return 'dir=' + dir + ' | 1st: ' + (first.status || '') + ' | 2nd: ' + (second.status || ''); })()",
    },
    {
      name: "14-texture-fit",
      note: "Texture pane: a cutout texture fitted, checkerboard behind the transparency.",
      script: "(async () => { const v = window.__assetViewer;" +
        " v.stop(); if (v.state().loop) v.click('a-loop');" +
        " const hit = await v.select(" + TEX + "); if (!hit) return 'no texture';" +
        " await v.settle(20000); v.textureFit();" +
        " await v.settle(); const s = v.state();" +
        " return 'texture ' + JSON.stringify(s.texture) + ' zoom ' + s.zoom; })()",
    },
    {
      name: "15-texture-alpha-channel",
      note: "Alpha channel isolated: white is opaque, black is cut away.",
      script: "(async () => { const v = window.__assetViewer;" +
        " v.textureChannel('a'); return v.settle(); })()",
    },
    {
      name: "16-texture-texel-zoom",
      note: "Zoomed past 8x: nearest-neighbour texels and the texel grid, on the pixel-art icon.",
      script: "(async () => { const v = window.__assetViewer;" +
        " v.textureChannel('rgb'); const hit = await v.select('Icon_Gear');" +
        " if (!hit) return 'no icon'; await v.settle(15000);" +
        " v.textureZoom(12); return v.settle(); })()",
    },
    {
      name: "17-obj-with-mtl",
      note: "Wavefront OBJ with its .mtl resolved: file materials, not clay.",
      script: "(async () => { const v = window.__assetViewer;" +
        " const hit = await v.select('Espresso_Foam.obj'); if (!hit) return 'no obj';" +
        " await v.settle(20000); v.setColor('material'); v.setView('iso', 1);" +
        " await v.settle(); const s = v.state();" +
        " return 'obj ' + JSON.stringify(s.meshFacts); })()",
    },
    {
      name: "18-fbx-binary-skinned",
      note: "Binary FBX: a skinned character in its bind pose, cm converted to metres.",
      script: "(async () => { const v = window.__assetViewer;" +
        " const hit = await v.select('Dancer_skinned.fbx'); if (!hit) return 'no fbx';" +
        " await v.settle(30000); v.setColor('material'); v.setView('front', 1);" +
        " await v.settle(); const s = v.state();" +
        " return 'fbx ' + JSON.stringify(s.meshFacts); })()",
    },
    {
      name: "19-fbx-ascii-bunny",
      note: "ASCII FBX, and an asset whose own node scale makes it 500 m: the units warning.",
      script: "(async () => { const v = window.__assetViewer;" +
        " const hit = await v.select('Bunny_ascii.fbx'); if (!hit) return 'no ascii fbx';" +
        " await v.settle(30000); v.setMode('shadedWire'); v.setView('iso', 1);" +
        " await v.settle(); const s = v.state();" +
        " return 'ascii ' + JSON.stringify(s.meshFacts); })()",
    },
    {
      // The pair that proves the handedness conversion: the same asset as .glb
      // and as .obj must face the same way, not mirror each other.
      name: "20-twin-glb",
      note: "Reference: the lever as glTF, iso, shaded wireframe.",
      script: "(async () => { const v = window.__assetViewer;" +
        " const hit = await v.select('.Elevation Lever Right.glb'); if (!hit) return 'no glb';" +
        " await v.settle(20000); v.setColor('single'); v.setMode('shadedWire');" +
        " v.setView('iso', 1); await v.settle(); return 'glb ' + JSON.stringify(v.state().meshFacts); })()",
    },
    {
      name: "21-twin-obj",
      note: "The SAME mesh exported to OBJ: must be the same picture, not its mirror.",
      script: "(async () => { const v = window.__assetViewer;" +
        " const hit = await v.select('Elevation_Lever.obj'); if (!hit) return 'no obj twin';" +
        " await v.settle(20000); v.setColor('single'); v.setMode('shadedWire');" +
        " v.setView('iso', 1); await v.settle(); return 'obj ' + JSON.stringify(v.state().meshFacts); })()",
    },
    {
      name: "22-library-list",
      note: "List layout: the diagnostics view of a library of four mesh formats plus audio and textures.",
      script: "(async () => { const v = window.__assetViewer;" +
        " v.click('btn-layout'); return v.settle(); })()",
    },
    // Fonts. samples/Fonts comes from tools/make-sample-fonts.js; each shot
    // asserts what the pane did, not only what it looks like.
    {
      name: "23-font-specimen-variable",
      note: "Variable TTF: specimen, waterfall and character sets, with the weight axis moved to 700.",
      script: "(async () => { const v = window.__assetViewer;" +
        " v.setLayout(false); const hit = await v.select('Bahnschrift'); if (!hit) return 'no variable font';" +
        " await v.settle(15000); v.fontView('spec');" +
        " const axis = v.fontAxis('wght', 700); await v.settle(); const f = v.state().font;" +
        " if (!f.loaded || f.error) throw new Error('font did not load: ' + f.error);" +
        " if (f.missMarks) throw new Error(f.missMarks + ' characters marked missing in a full Latin font');" +
        " if (!/wght.*700/.test(axis)) throw new Error('axis not applied: ' + axis);" +
        " return 'font ' + JSON.stringify(f) + ' axis ' + axis; })()",
    },
    {
      name: "24-font-missing-glyphs",
      note: "Symbol-cmap font: every Latin character in the specimen is boxed as missing.",
      script: "(async () => { const v = window.__assetViewer;" +
        " const hit = await v.select('Symbol_cmap'); if (!hit) return 'no symbol font';" +
        " await v.settle(15000); const f = v.state().font;" +
        " if (!f.loaded) throw new Error('font did not load: ' + f.error);" +
        " if (!f.missMarks) throw new Error('no missing-glyph marks on a symbol font');" +
        " return 'font ' + JSON.stringify(f); })()",
    },
    {
      name: "25-font-glyph-grid",
      note: "Glyph grid of a colour emoji font: every mapped code point, in colour.",
      script: "(async () => { const v = window.__assetViewer;" +
        " const hit = await v.select('SegoeEmoji'); if (!hit) return 'no emoji font';" +
        " await v.settle(20000); v.fontView('glyphs'); await v.settle(); const f = v.state().font;" +
        " if (!f.loaded) throw new Error('font did not load: ' + f.error);" +
        " if (!f.glyphCells) throw new Error('empty glyph grid');" +
        " return 'font ' + JSON.stringify(f); })()",
    },
    {
      // A native drag loop cannot be driven over CDP, so this asserts the half
      // that can go wrong in code: what main would drop for each kind.
      name: "26-drag-out-files",
      note: "Drag-out payloads: glTF -> OBJ + MTL, OBJ -> itself + its MTL, audio/texture/font -> themselves.",
      script: "(async () => { const v = window.__assetViewer;" +
        " await v.select('Generator Gear.glb'); await v.settle(15000);" +
        " const glb = await v.prepareDrag('.Generator Gear.glb');" +
        " if (!glb || !glb.converted || glb.files.length !== 2 || !/\\.obj$/.test(glb.files[0]) ||" +
        "   !/\\.mtl$/.test(glb.files[1]) || !(glb.sizes[0] > 1000))" +
        "   throw new Error('glTF drag payload wrong: ' + JSON.stringify(glb));" +
        " const obj = await v.prepareDrag('Espresso_Foam.obj');" +
        " if (!obj || obj.converted || obj.files.join() !== 'Espresso_Foam.obj,Espresso_Foam.mtl')" +
        "   throw new Error('OBJ drag payload wrong: ' + JSON.stringify(obj));" +
        " const same = [];" +
        " for (const n of ['air_hiss_tubes_looping.ogg', 'Crate_Albedo', 'Georgia-Bold.woff', 'Dancer_skinned.fbx']) {" +
        "   const r = await v.prepareDrag(n);" +
        "   if (!r || r.converted || r.files.length !== 1) throw new Error(n + ' drag payload wrong: ' + JSON.stringify(r));" +
        "   same.push(r.files[0]); }" +
        " return 'glb ' + JSON.stringify(glb) + ' | obj ' + JSON.stringify(obj) + ' | as-is ' + same.join(', '); })()",
    },
  ];
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = path.join(args.out, args.tag);
  await fsp.mkdir(outDir, { recursive: true });

  // The crop shot writes a real file. Start from an empty folder so "a WAV
  // appeared" is an assertion rather than a leftover from the last run.
  await fsp.mkdir(args.cropDir, { recursive: true });
  for (const stale of await fsp.readdir(args.cropDir)) {
    if (/\.wav$/i.test(stale)) await fsp.rm(path.join(args.cropDir, stale), { force: true });
  }

  // A review run drives the real app, which persists what it is told to do --
  // layout, toggles, the crop folder, the window rectangle. None of that is
  // the reviewer's intent, so settings.json is put back afterwards. (The shot
  // list still calls normalize(), which is about a known state WITHIN a run.)
  const settingsFile = path.join(APP_DIR, "settings.json");
  const savedSettings = await fsp.readFile(settingsFile, "utf8").catch(() => null);

  const userDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "assetviewer-shoot-"));
  const child = spawn(
    electronBinary(),
    [APP_DIR, "--remote-debugging-port=" + args.port, "--user-data-dir=" + userDataDir],
    { cwd: APP_DIR, stdio: ["ignore", "pipe", "pipe"] }
  );

  const procLog = [];
  child.stdout.on("data", (d) => procLog.push(String(d)));
  child.stderr.on("data", (d) => procLog.push(String(d)));

  const errors = [];
  const warnings = [];
  const shots = [];
  let cdp = null;

  try {
    const target = await waitForTarget(args.port, 30000);
    cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.connect();

    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Page.enable");

    const textOf = (args2) =>
      (args2 || [])
        .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type))
        .join(" ");

    cdp.on("Runtime.consoleAPICalled", (p) => {
      const line = { source: "console." + p.type, text: textOf(p.args) };
      if (p.type === "error") errors.push(line);
      else if (p.type === "warning") warnings.push(line);
    });
    cdp.on("Runtime.exceptionThrown", (p) => {
      const d = p.exceptionDetails || {};
      errors.push({
        source: "exception",
        text: (d.exception && d.exception.description) || d.text || "unknown exception",
      });
    });
    cdp.on("Log.entryAdded", (p) => {
      const e = p.entry || {};
      const line = { source: "log." + e.source, text: e.text, url: e.url };
      if (e.level === "error") errors.push(line);
      else if (e.level === "warning") warnings.push(line);
    });

    // Wait for the scripting hook rather than a fixed sleep.
    const deadline = Date.now() + 30000;
    for (;;) {
      const ready = await cdp.eval("!!(window.__assetViewer)");
      if (ready) break;
      if (Date.now() > deadline) throw new Error("window.__assetViewer never appeared");
      await sleep(250);
    }

    const metrics = await cdp.eval(
      "JSON.stringify({ w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio })"
    );

    for (const shot of shotPlan(args)) {
      const started = Date.now();
      let result = null;
      let failure = null;
      try {
        result = await cdp.eval(shot.script);
      } catch (err) {
        failure = err.message;
        errors.push({ source: "shot:" + shot.name, text: err.message });
      }
      // One more settled frame after the state change, then grab the window.
      await sleep(350);
      const cap = await cdp.send("Page.captureScreenshot", { format: "png" });
      const file = path.join(outDir, shot.name + ".png");
      await fsp.writeFile(file, Buffer.from(cap.data, "base64"));

      const state = JSON.parse(await cdp.eval("JSON.stringify(window.__assetViewer.state())"));
      shots.push({
        name: shot.name,
        note: shot.note,
        file,
        ms: Date.now() - started,
        result: typeof result === "string" ? result : undefined,
        failure,
        state,
      });
      process.stdout.write("shot " + shot.name + " -> " + file + "\n");
    }

    // Did the crop actually land? A WAV on disk with a plausible size is the
    // only proof that the whole path works: selection -> encoder -> IPC ->
    // main's writer -> a file someone can open.
    const crops = [];
    for (const name of await fsp.readdir(args.cropDir).catch(() => [])) {
      if (!/\.wav$/i.test(name)) continue;
      const full = path.join(args.cropDir, name);
      const stat = await fsp.stat(full);
      crops.push({ name, bytes: stat.size });
    }
    const wantedCrop = shots.some((s) => s.name.indexOf("crop-to-folder") !== -1);
    if (wantedCrop && !crops.length) {
      errors.push({
        source: "crop",
        text: "no .wav was written into " + args.cropDir,
      });
    }
    // The crop shot writes the same range twice; two files means the second
    // one did not overwrite the first.
    if (wantedCrop && crops.length < 2) {
      errors.push({
        source: "crop",
        text: "cropping the same range twice produced " + crops.length +
          " file(s) -- the second write overwrote the first",
      });
    }
    for (const c of crops) {
      // 44 bytes is a header with no audio behind it.
      if (c.bytes <= 44) {
        errors.push({ source: "crop", text: c.name + " is a header with no samples" });
      }
    }

    const report = {
      tag: args.tag,
      when: new Date().toISOString(),
      window: JSON.parse(metrics),
      asset: args.asset,
      cropDir: args.cropDir,
      crops,
      shots,
      errors,
      warnings,
      pass: errors.length === 0,
    };
    await fsp.writeFile(path.join(outDir, "report.json"), JSON.stringify(report, null, 2), "utf8");

    process.stdout.write(
      "\n" + shots.length + " shots in " + outDir +
      "\ncrops written: " + (crops.length
        ? crops.map((c) => c.name + " (" + c.bytes + " B)").join(", ")
        : "none") +
      "\nerrors: " + errors.length + "   warnings: " + warnings.length + "\n"
    );
    for (const e of errors) process.stdout.write("  ERROR " + e.source + ": " + e.text + "\n");
    for (const w of warnings.slice(0, 12)) {
      process.stdout.write("  warn  " + w.source + ": " + w.text + "\n");
    }
  } finally {
    if (cdp) cdp.close();
    if (!args.keepOpen) {
      child.kill();
      // Give Chromium a moment to let go of the temp profile before removing it.
      await sleep(600);
      await fsp.rm(userDataDir, { recursive: true, force: true }).catch(() => {});
      // After the app is gone, so nothing can write over the restore.
      if (savedSettings !== null) {
        await fsp.writeFile(settingsFile, savedSettings, "utf8").catch(() => {});
      }
    }
    if (procLog.length) {
      await fsp.writeFile(path.join(outDir, "process.log"), procLog.join(""), "utf8");
    }
  }
}

main().catch((err) => {
  process.stderr.write("shoot failed: " + err.message + "\n");
  process.exit(1);
});
