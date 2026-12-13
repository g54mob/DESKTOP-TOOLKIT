// tools/shoot.js -- review screenshots of every UI state, fed by fake Unity.
// Writes shots/<tag>/*.png plus report.json ({pass, errors, shots}); pass is
// false on a single console error. Run on the Windows side:
//   ELECTRON_RUN_AS_NODE=1 WSLENV=ELECTRON_RUN_AS_NODE node_modules/electron/dist/electron.exe \
//     tools/shoot.js --tag <pass> [--width 1280 --height 800] [--scale 1.5] [--port 47393] [--cdp 9343]

"use strict";

const fs = require("fs");
const path = require("path");
const { launchApp, sleep, click, hover, kill, screenshot, setScale, APP_DIR } = require("./cdp.js");
const { FakeUnity, sampleSpecs } = require("./fake-unity.js");

function arg(name, def) {
  const i = process.argv.indexOf("--" + name);
  return i > 0 ? process.argv[i + 1] : def;
}

const TAG = arg("tag", "review");
const WIDTH = parseInt(arg("width", "1280"), 10);
const HEIGHT = parseInt(arg("height", "800"), 10);
const SCALE = parseFloat(arg("scale", "1"));
const PORT = parseInt(arg("port", "47393"), 10);
const CDP = parseInt(arg("cdp", "9343"), 10);
const OUT = path.join(APP_DIR, "shots", TAG);

const unityStack = (line) =>
  "SPACE_ADVENT.CCON_ComplexObjectTest:LogDay06 () (at Assets/Advent/custom-console/CCON_ComplexObjectTest.cs:" + line + ")\n" +
  "SPACE_ADVENT.CCON_ComplexObjectTest/<STIMULATE>d__4:MoveNext () (at Assets/Advent/custom-console/CCON_ComplexObjectTest.cs:42)\n" +
  "UnityEngine.SetupCoroutine:InvokeMoveNext (System.Collections.IEnumerator, intptr)\n";

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const app = await launchApp({ cdpPort: CDP, cconPort: PORT, width: WIDTH, height: HEIGHT });
  const { cdp } = app;
  const J = (e) => cdp.eval(e, 60000);
  const shots = [];
  const shot = async (name, note) => {
    await sleep(250);
    await screenshot(cdp, path.join(OUT, name + ".png"));
    shots.push({ name, note });
    console.log("  shot " + name + " -- " + note);
  };
  const fakes = [];
  try {
    if (SCALE !== 1) {
      // -> reload so srcset picks the asset drawn for this scale (an upscaled 1x bitmap looks jagged)
      await setScale(cdp, WIDTH, HEIGHT, SCALE);
      await cdp.send("Page.reload", { ignoreCache: true });
      for (let i = 0; i < 50; i++) {
        await sleep(100);
        if (await J("!!window.__ccon && document.readyState === 'complete'").catch(() => false)) break;
      }
    }
    await shot("00-empty", "first launch, no Unity yet");
    await J("__ccon.setFilter('', {log:true, warn:true, error:true})");

    const fake = await new FakeUnity({ port: PORT, project: "U:/WORKSPACE/Unity3D-Projects/@CHALLENGE/advent" }).connect();
    fakes.push(fake);
    const s = sampleSpecs();
    fake.log("CCON_Test: Unity Debug.Log is mirrored (viewer connected: True)", "Debug.Log", "log", "UnityEngine.Debug:Log (object)\n" + unityStack(30));
    fake.log("<color=orange>[C.Safe] Loop id: \"bfs\" at GetPath() line:57</color> exceeded <b>1000</b> iterations <color=lime>(rich text)</color> <u>underline</u> <s>strike</s> <color=#a0b12c><i>hex italic</i></color>", "Debug.Log", "log", "UnityEngine.Debug:Log (object)\n" + unityStack(31));
    fake.log(s.board, "day06.board", "log", unityStack(68));
    fake.log(s.dict, "dict", "log", unityStack(95));
    fake.log(s.big, "list1m", "log", unityStack(101));
    fake.log(s.transform, "transform", "log", unityStack(133));
    fake.log(s.thrower, "throwing", "log", unityStack(123));
    fake.log(s.statics, "statics", "log", unityStack(124));
    fake.log("Material count rose from 90 to 91 after invoking renderer.material", "materials", "warn", unityStack(140));
    fake.log("NullReferenceException: Object reference not set to an instance of an object\n  at Spawner.Update ()", "Debug.LogException", "error", "Spawner:Update () (at Assets/Scripts/Spawner.cs:57)\n");
    for (let i = 0; i < 40; i++) fake.log("tick " + i + "  dt=0.0166  enemies=" + (12 + (i % 5)), "Debug.Log", "log", "GameLoop:Update () (at Assets/Scripts/GameLoop.cs:" + (20 + (i % 9)) + ")\n");
    fake.log("about to stall the main thread for 3000 ms", "stall.before", "warn", unityStack(50));
    fake.log("main thread resumed", "stall.after", "log", unityStack(52));
    await sleep(700);
    await shot("01-overview", "one connected Editor tab, mixed levels, follow on");

    await J("__ccon.setFollow(false)");
    await J("__ccon.expand('day06.board', ['B_flat','[0]','NEIGHBOUR','[0]','NEIGHBOUR'])");
    await J("__ccon.expand('day06.board', ['B_flat','[0]','pos'])");
    let idx = await J("__ccon.rowIndex('day06.board')");
    await J("__ccon.scrollToRow(" + (idx + 4) + ")");
    await J("__ccon.favourite('day06.board')");
    await shot("02-tree-cycle", "Board<Node> expanded through NEIGHBOUR; the cycle back reads 'same as'");

    await J("__ccon.invoke('transform', [], 'position')");
    await J("__ccon.expand('transform', ['position'])");
    await J("__ccon.invoke('throwing', [], 'Boom')");
    await J("__ccon.expand('statics', ['[static]'])");
    idx = await J("__ccon.rowIndex('transform')");
    const tr = await J("__ccon.scrollToRow(" + idx + ")");
    await hover(cdp, tr.x + 400, tr.y + 10);
    await shot("03-getters", "Transform getters: position invoked, others still (...); throwing getter as error; [static] group; ping on hover");

    await J("__ccon.expand('list1m', ['[0 ... 9999]','[0 ... 99]'])");
    idx = await J("__ccon.rowIndex('list1m')");
    await J("__ccon.scrollToRow(" + (idx + 1) + ")");
    await shot("04-chunks", "List<int>(1000000): 100 buckets -> 100 chunks -> items");

    const dictIdx = await J("__ccon.rowIndex('dict')");
    await J("__ccon.scrollToRow(" + dictIdx + ")");
    await J("__ccon.expand('dict', ['\"alpha\"','[0]'])");
    const rect = await J("__ccon.scrollToRow(" + dictIdx + ")");
    await click(cdp, rect.nm.x, rect.nm.y, "right");
    await shot("05-context-menu", "dictionary expanded, right-click menu (copy value, ping, stack)");
    await J("__ccon.hideFloating()");

    const boardRow = await J("__ccon.rowIndex('day06.board')");
    const br = await J("__ccon.scrollToRow(" + boardRow + ")");
    const src = await J("(() => { const r = [...document.querySelectorAll('.row')].find(x => +x.dataset.idx === " + boardRow + "); const s = r.querySelector('.src'); const b = s.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()");
    await click(cdp, src.x, src.y);
    await J("__ccon.scrollToRow(" + boardRow + ")");
    await shot("06-stack", "stack trace opened from the source link (" + br.y + ")");

    await J("__ccon.setFilter('tick 1', null)");
    await shot("07-filter", "text filter 'tick 1'");
    await J("__ccon.setFilter('', {log:false, warn:true, error:true})");
    await shot("08-levels", "logs hidden: warnings and errors only");
    await J("__ccon.setFilter('', {log:true, warn:true, error:true})");

    const fake2 = await new FakeUnity({ port: PORT, project: "U:/Builds/advent-dev", isEditor: false, platform: "WindowsPlayer" }).connect();
    fakes.push(fake2);
    fake2.log("Development player connected", "Debug.Log", "log", "");
    fake.newSession();
    fake.log(s.board, "day06.board (after domain reload)", "log", unityStack(68));
    await sleep(500);
    await J("__ccon.setFollow(true)");
    await shot("09-tabs-stale", "second instance tab + domain reload: older entries stale, new ones live");

    await J("__ccon.openSettings()");
    await shot("10-settings", "settings popover (port)");
    await J("__ccon.hideFloating()");
    await J("__ccon.saveSession()");
    await J("__ccon.openLoad()");
    await sleep(300);
    await shot("11-load", "saved sessions popover");
    await J("__ccon.hideFloating()");
    const st = await J("__ccon.state()");
    const sessions = await J("__ccon.listSessions()");
    await J("__ccon.loadSession(" + JSON.stringify(sessions[0].name) + ")");
    await shot("12-saved-tab", "a loaded session: read-only tab, expanded rows restored");

    await J("__ccon.activate(" + JSON.stringify(st.tabs[1].key) + ")");
    for (let i = 0; i < 100000; i++) {
      fake2.log("bulk row " + i + "  value=" + ((i * 7919) % 10007), "Debug.Log", i % 50 === 0 ? "warn" : i % 97 === 0 ? "error" : "log", "");
      if (i % 5000 === 4999) await sleep(5);
    }
    await sleep(3000);
    await shot("13-100k", "100,000 rows in the player tab, follow on");
    await J("__ccon.activate(" + JSON.stringify(st.tabs[0].key) + ")");
    await J("__ccon.setFollow(false)");
    idx = await J("__ccon.rowIndex('day06.board')");
    await J("__ccon.scrollToRow(" + idx + ")");
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
    await shot("14-keyboard", "keyboard selection (arrow keys)");
  } finally {
    for (const f of fakes) f.close();
    const report = { tag: TAG, width: WIDTH, height: HEIGHT, scale: SCALE, pass: app.errors.length === 0, errors: app.errors, shots };
    fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify(report, null, 2));
    console.log((report.pass ? "PASS" : "FAIL") + "  " + shots.length + " shots -> " + OUT + (app.errors.length ? "\n  errors: " + app.errors.join(" | ") : ""));
    cdp.close();
    kill(app.proc);
  }
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exitCode = 1;
});
