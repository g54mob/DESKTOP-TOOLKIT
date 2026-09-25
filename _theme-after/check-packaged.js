'use strict';
const { Cdp, killTree, waitForTargets, sleep } = require('../_theme-baseline/cdp');
const { spawn } = require('child_process');
const EXE = 'U:\\DESKTOP-TOOLKIT\\asset-viewer\\dist\\win-unpacked\\AssetViewer.exe';
const UD = 'U:\\DESKTOP-TOOLKIT\\_theme-after\\ud-av-packaged';
const PORT = 9512;

async function main() {
  const proc = spawn(EXE, ['--remote-debugging-port=' + PORT, '--user-data-dir=' + UD],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  let exited = false; proc.on('exit', (c) => { exited = true; console.log('self-exit code:', c); });
  const errors = [];
  try {
    const targets = await waitForTargets(PORT, (ts) => ts.some((t) => t.url.endsWith('index.html')), 40000);
    const page = await Cdp.open(targets.find((t) => t.url.endsWith('index.html')).webSocketDebuggerUrl);
    await page.send('Runtime.enable');
    page.on('Runtime.consoleAPICalled', (p) => { if (p.type === 'error') errors.push(JSON.stringify(p.args)); });
    page.on('Runtime.exceptionThrown', (p) => errors.push(JSON.stringify(p.exceptionDetails)));
    await sleep(3500);
    const r = await page.eval(`JSON.stringify((() => {
      const logo = document.querySelector('#titlebar img');
      const cs = getComputedStyle(document.body);
      return {
        accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
        logoW: logo ? logo.naturalWidth : -1,
        bodyCursor: cs.cursor,
        fontFamily: cs.fontFamily.slice(0, 30),
      };
    })())`);
    const d = JSON.parse(r);
    console.log('computed --accent:', d.accent);
    console.log('logo naturalWidth:', d.logoW);
    console.log('body cursor:', d.bodyCursor.slice(0, 90));
    console.log('fontFamily:', d.fontFamily);
    // Does the cursor PNG itself decode?
    const cursorOk = await page.eval(`(async () => {
      const img = new Image();
      img.src = 'assets/cursor-default.png';
      await img.decode();
      return img.naturalWidth;
    })()`, true);
    console.log('cursor-default.png naturalWidth:', cursorOk);
    console.log('page errors:', errors.length ? errors.join(' | ') : 'none');
  } finally {
    killTree(proc.pid); await sleep(400);
    console.log('killed, exited:', exited);
  }
}
main().catch((e) => { console.error('DRIVER-ERROR', e); process.exitCode = 1; });
