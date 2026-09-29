(function () {
    const { $, esc, formatRelativeTime, hideLoader, showLoader } = window.MDVUtils;
    const RECENT_BUNDLES_KEY = 'mdv_recent_bundles';
    const RECENT_FOLDERS_KEY = 'mdv_recent_folders';
    const RECENT_MAX = 10;
    const sessionBundleHistory = [];
    let dialogBound = false;
    let inputBusy = false;

    function setStatus(message) {
        $('bundle-input-status').textContent = message || '';
    }

    function showInputDialog() {
        setStatus('');
        $('bundle-source-dialog').classList.add('show');
        setTimeout(() => $('bundle-url-input').focus(), 0);
    }

    function hideInputDialog() {
        if (inputBusy) return;
        $('bundle-source-dialog').classList.remove('show');
        setStatus('');
    }

    async function openResult(context, operation, label) {
        if (inputBusy) { setStatus('Another bundle source is already opening.'); return false; }
        inputBusy = true;
        let opened = false;
        setStatus(label);
        showLoader(label);
        try {
            const result = await operation;
            if (!result) { setStatus(''); return false; }
            if (result.error) {
                setStatus(result.error);
                context.toast('\u26A0 ' + result.error, 5000);
                return false;
            }
            await openBundleSource(context, result);
            opened = true;
            return true;
        } catch (err) {
            setStatus(err.message || 'Could not open packed bundle.');
            context.toast('\u26A0 Could not open packed bundle', 5000);
            return false;
        } finally {
            inputBusy = false;
            hideLoader();
            if (opened) hideInputDialog();
        }
    }

    function pickPackedBundle(context) {
        if (inputBusy) { setStatus('Another bundle source is already opening.'); return Promise.resolve(false); }
        if (!context.confirmSourceChange()) return Promise.resolve(false);
        return openResult(context, window.electronAPI.pickPackedFile(), 'Selecting local bundle...');
    }

    function openLocalPath(context, filePath) {
        if (inputBusy) { setStatus('Another bundle source is already opening.'); return Promise.resolve(false); }
        if (!filePath.trim()) { setStatus('Enter a local .txt file path.'); return Promise.resolve(false); }
        if (!context.confirmSourceChange()) return Promise.resolve(false);
        return openResult(context, window.electronAPI.openPackedFile(filePath.trim()), 'Opening local bundle...');
    }

    function openRawUrl(context, rawUrl) {
        if (inputBusy) { setStatus('Another bundle source is already opening.'); return Promise.resolve(false); }
        if (!rawUrl.trim()) { setStatus('Enter an HTTPS .txt URL.'); return Promise.resolve(false); }
        if (!context.confirmSourceChange()) return Promise.resolve(false);
        return openResult(context, window.electronAPI.openPackedUrl(rawUrl.trim()), 'Downloading packed bundle...');
    }

    function openPastedContent(context, content, sourceName) {
        if (inputBusy) { setStatus('Another bundle source is already opening.'); return Promise.resolve(false); }
        if (!content) { setStatus('Paste packed bundle contents first.'); return Promise.resolve(false); }
        if (!context.confirmSourceChange()) return Promise.resolve(false);
        return openResult(context, window.electronAPI.openPackedContent(content, sourceName.trim() || 'pasted-bundle.txt'), 'Indexing pasted bundle...');
    }

    // Reopens a pasted bundle that was cached to disk on a previous paste (see
    // isCachedPaste()) -- unlike openPastedContent(), no textarea input needed.
    function openPastedHistory(context, item) {
        if (inputBusy) { setStatus('Another bundle source is already opening.'); return Promise.resolve(false); }
        if (!context.confirmSourceChange()) return Promise.resolve(false);
        return openResult(context, window.electronAPI.openPackedHistory(item.location, item.name), 'Opening cached pasted bundle...');
    }

    function openDroppedFile(context, file) {
        if (!file || !/\.txt$/i.test(file.name)) { setStatus('Drop one packed .txt file.'); return Promise.resolve(false); }
        const filePath = window.electronAPI.getDroppedPath(file);
        if (!filePath) { setStatus('Could not access the dropped file path.'); return Promise.resolve(false); }
        $('bundle-path-input').value = filePath;
        return openLocalPath(context, filePath);
    }

    function bindDropTarget(element, context) {
        element.addEventListener('dragover', event => {
            event.preventDefault();
            event.stopPropagation();
            const files = [...(event.dataTransfer.files || [])];
            const valid = files.length === 0 || (files.length === 1 && /\.txt$/i.test(files[0].name));
            event.dataTransfer.dropEffect = valid ? 'copy' : 'none';
            element.classList.toggle('drag-active', valid);
            element.classList.toggle('drag-invalid', !valid);
        });
        element.addEventListener('dragleave', event => {
            event.preventDefault();
            event.stopPropagation();
            element.classList.remove('drag-active', 'drag-invalid');
        });
        element.addEventListener('drop', event => {
            event.preventDefault();
            event.stopPropagation();
            element.classList.remove('drag-active', 'drag-invalid');
            if (event.dataTransfer.files.length !== 1) { setStatus('Drop exactly one packed .txt file.'); return; }
            openDroppedFile(context, event.dataTransfer.files[0]);
        });
    }

    function loadRecentBundles() {
        try {
            const items = JSON.parse(localStorage.getItem(RECENT_BUNDLES_KEY) || '[]');
            return Array.isArray(items)
                ? items.filter(item => ['file', 'url', 'paste'].includes(item.kind) && typeof item.location === 'string' && typeof item.name === 'string')
                : [];
        } catch {
            return [];
        }
    }

    function saveRecentBundles(items) {
        localStorage.setItem(RECENT_BUNDLES_KEY, JSON.stringify(items.slice(0, RECENT_MAX)));
    }

    // Removal/dedup identity for a history item. Older entries (saved before `id`
    // existed) fall back to kind+location; new entries carry a per-add unique id,
    // which matters for "paste" since every pasted bundle shares the same
    // placeholder location ("Pasted content") and would otherwise collide.
    function sameHistoryItem(a, b) {
        return a.id && b.id ? a.id === b.id : (a.kind === b.kind && a.location === b.location);
    }

    function addRecentBundle(source, context) {
        const item = { id: source.sourceId, kind: source.sourceKind, location: source.path, name: source.name, ts: Date.now() };
        let sensitiveUrl = false;
        if (item.kind === 'url') {
            try {
                const parsed = new URL(item.location);
                sensitiveUrl = !!(parsed.search || parsed.hash);
            } catch { sensitiveUrl = true; }
        }
        if (sensitiveUrl) {
            // URLs carrying a query string or hash may embed tokens -- keep those
            // session-only so they never touch disk.
            const existing = sessionBundleHistory.findIndex(entry => sameHistoryItem(entry, item));
            if (existing !== -1) sessionBundleHistory.splice(existing, 1);
            sessionBundleHistory.unshift(item);
            sessionBundleHistory.splice(RECENT_MAX);
        } else if (['file', 'url', 'paste'].includes(item.kind)) {
            // Only the metadata (name/time) is persisted here -- the pasted body
            // itself is never stored, so the entry survives a restart but still
            // prompts the user to paste the content again when reopened.
            const items = item.kind === 'paste'
                ? loadRecentBundles()
                : loadRecentBundles().filter(entry => entry.kind !== item.kind || entry.location !== item.location);
            items.unshift(item);
            saveRecentBundles(items);
        }
        renderRecentBundles(context);
    }

    function refreshHistoryVisibility() {
        const folderItems = (() => {
            try { return JSON.parse(localStorage.getItem(RECENT_FOLDERS_KEY) || '[]'); }
            catch { return []; }
        })();
        const hasHistory = folderItems.length || loadRecentBundles().length || sessionBundleHistory.length;
        $('recent-folders').style.display = hasHistory ? '' : 'none';
    }

    function setHistoryTab(tabName) {
        const bundles = tabName === 'bundles';
        $('history-tab-folders').classList.toggle('active', !bundles);
        $('history-tab-bundles').classList.toggle('active', bundles);
        $('recent-folders-list').classList.toggle('active', !bundles);
        $('recent-bundles-list').classList.toggle('active', bundles);
        $('recent-folders-clear').style.display = bundles ? 'none' : '';
        $('recent-bundles-clear').style.display = bundles ? '' : 'none';
        localStorage.setItem('mdv_history_tab', bundles ? 'bundles' : 'folders');
    }

    function renderRecentBundles(context) {
        const list = $('recent-bundles-list');
        const items = [...sessionBundleHistory, ...loadRecentBundles()]
            .sort((a, b) => b.ts - a.ts)
            .slice(0, RECENT_MAX);
        list.innerHTML = '';
        if (!items.length) {
            list.innerHTML = '<div class="rf-card"><div class="rf-info"><div class="rf-path">No recent packed bundles.</div></div></div>';
            refreshHistoryVisibility();
            return;
        }
        for (const item of items) {
            const card = document.createElement('div');
            card.className = 'rf-card';
            card.innerHTML = `<span class="rf-icon"><img src="assets/bundle.png" alt=""></span><div class="rf-info"><div class="rf-name">${esc(item.name)}</div><div class="rf-path">${esc(item.location)}</div></div><div class="rf-meta"><div class="rf-kind">${esc(item.kind)}</div>${formatRelativeTime(item.ts)}</div><button class="rf-del" title="Remove">\u2715</button>`;
            card.addEventListener('click', async event => {
                if (event.target.closest('.rf-del')) return;
                if (item.kind === 'file') await openLocalPath(context, item.location);
                else if (item.kind === 'url') await openRawUrl(context, item.location);
                else if (isCachedPaste(item)) await openPastedHistory(context, item);
                else {
                    showInputDialog();
                    $('bundle-paste-name').value = item.name;
                    setStatus('Pasted bundle bodies are not stored. Paste the content again.');
                }
            });
            card.querySelector('.rf-del').addEventListener('click', event => {
                event.stopPropagation();
                const sessionIndex = sessionBundleHistory.indexOf(item);
                if (sessionIndex !== -1) sessionBundleHistory.splice(sessionIndex, 1);
                else saveRecentBundles(loadRecentBundles().filter(entry => !sameHistoryItem(entry, item)));
                if (isCachedPaste(item)) window.electronAPI.deleteHistoryFile(item.location);
                context.clearHistoryStorage('bundle', [item.location]);
                renderRecentBundles(context);
            });
            list.appendChild(card);
        }
        refreshHistoryVisibility();
    }

    // A "paste" entry whose location is a real cached file on disk (rather than
    // the legacy "Pasted content" placeholder) can be reopened directly.
    function isCachedPaste(item) {
        return item.kind === 'paste' && item.location && item.location !== 'Pasted content';
    }

    function clearRecentBundles(context) {
        const items = [...sessionBundleHistory, ...loadRecentBundles()];
        for (const item of items) if (isCachedPaste(item)) window.electronAPI.deleteHistoryFile(item.location);
        const locations = items.map(item => item.location);
        localStorage.removeItem(RECENT_BUNDLES_KEY);
        sessionBundleHistory.length = 0;
        context.clearHistoryStorage('bundle', locations);
        renderRecentBundles(context);
    }

    function quoteCommandValue(value) {
        return "'" + String(value || '').replace(/'/g, "''") + "'";
    }

    function buildUnpackCommand() {
        return 'node unpack.js -i ' + quoteCommandValue($('unpack-command-input').value)
            + ' -o ' + quoteCommandValue($('unpack-command-output').value)
            + ' -ignore ' + quoteCommandValue($('unpack-command-ignore').value);
    }

    function buildPackCommand() {
        return 'node pack.js -i ' + quoteCommandValue($('pack-command-input').value)
            + ' -o ' + quoteCommandValue($('pack-command-output').value)
            + ' -ignore ' + quoteCommandValue($('pack-command-ignore').value)
            + ' -copy -clean';
    }

    function updateCommandPreviews() {
        $('unpack-command-preview').textContent = buildUnpackCommand();
        $('pack-command-preview').textContent = buildPackCommand();
    }

    function showExtractDialog(context) {
        const source = context.getActiveSource();
        if (source?.source !== 'bundle') { context.toast('Open a packed bundle first'); return; }
        $('unpack-command-input').value = source.path || source.name;
        $('unpack-command-output').value = '';
        $('pack-command-input').value = '';
        $('pack-command-output').value = 'bundle.txt';
        $('pack-command-ignore').value = $('unpack-command-ignore').value;
        $('extract-bundle-status').textContent = source.sourceKind === 'file'
            ? ''
            : 'CLI unpack expects a local file path. Download remote content first if needed.';
        $('pack-command-panel').classList.remove('show');
        $('toggle-pack-command').textContent = 'Show Pack Command';
        updateCommandPreviews();
        $('extract-bundle-dialog').classList.add('show');
    }

    function hideExtractDialog() {
        $('extract-bundle-dialog').classList.remove('show');
    }

    async function extractBundleToFolder(context) {
        const source = context.getActiveSource();
        if (source?.source !== 'bundle') return;
        $('extract-bundle-status').textContent = 'Choose an output folder...';
        const result = await window.electronAPI.extractPackedBundle(source.sourceId, $('unpack-command-ignore').value);
        if (!result || result.canceled) { $('extract-bundle-status').textContent = 'Extraction canceled.'; return; }
        if (result.error) { $('extract-bundle-status').textContent = result.error; return; }
        $('extract-bundle-status').textContent = 'Extracted ' + result.written + ' entries to ' + result.outputDir
            + (result.overwritten ? ' | overwritten: ' + result.overwritten : '')
            + (result.skipped ? ' | skipped: ' + result.skipped : '');
        context.toast('\u2713 Extracted ' + result.written + ' bundle entries', 3500);
    }

    function bindInputDialog(context) {
        if (dialogBound) return;
        dialogBound = true;
        $('history-tab-folders').addEventListener('click', () => setHistoryTab('folders'));
        $('history-tab-bundles').addEventListener('click', () => setHistoryTab('bundles'));
        $('recent-bundles-clear').addEventListener('click', () => clearRecentBundles(context));
        setHistoryTab(localStorage.getItem('mdv_history_tab') === 'bundles' ? 'bundles' : 'folders');
        renderRecentBundles(context);
        $('btn-extract-bundle').addEventListener('click', () => showExtractDialog(context));
        $('extract-dialog-close').addEventListener('click', hideExtractDialog);
        $('extract-bundle-dialog').addEventListener('mousedown', event => {
            if (event.target === $('extract-bundle-dialog')) hideExtractDialog();
        });
        ['unpack-command-input', 'unpack-command-output', 'unpack-command-ignore', 'pack-command-input', 'pack-command-output', 'pack-command-ignore'].forEach(id => $(id).addEventListener('input', updateCommandPreviews));
        $('copy-unpack-command').addEventListener('click', async () => { await context.copyText(buildUnpackCommand()); context.toast('\u2713 Unpack command copied'); });
        $('copy-pack-command').addEventListener('click', async () => { await context.copyText(buildPackCommand()); context.toast('\u2713 Pack command copied'); });
        $('toggle-pack-command').addEventListener('click', () => {
            const panel = $('pack-command-panel');
            panel.classList.toggle('show');
            $('toggle-pack-command').textContent = panel.classList.contains('show') ? 'Hide Pack Command' : 'Show Pack Command';
        });
        $('extract-choose-folder').addEventListener('click', () => extractBundleToFolder(context));
        $('bundle-dialog-close').addEventListener('click', hideInputDialog);
        $('bundle-source-dialog').addEventListener('mousedown', event => {
            if (event.target === $('bundle-source-dialog')) hideInputDialog();
        });
        $('bundle-open-url').addEventListener('click', () => openRawUrl(context, $('bundle-url-input').value));
        $('bundle-browse-file').addEventListener('click', () => pickPackedBundle(context));
        $('bundle-open-path').addEventListener('click', () => openLocalPath(context, $('bundle-path-input').value));
        $('bundle-open-paste').addEventListener('click', () => openPastedContent(context, $('bundle-paste-content').value, $('bundle-paste-name').value));
        $('bundle-url-input').addEventListener('keydown', event => {
            if (event.key === 'Enter') openRawUrl(context, event.target.value);
        });
        $('bundle-path-input').addEventListener('keydown', event => {
            if (event.key === 'Enter') openLocalPath(context, event.target.value);
        });
        document.addEventListener('keydown', event => {
            if (event.key !== 'Escape') return;
            if ($('bundle-source-dialog').classList.contains('show')) hideInputDialog();
            if ($('extract-bundle-dialog').classList.contains('show')) hideExtractDialog();
        });
        bindDropTarget($('bundle-source-dialog'), context);
        bindDropTarget($('bundle-file-drop'), context);
        bindDropTarget($('btn-open-bundle'), context);
    }

    async function openBundleSource(context, source) {
        const generation = context.nextSourceGeneration();
        context.setActiveSource(source);
        context.setWatchedDir(null);
        context.resetSourceTabs();
        context.applyReadOnly(true);
        context.clearCodeScans();
        const files = source.entries.sort((a, b) => {
            if (a.isMeta !== b.isMeta) return a.isMeta ? 1 : -1;
            return a.relPath.localeCompare(b.relPath);
        });
        context.setAllFiles(files);
        $('sidebar-dir').readOnly = true;
        $('sidebar-dir').value = source.name;
        $('sidebar-dir').title = source.path;
        $('btn-code-preview').disabled = true;
        $('sb-source').textContent = 'bundle';
        $('sb-watch').textContent = 'off';
        context.showSourceWorkspace();
        addRecentBundle(source, context);
        renderBundleMetadata(source);
        context.collapseAllFolders();
        context.renderFileList();
        if (files.length) await context.openFile(files[0]);
        if (!context.isSourceCurrent(generation, source.sourceId)) return;
        hideLoader();
        context.toast('\u2713 Opened read-only bundle: ' + source.name);
    }

    function renderBundleMetadata(source) {
        const metadata = source.metadata;
        const warnings = source.warnings.length
            ? '<div class="bundle-warning">' + esc(source.warnings.join(' ')) + '</div>'
            : '';
        const packedAt = metadata.packedAt ? '<br>Packed: ' + esc(metadata.packedAt) : '';
        $('bundle-meta').innerHTML = '<strong>READ-ONLY PACKED BUNDLE</strong><br>'
            + esc(metadata.sourceFilename) + '<br>'
            + Number(metadata.packedFileCount).toLocaleString() + ' files | '
            + Number(metadata.characterCount).toLocaleString() + ' chars'
            + packedAt + warnings
            + '<div class="bundle-warning">Delimiter limitation: ' + esc(source.collisionHelp) + '</div>';
        $('bundle-meta').classList.add('show');
    }

    async function readEntry(fileInfo) {
        return window.electronAPI.readPackedEntry(fileInfo.sourceId, fileInfo.entryId);
    }

    window.UnpackViewer = Object.freeze({
        bindInputDialog,
        buildPackCommand,
        buildUnpackCommand,
        clearRecentBundles,
        extractBundleToFolder,
        hideExtractDialog,
        hideInputDialog,
        openBundleSource,
        openDroppedFile,
        openLocalPath,
        openPastedContent,
        openPastedHistory,
        openRawUrl,
        pickPackedBundle,
        readEntry,
        refreshHistoryVisibility,
        renderBundleMetadata,
        renderRecentBundles,
        setHistoryTab,
        showExtractDialog,
        showInputDialog,
    });
})();
