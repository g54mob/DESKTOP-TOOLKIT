(function () {
    const loaderFrames = ['\u280B','\u2819','\u2839','\u2838','\u283C','\u2834','\u2826','\u2827','\u2807','\u280F'];
    let loaderTimer = null;
    let loaderFrame = 0;

    const $ = id => document.getElementById(id);
    const esc = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    const sourceEntryKey = (sourceId, entryId, fallback = '') => (sourceId || 'memory') + ':' + (entryId || fallback || 'untitled');
    const tabStorageKey = tab => tab.storageKey || sourceEntryKey(tab.sourceId, tab.entryId, tab.path || tab.name);

    function showLoader(label) {
        const element = $('sb-loader');
        const spinner = $('sb-loader-spin');
        if (!element || !spinner) return;
        loaderFrame = 0;
        spinner.textContent = loaderFrames[0] + ' ' + (label || 'loading\u2026');
        element.classList.add('active');
        document.body.classList.add('cursor-busy');
        clearInterval(loaderTimer);
        loaderTimer = setInterval(() => {
            loaderFrame = (loaderFrame + 1) % loaderFrames.length;
            spinner.textContent = loaderFrames[loaderFrame] + ' ' + (label || 'loading\u2026');
        }, 80);
    }

    function hideLoader() {
        clearInterval(loaderTimer);
        loaderTimer = null;
        const element = $('sb-loader');
        if (element) element.classList.remove('active');
        document.body.classList.remove('cursor-busy');
    }

    function formatRelativeTime(timestamp) {
        const minutes = Math.floor((Date.now() - timestamp) / 60000);
        const hours = Math.floor(minutes / 60);
        const days = Math.floor(hours / 24);
        if (days > 0) return days + 'd ago';
        if (hours > 0) return hours + 'h ago';
        if (minutes > 0) return minutes + 'm ago';
        return 'just now';
    }

    function formatSize(size) {
        return size < 1024 ? size + 'B' : (size / 1024).toFixed(1) + 'KB';
    }

    function makeTreeNode() {
        return { _files: [], _dirs: new Map() };
    }

    function createFileTree(files) {
        const tree = makeTreeNode();
        for (const file of files) {
            const parts = file.dir ? file.dir.split('/') : [];
            let node = tree;
            for (const part of parts) {
                if (!node._dirs.has(part)) node._dirs.set(part, makeTreeNode());
                node = node._dirs.get(part);
            }
            node._files.push(file);
        }
        return tree;
    }

    function countTreeFiles(node) {
        let count = node._files.length;
        for (const child of node._dirs.values()) count += countTreeFiles(child);
        return count;
    }

    function resolveRelativePath(basePath, reference) {
        try {
            const hashIndex = reference.indexOf('#');
            const hash = hashIndex >= 0 ? reference.slice(hashIndex) : '';
            const withoutHash = hashIndex >= 0 ? reference.slice(0, hashIndex) : reference;
            const pathPart = decodeURIComponent(withoutHash.split('?')[0]).replace(/\\/g, '/');
            const parts = (basePath.split('/').slice(0, -1).join('/') + '/' + pathPart).split('/');
            const resolved = [];
            for (const part of parts) {
                if (!part || part === '.') continue;
                if (part === '..') {
                    if (!resolved.length) return null;
                    resolved.pop();
                } else resolved.push(part);
            }
            return { path: resolved.join('/'), hash };
        } catch {
            return null;
        }
    }

    window.MDVUtils = Object.freeze({
        $,
        countTreeFiles,
        createFileTree,
        delay,
        esc,
        formatRelativeTime,
        formatSize,
        hideLoader,
        resolveRelativePath,
        showLoader,
        sourceEntryKey,
        tabStorageKey,
    });
})();
