'use strict';
const { Cdp, killTree, sleep, browserWs, waitForTargets } = require('./cdp');
const { spawn } = require('child_process');
const fs = require('fs');

const APP = 'U:\\DESKTOP-TOOLKIT\\markdown-viewer';
const ELECTRON = APP + '\\node_modules\\electron\\dist\\electron.exe';
const UD = 'U:\\DESKTOP-TOOLKIT\\_theme-baseline\\ud-mdv';
const OUT = 'U:\\DESKTOP-TOOLKIT\\_theme-baseline\\markdown-viewer';
const PORT = 9410;
const errors = [];

async function shot(page, name) {
  const cap = await page.send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(OUT + '\\' + name, Buffer.from(cap.data, 'base64'));
  console.log('shot', name);
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const proc = spawn(ELECTRON, [APP, '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  let exited = false; proc.on('exit', () => { exited = true; });
  let errTail = '';
  proc.stderr.on('data', (d) => { errTail = (errTail + d).slice(-4000); });
  try {
    const targets = await waitForTargets(PORT, (ts) => ts.some((t) => t.url.endsWith('index.html')), 30000);
    const page = await Cdp.open(targets.find((t) => t.url.endsWith('index.html')).webSocketDebuggerUrl);
    await page.send('Runtime.enable');
    await page.send('Log.enable');
    await page.send('Page.enable');
    const textOf = (a) => (a || []).map((x) => x.value !== undefined ? String(x.value) : x.description || x.type).join(' ');
    page.on('Runtime.consoleAPICalled', (p) => { if (p.type === 'error') errors.push('console: ' + textOf(p.args)); });
    page.on('Runtime.exceptionThrown', (p) => {
      const d = p.exceptionDetails || {};
      errors.push('exception: ' + ((d.exception && d.exception.description) || d.text || 'unknown'));
    });
    page.on('Log.entryAdded', (p) => { const e = p.entry || {}; if (e.level === 'error') errors.push('log: ' + e.text); });

    // viewport ~1067x800: Browser.setWindowBounds is not in this Electron's
    // CDP surface, so emulate the metrics instead (layout + PNG are the view)
    await page.send('Emulation.setDeviceMetricsOverride',
      { width: 1067, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(1400);
    console.log('window', JSON.stringify(await page.eval('JSON.stringify({w:innerWidth,h:innerHeight})')));

    await shot(page, '00-start-landing.png');

    // (d) the Open Markdown Source dialog (folder picker front-end + history)
    await page.eval("document.getElementById('btn-open-folder').click(); 'ok'");
    await sleep(600);
    await shot(page, '01-source-dialog.png');
    await page.eval("document.getElementById('markdown-dialog-close').click(); 'ok'");
    await sleep(300);

    // (e) folder view: open the app's own folder the way a user does --
    // sidebar-dir input + Enter -> openFolderByPath
    await page.eval(`(() => {
      const d = document.getElementById('sidebar-dir');
      d.value = 'U:\\\\DESKTOP-TOOLKIT\\\\markdown-viewer';
      d.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return 'dir enter dispatched';
    })()`);
    // wait until the tree populates (watchFolder + scan are async)
    let tree = 0;
    for (let i = 0; i < 40; i++) {
      await sleep(500);
      tree = await page.eval("document.querySelectorAll('#file-sidebar .file-item').length");
      if (tree > 0) break;
    }
    console.log('file items in sidebar:', tree);
    await page.eval("typeof expandAllFolders === 'function' ? (expandAllFolders(), 'expanded') : 'n/a'").catch(() => {});
    await sleep(600);
    await shot(page, '02-folder-open.png');

    // (b) sample.md open in Preview
    const opened = await page.eval(`(() => {
      const items = [...document.querySelectorAll('#file-sidebar .file-item')];
      const it = items.find((el) => (el.querySelector('.fi-name')||{}).textContent === 'sample.md');
      if (!it) return null;
      it.click();
      return 'clicked';
    })()`);
    console.log('sample.md click:', opened);
    await sleep(1200);
    await page.eval("document.querySelector('.t-btn[data-tab=preview]').click(); 'ok'").catch(() => {});
    await sleep(800);
    await shot(page, '03-sample-md-preview.png');

    // (c) split and raw
    await page.eval("document.querySelector('.t-btn[data-tab=split]').click(); 'ok'").catch(() => {});
    await sleep(600);
    await shot(page, '04-sample-md-split.png');
    await page.eval("document.querySelector('.t-btn[data-tab=raw]').click(); 'ok'").catch(() => {});
    await sleep(600);
    await shot(page, '05-sample-md-raw.png');

    console.log('console/log errors:', errors.length ? JSON.stringify(errors, null, 1) : 'none');
  } finally {
    killTree(proc.pid);
    await sleep(600);
    if (errTail.trim()) console.log('STDERR-TAIL\n' + errTail.split('\n').slice(-8).join('\n'));
    console.log('exited:', exited);
  }
}
main().catch((e) => { console.error('DRIVER-ERROR', e); process.exitCode = 1; });
