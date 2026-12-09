/**
 * tools/harness.js -- end-to-end check, run as an Electron MAIN script:
 *   electron tools/harness.js [outDir]
 *
 * 1. Serves a fake instagram.com on 127.0.0.1: a DM page whose history
 *    lazy-loads when scrolled to the top, and a direct_v2 thread endpoint
 *    that pages with cursors. The REAL lib/format.js + content.js are
 *    injected with a stub chrome.runtime, then driven through the same
 *    messages the popup sends. Downloads are captured, not written.
 * 2. Screenshots the popup in each state and the icons, for review.
 * Writes <outDir>/report.json; exit code 0 only when every check passes.
 */
const { app, BrowserWindow } = require("electron");
const http = require("http");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const OUT = path.resolve(process.argv[2] || path.join(ROOT, "shots"));
const THREAD = "340282366841710300949128";
const TOTAL = 150;
const checks = [];
const check = (name, ok, detail) => checks.push({ name, ok: !!ok, detail: detail === undefined ? "" : detail });

// -- fixture data -------------------------------------------------------
function msgText(i) {
  return i % 17 === 0 ? `Long one #${i}: ` + "lorem ipsum dolor sit amet ".repeat(4) : `message ${i}${i % 5 === 0 ? " \u{1F602}" : ""}`;
}
const FROM_ME = (i) => i % 3 === 0;

function apiItems() {
  const base = 1761700000000; // ms
  const items = [];
  for (let i = 1; i <= TOTAL; i++) {
    items.push({ item_id: `it${i}`, user_id: FROM_ME(i) ? 111 : 222, timestamp: String((base + i * 60000) * 1000), item_type: "text", text: msgText(i) });
  }
  return items.reverse(); // API returns newest first
}

const PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Maya Lindqvist \u2022 Direct</title>
<style>
body{margin:0;font:14px system-ui;display:flex;height:100vh;background:#000;color:#fff}
nav{width:300px;border-right:1px solid #333;overflow:auto}
section{flex:1;display:flex;flex-direction:column}
header{height:60px;display:flex;align-items:center;padding:0 16px;border-bottom:1px solid #333}
#scroll{flex:1;overflow-y:auto;padding:0 16px}
.r{display:flex;margin:4px 0}.r.me{justify-content:flex-end}.r.sep{justify-content:center;color:#888;font-size:12px;margin:14px 0}
.b{max-width:60%;background:#262626;border-radius:18px;padding:8px 12px}.me .b{background:#3797f0}
img.av{width:28px;height:28px;border-radius:50%;margin-right:8px}
</style></head><body>
<nav>${Array.from({ length: 12 }, (_, i) => `<div style="padding:12px"><span dir="auto">Inbox entry ${i}</span></div>`).join("")}</nav>
<section role="main"><header><h2>Maya Lindqvist</h2></header>
<div id="scroll"><div id="list"></div></div></section>
<script>
document.cookie = "ds_user_id=111; path=/";
const TOTAL = ${TOTAL};
const FROM_ME = ${FROM_ME.toString()};
const msgText = ${msgText.toString()};
let loaded = 0;
function row(i){
  const me = FROM_ME(i);
  const d = document.createElement("div");
  d.className = "r" + (me ? " me" : "");
  d.setAttribute("role","row");
  const av = me ? "" : '<img class="av" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="">';
  let inner = '<div class="b"><div dir="auto">' + msgText(i) + '</div></div>';
  if (i === 42) inner = '<div class="b"><img src="https://picsum.invalid/p.jpg" width="200" height="150" style="display:block"></div>';
  d.innerHTML = av + inner;
  const frag = document.createDocumentFragment();
  if (i % 25 === 1) {
    const s = document.createElement("div"); s.className = "r sep"; s.setAttribute("role","row");
    s.innerHTML = '<span dir="auto">Oct ' + (1 + Math.floor(i/25)) + ', 2026, 3:' + String(10 + (i%40)).padStart(2,"0") + ' PM</span>';
    frag.appendChild(s);
  }
  frag.appendChild(d);
  const seen = document.createElement("div"); // noise that must be ignored
  if (i === TOTAL) { seen.className = "r me"; seen.setAttribute("role","row"); seen.innerHTML = '<span dir="auto">Seen</span>'; frag.appendChild(seen); }
  return frag;
}
function loadOlder(n){
  const list = document.getElementById("list");
  const from = TOTAL - loaded;
  const to = Math.max(1, from - n + 1);
  const frag = document.createDocumentFragment();
  for (let i = to; i <= from; i++) frag.appendChild(row(i));
  const sc = document.getElementById("scroll");
  const before = sc.scrollHeight - sc.scrollTop;
  list.insertBefore(frag, list.firstChild);
  loaded += from - to + 1;
  sc.scrollTop = sc.scrollHeight - before;
}
loadOlder(30);
document.getElementById("scroll").scrollTop = 1e9;
let busy = false;
document.getElementById("scroll").addEventListener("scroll", (e) => {
  if (busy || loaded >= TOTAL || e.target.scrollTop > 50) return;
  busy = true;
  setTimeout(() => { loadOlder(30); busy = false; }, 250);
});
</script></body></html>`;

const PAGE_VIRTUAL_REVERSE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Maya Lindqvist \u2022 Direct</title>
<style>
body{margin:0;font:14px system-ui;display:flex;height:100vh;background:#000;color:#fff}
nav{width:320px;border-right:1px solid #333;overflow-y:auto}
main{flex:1;display:flex;flex-direction:column}
header{height:60px;display:flex;align-items:center;padding:0 16px;border-bottom:1px solid #333}
#scroll{flex:1;overflow-y:auto;display:flex;flex-direction:column-reverse;padding:0 16px}
#composer{height:54px;border-top:1px solid #333;display:flex;align-items:center;padding:0 16px}
.r{display:flex;flex-direction:column;min-height:80px;justify-content:center;margin:4px 0}
.r-line{display:flex;width:100%}.r-line.me{justify-content:flex-end}
.sep{text-align:center;color:#888;font-size:12px;margin:6px auto}
.b{max-width:60%;background:#262626;border-radius:18px;padding:8px 12px}.me .b{background:#3797f0}
</style></head><body>
<nav>${Array.from({ length: 25 }, (_, i) => `<div role="row" style="padding:14px"><span dir="auto">Left inbox thread ${i}</span><span dir="auto">preview ${i}</span></div>`).join("")}</nav>
<main role="main"><header><h2>Maya Lindqvist</h2></header>
<div id="scroll" aria-label="Messages in conversation with Maya Lindqvist"><div id="list"></div></div>
<div id="composer"><div role="textbox" contenteditable="true" style="width:100%">Message...</div></div>
</main>
<script>
document.cookie = "ds_user_id=111; path=/";
const TOTAL = 35;
const ROW_H = 88;
const WINDOW_ROWS = 7;
const FROM_ME = ${FROM_ME.toString()};
const msgText = ${msgText.toString()};
let minLoaded = TOTAL - 13; // initially only messages 22..35 are fetched
let loading = false;
const sc = document.getElementById("scroll");
const list = document.getElementById("list");

function renderVirtual() {
  const savedScroll = sc.scrollTop;
  const totalLoaded = TOTAL - minLoaded + 1;
  list.style.minHeight = (totalLoaded * ROW_H) + "px";
  // In column-reverse, scrollTop is 0 at bottom and negative going up.
  const maxUp = Math.max(1, totalLoaded * ROW_H - sc.clientHeight);
  const distFromBottom = Math.max(0, Math.min(maxUp, -savedScroll));
  const frac = maxUp > 0 ? distFromBottom / maxUp : 0;
  const maxTopOffset = Math.max(0, totalLoaded - WINDOW_ROWS);
  const topIdx = minLoaded + Math.round((1 - frac) * maxTopOffset);
  const bottomIdx = Math.min(TOTAL, topIdx + WINDOW_ROWS - 1);

  const topHidden = topIdx - minLoaded;
  const bottomHidden = TOTAL - bottomIdx;
  const frag = document.createDocumentFragment();

  if (loading) {
    const sp = document.createElement("div");
    sp.setAttribute("role", "progressbar");
    sp.style.height = "30px";
    frag.appendChild(sp);
  }
  if (minLoaded === 1 && topIdx === 1) {
    const intro = document.createElement("div");
    intro.setAttribute("role", "row");
    intro.innerHTML = '<div style="text-align:center"><span dir="auto">Maya Lindqvist</span><a href="https://www.instagram.com/maya.l/">View profile</a></div>';
    frag.appendChild(intro);
  }
  if (topHidden > 0) {
    const padTop = document.createElement("div");
    padTop.style.height = (topHidden * ROW_H) + "px";
    frag.appendChild(padTop);
  }
  for (let i = topIdx; i <= bottomIdx; i++) {
    const me = FROM_ME(i);
    const d = document.createElement("div");
    d.className = "r";
    d.setAttribute("role", "row");
    // Embed centred timestamp inside the same [role="row"] as the message!
    const sep = (i % 10 === 1) ? '<div class="sep"><span dir="auto">Oct ' + (1 + Math.floor(i/10)) + ', 2026, 4:15 PM</span></div>' : '';
    d.innerHTML = sep + '<div class="r-line' + (me ? ' me' : '') + '"><div class="b"><div dir="auto">' + msgText(i) + '</div></div></div>';
    frag.appendChild(d);
  }
  if (bottomHidden > 0) {
    const padBot = document.createElement("div");
    padBot.style.height = (bottomHidden * ROW_H) + "px";
    frag.appendChild(padBot);
  }
  list.replaceChildren(frag);
  sc.scrollTop = savedScroll;
}

renderVirtual();
sc.addEventListener("scroll", () => {
  renderVirtual();
  const maxUp = sc.scrollHeight - sc.clientHeight;
  if (!loading && minLoaded > 1 && -sc.scrollTop >= maxUp - 60) {
    loading = true;
    renderVirtual();
    setTimeout(() => {
      minLoaded = Math.max(1, minLoaded - 11);
      loading = false;
      renderVirtual();
    }, 350);
  }
});
</script></body></html>`;

function startServer() {
  const items = apiItems();
  let apiCalls = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    if (url.pathname.startsWith("/api/")) {
      apiCalls++;
      if (req.headers["x-ig-app-id"] !== "936619743392459") { res.writeHead(400); return res.end("{}"); }
      const m = /\/direct_v2\/threads\/([^/]+)\//.exec(url.pathname);
      if (!m || m[1] !== THREAD || server.apiDown) {
        res.writeHead(404, { "content-type": "application/json" });
        return res.end(JSON.stringify({ status: "fail", message: "not found" }));
      }
      const limit = Number(url.searchParams.get("limit")) || 20;
      const start = Number(url.searchParams.get("cursor") || 0);
      const page = items.slice(start, start + limit);
      const next = start + limit;
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ status: "ok", thread: {
        thread_id: THREAD, thread_title: "Maya Lindqvist", is_group: false,
        users: [{ pk: 222, username: "maya.l", full_name: "Maya Lindqvist" }],
        inviter: { pk: 111, username: "me.myself" },
        items: page, has_older: next < items.length, oldest_cursor: next < items.length ? String(next) : null,
      } }));
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(url.searchParams.get("mode") === "virtual-reverse" ? PAGE_VIRTUAL_REVERSE : PAGE);
  });
  server.apiDown = false;
  server.calls = () => apiCalls;
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));
}

const INJECT = `
window.chrome = { runtime: { onMessage: { addListener(fn){ window.__igcsListener = fn; } } } };
window.__downloads = [];
const _click = HTMLAnchorElement.prototype.click;
HTMLAnchorElement.prototype.click = function(){
  if (this.download && this.href.startsWith("blob:")) {
    const name = this.download;
    fetch(this.href).then(r => r.text()).then(t => window.__downloads.push({ name, text: t }));
    return;
  }
  return _click.call(this);
};
window.__send = (msg) => new Promise((res) => window.__igcsListener(msg, {}, res));
0;
`;

async function runExport(win, options, timeoutMs) {
  const wc = win.webContents;
  await wc.executeJavaScript(`window.__send({type:"igcs:start", options:${JSON.stringify(options)}})`);
  const t0 = Date.now();
  for (;;) {
    await new Promise((r) => setTimeout(r, 300));
    const st = await wc.executeJavaScript(`window.__send({type:"igcs:status"})`);
    if (st.job.state !== "running") return st.job;
    if (Date.now() - t0 > timeoutMs) return Object.assign(st.job, { state: "timeout" });
  }
}

async function fakeIgTests(server) {
  const port = server.address().port;
  const win = new BrowserWindow({ width: 1200, height: 800, show: false, webPreferences: { contextIsolation: false, backgroundThrottling: false } });
  const load = async () => {
    await win.loadURL(`http://127.0.0.1:${port}/direct/t/${THREAD}/`);
    await win.webContents.executeJavaScript(INJECT);
    for (const f of ["lib/format.js", "content.js"]) await win.webContents.executeJavaScript(fs.readFileSync(path.join(ROOT, f), "utf8") + "\n;0;");
  };

  // API mode.
  await load();
  let job = await runExport(win, { method: "api", format: "json", max: 0, includeMedia: true }, 60000);
  let dl = await win.webContents.executeJavaScript("window.__downloads");
  check("api: export finished", job.state === "done", `${job.state} ${job.error || ""}`);
  check("api: used api", job.method === "api", job.method);
  check("api: all messages", job.resultCount === TOTAL, job.resultCount);
  let doc = dl[0] ? JSON.parse(dl[0].text) : null;
  check("api: json downloaded", !!doc, dl.map((d) => d.name).join(","));
  if (doc) {
    check("api: chronological", doc.messages[0].text === msgText(1) && doc.messages[TOTAL - 1].text === msgText(TOTAL));
    check("api: me flag", doc.messages.filter((m) => m.is_me).length === Math.floor(TOTAL / 3));
    check("api: viewer username", doc.messages.find((m) => m.is_me).sender === "me.myself");
    check("api: filename", /^instagram_Maya_Lindqvist_\d{8}-\d{4}\.json$/.test(dl[0].name), dl[0].name);
  }
  for (const fmt of ["csv", "txt", "html"]) {
    const r = await win.webContents.executeJavaScript(`window.__send({type:"igcs:save", format:"${fmt}"})`);
    check(`api: save-again ${fmt}`, r.ok && r.file.endsWith(`.${fmt}`), r.file || r.error);
  }
  await new Promise((r) => setTimeout(r, 300));
  dl = await win.webContents.executeJavaScript("window.__downloads");
  const csv = dl.find((d) => d.name.endsWith(".csv"));
  check("api: csv rows", csv && csv.text.trim().split("\r\n").length === TOTAL + 1);
  const html = dl.find((d) => d.name.endsWith(".html"));
  if (html) fs.writeFileSync(path.join(OUT, "export-sample.html"), html.text);

  // Max limit.
  await load();
  job = await runExport(win, { method: "api", format: "txt", max: 45 }, 60000);
  check("api: max=45 keeps newest 45", job.state === "done" && job.resultCount === 45, job.resultCount);

  // Days cutoff in API mode: items span base + 1..150 min; setting now =
  // lastItemTs and days = 1/48 (30 min = 30 messages + 1 boundary = 31) stops
  // after 2 pages and filters older messages.
  await load();
  const apiEndMs = (1761700000000 + TOTAL * 60000);
  job = await runExport(win, { method: "api", format: "json", days: 30 / 1440, now: apiEndMs }, 60000);
  check("api: days cutoff filters to window", job.state === "done" && job.resultCount === 31, `${job.resultCount} msgs, ${job.pages} pages`);
  check("api: days cutoff stops pagination early", job.pages <= 2, job.pages);

  // Auto falls back to DOM when the API refuses.
  server.apiDown = true;
  await load();
  job = await runExport(win, { method: "auto", format: "json", max: 0 }, 120000);
  dl = await win.webContents.executeJavaScript("window.__downloads");
  server.apiDown = false;
  check("auto: fell back to dom", job.method === "dom", job.method);
  check("dom: export finished", job.state === "done", `${job.state} ${job.error || ""}`);
  doc = dl[0] ? JSON.parse(dl[0].text) : null;
  if (doc) {
    const texts = doc.messages.map((m) => m.text);
    check("dom: all messages", doc.messages.length === TOTAL, doc.messages.length);
    check("dom: order", texts[0] === msgText(1) && texts[TOTAL - 1] === msgText(TOTAL), `${texts[0]} .. ${texts[texts.length - 1]}`);
    const wrongSide = doc.messages.filter((m, i) => m.is_me !== FROM_ME(i + 1));
    check("dom: sides", wrongSide.length === 0, wrongSide.slice(0, 3).map((m) => m.text).join(" | "));
    check("dom: time labels", doc.messages[0].time_label && doc.messages[TOTAL - 1].time_label.startsWith("Oct 6"), `${doc.messages[0].time_label} / ${doc.messages[TOTAL - 1].time_label}`);
    check("dom: image captured", doc.messages[41].media.length === 1 && doc.messages[41].media[0].url.startsWith("https://"), JSON.stringify(doc.messages[41]).slice(0, 160));
    check("dom: Seen ignored", !texts.includes("Seen"));
    check("dom: title", doc.meta.title === "Maya Lindqvist", doc.meta.title);
  }

  // Virtualised + column-reverse DOM (only 7 rows mounted at any scroll
  // position, negative scrollTop, embedded row timestamps, View profile card).
  server.apiDown = true;
  await win.loadURL(`http://127.0.0.1:${port}/direct/t/${THREAD}/?mode=virtual-reverse`);
  await win.webContents.executeJavaScript(INJECT);
  for (const f of ["lib/format.js", "content.js"]) await win.webContents.executeJavaScript(fs.readFileSync(path.join(ROOT, f), "utf8") + "\n;0;");
  job = await runExport(win, { method: "auto", format: "json", max: 0 }, 120000);
  dl = await win.webContents.executeJavaScript("window.__downloads");
  server.apiDown = false;
  doc = dl[0] ? JSON.parse(dl[0].text) : null;
  check("vdom: export finished", job.state === "done", `${job.state} ${job.error || ""}`);
  if (doc) {
    const texts = doc.messages.map((m) => m.text);
    check("vdom: all 35 messages despite 7-row window", doc.messages.length === 35, `got ${doc.messages.length}: ${texts[0]} .. ${texts[texts.length - 1]}`);
    const badOrder = doc.messages.map((m, i) => m.text === msgText(i + 1).trim() ? null : `@${i + 1}: got "${m.text}"`).filter(Boolean);
    check("vdom: exact order", badOrder.length === 0, badOrder.slice(0, 5).join(" | "));
    check("vdom: sides not broken by embedded timestamp", doc.messages.every((m, i) => m.is_me === FROM_ME(i + 1)));
    check("vdom: embedded timestamp extracted", doc.messages[0].time_label === "Oct 1, 2026, 4:15 PM", doc.messages[0].time_label);
    check("vdom: View profile intro ignored", !texts.some((t) => /view profile/i.test(t)));
  }

  // Virtualised DOM with `days` cutoff: Oct 4 18:00 minus 2 days = Oct 2 18:00,
  // so only Oct 3 (i=21..30) and Oct 4 (i=31..35) = 15 messages are kept.
  server.apiDown = true;
  await win.loadURL(`http://127.0.0.1:${port}/direct/t/${THREAD}/?mode=virtual-reverse`);
  await win.webContents.executeJavaScript(INJECT);
  for (const f of ["lib/format.js", "content.js"]) await win.webContents.executeJavaScript(fs.readFileSync(path.join(ROOT, f), "utf8") + "\n;0;");
  const domNowMs = new Date(2026, 9, 4, 18, 0, 0).getTime();
  job = await runExport(win, { method: "dom", format: "json", days: 2, now: domNowMs }, 120000);
  dl = await win.webContents.executeJavaScript("window.__downloads");
  server.apiDown = false;
  doc = dl[0] ? JSON.parse(dl[0].text) : null;
  check("vdom: days=2 keeps 15 messages from last 2 days", job.state === "done" && doc && doc.messages.length === 15 && doc.messages[0].text === msgText(21).trim(), doc ? `${doc.messages.length} (${doc.messages[0] && doc.messages[0].text})` : job.error);

  // Cancel works.
  server.apiDown = true;
  await load();
  await win.webContents.executeJavaScript(`window.__send({type:"igcs:start", options:{method:"dom"}})`);
  await new Promise((r) => setTimeout(r, 1500));
  await win.webContents.executeJavaScript(`window.__send({type:"igcs:cancel"})`);
  await new Promise((r) => setTimeout(r, 1500));
  const st = await win.webContents.executeJavaScript(`window.__send({type:"igcs:status"})`);
  check("cancel", st.job.state === "cancelled", st.job.state);
  server.apiDown = false;

  // Not on a thread.
  await win.loadURL(`http://127.0.0.1:${port}/direct/inbox/`);
  await win.webContents.executeJavaScript(INJECT);
  for (const f of ["lib/format.js", "content.js"]) await win.webContents.executeJavaScript(fs.readFileSync(path.join(ROOT, f), "utf8") + "\n;0;");
  job = await runExport(win, { method: "auto" }, 10000);
  check("inbox page: refuses with message", job.state === "error" && /Open a conversation/.test(job.error), job.error);
  win.destroy();
}

async function shootPopup() {
  const errors = [];
  for (const state of ["ready", "running", "done", "error", "wrong"]) {
    const win = new BrowserWindow({ width: 360, height: 600, useContentSize: true, show: false, webPreferences: { zoomFactor: 1 } });
    win.webContents.on("console-message", (e) => { if (e.level === "error") errors.push(`${state}: ${e.message}`); });
    await win.loadFile(path.join(ROOT, "popup.html"), { hash: state });
    await new Promise((r) => setTimeout(r, 400));
    const metrics = await win.webContents.executeJavaScript(`({
      scrollH: document.documentElement.scrollHeight,
      scrollW: document.documentElement.scrollWidth,
      headerTop: Math.round(document.querySelector("header.top").getBoundingClientRect().top),
      daysRect: document.getElementById("days").getBoundingClientRect().toJSON()
    })`);
    check(`popup ${state}: fits 360x600 without scrollbars`, metrics.scrollW <= 360 && metrics.scrollH <= 600 && metrics.headerTop === 14, JSON.stringify(metrics));
    win.setContentSize(360, metrics.scrollH);
    await new Promise((r) => setTimeout(r, 300));
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(OUT, `popup-${state}.png`), img.toPNG());
    win.destroy();
  }
  check("popup: no console errors", errors.length === 0, errors.join(" | "));

  const sample = path.join(OUT, "export-sample.html");
  if (fs.existsSync(sample)) {
    const w = new BrowserWindow({ width: 900, height: 900, useContentSize: true, show: false });
    await w.loadFile(sample);
    await w.webContents.executeJavaScript("window.scrollTo(0, 2600); 0");
    await new Promise((r) => setTimeout(r, 400));
    fs.writeFileSync(path.join(OUT, "export-html.png"), (await w.webContents.capturePage()).toPNG());
    w.destroy();
  }

  const win = new BrowserWindow({ width: 420, height: 180, show: false });
  const tiles = [16, 32, 48, 128].map((s) => `<div><img src="../assets/icon${s}.png" width="${s}"><img src="../assets/icon${s}.png" width="128" style="image-rendering:pixelated"><p>${s}px</p></div>`).join("");
  const page = path.join(OUT, "icons.html");
  fs.writeFileSync(page, `<body style="margin:0;background:#2a2a2a;color:#ccc;font:12px sans-serif;display:flex;gap:8px;padding:8px">${tiles.replace(/\.\.\/assets/g, "file:///" + path.join(ROOT, "assets").replace(/\\/g, "/"))}</body>`);
  await win.loadFile(page);
  win.setContentSize(4 * 150, 200);
  await new Promise((r) => setTimeout(r, 300));
  fs.writeFileSync(path.join(OUT, "icons.png"), (await win.webContents.capturePage()).toPNG());
  fs.rmSync(page);
  win.destroy();
}

app.whenReady().then(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const server = await startServer();
  try {
    await fakeIgTests(server);
    await shootPopup();
  } catch (err) {
    check("harness crashed", false, err.stack);
  }
  server.close();
  const pass = checks.every((c) => c.ok);
  fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify({ pass, checks }, null, 2));
  for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}${c.detail !== "" ? `  -- ${String(c.detail).slice(0, 200)}` : ""}`);
  console.log(pass ? "ALL PASS" : "FAILURES");
  app.exit(pass ? 0 : 1);
});
app.on("window-all-closed", () => {});
