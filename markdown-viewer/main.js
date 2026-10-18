const { app, BrowserWindow, ipcMain, dialog, shell, session } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const dns = require('dns').promises;
const https = require('https');
const nodeNet = require('net');
const tls = require('tls');
const { pathToFileURL } = require('url');
const chokidar = require('chokidar');

// Regenerate the icon assets on every dev launch so a fresh copy of the
// project always gets the proper taskbar icon the moment `npx electron .`
// runs. Packaged builds skip this -- the generator isn't shipped with them.
if (!app.isPackaged) {
    try {
        fs.rmSync(path.join(__dirname, 'assets'), { recursive: true, force: true });
        require('./generate-icon.js');
    } catch (err) {
        console.error('[MarkdownView] icon generation failed:', err.message);
    }
}

const { COLLISION_HELP, extractBundleToDirectory, indexPacked, isIgnored, parseIgnorePatterns, readEntry } = require('./unpack.js');
const iconPath = path.join(__dirname, 'assets', 'icon.ico');
const INDEX_URL = pathToFileURL(path.join(__dirname, 'index.html')).href;
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_BUNDLE_BYTES = 250 * 1024 * 1024;
const MAX_PASTED_BUNDLE_BYTES = 25 * 1024 * 1024;
const PASTED_HISTORY_MAX = 10;
const PACKED_URL_TIMEOUT_MS = 30000;
const MAX_RENDER_ENTRY_CHARS = 25 * 1024 * 1024;
const MAX_FILES = 50000;
const MARKDOWN_EXTS = new Set(['.md', '.markdown', '.txt']);
const CODE_EXTS = new Set(['.cs', '.js', '.ts', '.py', '.java', '.cpp', '.c', '.h', '.hpp', '.go', '.rs', '.rb', '.php', '.swift', '.kt', '.scala', '.sh', '.bash', '.zsh', '.ps1', '.json', '.yaml', '.yml', '.toml', '.xml', '.html', '.css', '.scss', '.sql', '.lua', '.r', '.dart', '.shader', '.hlsl', '.hlsli', '.cginc', '.compute']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.svg']);
// Images that open as read-only tabs: read-file returns a base64 data URI
// (Raw tab) that the Preview tab draws. Mirrored in markdown-viewer.js.
const PREVIEW_IMAGE_TYPES = new Map([['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg']]);
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const DATA_URI_RE = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]*={0,2})$/;
const isPreviewImage = filePath => PREVIEW_IMAGE_TYPES.has(path.extname(filePath).toLowerCase());
// Known binary formats: never treated as text, no matter what the content
// sniff says. Anything NOT in this list (and not a markdown/code extension)
// is decided by sniffing the first bytes for NUL (see looksLikeTextFile).
const BINARY_EXTS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.icns', '.tif', '.tiff', '.heic', '.avif', '.psd',
    '.mp3', '.wav', '.ogg', '.flac', '.m4a', '.aac', '.wma',
    '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.webm', '.m4v', '.mpg', '.mpeg', '.3gp', '.flv',
    '.ttf', '.otf', '.woff', '.woff2', '.eot',
    '.exe', '.dll', '.lib', '.obj', '.o', '.a', '.so', '.dylib', '.sys', '.drv', '.ocx', '.scr', '.com', '.msi', '.msp', '.cab', '.apk', '.ipa', '.dmg', '.pkg', '.deb', '.rpm', '.appx', '.msix', '.lnk',
    '.class', '.pyc', '.pyo', '.jar', '.war', '.ear', '.wasm',
    '.zip', '.gz', '.tgz', '.bz2', '.xz', '.zst', '.lz', '.lz4', '.7z', '.rar', '.tar',
    '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp',
    '.iso', '.img', '.vmdk', '.vhd', '.vhdx', '.dsk',
    '.sqlite', '.sqlite3', '.db', '.mdb', '.accdb', '.dbf',
    '.bin', '.dat', '.dmp', '.dump',
    '.pdb', '.ilk', '.exp', '.nupkg', '.snk', '.pfx', '.p12', '.der', '.jks', '.keystore',
    '.chm', '.swf', '.fla', '.parquet', '.avro',
    '.pt', '.pth', '.onnx', '.h5', '.ckpt', '.safetensors', '.gguf', '.pkl', '.npy', '.npz', '.mat',
]);
const SNIFF_BYTES = 8192;

let mainWindow = null;
let watcher = null;
let watchedDir = null;
let activeFolder = null;
let openBundle = null;
const folderEntries = new Map();
const folderIdsByPath = new Map();
// Atomic saves (Visual Studio and other IDEs) surface as unlink+add. Unlink
// reporting is deferred by this grace period so a file that reappears right
// away is treated as a change instead of a delete (which would detach open
// tabs from their on-disk entry permanently).
const UNLINK_GRACE_MS = 1000;
const pendingUnlinks = new Map();

const BOUNDS_FILE = path.join(app.getPath('userData'), 'window-bounds.json');

// Pasted bundles are cached to disk here (never in the renderer's localStorage,
// which is far too small) so "Open Pasted Content" survives an app restart.
// Only the PASTED_HISTORY_MAX most recently written files are kept.
const PASTED_HISTORY_DIR = path.join(app.getPath('userData'), 'history');

// Ensures the cache dir exists and returns its real path, so containment
// checks (isInside) can't be fooled by a symlinked userData directory.
function pastedHistoryRoot() {
    fs.mkdirSync(PASTED_HISTORY_DIR, { recursive: true });
    return fs.realpathSync(PASTED_HISTORY_DIR);
}

function savePastedHistory(id, content) {
    try {
        const filePath = path.join(pastedHistoryRoot(), id + '.txt');
        fs.writeFileSync(filePath, content, 'utf8');
        prunePastedHistory();
        return filePath;
    } catch (err) {
        console.error('[MarkdownView] failed to cache pasted bundle:', err.message);
        return null;
    }
}

function prunePastedHistory() {
    let names, root;
    try { root = pastedHistoryRoot(); names = fs.readdirSync(root); }
    catch { return; }
    const files = names
        .map(name => { try { return { full: path.join(root, name), mtime: fs.statSync(path.join(root, name)).mtimeMs }; } catch { return null; } })
        .filter(Boolean)
        .sort((a, b) => b.mtime - a.mtime);
    for (const stale of files.slice(PASTED_HISTORY_MAX)) {
        try { fs.unlinkSync(stale.full); } catch {}
    }
}

function deletePastedHistoryFile(filePath) {
    try {
        const resolved = path.resolve(filePath);
        if (!isInside(pastedHistoryRoot(), resolved)) return false;
        if (!fs.existsSync(resolved)) return true;
        if (!fs.lstatSync(resolved).isFile()) return false;
        fs.unlinkSync(resolved);
        return true;
    } catch { return false; }
}

function loadBounds() {
    try { return JSON.parse(fs.readFileSync(BOUNDS_FILE, 'utf-8')); }
    catch { return null; }
}

function saveBounds() {
    if (!mainWindow) return;
    const data = { bounds: mainWindow.getBounds(), isMaximized: mainWindow.isMaximized() };
    try { fs.writeFileSync(BOUNDS_FILE, JSON.stringify(data)); } catch {}
}

function assertSender(event) {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
        throw new Error('Unauthorized IPC sender.');
    }
    const actual = new URL(event.senderFrame.url);
    actual.hash = '';
    actual.search = '';
    if (actual.href !== INDEX_URL) throw new Error('Unexpected IPC origin.');
}

function requireString(value, label, maxLength = 4096) {
    if (typeof value !== 'string' || value.length > maxLength || value.includes('\0')) throw new TypeError('Invalid ' + label + '.');
    return value;
}

function isInside(root, target, allowRoot = false) {
    const rel = path.relative(root, target);
    return (allowRoot && rel === '') || (rel !== '' && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep));
}

function isSafeWriteTarget(root, target) {
    const parent = fs.realpathSync(path.dirname(target));
    if (!isInside(root, parent, true)) return false;
    if (!fs.existsSync(target)) return true;
    const stat = fs.lstatSync(target);
    if (stat.isSymbolicLink() || !stat.isFile()) return false;
    return isInside(root, fs.realpathSync(target));
}

function wouldOverwriteOpenBundle(targetPath) {
    if (!openBundle?.filePath || !fs.existsSync(targetPath)) return false;
    const targetStat = fs.lstatSync(targetPath);
    if (targetStat.isSymbolicLink() || !targetStat.isFile()) return true;
    const sourcePath = fs.realpathSync(openBundle.filePath);
    const targetRealPath = fs.realpathSync(targetPath);
    if (sourcePath.toLowerCase() === targetRealPath.toLowerCase()) return true;
    const sourceStat = fs.statSync(sourcePath);
    const realTargetStat = fs.statSync(targetRealPath);
    return sourceStat.dev === realTargetStat.dev && sourceStat.ino === realTargetStat.ino;
}

// Content sniff for extensions we don't recognize: a file is text if its
// first SNIFF_BYTES contain no NUL byte (the same heuristic git uses).
function looksLikeTextFile(filePath) {
    let fd;
    try {
        fd = fs.openSync(filePath, 'r');
        const buffer = Buffer.alloc(SNIFF_BYTES);
        const bytesRead = fs.readSync(fd, buffer, 0, SNIFF_BYTES, 0);
        for (let i = 0; i < bytesRead; i++) if (buffer[i] === 0) return false;
        return true;
    } catch { return false; }
    finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}

// 'markdown': only .md/.markdown/.txt. 'code': any text file that is not a
// markdown file, plus previewable images. 'all-text': both. Unknown extensions
// are included unless they are known-binary or fail the NUL sniff (e.g. .proj,
// .sln, .props, .targets, extensionless scripts).
function fileMatchesProfile(filePath, profile) {
    const ext = path.extname(filePath).toLowerCase();
    if (MARKDOWN_EXTS.has(ext)) return profile !== 'code';
    if (profile === 'markdown') return false;
    if (CODE_EXTS.has(ext) || PREVIEW_IMAGE_TYPES.has(ext)) return true;
    if (BINARY_EXTS.has(ext)) return false;
    return looksLikeTextFile(filePath);
}

function stopWatcher() {
    const closing = watcher ? watcher.close() : Promise.resolve();
    watcher = null;
    watchedDir = null;
    for (const timer of pendingUnlinks.values()) clearTimeout(timer);
    pendingUnlinks.clear();
    return closing;
}

function closeBundleState() {
    openBundle = null;
}

function clearFolderState() {
    activeFolder = null;
    folderEntries.clear();
    folderIdsByPath.clear();
}

function folderEntryId(filePath) {
    const normalized = path.resolve(filePath).toLowerCase();
    let id = folderIdsByPath.get(normalized);
    if (!id) {
        id = crypto.randomUUID();
        folderIdsByPath.set(normalized, id);
    }
    return id;
}

function makeFolderRecord(filePath, rootPath, stat) {
    const relPath = path.relative(rootPath, filePath).replace(/\\/g, '/');
    const entryId = folderEntryId(filePath);
    const record = {
        source: 'folder',
        sourceId: activeFolder.id,
        // Images are shown as base64 text; saving that text back would destroy them.
        readOnly: isPreviewImage(filePath),
        entryId,
        name: path.basename(filePath),
        path: filePath,
        relPath,
        dir: path.posix.dirname(relPath) === '.' ? '' : path.posix.dirname(relPath),
        size: stat.size,
        mtime: stat.mtimeMs,
    };
    folderEntries.set(entryId, { path: filePath, relPath });
    return record;
}

function resolveFolderEntry(entryId) {
    requireString(entryId, 'entry identifier', 100);
    if (!activeFolder) throw new Error('No folder source is open.');
    const entry = folderEntries.get(entryId);
    if (!entry) throw new Error('Folder entry not found.');
    const realPath = fs.realpathSync(entry.path);
    if (!isInside(activeFolder.rootPath, realPath)) throw new Error('Folder entry is outside the active source.');
    const stat = fs.statSync(realPath);
    if (!stat.isFile()) throw new Error('Folder entry is not a regular file.');
    return { ...entry, path: realPath, stat };
}

function scanDir(rootPath, startPath, profile) {
    if (profile !== 'markdown' && profile !== 'code' && profile !== 'all-text') throw new TypeError('Invalid scan profile.');
    const results = [];
    function walk(dir) {
        if (results.length >= MAX_FILES) return;
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
        catch { return; }
        for (const entry of entries) {
            if (results.length >= MAX_FILES) break;
            if (entry.name === '.git' || entry.name === 'node_modules') continue;
            const full = path.join(dir, entry.name);
            if (entry.isSymbolicLink()) continue;
            if (entry.isDirectory()) {
                walk(full);
            } else if (entry.isFile() && fileMatchesProfile(full, profile)) {
                let stat;
                try { stat = fs.statSync(full); } catch { continue; }
                results.push(makeFolderRecord(full, rootPath, stat));
            }
        }
    }
    walk(startPath);
    return results;
}

async function activateFolder(folderPath) {
    requireString(folderPath, 'folder path');
    const resolved = fs.realpathSync(path.resolve(folderPath));
    if (!fs.statSync(resolved).isDirectory()) throw new Error('Selected source is not a directory.');
    await stopWatcher();
    closeBundleState();
    clearFolderState();
    activeFolder = { id: crypto.randomUUID(), rootPath: resolved, name: path.basename(resolved) || resolved };
    return { source: 'folder', sourceId: activeFolder.id, readOnly: false, name: activeFolder.name, path: resolved };
}

function bundleResponse() {
    const bundle = openBundle.bundle;
    const duplicatePaths = new Set(bundle.duplicatePaths.map(item => item.path));
    const contentEntryCount = bundle.entries.filter(entry => !entry.isMeta).length;
    const hasMetaEntry = bundle.entries.some(entry => entry.isMeta);
    const warnings = [...bundle.warnings];
    if (!hasMetaEntry) warnings.push('Bundle metadata is missing.');
    if (bundle.metadata.files !== null && bundle.metadata.files !== contentEntryCount) warnings.push('Metadata file count does not match the indexed entries.');
    const entries = bundle.entries.map(entry => ({
        source: 'bundle',
        sourceId: openBundle.id,
        readOnly: true,
        entryId: entry.id,
        name: path.posix.basename(entry.relPath),
        path: null,
        relPath: entry.relPath,
        dir: entry.isMeta || path.posix.dirname(entry.relPath) === '.' ? '' : path.posix.dirname(entry.relPath),
        size: entry.contentLength,
        occurrence: entry.occurrence,
        duplicate: duplicatePaths.has(entry.path),
        safeToUnpack: entry.safeToUnpack,
        isMeta: entry.isMeta,
    }));
    return {
        source: 'bundle',
        sourceId: openBundle.id,
        readOnly: true,
        name: openBundle.name,
        path: openBundle.sourceLocation,
        sourceKind: openBundle.sourceKind,
        entries,
        metadata: {
            sourceFilename: openBundle.name,
            packedFileCount: bundle.metadata.files ?? contentEntryCount,
            characterCount: bundle.metadata.chars ?? bundle.text.length,
            actualCharacterCount: bundle.text.length,
            packedAt: bundle.metadata.packedAt,
        },
        warnings,
        collisionHelp: COLLISION_HELP,
    };
}

async function activateBundleText(text, options) {
    if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > (options.maxBytes || MAX_BUNDLE_BYTES)) {
        throw new Error('Packed bundle content is too large or invalid.');
    }
    const bundle = indexPacked(text, { maxEntries: MAX_FILES + 1, maxPathLength: 4096 });
    await stopWatcher();
    clearFolderState();
    openBundle = {
        id: crypto.randomUUID(),
        filePath: options.filePath || null,
        sourceLocation: options.sourceLocation,
        sourceKind: options.sourceKind,
        name: options.name,
        bundle,
    };
    return bundleResponse();
}

async function activateBundle(filePath) {
    requireString(filePath, 'bundle path');
    const resolved = fs.realpathSync(path.resolve(filePath));
    if (path.extname(resolved).toLowerCase() !== '.txt') throw new Error('Packed bundles must be .txt files.');
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size > MAX_BUNDLE_BYTES) throw new Error('Packed bundle is not a supported file or is too large.');
    return activateBundleText(fs.readFileSync(resolved, 'utf8'), {
        filePath: resolved,
        sourceLocation: resolved,
        sourceKind: 'file',
        name: path.basename(resolved),
    });
}

// Replays a bundle previously cached by savePastedHistory(), preserving the
// original pasted filename and "paste" source kind (unlike activateBundle(),
// which would relabel it as a plain "file" source).
async function activateBundleFromHistory(filePath, name) {
    requireString(filePath, 'history file path');
    requireString(name, 'pasted bundle name', 255);
    const resolved = fs.realpathSync(path.resolve(filePath));
    if (!isInside(pastedHistoryRoot(), resolved)) throw new Error('History file is outside the pasted-bundle cache.');
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size > MAX_PASTED_BUNDLE_BYTES) throw new Error('Cached pasted bundle is missing or too large.');
    const safeName = path.basename(name || 'pasted-bundle.txt');
    return activateBundleText(fs.readFileSync(resolved, 'utf8'), {
        filePath: resolved,
        sourceLocation: resolved,
        sourceKind: 'paste',
        name: safeName,
        maxBytes: MAX_PASTED_BUNDLE_BYTES,
    });
}

function validatePackedUrl(rawUrl) {
    requireString(rawUrl, 'packed bundle URL', 4096);
    const target = new URL(rawUrl);
    if (target.protocol !== 'https:' || target.username || target.password) throw new Error('Packed bundle URL must use HTTPS without embedded credentials.');
    if (!target.pathname.toLowerCase().endsWith('.txt')) throw new Error('Packed bundle URL must point to a .txt file.');
    return target;
}

function isPrivateAddress(address) {
    if (nodeNet.isIP(address) === 4) {
        const octets = address.split('.').map(Number);
        return octets[0] === 0 || octets[0] === 10 || octets[0] === 127
            || (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127)
            || (octets[0] === 169 && octets[1] === 254)
            || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
            || (octets[0] === 192 && octets[1] === 168)
            || (octets[0] === 198 && (octets[1] === 18 || octets[1] === 19))
            || octets[0] >= 224;
    }
    if (nodeNet.isIP(address) === 6) {
        const normalized = address.toLowerCase();
        if (normalized.startsWith('::') || normalized.startsWith('fc') || normalized.startsWith('fd') || /^fe[89abcdef]/.test(normalized) || normalized.startsWith('ff') || normalized.startsWith('2001:db8:')) return true;
        return false;
    }
    return true;
}

async function assertPublicPackedUrl(target) {
    const hostname = target.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (hostname === 'localhost' || hostname.endsWith('.localhost')) throw new Error('Packed bundle URL cannot target a local or private network address.');
    const literalFamily = nodeNet.isIP(hostname);
    const addresses = literalFamily ? [{ address: hostname, family: literalFamily }] : await dns.lookup(hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(item => isPrivateAddress(item.address))) throw new Error('Packed bundle URL cannot target a local or private network address.');
    return addresses[0];
}

function remoteBundleName(target) {
    try {
        const decoded = decodeURIComponent(path.posix.basename(target.pathname));
        const safe = decoded.replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '_').replace(/[. ]+$/g, '');
        return safe.toLowerCase().endsWith('.txt') && safe.length <= 255 ? safe : 'remote-bundle.txt';
    } catch {
        return 'remote-bundle.txt';
    }
}

function requestPackedHttps(target, resolvedAddress, signal) {
    return new Promise((resolve, reject) => {
        const systemCertificates = typeof tls.getCACertificates === 'function' ? tls.getCACertificates('system') : [];
        const request = https.get(target, {
            signal,
            servername: target.hostname.replace(/^\[|\]$/g, ''),
            ca: [...tls.rootCertificates, ...systemCertificates],
            lookup: (_hostname, options, callback) => {
                if (options?.all) callback(null, [resolvedAddress]);
                else callback(null, resolvedAddress.address, resolvedAddress.family);
            },
            headers: { Accept: 'text/plain' },
        }, resolve);
        request.on('error', reject);
    });
}

async function downloadPackedUrl(rawUrl) {
    let target = validatePackedUrl(rawUrl);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), PACKED_URL_TIMEOUT_MS);
    try {
        for (let redirect = 0; redirect <= 5; redirect++) {
            const resolvedAddress = await assertPublicPackedUrl(target);
            const response = await requestPackedHttps(target, resolvedAddress, controller.signal);
            const status = response.statusCode || 0;
            if ([301, 302, 303, 307, 308].includes(status)) {
                const location = response.headers.location;
                response.resume();
                if (!location || Array.isArray(location) || redirect === 5) throw new Error('Packed bundle URL redirected too many times.');
                target = validatePackedUrl(new URL(location, target).href);
                continue;
            }
            if (status < 200 || status >= 300) {
                response.resume();
                throw new Error('Packed bundle URL returned HTTP ' + status + '.');
            }
            const contentLength = Number(response.headers['content-length'] || 0);
            if (contentLength > MAX_BUNDLE_BYTES) {
                response.destroy();
                throw new Error('Packed bundle URL is too large.');
            }
            const chunks = [];
            let total = 0;
            for await (const chunk of response) {
                total += chunk.length;
                if (total > MAX_BUNDLE_BYTES) {
                    response.destroy();
                    throw new Error('Packed bundle URL is too large.');
                }
                chunks.push(Buffer.from(chunk));
            }
            return {
                text: Buffer.concat(chunks, total).toString('utf8'),
                url: target.href,
                name: remoteBundleName(target),
            };
        }
        throw new Error('Packed bundle URL could not be opened.');
    } catch (err) {
        if (controller.signal.aborted) throw new Error('Packed bundle URL timed out.');
        throw err;
    } finally {
        clearTimeout(timeout);
    }
}

function createWindow() {
    const saved = loadBounds();

    mainWindow = new BrowserWindow({
        width:  saved?.bounds?.width  || 1400,
        height: saved?.bounds?.height || 900,
        x:      saved?.bounds?.x,
        y:      saved?.bounds?.y,
        minWidth: 700,
        minHeight: 500,
        title: 'Markdown.View',
        icon: iconPath,
        backgroundColor: '#0c0f17',
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true,
            allowRunningInsecureContent: false,
        },
    });

    if (saved?.isMaximized) mainWindow.maximize();

    mainWindow.setMenuBarVisibility(false);
    mainWindow.loadFile('index.html');
    mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
        const target = new URL(targetUrl);
        target.hash = '';
        target.search = '';
        if (target.href !== INDEX_URL) event.preventDefault();
    });
    mainWindow.webContents.on('will-attach-webview', event => event.preventDefault());

    // Save window bounds on move/resize/close
    mainWindow.on('resize', saveBounds);
    mainWindow.on('move', saveBounds);
    mainWindow.on('close', saveBounds);

    // Intercept Ctrl+Tab/Ctrl+Shift+Tab/Ctrl+W at main process level
    // (Chromium swallows Ctrl+Tab before DOM keydown fires)
    mainWindow.webContents.on('before-input-event', (event, input) => {
        if ((input.control || input.meta) && input.key === 'Tab') {
            event.preventDefault();
            mainWindow.webContents.send('switch-tab', input.shift ? -1 : 1);
        }
        if ((input.control || input.meta) && input.key === 'w') {
            event.preventDefault();
            mainWindow.webContents.send('close-tab');
        }
    });
}

app.whenReady().then(() => {
    session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
    session.defaultSession.setPermissionCheckHandler(() => false);
    createWindow();
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });

ipcMain.on('get-theme', event => {
    assertSender(event);
    try { event.returnValue = JSON.parse(fs.readFileSync(path.join(__dirname, 'theme.json'), 'utf8')); }
    catch { event.returnValue = { dark: {} }; }
});

/* -- IPC: Pick folder ---------------------------------------- */
ipcMain.handle('pick-folder', async event => {
    assertSender(event);
    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory'],
        title: 'Select a folder containing Markdown files',
        defaultPath: app.getPath('desktop'),
    });
    if (result.canceled || !result.filePaths.length) return null;
    return activateFolder(result.filePaths[0]);
});

ipcMain.handle('open-folder', async (event, folderPath) => {
    assertSender(event);
    try { return await activateFolder(folderPath); }
    catch { return null; }
});

/* -- IPC: Read a single file -------------------------------- */
ipcMain.handle('read-file', async (event, entryId) => {
    assertSender(event);
    try {
        const entry = resolveFolderEntry(entryId);
        const imageType = PREVIEW_IMAGE_TYPES.get(path.extname(entry.path).toLowerCase());
        if (imageType) {
            if (entry.stat.size > MAX_IMAGE_BYTES) return null;
            return 'data:' + imageType + ';base64,' + fs.readFileSync(entry.path).toString('base64');
        }
        if (entry.stat.size > MAX_FILE_BYTES) return null;
        return fs.readFileSync(entry.path, 'utf8');
    } catch { return null; }
});

/* -- IPC: Save a file --------------------------------------- */
ipcMain.handle('save-file', async (event, entryId, content) => {
    assertSender(event);
    requireString(content, 'file content', MAX_FILE_BYTES);
    try {
        const entry = resolveFolderEntry(entryId);
        if (isPreviewImage(entry.path)) return false;
        fs.writeFileSync(entry.path, content, 'utf8');
        return true;
    } catch { return false; }
});

ipcMain.handle('save-sibling-file', async (event, entryId, newName, content) => {
    assertSender(event);
    requireString(newName, 'filename', 255);
    requireString(content, 'file content', MAX_FILE_BYTES);
    if (newName !== path.basename(newName) || /[<>:"/\\|?*]/.test(newName) || /[. ]$/.test(newName)) return null;
    try {
        const entry = resolveFolderEntry(entryId);
        if (isPreviewImage(entry.path) || isPreviewImage(newName)) return null;
        const destination = path.join(path.dirname(entry.path), newName);
        if (!isInside(activeFolder.rootPath, destination) || !isSafeWriteTarget(activeFolder.rootPath, destination)) return null;
        fs.writeFileSync(destination, content, 'utf8');
        const stat = fs.statSync(destination);
        return makeFolderRecord(destination, activeFolder.rootPath, stat);
    } catch { return null; }
});

/* -- IPC: Save-as dialog ------------------------------------ */
ipcMain.handle('save-file-as', async (event, defaultName, content) => {
    assertSender(event);
    requireString(defaultName, 'default filename', 255);
    requireString(content, 'file content', MAX_FILE_BYTES);
    const safeName = path.basename(defaultName) || 'untitled.txt';
    const defaultExt = path.extname(safeName).toLowerCase();
    const result = await dialog.showSaveDialog(mainWindow, {
        defaultPath: safeName,
        filters: [
            ...(PREVIEW_IMAGE_TYPES.has(defaultExt) ? [{ name: 'Image', extensions: [defaultExt.slice(1)] }] : []),
            { name: 'Markdown', extensions: ['md', 'markdown', 'txt'] },
            { name: 'Code Files', extensions: ['cs', 'js', 'ts', 'py', 'java', 'cpp', 'c', 'go', 'rs', 'rb', 'php', 'json', 'yaml', 'yml', 'xml', 'html', 'css', 'sql'] },
            { name: 'All Files', extensions: ['*'] },
        ],
    });
    if (result.canceled || !result.filePath) return null;
    try {
        if (wouldOverwriteOpenBundle(result.filePath)) return null;
        // An image tab's content is its data URI: saved under an image name it
        // is written back as the real bytes (never as text that would corrupt
        // it); under any other name it is saved as the text itself.
        const imageType = PREVIEW_IMAGE_TYPES.get(path.extname(result.filePath).toLowerCase());
        const dataUri = imageType ? DATA_URI_RE.exec(content) : null;
        if (imageType && dataUri?.[1] !== imageType) return null;
        fs.writeFileSync(result.filePath, dataUri ? Buffer.from(dataUri[2], 'base64') : content, dataUri ? undefined : 'utf8');
        return result.filePath;
    } catch { return null; }
});

/* -- Scan folder for files (recursive) --------------------- */
ipcMain.handle('scan-dir', async (event, sourceId, relDir, profile) => {
    assertSender(event);
    requireString(sourceId, 'source identifier', 100);
    requireString(relDir, 'relative directory');
    if (!activeFolder || sourceId !== activeFolder.id) return null;
    try {
        const startPath = fs.realpathSync(path.resolve(activeFolder.rootPath, relDir || '.'));
        if (!isInside(activeFolder.rootPath, startPath, true) || !fs.statSync(startPath).isDirectory()) return null;
        return scanDir(activeFolder.rootPath, startPath, profile);
    } catch { return null; }
});

/* -- IPC: Start watching a directory ------------------------ */
ipcMain.handle('watch-dir', async (event, sourceId) => {
    assertSender(event);
    requireString(sourceId, 'source identifier', 100);
    if (!activeFolder || sourceId !== activeFolder.id) return false;
    await stopWatcher();
    const dirPath = activeFolder.rootPath;
    const watchSourceId = activeFolder.id;
    watchedDir = dirPath;

    const createdWatcher = chokidar.watch(dirPath, {
        ignored: /([\/\\])(node_modules|\.git)([\/\\]|$)/,
        persistent: true,
        ignoreInitial: true,
        followSymlinks: false,
    });
    watcher = createdWatcher;
    const readyPromise = new Promise(resolve => {
        let settled = false;
        const finish = value => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        };
        const timer = setTimeout(() => finish(false), 10000);
        createdWatcher.once('ready', () => finish(true));
        createdWatcher.once('error', () => finish(false));
    });

    const isText = filePath => fileMatchesProfile(filePath, 'all-text');
    const currentSource = () => activeFolder && activeFolder.id === watchSourceId && watchedDir === dirPath;

    const cancelPendingUnlink = filePath => {
        const normalized = path.resolve(filePath).toLowerCase();
        const timer = pendingUnlinks.get(normalized);
        if (timer) {
            clearTimeout(timer);
            pendingUnlinks.delete(normalized);
        }
        return normalized;
    };

    const emitChange = filePath => {
        try {
            const realPath = fs.realpathSync(filePath);
            if (!isInside(dirPath, realPath)) return;
            const record = makeFolderRecord(realPath, dirPath, fs.statSync(realPath));
            mainWindow?.webContents.send('fs-change', record);
        } catch {}
    };

    createdWatcher.on('add', filePath => {
        if (!currentSource() || !isText(filePath)) return;
        const wasUnlinked = pendingUnlinks.has(path.resolve(filePath).toLowerCase());
        if (wasUnlinked) cancelPendingUnlink(filePath);
        // Reappearing right after an unlink means an atomic save, not a new
        // file; the entry mapping was kept, so the entryId stays stable.
        if (wasUnlinked) {
            emitChange(filePath);
            return;
        }
        try {
            const realPath = fs.realpathSync(filePath);
            if (!isInside(dirPath, realPath)) return;
            mainWindow?.webContents.send('fs-add', makeFolderRecord(realPath, dirPath, fs.statSync(realPath)));
        } catch {}
    });

    createdWatcher.on('change', filePath => {
        if (!currentSource() || !isText(filePath)) return;
        cancelPendingUnlink(filePath);
        emitChange(filePath);
    });

    createdWatcher.on('unlink', filePath => {
        // The file is already gone, so isText()'s content sniff would fail;
        // the entryId lookup below filters out anything never indexed anyway.
        if (!currentSource() || (BINARY_EXTS.has(path.extname(filePath).toLowerCase()) && !isPreviewImage(filePath))) return;
        const normalized = path.resolve(filePath).toLowerCase();
        const entryId = folderIdsByPath.get(normalized);
        if (!entryId) return;
        // Defer reporting: atomic saves replace the file within moments, and
        // the matching 'add' above will cancel this timer (see UNLINK_GRACE_MS).
        clearTimeout(pendingUnlinks.get(normalized));
        pendingUnlinks.set(normalized, setTimeout(() => {
            pendingUnlinks.delete(normalized);
            if (!currentSource()) return;
            try {
                mainWindow?.webContents.send('fs-unlink', { source: 'folder', sourceId: watchSourceId, entryId, path: filePath });
            } catch {}
            folderEntries.delete(entryId);
            folderIdsByPath.delete(normalized);
        }, UNLINK_GRACE_MS));
    });

    const ready = await readyPromise;
    if (!ready) {
        if (watcher === createdWatcher) await stopWatcher();
        else await createdWatcher.close();
    }
    return ready;
});

/* -- IPC: Stop watching ------------------------------------- */
ipcMain.handle('stop-watch', async event => {
    assertSender(event);
    await stopWatcher();
    return true;
});

ipcMain.handle('pick-packed-file', async event => {
    assertSender(event);
    const result = await dialog.showOpenDialog(mainWindow, {
        properties: ['openFile'],
        title: 'Open Packed Bundle',
        filters: [{ name: 'Packed text bundles', extensions: ['txt'] }],
    });
    if (result.canceled || !result.filePaths.length) return null;
    try { return await activateBundle(result.filePaths[0]); }
    catch (err) { return { error: err.message, collisionHelp: COLLISION_HELP }; }
});

ipcMain.handle('open-packed-file', async (event, filePath) => {
    assertSender(event);
    try { return await activateBundle(filePath); }
    catch (err) { return { error: err.message, collisionHelp: COLLISION_HELP }; }
});

ipcMain.handle('open-packed-url', async (event, rawUrl) => {
    assertSender(event);
    try {
        const remote = await downloadPackedUrl(rawUrl);
        return await activateBundleText(remote.text, { sourceLocation: remote.url, sourceKind: 'url', name: remote.name });
    } catch (err) { return { error: err.message, collisionHelp: COLLISION_HELP }; }
});

ipcMain.handle('open-packed-content', async (event, content, sourceName) => {
    assertSender(event);
    try {
        requireString(sourceName, 'pasted bundle name', 255);
        const safeName = path.basename(sourceName || 'pasted-bundle.txt');
        if (path.extname(safeName).toLowerCase() !== '.txt') throw new Error('Pasted bundle name must end in .txt.');
        const response = await activateBundleText(content, {
            sourceLocation: 'Pasted content',
            sourceKind: 'paste',
            name: safeName,
            maxBytes: MAX_PASTED_BUNDLE_BYTES,
        });
        // Cache the pasted body to disk so the history entry can be reopened
        // after a restart. Best-effort: a cache-write failure still leaves the
        // bundle open for the current session, just without a history replay.
        const historyPath = savePastedHistory(openBundle.id, content);
        if (historyPath) {
            openBundle.filePath = historyPath;
            openBundle.sourceLocation = historyPath;
            return bundleResponse();
        }
        return response;
    } catch (err) { return { error: err.message, collisionHelp: COLLISION_HELP }; }
});

ipcMain.handle('open-packed-history', async (event, filePath, name) => {
    assertSender(event);
    try { return await activateBundleFromHistory(filePath, name); }
    catch (err) { return { error: err.message, collisionHelp: COLLISION_HELP }; }
});

ipcMain.handle('read-packed-entry', async (event, sourceId, entryId) => {
    assertSender(event);
    requireString(sourceId, 'source identifier', 100);
    requireString(entryId, 'entry identifier', 100);
    if (!openBundle || openBundle.id !== sourceId) return null;
    const entry = openBundle.bundle.entries.find(item => item.id === entryId);
    if (!entry || entry.contentLength > MAX_RENDER_ENTRY_CHARS) return null;
    return readEntry(openBundle.bundle, entry.id);
});

ipcMain.handle('close-packed-file', async (event, sourceId) => {
    assertSender(event);
    requireString(sourceId, 'source identifier', 100);
    if (openBundle?.id === sourceId) closeBundleState();
    return true;
});

// Deletes a cached pasted-bundle file when its history entry is removed/cleared.
// Restricted to PASTED_HISTORY_DIR so the renderer can never use this to delete
// arbitrary files.
ipcMain.handle('delete-history-file', async (event, filePath) => {
    assertSender(event);
    requireString(filePath, 'history file path');
    return deletePastedHistoryFile(filePath);
});

ipcMain.handle('extract-packed-bundle', async (event, sourceId, ignoreValue) => {
    assertSender(event);
    requireString(sourceId, 'source identifier', 100);
    if (!openBundle || openBundle.id !== sourceId) return { error: 'No matching packed bundle is open.' };
    const bundleState = openBundle;
    let patterns;
    try {
        requireString(ignoreValue || '', 'extract ignore patterns', 2000);
        patterns = parseIgnorePatterns(ignoreValue || '');
    } catch (err) { return { error: err.message }; }
    const selection = await dialog.showOpenDialog(mainWindow, {
        properties: ['openDirectory', 'createDirectory'],
        title: 'Choose a folder for extracted bundle entries',
    });
    if (selection.canceled || !selection.filePaths.length) return { canceled: true };
    if (openBundle !== bundleState) return { error: 'The open bundle changed before extraction began.' };
    const outputRoot = fs.realpathSync(selection.filePaths[0]);
    const selectedEntries = new Map();
    for (const entry of bundleState.bundle.entries) {
        if (!entry.safeToUnpack || isIgnored(entry.relPath, patterns)) continue;
        selectedEntries.set(entry.relPath.replace(/\\/g, '/').toLowerCase(), entry);
    }
    const entries = [...selectedEntries.values()];
    const sourceConflict = entries.some(entry => wouldOverwriteOpenBundle(path.resolve(outputRoot, entry.relPath)));
    if (sourceConflict) return { error: 'Extraction would overwrite the packed bundle currently being viewed. Choose a different output folder or ignore that entry.' };
    const existing = entries.filter(entry => fs.existsSync(path.resolve(outputRoot, entry.relPath))).length;
    if (existing) {
        const confirmation = await dialog.showMessageBox(mainWindow, {
            type: 'warning',
            title: 'Confirm bundle extraction',
            message: 'The selected folder already contains ' + existing + ' matching file(s).',
            detail: 'Extracting will overwrite those regular files. Linked or unsafe destinations are always skipped.',
            buttons: ['Extract and Overwrite', 'Cancel'],
            defaultId: 1,
            cancelId: 1,
            noLink: true,
        });
        if (confirmation.response !== 0) return { canceled: true };
    }
    if (openBundle !== bundleState) return { error: 'The open bundle changed before extraction began.' };
    const result = extractBundleToDirectory(bundleState.bundle, outputRoot, ignoreValue || '');
    return { ...result, canceled: false };
});

ipcMain.handle('resolve-local-image', async (event, entryId, href) => {
    assertSender(event);
    requireString(href, 'image reference', 2048);
    try {
        const entry = resolveFolderEntry(entryId);
        if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')) return null;
        const decoded = decodeURIComponent(href.split('#')[0].split('?')[0]);
        const target = fs.realpathSync(path.resolve(path.dirname(entry.path), decoded));
        if (!isInside(activeFolder.rootPath, target) || !IMAGE_EXTS.has(path.extname(target).toLowerCase())) return null;
        return pathToFileURL(target).href;
    } catch { return null; }
});

/* -- IPC: Show in Explorer ------------------------------- */
ipcMain.handle('show-in-explorer', async (event, entryId) => {
    assertSender(event);
    try { shell.showItemInFolder(resolveFolderEntry(entryId).path); return true; }
    catch { return false; }
});

ipcMain.handle('open-folder-in-explorer', async (event, sourceId, relDir) => {
    assertSender(event);
    requireString(sourceId, 'source identifier', 100);
    requireString(relDir, 'relative directory');
    if (!activeFolder || sourceId !== activeFolder.id) return false;
    try {
        const target = fs.realpathSync(path.resolve(activeFolder.rootPath, relDir || '.'));
        if (!isInside(activeFolder.rootPath, target, true) || !fs.statSync(target).isDirectory()) return false;
        return (await shell.openPath(target)) === '';
    } catch { return false; }
});

ipcMain.handle('open-external', async (event, rawUrl) => {
    assertSender(event);
    requireString(rawUrl, 'external URL', 4096);
    try {
        const target = new URL(rawUrl);
        if (!['https:', 'http:', 'mailto:'].includes(target.protocol)) return false;
        if ((target.protocol === 'https:' || target.protocol === 'http:') && (target.username || target.password)) return false;
        await shell.openExternal(target.href);
        return true;
    } catch { return false; }
});

/* -- Cleanup on quit ---------------------------------------- */
app.on('before-quit', () => {
    if (watcher) watcher.close();
    closeBundleState();
});
