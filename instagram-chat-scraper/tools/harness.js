// tools/harness.js -- end-to-end check of the REAL app against a fake
// Instagram, plus the review screenshots. Hermetic: own temp profile and data
// dir, a dead proxy (nothing reaches the network), and every
// https://www.instagram.com request answered through DevTools Fetch
// interception on the <webview> by tools/fake-ig.js (GraphQL) and
// tools/fake-pages.js (pages). The app's code runs unchanged.
//
//   ELECTRON_RUN_AS_NODE=1 WSLENV=ELECTRON_RUN_AS_NODE \
//     node_modules/electron/dist/electron.exe tools/harness.js [--tag name] [--port 9601]
//
// Writes shots/<tag>/*.png and shots/<tag>/report.json; prints PASS/FAIL per
// check and ALL PASS / FAILURES. pass = every check true AND zero console
// errors in the app window.

"use strict";

const fs = require("fs");
const path = require("path");
const { APP_DIR, launchApp, Cdp, sleep, tempDir, kill, setScale } = require("./cdp.js");
const F = require("./fake-ig.js");
const P = require("./fake-pages.js");
const R = require("../lib/records.js");

const argv = process.argv.slice(2);
const opt = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : def;
};
const TAG = opt("--tag", "harness");
const PORT = Number(opt("--port", "9601"));
const OUT = path.join(APP_DIR, "shots", TAG);
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok: !!ok, detail: detail === undefined ? "" : String(detail).slice(0, 300) });
  console.log((ok ? "PASS  " : "FAIL  ") + name + (ok || detail === undefined ? "" : "  -- " + String(detail).slice(0, 300)));
};

const world = F.makeWorld(Date.now());
const state = { world, signedIn: false, delayMs: 0, unreachable: [] };
const maya = world.threads.find((t) => t.members[0].username === "maya.l");
const crew = world.threads.find((t) => t.title === "Weekend crew");
const noor = world.threads.find((t) => t.members.length === 1 && t.members[0].username === "noor.h");

async function main() {
  const dataDir = tempDir("data");
  const outDir = path.join(dataDir, "exports");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({ outDir, preset: "30", method: "auto" }));
  const app = await launchApp({ cdpPort: PORT, dataDir, width: 1360, height: 860, extraArgs: ["--proxy-server=127.0.0.1:9", "--proxy-bypass-list=<-loopback>"] });
  const { cdp, errors, proc } = app;
  const snap = () => cdp.eval("window.__igcs.snapshot()");
  const shot = async (name) => {
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(OUT, name + ".png"), Buffer.from(data, "base64"));
  };
  const until = async (label, fn, ms) => {
    const t0 = Date.now();
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() - t0 > (ms || 20000)) {
        check("waited for " + label, false, "timed out");
        return null;
      }
      await sleep(250);
    }
  };
  const jobDone = (ms) => until("job to finish", async () => {
    const s = await snap();
    return s.job && s.job.state !== "running" ? s : null;
  }, ms || 90000);

  try {
    // -- the fake Instagram behind the webview
    const wvT = await until("webview target", async () => (await (await fetch("http://127.0.0.1:" + PORT + "/json/list")).json()).find((t) => t.type === "webview"));
    const wv = await new Cdp(wvT.webSocketDebuggerUrl).open();
    wv.on(async (method, p) => {
      if (method !== "Fetch.requestPaused") return;
      const url = p.request.url;
      let resp;
      if (/^https:\/\/www\.instagram\.com\/api\/graphql/.test(url) && p.request.method === "POST") {
        const r = state.signedIn ? F.respondGql(state, p.request.postData || "") : { status: 200, type: "text/html", body: P.loginPage() };
        if (state.delayMs) await sleep(state.delayMs);
        resp = r;
      } else if (/^https:\/\/www\.instagram\.com\//.test(url) && p.resourceType === "Document") {
        resp = { status: 200, type: "text/html; charset=utf-8", body: P.pageFor(url, state.signedIn) };
      } else resp = { status: 404, type: "text/plain", body: "" };
      wv.send("Fetch.fulfillRequest", {
        requestId: p.requestId, responseCode: resp.status,
        responseHeaders: [{ name: "content-type", value: resp.type }],
        body: Buffer.from(resp.body, "utf8").toString("base64"),
      }).catch(() => {});
    });
    await wv.send("Fetch.enable", { patterns: [{ urlPattern: "https://www.instagram.com/*" }] });
    await wv.send("Network.enable");
    await wv.send("Page.enable");
    await wv.send("Page.navigate", { url: "https://www.instagram.com/" });

    // 1. signed out
    await until("signed-out page", async () => (await cdp.eval("document.getElementById('ig-chip').textContent")) === "Sign in below");
    let s = await snap();
    check("signed out: Start disabled with a reason", s.startDisabled && /Sign in/.test(s.why), s.why);
    check("signed out: inbox explains how to sign in", /Sign in to Instagram/.test(await cdp.eval("document.getElementById('inbox').textContent")));
    check("signed out: chat-list toggle disabled (no chat open)", await cdp.eval("document.getElementById('ig-side').disabled"));
    await sleep(300);
    await shot("01-signed-out");
    // the empty Transcript pane must never cover the status bar
    await cdp.eval("document.getElementById('tab-transcript').click()");
    await sleep(200);
    await cdp.eval("document.getElementById('tab-ig').click()");
    const statusFree = await cdp.eval("(() => { const e = document.elementFromPoint(800, window.innerHeight - 10); return !!(e && e.closest('#status')); })()");
    check("empty transcript never covers the status bar", statusFree);

    // 2. sign in -> inbox learned from the page's own GraphQL answer
    for (const c of [["sessionid", "fake-session", true], ["ds_user_id", "111", false], ["csrftoken", "fake-csrf", false]]) {
      await wv.send("Network.setCookie", { url: "https://www.instagram.com/", name: c[0], value: c[1], httpOnly: c[2], secure: true, domain: ".instagram.com", path: "/" });
    }
    state.signedIn = true;
    await wv.send("Page.navigate", { url: "https://www.instagram.com/" });
    s = await until("inbox list", async () => {
      const x = await snap();
      return x.inbox > 0 ? x : null;
    }, 40000);
    check("signed in: inbox loaded through GraphQL", s && s.inbox === 15, s && s.inbox);
    check("signed in: viewer username learned", s && s.viewer && s.viewer.username === "me.myself", s && JSON.stringify(s.viewer));
    check("signed in: page's own inbox query recorded", state.ops.includes("PolarisDirectInboxQuery"));

    // 3. pick a chat + a date range, scrape
    const newest = Number(maya.items[0].timestamp) / 1000;
    const range = { from: R.ymd(newest - 44 * F.DAY), to: R.ymd(newest) };
    const b = R.rangeBounds(range);
    const inRange = maya.items.filter((it) => {
      const ms = Number(it.timestamp) / 1000;
      return ms >= b.fromMs && ms <= b.toMs;
    });
    // "messages" exclude admin events everywhere; the transcript has a line for both
    const expected = inRange.filter((it) => it.item_type !== "action_log").length;
    const expectedLines = inRange.length;
    // by exact title or exact handle line, so "jon_b" never matches the group listing @jon_b
    const pick = (needle) => cdp.eval("(() => { const n = " + JSON.stringify(needle) + "; const r = [...document.querySelectorAll('#inbox .thread')].find((x) => x.querySelector('.nm').textContent === n || x.querySelector('.t2').textContent === '@' + n); if (r) r.click(); return !!r; })()");
    const setRange = (rg) => cdp.eval("(() => { const f = document.getElementById('from'), t = document.getElementById('to'); f.value = " + JSON.stringify(rg.from) + "; f.dispatchEvent(new Event('change')); t.value = " + JSON.stringify(rg.to) + "; t.dispatchEvent(new Event('change')); return document.getElementById('range-note').textContent; })()");
    check("pick maya.l", await pick("maya.l"));
    const note = await setRange(range);
    check("range note counts days", /45 days/.test(note), note);
    await sleep(600);
    await shot("02-ready");
    state.delayMs = 350;
    await cdp.eval("document.getElementById('start').click()");
    await until("progress", async () => {
      const x = await snap();
      return x.job && x.job.pages >= 3;
    }, 30000);
    await shot("03-running");
    state.delayMs = 0;
    s = await jobDone();
    check("api scrape done", s && s.job.state === "done", s && (s.job.error || s.job.state));
    check("api: exact message count in range", s && s.job.kept === expected, s && s.job.kept + " vs " + expected);
    check("api: method is Instagram data", s && s.job.method === "api", s && s.job.method);
    await sleep(400);
    check("done: no toast over the dashboard (the Analysis tab shows the result)", (await cdp.eval("document.querySelectorAll('#toasts .toast').length")) === 0);
    const base = "instagram_maya.l_" + range.from + "_to_" + range.to;
    const txt = path.join(outDir, base + ".txt");
    const ana = path.join(outDir, base + "_analysis.txt");
    check("files: transcript written", fs.existsSync(txt), fs.readdirSync(outDir).join(", "));
    check("files: analysis written", fs.existsSync(ana));
    if (fs.existsSync(txt)) {
      const t = fs.readFileSync(txt, "utf8");
      check("transcript: BOM + header", t.charCodeAt(0) === 0xfeff && t.includes("Date range             : " + range.from + " .. " + range.to));
      check("transcript: one line per message and event", (t.match(/^\[\d\d:\d\d\] /gm) || []).length === expectedLines, (t.match(/^\[\d\d:\d\d\] /gm) || []).length);
      check("transcript: header count matches the app", t.includes("Messages               : " + expected + " messages"), (t.match(/^Messages .*$/m) || [""])[0]);
    }
    await until("analysis pane", async () => (await snap()).pane === "analysis");
    let lastCounts = "";
    const counts = await until("charts drawn", async () => {
      lastCounts = await cdp.eval("document.querySelectorAll('.tile').length + ' tiles, ' + document.querySelectorAll('.plot svg').length + ' charts'");
      return lastCounts === "8 tiles, 4 charts" ? lastCounts : null;
    }, 8000);
    check("analysis: 8 tiles + 4 charts", !!counts, lastCounts);
    await sleep(500);
    await shot("04-analysis-top");
    await cdp.eval("document.getElementById('an-scroll').scrollTop = 1050");
    await sleep(400);
    await shot("05-analysis-heatmap");
    await cdp.eval("document.getElementById('an-scroll').scrollTop = 99999");
    await sleep(400);
    await shot("06-analysis-bottom");
    await cdp.eval("document.getElementById('an-scroll').scrollTop = 0");

    // tooltips + table twin
    const tipOk = await cdp.eval("(() => { const h = document.querySelector('.plot svg .hit'); const r = h.getBoundingClientRect(); h.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + 2, clientY: r.top + 20, bubbles: true })); const t = document.getElementById('tooltip'); return !t.hidden && /message/.test(t.textContent); })()");
    check("chart tooltip shows values", tipOk);
    await cdp.eval("document.getElementById('tooltip').hidden = true");
    const tableOk = await cdp.eval("(() => { const btn = [...document.querySelectorAll('.card-h .btn')].find((b) => b.textContent === 'Table'); btn.click(); const ok = !!btn.closest('.card').querySelector('table'); btn.click(); return ok; })()");
    check("chart has a table twin", tableOk);

    // Instagram's own left side (icon rail + chat list) is hidden beside an open chat
    const wvEval = async (expr) => (await wv.send("Runtime.evaluate", { expression: expr, returnByValue: true })).result.value;
    const SIDE = "(() => { const v = (sel) => { const e = document.querySelector(sel); return !!e && e.getClientRects().length > 0; }; return (v('nav.rail') ? 'rail ' : '') + (v('#threads') ? 'list' : ''); })()";
    await cdp.eval("document.getElementById('tab-ig').click()");
    const hiddenSide = await until("Instagram's left side hidden", async () => ((await wvEval(SIDE)) === "" ? "hidden" : null), 8000);
    check("focus: Instagram's rail and chat list hidden beside the open chat (default)", hiddenSide === "hidden", await wvEval(SIDE));
    check("focus: the chat keeps its composer and widens to the left edge (rail spacer closed)", await wvEval("(() => { const c = document.getElementById('composer'); return !!c && c.getBoundingClientRect().left < 40 && c.getBoundingClientRect().width > 800; })()"), await wvEval("JSON.stringify(document.getElementById('composer').getBoundingClientRect())"));
    await sleep(300);
    await shot("04a-chat-focused");
    await cdp.eval("document.getElementById('ig-side').click()");
    const shownSide = await until("left side shown", async () => ((await wvEval(SIDE)) === "rail list" ? "shown" : null), 5000);
    check("focus: 'Show chat list' brings Instagram's left side back", shownSide === "shown" && (await cdp.eval("document.getElementById('ig-side-label').textContent")) === "Hide chat list");
    check("focus: the rail spacer is restored with it", await wvEval("getComputedStyle(document.querySelector('.app')).paddingLeft === '72px'"));
    check("focus: choice remembered in settings.json", JSON.parse(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8")).igFocus === false);
    await cdp.eval("document.getElementById('ig-side').click()");
    await until("hidden again", async () => ((await wvEval(SIDE)) === "" ? 1 : null), 5000);
    await wv.send("Page.navigate", { url: "https://www.instagram.com/direct/inbox/" });
    const onInbox = await until("Messages page list", async () => ((await wvEval(SIDE)) === "rail list" ? "shown" : null), 8000);
    check("focus: Messages page (no chat open) keeps the list to pick from", onInbox === "shown");
    check("focus: toggle disabled on Messages (nothing to hide)", await until("toggle disabled", async () => await cdp.eval("document.getElementById('ig-side').disabled"), 5000));
    await wv.send("Page.navigate", { url: "https://www.instagram.com/direct/t/" + F.keyOf(maya) + "/" });
    const again = await until("hidden after reload", async () => ((await wvEval(SIDE)) === "" ? "hidden" : null), 10000);
    check("focus: re-applied after a full page load", again === "hidden");
    check("focus: toggle enabled again beside the open chat", await until("toggle enabled", async () => !(await cdp.eval("document.getElementById('ig-side').disabled")), 5000));
    const chip = await until("chip names the chat", async () => { const c = await cdp.eval("document.getElementById('ig-chip').textContent"); return /maya\.l/.test(c) ? c : null; }, 8000);
    check("chat title read from the header when the page title is generic", !!chip, await cdp.eval("document.getElementById('ig-chip').textContent"));

    // collapse the chat list: only the picked chat stays, the setting is remembered
    await cdp.eval("document.getElementById('tab-ig').click()");
    await cdp.eval("document.getElementById('inbox-toggle').click()");
    await sleep(300);
    const col = await cdp.eval(`(() => ({
      listHidden: document.getElementById("inbox").offsetParent === null,
      filterHidden: document.getElementById("inbox-filter").offsetParent === null,
      target: document.querySelector("#target .t1").textContent,
      label: document.getElementById("inbox-toggle-label").textContent,
      start: !document.getElementById("start").disabled,
      gap: Math.round(document.getElementById("run-box").getBoundingClientRect().top - document.getElementById("g-out").getBoundingClientRect().bottom),
      fade: document.getElementById("side").classList.contains("overflowing"),
    }))()`);
    check("collapse: other chats hidden, picked chat kept", col.listHidden && col.filterHidden && col.target === "maya.l" && col.start, JSON.stringify(col));
    check("collapse: toggle offers the list back with its count", col.label === "Show 15 chats", col.label);
    check("collapse: START follows step 3, no empty slab, no fade", col.gap >= 0 && col.gap <= 12 && !col.fade, JSON.stringify(col));
    await sleep(200);
    check("collapse: remembered in settings.json", JSON.parse(fs.readFileSync(path.join(dataDir, "settings.json"), "utf8")).inboxCollapsed === true);
    await shot("04b-list-collapsed");
    await cdp.eval("document.getElementById('target').click()");
    await sleep(300);
    const back = await cdp.eval("({ rows: document.querySelectorAll('#inbox .thread').length, visible: document.getElementById('inbox').offsetParent !== null, label: document.getElementById('inbox-toggle-label').textContent })");
    check("collapse: clicking the picked chat shows the list again", back.visible && back.rows === 15 && back.label === "Hide list", JSON.stringify(back));
    await cdp.eval("document.getElementById('tab-analysis').click()");

    // 4. extra formats
    for (const k of ["json", "csv", "html"]) {
      await cdp.eval("document.getElementById('an-" + k + "').click()");
      await sleep(400);
    }
    const jf = path.join(outDir, base + ".json");
    check("export: json", fs.existsSync(jf) && JSON.parse(fs.readFileSync(jf, "utf8")).messages.length === expectedLines);
    const cf = path.join(outDir, base + ".csv");
    check("export: csv rows", fs.existsSync(cf) && fs.readFileSync(cf, "utf8").trim().split("\r\n").length >= expectedLines + 1);
    check("export: html", fs.existsSync(path.join(outDir, base + ".html")));

    // 5. transcript + find
    await cdp.eval("document.getElementById('tab-transcript').click()");
    await sleep(300);
    await cdp.eval("(() => { const f = document.getElementById('tr-find'); f.value = 'sushi'; f.dispatchEvent(new Event('input')); })()");
    const count = await until("find result", async () => {
      const c = await cdp.eval("document.getElementById('tr-count').textContent");
      return /^1 \/ \d+/.test(c) ? c : null;
    }, 8000);
    check("transcript find", !!count, count);
    check("transcript highlights current match", await cdp.eval("!!document.querySelector('#tr-lines mark.cur')"));
    await shot("07-transcript");

    // 6. group chat, whole history
    await cdp.eval("document.getElementById('tab-ig').click()");
    check("pick group", await pick("Weekend crew"));
    await cdp.eval("document.querySelector('#presets [data-preset=all]').click()");
    await cdp.eval("document.getElementById('start').click()");
    s = await jobDone();
    const crewMsgs = crew.items.filter((it) => it.item_type !== "action_log").length;
    check("group: whole history", s && s.job.state === "done" && s.job.kept === crewMsgs, s && s.job.kept + " vs " + crewMsgs + " " + s.job.error);
    check("hero tile = saved count", (await cdp.eval("document.querySelector('.tile .v').textContent")) === crewMsgs.toLocaleString("en-US"));
    await sleep(500);
    await shot("08-group-analysis");

    // 7. a chat GraphQL cannot see (end-to-end encrypted): auto falls back to page text
    state.unreachable = [F.keyOf(noor)];
    await cdp.eval("document.getElementById('tab-ig').click()");
    check("pick noor.h", await pick("noor.h"));
    await cdp.eval("document.querySelector('#presets [data-preset=\"7\"]').click()");
    await cdp.eval("document.getElementById('start').click()");
    const sawCover = await until("page-text cover", async () => !(await cdp.eval("document.getElementById('dom-cover').hidden")), 30000);
    if (sawCover) await shot("09-page-text");
    s = await jobDone();
    check("fallback: page text read the chat", s && s.job.state === "done" && s.job.method === "dom" && s.job.kept === 26, s && JSON.stringify({ st: s.job.state, m: s.job.method, k: s.job.kept, e: s.job.error }));
    check("fallback: cover shown while scrolling", !!sawCover);

    // 8. Instagram data only -> a clear error, no file
    await cdp.eval("(() => { const m = document.getElementById('method'); m.value = 'api'; m.dispatchEvent(new Event('change')); })()");
    const before = fs.readdirSync(outDir).length;
    await cdp.eval("document.getElementById('start').click()");
    s = await jobDone();
    check("api-only on an encrypted chat fails clearly", s && s.job.state === "error" && /encrypted|not reachable|no conversation/i.test(s.job.error), s && s.job.error);
    check("no file on failure", fs.readdirSync(outDir).length === before);
    await sleep(300);
    await shot("10-error");
    await cdp.eval("(() => { const m = document.getElementById('method'); m.value = 'auto'; m.dispatchEvent(new Event('change')); })()");

    // 9. cancel
    state.unreachable = [];
    check("pick maya.l again", await pick("maya.l"));
    await cdp.eval("document.querySelector('#presets [data-preset=all]').click()");
    state.delayMs = 500;
    const before2 = fs.readdirSync(outDir).length;
    await cdp.eval("document.getElementById('start').click()");
    await until("a few pages", async () => ((await snap()).job || {}).pages >= 2, 20000);
    await cdp.eval("document.getElementById('start').click()");
    s = await jobDone(20000);
    state.delayMs = 0;
    check("cancel stops the scrape", s && s.job.state === "cancelled", s && s.job.state);
    check("cancel writes nothing", fs.readdirSync(outDir).length === before2);

    // 10. the same range again never overwrites
    await setRange(range);
    await cdp.eval("document.getElementById('start').click()");
    s = await jobDone();
    check("second export gets _1, first untouched", fs.existsSync(path.join(outDir, base + "_1.txt")) && fs.existsSync(txt));
    check("history lists every run", (await snap()).runs === 4, (await snap()).runs);

    // 11. layouts the critic looks at
    await cdp.eval("document.getElementById('tab-analysis').click()");
    await sleep(500);
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1040, height: 660, deviceScaleFactor: 1, mobile: false });
    await sleep(700);
    const fit = await cdp.eval(`(() => {
      const clipped = (sel) => [...document.querySelectorAll(sel)].filter((b) => { const r = b.getBoundingClientRect(), p = b.parentElement.getBoundingClientRect(); return r.width > 0 && (r.right > p.right + 1 || r.left < p.left - 1); }).length;
      const tail = document.querySelector("#out-dir bdi").getBoundingClientRect(), box = document.getElementById("out-dir").getBoundingClientRect();
      const st = document.getElementById("start").getBoundingClientRect();
      return { startVisible: st.bottom <= window.innerHeight - 22 && st.top >= 34, inbox: document.getElementById("inbox").clientHeight, pageW: document.documentElement.scrollWidth, anTools: clipped("#pane-analysis .toolbar > *"), trTools: clipped("#pane-transcript .toolbar > *"), folderEndVisible: tail.right <= box.right + 1 };
    })()`);
    check("1040x660: inbox keeps at least 4 rows", fit.inbox >= 160, JSON.stringify(fit));
    check("1040x660: no horizontal overflow, toolbars not clipped", fit.pageW <= 1040 && fit.anTools === 0 && fit.trTools === 0, JSON.stringify(fit));
    check("1040x660: folder path shows its end", fit.folderEndVisible, JSON.stringify(fit));
    check("1040x660: START visible without scrolling", fit.startVisible, JSON.stringify(fit));
    check("1040x660: fade above START while the sidebar overflows", await cdp.eval("document.getElementById('side').classList.contains('overflowing')"));
    await cdp.eval("document.getElementById('inbox-toggle').click()");
    await sleep(300);
    const fitCollapsed = await cdp.eval("(() => { const s = document.getElementById('side'); return s.scrollHeight <= s.clientHeight + 1 ? 'fits' : s.scrollHeight + ' > ' + s.clientHeight; })()");
    check("1040x660 collapsed: every step fits without scrolling", fitCollapsed === "fits", fitCollapsed);
    await shot("11c-small-collapsed");
    await cdp.eval("document.getElementById('inbox-toggle').click()");
    await shot("11-small-window");
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false });
    await sleep(600);
    const fits720 = await cdp.eval("(() => { const s = document.getElementById('side'); return s.scrollHeight <= s.clientHeight + 1 ? 'fits' : s.scrollHeight + ' > ' + s.clientHeight; })()");
    check("1280x720: sidebar fits without scrolling", fits720 === "fits", fits720);
    await shot("11b-1280x720");
    await setScale(cdp, 1360, 860, 1.5);
    await sleep(600);
    await shot("12-scale-150");
    await setScale(cdp, 1360, 860, 1);

    // 12. sign out
    state.signedIn = false;
    await cdp.eval("document.getElementById('sign-out').click()");
    await sleep(200);
    await cdp.eval("document.getElementById('sign-out').click()");
    s = await until("signed out again", async () => {
      const x = await snap();
      return !x.signedIn ? x : null;
    }, 15000);
    check("sign out clears the session", !!s);

    check("no console errors in the app window", errors.length === 0, errors.join(" | "));
    wv.close();
  } catch (err) {
    check("harness crashed", false, err.stack);
  } finally {
    cdp.close();
    kill(proc);
  }
  const pass = checks.every((c) => c.ok);
  fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify({ pass, checks, errors: app.errors }, null, 2));
  console.log((pass ? "ALL PASS" : "FAILURES") + " (" + checks.filter((c) => c.ok).length + "/" + checks.length + ")  shots: " + OUT);
  process.exitCode = pass ? 0 : 1;
}

main().catch((err) => {
  console.error("harness failed to start:", err.stack);
  process.exitCode = 1;
});
