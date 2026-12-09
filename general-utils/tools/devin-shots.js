/* --------------------------------------------------------------
   tools/devin-shots.js -- drive the real app over CDP through every
   state of the Devin Sessions module and photograph it. NOT shipped.

     node tools/devin-shots.js --db <sessions.db|folder> [--tag pass1]
          [--port 9341] [--width 1320] [--height 860] [--zoom 0]
          [--out <dir>] [--only 03,06]

   Runs the app on its own temp profile (--user-data-dir), so the
   user's settings, history and window bounds are never touched.
   Writes <out>/<tag>/*.png plus report.json; `pass` is false if the
   renderer logged a single console error / exception or a step's
   assertion failed. Windows node (global fetch + WebSocket).
   -------------------------------------------------------------- */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const APP_DIR = path.resolve(__dirname, '..');
const ELECTRON = path.join(APP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : def;
}
const DB = arg('db', '\\\\wsl$\\Ubuntu-26\\home\\dev\\.local\\share\\devin\\cli\\sessions.db');
const TAG = arg('tag', 'pass');
const PORT = Number(arg('port', '9341'));
const WIDTH = Number(arg('width', '1320'));
const HEIGHT = Number(arg('height', '860'));
const ZOOM = Number(arg('zoom', '0'));
const OUT = path.join(arg('out', path.join(os.tmpdir(), 'gu-devin-shots')), TAG);
const ONLY = arg('only', '') ? new Set(arg('only', '').split(',').map((s) => s.trim())) : null;
const REQUEST_ID = '5e73e1f0-87f7-4e7a-aa3f-e94f596f40a2';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.listeners = [];
  }
  async open() {
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = reject;
    });
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const l of this.listeners) l(msg);
      }
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CDP timeout: ' + method));
      }, 180000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(fn) { this.listeners.push(fn); }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'gu-devin-profile-'));
  // Even an EMPTY ELECTRON_RUN_AS_NODE makes electron.exe start as plain
  // Node, so the variable must be removed, not blanked.
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(ELECTRON, ['.', '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile], {
    cwd: APP_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  let processLog = '';
  child.stdout.on('data', (d) => { processLog += d; });
  child.stderr.on('data', (d) => { processLog += d; });

  const report = { tag: TAG, db: DB, width: WIDTH, height: HEIGHT, zoom: ZOOM, shots: [], errors: [], asserts: [], pass: false };
  let cdp = null;
  let browser = null;
  try {
    let target = null;
    for (let i = 0; i < 100 && !target; i++) {
      await sleep(250);
      try {
        const list = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json();
        target = list.find((t) => t.type === 'page' && /index\.html/.test(t.url));
      } catch (_) {}
    }
    if (!target) throw new Error('app did not start (no CDP page target)');
    cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.open();
    const version = await (await fetch('http://127.0.0.1:' + PORT + '/json/version')).json();
    browser = new CDP(version.webSocketDebuggerUrl);
    await browser.open();
    cdp.on((msg) => {
      if (msg.method === 'Runtime.exceptionThrown') {
        report.errors.push('exception: ' + (msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
      } else if (msg.method === 'Runtime.consoleAPICalled' && (msg.params.type === 'error' || msg.params.type === 'assert')) {
        report.errors.push('console.' + msg.params.type + ': ' + msg.params.args.map((a) => a.value ?? a.description).join(' '));
      } else if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
        report.errors.push('log: ' + msg.params.entry.text + (msg.params.entry.url ? ' @ ' + msg.params.entry.url : ''));
      }
    });
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Page.enable');

    // Electron's CDP has no Browser.setWindowBounds; an exact CSS viewport
    // is what the layout checks need anyway.
    const viewport = (width, height) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await viewport(WIDTH, HEIGHT);

    const evaluate = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error('eval failed: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) + '\n  in: ' + expression.slice(0, 160));
      return r.result.value;
    };
    const waitFor = async (expression, timeoutMs = 120000, label = expression) => {
      const t0 = Date.now();
      while (Date.now() - t0 < timeoutMs) {
        if (await evaluate(expression)) return Date.now() - t0;
        await sleep(150);
      }
      throw new Error('timed out waiting for ' + label);
    };
    const assert = (label, ok, detail) => {
      report.asserts.push({ label, ok: !!ok, detail });
      console.log((ok ? 'ok   ' : 'FAIL ') + label + (detail !== undefined ? '  -- ' + detail : ''));
    };
    const shot = async (name, note) => {
      if (ONLY && !ONLY.has(name.slice(0, 2))) return;
      await sleep(250);
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const file = path.join(OUT, name + '.png');
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      report.shots.push({ name, file, note });
      console.log('shot ' + name + (note ? '  (' + note + ')' : ''));
    };
    const noOverflow = async (label) => {
      const r = await evaluate('(() => { const vw = document.documentElement.clientWidth; const bad = [...document.querySelectorAll("#panel-devin, #devin-detail-pane, #devin-list-pane, #control-deck, #video-meta-strip, #sb > .sp")].filter(e => e.offsetParent !== null && e.getBoundingClientRect().right > vw + 1).map(e => e.id || e.className + ":" + e.textContent.trim().slice(0, 16)); const meta = document.getElementById("meta-url").getBoundingClientRect(); const chips = document.getElementById("meta-chips").getBoundingClientRect(); const overlap = meta.width > 0 && chips.width > 0 && meta.right > chips.left + 1 && meta.top < chips.bottom && chips.top < meta.bottom; return { bad, overlap }; })()');
      assert('nothing runs off the window at ' + label, r.bad.length === 0, r.bad.join(', ') || 'ok');
      assert('path link and chips do not overlap at ' + label, !r.overlap);
    };
    const click = (selector) => evaluate('(() => { const el = document.querySelector(' + JSON.stringify(selector) + '); if (!el) return false; el.click(); return true; })()');

    await waitFor('typeof selectUtility === "function" && document.readyState === "complete"', 30000, 'renderer ready');
    if (ZOOM) await evaluate('applyZoom(' + ZOOM + '); true');

    // 00 hub with MODULE #04
    await evaluate('showHub(); true');
    const hub = await evaluate('[...document.querySelectorAll("#landing .util-item-tag")].map(e => e.textContent)');
    assert('hub lists MODULE #04', hub.includes('MODULE #04'), hub.join(', '));
    assert('sidebar lists 4 utilities', (await evaluate('document.getElementById("util-count").textContent')) === '4 active');
    await shot('00-hub', 'Utility Hub with the new module card');

    // 01 empty state
    await evaluate('selectUtility("devin-sessions"); true');
    assert('active utility is devin-sessions', (await evaluate('activeUtilId')) === 'devin-sessions');
    await shot('01-devin-empty', 'quick start / drop zone');

    // 02 opening (copy progress)
    await evaluate('doDevinOpen(' + JSON.stringify(DB) + '); true');
    await sleep(1200);
    await shot('02-devin-opening', 'opening (with a warm cache this is nearly instant)');
    const openMs = await waitFor('!!(devin.summary && devin.detail)', 240000, 'database open + first session');
    assert('database opened and first session shown', true, openMs + ' ms');
    assert('session count', (await evaluate('devin.sessions.length')) > 0, await evaluate('devin.sessions.length'));
    report.copy = await evaluate('devin.summary.copy');
    console.log('copy   ' + JSON.stringify(report.copy));
    await shot('03-devin-loaded', 'table + newest session');

    // 04 zircon-fennel
    await evaluate('selectDevinSession("zircon-fennel"); true');
    await waitFor('devin.detail && devin.detail.session.id === "zircon-fennel"', 30000, 'zircon-fennel');
    const acuText = await evaluate('document.getElementById("devin-kv").textContent');
    assert('zircon-fennel header shows ACUs 18.199', /18\.199/.test(acuText));
    await shot('04-zircon-detail', 'detail header + conversation');
    await click('#btn-devin-details');
    await shot('04b-details-grid', 'Show details: the full key/value grid');
    await click('#btn-devin-details');

    // 05 expanded tool call + result
    await evaluate('(() => { const c = document.querySelector("#devin-convo .r-assistant .dv-fold-btn"); const r = document.querySelector("#devin-convo .r-tool .dv-fold-btn"); c && c.click(); r && r.click(); const f = document.querySelector("#devin-convo .dv-fold.open"); if (f) f.closest(".dv-msg").scrollIntoView({block: "start"}); return true; })()');
    await shot('05-tool-expanded', 'a tool call and its result expanded');

    // 06 request_id search
    await evaluate('searchInput.value = ' + JSON.stringify(REQUEST_ID) + '; searchInput.dispatchEvent(new Event("input")); true');
    await sleep(700);
    await shot('06a-searching', 'request_id search in progress (table panel: progress + cancel)');
    await waitFor('devin.find && !devin.find.pending && devin.detail && devin.detail.session.id === "zircon-fennel" && !!document.querySelector(".dv-hit")', 60000, 'request_id hit');
    assert('request_id finds zircon-fennel and highlights the message', true, await evaluate('statusMsg.textContent'));
    await shot('06-request-id', 'filter by request_id -> highlighted message');

    // 07 thinking + system on
    await evaluate('searchInput.value = ""; searchInput.dispatchEvent(new Event("input")); true');
    await click('.devin-opt[data-opt="includeThinking"]');
    await click('.devin-opt[data-opt="includeSystem"]');
    await evaluate('devinDetailScroll.scrollTop = 0; true');
    await sleep(300);
    await shot('07-thinking-system', 'Thinking and System toggles on');
    for (let i = 0; i < 3; i++) { await evaluate('(() => { const t = document.querySelector(".dv-fold-think"); if (t) t.closest(".dv-msg").scrollIntoView({block: "start"}); return true; })()'); await sleep(120); }
    await shot('07b-thinking-visible', 'a thinking block, open');
    await click('.devin-opt[data-opt="includeThinking"]');
    await click('.devin-opt[data-opt="includeSystem"]');

    // 08 all branches on a session that mostly lives off the main chain
    await click('.devin-opt[data-opt="allBranches"]');
    await evaluate('selectDevinSession("mighty-step"); true');
    await waitFor('devin.detail && devin.detail.session.id === "mighty-step" && Array.isArray(devin.detail.branches)', 60000, 'mighty-step with branches');
    for (let i = 0; i < 3; i++) { await evaluate('(() => { const b = document.querySelector(".dv-branch"); if (b) { b.scrollIntoView({block: "start"}); devinDetailScroll.scrollTop -= 8; } return true; })()'); await sleep(120); }
    assert('branches rendered', (await evaluate('document.querySelectorAll(".dv-branch").length')) > 0, await evaluate('document.querySelectorAll(".dv-branch").length'));
    await shot('08-all-branches', 'mighty-step side branches');
    await click('.devin-opt[data-opt="allBranches"]');
    await waitFor('devin.detail && devin.detail.session.id === "mighty-step" && !devin.detail.branches', 60000, 'mighty-step main only');
    await evaluate('devinDetailScroll.scrollTop = 0; true');
    await shot('09-branch-note', 'main chain only -> note pointing at All Branches');

    // 10 sort by ACUs
    await click('th[data-sort="acu"]');
    await evaluate('devinTableWrap.scrollTop = 0; true');
    const firstAcu = await evaluate('devin.rows[0] && devin.rows[0].acu');
    const maxAcu = await evaluate('Math.max(...devin.sessions.map(s => s.acu || 0))');
    assert('ACU sort descending', firstAcu === maxAcu, firstAcu);
    await shot('10-sorted-acu', 'table sorted by ACUs');
    await click('th[data-sort="lastActivityAt"]'); // new key -> newest first

    // 11 text filter
    await evaluate('searchInput.value = "vehicle"; searchInput.dispatchEvent(new Event("input")); true');
    await shot('11-filter-text', 'text filter');
    await evaluate('searchInput.value = ""; searchInput.dispatchEvent(new Event("input")); true');

    // 12 narrow window (the user's 1067 px)
    await viewport(1067, 760);
    await sleep(500);
    await evaluate('selectDevinSession("zircon-fennel"); true');
    await waitFor('devin.detail && devin.detail.session.id === "zircon-fennel"', 30000);
    const rowsWrap = await evaluate('(() => { const r = document.getElementById("devin-input-row").getBoundingClientRect(); return r.height; })()');
    if (!ZOOM) assert('deck input row stays one line at 1067 px', rowsWrap < 40, rowsWrap + ' px');
    await noOverflow('1067 px');
    await shot('12-narrow-1067', '1067 x 760 window');

    // 13 zoomed in
    await evaluate('applyZoom(1); true');
    await sleep(400);
    await noOverflow('1067 px at 120%');
    await shot('13-zoom-120', 'Ctrl+= (120%)');
    await evaluate('applyZoom(' + ZOOM + '); true');
    await viewport(WIDTH, HEIGHT);

    // 14 sidebar collapsed, wide reading
    await evaluate('btnSidebar.click(); true');
    await sleep(300);
    await shot('14-sidebar-collapsed', 'Ctrl+B: sidebar collapsed');
    await evaluate('btnSidebar.click(); true');

    // 15 another utility still works after visiting devin
    await evaluate('selectUtility("yt-transcript"); true');
    const tabsVisible = await evaluate('getComputedStyle(document.getElementById("tabs")).display !== "none" && !document.getElementById("panel-devin").classList.contains("on")');
    assert('switching back restores the transcript workspace', tabsVisible);
    await shot('15-back-to-yt', 'YT transcript after leaving devin');
    await evaluate('selectUtility("devin-sessions"); true');
  } catch (err) {
    report.errors.push('harness: ' + err.message);
    console.error('harness error:', err.message);
  } finally {
    try { if (browser) await Promise.race([browser.send('Browser.close'), sleep(5000)]); } catch (_) {}
    for (const c of [cdp, browser]) { try { if (c) { for (const p of c.pending.values()) clearTimeout(p.timer); c.ws.close(); } } catch (_) {} }
    for (let i = 0; i < 40 && child.exitCode === null; i++) await sleep(250);
    if (child.exitCode === null) {
      try { execFileSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }); } catch (_) {}
    }
    const tempRoot = path.join(APP_DIR, 'cache', 'devin-sessions');
    // Throw-away copies must be gone; the cache stays, but its lock must be released.
    const names = fs.existsSync(tempRoot) ? fs.readdirSync(tempRoot) : [];
    // A lock held by ANOTHER live app instance (e.g. the user's own build) is legitimate.
    const staleLock = (n) => {
      const f = path.join(tempRoot, n, 'lock');
      if (!fs.existsSync(f)) return false;
      const pid = Number(fs.readFileSync(f, 'utf8'));
      try { process.kill(pid, 0); return pid === child.pid; } catch (_) { return true; }
    };
    const leftovers = names.filter((n) => /^copy-/.test(n) && n.endsWith('-' + child.pid)).concat(names.filter((n) => /^cache-/.test(n) && staleLock(n)).map((n) => n + '/lock'));
    report.asserts.push({ label: 'no temp copy or cache lock left after quit', ok: leftovers.length === 0, detail: leftovers.join(', ') });
    console.log((leftovers.length === 0 ? 'ok   ' : 'FAIL ') + 'no temp copy or cache lock left after quit' + (leftovers.length ? ' -- ' + leftovers.join(', ') : ''));
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch (_) {}
    report.processLog = processLog.split(/\r?\n/).filter(Boolean).slice(-40);
    report.pass = report.errors.length === 0 && report.asserts.every((a) => a.ok);
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
    console.log('\nerrors: ' + report.errors.length + (report.errors.length ? '\n  ' + report.errors.join('\n  ') : ''));
    console.log('shots: ' + OUT);
    console.log(report.pass ? 'PASS' : 'FAIL');
    process.exitCode = report.pass ? 0 : 1;
  }
}

main();
