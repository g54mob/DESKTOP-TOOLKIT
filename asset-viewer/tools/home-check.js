/**
 * tools/home-check.js -- the home page, driven with REAL input and asserted.
 *
 *   node tools/home-check.js [tag] [port]      (Windows node, like shoot.js)
 *
 * Launches the app on a temp profile with a seeded history (folders of this
 * repo plus one that cannot exist), then clicks, types, drags a folder in
 * through CDP's own drag events, resizes, and checks what the page and
 * settings.json say after each step. Writes shots/<tag>/*.png and prints
 * PASS/FAIL per check. settings.json is saved first and put back after, so
 * a run never changes the user's history or window. Every click is
 * hit-tested first: a click that would land on another element is a failure,
 * not a silent wrong action.
 */
const fsp = require("fs/promises");
const os = require("os");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");
const { walk, inspectAll } = require("../inspect.js");

const APP_DIR = path.resolve(__dirname, "..");
const TAG = process.argv[2] || "home";
const PORT = parseInt(process.argv[3] || "9351", 10);
const OUT = path.join(APP_DIR, "shots", TAG);
const SETTINGS = path.join(APP_DIR, "settings.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const getJson = (url) => new Promise((resolve, reject) => {
  const req = http.get(url, (res) => {
    let b = "";
    res.on("data", (c) => (b += c));
    res.on("end", () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
  });
  req.on("error", reject);
  req.setTimeout(2000, () => req.destroy(new Error("timeout")));
});

async function countsOf(dir) {
  const files = [];
  await walk(dir, 0, files);
  const assets = await inspectAll(files);
  const counts = { mesh: 0, image: 0, audio: 0, font: 0 };
  for (const a of assets) if (counts[a.kind] !== undefined) counts[a.kind]++;
  return { counts, total: assets.length };
}

const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok: !!ok, detail });
  console.log((ok ? "PASS " : "FAIL ") + name + (detail !== undefined ? "  " + JSON.stringify(detail) : ""));
};

(async () => {
  await fsp.mkdir(OUT, { recursive: true });
  const saved = await fsp.readFile(SETTINGS, "utf8").catch(() => null);
  const base = saved ? JSON.parse(saved) : {};
  const now = Date.now();
  // Seeds are folders of this repo, so the run is the same on any machine the
  // bundle is unpacked on, plus one path that cannot exist (the NOT FOUND row).
  const big = APP_DIR;
  const gone = path.join(os.tmpdir(), "assetviewer-home-check-missing-" + now);
  const other = path.resolve(APP_DIR, "..", "screen-dimmer");
  // The library actually OPENED in the run lives outside asset-viewer, so the
  // PNGs this harness writes into shots/ do not change its counts mid-run.
  const toolkit = path.resolve(APP_DIR, "..", "markdown-viewer");
  const seed = [
    Object.assign({ path: big, name: path.basename(big), ts: now - 5 * 60e3 }, await countsOf(big)),
    { path: gone, name: path.basename(gone), ts: now - 3 * 3600e3,
      counts: { mesh: 12, image: 1198, audio: 30, font: 9 }, total: 1249 },
    Object.assign({ path: other, name: path.basename(other), ts: now - 2 * 86400e3 }, await countsOf(other)),
    Object.assign({ path: toolkit, name: path.basename(toolkit), ts: now - 20 * 86400e3 }, await countsOf(toolkit)),
  ];
  const test = Object.assign({}, base, { recentFolders: seed, lastFolder: big });
  await fsp.writeFile(SETTINGS, JSON.stringify(test, null, 2), "utf8");

  const udd = await fsp.mkdtemp(path.join(os.tmpdir(), "av-home-"));
  const env = Object.assign({}, process.env);
  delete env.ELECTRON_RUN_AS_NODE;
  const exe = path.join(APP_DIR, "node_modules", "electron", "dist", "electron.exe");
  const child = spawn(exe, [APP_DIR, "--remote-debugging-port=" + PORT, "--user-data-dir=" + udd], { cwd: APP_DIR, env, stdio: "ignore" });
  const errors = [];
  let ws = null;
  try {
    let target;
    for (let i = 0; i < 160 && !target; i++) {
      try { target = (await getJson("http://127.0.0.1:" + PORT + "/json/list")).find((t) => t.type === "page" && /index\.html/.test(t.url)); } catch (_) {}
      if (!target) await sleep(250);
    }
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((r) => (ws.onopen = r));
    let id = 0;
    const pend = new Map();
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data);
      if (d.id && pend.has(d.id)) { pend.get(d.id)(d); pend.delete(d.id); return; }
      if (d.method === "Runtime.exceptionThrown") errors.push("exception: " + JSON.stringify(d.params.exceptionDetails).slice(0, 300));
      if (d.method === "Runtime.consoleAPICalled" && d.params.type === "error") errors.push("console.error: " + d.params.args.map((a) => a.value || a.description).join(" "));
      if (d.method === "Log.entryAdded" && d.params.entry.level === "error") errors.push("log: " + d.params.entry.text);
    };
    const send = (method, params) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params: params || {} })); })
      .then((d) => { if (d.error) throw new Error(method + ": " + d.error.message); return d.result; });
    const ev = async (expression) => {
      const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails).slice(0, 400));
      return r.result.value;
    };
    await send("Runtime.enable");
    await send("Log.enable");
    for (let i = 0; i < 120; i++) { if (await ev("!!window.__assetViewer")) break; await sleep(250); }
    await sleep(1200);

    const shot = async (name) => {
      await sleep(300);
      const cap = await send("Page.captureScreenshot", { format: "png" });
      await fsp.writeFile(path.join(OUT, name + ".png"), Buffer.from(cap.data, "base64"));
      console.log("shot " + name);
    };
    const rect = (sel) => ev("(() => { const e = document.querySelector(" + JSON.stringify(sel) + "); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height }; })()");
    const move = async (sel) => { const r = await rect(sel); await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: r.x, y: r.y }); return r; };
    const click = async (sel) => {
      const r = await move(sel);
      const hit = await ev("(() => { const e = document.elementFromPoint(" + r.x + "," + r.y + "); const t = document.querySelector(" + JSON.stringify(sel) + "); return !!e && !!t && (t === e || t.contains(e)); })()");
      if (!hit) throw new Error("click on " + sel + " would land elsewhere");
      console.log("click " + sel);
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x: r.x, y: r.y, button: "left", clickCount: 1 });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: r.x, y: r.y, button: "left", clickCount: 1 });
    };
    const key = async (k, code, vk) => {
      await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: k, code, windowsVirtualKeyCode: vk });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk });
    };
    const state = async () => JSON.parse(await ev("JSON.stringify(window.__assetViewer.state())"));
    const rows = async () => ev("window.__assetViewer.homeRows()");
    const status = () => ev("document.getElementById('st-left').textContent");
    const visible = (sel) => ev("(() => { const e = document.querySelector(" + JSON.stringify(sel) + "); return !!e && e.getClientRects().length > 0; })()");

    // -- Launch lands on home, nothing scanned
    let s = await state();
    check("launch shows home", s.home === true);
    check("launch scanned nothing", s.root === null && s.assets === 0, { root: s.root, assets: s.assets });
    check("toolbars hidden on home", !(await visible("#toolbar")) && !(await visible("#toolbar2")));
    let r = await rows();
    check("4 recent rows", r.length === 4, r.map((x) => x.name));
    check("unreachable folder flagged NOT FOUND", r[1] && r[1].missing === true && !r[0].missing);
    check("window size", true, await ev("[innerWidth, innerHeight]"));
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 300 });
    await shot("01-home");

    await move(".rf:nth-child(1)");
    await shot("02-home-hover");
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 300 });

    await key("ArrowDown", "ArrowDown", 40);
    await key("ArrowDown", "ArrowDown", 40);
    await key("ArrowDown", "ArrowDown", 40);
    check("arrow keys move focus over rows", await ev("document.activeElement && document.activeElement.dataset.path"), null);
    await shot("03-home-keyboard");

    // -- Samples tile: this tree's samples/ holds no assets, so it must not
    //    offer an empty library.
    const samplesFiles = [];
    await walk(path.join(APP_DIR, "samples"), 0, samplesFiles);
    const samplesDisabled = await ev("document.getElementById('home-samples').disabled");
    check("samples tile disabled exactly when samples/ is empty", samplesDisabled === (samplesFiles.length === 0),
      { files: samplesFiles.length, hint: await ev("document.getElementById('home-samples-hint').textContent") });

    // -- A folder dropped from Explorer (real CDP drag with a file path) opens;
    //    a folder with no assets is not added to the history.
    const dropDir = path.join(APP_DIR, "tools");
    const tile = await rect("#home-open");
    const dragData = { items: [], files: [dropDir], dragOperationsMask: 1 };
    await send("Input.dispatchDragEvent", { type: "dragEnter", x: tile.x, y: tile.y, data: dragData });
    await send("Input.dispatchDragEvent", { type: "dragOver", x: tile.x, y: tile.y, data: dragData });
    check("drag over lights the drop tile", await ev("document.body.classList.contains('home-drag')"));
    await shot("03b-home-dragover");
    await send("Input.dispatchDragEvent", { type: "drop", x: tile.x, y: tile.y, data: dragData });
    for (let i = 0; i < 120 && (await state()).root !== dropDir; i++) await sleep(250);
    s = await state();
    check("dropped folder opens", s.home === false && s.root === dropDir, { root: s.root, assets: s.assets, status: await status() });
    check("toolbars back in library", (await visible("#toolbar")) && (await visible("#toolbar2")));
    check("canvas sized", true, await ev("[document.getElementById('canvas3d').clientWidth, document.getElementById('canvas3d').clientHeight]"));
    await sleep(600);
    const after = JSON.parse(await fsp.readFile(SETTINGS, "utf8"));
    check("0-asset folder not recorded in recents", after.recentFolders.length === 4 && !after.recentFolders.some((x) => x.path === dropDir));
    await shot("04-library-dropped");

    // -- A recent row opens a real library and moves to the top of the list
    await click("#btn-home");
    await sleep(300);
    await click('.rf[data-path="' + toolkit.replace(/\\/g, "\\\\") + '"]');
    for (let i = 0; i < 160 && !((await state()).assets > 0 && (await state()).root === toolkit); i++) await sleep(250);
    s = await state();
    check("recent row opens its folder", s.home === false && s.root === toolkit && s.assets > 0, { root: s.root, assets: s.assets });
    const first = await ev("window.__assetViewer.list()[0]");
    await ev("window.__assetViewer.select(" + JSON.stringify(first) + ").then(() => window.__assetViewer.settle(20000))");
    await sleep(800);
    const reordered = JSON.parse(await fsp.readFile(SETTINGS, "utf8")).recentFolders;
    check("opened row moved to the top with fresh counts", reordered[0].path === toolkit && reordered[0].ts > now && reordered[0].total === s.assets,
      { top: reordered[0].name, total: reordered[0].total });
    await shot("04-library");

    // -- Logo returns home; Esc goes back without losing the selection
    await click("#btn-logo");
    await sleep(300);
    s = await state();
    check("logo returns home", s.home === true);
    check("foot offers Esc back", /Esc/.test(await ev("document.getElementById('home-foot').textContent")));
    check("open folder tagged OPEN", (await rows()).some((x) => x.open && x.path === toolkit));
    await shot("05-home-return");
    await key("Escape", "Escape", 27);
    await sleep(300);
    s = await state();
    check("Esc back to library, selection kept", s.home === false && s.root === toolkit && s.selected === first, { selected: s.selected });
    const st = await status();
    check("status restored after Esc", !/^Home/.test(st), st);

    const MISSING = ".rf.missing";
    // -- Toolbar Home button; missing row refuses with a message
    await click("#btn-home");
    await sleep(300);
    check("toolbar Home button", (await state()).home === true);
    await click(MISSING);
    await sleep(500);
    s = await state();
    check("missing row keeps home and says why", s.home === true && /not found/i.test(await status()), await status());
    check("missing row flashes its tag", await ev("!!document.querySelector('.rf.missing .rf-tag.flash')"));
    await shot("06-missing-click");

    // -- Narrow window
    await send("Emulation.setDeviceMetricsOverride", { width: 760, height: 520, deviceScaleFactor: 1, mobile: false });
    await sleep(400);
    await shot("07-narrow");
    check("no horizontal overflow when narrow", await ev("document.getElementById('home').scrollWidth <= document.getElementById('home').clientWidth"));
    await send("Emulation.clearDeviceMetricsOverride");
    await sleep(300);

    // -- Forget one row (its X button), then Clear (two clicks)
    await move(MISSING);
    await click(MISSING + " .rf-del");
    await sleep(400);
    r = await rows();
    check("forget removes one row", r.length === 3 && !r.some((x) => x.path === gone), r.map((x) => x.name));
    check("forget clears the stale Not found status", !/not found/i.test(await status()), await status());
    const clearW0 = (await rect("#home-clear")).w;
    await click("#home-clear");
    check("first Clear click only arms", (await rows()).length === 3 && await ev("document.getElementById('home-clear').classList.contains('armed')"));
    check("arming does not resize Clear", (await rect("#home-clear")).w === clearW0, { before: clearW0, after: (await rect("#home-clear")).w });
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 300 });
    await shot("08-clear-armed");
    const t0 = Date.now();
    await click("#home-clear");
    for (let i = 0; i < 240 && (await rows()).length; i++) await sleep(250);
    check("second Clear click empties", (await rows()).length === 0, { ms: Date.now() - t0 });
    const cleared = JSON.parse(await fsp.readFile(SETTINGS, "utf8"));
    check("settings history emptied", Array.isArray(cleared.recentFolders) && cleared.recentFolders.length === 0 && !cleared.lastFolder);
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 300 });
    await shot("09-empty");

    // -- Renderer cannot write the history through set-settings
    await ev("window.assetHost.setSettings({ recentFolders: [{ path: 'C:\\\\Windows', name: 'x' }] })");
    await sleep(300);
    check("set-settings cannot write recentFolders", (await ev("window.assetHost.recentFolders()")).length === 0);

    check("no console errors", errors.length === 0, errors.slice(0, 5));
  } catch (err) {
    console.error("harness failed:", err.message);
    checks.push({ name: "harness", ok: false, detail: err.message });
  } finally {
    if (ws) ws.close();
    spawn("taskkill", ["/F", "/T", "/PID", String(child.pid)], { stdio: "ignore" });
    await sleep(1500);
    if (saved !== null) await fsp.writeFile(SETTINGS, saved, "utf8");
    await fsp.rm(udd, { recursive: true, force: true }).catch(() => {});
    const failed = checks.filter((c) => !c.ok);
    console.log("\n" + (checks.length - failed.length) + "/" + checks.length + " checks passed");
  }
})();
