'use strict';

const { app, BrowserWindow, ipcMain } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
ipcMain.on('get-theme', event => {
    event.returnValue = JSON.parse(fs.readFileSync(path.join(root, 'theme.json'), 'utf8'));
});
const bundleSource = {
    source: 'bundle',
    sourceId: 'visual-audit-bundle',
    readOnly: true,
    name: 'game-design-bundle.txt',
    path: 'C:\\projects\\game-design-bundle.txt',
    sourceKind: 'file',
    entries: [
        { source: 'bundle', sourceId: 'visual-audit-bundle', readOnly: true, entryId: 'entry:0', name: 'Combat.md', path: null, relPath: 'Design/Combat.md', dir: 'Design', size: 64, occurrence: 1, duplicate: false, safeToUnpack: true, isMeta: false },
        { source: 'bundle', sourceId: 'visual-audit-bundle', readOnly: true, entryId: 'entry:1', name: '__PACK_META__', path: null, relPath: '__PACK_META__', dir: '', size: 32, occurrence: 1, duplicate: false, safeToUnpack: true, isMeta: true },
    ],
    metadata: { sourceFilename: 'game-design-bundle.txt', packedFileCount: 1, characterCount: 96, actualCharacterCount: 180, packedAt: '2026-08-21 21:00:00' },
    warnings: [],
    collisionHelp: 'Literal delimiter lines are interpreted as entries.',
};
ipcMain.handle('pick-packed-file', () => bundleSource);
ipcMain.handle('read-packed-entry', (_event, _sourceId, entryId) => entryId === 'entry:0' ? '# Combat Design\n\n## Core Loop\n\nAttack, evade, collect, improve.' : 'files: 1\nchars: 96');
ipcMain.handle('close-packed-file', () => true);

async function capture(window, name) {
    await new Promise(resolve => setTimeout(resolve, 500));
    const image = await window.webContents.capturePage();
    fs.writeFileSync(path.join(__dirname, name), image.toPNG());
}

app.whenReady().then(async () => {
    const window = new BrowserWindow({
        show: false,
        width: 1400,
        height: 900,
        backgroundColor: '#0c0f17',
        webPreferences: {
            preload: path.join(root, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true,
        },
    });
    await window.loadFile(path.join(root, 'index.html'));
    await capture(window, 'landing.png');
    await window.webContents.executeJavaScript("document.getElementById('btn-open-bundle').click()");
    await capture(window, 'bundle-dialog.png');
    await window.webContents.executeJavaScript("document.getElementById('bundle-browse-file').click()");
    await new Promise(resolve => setTimeout(resolve, 700));
    await window.webContents.executeJavaScript("document.getElementById('btn-extract-bundle').click(); const dialog = document.getElementById('extract-bundle-dialog'); if (!dialog.classList.contains('show')) { document.getElementById('unpack-command-input').value = 'C:\\\\projects\\\\game-design-bundle.txt'; document.getElementById('unpack-command-output').value = 'C:\\\\projects\\\\game-design'; document.getElementById('unpack-command-ignore').value = 'node_modules/, *.bak'; window.UnpackViewer.showExtractDialog({ getActiveSource: () => ({ source: 'bundle', sourceKind: 'file', path: 'C:\\\\projects\\\\game-design-bundle.txt', name: 'game-design-bundle.txt' }), toast: () => {} }); }");
    await capture(window, 'extract-dialog.png');
    await window.webContents.executeJavaScript("document.getElementById('extract-dialog-close').click(); document.getElementById('logo').click(); document.getElementById('land-ta').value = '# Combat System\\n\\n## Core Loop\\n\\nExplore, fight, collect resources, and improve the ship.\\n\\n> [!TIP] Prototype movement before building content.\\n\\n### Player Controller\\n\\n- [x] Basic movement\\n- [ ] Dash cooldown\\n- [ ] Controller rumble\\n\\n```js\\nfunction updatePlayer(deltaTime) {\\n    velocity.x += input.x * acceleration * deltaTime;\\n}\\n```\\n\\n| System | Status | Owner |\\n|---|---|---|\\n| Movement | Ready | Pavan |\\n| Combat | Prototype | Pavan |'; document.getElementById('btn-go').click(); document.querySelector('[data-tab=\"preview\"]').click();");
    await capture(window, 'preview.png');
    window.destroy();
    app.quit();
}).catch(error => {
    console.error(error);
    app.exit(1);
});
