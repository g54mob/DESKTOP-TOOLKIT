'use strict';
const { Cdp, killTree, waitForTargets, sleep } = require('../_theme-baseline/cdp');
const { spawn } = require('child_process');
const fs = require('fs');
const APP = 'U:\\DESKTOP-TOOLKIT\\asset-viewer';
const ELECTRON = APP + '\\node_modules\\electron\\dist\\electron.exe';
const UD = 'U:\\DESKTOP-TOOLKIT\\_theme-after\\ud-av';
const PORT = 9510;

async function main() {
  const proc = spawn(ELECTRON, [APP, '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  let exited = false; proc.on('exit', () => { exited = true; });
  const errors = [];
  try {
    const targets = await waitForTargets(PORT, (ts) => ts.some((t) => t.url.endsWith('index.html')), 30000);
    const page = await Cdp.open(targets.find((t) => t.url.endsWith('index.html')).webSocketDebuggerUrl);
    await page.send('Runtime.enable');
    await page.send('Page.enable');
    page.on('Runtime.consoleAPICalled', (p) => { if (p.type === 'error') errors.push(JSON.stringify(p.args)); });
    page.on('Runtime.exceptionThrown', (p) => errors.push(JSON.stringify(p.exceptionDetails)));
    await page.send('Emulation.setDeviceMetricsOverride', { width: 1067, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(1500);
    const r = await page.eval(`JSON.stringify((() => {
      const tb2 = document.getElementById('toolbar2');
      const spring = tb2.querySelector('.spring');
      const btn = tb2.querySelector('button.tb');
      const cs = getComputedStyle(document.body);
      const oneRow = tb2.offsetHeight <= btn.offsetHeight + 14; // padding + slack
      return {
        tb2Height: tb2.offsetHeight,
        tbHeight: document.getElementById('toolbar').offsetHeight,
        btnHeight: btn.offsetHeight,
        springWidth: spring.offsetWidth,
        oneRow,
        fontFamily: cs.fontFamily.slice(0, 40),
        bodyCursor: cs.cursor,
        accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
        titleBg: getComputedStyle(document.getElementById('titlebar')).background,
      };
    })())`);
    const d = JSON.parse(r);
    console.log('toolbar2 height:', d.tb2Height, '(toolbar:', d.tbHeight + ', btn:', d.btnHeight + ')', '| one row:', d.oneRow);
    console.log('spring width:', d.springWidth);
    console.log('body fontFamily:', d.fontFamily);
    console.log('body cursor:', d.bodyCursor.slice(0, 90));
    console.log('--accent computed:', d.accent);
    console.log('titlebar background:', d.titleBg.slice(0, 80));
    const cursors = ['default','pointer','text','resize','grab','grabbing','copy','wait','blocked','help'];
    const missing = cursors.filter((n) => !fs.existsSync(APP + '\\\\assets\\\\cursor-' + n + '.png'));
    console.log('cursor files missing:', missing.length ? missing.join(',') : 'none (10/10 present)');
    console.log('page errors:', errors.length ? errors.join(' | ') : 'none');
  } finally {
    killTree(proc.pid); await sleep(400);
    console.log('exited:', exited);
  }
}
main().catch((e) => { console.error('DRIVER-ERROR', e); process.exitCode = 1; });
