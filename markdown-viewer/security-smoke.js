'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'markdown-viewer-security-'));
app.setPath('userData', userData);

ipcMain.on('get-theme', event => {
    event.returnValue = JSON.parse(fs.readFileSync(path.join(__dirname, 'theme.json'), 'utf8'));
});

let packedReads = 0;
let packedUrlOpens = 0;
let packedPathOpens = 0;
let packedPasteOpens = 0;
let folderReads = 0;
let extractCalls = 0;
const scanProfiles = [];
let inPlaceSaves = 0;
let saveCopies = 0;
const packedSource = {
    source: 'bundle',
    sourceId: 'bundle-test',
    readOnly: true,
    name: 'fixture.txt',
    path: 'C:\\fixture.txt',
    sourceKind: 'file',
    entries: [
        { source: 'bundle', sourceId: 'bundle-test', readOnly: true, entryId: 'entry:0', name: 'one.md', path: null, relPath: 'docs/one.md', dir: 'docs', size: 5, occurrence: 1, duplicate: false, safeToUnpack: true },
        { source: 'bundle', sourceId: 'bundle-test', readOnly: true, entryId: 'entry:1', name: 'two.js', path: null, relPath: 'src/two.js', dir: 'src', size: 8, occurrence: 1, duplicate: false, safeToUnpack: true },
        { source: 'bundle', sourceId: 'bundle-test', readOnly: true, entryId: 'entry:2', name: '__PACK_META__', path: null, relPath: '__PACK_META__', dir: '', size: 64, occurrence: 1, duplicate: false, safeToUnpack: true, isMeta: true },
    ],
    metadata: { sourceFilename: 'fixture.txt', packedFileCount: 2, characterCount: 13, actualCharacterCount: 100, packedAt: '2026-aug-21 12:00:00' },
    warnings: [],
    collisionHelp: 'Literal delimiter lines are interpreted as entries.',
};
ipcMain.handle('pick-packed-file', () => packedSource);
ipcMain.handle('open-packed-url', () => { packedUrlOpens++; return { ...packedSource, sourceKind: 'url', path: 'https://example.com/fixture.txt', name: 'remote.txt' }; });
ipcMain.handle('open-packed-file', () => { packedPathOpens++; return packedSource; });
ipcMain.handle('open-packed-content', () => { packedPasteOpens++; return { ...packedSource, sourceKind: 'paste', path: 'Pasted content', name: 'pasted-bundle.txt' }; });
ipcMain.handle('extract-packed-bundle', () => { extractCalls++; return { outputDir: 'C:\\output', written: 3, overwritten: 0, skipped: 0, canceled: false }; });
ipcMain.handle('read-packed-entry', (_event, _sourceId, entryId) => {
    packedReads++;
    if (entryId === 'entry:0') return '# One';
    if (entryId === 'entry:1') return 'const x = 1;';
    return 'files: 2\nchars: 13\npacked_at: 2026-aug-21 12:00:00';
});
ipcMain.handle('save-file', () => { inPlaceSaves++; return true; });
ipcMain.handle('save-file-as', () => { saveCopies++; return null; });
ipcMain.handle('pick-folder', () => ({ source: 'folder', sourceId: 'folder-test', readOnly: false, name: 'notes', path: 'C:\\notes' }));
ipcMain.handle('scan-dir', (_event, _sourceId, _relDir, profile) => {
    scanProfiles.push(profile);
    const markdownFiles = [
        { source: 'folder', sourceId: 'folder-test', readOnly: false, entryId: 'folder-entry-1', name: 'note.md', path: 'C:\\notes\\note.md', relPath: 'note.md', dir: '', size: 6, mtime: 1 },
        { source: 'folder', sourceId: 'folder-test', readOnly: false, entryId: 'folder-entry-2', name: 'other.md', path: 'C:\\notes\\other.md', relPath: 'other.md', dir: '', size: 7, mtime: 1 },
    ];
    const codeFiles = [
        { source: 'folder', sourceId: 'folder-test', readOnly: false, entryId: 'folder-entry-3', name: 'one.cs', path: 'C:\\notes\\one.cs', relPath: 'one.cs', dir: '', size: 10, mtime: 1 },
        { source: 'folder', sourceId: 'folder-test', readOnly: false, entryId: 'folder-entry-4', name: 'two.cs', path: 'C:\\notes\\two.cs', relPath: 'two.cs', dir: '', size: 10, mtime: 1 },
    ];
    return profile === 'markdown' ? markdownFiles : [...markdownFiles, ...codeFiles];
});
ipcMain.handle('read-file', (_event, entryId) => {
    folderReads++;
    if (entryId === 'folder-entry-1') return '# Note';
    if (entryId === 'folder-entry-2') return '# Other';
    return entryId === 'folder-entry-3' ? 'class One {}' : 'class Two {}';
});
ipcMain.handle('watch-dir', () => true);

app.whenReady().then(async () => {
    let navigationBlocked = false;
    let popupBlocked = false;
    const window = new BrowserWindow({
        show: false,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true,
        },
    });
    window.webContents.on('console-message', (_event, _level, message) => console.log('[renderer] ' + message));
    window.webContents.on('will-navigate', event => { navigationBlocked = true; event.preventDefault(); });
    window.webContents.setWindowOpenHandler(() => { popupBlocked = true; return { action: 'deny' }; });
    await window.loadFile(path.join(__dirname, 'index.html'));
    const malicious = [
        '# Unsafe',
        '<script>window.__executed = true</script>',
        '<img src="x" onerror="window.__executed = true">',
        '<a id="bad-js" href="javascript:window.__executed=true">bad</a>',
        '<a id="bad-data" href="data:text/html,bad">data</a>',
        '<img id="bad-file" src="file:///C:/Windows/win.ini">',
        '<div onclick="window.__executed=true">event</div>',
        '',
        '## Repeat',
        '## Repeat',
        '1. [ ] Ordered task',
        '* [ ] Split task',
        '```mermaid',
        'graph TD; A-->B',
        '```',
    ].join('\n');
    const result = await window.webContents.executeJavaScript(`
        (async () => {
            document.getElementById('btn-open-folder').click();
            const combinedMarkdownMenuVisible = document.getElementById('markdown-source-dialog').classList.contains('show')
                && document.getElementById('markdown-custom-panel').getClientRects().length === 1
                && document.getElementById('markdown-folder-panel').getClientRects().length === 1;
            document.getElementById('land-ta').value = ${JSON.stringify(malicious)};
            document.getElementById('land-ta').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
            await new Promise(resolve => setTimeout(resolve, 500));
            const preview = document.getElementById('prev-body');
            const splitPreview = document.getElementById('split-prev-body');
            const splitTasks = [...splitPreview.querySelectorAll('.task-cb')];
            splitTasks[1]?.click();
            const headingIds = [...preview.querySelectorAll('h2')].map(heading => heading.id);
            const resizeHandle = document.getElementById('sidebar-resize');
            resizeHandle.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 260 }));
            const resizeCursor = getComputedStyle(document.body).cursor;
            document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
            return {
                requireType: typeof window.require,
                combinedMarkdownMenuVisible,
                editorRemovedFromHome: !document.getElementById('landing').contains(document.getElementById('land-card')),
                markdownDialogClosed: !document.getElementById('markdown-source-dialog').classList.contains('show'),
                processType: typeof window.process,
                executed: window.__executed === true,
                scripts: preview.querySelectorAll('script').length,
                eventAttrs: preview.querySelectorAll('[onerror],[onclick],[onload]').length,
                javascriptUrls: preview.querySelectorAll('[href^="javascript:"],[src^="javascript:"]').length,
                dataLinks: preview.querySelectorAll('a[href^="data:"]').length,
                fileImages: preview.querySelectorAll('img[src^="file:"]').length,
                uniqueHeadingIds: new Set(headingIds).size === headingIds.length,
                splitTaskUpdated: document.getElementById('raw-editor').value.includes('* [x] Split task'),
                orderedTaskPreserved: document.getElementById('raw-editor').value.includes('1. [ ] Ordered task'),
                splitTaskCount: splitPreview.querySelectorAll('.task-cb').length,
                taskSource: document.getElementById('raw-editor').value,
                splitMermaidRendered: splitPreview.querySelectorAll('.mermaid-wrap svg').length === 1,
                splitMermaidText: splitPreview.querySelector('.mermaid-wrap')?.textContent || '',
                defaultCursor: getComputedStyle(document.body).cursor,
                pointerCursor: getComputedStyle(document.getElementById('btn-go')).cursor,
                textCursor: getComputedStyle(document.getElementById('land-ta')).cursor,
                resizeCursor,
                widthSliderCursor: getComputedStyle(document.getElementById('prev-width-slider')).cursor,
                fontSliderCursor: getComputedStyle(document.getElementById('font-size-slider')).cursor,
                widthThumbCursor: getComputedStyle(document.getElementById('prev-width-slider'), '::-webkit-slider-thumb').cursor,
                fontThumbCursor: getComputedStyle(document.getElementById('font-size-slider'), '::-webkit-slider-thumb').cursor,
                bridgeKeys: Object.keys(window.electronAPI).sort(),
            };
        })()
    `, true);
    const bundleResult = await window.webContents.executeJavaScript(`
        (async () => {
            window.confirm = () => true;
            const wait = () => new Promise(resolve => setTimeout(resolve, 150));
            document.getElementById('logo').click();
            await new Promise(resolve => setTimeout(resolve, 50));
            document.getElementById('btn-open-bundle').click();
            const clipboard = new DataTransfer();
            clipboard.setData('text/plain', '<!-- ==== FILE: leak.md ==== -->\\n# Leak\\n');
            document.getElementById('bundle-paste-content').dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true }));
            const pasteLeak = document.getElementById('workspace').classList.contains('active');
            document.getElementById('bundle-paste-content').value = '<!-- ==== FILE: one.md ==== -->\\n# One\\n';
            document.getElementById('bundle-open-paste').click();
            const busyCursor = getComputedStyle(document.body).cursor;
            await wait();
            document.getElementById('btn-change-bundle').click();
            document.getElementById('bundle-url-input').value = 'https://example.com/fixture.txt';
            document.getElementById('bundle-open-url').click();
            await wait();
            document.getElementById('btn-change-bundle').click();
            document.getElementById('bundle-path-input').value = 'C:\\\\fixture.txt';
            document.getElementById('bundle-open-path').click();
            await wait();
            document.getElementById('btn-change-bundle').click();
            document.getElementById('bundle-browse-file').click();
            await wait();
            const bundleItems = [...document.querySelectorAll('.file-item.bundle-entry')];
            if (bundleItems.length !== 3) return { error: document.getElementById('toast').textContent, entries: bundleItems.length };
            bundleItems[1].click();
            await new Promise(resolve => setTimeout(resolve, 100));
            bundleItems[0].click();
            await new Promise(resolve => setTimeout(resolve, 100));
            bundleItems[2].click();
            await new Promise(resolve => setTimeout(resolve, 100));
            const grabCursor = getComputedStyle(document.querySelector('.ftab')).cursor;
            const blockedCursor = getComputedStyle(document.getElementById('btn-code-preview')).cursor;
            const extractPointerCursor = getComputedStyle(document.getElementById('btn-extract-bundle')).cursor;
            const readonlyTextCursor = getComputedStyle(document.getElementById('raw-editor')).cursor;
            document.getElementById('raw-editor').dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }));
            await new Promise(resolve => setTimeout(resolve, 100));
            document.getElementById('btn-extract-bundle').click();
            document.getElementById('unpack-command-output').value = 'C:\\\\output';
            document.getElementById('unpack-command-ignore').value = '*.bak';
            document.getElementById('unpack-command-ignore').dispatchEvent(new Event('input', { bubbles: true }));
            document.getElementById('toggle-pack-command').click();
            const unpackCommand = document.getElementById('unpack-command-preview').textContent;
            const packCommand = document.getElementById('pack-command-preview').textContent;
            document.getElementById('extract-choose-folder').click();
            await new Promise(resolve => setTimeout(resolve, 100));
            const extractStatus = document.getElementById('extract-bundle-status').textContent;
            document.getElementById('extract-dialog-close').click();
            document.getElementById('logo').click();
            document.getElementById('history-tab-bundles').click();
            const bundleHistoryCount = document.querySelectorAll('#recent-bundles-list .rf-card .rf-name').length;
            const historyStyle = getComputedStyle(document.getElementById('history-tab-bundles'));
            const bundleIcon = new Image();
            const pinIcon = new Image();
            bundleIcon.src = 'assets/bundle.png';
            pinIcon.src = 'assets/pin.png';
            await Promise.all([bundleIcon.decode(), pinIcon.decode()]);
            return {
                readOnly: document.getElementById('raw-editor').readOnly,
                filenameReadOnly: document.getElementById('fname-display').readOnly,
                badgeVisible: document.getElementById('source-badge').classList.contains('show'),
                source: document.getElementById('sb-source').textContent,
                pasteLeak,
                entries: document.querySelectorAll('.file-item.bundle-entry').length,
                metaLast: bundleItems[2].classList.contains('meta-entry') && bundleItems[2].textContent.includes('__PACK_META__'),
                metaContent: document.getElementById('raw-editor').value,
                meta: document.getElementById('bundle-meta').textContent,
                unpackCommand,
                packCommand,
                extractStatus,
                bundleHistoryCount,
                bundleHistoryActive: document.getElementById('recent-bundles-list').classList.contains('active'),
                bundleHistoryHeight: document.getElementById('recent-bundles-list').getBoundingClientRect().height,
                historyTabPadding: [historyStyle.paddingTop, historyStyle.paddingRight],
                bundleIconSize: [bundleIcon.naturalWidth, bundleIcon.naturalHeight],
                pinIconSize: [pinIcon.naturalWidth, pinIcon.naturalHeight],
                busyCursor,
                grabCursor,
                blockedCursor,
                extractPointerCursor,
                readonlyTextCursor,
            };
        })()
    `, true);
    if (Object.hasOwn(bundleResult, 'error')) throw new Error('Bundle UI failed: ' + bundleResult.error + ' (' + bundleResult.entries + ' entries)');
    const bundleInPlaceSaves = inPlaceSaves;
    const bundleSaveCopies = saveCopies;
    const folderResult = await window.webContents.executeJavaScript(`
        (async () => {
            document.getElementById('btn-open-folder').click();
            const folderOptionVisible = document.getElementById('markdown-folder-panel').getClientRects().length === 1;
            const folderActionRect = document.getElementById('markdown-folder-drop').getBoundingClientRect();
            const folderPanelRect = document.getElementById('markdown-folder-panel').getBoundingClientRect();
            document.getElementById('markdown-folder-drop').click();
            await new Promise(resolve => setTimeout(resolve, 150));
            const folderItems = [...document.querySelectorAll('.file-item:not(.bundle-entry)')];
            const editor = document.getElementById('raw-editor');
            document.querySelector('.t-btn[data-tab="raw"]').click();
            editor.value = '# Auto-saved';
            editor.dispatchEvent(new Event('input', { bubbles: true }));
            folderItems[1].click();
            await new Promise(resolve => setTimeout(resolve, 3300));
            const markdownInheritedRaw = document.getElementById('panel-raw').classList.contains('on');
            folderItems[0].click();
            await new Promise(resolve => setTimeout(resolve, 100));
            const autoSavedClean = !document.querySelector('.ftab.active').classList.contains('dirty');
            document.getElementById('btn-code-preview').click();
            await new Promise(resolve => setTimeout(resolve, 100));
            const clickFile = name => [...document.querySelectorAll('.file-item:not(.bundle-entry)')].find(item => item.textContent.includes(name)).click();
            clickFile('one.cs');
            await new Promise(resolve => setTimeout(resolve, 100));
            document.querySelector('.t-btn[data-tab="split"]').click();
            clickFile('two.cs');
            await new Promise(resolve => setTimeout(resolve, 100));
            const codeInheritedSplit = document.getElementById('panel-split').classList.contains('on');
            clickFile('note.md');
            await new Promise(resolve => setTimeout(resolve, 100));
            editor.value = '# Edited';
            editor.dispatchEvent(new Event('input', { bubbles: true }));
            document.getElementById('raw-editor').dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true, bubbles: true }));
            await new Promise(resolve => setTimeout(resolve, 100));
            return {
                folderOptionVisible,
                folderActionWidthRatio: folderActionRect.width / folderPanelRect.width,
                folderActionHeight: folderActionRect.height,
                markdownDialogClosed: !document.getElementById('markdown-source-dialog').classList.contains('show'),
                readOnly: editor.readOnly,
                filenameReadOnly: document.getElementById('fname-display').readOnly,
                source: document.getElementById('sb-source').textContent,
                watching: document.getElementById('sb-watch').textContent,
                entries: document.querySelectorAll('.file-item:not(.bundle-entry)').length,
                tabs: document.querySelectorAll('.ftab').length,
                autoSavedClean,
                markdownInheritedRaw,
                codeInheritedSplit,
                extensionViews: JSON.parse(localStorage.getItem('mdv_view_by_extension') || '{}'),
                recent: JSON.parse(localStorage.getItem('mdv_recent_folders') || '[]').length,
                value: editor.value,
            };
        })()
    `, true);
    assert.equal(result.requireType, 'undefined');
    assert.equal(result.combinedMarkdownMenuVisible, true);
    assert.equal(result.editorRemovedFromHome, true);
    assert.equal(result.markdownDialogClosed, true);
    assert.equal(result.processType, 'undefined');
    assert.equal(result.executed, false);
    assert.equal(result.scripts, 0);
    assert.equal(result.eventAttrs, 0);
    assert.equal(result.javascriptUrls, 0);
    assert.equal(result.dataLinks, 0);
    assert.equal(result.fileImages, 0);
    assert.equal(result.uniqueHeadingIds, true);
    assert.equal(result.splitTaskUpdated, true, JSON.stringify(result));
    assert.equal(result.orderedTaskPreserved, true);
    assert.equal(result.splitMermaidRendered, true);
    assert.match(result.splitMermaidText, /A/);
    assert.match(result.splitMermaidText, /B/);
    assert.match(result.defaultCursor, /cursor-default\.png/);
    assert.match(result.pointerCursor, /cursor-pointer\.png/);
    assert.match(result.textCursor, /cursor-text\.png/);
    assert.match(result.resizeCursor, /cursor-resize\.png/);
    assert.match(result.widthSliderCursor, /cursor-pointer\.png/);
    assert.match(result.fontSliderCursor, /cursor-pointer\.png/);
    assert.match(result.widthThumbCursor, /cursor-pointer\.png/);
    assert.match(result.fontThumbCursor, /cursor-pointer\.png/);
    assert.equal(result.bridgeKeys.includes('ipcRenderer'), false);
    assert.equal(result.bridgeKeys.includes('readPath'), false);
    assert.equal(bundleResult.readOnly, true);
    assert.equal(bundleResult.filenameReadOnly, true);
    assert.equal(bundleResult.badgeVisible, true);
    assert.equal(bundleResult.source, 'bundle');
    assert.equal(bundleResult.pasteLeak, false);
    assert.equal(bundleResult.entries, 3);
    assert.equal(bundleResult.metaLast, true);
    assert.match(bundleResult.metaContent, /packed_at: 2026-aug-21/);
    assert.match(bundleResult.meta, /2 files \| 13 chars/);
    assert.equal(packedPasteOpens, 1);
    assert.equal(packedUrlOpens, 1);
    assert.equal(packedPathOpens, 1);
    assert.equal(packedReads, 6);
    assert.match(bundleResult.unpackCommand, /^node unpack\.js -i /);
    assert.match(bundleResult.unpackCommand, /-ignore '\*\.bak'$/);
    assert.match(bundleResult.packCommand, /^node pack\.js -i /);
    assert.match(bundleResult.packCommand, /-copy -clean$/);
    assert.match(bundleResult.extractStatus, /Extracted 3 entries/);
    assert.equal(bundleResult.bundleHistoryCount, 3);
    assert.equal(bundleResult.bundleHistoryActive, true);
    assert.equal(bundleResult.bundleHistoryHeight >= 180, true);
    assert.deepEqual(bundleResult.historyTabPadding, ['4px', '11px']);
    assert.deepEqual(bundleResult.bundleIconSize, [64, 64]);
    assert.deepEqual(bundleResult.pinIconSize, [16, 16]);
    assert.match(bundleResult.busyCursor, /cursor-wait\.png/);
    assert.match(bundleResult.grabCursor, /cursor-grab\.png/);
    assert.match(bundleResult.blockedCursor, /cursor-blocked\.png/);
    assert.match(bundleResult.extractPointerCursor, /cursor-pointer\.png/);
    assert.match(bundleResult.readonlyTextCursor, /cursor-text\.png/);
    assert.equal(extractCalls, 1);
    assert.equal(bundleInPlaceSaves, 0);
    assert.equal(bundleSaveCopies, 1);
    assert.equal(folderResult.folderOptionVisible, true);
    assert.equal(folderResult.folderActionWidthRatio >= 0.99, true);
    assert.equal(folderResult.folderActionHeight >= 120, true);
    assert.equal(folderResult.markdownDialogClosed, true);
    assert.equal(folderResult.readOnly, false);
    assert.equal(folderResult.filenameReadOnly, false);
    assert.equal(folderResult.source, 'folder');
    assert.equal(folderResult.watching, 'on');
    assert.equal(folderResult.entries, 4);
    assert.equal(folderResult.tabs, 4);
    assert.equal(folderResult.autoSavedClean, true);
    assert.equal(folderResult.markdownInheritedRaw, true);
    assert.equal(folderResult.codeInheritedSplit, true);
    assert.equal(folderResult.extensionViews['.md'], 'raw');
    assert.equal(folderResult.extensionViews['.cs'], 'split');
    assert.equal(folderResult.recent, 1);
    assert.equal(folderResult.value, '# Edited');
    assert.equal(folderReads, 4);
    assert.deepEqual(scanProfiles, ['markdown', 'all-text']);
    assert.equal(inPlaceSaves, 2);
    assert.equal(navigationBlocked, false);
    assert.equal(popupBlocked, false);
    console.log('Security smoke test passed');
    window.destroy();
    setTimeout(() => app.exit(0), 5000).unref();
    app.quit();
}).catch(err => {
    console.error(err);
    app.exit(1);
});

app.on('quit', () => {
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch {}
});
