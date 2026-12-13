// tools/harness.js -- end-to-end checks for Unity3DCustomConsole. Prints one
// line per check and ends with ALL PASS or N FAILED (exit code 0 / 1).
//
// Phase A (always): the real app + tools/fake-unity.js over real TCP --
//   protocol robustness, tabs, lazy tree, getters, chunks, stale sessions,
//   100k rows, filter, session save/load, real mouse clicks, console errors.
// Phase B (--unity-project <path>): the real app + a live Unity Editor driven
//   through the Unity CLI: Play the custom-console-test scene and assert every
//   case CCON_ComplexObjectTest logs, then stale-on-stop, a real domain
//   reload, and a fresh Play.
//
// Run on the Windows side (from WSL the app's 127.0.0.1 is unreachable):
//   ELECTRON_RUN_AS_NODE=1 WSLENV=ELECTRON_RUN_AS_NODE \
//     node_modules/electron/dist/electron.exe tools/harness.js [--phase a|b|all]
//     [--unity-project U:\path\to\project] [--port-a 47391] [--port-b 47321]

"use strict";

const { execFile, spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { launchApp, sleep, click, kill, screenshot, APP_DIR } = require("./cdp.js");
const { FakeUnity, sampleSpecs } = require("./fake-unity.js");

function arg(name, def) {
  const i = process.argv.indexOf("--" + name);
  return i > 0 ? process.argv[i + 1] : def;
}

const UNITY_PROJECT = arg("unity-project", "");
const PHASE = arg("phase", UNITY_PROJECT ? "all" : "a");
const PORT_A = parseInt(arg("port-a", "47391"), 10);
const PORT_B = parseInt(arg("port-b", "47321"), 10);
const SHOTS = path.join(APP_DIR, "shots", "harness");

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log((ok ? "  OK   " : "  FAIL ") + name + (detail !== undefined && detail !== "" ? "  -- " + String(detail).slice(0, 300) : ""));
}

async function waitFor(fn, ms, what) {
  const until = Date.now() + ms;
  let last;
  while (Date.now() < until) {
    last = await fn();
    if (last) return last;
    await sleep(100);
  }
  throw new Error("timed out after " + ms + " ms waiting for " + what);
}

const q = (v) => JSON.stringify(v);

// ---------------------------------------------------------------------------------
async function phaseA() {
  console.log("\n== Phase A: app + fake Unity on 127.0.0.1:" + PORT_A);
  const app = await launchApp({ cdpPort: 9341, cconPort: PORT_A, width: 1280, height: 800 });
  const { cdp } = app;
  const J = (expr, t) => cdp.eval(expr, t);
  const state = () => J("__ccon.state()");
  const fakes = [];
  try {
    let st = await state();
    check("A01 server listens on 127.0.0.1:" + PORT_A, st.server.listening && st.server.port === PORT_A && st.server.host === "127.0.0.1", q(st.server));
    check("A02 empty state shown, no tabs", st.tabs.length === 0 && (await J("!document.getElementById('empty').hidden")));
    const lv = (await state()).filter.levels;
    const warnLit = await J("document.querySelector('#toolbar .lvl[data-level=warn]').classList.contains('on')");
    check("A02b default levels: logs and errors on, warnings off", lv.log && !lv.warn && lv.error && !warnLit, JSON.stringify(lv));
    await J("__ccon.setFilter('', {log:true, warn:true, error:true})");

    const fake = await new FakeUnity({ port: PORT_A, project: "U:/Projects/FakeGame" }).connect();
    fakes.push(fake);
    const s = sampleSpecs();
    await waitFor(async () => (await state()).tabs.some((t) => t.connected), 5000, "tab");
    st = await state();
    check("A03 hello opens one connected tab", st.tabs.length === 1 && st.tabs[0].title === "FakeGame" && st.tabs[0].sub === "Editor", q(st.tabs));

    fake.log("plain text line\nsecond line", "Debug.Log", "log", "");
    fake.log(s.board, "day06.board");
    fake.log(s.thrower, "throwing", "warn");
    fake.log(s.big, "list1m");
    fake.log(s.transform, "transform");
    fake.log(s.dict, "dict");
    fake.log(s.statics, "statics");
    fake.log("something failed", "fail", "error");
    await waitFor(async () => (await state()).tabs[0].entries === 8, 5000, "8 entries");
    st = await state();
    check("A04 eight entries, level counts", q(st.tabs[0].counts) === q({ log: 6, warn: 1, error: 1 }), q(st.tabs[0].counts));
    const text = await J("__ccon.entry('Debug.Log')");
    check("A05 text entry keeps raw text (no quotes)", text.text === "plain text line\nsecond line" && text.rootType === "string");

    const board = await J("__ccon.expand('day06.board', [])");
    check("A06 expand root lists fields", ["w", "h", "m", "B_flat", "B_cache"].every((n) => board.children.some((c) => c.name === n)), board.children.map((c) => c.name).join(","));
    const cyc = await J("__ccon.expand('day06.board', ['B_flat','[0]','NEIGHBOUR','[0]','NEIGHBOUR'])");
    const back = cyc.children.find((c) => c.name === "[1]");
    check("A07 cycle back to an ancestor is marked same-as", back && back.sameAs === 4, back && "sameAs " + back.sameAs);
    const pos = await J("__ccon.invoke('transform', [], 'position')");
    check("A08 getter runs only on invoke", pos.evaluated && pos.preview === "(1.50, 0.00, -2.25)" && pos.hasChildren, q(pos).slice(0, 200));
    const boom = await J("__ccon.invoke('throwing', [], 'Boom')");
    check("A09 throwing getter becomes an error row", boom.error && boom.error.includes("InvalidOperationException"), boom.error);
    const top = await J("__ccon.expand('list1m', [])");
    const leaf = await J("__ccon.expand('list1m', ['[0 ... 9999]','[0 ... 99]'])");
    check("A10 1,000,000 elements: 100 buckets -> 100 chunks -> 100 items", top.children.length === 100 && top.children[0].name === "[0 ... 9999]" && leaf.children.length === 100 && leaf.children[42].preview === "42");
    const statics = await J("__ccon.expand('statics', ['[static]'])");
    check("A11 [static] group", statics.children.some((c) => c.name === "instanceCount" && c.preview === "42"));
    const ack = await J("__ccon.ping('transform', [])");
    check("A12 ping round trip", ack && ack.ok && ack.message.startsWith("selected"), q(ack));

    // Real mouse input: disclosure click expands, "(...)" click invokes.
    await J("__ccon.setFollow(false)");
    let idx = await J("__ccon.rowIndex('dict')");
    let rect = await J("__ccon.scrollToRow(" + idx + ")");
    await click(cdp, rect.dis.x, rect.dis.y);
    await waitFor(async () => (await J("__ccon.rowIndex('dict', ['\"alpha\"'])")) > idx, 3000, "dict expanded by click");
    check("A13 mouse click on the disclosure expands", true);
    idx = await J("__ccon.rowIndex('transform', ['name'])");
    rect = await J("__ccon.scrollToRow(" + idx + ")");
    await click(cdp, rect.val.x, rect.val.y);
    const name = await waitFor(async () => {
      const n = await J("__ccon.peek('transform', ['name'])");
      return n && n.evaluated ? n : null;
    }, 3000, "getter invoked by click");
    check("A14 mouse click on (...) invokes the getter", name.preview === '"CCON_Cube"', name.preview);

    // Expanding with Follow on must keep the clicked row where it is (Follow pauses).
    for (let i = 0; i < 60; i++) fake.log("filler " + i, "Debug.Log", "log", "");
    await waitFor(async () => !!(await J("__ccon.entry('Debug.Log') && __ccon.entries().length > 60")), 5000, "filler");
    fake.log(s.board, "follow.board");
    await waitFor(async () => !!(await J("__ccon.entry('follow.board')")), 3000, "follow.board");
    await J("__ccon.setFollow(true)");
    await sleep(300);
    const fIdx = await J("__ccon.rowIndex('follow.board')");
    const yBefore = await J("(() => { const r = [...document.querySelectorAll('.row')].find(x => x.style.display !== 'none' && +x.dataset.idx === " + fIdx + "); return r ? Math.round(r.getBoundingClientRect().top) : -1; })()");
    const disX = await J("(() => { const r = [...document.querySelectorAll('.row')].find(x => +x.dataset.idx === " + fIdx + "); const b = r.querySelector('.dis').getBoundingClientRect(); return b.left + b.width / 2; })()");
    await click(cdp, disX, yBefore + 10);
    await waitFor(async () => (await J("__ccon.peek('follow.board', [])")).children, 3000, "follow.board expanded");
    await sleep(300);
    const yAfter = await J("(() => { const r = [...document.querySelectorAll('.row')].find(x => x.style.display !== 'none' && +x.dataset.idx === " + fIdx + "); return r ? Math.round(r.getBoundingClientRect().top) : -1; })()");
    check("A14b expanding with Follow on keeps the clicked row in place", yBefore > 0 && yAfter === yBefore && !(await state()).tabs[0].follow, "y " + yBefore + " -> " + yAfter);

    // Wheel to the top while logs stream: Follow must let go and the top must stay reachable.
    await J("__ccon.setFollow(true)");
    const streamer = setInterval(() => fake.log("stream " + Date.now(), "Debug.Log", "log", ""), 30);
    const vp = await J("(() => { const b = document.getElementById('viewport').getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()");
    for (let i = 0; i < 40; i++) await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: vp.x, y: vp.y, deltaX: 0, deltaY: -600 });
    await sleep(800);
    clearInterval(streamer);
    const topInfo = await J("__ccon.rowsInfo()");
    check("A14c wheel up while logs stream reaches the top and stays", topInfo.scrollTop === 0 && !(await state()).tabs[0].follow, "scrollTop " + topInfo.scrollTop);
    // Scrolling back down to the bottom must NOT re-enable Follow; only the button or End does.
    for (let i = 0; i < 60; i++) await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: vp.x, y: vp.y, deltaX: 0, deltaY: 2000 });
    await sleep(500);
    const atBottomNow = await J("(() => { const v = document.getElementById('viewport'); return v.scrollTop + v.clientHeight >= v.scrollHeight - 40; })()");
    const followAfterScroll = (await state()).tabs[0].follow;
    await J("document.body.focus(), 0");
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "End", code: "End", windowsVirtualKeyCode: 35 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "End", code: "End", windowsVirtualKeyCode: 35 });
    await sleep(200);
    check("A14c2 scrolling to the bottom leaves Follow off; End turns it on", atBottomNow && followAfterScroll === false && (await state()).tabs[0].follow === true, "atBottom " + atBottomNow + ", follow after scroll " + followAfterScroll);

    // Alt+click on an open row collapses its whole subtree.
    await J("__ccon.expand('follow.board', ['B_flat','[0]','NEIGHBOUR'])");
    const aIdx = await J("__ccon.rowIndex('follow.board', ['B_flat'])");
    const aRect = await J("__ccon.scrollToRow(" + aIdx + ")");
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: aRect.dis.x, y: aRect.dis.y, button: "left", clickCount: 1, modifiers: 1 });
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: aRect.dis.x, y: aRect.dis.y, button: "left", clickCount: 1, modifiers: 1 });
    await sleep(300);
    const deep = await J("[__ccon.peek('follow.board', ['B_flat']).expanded, __ccon.peek('follow.board', ['B_flat','[0]']).expanded, __ccon.peek('follow.board', ['B_flat','[0]','NEIGHBOUR']).expanded]");
    check("A14d Alt+click collapses the whole subtree", deep.every((x) => x === false), JSON.stringify(deep));
    // Prompt: "> ClassName.CCONIns.Method(args)" runs in Unity; the result is a normal log row.
    const cmds = await waitFor(() => J("__ccon.commands()"), 3000, "command list");
    const key = async (k, code, vk) => {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, windowsVirtualKeyCode: vk });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk });
    };
    await J("document.activeElement.blur(), 0");
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "G", code: "KeyG", text: "G", windowsVirtualKeyCode: 71 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "G", code: "KeyG", windowsVirtualKeyCode: 71 });
    const focused = await J("document.activeElement.id");
    await cdp.send("Input.insertText", { text: "ame.CCONIns.A" });
    const hint = await J("__ccon.promptHint()");
    await key("Tab", "Tab", 9);
    const completed = await J("document.getElementById('prompt-input').value");
    check("A14e typing anywhere focuses the prompt; hint + Tab completion", cmds.length === 2 && focused === "prompt-input" && /Game\.CCONIns\.Add\(int a, int b\) -> int/.test(hint) && completed === "Game.CCONIns.Add(", focused + " | " + hint + " | " + completed);
    await cdp.send("Input.insertText", { text: "2, 3)" });
    await key("Enter", "Enter", 13);
    const res = await waitFor(() => J("__ccon.entry('> Game.CCONIns.Add(2, 3)')"), 3000, "command result row");
    check("A14f Enter runs the command; result arrives as a log row", res.rootPreview === "5" && res.level === "log" && (await J("document.getElementById('prompt-input').value")) === "", res.rootPreview);
    await key("ArrowUp", "ArrowUp", 38);
    const recalled = await J("document.getElementById('prompt-input').value");
    await J("document.getElementById('prompt-input').value = '', 0");
    const badCall = await J("__ccon.call('Nope_Command()')");
    const badRow = await waitFor(() => J("__ccon.entry('> Nope_Command()')"), 3000, "error row");
    check("A14g history recall; unknown command -> error row, not ok", recalled === "Game.CCONIns.Add(2, 3)" && !badCall.ok && badRow.level === "error", recalled + " | " + badCall.message);
    // Copy value (full depth): streamed in chunks with a progress box; Cancel stops it.
    await J("(window.__cf = null, __ccon.copyFull('day06.board', []).then((r) => { window.__cf = r; }), 0)");
    await sleep(60);
    const boxDuring = await J("__ccon.copyBox()");
    const full = await waitFor(() => J("window.__cf"), 15000, "full copy");
    const boxAfter = await J("__ccon.copyBox()");
    check("A14h full-depth copy streams with a progress box, then copies", full.ok && full.note === "complete" && full.chars > 300000 && /BULK/.test(full.head) && boxDuring.visible && /Copy full value/.test(boxDuring.label) && !boxAfter.visible, boxDuring.label + " | " + full.chars + " chars");
    await J("(window.__cf = null, __ccon.copyFull('day06.board', []).then((r) => { window.__cf = r; }), 0)");
    await sleep(90);
    await J("document.getElementById('cp-cancel').click(), 0");
    const cancelled = await waitFor(() => J("window.__cf"), 5000, "cancelled copy");
    check("A14i Cancel stops a running full copy", !cancelled.ok && cancelled.note === "cancelled" && !(await J("__ccon.copyBox()")).visible, cancelled.note);
    // LogSnapshot rows carry a note and show a "snapshot" tag.
    fake.log(s.board, "snap.board", "log", "", "snapshot depth 3, 12 objects");
    const snapEntry = await waitFor(() => J("__ccon.entry('snap.board')"), 3000, "snapshot entry");
    const snapIdx = await J("__ccon.rowIndex('snap.board')");
    await J("__ccon.scrollToRow(" + snapIdx + ")");
    const snapTag = await J("(() => { const r = [...document.querySelectorAll('.row')].find(x => +x.dataset.idx === " + snapIdx + "); const t = r && [...r.querySelectorAll('.extra .tag')].find(x => x.textContent === 'snapshot'); return t ? t.title : null; })()");
    check("A14j LogSnapshot row: note arrives, 'snapshot' tag with the note as tooltip", snapEntry.snap === "snapshot depth 3, 12 objects" && /snapshot depth 3, 12 objects -- values as they were when logged/.test(snapTag || ""), snapTag);
    // CCON.Disable(): a sticky banner + tab tag from hello.disabled, independent of the level filters.
    fake.isDisabled = true;
    fake.sendHello();
    const offNote = await waitFor(() => J("(() => { const n = document.getElementById('disabled-note'); return n && !n.hidden ? n.textContent : null; })()"), 3000, "disabled banner");
    const offTab = await J("[...document.querySelectorAll('.tab.active .off-tag')].map(x => x.textContent).join()");
    const offRows = await J("__ccon.state().tabs.find(t => t.isDisabled) ? 1 : 0");
    fake.isDisabled = false;
    fake.sendHello();
    const onHidden = await waitFor(() => J("document.getElementById('disabled-note').hidden && !document.querySelector('.tab .off-tag') ? true : null"), 3000, "banner hidden");
    check("A14k CCON.Disable(): sticky banner + tab tag (no log row), gone after Enable", /^CCON Is Disabled -- /.test(offNote) && offTab === "disabled" && offRows === 1 && onHidden === true, offNote);
    // Debug.Log mirror checkbox: on by default, sent to Unity on change and re-sent with every hello.
    const mirrorOps = () => fake.received.filter((r) => r.op === "mirror").map((r) => r.enabled);
    const mirrorDefault = await J("__ccon.state().mirror");
    const before = mirrorOps().length;
    await J("(() => { const b = document.getElementById('mirror'); b.click(); return b.checked; })()");
    await waitFor(() => (mirrorOps().length > before ? true : null), 3000, "mirror off sent");
    fake.sendHello();
    await waitFor(() => (mirrorOps().length > before + 1 ? true : null), 3000, "mirror re-sent on hello");
    const sent = mirrorOps().slice(before);
    await J("document.getElementById('mirror').click()");
    await waitFor(() => (mirrorOps().slice(-1)[0] === true ? true : null), 3000, "mirror on sent");
    check("A14l Debug.Log mirror checkbox: on by default; untick sends off, hello re-sends it, tick sends on", mirrorDefault === true && sent[0] === false && sent[1] === false, JSON.stringify(sent));
    // Stop loops: the button sends one stop request to the active tab's Unity.
    const stopsBefore = fake.received.filter((r) => r.op === "stop").length;
    await J("document.getElementById('btn-stop').click()");
    const stopTabs = await J("JSON.stringify([__ccon.state().active, __ccon.state().tabs.map(t => [t.key, t.connected, t.saved])])");
    const stopSent = await waitFor(() => (fake.received.filter((r) => r.op === "stop").length === stopsBefore + 1 ? true : null), 3000, "stop sent " + stopTabs);
    check("A14m Stop loops button sends one stop request", stopSent === true);
    // Unity rich text in messages: color / b / i rendered, other text and bad tags literal, filter on visible text.
    fake.log("<color=red>boom</color> <b>bold</b> List<int> <color=nope>x</color> </i> <color=#00ff00>multi\nline two</color> <size=30>big</size>", "rich.msg", "log", "");
    await waitFor(() => J("__ccon.entry('rich.msg')"), 3000, "rich entry");
    const richIdx = await J("__ccon.rowIndex('rich.msg')");
    await J("__ccon.scrollToRow(" + richIdx + ")");
    const rowDom = () => J("(() => { const r = [...document.querySelectorAll('.row')].find(x => +x.dataset.idx === " + richIdx + "); const v = r && r.querySelector('.val'); return v ? { text: v.textContent, spans: [...v.querySelectorAll('.rt')].map(s => [s.textContent, s.style.color, s.classList.contains('rt-b')]) } : null; })()");
    const richRow = await waitFor(rowDom, 3000, "rich row");
    const rich = await J("__ccon.rich('rich.msg')");
    await J("__ccon.setFilter('boom bold')");
    const visibleAfterFilter = await waitFor(async () => ((await J("__ccon.rowIndex('rich.msg')")) >= 0 ? 1 : null), 3000, "rich row kept by text filter").catch(() => -1);
    await J("__ccon.setFilter('color=red')");
    const hiddenByTagFilter = await waitFor(async () => ((await J("__ccon.rowIndex('rich.msg')")) < 0 ? -1 : null), 3000, "rich row hidden by tag filter").catch(() => 1);
    await J("__ccon.setFilter('')");
    await waitFor(async () => ((await J("__ccon.rowIndex('rich.msg')")) >= 0 ? 1 : null), 3000, "filter cleared");
    const filterHit = visibleAfterFilter >= 0 && hiddenByTagFilter < 0;
    // -> line 2 keeps the green opened on line 1 (Unity carries open tags across lines)
    const carried = JSON.stringify(rich.lines[1][0]) === JSON.stringify(["line two", { color: "#00ff00", b: false, i: false, u: false, s: false }]);
    const spans = JSON.stringify(richRow.spans);
    check("A14n Unity rich text: color / b rendered, unknown + bad tags literal, filter matches visible text", /^boom bold List<int> <color=nope>x<\/color> <\/i> multi/.test(richRow.text) && spans.includes('["boom","rgb(255, 0, 0)",false]') && spans.includes('["bold","",true]') && spans.includes('["multi","rgb(0, 255, 0)",false]') && !/size/.test(richRow.text) && filterHit && carried && rich.isRich && rich.plain.startsWith("boom bold List<int>"), JSON.stringify({ visibleAfterFilter, hiddenByTagFilter, carried, isRich: rich.isRich }) + " | " + spans);
    // Favourites: star two entries, F2 / the button cycle through them, Clear forgets them.
    await J("__ccon.favourite('day06.board')");
    await J("__ccon.favourite('rich.msg')");
    const favCount = await J("document.getElementById('fav-count').textContent");
    await J("document.getElementById('btn-fav').click()");
    const firstJump = await J("__ccon.selectedLabel()");
    await J("document.getElementById('btn-fav').click()");
    const secondJump = await J("__ccon.selectedLabel()");
    await J("document.getElementById('btn-fav').click()");
    const wrapJump = await J("__ccon.selectedLabel()");
    const favIdx = await J("__ccon.rowIndex('rich.msg')");
    await J("__ccon.scrollToRow(" + favIdx + ")");
    const starShown = await waitFor(() => J("(() => { const r = [...document.querySelectorAll('.row')].find(x => +x.dataset.idx === " + favIdx + "); return r && r.classList.contains('faved') && r.querySelector('.fav.on') && r.querySelector('.val').textContent.length > 0 && r.getBoundingClientRect().width > 200 ? true : null; })()"), 3000, "fav star");
    await J("__ccon.favourite('day06.board')");
    const afterUnstar = await J("__ccon.favourites()");
    check("A14o favourites: star rows, the button cycles and wraps, unstar works", favCount === "2" && firstJump === "day06.board" && secondJump === "rich.msg" && wrapJump === "day06.board" && starShown === true && JSON.stringify(afterUnstar) === '["rich.msg"]', [favCount, firstJump, secondJump, wrapJump, JSON.stringify(afterUnstar)].join(" "));
    // The star column toggles on click; Shift+F toggles the selected row; in the filter Shift+F is just 'F'.
    const boardIdx = await J("__ccon.rowIndex('day06.board')");
    await J("__ccon.scrollToRow(" + boardIdx + ")");
    const starOf = "[...document.querySelectorAll('.row')].find(x => +x.dataset.idx === " + boardIdx + ").querySelector('.fav')";
    await waitFor(() => J("(() => { try { return " + starOf + " ? true : null; } catch (e) { return null; } })()"), 3000, "star cell");
    await J("(() => { const s = " + starOf + "; s.dispatchEvent(new MouseEvent('click', { bubbles: true })); return true; })()");
    const afterStarClick = await J("__ccon.favourites()");
    const starLook = await waitFor(() => J("(() => { const s = " + starOf + "; return s && s.classList.contains('on') ? [s.textContent, getComputedStyle(s).visibility] : null; })()"), 3000, "star on");
    await J("document.getElementById('viewport').focus()");
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "F", code: "KeyF", modifiers: 8, windowsVirtualKeyCode: 70, text: "F" });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "F", code: "KeyF", modifiers: 8, windowsVirtualKeyCode: 70 });
    const afterShiftF = await J("__ccon.favourites()");
    await J("(() => { const f = document.getElementById('filter'); f.value = ''; f.focus(); return true; })()");
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "F", code: "KeyF", modifiers: 8, windowsVirtualKeyCode: 70, text: "F" });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "F", code: "KeyF", modifiers: 8, windowsVirtualKeyCode: 70 });
    const filterTyped = await J("document.getElementById('filter').value");
    const afterTyping = await J("__ccon.favourites()");
    await J("__ccon.setFilter('')");
    await J("document.getElementById('viewport').focus()");
    check("A14q star column click + Shift+F toggle; Shift+F in the filter types F", JSON.stringify(afterStarClick.slice().sort()) === '["day06.board","rich.msg"]' && starLook[0] === "\u2605" && starLook[1] === "visible" && JSON.stringify(afterShiftF) === '["rich.msg"]' && filterTyped === "F" && JSON.stringify(afterTyping) === '["rich.msg"]', [JSON.stringify(afterStarClick), JSON.stringify(starLook), JSON.stringify(afterShiftF), filterTyped, JSON.stringify(afterTyping)].join(" "));
    // Readable stack: user frames path-first, engine frames folded, origin tagged; raw view on request.
    const errStack = [
      "UnityEngine.Debug:LogError (object)",
      "SPACE_ADVENT.Advent_Day_06_CCON:GetPath (SPACE_ADVENT.Advent_Day_06_CCON/Node,SPACE_ADVENT.Advent_Day_06_CCON/Node) (at Assets/Advent/day-06/Advent_Day_06_CCON.cs:104)",
      "SPACE_ADVENT.Advent_Day_06_CCON+<Logic>d__2:MoveNext () (at Assets/Advent/day-06/Advent_Day_06_CCON.cs:37)",
      "UnityEngine.SetupCoroutine:InvokeMoveNext (System.Collections.IEnumerator,intptr) (at <93e6391e4688454a985ab5dc6ed6bd98>:0)",
      "SomePkg.Helper:Run () (at Packages/com.some.pkg/Runtime/Helper.cs:9)",
    ].join("\n");
    fake.log("NullReferenceException: Object reference not set", "stack.err", "error", errStack);
    await waitFor(() => J("__ccon.entry('stack.err')"), 3000, "stack entry");
    const parsed = await J("__ccon.openStack('stack.err', false)");
    const errIdx = await J("__ccon.rowIndex('stack.err')");
    await J("__ccon.scrollToRow(" + errIdx + ")");
    const readRows = await waitFor(async () => { const T = []; for (let k = 1; k <= 5; k++) T.push(await J("__ccon.rowText(" + (errIdx + k) + ")")); return T.every((t) => t !== null) ? T : null; }, 3000, "stack rows");
    await J("__ccon.openStack('stack.err', true)");
    const rawRow = await waitFor(async () => { const t = await J("__ccon.rowText(" + (errIdx + 1) + ")"); return t && t.startsWith("UnityEngine.Debug:LogError") ? t : null; }, 3000, "raw row").catch(() => "(raw view not shown)");
    const okRead = /^Assets\/Advent\/day-06\/Advent_Day_06_CCON\.cs:104GetPath\(\)  Advent_Day_06_CCONorigin/.test(readRows[1]) && /^\u22ef 1 Unity \/ engine frame \(Debug\.LogError\)/.test(readRows[0]) && /Advent_Day_06_CCON\.cs:37Logic\(\) coroutine/.test(readRows[2]) && /^\u22ef 1 Unity \/ engine frame \(SetupCoroutine\.InvokeMoveNext\)/.test(readRows[3]) && /^Packages\/com\.some\.pkg\/Runtime\/Helper\.cs:9Run\(\)  Helper$/.test(readRows[4]);
    check("A14r readable stack: path:line first, origin tag, engine frames folded, coroutine named; raw view keeps the text", parsed.src === "Advent_Day_06_CCON.cs:104" && parsed.origin === 1 && okRead && /^UnityEngine\.Debug:LogError \(object\)/.test(rawRow), JSON.stringify([parsed.src, parsed.origin, okRead, rawRow, readRows[3], readRows[4]]));

    // Protocol robustness: none of these may reach the UI or kill the app.
    const invalidBefore = (await state()).invalid;
    fake.sendRaw("{not json\n");
    fake.sendRaw(q({ v: 1, op: "log", session: fake.session, entryId: "seven" }) + "\n");
    fake.sendRaw(q({ v: 1, op: "format_disk" }) + "\n");
    fake.sendRaw('{"v":1,"op":"log","pad":"' + "a".repeat(1536 * 1024) + '"}\n');
    fake.sendRaw(q({ v: 1, op: "hello", session: "../../etc", project: "x", unityVersion: "1", platform: "p", isEditor: true }) + "\n");
    fake.sendRaw(q({ v: 1, op: "log", session: fake.session, entryId: 9, time: 1, level: "log", label: "", stack: "", thread: 1, root: { handle: null, type: "x", preview: "y", hasChildren: true } }) + "\n");
    fake.sendRaw(q({ v: 2, op: "hello" }) + "\n");
    fake.log("still alive", "after.junk");
    await waitFor(async () => !!(await J("__ccon.entry('after.junk')")), 5000, "valid line after junk");
    st = await state();
    check("A15 7 malformed/oversized/unknown lines ignored, app alive", st.invalid - invalidBefore === 7 && st.tabs.length === 1, "invalid +" + (st.invalid - invalidBefore) + " last: " + st.lastInvalid);
    const bad = await J("window.ccon.send(1, {v:1, op:'getProps', reqId:1, handle:'1'})");
    check("A16 main rejects a malformed outbound request", bad.ok === false && /handle/.test(bad.error), q(bad));

    // A second Unity instance gets its own tab.
    const fake2 = await new FakeUnity({ port: PORT_A, project: "U:/Projects/OtherGame", isEditor: false, platform: "WindowsPlayer" }).connect();
    fakes.push(fake2);
    await waitFor(async () => (await state()).tabs.length === 2, 5000, "second tab");
    st = await state();
    check("A17 second instance -> second tab", st.tabs.length === 2 && st.tabs[1].title === "OtherGame" && st.tabs[1].sub === "WindowsPlayer", q(st.tabs.map((t) => t.title + "/" + t.sub)));
    // A second PROCESS of the same project (Unity's asset import workers did this) must not take the tab over.
    const twin = await new FakeUnity({ port: PORT_A, project: "U:/Projects/FakeGame", pid: fake.pid + 1 }).connect();
    await waitFor(async () => (await state()).tabs.length === 3, 3000, "twin tab");
    fake.log("still mine", "twin.check");
    const mine = await waitFor(() => J("__ccon.entry('twin.check', " + q(st.tabs[0].key) + ")"), 3000, "entry on the first tab");
    const tabsNow = (await state()).tabs;
    check("A17b same project, other process -> its own tab; the first stays live", tabsNow.length === 3 && tabsNow[0].session === fake.session && !mine.stale && tabsNow[2].sub === "Editor " + twin.pid, q(tabsNow.map((t) => t.title + "/" + t.sub)));
    // The GUI serves ccon-query on Unity port + 1: an agent can query while the user watches.
    const guiStatus = await queryAt(PORT_A + 1, "status");
    const guiExpand = await queryAt(PORT_A + 1, "expand", "dict", "--project", "FakeGame");
    const guiQuit = await queryAt(PORT_A + 1, "quit");
    check("A17d GUI serves the control port: status + expand work, quit refused", guiStatus.code === 0 && guiStatus.value.controlPort === PORT_A + 1 && guiExpand.code === 0 && guiExpand.value.items.length > 0 && guiQuit.code !== 0 && /GUI viewer/.test(guiQuit.value.error), JSON.stringify(guiExpand.value).slice(0, 120) + " | " + guiQuit.value.error);
    twin.close();
    await waitFor(async () => !(await state()).tabs[2].connected, 3000, "twin gone");
    await J("__ccon.closeTab(" + q(tabsNow[2].key) + ")");

    // New session (domain reload / Play stop): older entries go stale.
    const oldSession = st.tabs[0].session;
    fake.newSession();
    await waitFor(async () => (await state()).tabs[0].session !== oldSession, 5000, "new session");
    const staleEntry = await J("__ccon.entry('day06.board')");
    const staleExpand = await J("__ccon.expand('day06.board', ['m'])");
    check("A18 new session marks old entries stale, expand refused", staleEntry.stale && staleExpand.error && staleExpand.error.startsWith("stale"), staleExpand.error);
    const kept = await J("__ccon.expand('day06.board', ['B_flat'])");
    check("A19 rows fetched before the session ended stay readable", kept.children && kept.children.length === 6);
    fake.log(s.board, "fresh.board");
    await waitFor(async () => !!(await J("__ccon.entry('fresh.board')")), 3000, "fresh entry");
    const fresh = await J("__ccon.expand('fresh.board', [])");
    check("A20 entries of the new session expand", (await J("__ccon.entry('fresh.board')")).stale === false && fresh.children.length === 5);

    // 100k rows on the second tab.
    await J("__ccon.activate(" + q(st.tabs[1].key) + ")");
    const t0 = Date.now();
    for (let i = 0; i < 100000; i++) {
      fake2.log("bulk row " + i, "bulk", i % 50 === 0 ? "warn" : i % 97 === 0 ? "error" : "log", "");
      if (i % 5000 === 4999) await sleep(5);
    }
    await waitFor(async () => (await state()).tabs[1].entries >= 100000, 90000, "100k entries");
    const ingest = Date.now() - t0;
    check("A21 100,000 entries ingested", true, ingest + " ms");
    await sleep(300);
    const perf = await J("__ccon.measureScroll(150, 41)", 60000);
    check("A22 scrolling 100k rows stays smooth (avg < 20 ms, p95 < 34 ms)", perf.avg < 20 && perf.p95 < 34, "avg " + perf.avg.toFixed(1) + " p95 " + perf.p95.toFixed(1) + " max " + perf.max.toFixed(1));
    const info = await J("__ccon.rowsInfo()");
    check("A23 virtualized: DOM rows stay bounded", info.rows === 100000 && info.domRows < 120, q(info));
    await J("__ccon.setFilter('bulk row 9999', null)");
    await sleep(150);
    st = await state();
    check("A24 text filter", st.tabs[1].rows === 11, "rows " + st.tabs[1].rows);
    await J("__ccon.setFilter('', {log:false})");
    await sleep(150);
    st = await state();
    check("A25 level filter", st.tabs[1].rows === st.tabs[1].counts.warn + st.tabs[1].counts.error, "rows " + st.tabs[1].rows);
    await J("__ccon.setFilter('', {log:true, warn:true, error:true})");

    // Session save/load on the first tab.
    await J("__ccon.activate(" + q(st.tabs[0].key) + ")");
    const saved = await J("__ccon.saveSession()");
    const list = await J("__ccon.listSessions()");
    check("A26 session saved to the data dir", saved.ok && list.length === 1 && list[0].name === saved.name, q(saved));
    const savedKey = await J("__ccon.loadSession(" + q(saved.name) + ")");
    const restored = await J("__ccon.expand('day06.board', ['B_flat'], " + q(savedKey) + ")");
    const notFetched = await J("__ccon.expand('day06.board', ['m'], " + q(savedKey) + ")");
    st = await state();
    check("A27 loaded session: expanded rows restored, others read-only", restored.children.length === 6 && notFetched.error && notFetched.error.startsWith("saved session") && st.tabs.length === 3, notFetched.error);
    const savedCycle = await J("__ccon.peek('day06.board', ['B_flat','[0]','NEIGHBOUR','[0]','NEIGHBOUR','[1]'], " + q(savedKey) + ")");
    check("A27b loaded session keeps the same-as cycle marker", savedCycle && savedCycle.sameAs === 4, savedCycle && "sameAs " + savedCycle.sameAs);
    const listed = (await J("__ccon.listSessions()"))[0];
    const savedTabEntries = st.tabs.find((t) => t.key === savedKey).entries;
    check("A27c session list reads title and entry count from the file head", listed.title === "FakeGame" && listed.count === savedTabEntries, q(listed) + " vs " + savedTabEntries);

    await screenshot(cdp, path.join(SHOTS, "phase-a.png"));
    // Clear (top-left) forgets favourites with their entries.
    const firstLabel = await J("(__ccon.entries()[0] || {}).label");
    await J("__ccon.favourite(" + JSON.stringify(firstLabel) + ")");
    const favBeforeClear = (await J("__ccon.favourites()")).length;
    await J("document.getElementById('btn-clear').click()");
    const favAfterClear = await J("[__ccon.favourites().length, document.getElementById('fav-count').textContent]");
    check("A14p Clear removes favourites", favBeforeClear > 0 && favAfterClear[0] === 0 && favAfterClear[1] === "0", favBeforeClear + " -> " + JSON.stringify(favAfterClear));
    fake2.close();
    await waitFor(async () => !(await state()).tabs.find((t) => t.title === "OtherGame").connected, 5000, "disconnect");
    check("A28 disconnect shows on the tab", true);
    check("A29 zero console errors", app.errors.length === 0, app.errors.join(" | "));
  } finally {
    for (const f of fakes) f.close();
    cdp.close();
    kill(app.proc);
  }
}

// ---------------------------------------------------------------------------------
function unity(args, timeoutSec) {
  return new Promise((resolve) => {
    execFile("unity.exe", ["--no-banner", "--non-interactive", "--no-pager", "command", "--project-path", UNITY_PROJECT].concat(args), { timeout: (timeoutSec || 90) * 1000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      try {
        resolve(JSON.parse(stdout));
      } catch (e) {
        resolve({ raw: String(stdout).slice(0, 400), error: err ? err.message : "unparsable" });
      }
    });
  });
}

// unity-cli trap 35: `playmode start` right after a domain reload can be ignored
// silently, so wait for an idle Editor and prove Play actually started.
async function startPlay() {
  for (let attempt = 0; attempt < 2; attempt++) {
    await waitFor(async () => {
      const s = await unity(["editor", "status", "--result-only"]);
      return s.status === "ready" && !s.compiling && !s.domainReloadInProgress;
    }, 60000, "idle Editor");
    await sleep(1500);
    await unity(["editor", "set_auto_tick", "--result-only"]);
    await unity(["editor.playmode", "start", "--result-only"], 120);
    try {
      await waitFor(async () => (await unity(["editor", "status", "--result-only"])).playMode === "playing", 20000, "playMode playing");
      return true;
    } catch (err) {
      // -> retry once
    }
  }
  return false;
}

async function phaseB() {
  console.log("\n== Phase B: app on 127.0.0.1:" + PORT_B + " + Unity " + UNITY_PROJECT);
  const status = await unity(["editor", "status", "--result-only"]);
  if (status.playMode !== "stopped") {
    check("B00 Editor reachable and stopped (stop Play first)", false, q(status).slice(0, 200));
    return;
  }
  const scenes = await unity(["scene", "list_open", "--result-only"]);
  const active = Array.isArray(scenes) ? scenes.find((sc) => sc.isActive) : null;
  check("B00 Editor stopped, custom-console-test active", active && active.name === "custom-console-test", active && active.name);
  if (!active || active.name !== "custom-console-test") return;
  const consoleBefore = await unity(["console", "status", "--result-only"]);

  const app = await launchApp({ cdpPort: 9342, cconPort: PORT_B, width: 1280, height: 800 });
  const { cdp } = app;
  const J = (expr, t) => cdp.eval(expr, t);
  const state = () => J("__ccon.state()");
  const tabOf = (st) => st.tabs.find((t) => /advent$/.test(t.title) && t.sub === "Editor");
  let started = false;
  let paused = false;
  try {
    let st = await state();
    check("B01 app listens on " + PORT_B + " (Unity's default)", st.server.listening, q(st.server));
    const editTab = await waitFor(async () => {
      const t = tabOf(await state());
      return t && t.connected ? t : null;
    }, 30000, "Edit-mode Unity connection");
    check("B02 Edit-mode Editor connects by itself (InitializeOnLoad)", true, "session " + editTab.session);

    await unity(["editor.playmode", "set_run_in_background", "--result-only"]);
    started = await startPlay();
    check("B02b Play started", started);
    const playTab = await waitFor(async () => {
      const t = tabOf(await state());
      return t && t.session !== editTab.session ? t : null;
    }, 60000, "Play-mode session");
    check("B03 Play start renews the session (domain reload is off in advent)", playTab.session !== editTab.session);
    const done = await waitFor(() => J("__ccon.entry('ccon.done', " + q(playTab.key) + ")"), 90000, "ccon.done");
    check("B04 every case logged (ccon.done arrived)", done && !done.stale);
    await J("__ccon.activate(" + q(playTab.key) + ")");
    const E = async (label) => J("__ccon.entry(" + q(label) + ")");
    const X = (label, p) => J("__ccon.expand(" + q(label) + ", " + q(p || []) + ")", 60000);
    const I = (label, p, m) => J("__ccon.invoke(" + q(label) + ", " + q(p || []) + ", " + q(m) + ")", 60000);
    const labels = ["mainThread", "day06.board", "day06.blue", "dict", "jagged", "grid2d", "list1m", "linked10k", "linkedlist10k", "v2", "pointStruct", "structSnapshot", "classLive", "enums", "enum.flags", "nulls", "throwing", "statics", "materials.before", "transform", "renderer", "materials.afterLog", "materialProbe", "destroyed.holder", "destroyed.root", "infinite", "enumerator", "mutated", "thread", "stall.before", "stall.after", "ccon.done"];
    const missing = [];
    for (const l of labels) if (!(await E(l))) missing.push(l);
    check("B05 all " + labels.length + " labels arrived", missing.length === 0, missing.join(","));
    const mirrored = (await J("__ccon.entries()")).find((e) => e.label === "Debug.Log" && /CCON_Test: Unity Debug.Log is mirrored/.test(e.text || ""));
    check("B06 Unity's own Debug.Log text is mirrored", !!mirrored, mirrored && mirrored.text);

    // Paused Play = a frozen main thread (same as an unfocused Editor with Run In Background off,
    // or a breakpoint): plain C# must still expand from Unity's socket thread, Unity objects wait.
    await unity(["editor.playmode", "pause", "--result-only"]);
    paused = true;
    await sleep(800);
    const frameAtPause = (await unity(["editor", "status", "--result-only"])).frameCount;
    const tPause = Date.now();
    const flatPaused = await X("day06.board", ["B_flat"]);
    const pausedMs = Date.now() - tPause;
    check("B06b main thread frozen: plain C# object still expands at once", flatPaused.children.length === 2 && pausedMs < 3000, pausedMs + " ms");
    // -> Play paused: the player loop stops, but the Editor main thread still ticks and pumps
    const tUnity = Date.now();
    const trPaused = await X("transform", []);
    const frameLater = (await unity(["editor", "status", "--result-only"])).frameCount;
    check("B06c Play paused: Unity objects still expand (Editor update pumps)", trPaused.children.some((c) => c.name === "position") && frameLater === frameAtPause && Date.now() - tUnity < 5000, "frame " + frameAtPause + " -> " + frameLater + ", " + (Date.now() - tUnity) + " ms");
    await unity(["editor.playmode", "pause", "--result-only"]);
    paused = false;
    const frameRun = await waitFor(async () => {
      const f = (await unity(["editor", "status", "--result-only"])).frameCount;
      return f > frameAtPause ? f : null;
    }, 15000, "frames after unpause");
    check("B06d unpaused: frames advance again", frameRun > frameAtPause, frameAtPause + " -> " + frameRun);

    // Prompt against real Unity: CCON_ComplexObjectTest.CCONIns.* (advent, custom-console scene).
    const cmdList = await waitFor(() => J("__ccon.commands()"), 10000, "Unity command list");
    const hello = await J("__ccon.call('CCON_ComplexObjectTest.CCONIns.CCON_Test_Hello();')");
    const helloRow = await waitFor(() => J("__ccon.entry('> CCON_ComplexObjectTest.CCONIns.CCON_Test_Hello();')"), 10000, "hello row");
    const relog = await J("__ccon.call('CCON_ComplexObjectTest.CCONIns.CCON_Relog()')");
    const relogRow = await waitFor(() => J("__ccon.entry('> CCON_ComplexObjectTest.CCONIns.CCON_Relog()')"), 10000, "relog row");
    check("B06f ClassName.CCONIns.Method() runs on the registered instance", relog.ok && /^re-logging every case from CCON_Test at frame \d+$/.test(relogRow.text || ""), (relogRow.text || "") + " | " + relog.message);
    const cube = await J("__ccon.call('CCON_ComplexObjectTest.CCONIns.CCON_SpawnCube(\"CCON_PromptCube\")')");
    const cubeRow = await waitFor(() => J("__ccon.entry('> CCON_ComplexObjectTest.CCONIns.CCON_SpawnCube(\"CCON_PromptCube\")')"), 10000, "cube row");
    const thrown = await J("__ccon.call('CCON_ComplexObjectTest.CCONIns.CCON_Throw()')");
    check("B06e prompt runs CCONIns methods in Play: string, Unity object, thrown error", cmdList.some((c) => c.name === "CCON_ComplexObjectTest.CCONIns.CCON_Test_Hello") && cmdList.some((c) => c.name === "CCON_ComplexObjectTest.CCONIns.CCON_Relog") && hello.ok && /^Hello from Unity! frame \d+ \(Play\)$/.test(helloRow.text || "") && cube.ok && cubeRow.rootHandle !== null && /CCON_PromptCube/.test(cubeRow.rootPreview) && !thrown.ok && /thrown on purpose/.test(thrown.message), (helloRow.text || "") + " | " + cubeRow.rootPreview + " | " + thrown.message);

    // day-06 Board<Node>: 50+ levels through the cyclic NEIGHBOUR graph with flat memory.
    const boardEntry = await E("day06.board");
    check("B07 Board<Node> preview", boardEntry.rootType === "Board<Node>", boardEntry.rootPreview);
    const statsStart = await J("__ccon.stats()");
    const flat = await X("day06.board", ["B_flat"]);
    check("B08 B_flat (126 nodes) buckets into [0 ... 99] + [100 ... 125]", flat.children.length === 2 && flat.children[1].name === "[100 ... 125]", flat.children.map((c) => c.name).join(","));
    const pathNames = ["B_flat", "[0 ... 99]", "[15]"];
    for (let i = 0; i < 24; i++) pathNames.push("NEIGHBOUR", "[0]");
    const samples = [];
    let sameAsSeen = 0;
    for (let depth = 3; depth <= pathNames.length; depth++) {
      const node = await X("day06.board", pathNames.slice(0, depth));
      if (node.sameAs) sameAsSeen++;
      if (depth % 10 === 1 || depth === pathNames.length) samples.push(await J("__ccon.stats()"));
    }
    const deepest = await X("day06.board", pathNames);
    const statsEnd = await J("__ccon.stats()");
    check("B09 day-06 Board expands " + pathNames.length + " levels deep", deepest.children && deepest.children.some((c) => c.name === "NEIGHBOUR"), deepest.preview);
    check("B10 cycles marked same-as on the way down", sameAsSeen > 0, sameAsSeen + " nodes");
    check("B11 handles bounded by the graph (<= 400)", statsEnd.handles - statsStart.handles <= 400, "handles " + statsStart.handles + " -> " + statsEnd.handles + " (" + samples.map((x) => x.handles).join(" ") + ")");
    const grow = (statsEnd.managedBytes - statsStart.managedBytes) / (1024 * 1024);
    check("B12 managed memory flat (< 32 MB growth)", grow < 32, grow.toFixed(1) + " MB (" + samples.map((x) => (x.managedBytes / 1048576).toFixed(0)).join(" ") + " MB)");
    const copied = await J("__ccon.copy('day06.board', [])");
    check("B13 copy value is bounded (fields, 3 levels)", copied.length < 200000 && copied.includes('"w": 14'), copied.length + " chars");

    const blue = await X("day06.blue", ["[0]"]);
    check("B14 BLUE list of value tuples expands to Item1..Item3", ["Item1", "Item2", "Item3"].every((n) => blue.children.some((c) => c.name === n)) && blue.preview.startsWith("(Node, 0, List<Node>"), blue.preview);

    const alpha = await X("dict", ['"alpha"', "[0]"]);
    check("B15 Dictionary<string, List<int[]>> -> key -> list -> int[]", alpha.preview === "int[3]" && alpha.children[2].preview === "3", alpha.preview);
    check("B16 jagged int[][] preview", (await E("jagged")).rootPreview === "int[3][]");
    const cell = await X("grid2d", ["[2]"]);
    check("B17 2D int[3,4] -> row -> cell", (await E("grid2d")).rootPreview === "int[3,4]" && cell.children[3].preview === "23");

    const t1 = Date.now();
    const leaf = await X("list1m", ["[0 ... 9999]", "[0 ... 99]"]);
    const top = await X("list1m", []);
    check("B18 1,000,000-int list -> 100 buckets -> 100-item chunks", (await E("list1m")).rootCount === 1000000 && top.children.length === 100 && leaf.children.length === 100 && leaf.children[42].preview === "42", (Date.now() - t1) + " ms");

    const chainPath = [];
    for (let i = 0; i < 30; i++) chainPath.push("next");
    const chain = await X("linked10k", chainPath);
    check("B19 10,000-node linked chain walks 30 levels", chain.children.some((c) => c.name === "value" && c.preview === "30"));
    const ll = await I("linkedlist10k", [], "[enumerate]");
    check("B20 LinkedList<int> enumerates 10,000 on click", ll.count === 10000 && !ll.truncated, ll.preview);

    check("B21 struct ToString preview v2 -> (1, 6)", (await E("v2")).rootPreview === "(1, 6)");
    check("B22 custom struct ToString", (await E("pointStruct")).rootPreview === "P(3, 4)");
    const snap = await X("structSnapshot", []);
    const live = await X("classLive", []);
    check("B23 struct = snapshot, class = live reference", snap.children.find((c) => c.name === "x").preview === "1" && live.children.find((c) => c.name === "x").preview === "99");
    const enums = await X("enums", []);
    check("B24 enum and [Flags] previews", enums.children.find((c) => c.name === "day").preview === "CconWeekday.wednesday" && enums.children.find((c) => c.name === "perms").preview === "CconPerms.read | CconPerms.write" && (await E("enum.flags")).rootPreview === "CconPerms.read | CconPerms.write");
    const nulls = await X("nulls", []);
    check("B25 null fields", nulls.children.length === 4 && nulls.children.every((c) => c.preview === "null" && !c.hasChildren), nulls.children.map((c) => c.preview).join(","));
    check("B26 destroyed GameObject logged -> null (destroyed)", (await E("destroyed.root")).rootPreview === "null (destroyed)");
    const holder = await X("destroyed.holder", []);
    check("B27 field pointing at a destroyed object -> null (destroyed)", holder.children[0].preview === "null (destroyed)");

    const tr = await X("transform", []);
    check("B28 Transform: getters listed, not run", (await E("transform")).rootUnity && tr.children.some((c) => c.name === "position" && c.kind === "getter" && !c.evaluated));
    const position = await I("transform", [], "position");
    check("B29 invoke Transform.position", /^\(-?\d+\.\d+, -?\d+\.\d+, -?\d+\.\d+\)$/.test(position.preview), position.preview);
    // -> each probe read is a fresh getter call in Unity (Resources.FindObjectsOfTypeAll<Material>().Length)
    const probe = async () => parseInt((await J("__ccon.reinvoke('materialProbe', [], 'Count')", 60000)).preview, 10);
    const before = parseInt((await E("materials.before")).rootPreview, 10);
    const afterLog = parseInt((await E("materials.afterLog")).rootPreview, 10);
    const probe1 = await probe();
    const mr = await X("renderer", []);
    const matRow = mr.children.find((c) => c.name === "material");
    const probe2 = await probe();
    const mat = await I("renderer", [], "material");
    const probe3 = await probe();
    check("B31 logging + expanding MeshRenderer instantiates no Material", before === afterLog && probe1 === probe2 && matRow && matRow.kind === "getter" && !matRow.evaluated, "before " + before + " afterLog " + afterLog + " probe " + probe1 + " -> " + probe2);
    check("B32 invoking .material instantiates exactly one", probe3 === probe2 + 1 && /\(Instance\)/.test(mat.preview), probe2 + " -> " + probe3 + " " + mat.preview);
    // -> ping last: selecting the cube makes the Inspector build its own preview materials
    const ping = await J("__ccon.ping('transform', [])");
    check("B30 ping selects the object in the Editor", ping && ping.ok && ping.message === "selected CCON_Cube", ping && ping.message);

    const boom = await I("throwing", [], "Boom");
    check("B33 throwing property -> error row", boom.error && boom.error.startsWith("InvalidOperationException: boom from the CCON test"), boom.error);
    const t2 = Date.now();
    const inf = await I("infinite", [], "[enumerate]");
    check("B34 infinite yield generator capped at 10,000", inf.truncated && inf.count === 10000, (Date.now() - t2) + " ms " + inf.preview);
    const routine = await X("enumerator", []);
    const state1 = routine.children.find((c) => c.name === "state");
    check("B35 IEnumerator never enumerated (no [enumerate], state 0, compiler names readable)", !routine.children.some((c) => c.name === "[enumerate]") && state1 && state1.preview === "0" && (await E("enumerator")).rootPreview.startsWith("Routine() iterator"), state1 && state1.preview + " " + (await E("enumerator")).rootPreview);
    const st2 = await X("statics", ["[static]"]);
    check("B36 [static] group", st2.children.some((c) => c.name === "staticCounter" && c.preview === "42"));
    const mutated = await X("mutated", []);
    check("B37 list mutated after logging: preview (3), expand shows 5 (live)", (await E("mutated")).rootPreview === "List<int>(3)" && mutated.children.length === 5);
    const mainThread = parseInt((await E("mainThread")).rootPreview, 10);
    const worker = await E("thread");
    check("B38 background-thread log arrives with its own thread id", worker.thread !== mainThread, "main " + mainThread + " worker " + worker.thread);
    const sb = await E("stall.before");
    const sa = await E("stall.after");
    check("B39 log before a 3 s main-thread stall arrives during the stall", sa.recvAt - sb.recvAt >= 2500, "arrived " + (sa.recvAt - sb.recvAt) + " ms before the stall ended");

    // Stop Play -> new session -> stale; then a real domain reload; then a fresh Play.
    await unity(["editor.playmode", "stop", "--result-only"], 120);
    started = false;
    const stopTab = await waitFor(async () => {
      const t = tabOf(await state());
      return t && t.session !== playTab.session && t.connected ? t : null;
    }, 30000, "session after Play stop");
    const staleBoard = await E("day06.board");
    const staleTry = await X("dict", ['"gamma"']);
    check("B40 Play stop: entries stale, expand refused", staleBoard.stale && staleTry.error && staleTry.error.startsWith("stale"), staleTry.error);
    const keptRows = await X("day06.board", ["B_flat"]);
    check("B41 stale rows fetched earlier stay readable", keptRows.children.length === 2);
    const reload = await unity(["script", "eval", "--", "--code", 'UnityEditor.EditorUtility.RequestScriptReload(); return "reload requested";'], 120);
    const reloadTab = await waitFor(async () => {
      const t = tabOf(await state());
      return t && t.session !== stopTab.session && t.connected ? t : null;
    }, 90000, "reconnect after domain reload");
    check("B42 domain reload: reconnects with a new session, same tab", (await state()).tabs.filter((t) => /advent$/.test(t.title)).length === 1, q(reload).slice(0, 120));
    started = await startPlay();
    check("B42b second Play started after the reload", started);
    const replay = await waitFor(async () => {
      const all = await J("__ccon.entries(" + q(reloadTab.key) + ")");
      const d = all.filter((e) => e.label === "ccon.done" && !e.stale);
      return d.length ? d[d.length - 1] : null;
    }, 90000, "ccon.done of the second Play");
    const tr2 = await E("transform");
    check("B43b second Play: Transform root is expandable", tr2.rootHandle !== null && !tr2.stale, "handle " + tr2.rootHandle);
    const again = await X("day06.board", []);
    check("B43 second Play: fresh entries expand", replay && again.children && again.children.some((c) => c.name === "B_flat") && !(await E("day06.board")).stale);
    await screenshot(cdp, path.join(SHOTS, "phase-b.png"));
    await unity(["editor.playmode", "stop", "--result-only"], 120);
    started = false;
    await sleep(1500);
    const consoleAfter = await unity(["console", "status", "--result-only"]);
    const errBefore = consoleBefore.groundTruth ? consoleBefore.groundTruth.consoleErrors : -1;
    const errAfter = consoleAfter.groundTruth ? consoleAfter.groundTruth.consoleErrors : -1;
    check("B44 Unity console: 0 errors after the run", errAfter === 0 && errBefore === 0, "before " + errBefore + " after " + errAfter);
    check("B45 zero app console errors", app.errors.length === 0, app.errors.join(" | "));
  } finally {
    if (paused) await unity(["editor.playmode", "pause", "--result-only"]);
    if (started) await unity(["editor.playmode", "stop", "--result-only"], 120);
    await unity(["editor.playmode", "set_run_in_background", "--", "--enabled", "false"]);
    await unity(["editor", "set_auto_tick", "--", "--enabled", "false"]);
    cdp.close();
    kill(app.proc);
  }
}

// Phase C: the windowless viewer an agent uses -- driven only through tools/ccon-query.js.
const PORT_C = 47396;
const CONTROL_C = 47397;
function query(...args) {
  return queryAt(CONTROL_C, ...args);
}

function queryAt(controlPort, ...args) {
  return new Promise((resolve) => {
    const env = Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: "1" });
    execFile(process.execPath, [path.join(APP_DIR, "tools", "ccon-query.js"), ...args, "--control-port", String(controlPort)], { env, timeout: 40000 }, (err, stdout) => {
      let value = null;
      try {
        value = JSON.parse(stdout);
      } catch (e) {
        value = { error: "unparsable: " + String(stdout).slice(0, 200) };
      }
      resolve({ code: err ? err.code || 1 : 0, value });
    });
  });
}

async function phaseC() {
  console.log("\n== Phase C: headless viewer + ccon-query.js on 127.0.0.1:" + PORT_C + " (control " + CONTROL_C + ")");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ccon-headless-"));
  const logPath = path.join(dir, "run.jsonl");
  const env = Object.assign({}, process.env);
  delete env.ELECTRON_RUN_AS_NODE;
  const exe = path.join(APP_DIR, "node_modules", "electron", "dist", "electron.exe");
  const proc = spawn(exe, [APP_DIR, "--headless", "--ccon-port=" + PORT_C, "--ccon-control=" + CONTROL_C, "--ccon-data=" + dir, "--ccon-log=" + logPath], { env, stdio: "ignore" });
  let exited = false;
  proc.on("exit", () => {
    exited = true;
  });
  const fake = new FakeUnity({ port: PORT_C, project: "U:/Projects/HeadlessGame" });
  try {
    const up = await waitFor(async () => {
      const r = await query("status");
      return r.code === 0 && r.value.listening ? r.value : null;
    }, 20000, "headless viewer");
    check("C01 headless viewer listens (no window)", up.port === PORT_C && up.controlPort === CONTROL_C, JSON.stringify(up).slice(0, 120));
    await fake.connect();
    const sp = sampleSpecs();
    fake.log(sp.board, "day06.board");
    fake.log(sp.transform, "transform");
    fake.log("plain text line", "Debug.Log");
    const st = await waitFor(async () => {
      const r = await query("status");
      return r.value.entries >= 3 ? r.value : null;
    }, 5000, "entries");
    check("C02 status lists the Unity connection", st.connections.length === 1 && st.connections[0].project === "U:/Projects/HeadlessGame", JSON.stringify(st.connections));
    const list = await query("entries", "--label", "day06.board");
    check("C03 entries --label returns a bounded summary", list.code === 0 && list.value.total === 1 && list.value.entries[0].hasChildren && /^Board/.test(list.value.entries[0].type), JSON.stringify(list.value).slice(0, 160));
    const flat = await query("expand", "day06.board", "B_flat");
    check("C04 expand one level", flat.code === 0 && flat.value.total === 6 && flat.value.items[0].name === "[0]", JSON.stringify(flat.value).slice(0, 160));
    // One label per loop iteration: "#<entryId>" reaches an older one; entries carry the snapshot note.
    fake.log({ type: "Iter", preview: "Iter {n: 1}", fields: () => [["n", 1]] }, "iter");
    fake.log({ type: "Iter", preview: "Iter {n: 2}", fields: () => [["n", 2]] }, "iter", "log", "", "snapshot, 2 objects");
    await waitFor(async () => (await query("entries", "--label", "iter")).value.total === 2, 5000, "iter entries");
    const iters = (await query("entries", "--label", "iter")).value.entries;
    const older = await query("expand", "#" + iters[0].entryId);
    const newest = await query("expand", "iter");
    check("C04b expand #<entryId> reaches an older entry of a repeated label; entries show snap", older.code === 0 && older.value.items[0].preview === "1" && newest.value.items[0].preview === "2" && iters[1].snap === "snapshot, 2 objects" && iters[0].snap === undefined, JSON.stringify(older.value).slice(0, 120));
    const stopRes = await query("stop");
    await waitFor(() => (fake.received.some((r) => r.op === "stop") ? true : null), 3000, "Q stop reaches Unity");
    check("C04c Q stop reaches Unity and answers at once", stopRes.code === 0 && stopRes.value.ok === true, JSON.stringify(stopRes.value));
    const deep = await query("expand", "day06.board", "B_flat", "[0]", "NEIGHBOUR", "[0]", "NEIGHBOUR");
    check("C05 expand walks a cyclic path step by step", deep.code === 0 && deep.value.path.length === 6 && deep.value.items.length === 2, JSON.stringify(deep.value).slice(0, 160));
    const wrong = await query("expand", "day06.board", "nope");
    check("C06 a wrong step fails with the items it could have been", wrong.code !== 0 && /has no item \"nope\"; items: w, h, m/.test(wrong.value.error), wrong.value.error);
    const getter = await query("expand", "transform", "position");
    const pos = await query("invoke", "transform", "position");
    check("C07 getters are never run by expand, only by invoke", getter.code !== 0 && /is a getter: use invoke/.test(getter.value.error) && pos.code === 0 && pos.value.item.preview === "(1.50, 0.00, -2.25)", pos.value.item && pos.value.item.preview);
    const cmds = await query("commands");
    const called = await query("call", "Game.CCONIns.Add(2, 3)");
    check("C08 commands + call: result row returned with the status", cmds.value.items.length === 2 && called.code === 0 && called.value.ok && called.value.result.preview === "5" && called.value.result.label === "> Game.CCONIns.Add(2, 3)", JSON.stringify(called.value).slice(0, 160));
    const outFile = path.join(dir, "board-full.json");
    const fullRes = await query("copy", "day06.board", "--full", "--out", outFile);
    const fileText = fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8") : "";
    check("C08b copy --full --out writes the whole value to a file, answers with a summary", fullRes.code === 0 && fullRes.value.full && fullRes.value.note === "complete" && fullRes.value.chars === fileText.length && /BULK/.test(fileText) && !fullRes.value.text && fullRes.value.head.length <= 400, JSON.stringify(fullRes.value).slice(0, 160));
    // Two Editors (two projects) at once: never a silent pick; --project routes.
    const second = await new FakeUnity({ port: PORT_C, project: "U:/Projects/SecondGame" }).connect();
    second.log(sp.board, "day06.board");
    await waitFor(async () => (await query("entries", "--label", "day06.board")).value.total === 2, 5000, "second project entry");
    const both = (await query("entries", "--label", "day06.board")).value.entries.map((e) => e.project);
    const ambiguous = await query("expand", "day06.board");
    const routed = await query("expand", "day06.board", "B_flat", "--project", "SecondGame");
    const callAmbiguous = await query("call", "Game.CCONIns.Add(1, 1)");
    const callRouted = await query("call", "Game.CCONIns.Add(1, 1)", "--project", "HeadlessGame");
    check("C08c two projects: entries name their project; unqualified expand/call refused; --project routes", both.join(",") === "U:/Projects/HeadlessGame,U:/Projects/SecondGame" && ambiguous.code !== 0 && /2 projects: .* -- add --project/.test(ambiguous.value.error) && routed.code === 0 && routed.value.total === 6 && callAmbiguous.code !== 0 && /2 connected projects/.test(callAmbiguous.value.error) && callRouted.code === 0 && callRouted.value.result.preview === "2", ambiguous.value.error + " | " + callAmbiguous.value.error);
    second.close();
    await waitFor(async () => (await query("status")).value.connections.filter((c) => c.connected).length === 1, 5000, "second gone");
    const since = list.value.entries[0].entryId;
    setTimeout(() => fake.log("done!", "late.label"), 600);
    const waited = await query("wait", "late.label", "--since", String(since), "--timeout", "5000");
    check("C09 wait blocks until the labelled entry arrives", waited.code === 0 && waited.value.preview === "done!", JSON.stringify(waited.value).slice(0, 120));
    const lines = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    check("C10 JSONL log: one parseable line per event", lines.some((l) => l.t === "hello") && lines.filter((l) => l.t === "log").length >= 5, lines.length + " lines");
    fake.close();
    await waitFor(async () => (await query("status")).value.connections[0].connected === false, 5000, "disconnect");
    const stale = await query("expand", "day06.board", "B_flat");
    check("C11 entries of a gone Unity are stale, refused clearly", stale.code !== 0 && /stale/.test(stale.value.error), stale.value.error);
    await query("quit");
    await waitFor(async () => exited, 8000, "headless exit");
    check("C12 quit stops the headless viewer", exited);
  } finally {
    fake.close();
    if (!exited) kill(proc);
  }
}

async function main() {
  const t0 = Date.now();
  try {
    if (PHASE === "a" || PHASE === "all") await phaseA();
    if ((PHASE === "b" || PHASE === "all") && UNITY_PROJECT) await phaseB();
    if (PHASE === "c" || PHASE === "a" || PHASE === "all") await phaseC();
  } catch (err) {
    check("harness ran to the end", false, err.stack || err.message);
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log("\n" + (failed === 0 ? "ALL PASS" : failed + " FAILED") + " (" + results.length + " checks, " + ((Date.now() - t0) / 1000).toFixed(1) + " s)");
  process.exitCode = failed === 0 ? 0 : 1;
}

main();
