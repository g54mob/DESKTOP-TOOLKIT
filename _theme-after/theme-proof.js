'use strict';
const { Cdp, killTree, waitForTargets, sleep } = require('../_theme-baseline/cdp');
const { spawn } = require('child_process');
const fs = require('fs');
const APP = 'U:\\DESKTOP-TOOLKIT\\asset-viewer';
const THEME = APP + '\\theme.json';
const ORIG = 'U:\\DESKTOP-TOOLKIT\\_theme-after\\theme.json.orig';
const ELECTRON = APP + '\\node_modules\\electron\\dist\\electron.exe';
const UD = 'U:\\DESKTOP-TOOLKIT\\_theme-after\\ud-av';
const PORT = 9511;
const { PNG } = require(APP + '\\node_modules\\pngjs');

async function main() {
  const orig = fs.readFileSync(THEME);
  fs.writeFileSync(ORIG, orig);
  const theme = JSON.parse(orig.toString('utf8'));
  theme.dark['--accent'] = '#00ff00';
  theme.dark['--wire'] = '#00ff00';
  fs.writeFileSync(THEME, JSON.stringify(theme, null, 2) + '\n');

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
    await sleep(2500);
    const r = await page.eval(`JSON.stringify((() => {
      const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
      const tb = getComputedStyle(document.getElementById('titlebar')).backgroundColor;
      const onBtn = getComputedStyle(document.querySelector('#toolbar2 button.tb.on')).color;
      return { accent, tb, onBtn };
    })())`);
    const d = JSON.parse(r);
    console.log('computed --accent:', d.accent);
    console.log('titlebar bg:', d.tb);
    console.log('.on button text:', d.onBtn);

    // Wire mode on a real mesh: the viewport wires must come out #00ff00.
    await page.eval(`(async () => { await window.__assetViewer.openSamples();
      await window.__assetViewer.select('.Generator Gear.glb');
      window.__assetViewer.setMode('wire'); })()`, true);
    await sleep(3000);
    const shot = await page.send('Page.captureScreenshot', { format: 'png' });
    const png = PNG.sync.read(Buffer.from(shot.data, 'base64'));
    fs.writeFileSync('U:\\DESKTOP-TOOLKIT\\_theme-after\\wire-green.png', PNG.sync.write(png));
    let green = 0, sample = null;
    for (let i = 0; i < png.data.length; i += 4) {
      const r8 = png.data[i], g8 = png.data[i + 1], b8 = png.data[i + 2];
      if (g8 > 180 && r8 < 60 && b8 < 60) { green++; if (!sample) sample = [r8, g8, b8]; }
    }
    console.log('pure-green wire pixels on canvas:', green, 'sample:', JSON.stringify(sample));
    console.log('page errors:', errors.length ? errors.join(' | ') : 'none');
  } finally {
    killTree(proc.pid); await sleep(400);
    fs.writeFileSync(THEME, orig);
    console.log('theme.json restored:', fs.readFileSync(THEME).equals(orig) ? 'BYTE-IDENTICAL' : 'MISMATCH!');
    console.log('exited:', exited);
  }
}
main().catch((e) => { console.error('DRIVER-ERROR', e); process.exitCode = 1; });
