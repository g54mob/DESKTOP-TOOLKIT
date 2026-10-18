(function () {
    const { $, delay, esc, formatRelativeTime, hideLoader, showLoader } = window.MDVUtils;
    const CODE_EXTENSIONS = Object.freeze({
        cs: 'csharp', js: 'javascript', ts: 'typescript', py: 'python',
        java: 'java', cpp: 'cpp', c: 'c', h: 'c', hpp: 'cpp',
        go: 'go', rs: 'rust', rb: 'ruby', php: 'php',
        swift: 'swift', kt: 'kotlin', scala: 'scala',
        sh: 'bash', bash: 'bash', zsh: 'bash', ps1: 'powershell',
        json: 'json', yaml: 'yaml', yml: 'yaml', toml: 'toml',
        xml: 'xml', html: 'html', css: 'css', scss: 'scss',
        sql: 'sql', lua: 'lua', r: 'r', dart: 'dart',
        jsx: 'javascript', tsx: 'typescript', mjs: 'javascript', cjs: 'javascript',
        // .NET / Visual Studio project files are XML
        proj: 'xml', csproj: 'xml', vbproj: 'xml', fsproj: 'xml',
        props: 'xml', targets: 'xml', resx: 'xml', config: 'xml', nuspec: 'xml', xaml: 'xml',
        ini: 'ini', cfg: 'ini', conf: 'ini', env: 'ini',
        diff: 'diff', patch: 'diff',
        // Unity shaders: grammar registered in renderer.js
        shader: 'shaderlab', hlsl: 'hlsl', hlsli: 'hlsl', cginc: 'hlsl', compute: 'hlsl',
    });
    const MD_EXTENSIONS = Object.freeze(['md', 'markdown', 'txt']);
    // Mirror of main.js PREVIEW_IMAGE_TYPES / MAX_IMAGE_BYTES: listed behind
    // the code toggle, opened read-only as a data URI.
    const IMAGE_EXTENSIONS = Object.freeze(['png', 'jpg', 'jpeg']);
    const IMAGE_MAX_BYTES = 10 * 1024 * 1024;
    // Mirror of main.js BINARY_EXTS (extensionless, for filename checks).
    // Anything not listed here is treated as a text file.
    const BINARY_EXTENSIONS = Object.freeze([
        'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'icns', 'tif', 'tiff', 'heic', 'avif', 'psd',
        'mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'wma',
        'mp4', 'mkv', 'avi', 'mov', 'wmv', 'webm', 'm4v', 'mpg', 'mpeg', '3gp', 'flv',
        'ttf', 'otf', 'woff', 'woff2', 'eot',
        'exe', 'dll', 'lib', 'obj', 'o', 'a', 'so', 'dylib', 'sys', 'drv', 'ocx', 'scr', 'com', 'msi', 'msp', 'cab', 'apk', 'ipa', 'dmg', 'pkg', 'deb', 'rpm', 'appx', 'msix', 'lnk',
        'class', 'pyc', 'pyo', 'jar', 'war', 'ear', 'wasm',
        'zip', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'lz', 'lz4', '7z', 'rar', 'tar',
        'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp',
        'iso', 'img', 'vmdk', 'vhd', 'vhdx', 'dsk',
        'sqlite', 'sqlite3', 'db', 'mdb', 'accdb', 'dbf',
        'bin', 'dat', 'dmp', 'dump',
        'pdb', 'ilk', 'exp', 'nupkg', 'snk', 'pfx', 'p12', 'der', 'jks', 'keystore',
        'chm', 'swf', 'fla', 'parquet', 'avro',
        'pt', 'pth', 'onnx', 'h5', 'ckpt', 'safetensors', 'gguf', 'pkl', 'npy', 'npz', 'mat',
    ]);
    const RECENT_KEY = 'mdv_recent_folders';
    const RECENT_MAX = 10;
    const codeScannedFolders = new Set();
    const codeScanningFolders = new Set();
    let codePreviewEnabled = false;
    let folderOpenBusy = false;

    // Every file the main process lists is guaranteed text (known text
    // extension or NUL-sniffed) or a previewable image, so "code file" simply
    // means "not markdown" -- images ride the same { } toggle.
    function isCodeFile(filePath) {
        if (!filePath) return false;
        const extension = filePath.split('.').pop().toLowerCase();
        return !MD_EXTENSIONS.includes(extension);
    }

    function isImageFile(filePath) {
        return !!filePath && IMAGE_EXTENSIONS.includes(filePath.split('.').pop().toLowerCase());
    }

    function getCodeLang(filePath) {
        if (!filePath) return 'text';
        return CODE_EXTENSIONS[filePath.split('.').pop().toLowerCase()] || 'text';
    }

    // Drag-drop gate: accept any filename that is not a known binary format.
    function isSupportedTextName(name) {
        if (!name) return false;
        const lower = String(name).toLowerCase();
        const extension = lower.split('.').pop();
        if (extension === lower) return true; // no extension
        return !BINARY_EXTENSIONS.includes(extension);
    }

    function isCodeVisible(fileInfo) {
        if (!isCodeFile(fileInfo.relPath || fileInfo.path)) return true;
        if (codePreviewEnabled) return true;
        const dir = fileInfo.dir ?? fileInfo.relPath.split('/').slice(0, -1).join('/');
        return [...codeScannedFolders].some(folderPath => dir === folderPath || dir.startsWith(folderPath + '/'));
    }

    function getCodeFolderSource(folderRelPath) {
        return [...codeScannedFolders].find(folderPath => folderRelPath === folderPath || folderRelPath.startsWith(folderPath + '/')) || null;
    }

    function clearCodeScans() {
        codeScannedFolders.clear();
        codeScanningFolders.clear();
    }

    function isCodeScanPending(folderRelPath) {
        return codeScanningFolders.has(folderRelPath);
    }

    function isCodePreviewEnabled() {
        return codePreviewEnabled;
    }

    async function toggleCodeScanForFolder(context, folderRelPath) {
        const activeSource = context.getActiveSource();
        if (activeSource?.source !== 'folder' || codePreviewEnabled || codeScanningFolders.has(folderRelPath)) return;
        const targetSourceId = activeSource.sourceId;
        const enabling = !codeScannedFolders.has(folderRelPath);
        codeScanningFolders.add(folderRelPath);
        if (enabling) codeScannedFolders.add(folderRelPath);
        else codeScannedFolders.delete(folderRelPath);
        context.renderFileList();
        showLoader('scanning code...');
        try {
            if (enabling) {
                const codeFiles = await window.electronAPI.scanDir(targetSourceId, folderRelPath, 'code');
                if (context.getActiveSource()?.sourceId !== targetSourceId) return;
                if (!codeFiles) throw new Error('Code scan failed.');
                const files = context.getAllFiles();
                for (const file of codeFiles) {
                    if (!files.find(existing => existing.entryId === file.entryId)) files.push(file);
                }
                files.sort((a, b) => a.relPath.localeCompare(b.relPath));
                context.setAllFiles(files);
                context.toast('Code files loaded: ' + folderRelPath.split('/').pop() + ' (' + codeFiles.length + ')');
            } else {
                context.setAllFiles(context.getAllFiles().filter(isCodeVisible));
                context.toast('Code files hidden: ' + folderRelPath.split('/').pop());
            }
        } catch {
            if (context.getActiveSource()?.sourceId === targetSourceId) {
                if (enabling) codeScannedFolders.delete(folderRelPath);
                else codeScannedFolders.add(folderRelPath);
                context.toast('\u26A0 Could not update code files');
            }
        } finally {
            codeScanningFolders.delete(folderRelPath);
            if (context.getActiveSource()?.sourceId === targetSourceId) context.renderFileList();
            hideLoader();
        }
    }

    async function pickFolder(context) {
        if (folderOpenBusy || !context.confirmSourceChange()) return;
        folderOpenBusy = true;
        try {
            const source = await window.electronAPI.pickFolder();
            if (source) await openFolderSource(context, source);
        } finally {
            folderOpenBusy = false;
        }
    }

    async function openFolderByPath(context, directory) {
        if (folderOpenBusy || !context.confirmSourceChange()) return;
        folderOpenBusy = true;
        try {
            const source = await window.electronAPI.openFolder(directory);
            if (!source) {
                if (localStorage.getItem('mdv_last_dir') === directory) localStorage.removeItem('mdv_last_dir');
                context.toast('\u26A0 Could not open folder');
                return;
            }
            await openFolderSource(context, source);
        } finally {
            folderOpenBusy = false;
        }
    }

    async function openFolderSource(context, source) {
        const generation = context.nextSourceGeneration();
        context.setActiveSource(source);
        context.setWatchedDir(source.path);
        context.resetSourceTabs();
        context.applyReadOnly(false);
        clearCodeScans();
        $('sidebar-dir').readOnly = false;
        $('sidebar-dir').value = source.path;
        $('sidebar-dir').title = source.path;
        $('bundle-meta').classList.remove('show');
        $('bundle-meta').textContent = '';
        $('btn-code-preview').disabled = false;
        $('sb-source').textContent = 'folder';
        $('sb-watch').textContent = 'starting';
        context.showSourceWorkspace();
        showLoader('scanning\u2026');
        let watching = false;
        try { watching = await window.electronAPI.watchDir(source.sourceId); }
        catch {}
        if (!context.isSourceCurrent(generation, source.sourceId)) return;
        $('sb-watch').textContent = watching ? 'on' : 'off';
        if (!watching) context.toast('\u26A0 Watching unavailable; folder browsing remains active', 3500);
        await delay(0);
        const profile = codePreviewEnabled ? 'all-text' : 'markdown';
        const scannedFiles = await window.electronAPI.scanDir(source.sourceId, '', profile);
        if (!context.isSourceCurrent(generation, source.sourceId)) return;
        if (!scannedFiles) { hideLoader(); context.toast('\u26A0 Could not scan folder'); return; }
        localStorage.setItem('mdv_last_dir', source.path);
        addRecentFolder(source.path, context);
        context.setAllFiles(scannedFiles.sort((a, b) => a.relPath.localeCompare(b.relPath)));
        showLoader('indexing ' + scannedFiles.length + ' files\u2026');
        await delay(0);
        if (!context.isSourceCurrent(generation, source.sourceId)) return;
        context.collapseAllFolders();
        context.renderFileList();
        context.pruneScrollMem(scannedFiles.map(file => 'folder:' + file.path));
        if (scannedFiles.length) await context.openFile(scannedFiles[0]);
        if (!context.isSourceCurrent(generation, source.sourceId)) return;
        hideLoader();
        context.toast(watching ? '\u2713 Watching ' + source.name : '\u2713 Opened ' + source.name + ' (watching off)');
    }

    function loadRecentFolders() {
        try {
            const items = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
            return Array.isArray(items) ? items.filter(item => typeof item.path === 'string' && typeof item.name === 'string') : [];
        } catch { return []; }
    }

    function saveRecentFolders(items) {
        localStorage.setItem(RECENT_KEY, JSON.stringify(items.slice(0, RECENT_MAX)));
    }

    function addRecentFolder(directory, context) {
        const items = loadRecentFolders().filter(item => item.path !== directory);
        items.unshift({ path: directory, name: directory.split(/[\\/]/).pop(), ts: Date.now() });
        saveRecentFolders(items);
        renderRecentFolders(context);
    }

    function renderRecentFolders(context) {
        const list = $('recent-folders-list');
        const items = loadRecentFolders();
        list.innerHTML = '';
        if (!items.length) {
            list.innerHTML = '<div class="rf-card"><div class="rf-info"><div class="rf-path">No recent Markdown folders.</div></div></div>';
            context.refreshHistoryVisibility();
            return;
        }
        for (const item of items) {
            const card = document.createElement('div');
            card.className = 'rf-card';
            card.innerHTML = `<span class="rf-icon"><img src="assets/folder.png" alt=""></span><div class="rf-info"><div class="rf-name">${esc(item.name)}</div><div class="rf-path">${esc(item.path)}</div></div><div class="rf-meta">${formatRelativeTime(item.ts)}</div><button class="rf-del" title="Remove">\u2715</button>`;
            card.addEventListener('click', async event => {
                if (!event.target.closest('.rf-del')) await openFolderByPath(context, item.path);
            });
            card.querySelector('.rf-del').addEventListener('click', event => {
                event.stopPropagation();
                saveRecentFolders(loadRecentFolders().filter(folder => folder.path !== item.path));
                renderRecentFolders(context);
            });
            list.appendChild(card);
        }
        context.refreshHistoryVisibility();
    }

    function clearRecentFolders(context) {
        const locations = loadRecentFolders().map(item => item.path);
        localStorage.removeItem(RECENT_KEY);
        localStorage.removeItem('mdv_last_dir');
        context.clearHistoryStorage('folder', locations);
        renderRecentFolders(context);
    }

    function syncCodePreviewButton() {
        const button = $('btn-code-preview');
        button.classList.toggle('active', codePreviewEnabled);
        button.setAttribute('aria-pressed', String(codePreviewEnabled));
        button.title = codePreviewEnabled ? 'Hide code files' : 'Show all text/code files (any non-binary file) and .png/.jpg images';
    }

    async function toggleGlobalCodePreview(context) {
        if (context.getActiveSource()?.source !== 'folder') return;
        const button = $('btn-code-preview');
        const targetSourceId = context.getActiveSource().sourceId;
        const previousFiles = context.getAllFiles();
        codePreviewEnabled = !codePreviewEnabled;
        syncCodePreviewButton();
        context.renderFileList();
        button.disabled = true;
        showLoader(codePreviewEnabled ? 'scanning code...' : 'hiding code...');
        try {
            const profile = codePreviewEnabled || codeScannedFolders.size ? 'all-text' : 'markdown';
            const scannedFiles = await window.electronAPI.scanDir(targetSourceId, '', profile);
            if (context.getActiveSource()?.sourceId !== targetSourceId) return;
            if (!scannedFiles) throw new Error('Code scan failed.');
            context.setAllFiles(scannedFiles.filter(isCodeVisible).sort((a, b) => a.relPath.localeCompare(b.relPath)));
            context.renderFileList();
            context.toast(codePreviewEnabled ? '\u2713 Code files shown' : '\u2713 Code files hidden');
            if (context.getCurrentView() !== 'raw') context.render();
        } catch {
            codePreviewEnabled = !codePreviewEnabled;
            if (context.getActiveSource()?.sourceId === targetSourceId) context.setAllFiles(previousFiles);
            syncCodePreviewButton();
            context.renderFileList();
            context.toast('\u26A0 Could not update code files');
        } finally {
            button.disabled = context.getActiveSource()?.source !== 'folder';
            hideLoader();
        }
    }

    function bindFileSystemEvents(context) {
        window.electronAPI.onFsAdd(data => {
            const activeSource = context.getActiveSource();
            const files = context.getAllFiles();
            if (activeSource?.source !== 'folder' || data.sourceId !== activeSource.sourceId || !isCodeVisible(data) || files.find(file => file.entryId === data.entryId)) return;
            files.push(data);
            files.sort((a, b) => a.relPath.localeCompare(b.relPath));
            context.setAllFiles(files);
            context.renderFileList();
            context.toast('\u2795 ' + data.name);
        });

        window.electronAPI.onFsChange(async data => {
            const activeSource = context.getActiveSource();
            if (activeSource?.source !== 'folder' || data.sourceId !== activeSource.sourceId) return;
            const files = context.getAllFiles();
            const index = files.findIndex(file => file.entryId === data.entryId);
            const tab = context.getOpenTabs().find(item => item.sourceId === data.sourceId && item.entryId === data.entryId);
            if (index === -1 && !tab) return;
            if (index !== -1) {
                files[index].size = data.size;
                files[index].mtime = data.mtime;
            }
            if (tab && !tab.isDirty) {
                const revision = tab.revision || 0;
                const previousContent = tab.content;
                const content = await window.electronAPI.readFile(data.entryId);
                const currentTab = context.getOpenTabs().find(item => item.id === tab.id);
                const sourceStillActive = context.getActiveSource()?.sourceId === data.sourceId;
                if (sourceStillActive && currentTab === tab && !tab.isDirty && (tab.revision || 0) === revision && tab.content === previousContent && content !== null && content !== tab.content) {
                    tab.content = content;
                    context.reloadActiveFolderTab(tab, content);
                }
            }
            if (context.getActiveSource()?.sourceId === data.sourceId) context.renderFileList();
        });

        window.electronAPI.onFsUnlink(data => {
            const activeSource = context.getActiveSource();
            const tabs = context.getOpenTabs();
            if (activeSource?.source !== 'folder' || data.sourceId !== activeSource.sourceId) return;
            if (!context.getAllFiles().some(file => file.entryId === data.entryId) && !tabs.some(tab => tab.entryId === data.entryId)) return;
            context.setAllFiles(context.getAllFiles().filter(file => file.entryId !== data.entryId));
            context.removeFileScroll('folder:' + data.path);
            context.renderFileList();
            context.markCurrentFileMissing(data);
            context.toast('\u2796 ' + data.path.split(/[\\/]/).pop());
        });
    }

    window.MarkdownViewer = Object.freeze({
        CODE_EXTENSIONS,
        IMAGE_MAX_BYTES,
        bindFileSystemEvents,
        clearCodeScans,
        clearRecentFolders,
        getCodeFolderSource,
        getCodeLang,
        isCodeFile,
        isCodePreviewEnabled,
        isCodeScanPending,
        isCodeVisible,
        isImageFile,
        isSupportedTextName,
        openFolderByPath,
        openFolderSource,
        pickFolder,
        renderRecentFolders,
        syncCodePreviewButton,
        toggleCodeScanForFolder,
        toggleGlobalCodePreview,
    });
})();
