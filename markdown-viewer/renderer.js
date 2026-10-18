/* --------------------------------------------------------------
   Markdown.View -- Electron Renderer
   All markdown rendering, TOC, editor, tabs, file sidebar logic
   -------------------------------------------------------------- */

/* -- Deps (bundled via local browser builds) --------------- */
const mdParser = window.marked;
const syntaxHighlighter = window.hljs;
const sanitizer = window.DOMPurify;

/* -- Utilities and source modules ------------------------- */
const { $, countTreeFiles, createFileTree, esc, formatSize, hideLoader, resolveRelativePath, showLoader, sourceEntryKey, tabStorageKey } = window.MDVUtils;
const { IMAGE_MAX_BYTES, getCodeFolderSource, getCodeLang, isCodeFile, isCodePreviewEnabled, isCodeScanPending, isImageFile, isSupportedTextName } = window.MarkdownViewer;

/* -- State ------------------------------------------------- */
const VIEW_MODES = new Set(['raw', 'preview', 'split']);
const EXTENSION_VIEW_KEY = 'mdv_view_by_extension';
const storedInitialView = localStorage.getItem('mdv_tab');
let MD = '';
let curTab        = VIEW_MODES.has(storedInitialView) ? storedInitialView : 'preview';
let fname         = 'untitled.md';
let currentFilePath = null;   // absolute path of currently open folder file
let currentEntryId  = null;
let currentRelPath  = null;
let currentSource   = 'memory';
let currentReadOnly = false;
let activeSource    = null;
let watchedDir      = null;   // absolute path of watched directory
let allFiles        = [];     // array of explicit source-aware file records
let folderOpenGeneration = 0;
let renderPending   = false;
let tocObserver     = null;
let sidebarSearchQ  = '';
let sidebarExtFilter = 'all';  // 'all' or a fileKindKey() value ('' = no extension)
let isDirty         = false;
const autoSaveTimers = new Map();

// File tabs
let openTabs = [];       // [{id, path, name, content, isDirty, scrollTop, viewTab}]
let activeTabId = null;
let tabIdCounter = 0;
let openRequestCounter = 0;
let latestOpenRequestKey = null;
const pendingOpenRequests = new Map();

// Persistent scroll memory: { filePath: { scrollTop, viewTab } }
const SCROLL_KEY = 'mdv_scroll_mem';
function extensionKey(filePath) {
    const name = String(filePath || '').split(/[\\/]/).pop().split(/[?#]/)[0].toLowerCase();
    const dot = name.lastIndexOf('.');
    return dot > 0 && dot < name.length - 1 ? name.slice(dot) : '[no-extension]';
}
function loadExtensionViews() {
    try {
        const stored = JSON.parse(localStorage.getItem(EXTENSION_VIEW_KEY) || '{}');
        if (!stored || Array.isArray(stored) || typeof stored !== 'object') return {};
        return Object.fromEntries(Object.entries(stored).filter(([key, view]) => key.length <= 32 && VIEW_MODES.has(view)));
    } catch { return {}; }
}
const extensionViews = loadExtensionViews();
function preferredExtensionView(filePath) {
    return extensionViews[extensionKey(filePath)] || 'preview';
}
function rememberExtensionView(filePath, view) {
    if (!filePath || !VIEW_MODES.has(view)) return;
    extensionViews[extensionKey(filePath)] = view;
    localStorage.setItem(EXTENSION_VIEW_KEY, JSON.stringify(extensionViews));
}
function loadScrollMem() { try { return JSON.parse(localStorage.getItem(SCROLL_KEY) || '{}'); } catch { return {}; } }
function saveScrollMem(mem) { localStorage.setItem(SCROLL_KEY, JSON.stringify(mem)); }
function saveFileScroll(filePath, scrollTop, viewTab) {
    if (!filePath) return;
    const mem = loadScrollMem();
    mem[filePath] = { scrollTop, viewTab };
    saveScrollMem(mem);
}
function getFileScroll(filePath) {
    if (!filePath) return null;
    return loadScrollMem()[filePath] || null;
}
function removeFileScroll(filePath) {
    const mem = loadScrollMem();
    delete mem[filePath];
    saveScrollMem(mem);
}
function pruneScrollMem(validPaths) {
    const mem = loadScrollMem();
    const validSet = new Set(validPaths);
    const folderPrefix = watchedDir ? 'folder:' + watchedDir.replace(/[\\/]+$/, '') : null;
    let changed = false;
    for (const key of Object.keys(mem)) {
        const belongsToCurrentFolder = folderPrefix && (key.startsWith(folderPrefix + '\\') || key.startsWith(folderPrefix + '/'));
        if (belongsToCurrentFolder && !validSet.has(key)) { delete mem[key]; changed = true; }
    }
    if (changed) saveScrollMem(mem);
}

function clearHistoryStorage(kind, locations) {
    const prefixes = locations.filter(Boolean).map(location => kind + ':' + location);
    const matches = key => prefixes.some(prefix => key === prefix || key.startsWith(prefix + '::') || key.startsWith(prefix + '\\') || key.startsWith(prefix + '/'));
    const mem = loadScrollMem();
    for (const key of Object.keys(mem)) if (matches(key)) delete mem[key];
    saveScrollMem(mem);
    for (const key of [...pinnedPaths]) if (matches(key)) pinnedPaths.delete(key);
    localStorage.setItem(PINNED_KEY, JSON.stringify([...pinnedPaths]));
}

// Theme is fixed to dark (the light/dark toggle was removed). Drop any stale
// persisted preference so a previously stored 'light' can't stick.
localStorage.removeItem('mdv_theme');
document.documentElement.dataset.theme = 'dark';

/* -- Refs -------------------------------------------------- */
const landing      = $('landing');
const landCard     = $('land-card');
const landTA       = $('land-ta');
const workspace    = $('workspace');
const rawEditor    = $('raw-editor');
const splitEd      = $('split-editor');
const lnums        = $('lnums');
const splitLnums   = $('split-lnums');
const prevBody     = $('prev-body');
const splitPrev    = $('split-prev-body');
const tocEl        = $('toc');
const tocNav       = $('toc-nav');
const tabs         = $('tabs');
const pill         = $('tab-pill');
const fileSidebar  = $('file-sidebar');
const fileList     = $('file-list');
const fileTabsBar  = $('file-tabs-bar');


const sourceContext = {
    applyReadOnly,
    clearCodeScans: window.MarkdownViewer.clearCodeScans,
    clearHistoryStorage,
    collapseAllFolders,
    confirmSourceChange,
    copyText: text => doCopy(text),
    getActiveSource: () => activeSource,
    getAllFiles: () => allFiles,
    getCurrentEntryId: () => currentEntryId,
    getCurrentView: () => curTab,
    getOpenTabs: () => openTabs,
    isSourceCurrent: (generation, sourceId) => generation === folderOpenGeneration && activeSource?.sourceId === sourceId,
    nextSourceGeneration: () => ++folderOpenGeneration,
    markCurrentFileMissing,
    openFile,
    pruneScrollMem,
    refreshHistoryVisibility: window.UnpackViewer.refreshHistoryVisibility,
    reloadActiveFolderTab,
    removeFileScroll,
    render,
    renderFileList,
    resetSourceTabs,
    setActiveSource: source => { activeSource = source; },
    setAllFiles: files => { allFiles = files; },
    setWatchedDir: directory => { watchedDir = directory; },
    showSourceWorkspace,
    toast,
};

const pickFolder = () => window.MarkdownViewer.pickFolder(sourceContext);
const openFolderByPath = directory => window.MarkdownViewer.openFolderByPath(sourceContext, directory);
const openFolderSource = source => window.MarkdownViewer.openFolderSource(sourceContext, source);
const toggleCodeScanForFolder = folder => window.MarkdownViewer.toggleCodeScanForFolder(sourceContext, folder);
const pickPackedBundle = () => window.UnpackViewer.showInputDialog();
const openBundleSource = source => window.UnpackViewer.openBundleSource(sourceContext, source);
const renderRecentFolders = () => window.MarkdownViewer.renderRecentFolders(sourceContext);
const renderRecentBundles = () => window.UnpackViewer.renderRecentBundles(sourceContext);
window.MarkdownViewer.bindFileSystemEvents(sourceContext);
window.UnpackViewer.bindInputDialog(sourceContext);

/* -- HLSL / ShaderLab grammar ------------------------------- */
// highlight.js ships no shader grammar; one definition covers .shader files
// (ShaderLab blocks wrapping HLSL/Cg) and bare .hlsl/.cginc/.compute sources.
// disableAutodetect keeps it from claiming unlabelled C-like fences.
syntaxHighlighter.registerLanguage('hlsl', hljs => ({
    name: 'HLSL',
    aliases: ['shaderlab', 'shader', 'cginc', 'hlsli', 'compute', 'cg'],
    disableAutodetect: true,
    keywords: {
        keyword: [
            'Shader', 'Properties', 'SubShader', 'Pass', 'UsePass', 'GrabPass', 'Tags', 'LOD', 'Name',
            'Cull', 'ZWrite', 'ZTest', 'ZClip', 'Offset', 'Blend', 'BlendOp', 'ColorMask', 'AlphaToMask',
            'Stencil', 'Ref', 'Comp', 'ReadMask', 'WriteMask', 'Fail', 'ZFail', 'Lighting', 'Fog',
            'Fallback', 'FallBack', 'CustomEditor', 'Dependency', 'Category', 'PackageRequirements',
            'HLSLPROGRAM', 'ENDHLSL', 'HLSLINCLUDE', 'CGPROGRAM', 'ENDCG', 'CGINCLUDE', 'GLSLPROGRAM', 'ENDGLSL',
            'struct', 'cbuffer', 'tbuffer', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case',
            'default', 'break', 'continue', 'discard', 'in', 'out', 'inout', 'uniform', 'static', 'const',
            'volatile', 'extern', 'shared', 'groupshared', 'precise', 'nointerpolation', 'linear', 'centroid',
            'noperspective', 'sample', 'typedef', 'register', 'packoffset', 'inline', 'row_major', 'column_major',
        ],
        literal: [
            'true', 'false', 'On', 'Off', 'Back', 'Front', 'Less', 'Greater', 'LEqual', 'GEqual', 'Equal',
            'NotEqual', 'Always', 'Never', 'One', 'Zero', 'SrcColor', 'SrcAlpha', 'DstColor', 'DstAlpha',
            'OneMinusSrcColor', 'OneMinusSrcAlpha', 'OneMinusDstColor', 'OneMinusDstAlpha',
            'Keep', 'Replace', 'IncrSat', 'DecrSat', 'Invert', 'IncrWrap', 'DecrWrap', 'Add', 'Sub', 'RevSub',
        ],
        type: [
            'void', 'string', 'matrix', 'vector', 'sampler', 'sampler1D', 'sampler2D', 'sampler3D', 'samplerCUBE',
            'SamplerState', 'SamplerComparisonState', 'Texture1D', 'Texture2D', 'Texture3D', 'TextureCube',
            'Texture2DArray', 'TextureCubeArray', 'RWTexture2D', 'RWTexture3D', 'Buffer', 'RWBuffer',
            'StructuredBuffer', 'RWStructuredBuffer', 'ByteAddressBuffer', 'RWByteAddressBuffer',
            'AppendStructuredBuffer', 'ConsumeStructuredBuffer',
            'Color', 'Float', 'Range', 'Int', 'Integer', 'Vector', '2D', '3D', 'Cube', '2DArray', 'CubeArray',
        ],
    },
    contains: [
        hljs.C_LINE_COMMENT_MODE,
        hljs.C_BLOCK_COMMENT_MODE,
        hljs.QUOTE_STRING_MODE,
        { scope: 'meta', begin: /#\s*[a-z_]+\b/, end: /$/, contains: [hljs.QUOTE_STRING_MODE, hljs.C_LINE_COMMENT_MODE, hljs.C_BLOCK_COMMENT_MODE] },
        // ShaderLab property drawers / HLSL attributes at line start: [MainColor], [Toggle(_X)], [numthreads(8,8,1)]
        { scope: 'meta', match: /^\s*\[[A-Za-z]\w*(?:\([^)\n]*\))?\]/ },
        { scope: 'type', match: /\b(?:bool|int|uint|dword|half|float|double|fixed|min16float|min10float|min16int|min12int|min16uint)(?:[1-4](?:x[1-4])?)?\b/ },
        { scope: 'symbol', match: /\b(?:SV_[A-Za-z]+\d*|(?:POSITION|NORMAL|TANGENT|BINORMAL|TEXCOORD|COLOR|PSIZE|BLENDWEIGHT|BLENDINDICES|DEPTH)\d*|VFACE|VPOS)\b/ },
        { scope: 'title.function', match: /\b(?:abs|acos|all|any|asin|atan|atan2|ceil|clamp|clip|cos|cosh|cross|ddx|ddy|degrees|determinant|distance|dot|exp|exp2|faceforward|floor|fmod|frac|frexp|fwidth|isfinite|isinf|isnan|ldexp|length|lerp|log|log10|log2|mad|max|min|modf|mul|normalize|pow|radians|rcp|reflect|refract|round|rsqrt|saturate|sign|sin|sincos|sinh|smoothstep|sqrt|step|tan|tanh|tex2D|tex2Dlod|tex2Dproj|tex3D|texCUBE|transpose|trunc|asfloat|asint|asuint|countbits|firstbithigh|firstbitlow|reversebits)(?=\s*\()/ },
        hljs.C_NUMBER_MODE,
    ],
}));

/* -- marked.js renderer ------------------------------------ */
const renderer = new mdParser.Renderer();
let headingSlugCounts = new Map();

renderer.heading = function(text, level) {
    const baseSlug = text
        .replace(/<[^>]+>/g, '')
        .toLowerCase()
        .replace(/[^\w\s-]/g, '')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .trim() || 'heading';
    const count = headingSlugCounts.get(baseSlug) || 0;
    headingSlugCounts.set(baseSlug, count + 1);
    const slug = count ? baseSlug + '-' + (count + 1) : baseSlug;
    return `<h${level} id="${slug}">${text}<a class="h-link" href="#${slug}" aria-hidden="true">#</a></h${level}>\n`;
};

renderer.code = function(code, lang) {
    // Mermaid diagrams
    if (lang && lang.toLowerCase() === 'mermaid') {
        return `<div class="mermaid-wrap"><pre class="mermaid">${esc(code)}</pre></div>\n`;
    }
    const raw = code.replace(/\t/g, '    ');
    const vl = lang && syntaxHighlighter.getLanguage(lang) ? lang : null;
    let hl;
    try { hl = vl ? syntaxHighlighter.highlight(raw, { language: vl }).value : syntaxHighlighter.highlightAuto(raw).value; }
    catch(e) { hl = esc(raw); }
    const badge = vl || (lang ? esc(lang) : 'text');
    const enc = encodeURIComponent(code);
    return `<pre><div class="code-hdr"><span class="lang-badge">${badge}</span><button class="ccopy" data-code="${esc(enc)}">\u2398 Copy</button></div><code class="hljs">${hl}</code></pre>\n`;
};

renderer.codespan = function(code) { return `<code>${code}</code>`; };

renderer.table = function(header, body) {
    return `<div class="tbl-wrap"><table><thead>${header}</thead><tbody>${body}</tbody></table></div>\n`;
};

renderer.image = function(href, title, text) {
    if (!href) return esc(text || '');
    const titleAttr = title ? ` title="${esc(title)}"` : '';
    if (/^https?:\/\//i.test(href)) return `<span class="blocked-image">[remote image blocked: ${esc(text || href)}]</span>`;
    if (/^data:image\/(png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(href)) return `<img src="${esc(href)}" alt="${esc(text)}"${titleAttr} loading="lazy" />\n`;
    if (currentSource === 'folder' && currentEntryId && !/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('//')) {
        return `<img data-local-src="${esc(href)}" alt="${esc(text)}"${titleAttr} loading="lazy" />\n`;
    }
    return `<span class="blocked-image">[image blocked: ${esc(text || href)}]</span>`;
};

renderer.link = function(href, title, text) {
    if (!href) return text;
    const titleAttr = title ? ` title="${esc(title)}"` : '';
    if (href.startsWith('#')) return `<a href="${esc(href)}"${titleAttr}>${text}</a>`;
    if (/^(https?:|mailto:)/i.test(href)) return `<a href="#" data-external-href="${esc(href)}"${titleAttr}>${text}</a>`;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith('//')) return `<a href="#" data-relative-href="${esc(href)}"${titleAttr}>${text}</a>`;
    return `<span class="blocked-link"${titleAttr}>${text}</span>`;
};

renderer.blockquote = function(quote) {
    const types = { NOTE:'\uD83D\uDCAC', TIP:'\uD83D\uDCA1', WARNING:'\u26A0\uFE0F', IMPORTANT:'\u2757', CAUTION:'\uD83D\uDD25' };
    const m = quote.match(/<p>\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\](.*?)<\/p>/is);
    if (m) {
        const type = m[1].toUpperCase();
        const rest = m[2].trim();
        const body = quote
            .replace(/<p>\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\].*?<\/p>/is, rest ? `<p>${rest}</p>` : '');
        return `<blockquote data-callout="${type}"><p><strong>${types[type] || '!'} ${type}</strong></p>${body}</blockquote>\n`;
    }
    return `<blockquote>${quote}</blockquote>\n`;
};

let mdvTaskIdx = 0;
renderer.listitem = function(text, task, checked) {
    if (task) {
        text = text.replace(/^<input[^>]*>/, '');
        const i = mdvTaskIdx++;
        return `<li class="task-item"><input type="checkbox" class="task-cb" data-task-index="${i}"${checked ? ' checked' : ''} />${text}</li>\n`;
    }
    return `<li>${text}</li>\n`;
};

mdParser.use({ renderer, gfm: true, breaks: false, pedantic: false });

/* -- Footnote pre-processing ------------------------------- */
function processFootnotes(src) {
    const defs = {};
    const defRe = /^\[\^([^\]]+)\]:\s*([^\r\n]*(?:\r?\n(?: {2,}|\t)[^\r\n]*)*)/gm;
    let m;
    while ((m = defRe.exec(src)) !== null) defs[m[1]] = m[2].trim();
    if (!Object.keys(defs).length) return src;

    const order = [];
    let out = src.replace(/\[\^([^\]]+)\](?!:)/g, (_, lbl) => {
        if (defs[lbl] === undefined) return `[^${lbl}]`;
        if (!order.includes(lbl)) order.push(lbl);
        const n = order.indexOf(lbl) + 1;
        return `<sup><a class="fn-ref" href="#fn-${lbl}" id="fnref-${lbl}">[${n}]</a></sup>`;
    });
    out = out.replace(/^\[\^[^\]]+\]:\s*[^\r\n]*(?:\r?\n(?: {2,}|\t)[^\r\n]*)*/gm, '');

    if (order.length) {
        let sec = '\n\n<div class="footnotes"><hr/><ol>';
        order.forEach(lbl => {
            sec += `<li class="fn-item" id="fn-${lbl}">${defs[lbl]} <a href="#fnref-${lbl}" class="fn-ref">\u21A9</a></li>`;
        });
        sec += '</ol></div>';
        out += sec;
    }
    return out;
}

/* -- Math-ish pre-processing ------------------------------- */
function processMath(src) {
    src = src.replace(/\$\$([^$]+?)\$\$/gs, (_, inner) =>
        `<div class="math-block">${esc(inner.trim())}</div>`);
    src = src.replace(/\$([^$\n]+?)\$/g, (_, inner) =>
        `<span class="math-inline">${esc(inner.trim())}</span>`);
    return src;
}

/* -- YAML frontmatter stripping ---------------------------- */
function stripFrontmatter(src) {
    // Match --- at very start, YAML block, closing ---
    const m = src.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    if (!m) return { body: src, meta: null };
    let meta = null;
    try {
        // Parse simple key: value pairs from frontmatter
        const obj = {};
        m[1].split('\n').forEach(line => {
            const kv = line.match(/^(\w[\w-]*):\s*(.+)/);
            if (kv) obj[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
        });
        meta = obj;
    } catch { /* ignore parse errors */ }
    return { body: src.slice(m[0].length), meta };
}

function sanitizePreview(html) {
    const clean = sanitizer.sanitize(html, {
        FORBID_TAGS: ['script', 'style', 'iframe', 'frame', 'object', 'embed', 'form', 'meta', 'link', 'base', 'template', 'video', 'audio', 'source'],
        FORBID_ATTR: ['style'],
    });
    const template = document.createElement('template');
    template.innerHTML = clean;
    template.content.querySelectorAll('a').forEach(anchor => {
        const href = anchor.getAttribute('href') || '';
        if (!href.startsWith('#')) anchor.setAttribute('href', '#');
    });
    template.content.querySelectorAll('img').forEach(image => {
        const src = image.getAttribute('src') || '';
        const safeData = /^data:image\/(png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(src);
        if (!safeData) image.removeAttribute('src');
    });
    template.content.querySelectorAll('input').forEach(input => {
        if (!input.classList.contains('task-cb') || input.type !== 'checkbox') input.remove();
    });
    return template.innerHTML;
}

/* -- Main render ------------------------------------------- */
function renderMD(src) {
    headingSlugCounts = new Map();
    const { body, meta } = stripFrontmatter(src);
    let processed = processFootnotes(body);
    processed = processMath(processed);
    // Show frontmatter as a subtle info block if present
    let fmHtml = '';
    if (meta) {
        const entries = Object.entries(meta).map(([k,v]) => `<span class="fm-key">${esc(k)}:</span> ${esc(v)}`).join('<br>');
        fmHtml = `<div class="frontmatter-block">${entries}</div>\n`;
    }
    try { return sanitizePreview(fmHtml + mdParser.parse(processed)); }
    catch(e) { return `<pre>Parse error: ${esc(e.message)}</pre>`; }
}

// Initialize mermaid on the retro palette: dark grey faces, a phosphor-green
// accent and the 16-colour VGA hues used for syntax elsewhere in the UI.
if (typeof mermaid !== 'undefined') {
    mermaid.initialize({
        startOnLoad: false,
        theme: 'base',
        securityLevel: 'strict',
        flowchart: { htmlLabels: false },
        themeVariables: {
            // Fonts -- the faces Windows actually shipped
            fontFamily: "Tahoma, 'MS Sans Serif', Verdana, sans-serif",
            fontSize: '13px',
            // Background: the sunken well the diagram sits in
            darkMode: true,
            background: '#141414',
            mainBkg: '#3a3a3a',
            // Node colours -- panel faces with coloured borders
            primaryColor: '#3a3a3a',
            primaryTextColor: '#e6e6e6',
            primaryBorderColor: '#ff4444',
            secondaryColor: '#303030',
            secondaryTextColor: '#e6e6e6',
            secondaryBorderColor: '#c8a2ff',
            tertiaryColor: '#474747',
            tertiaryTextColor: '#e6e6e6',
            tertiaryBorderColor: '#6cb6ff',
            // Lines and edges
            lineColor: '#9d9d9d',
            textColor: '#e6e6e6',
            // Notes: the classic tooltip yellow
            noteBkgColor: '#ffffe1',
            noteTextColor: '#000000',
            noteBorderColor: '#000000',
            // Actor/sequence
            actorBkg: '#3a3a3a',
            actorBorder: '#ff4444',
            actorTextColor: '#e6e6e6',
            actorLineColor: '#9d9d9d',
            signalColor: '#e6e6e6',
            signalTextColor: '#e6e6e6',
            // Pie -- VGA primaries
            pie1: '#ff4444',
            pie2: '#6cb6ff',
            pie3: '#ff9ec4',
            pie4: '#ffb86c',
            pie5: '#c8a2ff',
            pie6: '#ff6b6b',
            pie7: '#ffd866',
            pie8: '#9d9d9d',
            // Labels
            labelColor: '#e6e6e6',
            labelTextColor: '#e6e6e6',
            // Section
            sectionBkgColor: '#3a3a3a',
            sectionBkgColor2: '#303030',
            altSectionBkgColor: '#474747',
            // Task (gantt)
            taskBkgColor: '#3a3a3a',
            taskTextColor: '#e6e6e6',
            taskBorderColor: '#9d9d9d',
            activeTaskBkgColor: '#7a1414',
            activeTaskBorderColor: '#ff4444',
            doneTaskBkgColor: '#303030',
            doneTaskBorderColor: '#6e6e6e',
            // Cluster
            clusterBkg: '#1f1f1f',
            clusterBorder: '#737373',
            // Title
            titleColor: '#ff4444',
        },
    });
}

function renderMermaidBlocks(container = document) {
    if (typeof mermaid === 'undefined') return;
    container.querySelectorAll('pre.mermaid').forEach((el, i) => {
        if (el.dataset.processed) return;
        el.dataset.processed = '1';
        const code = el.textContent;
        const id = 'mermaid-' + (container.id || 'document') + '-' + Date.now() + '-' + i;
        try {
            mermaid.render(id, code).then(({ svg }) => {
                const cleanSvg = sanitizer.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true }, FORBID_TAGS: ['script', 'foreignObject'] });
                el.innerHTML = cleanSvg;
                // Click to open fullscreen overlay
                const wrap = el.closest('.mermaid-wrap');
                if (wrap) wrap.addEventListener('click', () => openMermaidOverlay(cleanSvg));
            }).catch(() => {
                el.innerHTML = '<span style="color:var(--red)">Mermaid render error</span>';
            });
        } catch { /* mermaid not ready */ }
    });
}

/* -- Mermaid fullscreen overlay (zoom + pan via SVG viewBox -- crisp text) - */
const mermaidOverlay = $('mermaid-overlay');
const mermaidInner  = $('mermaid-overlay-inner');
const mermaidZoomEl = $('mermaid-overlay-zoom');
let mOverlayOpen = false, mPanning = false, mStartX = 0, mStartY = 0;
// viewBox state: vx,vy = top-left of visible area in SVG coords, vw,vh = visible size
let vx = 0, vy = 0, vw = 0, vh = 0, svgNatW = 0, svgNatH = 0;

function openMermaidOverlay(svgHtml) {
    mermaidInner.innerHTML = sanitizer.sanitize(svgHtml, { USE_PROFILES: { svg: true, svgFilters: true }, FORBID_TAGS: ['script', 'foreignObject'] });
    const svg = mermaidInner.querySelector('svg');
    if (!svg) return;
    mermaidOverlay.classList.add('show');
    mOverlayOpen = true;
    // Get native SVG size
    svgNatW = svg.viewBox?.baseVal?.width || (/^\d+(\.\d+)?$/.test(svg.getAttribute('width') || '') ? parseFloat(svg.getAttribute('width')) : 0) || 800;
    svgNatH = svg.viewBox?.baseVal?.height || (/^\d+(\.\d+)?$/.test(svg.getAttribute('height') || '') ? parseFloat(svg.getAttribute('height')) : 0) || 600;
    // Make SVG fill the overlay with no aspect ratio constraint
    svg.removeAttribute('width');
    svg.removeAttribute('height');
    svg.style.width = '100%';
    svg.style.height = '100%';
    svg.setAttribute('preserveAspectRatio', 'xMinYMin slice');
    // Match viewBox aspect ratio to screen so pan works in both directions
    const screenAR = mermaidOverlay.clientWidth / mermaidOverlay.clientHeight;
    const svgAR = svgNatW / svgNatH;
    if (screenAR > svgAR) {
        // Screen is wider -- expand width to match
        vw = svgNatH * screenAR; vh = svgNatH;
        vx = -(vw - svgNatW) / 2; vy = 0;
    } else {
        // Screen is taller -- expand height to match
        vw = svgNatW; vh = svgNatW / screenAR;
        vx = 0; vy = -(vh - svgNatH) / 2;
    }
    svg.setAttribute('viewBox', `${vx} ${vy} ${vw} ${vh}`);
    mermaidZoomEl.textContent = '100%';
}

function closeMermaidOverlay() {
    mermaidOverlay.classList.remove('show');
    mOverlayOpen = false;
    mermaidInner.innerHTML = '';
}

function applyViewBox() {
    const svg = mermaidInner.querySelector('svg');
    if (!svg) return;
    svg.setAttribute('viewBox', `${vx} ${vy} ${vw} ${vh}`);
    const zoom = Math.round((svgNatW / vw) * 100);
    mermaidZoomEl.textContent = zoom + '%';
}

// Scroll to zoom toward cursor
mermaidOverlay.addEventListener('wheel', e => {
    if (!mOverlayOpen) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 0.85 : 1.18;
    const clamp = Math.max(0.05, Math.min(20, (vw * factor) / svgNatW));
    const newW = svgNatW * clamp;
    const newH = vh * (newW / vw); // maintain current aspect ratio
    // Mouse position in SVG coords (the point under cursor)
    const rect = mermaidOverlay.getBoundingClientRect();
    const mx = vx + (e.clientX - rect.left) / rect.width * vw;
    const my = vy + (e.clientY - rect.top) / rect.height * vh;
    // After zoom, reposition so (mx,my) stays at the same screen pixel
    const fx = (e.clientX - rect.left) / rect.width;
    const fy = (e.clientY - rect.top) / rect.height;
    vx = mx - fx * newW;
    vy = my - fy * newH;
    vw = newW;
    vh = newH;
    applyViewBox();
}, { passive: false });

// Pan via drag -- pointerdown on overlay (inner SVG has pointer-events:none so events reach here)
mermaidOverlay.addEventListener('pointerdown', e => {
    if (!mOverlayOpen) return;
    if (e.target.closest('#mermaid-toolbar')) return;
    mPanning = true;
    mStartX = e.clientX;
    mStartY = e.clientY;
    mermaidOverlay.setPointerCapture(e.pointerId);
    mermaidOverlay.classList.add('panning');
});
mermaidOverlay.addEventListener('pointermove', e => {
    if (!mPanning) return;
    const rect = mermaidOverlay.getBoundingClientRect();
    const dx = (e.clientX - mStartX) * (vw / rect.width);
    const dy = (e.clientY - mStartY) * (vh / rect.height);
    vx -= dx;
    vy -= dy;
    mStartX = e.clientX;
    mStartY = e.clientY;
    applyViewBox();
});
const stopMermaidPan = e => {
    if (!mPanning) return;
    mPanning = false;
    if (e?.pointerId !== undefined && mermaidOverlay.hasPointerCapture(e.pointerId)) mermaidOverlay.releasePointerCapture(e.pointerId);
    mermaidOverlay.classList.remove('panning');
};
mermaidOverlay.addEventListener('pointerup', stopMermaidPan);
mermaidOverlay.addEventListener('pointercancel', stopMermaidPan);
mermaidOverlay.addEventListener('lostpointercapture', stopMermaidPan);
window.addEventListener('blur', () => stopMermaidPan());

// Toolbar buttons: zoom in, zoom out, reset, close
function mermaidZoomBy(factor) {
    const newW = Math.max(svgNatW * 0.05, Math.min(svgNatW * 20, vw * factor));
    const newH = Math.max(svgNatH * 0.05, Math.min(svgNatH * 20, vh * factor));
    // Zoom toward center
    vx = vx + (vw - newW) * 0.5;
    vy = vy + (vh - newH) * 0.5;
    vw = newW; vh = newH;
    applyViewBox();
}

// Block all events on toolbar from reaching the overlay
$('mermaid-toolbar').addEventListener('click', e => e.stopPropagation());
$('mermaid-toolbar').addEventListener('dblclick', e => e.stopPropagation());
$('mermaid-toolbar').addEventListener('pointerdown', e => e.stopPropagation());

$('mo-zoom-in').addEventListener('click', () => mermaidZoomBy(0.7));
$('mo-zoom-out').addEventListener('click', () => mermaidZoomBy(1.4));
$('mo-zoom-reset').addEventListener('click', () => {
    const screenAR = mermaidOverlay.clientWidth / mermaidOverlay.clientHeight;
    const svgAR = svgNatW / svgNatH;
    if (screenAR > svgAR) {
        vw = svgNatH * screenAR; vh = svgNatH;
        vx = -(vw - svgNatW) / 2; vy = 0;
    } else {
        vw = svgNatW; vh = svgNatW / screenAR;
        vx = 0; vy = -(vh - svgNatH) / 2;
    }
    applyViewBox();
});
$('mermaid-overlay-close').addEventListener('click', closeMermaidOverlay);

// Double-click on background to close (not on toolbar)
mermaidOverlay.addEventListener('dblclick', closeMermaidOverlay);
document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && mOverlayOpen) { e.preventDefault(); closeMermaidOverlay(); }
});

/* -- Mermaid node tooltip (styled, instant) ------------ */
const mermaidTip = $('mermaid-tooltip');

document.addEventListener('mouseover', e => {
    // Find closest node/element with a title inside a mermaid SVG
    const node = e.target.closest('[title]');
    if (!node) { mermaidTip.classList.remove('show'); return; }
    const inMermaid = node.closest('.mermaid-wrap') || node.closest('#mermaid-overlay-inner');
    if (!inMermaid) { mermaidTip.classList.remove('show'); return; }
    const text = node.getAttribute('title');
    if (!text) { mermaidTip.classList.remove('show'); return; }
    // Suppress browser native tooltip by temporarily removing title
    node.dataset.tipText = text;
    node.removeAttribute('title');
    mermaidTip.textContent = text;
    mermaidTip.classList.add('show');
});

document.addEventListener('mousemove', e => {
    if (!mermaidTip.classList.contains('show')) return;
    mermaidTip.style.left = (e.clientX + 12) + 'px';
    mermaidTip.style.top = (e.clientY + 12) + 'px';
});

document.addEventListener('mouseout', e => {
    const node = e.target.closest('[data-tip-text]');
    if (node) {
        // Restore title attribute
        node.setAttribute('title', node.dataset.tipText);
        delete node.dataset.tipText;
    }
    mermaidTip.classList.remove('show');
});

function renderCodePreview(src, filePath) {
    return sanitizePreview(renderer.code(src, getCodeLang(filePath)));
}

// The tab content of an image IS its data URI (what Raw shows), so Preview
// only has to point an <img> at it. sanitizePreview() drops any src that is
// not a plain base64 png/jpeg data URI.
function renderImagePreview(src, name) {
    const type = (/^data:image\/([a-z]+);base64,/.exec(src) || [])[1] || 'image';
    const base64Length = src.length - src.indexOf(',') - 1;
    const bytes = Math.floor(base64Length * 3 / 4) - (src.endsWith('==') ? 2 : src.endsWith('=') ? 1 : 0);
    return sanitizePreview(`<div class="code-preview-wrap image-preview"><div class="code-hdr"><span class="lang-badge">${esc(type)}</span><span class="code-preview-info image-meta" data-bytes="${bytes}">${formatSize(bytes)}</span></div><div class="image-stage"><img src="${esc(src)}" alt="${esc(name || '')}"></div></div>`);
}

function hydrateImagePreview(container) {
    const image = container.querySelector('.image-stage img');
    if (!image) return;
    const meta = container.querySelector('.image-meta');
    const showSize = () => {
        if (!image.naturalWidth) { meta.textContent = 'could not decode image'; return; }
        meta.textContent = image.naturalWidth + ' \u00D7 ' + image.naturalHeight + ' px \u00B7 ' + formatSize(Number(meta.dataset.bytes));
    };
    if (image.complete) showSize();
    else {
        image.addEventListener('load', showSize, { once: true });
        image.addEventListener('error', showSize, { once: true });
    }
}

async function hydrateLocalImages(container, entryId) {
    if (currentSource !== 'folder' || !entryId) return;
    const images = [...container.querySelectorAll('img[data-local-src]')];
    await Promise.all(images.map(async image => {
        const href = image.dataset.localSrc;
        const resolved = await window.electronAPI.resolveLocalImage(entryId, href);
        if (currentEntryId === entryId && resolved) image.src = resolved;
        else if (!resolved) image.replaceWith(document.createTextNode('[local image blocked]'));
    }));
}

function bindTaskCheckboxes(container) {
    container.querySelectorAll('.task-cb').forEach(checkbox => {
        checkbox.disabled = currentReadOnly;
        if (currentReadOnly) return;
        checkbox.addEventListener('change', () => {
            const taskPattern = /^((?:\s*>\s*)*\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\])/gm;
            let index = 0;
            MD = MD.replace(taskPattern, (match, prefix, checked, suffix) => {
                if (index++ === parseInt(checkbox.dataset.taskIndex)) return prefix + (checked.trim() ? ' ' : 'x') + suffix;
                return match;
            });
            rawEditor.value = MD;
            splitEd.value = MD;
            markDirty();
            [prevBody, splitPrev].forEach(otherContainer => {
                if (otherContainer === container) return;
                const other = otherContainer.querySelector(`.task-cb[data-task-index="${checkbox.dataset.taskIndex}"]`);
                if (other) other.checked = checkbox.checked;
            });
        });
    });
}

function renderPreviewContainer(container, html, enableMermaid) {
    container.innerHTML = html;
    hydrateImagePreview(container);
    hydrateLocalImages(container, currentEntryId);
    bindTaskCheckboxes(container);
    if (enableMermaid) renderMermaidBlocks(container);
}

function renderCurrentHtml() {
    const displayPath = currentRelPath || currentFilePath;
    if (currentSource !== 'bundle' && isImageFile(displayPath)) return { html: renderImagePreview(MD, fname), enableMermaid: false };
    const isCode = isCodeFile(displayPath);
    const isMarkdown = /\.(md|markdown)$/i.test(displayPath || '');
    const isRawBundleText = currentSource === 'bundle' && !isCode && !isMarkdown;
    const html = isCode
        ? renderCodePreview(MD, displayPath)
        : isRawBundleText
            ? sanitizePreview('<pre><code>' + esc(MD) + '</code></pre>')
            : renderMD(MD);
    return { html, enableMermaid: !isCode && !isRawBundleText };
}

function render() {
    mdvTaskIdx = 0;
    headingSlugCounts = new Map();
    // Clear find highlights before re-rendering (marks are in the DOM being replaced)
    findMatches = [];
    findMatchIndex = -1;
    const { html, enableMermaid } = renderCurrentHtml();
    renderPreviewContainer(prevBody, html, enableMermaid);
    renderPreviewContainer(splitPrev, html, enableMermaid);
    if (enableMermaid) buildTOC(html);
    else {
        tocNav.textContent = '';
        tocEl.classList.remove('show');
    }
    updateStats();
    // Re-apply find highlights if find bar is open
    if (findOpen && findInput.value) setTimeout(() => _findHighlight(findInput.value), 50);
}

function schedRender() {
    if (renderPending) return;
    renderPending = true;
    requestAnimationFrame(() => { renderPending = false; render(); });
}

/* -- TOC --------------------------------------------------- */
function buildTOC(html) {
    const tmp = document.createElement('div');
    tmp.innerHTML = html;
    const heads = tmp.querySelectorAll('h1[id],h2[id],h3[id],h4[id]');
    tocNav.textContent = '';
    if (heads.length < 2) { tocEl.classList.remove('show'); updateTocBtn(); return; }
    heads.forEach(h => {
        const a = document.createElement('a');
        a.className = 'toc-a';
        a.dataset.id = h.id;
        a.dataset.lv = h.tagName[1];
        const headingCopy = h.cloneNode(true);
        headingCopy.querySelector('.h-link')?.remove();
        a.textContent = headingCopy.textContent.trim();
        a.addEventListener('click', e => {
            e.preventDefault();
            prevBody.parentElement.querySelector('#' + CSS.escape(h.id))?.scrollIntoView({ behavior:'smooth', block:'start' });
        });
        tocNav.appendChild(a);
    });
    if (!tocUserHidden) {
        tocEl.classList.add('show');
        $('btn-toc').style.color = 'var(--accent)';
        $('btn-toc').style.borderColor = 'var(--accent)';
    }
    setupTOCObserver();
}

function setupTOCObserver() {
    if (tocObserver) tocObserver.disconnect();
    const heads = prevBody.querySelectorAll('h1[id],h2[id],h3[id],h4[id]');
    if (!heads.length) return;
    tocObserver = new IntersectionObserver(entries => {
        entries.forEach(e => {
            if (e.isIntersecting)
                tocNav.querySelectorAll('.toc-a').forEach(a =>
                    a.classList.toggle('active', a.dataset.id === e.target.id));
        });
    }, { root: $('prev-scroll'), rootMargin: '-10% 0px -80% 0px', threshold: 0 });
    heads.forEach(h => tocObserver.observe(h));
}

/* -- Line numbers ----------------------------------------- */
function setLnums(src, el, curLine) {
    const n = src.split('\n').length;
    // For large files, skip per-line spans -- use a single block
    if (n > 3000) {
        const nums = [];
        for (let i = 1; i <= n; i++) nums.push(i);
        el.textContent = nums.join('\n');
        el.style.whiteSpace = 'pre';
        return;
    }
    el.style.whiteSpace = '';
    el.innerHTML = Array.from({ length: n }, (_, i) =>
        `<span class="ln${i + 1 === curLine ? ' cur' : ''}">${i + 1}</span>`
    ).join('');
}

function syncScroll(ta, nl) { nl.scrollTop = ta.scrollTop; }

/* -- Stats ------------------------------------------------- */
function updateStats() {
    const words = MD.trim() ? MD.trim().split(/\s+/).length : 0;
    const lines = MD.split('\n').length;
    const chars = MD.length;
    const mins  = Math.max(1, Math.round(words / 200));
    $('sb-w').textContent = words.toLocaleString();
    $('sb-l').textContent = lines.toLocaleString();
    $('sb-c').textContent = chars.toLocaleString();
    $('sb-r').textContent = `~${mins} min`;
}

/* -- Dirty tracking + auto-save --------------------------- */
function clearAutoSaveTimer(tabId) {
    const timer = autoSaveTimers.get(tabId);
    if (timer) clearTimeout(timer);
    autoSaveTimers.delete(tabId);
}

function clearAllAutoSaveTimers() {
    for (const timer of autoSaveTimers.values()) clearTimeout(timer);
    autoSaveTimers.clear();
}

function applyReadOnly(readOnly) {
    currentReadOnly = !!readOnly;
    rawEditor.readOnly = currentReadOnly;
    splitEd.readOnly = currentReadOnly;
    const imageLock = currentReadOnly && currentSource === 'folder' && isImageFile(currentRelPath);
    $('fname-display').readOnly = currentReadOnly;
    $('fname-display').title = currentReadOnly ? (imageLock ? 'Images open read-only' : 'Packed entries cannot be renamed') : 'Click to rename';
    $('source-badge').textContent = imageLock ? 'READ-ONLY IMAGE' : 'READ-ONLY BUNDLE';
    $('source-badge').classList.toggle('show', currentReadOnly);
    $('btn-save').querySelector('.btn-lbl').textContent = currentReadOnly ? 'Save Copy As...' : 'Save';
    $('btn-save').title = currentReadOnly ? 'Save a copy (Ctrl+S)' : 'Save changes (Ctrl+S)';
    $('btn-extract-bundle').style.display = currentReadOnly && activeSource?.source === 'bundle' ? '' : 'none';
    if (currentReadOnly && activeTabId) clearAutoSaveTimer(activeTabId);
}

function markDirty() {
    if (currentReadOnly) return;
    isDirty = true;
    document.title = (fname ? fname : 'untitled.md') + ' * \u2014 Markdown.View';
    const tab = openTabs.find(item => item.id === activeTabId);
    if (tab) {
        tab.content = MD;
        tab.isDirty = true;
        tab.revision = (tab.revision || 0) + 1;
        schedAutoSave(tab);
        renderFileTabs();
    }
}

function markClean(tab = openTabs.find(item => item.id === activeTabId)) {
    if (!tab) return;
    clearAutoSaveTimer(tab.id);
    tab.isDirty = false;
    if (tab.id === activeTabId) {
        isDirty = false;
        document.title = (fname ? fname : 'untitled.md') + ' \u2014 Markdown.View';
    }
    renderFileTabs();
}

function schedAutoSave(tab) {
    clearAutoSaveTimer(tab.id);
    if (tab.readOnly || tab.source !== 'folder' || !tab.entryId) return;
    const revision = tab.revision || 0;
    const content = tab.content;
    const entryId = tab.entryId;
    const timer = setTimeout(async () => {
        autoSaveTimers.delete(tab.id);
        const current = openTabs.find(item => item.id === tab.id);
        if (!current || !current.isDirty || current.revision !== revision || current.entryId !== entryId) return;
        const ok = await window.electronAPI.saveFile(entryId, content);
        const latest = openTabs.find(item => item.id === tab.id);
        if (ok && latest?.isDirty && latest.revision === revision && latest.entryId === entryId) {
            markClean(latest);
            toast('\u2713 Auto-saved ' + latest.name);
        }
    }, 3000);
    autoSaveTimers.set(tab.id, timer);
}

/* -- Tab switching ----------------------------------------- */
function setTab(tab) {
    if (!VIEW_MODES.has(tab)) return;
    curTab = tab;
    localStorage.setItem('mdv_tab', tab);
    const active = openTabs.find(item => item.id === activeTabId);
    if (active) {
        active.viewTab = tab;
        rememberExtensionView(active.relPath || active.path || active.name, tab);
    }
    document.querySelectorAll('.panel').forEach(p => p.classList.remove('on'));
    $('panel-' + tab).classList.add('on');
    document.querySelectorAll('.t-btn').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
    $('sb-tab').textContent = tab;

    const btn = document.querySelector(`.t-btn[data-tab="${tab}"]`);
    if (btn) {
        const sr = tabs.getBoundingClientRect();
        const br = btn.getBoundingClientRect();
        pill.style.left  = (br.left - sr.left - 3) + 'px';
        pill.style.width = br.width + 'px';
    }

    if (tab !== 'raw') render();
    if (tab === 'split') {
        splitEd.value = MD;
        setLnums(MD, splitLnums);
    }

    // Re-sync side panel states after tab switch
    fileSidebar.classList.toggle('hidden', !sidebarVisible);
    if (tocUserHidden) tocEl.classList.remove('show');
    updateSidebarBtn();
    updateTocBtn();
}

tabs.addEventListener('click', e => {
    const btn = e.target.closest('.t-btn');
    if (btn) setTab(btn.dataset.tab);
});

/* -- File tabs management --------------------------------- */
function saveActiveTabState() {
    if (!activeTabId) return;
    const tab = openTabs.find(t => t.id === activeTabId);
    if (!tab) return;
    tab.content = MD;
    tab.isDirty = isDirty;
    tab.scrollTop = $('prev-scroll')?.scrollTop || 0;
    tab.viewTab = curTab;
    // Persist scroll to localStorage
    saveFileScroll(tabStorageKey(tab), tab.scrollTop, tab.viewTab);
}

let dragTabId = null;
const dropIndicator = $('tab-drop-indicator');
const tabCtxMenu = $('tab-ctx-menu');
let tabCtxTargetId = null;

/* -- Pinned tabs -------------------------------------------
   Pins are remembered by file path rather than by tab id, so a document
   you pinned comes back pinned the next time it is opened -- tab ids are
   regenerated every run and would not survive a restart. */
const PINNED_KEY = 'mdv_pinned';

function loadPinnedPaths() {
    try { return new Set(JSON.parse(localStorage.getItem(PINNED_KEY) || '[]')); }
    catch (_) { return new Set(); }
}

const pinnedPaths = loadPinnedPaths();

function setTabPinned(tab, pinned) {
    tab.pinned = pinned;
    const key = tabStorageKey(tab);
    if (pinned) pinnedPaths.add(key);
    else pinnedPaths.delete(key);
    try { localStorage.setItem(PINNED_KEY, JSON.stringify([...pinnedPaths])); }
    catch (_) {}
}

function renderFileTabs() {
    // Remove old tab elements but keep the drop indicator
    fileTabsBar.querySelectorAll('.ftab').forEach(el => el.remove());
    if (!openTabs.length) { fileTabsBar.classList.remove('show'); return; }
    fileTabsBar.classList.add('show');

    openTabs.forEach(tab => {
        const el = document.createElement('div');
        el.className = 'ftab' + (tab.id === activeTabId ? ' active' : '') + (tab.isDirty ? ' dirty' : '') + (tab.pinned ? ' pinned' : '');
        el.dataset.tabId = tab.id;
        // Tooltip: absolute path on the local machine where known (folder
        // tabs), falling back to the bundle-relative path for bundle tabs.
        el.title = tab.path || tab.relPath || tab.name;
        el.draggable = true;
        el.innerHTML = `${tab.pinned ? '<span class="ftab-pin-icon"><img src="assets/pin.png" alt=""></span>' : ''}<span class="ftab-name">${esc(tab.name)}</span><button class="ftab-close">\u2715</button>`;

        // Click to switch
        el.addEventListener('click', e => {
            if (e.target.closest('.ftab-close')) return;
            switchToTab(tab.id);
        });
        // Middle-click to close. A pinned tab ignores it: the wheel-click is
        // easy to fire by accident while scrolling the tab strip, and shrugging
        // it off is the whole point of having pinned the file.
        el.addEventListener('mousedown', e => {
            if (e.button !== 1) return;
            e.preventDefault();
            if (tab.pinned) { toast('Pinned \u2014 unpin to close'); return; }
            closeTab(tab.id);
        });
        // The close button is an explicit, aimed action, so it still works on
        // a pinned tab rather than leaving you no way out but the menu.
        el.querySelector('.ftab-close').addEventListener('click', e => { e.stopPropagation(); closeTab(tab.id); });

        // Right-click -> context menu
        el.addEventListener('contextmenu', e => {
            e.preventDefault();
            e.stopPropagation();
            tabCtxTargetId = tab.id;
            $('tab-ctx-pin-lbl').textContent = tab.pinned ? 'Unpin tab' : 'Pin tab';
            tabCtxMenu.style.left = e.clientX + 'px';
            tabCtxMenu.style.top = e.clientY + 'px';
            tabCtxMenu.classList.add('show');
        });

        // Drag to reorder
        el.addEventListener('dragstart', e => {
            dragTabId = tab.id;
            el.classList.add('dragging');
            document.body.classList.add('cursor-grabbing');
            e.dataTransfer.effectAllowed = 'move';
        });
        el.addEventListener('dragend', () => {
            dragTabId = null;
            el.classList.remove('dragging');
            document.body.classList.remove('cursor-grabbing');
            dropIndicator.classList.remove('show');
        });
        el.addEventListener('dragover', e => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            if (dragTabId === tab.id) { dropIndicator.classList.remove('show'); return; }
            const rect = el.getBoundingClientRect();
            const barRect = fileTabsBar.getBoundingClientRect();
            const mid = rect.left + rect.width / 2;
            const x = (e.clientX < mid ? rect.left : rect.right) - barRect.left + fileTabsBar.scrollLeft;
            dropIndicator.style.left = x + 'px';
            dropIndicator.classList.add('show');
        });
        el.addEventListener('dragleave', () => {});
        el.addEventListener('drop', e => {
            e.preventDefault();
            dropIndicator.classList.remove('show');
            if (!dragTabId || dragTabId === tab.id) return;
            const fromIdx = openTabs.findIndex(t => t.id === dragTabId);
            const toIdx = openTabs.findIndex(t => t.id === tab.id);
            if (fromIdx === -1 || toIdx === -1) return;
            const rect = el.getBoundingClientRect();
            const mid = rect.left + rect.width / 2;
            const insertBefore = e.clientX < mid;
            const [moved] = openTabs.splice(fromIdx, 1);
            let newIdx = openTabs.findIndex(t => t.id === tab.id);
            if (!insertBefore) newIdx++;
            openTabs.splice(newIdx, 0, moved);
            renderFileTabs();
        });

        fileTabsBar.appendChild(el);
    });
    // Scroll active tab into view
    const activeEl = fileTabsBar.querySelector('.ftab.active');
    if (activeEl) activeEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

// Tab context menu actions
document.addEventListener('click', () => tabCtxMenu.classList.remove('show'));
window.addEventListener('blur', () => {
    tabCtxMenu.classList.remove('show');
    dragTabId = null;
    document.body.classList.remove('cursor-grabbing', 'cursor-copy', 'cursor-blocked');
    fileTabsBar.querySelectorAll('.ftab.dragging').forEach(tab => tab.classList.remove('dragging'));
    dropIndicator.classList.remove('show');
});

$('tab-ctx-pin').addEventListener('click', () => {
    tabCtxMenu.classList.remove('show');
    const tab = openTabs.find(t => t.id === tabCtxTargetId);
    if (!tab) return;
    setTabPinned(tab, !tab.pinned);
    renderFileTabs();
    toast(tab.pinned ? 'Tab pinned' : 'Tab unpinned');
});
$('tab-ctx-close').addEventListener('click', () => {
    tabCtxMenu.classList.remove('show');
    if (tabCtxTargetId) closeTab(tabCtxTargetId);
});
$('tab-ctx-close-others').addEventListener('click', () => {
    tabCtxMenu.classList.remove('show');
    const keep = openTabs.filter(t => t.id === tabCtxTargetId || t.pinned);
    const closing = openTabs.filter(tab => !keep.includes(tab));
    if (!confirmDiscardTabs(closing)) return;
    for (const tab of closing) clearAutoSaveTimer(tab.id);
    openTabs.length = 0;
    openTabs.push(...keep);
    if (!openTabs.find(t => t.id === activeTabId) && openTabs.length) {
        activeTabId = openTabs[0].id;
        loadTabIntoEditor(openTabs[0]);
    }
    renderFileTabs();
    renderFileList();
});

function switchToTab(tabId) {
    const tab = openTabs.find(t => t.id === tabId);
    if (!tab) return;
    latestOpenRequestKey = tab.sourceId + ':' + (tab.entryId || tab.id);
    hideLoader();
    if (tabId === activeTabId) return;
    saveActiveTabState();
    activeTabId = tabId;
    loadTabIntoEditor(tab);
    renderFileTabs();
    renderFileList();
}

function loadTabIntoEditor(tab) {
    latestOpenRequestKey = tab.sourceId + ':' + (tab.entryId || tab.id);
    hideLoader();
    MD = tab.content;
    fname = tab.name;
    currentFilePath = tab.path || null;
    currentEntryId = tab.entryId || null;
    currentRelPath = tab.relPath || tab.name;
    currentSource = tab.source || 'memory';
    isDirty = tab.isDirty;
    applyReadOnly(tab.readOnly);
    $('fname-display').value = fname;
    rawEditor.value = MD;
    splitEd.value = MD;
    setLnums(MD, lnums);
    setLnums(MD, splitLnums);
    updateStats();
    document.title = fname + (isDirty ? ' *' : '') + ' \u2014 Markdown.View';
    // Defer heavy render so UI / loader can paint first
    const isLarge = MD.length > 50000;
    if (isLarge) showLoader('rendering\u2026');
    setTimeout(() => {
        setTab(tab.viewTab || curTab);
        if (isLarge) hideLoader();
        // Restore scroll position
        setTimeout(() => { if ($('prev-scroll')) $('prev-scroll').scrollTop = tab.scrollTop || 0; }, 50);
    }, isLarge ? 20 : 0);
}

function confirmDiscardTabs(tabsToClose) {
    const dirtyTabs = tabsToClose.filter(tab => tab.isDirty);
    if (!dirtyTabs.length) return true;
    const names = dirtyTabs.slice(0, 3).map(tab => tab.name).join(', ');
    const more = dirtyTabs.length > 3 ? ' and ' + (dirtyTabs.length - 3) + ' more' : '';
    return window.confirm('Discard unsaved changes in ' + names + more + '?');
}

function closeTab(tabId) {
    const idx = openTabs.findIndex(t => t.id === tabId);
    if (idx === -1 || !confirmDiscardTabs([openTabs[idx]])) return;
    clearAutoSaveTimer(tabId);
    openTabs.splice(idx, 1);
    if (tabId === activeTabId) {
        if (openTabs.length) {
            const newIdx = Math.min(idx, openTabs.length - 1);
            activeTabId = openTabs[newIdx].id;
            loadTabIntoEditor(openTabs[newIdx]);
        } else {
            activeTabId = null;
            currentFilePath = null;
            currentEntryId = null;
            currentRelPath = null;
            currentSource = 'memory';
            applyReadOnly(false);
            MD = '';
            fname = 'untitled.md';
            workspace.classList.remove('active');
            landing.classList.remove('hidden');
            if (activeSource?.source === 'bundle') {
                window.electronAPI.closePackedFile(activeSource.sourceId);
                activeSource = null;
                allFiles = [];
                $('bundle-meta').classList.remove('show');
                $('bundle-meta').textContent = '';
                $('sb-source').textContent = 'none';
                renderFileList();
            }
        }
    }
    renderFileTabs();
    renderFileList();
}

function openInTab(src, name, fileInfo = null) {
    const info = fileInfo || { source: 'memory', sourceId: 'memory', readOnly: false, entryId: null, path: null, relPath: name };
    if (info.entryId) {
        const existing = openTabs.find(tab => tab.sourceId === info.sourceId && tab.entryId === info.entryId);
        if (existing) { switchToTab(existing.id); return; }
    }
    saveActiveTabState();
    const id = ++tabIdCounter;
    const storageKey = info.source === 'folder' && info.path
        ? 'folder:' + info.path
        : info.source === 'bundle'
            ? 'bundle:' + (activeSource?.path || info.sourceId) + '::' + info.entryId
            : sourceEntryKey(info.sourceId, info.entryId, info.path || name);
    const saved = getFileScroll(storageKey);
    const savedView = VIEW_MODES.has(saved?.viewTab) ? saved.viewTab : null;
    const defaultView = preferredExtensionView(info.relPath || name);
    const tab = {
        id,
        source: info.source,
        sourceId: info.sourceId,
        readOnly: !!info.readOnly,
        entryId: info.entryId,
        path: info.path || null,
        relPath: info.relPath || name,
        storageKey,
        name: name || 'untitled.md',
        content: src,
        isDirty: false,
        revision: 0,
        scrollTop: saved?.scrollTop || 0,
        viewTab: savedView || defaultView,
        pinned: pinnedPaths.has(storageKey),
    };
    openTabs.push(tab);
    activeTabId = id;
    loadTabIntoEditor(tab);
    landing.classList.add('hidden');
    workspace.classList.add('active');
    renderFileTabs();
    renderFileList();
}

/* -- Enter workspace (from file or paste) ----------------- */
function enter(src, name, fileInfo = null) {
    openInTab(src, name, fileInfo);
}

/* -- Landing actions -------------------------------------- */
function showMarkdownSourceDialog() {
    $('markdown-source-dialog').classList.add('show');
    setTimeout(() => landTA.focus(), 0);
}

function hideMarkdownSourceDialog() {
    $('markdown-source-dialog').classList.remove('show');
}

$('markdown-dialog-close').addEventListener('click', hideMarkdownSourceDialog);
$('markdown-source-dialog').addEventListener('mousedown', event => {
    if (event.target === $('markdown-source-dialog')) hideMarkdownSourceDialog();
});
$('markdown-folder-drop').addEventListener('click', async () => {
    hideMarkdownSourceDialog();
    await pickFolder();
});
$('markdown-folder-open-path').addEventListener('click', async () => {
    const folderPath = $('markdown-folder-path').value.trim();
    if (!folderPath) { toast('\u26A0 Enter a folder path'); return; }
    hideMarkdownSourceDialog();
    await openFolderByPath(folderPath);
});
$('markdown-folder-path').addEventListener('keydown', async event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    $('markdown-folder-open-path').click();
});
document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && $('markdown-source-dialog').classList.contains('show')) hideMarkdownSourceDialog();
});

$('btn-go').addEventListener('click', () => {
    hideMarkdownSourceDialog();
    const src = landTA.value || '';
    const isLarge = src.length > 50000;
    if (isLarge) showLoader('rendering\u2026');
    // Yield so loader paints before heavy work
    setTimeout(() => {
        enter(src, 'untitled.md');
        setTab('preview');
        if (isLarge) hideLoader();
    }, isLarge ? 20 : 0);
});

landTA.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); $('btn-go').click(); }
    if (e.key === 'Tab') {
        e.preventDefault();
        const s = landTA.selectionStart, f = landTA.selectionEnd;
        landTA.value = landTA.value.slice(0, s) + '    ' + landTA.value.slice(f);
        landTA.selectionStart = landTA.selectionEnd = s + 4;
    }
});

$('btn-open-folder').addEventListener('click', showMarkdownSourceDialog);
$('btn-open-bundle').addEventListener('click', pickPackedBundle);

/* -- Landing drop-zone: drag & drop folder from Explorer - */
const dropZone = $('btn-open-folder');
dropZone.addEventListener('dragover', e => {
    e.preventDefault();
    e.stopPropagation();
    const items = [...(e.dataTransfer.items || [])];
    const entry = items.length === 1 ? items[0].webkitGetAsEntry?.() : null;
    const file = e.dataTransfer.files?.[0];
    const valid = items.length === 0 || (items.length === 1 && (entry?.isDirectory || /\.txt$/i.test(file?.name || '')));
    e.dataTransfer.dropEffect = valid ? 'copy' : 'none';
    dropZone.classList.toggle('drag-active', valid);
    dropZone.classList.toggle('drag-invalid', !valid);
});
dropZone.addEventListener('dragleave', e => {
    e.preventDefault();
    e.stopPropagation();
    dropZone.classList.remove('drag-active', 'drag-invalid');
});
dropZone.addEventListener('drop', async e => {
    e.preventDefault();
    e.stopPropagation();
    dropZone.classList.remove('drag-active', 'drag-invalid');
    const files = e.dataTransfer.files;
    if (files.length !== 1) { toast('\u26A0 Drop exactly one folder or packed .txt file'); return; }
    const droppedFile = files[0];
    if (/\.txt$/i.test(droppedFile.name)) {
        await window.UnpackViewer.openDroppedFile(sourceContext, droppedFile);
        return;
    }
    const droppedPath = window.electronAPI.getDroppedPath(droppedFile);
    if (droppedPath) await openFolderByPath(droppedPath);
    else toast('\u26A0 Could not access dropped folder');
});

// Prevent stray drops from navigating the window
document.addEventListener('dragover', e => e.preventDefault());
document.addEventListener('drop', e => e.preventDefault());

/* -- Filename rename ------------------------------------- */
const fnameInput = $('fname-display');
fnameInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); fnameInput.blur(); }
    if (e.key === 'Escape') { fnameInput.value = fname; fnameInput.blur(); }
});
fnameInput.addEventListener('blur', async () => {
    if (currentReadOnly) { fnameInput.value = fname; toast(currentSource === 'bundle' ? 'Read-only bundle entries cannot be renamed' : 'Read-only images cannot be renamed'); return; }
    let newName = fnameInput.value.trim() || fname;
    if (!newName.match(/\.[a-zA-Z]+$/)) newName += '.md';
    if (newName === fname) { fnameInput.value = fname; return; }
    // If file exists on disk, rename via save-as
    if (currentSource === 'folder' && currentEntryId) {
        const tab = openTabs.find(item => item.id === activeTabId);
        const revision = tab?.revision || 0;
        const entryId = currentEntryId;
        const record = await window.electronAPI.saveSiblingFile(entryId, newName, MD);
        const currentTab = tab && openTabs.find(item => item.id === tab.id);
        if (record && currentTab?.entryId === entryId) {
            const oldStorageKey = currentTab.storageKey;
            Object.assign(currentTab, record, { name: record.name, storageKey: 'folder:' + record.path });
            if (currentTab.pinned) {
                pinnedPaths.delete(oldStorageKey);
                pinnedPaths.add(currentTab.storageKey);
                localStorage.setItem(PINNED_KEY, JSON.stringify([...pinnedPaths]));
            }
            if (currentTab.revision === revision) markClean(currentTab);
            if (activeTabId === currentTab.id) {
                currentFilePath = record.path;
                currentEntryId = record.entryId;
                currentRelPath = record.relPath;
                fname = record.name;
                fnameInput.value = fname;
                document.title = fname + (isDirty ? ' *' : '') + ' \u2014 Markdown.View';
            }
            renderFileTabs();
            toast('\u2713 Saved as \u2192 ' + record.name);
        } else if (activeTabId === tab?.id) {
            fnameInput.value = fname;
            toast('\u26A0 Save-as rename failed');
        }
    } else {
        fname = newName;
        fnameInput.value = fname;
        const tab = openTabs.find(item => item.id === activeTabId);
        if (tab) {
            tab.name = fname;
            tab.relPath = fname;
            tab.storageKey = sourceEntryKey('memory', null, fname);
            renderFileTabs();
        }
    }
    document.title = fname + (isDirty ? ' *' : '') + ' \u2014 Markdown.View';
});
fnameInput.addEventListener('click', e => e.stopPropagation());

/* -- Logo -> Home ----------------------------------------- */
$('logo').addEventListener('click', () => {
    saveActiveTabState();
    workspace.classList.remove('active');
    landing.classList.remove('hidden');
    fileTabsBar.classList.remove('show');
    // Collapse both side panels
    fileSidebar.classList.add('hidden');
    sidebarVisible = false;
    updateSidebarBtn();
    setTocHidden(true);
    renderRecentFolders();
    renderRecentBundles();
});

/* -- File sidebar ---------------------------------------- */
let sidebarVisible = localStorage.getItem('mdv_sidebar') !== '0';
if (!sidebarVisible) fileSidebar.classList.add('hidden');

function updateSidebarBtn() {
    $('btn-sidebar').classList.toggle('active', sidebarVisible);
}
updateSidebarBtn();

$('btn-sidebar').addEventListener('click', () => {
    sidebarVisible = !sidebarVisible;
    fileSidebar.classList.toggle('hidden', !sidebarVisible);
    localStorage.setItem('mdv_sidebar', sidebarVisible ? '1' : '0');
    updateSidebarBtn();
});

/* -- Sidebar resize drag ----------------------- */
(function() {
    const handle = $('sidebar-resize');
    let dragging = false;
    handle.addEventListener('mousedown', e => {
        e.preventDefault();
        dragging = true;
        handle.classList.add('drag');
        document.body.classList.add('cursor-resize');
        document.body.style.userSelect = 'none';
    });
    document.addEventListener('mousemove', e => {
        if (!dragging) return;
        const newW = Math.max(180, Math.min(500, e.clientX));
        fileSidebar.style.width = newW + 'px';
    });
    const stopDragging = () => {
        if (!dragging) return;
        dragging = false;
        handle.classList.remove('drag');
        document.body.classList.remove('cursor-resize');
        document.body.style.userSelect = '';
        localStorage.setItem('mdv_sidebar_w', fileSidebar.offsetWidth);
    };
    document.addEventListener('mouseup', stopDragging);
    window.addEventListener('blur', stopDragging);
    // Restore saved width
    const savedW = localStorage.getItem('mdv_sidebar_w');
    if (savedW) fileSidebar.style.width = savedW + 'px';
})();

/* -- Scrollbar cursor -----------------------------------
   Chrome shows whatever cursor the element declares even when the pointer
   sits on its scrollbar, which leaves the text I-beam over an editor's
   scrollbar track. While the pointer is inside the scrollbar strip of
   whatever element is under it, flip on body.cursor-scrollbar so CSS
   forces the default arrow. */
document.addEventListener('mousemove', e => {
    const el = e.target;
    if (!(el instanceof Element)) return;
    const r = el.getBoundingClientRect();
    const onVBar = e.clientX < r.right && e.clientX >= r.left + el.clientWidth
        && el.scrollHeight > el.clientHeight;
    const onHBar = e.clientY < r.bottom && e.clientY >= r.top + el.clientHeight
        && el.scrollWidth > el.clientWidth;
    document.body.classList.toggle('cursor-scrollbar', onVBar || onHBar);
});

$('btn-change-dir').addEventListener('click', pickFolder);
$('btn-change-bundle').addEventListener('click', pickPackedBundle);

// Allow pasting/typing a path and pressing Enter to open it
$('sidebar-dir').addEventListener('keydown', async e => {
    if (e.key === 'Enter' && activeSource?.source !== 'bundle') {
        e.preventDefault();
        const dir = $('sidebar-dir').value.trim();
        if (dir) await openFolderByPath(dir);
        $('sidebar-dir').blur();
    }
    if (e.key === 'Escape') { $('sidebar-dir').value = activeSource?.path || ''; $('sidebar-dir').blur(); }
});

$('sidebar-search').addEventListener('input', e => {
    sidebarSearchQ = e.target.value;
    renderFileList();
});

/* -- Sidebar file-kind filter -----------------------------
   Options are only the extensions present in allFiles, so they follow the
   { } code toggles. A kind that disappears falls back to 'all'. */
const extFilterSelect = $('sidebar-ext-filter');
let extFilterSignature = null;
function fileKindKey(relPath) {
    const name = String(relPath || '').split(/[\\/]/).pop().toLowerCase();
    const dot = name.lastIndexOf('.');
    return dot > 0 && dot < name.length - 1 ? name.slice(dot) : '';
}
extFilterSelect.addEventListener('change', e => {
    sidebarExtFilter = e.target.value;
    renderFileList();
});

function syncExtFilterOptions() {
    const counts = new Map();
    for (const file of allFiles) {
        if (file.isMeta) continue;
        const key = fileKindKey(file.relPath);
        counts.set(key, (counts.get(key) || 0) + 1);
    }
    if (!counts.has(sidebarExtFilter)) sidebarExtFilter = 'all';
    const keys = [...counts.keys()].sort((a, b) => (a === '') - (b === '') || a.localeCompare(b));
    const signature = keys.map(key => key + ':' + counts.get(key)).join('|');
    if (signature !== extFilterSignature) {
        extFilterSignature = signature;
        const total = [...counts.values()].reduce((sum, n) => sum + n, 0);
        const options = [new Option('All (' + total + ')', 'all')];
        for (const key of keys) options.push(new Option((key || '(no ext)') + ' (' + counts.get(key) + ')', key));
        extFilterSelect.replaceChildren(...options);
    }
    extFilterSelect.value = sidebarExtFilter;
    extFilterSelect.disabled = !counts.size;
    extFilterSelect.classList.toggle('active', sidebarExtFilter !== 'all');
}

function confirmSourceChange() {
    saveActiveTabState();
    const dirtyTabs = openTabs.filter(tab => tab.isDirty);
    if (!dirtyTabs.length) return true;
    const names = dirtyTabs.slice(0, 3).map(tab => tab.name).join(', ');
    const more = dirtyTabs.length > 3 ? ' and ' + (dirtyTabs.length - 3) + ' more' : '';
    return window.confirm('Discard unsaved changes in ' + names + more + '?');
}

function resetSourceTabs() {
    clearAllAutoSaveTimers();
    openRequestCounter++;
    latestOpenRequestKey = null;
    pendingOpenRequests.clear();
    openTabs.length = 0;
    activeTabId = null;
    currentFilePath = null;
    currentEntryId = null;
    currentRelPath = null;
    currentSource = 'memory';
    currentReadOnly = false;
    MD = '';
    fname = 'untitled.md';
    isDirty = false;
    allFiles = [];
    rawEditor.value = '';
    splitEd.value = '';
    $('fname-display').value = fname;
    prevBody.textContent = '';
    splitPrev.textContent = '';
    setLnums('', lnums);
    setLnums('', splitLnums);
    applyReadOnly(false);
    updateStats();
    document.title = 'Markdown.View';
    renderFileTabs();
    renderFileList();
}

function showSourceWorkspace() {
    if (!sidebarVisible) {
        sidebarVisible = true;
        fileSidebar.classList.remove('hidden');
        localStorage.setItem('mdv_sidebar', '1');
        updateSidebarBtn();
    }
    landing.classList.add('hidden');
    workspace.classList.add('active');
}

/* -- Recent folders history ------------------------------ */
$('recent-folders-clear').addEventListener('click', () => window.MarkdownViewer.clearRecentFolders(sourceContext));
renderRecentFolders();

// Track which folders are collapsed (persisted per session)
const collapsedFolders = new Set(
    JSON.parse(localStorage.getItem('mdv_collapsed') || '[]')
);
function saveCollapsed() {
    localStorage.setItem('mdv_collapsed', JSON.stringify([...collapsedFolders]));
}

// Recursively collapse or expand a folder DOM element and all its descendant folders
function toggleSubtree(folderEl, folderPath, treeNode, collapse) {
    if (collapse) {
        folderEl.classList.add('collapsed');
        collapsedFolders.add(folderPath);
    } else {
        folderEl.classList.remove('collapsed');
        collapsedFolders.delete(folderPath);
    }
    // Find child .tree-folder elements and recurse
    const childFolders = folderEl.querySelectorAll(':scope > .tree-children > .tree-folder');
    const subKeys = [...treeNode._dirs.keys()].sort();
    childFolders.forEach((childEl, i) => {
        const key = subKeys[i];
        if (!key) return;
        const childPath = folderPath ? folderPath + '/' + key : key;
        toggleSubtree(childEl, childPath, treeNode._dirs.get(key), collapse);
    });
}

// Collapse/expand all helpers
let allCollapsed = true;

function collapseAllFolders() {
    allFiles.forEach(f => {
        if (f.dir) {
            const parts = f.dir.split('/');
            let p = '';
            parts.forEach(seg => { p = p ? p + '/' + seg : seg; collapsedFolders.add(p); });
        }
    });
    allCollapsed = true;
    saveCollapsed();
    syncCollapseBtn();
    // Update DOM if already rendered
    fileList.querySelectorAll('.tree-folder').forEach(el => el.classList.add('collapsed'));
}

function expandAllFolders() {
    collapsedFolders.clear();
    allCollapsed = false;
    saveCollapsed();
    syncCollapseBtn();
    fileList.querySelectorAll('.tree-folder').forEach(el => el.classList.remove('collapsed'));
}

function syncCollapseBtn() {
    $('btn-collapse-all').textContent = allCollapsed ? '\u25B6' : '\u25BC';
    $('btn-collapse-all').title = allCollapsed ? 'Expand all folders' : 'Collapse all folders';
}
syncCollapseBtn();

$('btn-collapse-all').addEventListener('click', () => {
    if (allCollapsed) expandAllFolders();
    else collapseAllFolders();
});

function renderFileList() {
    syncExtFilterOptions();
    const q = sidebarSearchQ.toLowerCase().trim();
    const filtered = q || sidebarExtFilter !== 'all'
        ? allFiles.filter(f => (!q || f.relPath.toLowerCase().includes(q))
            && (sidebarExtFilter === 'all' || (!f.isMeta && fileKindKey(f.relPath) === sidebarExtFilter)))
        : allFiles;

    const countLabel = activeSource?.source === 'bundle' ? ' entr' + (filtered.length === 1 ? 'y' : 'ies') : ' file' + (filtered.length === 1 ? '' : 's');
    $('sidebar-count').textContent = filtered.length + countLabel;

    // Build tree into a DocumentFragment off-DOM, then swap in one shot
    const frag = document.createDocumentFragment();

    // Build tree structure: { _files: [], _dirs: Map }
    const metaEntries = filtered.filter(file => file.isMeta);
    const tree = createFileTree(filtered.filter(file => !file.isMeta));

    // Recursively render tree into DOM
    function renderNode(node, parentEl, pathPrefix, depth) {
        // Collect all children (files + subfolders) to determine last item for + vs +
        const subKeys = [...node._dirs.keys()].sort();
        const allChildren = [];
        node._files.forEach(f => allChildren.push({ type: 'file', data: f }));
        subKeys.forEach(k => allChildren.push({ type: 'folder', key: k }));

        allChildren.forEach((child, idx) => {
            const isLast = idx === allChildren.length - 1;
            const branch = depth > 0 ? (isLast ? '\u2514' : '\u251C') : '';

            if (child.type === 'file') {
                const f = child.data;
                const el = document.createElement('div');
                el.className = 'file-item' + (f.entryId === currentEntryId && f.sourceId === activeSource?.sourceId ? ' active' : '') + (f.source === 'bundle' ? ' bundle-entry' : '') + (f.duplicate ? ' duplicate' : '');
                el.dataset.entryId = f.entryId;
                el.style.paddingLeft = (depth > 0 ? 12 : 8) + 'px';
                const sizeStr = formatSize(f.size);
                el.innerHTML = `${branch ? `<span class="tree-branch">${branch}</span>` : ''}<img class="fi-icon" src="assets/file.png" alt=""><span class="fi-name">${esc(f.name)}</span><span class="fi-size">${sizeStr}</span><span class="fi-dot"></span>`;
                el.addEventListener('click', () => openFile(f));
                el.addEventListener('contextmenu', e => { e.preventDefault(); showCtxMenu(e, f, false); });
                parentEl.appendChild(el);
            } else {
                const key = child.key;
                const folderPath = pathPrefix ? pathPrefix + '/' + key : key;
                const subNode = node._dirs.get(key);
                const fileCount = countTreeFiles(subNode);

                const folder = document.createElement('div');
                folder.className = 'tree-folder';
                if (collapsedFolders.has(folderPath)) folder.classList.add('collapsed');

                // Header
                const hdr = document.createElement('div');
                hdr.className = 'tree-folder-hdr';
                hdr.style.paddingLeft = (depth > 0 ? 4 : 4) + 'px';
                const isBundle = activeSource?.source === 'bundle';
                const codeSource = getCodeFolderSource(folderPath);
                const codeScanPending = isCodeScanPending(folderPath);
                const codePreviewEnabled = isCodePreviewEnabled();
                const isScanned = !!(codePreviewEnabled || codeSource);
                const codeBtnDisabled = !!(isBundle || codePreviewEnabled || codeScanPending || (codeSource && codeSource !== folderPath));
                const codeBtnTitle = isBundle
                    ? 'All bundle text entries are already indexed'
                    : codePreviewEnabled
                        ? 'Code files shown globally'
                        : codeScanPending
                            ? 'Updating code files'
                            : codeBtnDisabled
                                ? 'Code files shown by parent folder'
                                : isScanned ? 'Hide code files' : 'Show text/code files (any non-binary file) and .png/.jpg images';
                hdr.innerHTML = `${branch ? `<span class="tree-branch">${branch}</span>` : ''}<span class="tree-chevron">\u25BC</span><span class="tree-folder-icon"><img src="assets/folder.png" alt=""></span><span class="tree-folder-name">${esc(key)}</span><span class="tree-folder-count">${fileCount}</span><button class="folder-code-btn${isScanned ? ' active' : ''}" title="${codeBtnTitle}" aria-label="${codeBtnTitle}" aria-pressed="${isScanned}"${codeBtnDisabled ? ' disabled' : ''}>{&nbsp;}</button>`;
                hdr.addEventListener('click', (e) => {
                    if (e.target.closest('.folder-code-btn')) return;
                    if (e.altKey) {
                        // Alt+click: toggle entire subtree recursively
                        const shouldCollapse = !folder.classList.contains('collapsed');
                        toggleSubtree(folder, folderPath, subNode, shouldCollapse);
                        saveCollapsed();
                    } else {
                        folder.classList.toggle('collapsed');
                        if (folder.classList.contains('collapsed')) collapsedFolders.add(folderPath);
                        else collapsedFolders.delete(folderPath);
                        saveCollapsed();
                    }
                });
                // Code scan toggle on the folder
                const codeButton = hdr.querySelector('.folder-code-btn');
                if (isBundle) codeButton.style.display = 'none';
                codeButton.addEventListener('click', (e) => {
                    e.stopPropagation();
                    toggleCodeScanForFolder(folderPath);
                });
                const folderRecord = { source: activeSource?.source, sourceId: activeSource?.sourceId, relPath: folderPath };
                hdr.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); showCtxMenu(e, folderRecord, true); });
                folder.appendChild(hdr);

                // Children container
                const children = document.createElement('div');
                children.className = 'tree-children';
                renderNode(subNode, children, folderPath, depth + 1);
                folder.appendChild(children);

                parentEl.appendChild(folder);
            }
        });
    }

    renderNode(tree, frag, '', 0);
    for (const file of metaEntries) {
        const element = document.createElement('div');
        element.className = 'file-item bundle-entry meta-entry' + (file.entryId === currentEntryId ? ' active' : '');
        element.dataset.entryId = file.entryId;
        element.style.paddingLeft = '8px';
        element.innerHTML = `<img class="fi-icon" src="assets/bundle.png" alt=""><span class="fi-name">${esc(file.name)}</span><span class="fi-size">${formatSize(file.size)}</span><span class="fi-dot"></span>`;
        element.addEventListener('click', () => openFile(file));
        element.addEventListener('contextmenu', event => { event.preventDefault(); showCtxMenu(event, file, false); });
        frag.appendChild(element);
    }
    fileList.innerHTML = '';
    fileList.appendChild(frag);
}

function reloadActiveFolderTab(tab, content) {
    if (tab.id !== activeTabId) return;
    MD = content;
    rawEditor.value = MD;
    splitEd.value = MD;
    setLnums(MD, lnums);
    setLnums(MD, splitLnums);
    updateStats();
    if (curTab !== 'raw') render();
    toast('\u21BB ' + fname + ' reloaded');
}

function markCurrentFileMissing(data) {
    const deletedTabs = openTabs.filter(tab => tab.sourceId === data.sourceId && tab.entryId === data.entryId);
    for (const tab of deletedTabs) {
        tab.source = 'memory';
        tab.sourceId = 'memory';
        tab.entryId = null;
        tab.path = null;
        tab.storageKey = sourceEntryKey('memory', null, tab.name);
    }
    if (data.entryId !== currentEntryId) return;
    toast('\u26A0 ' + fname + ' was deleted externally');
    currentFilePath = null;
    currentEntryId = null;
    currentSource = 'memory';
    applyReadOnly(false);
    renderFileTabs();
}

async function openFile(fileInfo) {
    const requestKey = fileInfo.sourceId + ':' + fileInfo.entryId;
    latestOpenRequestKey = requestKey;
    const existing = openTabs.find(tab => tab.sourceId === fileInfo.sourceId && tab.entryId === fileInfo.entryId);
    if (existing) { switchToTab(existing.id); return; }
    if (pendingOpenRequests.has(requestKey)) return pendingOpenRequests.get(requestKey);
    if (fileInfo.source === 'folder' && isImageFile(fileInfo.relPath || fileInfo.name) && fileInfo.size > IMAGE_MAX_BYTES) {
        toast('\u26A0 Image too large to open (max ' + Math.round(IMAGE_MAX_BYTES / 1048576) + ' MB)');
        return;
    }
    const sourceId = activeSource?.sourceId;
    const sourceGeneration = openRequestCounter;
    showLoader('opening\u2026');
    const operation = (async () => {
        try {
            const content = fileInfo.source === 'bundle'
                ? await window.UnpackViewer.readEntry(fileInfo)
                : await window.electronAPI.readFile(fileInfo.entryId);
            if (activeSource?.sourceId !== sourceId || sourceGeneration !== openRequestCounter || latestOpenRequestKey !== requestKey) return;
            if (content === null) { toast('\u26A0 Could not read file'); return; }
            const opened = openTabs.find(tab => tab.sourceId === fileInfo.sourceId && tab.entryId === fileInfo.entryId);
            if (opened) { switchToTab(opened.id); return; }
            enter(content, fileInfo.name, fileInfo);
        } catch {
            if (sourceGeneration === openRequestCounter && latestOpenRequestKey === requestKey) toast('\u26A0 Could not read file');
        } finally {
            pendingOpenRequests.delete(requestKey);
            if (sourceGeneration === openRequestCounter && latestOpenRequestKey === requestKey) hideLoader();
        }
    })();
    pendingOpenRequests.set(requestKey, operation);
    return operation;
}

/* -- Raw editor -------------------------------------------- */
rawEditor.addEventListener('input', () => {
    if (currentReadOnly) { rawEditor.value = MD; return; }
    MD = rawEditor.value;
    const cur = rawEditor.value.slice(0, rawEditor.selectionStart).split('\n').length;
    setLnums(MD, lnums, cur);
    schedRender();
    updateStats();
    markDirty();
});
rawEditor.addEventListener('scroll', () => {
    syncScroll(rawEditor, lnums);
    _syncBackdrop(rawEditor, $('raw-backdrop'));
});
rawEditor.addEventListener('keydown', editorKeys);
rawEditor.addEventListener('click', () => {
    const cur = rawEditor.value.slice(0, rawEditor.selectionStart).split('\n').length;
    setLnums(MD, lnums, cur);
});
rawEditor.addEventListener('keyup', () => {
    const cur = rawEditor.value.slice(0, rawEditor.selectionStart).split('\n').length;
    setLnums(MD, lnums, cur);
});

splitEd.addEventListener('input', () => {
    if (currentReadOnly) { splitEd.value = MD; return; }
    MD = splitEd.value;
    rawEditor.value = MD;
    const currentLine = splitEd.value.slice(0, splitEd.selectionStart).split('\n').length;
    setLnums(MD, splitLnums, currentLine);
    schedRender();
    updateStats();
    markDirty();
});
splitEd.addEventListener('scroll', () => {
    syncScroll(splitEd, splitLnums);
    _syncBackdrop(splitEd, $('split-backdrop'));
});
const updateSplitCurrentLine = () => {
    const currentLine = splitEd.value.slice(0, splitEd.selectionStart).split('\n').length;
    setLnums(MD, splitLnums, currentLine);
};
splitEd.addEventListener('click', updateSplitCurrentLine);
splitEd.addEventListener('keyup', updateSplitCurrentLine);
splitEd.addEventListener('keydown', editorKeys);

function editorKeys(e) {
    const ta = e.target;
    if (currentReadOnly) {
        if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); e.stopPropagation(); saveCurrentFile(); }
        return;
    }
    // Tab -> 4 spaces
    if (e.key === 'Tab') {
        e.preventDefault();
        const s = ta.selectionStart, f = ta.selectionEnd;
        if (s === f) {
            ta.value = ta.value.slice(0,s) + '    ' + ta.value.slice(f);
            ta.selectionStart = ta.selectionEnd = s + 4;
        } else {
            const lines = ta.value.split('\n');
            let cs = 0;
            const sel = { s, f };
            const out = lines.map(line => {
                const ls = cs, le = cs + line.length;
                cs = le + 1;
                if (ls <= sel.f && le >= sel.s) return '    ' + line;
                return line;
            });
            ta.value = out.join('\n');
        }
        MD = ta.value;
        rawEditor.value = MD; splitEd.value = MD;
        setLnums(MD, ta === rawEditor ? lnums : splitLnums);
        schedRender();
        markDirty();
    }
    // Ctrl+Enter -> preview
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); setTab('preview'); }
    // Ctrl+S -> save
    if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); e.stopPropagation(); saveCurrentFile(); }
    // Auto-pairs
    const pairs = { '(':')', '[':']', '{':'}', '"':'"', "'":"'", '`':'`' };
    if (pairs[e.key]) {
        const s = ta.selectionStart, f = ta.selectionEnd;
        if (s !== f) {
            e.preventDefault();
            const sel = ta.value.slice(s, f);
            ta.value = ta.value.slice(0,s) + e.key + sel + pairs[e.key] + ta.value.slice(f);
            ta.selectionStart = s + 1; ta.selectionEnd = f + 1;
            MD = ta.value; rawEditor.value = MD; splitEd.value = MD;
            schedRender();
            markDirty();
        }
    }
    // Enter in list item -> continue list
    if (e.key === 'Enter') {
        const s = ta.selectionStart;
        const lineStart = ta.value.lastIndexOf('\n', s - 1) + 1;
        const line = ta.value.slice(lineStart, s);
        const listMatch = line.match(/^(\s*)([-*+]|\d+\.)\s/);
        if (listMatch) {
            e.preventDefault();
            const prefix = listMatch[1] + listMatch[2] + ' ';
            ta.value = ta.value.slice(0, s) + '\n' + prefix + ta.value.slice(s);
            ta.selectionStart = ta.selectionEnd = s + 1 + prefix.length;
            MD = ta.value; rawEditor.value = MD; splitEd.value = MD;
            setLnums(MD, ta === rawEditor ? lnums : splitLnums);
            schedRender();
            markDirty();
        }
    }
}

/* -- Tab shortcuts: Ctrl+Tab, Ctrl+Shift+Tab, Ctrl+W ----- */
// Handled via IPC from main process (Chromium swallows Ctrl+Tab before DOM keydown)
window.electronAPI.onSwitchTab(dir => {
    if (openTabs.length < 2) return;
    const curIdx = openTabs.findIndex(t => t.id === activeTabId);
    const next = (curIdx + dir + openTabs.length) % openTabs.length;
    switchToTab(openTabs[next].id);
});
window.electronAPI.onCloseTab(() => {
    if (activeTabId) closeTab(activeTabId);
});

/* -- Global Ctrl+S ----------------------------------------- */
document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 's') {
        e.preventDefault();
        saveCurrentFile();
    }
});

/* -- Context menu ----------------------------------------- */
const ctxMenu = $('ctx-menu');
let ctxTarget = null;
let ctxIsFolder = false;

function showCtxMenu(e, target, isFolder) {
    ctxTarget = target;
    ctxIsFolder = isFolder;
    ctxMenu.style.left = e.clientX + 'px';
    ctxMenu.style.top = e.clientY + 'px';
    const isFolderSource = target?.source === 'folder';
    $('ctx-open-explorer').style.display = isFolderSource && !isFolder ? '' : 'none';
    $('ctx-open-folder').style.display = isFolderSource && isFolder ? '' : 'none';
    ctxMenu.classList.add('show');
    // Reposition if off-screen
    requestAnimationFrame(() => {
        const r = ctxMenu.getBoundingClientRect();
        if (r.right > window.innerWidth) ctxMenu.style.left = (window.innerWidth - r.width - 4) + 'px';
        if (r.bottom > window.innerHeight) ctxMenu.style.top = (window.innerHeight - r.height - 4) + 'px';
    });
}

function hideCtxMenu() { ctxMenu.classList.remove('show'); }

document.addEventListener('click', hideCtxMenu);
document.addEventListener('contextmenu', e => {
    if (!e.target.closest('#file-list') && !e.target.closest('#ctx-menu')) hideCtxMenu();
});
window.addEventListener('blur', hideCtxMenu);

$('ctx-open-explorer').addEventListener('click', () => {
    hideCtxMenu();
    if (ctxTarget?.source === 'folder' && ctxTarget.entryId) window.electronAPI.showInExplorer(ctxTarget.entryId);
});

$('ctx-open-folder').addEventListener('click', () => {
    hideCtxMenu();
    if (ctxTarget?.source === 'folder') window.electronAPI.openFolderInExplorer(ctxTarget.sourceId, ctxTarget.relPath || '');
});

$('ctx-copy-path').addEventListener('click', async () => {
    hideCtxMenu();
    if (!ctxTarget) return;
    const displayPath = ctxTarget.source === 'bundle'
        ? activeSource.name + ' :: ' + ctxTarget.relPath
        : (ctxTarget.path || ctxTarget.relPath);
    if (displayPath) { await doCopy(displayPath); toast('\u2713 Path copied'); }
});

/* -- Save -------------------------------------------------- */
async function saveCurrentFile() {
    if (currentReadOnly || currentSource === 'bundle') {
        const savedCopy = await window.electronAPI.saveFileAs(fname, MD);
        if (savedCopy) toast('\u2713 Saved copy of ' + fname);
        return;
    }
    if (currentSource === 'folder' && currentEntryId) {
        const tab = openTabs.find(item => item.id === activeTabId);
        const revision = tab?.revision || 0;
        const entryId = currentEntryId;
        const ok = await window.electronAPI.saveFile(entryId, MD);
        if (ok) {
            if (tab?.revision === revision && tab.entryId === entryId) markClean(tab);
            toast('\u2713 Saved ' + (tab?.name || fname));
        } else toast('\u26A0 Save failed');
    } else {
        const tab = openTabs.find(item => item.id === activeTabId);
        const revision = tab?.revision || 0;
        const saved = await window.electronAPI.saveFileAs(fname, MD);
        const currentTab = tab && openTabs.find(item => item.id === tab.id);
        if (saved && currentTab) {
            const savedName = saved.split(/[\\/]/).pop();
            currentTab.name = savedName;
            currentTab.relPath = savedName;
            currentTab.storageKey = sourceEntryKey('memory', null, savedName);
            if (currentTab.revision === revision) markClean(currentTab);
            if (activeTabId === currentTab.id) {
                fname = savedName;
                $('fname-display').value = fname;
                document.title = fname + (isDirty ? ' *' : '') + ' \u2014 Markdown.View';
            }
            renderFileTabs();
            toast('\u2713 Saved ' + savedName);
        }
    }
}

$('btn-save').addEventListener('click', saveCurrentFile);

/* -- Paste detection (landing) ----------------------------- */
document.addEventListener('paste', e => {
    if (workspace.classList.contains('active')) return;
    if (e.target.closest('#bundle-source-dialog, input, textarea, [contenteditable="true"]')) return;
    if (document.activeElement === landTA) return;
    const t = e.clipboardData.getData('text/plain');
    if (t && t.trim()) { landTA.value = t; enter(t, 'pasted.md'); setTab('preview'); }
});

/* -- Copy & Download -------------------------------------- */
async function doCopy(text) {
    try { await navigator.clipboard.writeText(text); }
    catch {
        const ta = Object.assign(document.createElement('textarea'), { value: text });
        document.body.appendChild(ta); ta.select();
        document.execCommand('copy'); ta.remove();
    }
}

$('btn-copy-md').addEventListener('click', async () => { await doCopy(MD); toast('\u2713 Markdown copied'); });
$('btn-copy-html').addEventListener('click', async () => {
    await doCopy(renderCurrentHtml().html); toast('\u2713 HTML copied');
});
$('btn-dl').addEventListener('click', async () => {
    const saved = await window.electronAPI.saveFileAs(fname, MD);
    if (saved) toast('\u2713 Downloaded');
});

// Code block copy button (called from delegated events)
document.addEventListener('click', async event => {
    const copyButton = event.target.closest('.ccopy[data-code]');
    if (copyButton) {
        await doCopy(decodeURIComponent(copyButton.dataset.code));
        copyButton.textContent = '\u2713 Copied';
        copyButton.classList.add('ok');
        setTimeout(() => { copyButton.textContent = '\u2398 Copy'; copyButton.classList.remove('ok'); }, 1500);
        return;
    }
    const anchor = event.target.closest('a');
    if (!anchor) return;
    const external = anchor.dataset.externalHref || anchor.getAttribute('href');
    if (/^(https?:|mailto:)/i.test(external || '')) {
        event.preventDefault();
        await window.electronAPI.openExternal(external);
        return;
    }
    if (anchor.dataset.relativeHref) {
        event.preventDefault();
        const resolved = resolveRelativePath(currentRelPath || fname, anchor.dataset.relativeHref);
        const target = resolved && allFiles.find(file => file.relPath.toLowerCase() === resolved.path.toLowerCase());
        if (!target) { toast('\u26A0 Linked file is not in the current source'); return; }
        await openFile(target);
        if (resolved.hash) {
            let targetId = resolved.hash.slice(1);
            try { targetId = decodeURIComponent(targetId); } catch {}
            setTimeout(() => prevBody.querySelector('#' + CSS.escape(targetId))?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
        }
    }
});

/* -- TOC toggle -------------------------------------------- */
let tocUserHidden = localStorage.getItem('mdv_toc_hidden') === '1';

function setTocHidden(hide) {
    tocUserHidden = hide;
    localStorage.setItem('mdv_toc_hidden', hide ? '1' : '0');
    if (hide) {
        tocEl.classList.remove('show');
        tocEl.style.minWidth = '';
    } else {
        // Restore saved width if any
        const savedW = localStorage.getItem('mdv_toc_w');
        if (savedW) { tocEl.style.width = savedW + 'px'; tocEl.style.minWidth = savedW + 'px'; }
    }
    updateTocBtn();
}

function updateTocBtn() {
    $('btn-toc').classList.toggle('active', tocEl.classList.contains('show'));
}

$('btn-toc').addEventListener('click', () => {
    if (tocEl.classList.contains('show')) {
        setTocHidden(true);
    } else {
        if (!tocNav.children.length) { toast('No table of contents for this document'); return; }
        tocUserHidden = false;
        localStorage.setItem('mdv_toc_hidden', '0');
        tocEl.classList.add('show');
    }
    updateTocBtn();
});
$('toc-close').addEventListener('click', () => setTocHidden(true));

/* -- TOC resize drag -------------------------- */
(function() {
    const handle = $('toc-resize');
    if (!handle) return;
    let dragging = false;
    handle.addEventListener('mousedown', e => {
        e.preventDefault();
        dragging = true;
        handle.classList.add('drag');
        document.body.classList.add('cursor-resize');
        document.body.style.userSelect = 'none';
    });
    document.addEventListener('mousemove', e => {
        if (!dragging) return;
        const tocRect = tocEl.parentElement.getBoundingClientRect();
        const newW = Math.max(160, Math.min(400, e.clientX - tocRect.left));
        tocEl.style.width = newW + 'px';
        tocEl.style.minWidth = newW + 'px';
    });
    const stopDragging = () => {
        if (!dragging) return;
        dragging = false;
        handle.classList.remove('drag');
        document.body.classList.remove('cursor-resize');
        document.body.style.userSelect = '';
        localStorage.setItem('mdv_toc_w', tocEl.offsetWidth);
    };
    document.addEventListener('mouseup', stopDragging);
    window.addEventListener('blur', stopDragging);
    const savedW = localStorage.getItem('mdv_toc_w');
    if (savedW) { tocEl.style.width = savedW + 'px'; tocEl.style.minWidth = savedW + 'px'; }
})();

/* -- Preview width slider --------------------------------- */
const widthSlider = $('prev-width-slider');
const widthVal    = $('width-val');

function applyPreviewWidth(val) {
    const pct = val + '%';
    prevBody.style.maxWidth = pct;
    $('split-prev-body').style.maxWidth = pct;
    widthVal.textContent = val + '%';
}

(function() {
    const v = parseInt(localStorage.getItem('mdv_prev_width') || '72');
    widthSlider.value = v;
    applyPreviewWidth(v);
})();

widthSlider.addEventListener('input', () => {
    applyPreviewWidth(parseInt(widthSlider.value));
    localStorage.setItem('mdv_prev_width', widthSlider.value);
});

/* -- Font size slider ------------------------------------- */
const fontSlider  = $('font-size-slider');
const fontSizeVal = $('font-size-val');

function applyFontSize(val) {
    document.documentElement.style.setProperty('--md-font-size', val + 'px');
    fontSizeVal.textContent = val + 'px';
}

(function() {
    const v = parseInt(localStorage.getItem('mdv_font_size') || '16');
    fontSlider.value = v;
    applyFontSize(v);
})();

fontSlider.addEventListener('input', () => {
    applyFontSize(parseInt(fontSlider.value));
    localStorage.setItem('mdv_font_size', fontSlider.value);
});

/* -- Ctrl+/- and Ctrl+scroll = page zoom ------------------- */
let zoomLevel = parseFloat(localStorage.getItem('mdv_zoom') || '0');
window.electronAPI.setZoomLevel(zoomLevel);

function updateZoomDisplay() {
    const pct = Math.round(Math.pow(1.2, zoomLevel) * 100);
    $('sb-zoom').textContent = pct + '%';
}
updateZoomDisplay();

function applyZoom(delta) {
    zoomLevel = Math.max(-5, Math.min(5, zoomLevel + delta));
    window.electronAPI.setZoomLevel(zoomLevel);
    localStorage.setItem('mdv_zoom', zoomLevel);
    updateZoomDisplay();
}

function resetZoom() {
    zoomLevel = 0;
    window.electronAPI.setZoomLevel(0);
    localStorage.setItem('mdv_zoom', '0');
    updateZoomDisplay();
}

document.addEventListener('keydown', e => {
    if (!(e.ctrlKey || e.metaKey)) return;
    if (e.key === '=' || e.key === '+') { e.preventDefault(); applyZoom(0.5); }
    else if (e.key === '-') { e.preventDefault(); applyZoom(-0.5); }
    else if (e.key === '0') { e.preventDefault(); resetZoom(); }
});

document.addEventListener('wheel', e => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    applyZoom(e.deltaY < 0 ? 0.5 : -0.5);
}, { passive: false });

$('sb-zoom-wrap').addEventListener('click', resetZoom);

/* -- Code preview toggle (global -- controls code file visibility) -- */
window.MarkdownViewer.syncCodePreviewButton();
$('btn-code-preview').addEventListener('click', () => window.MarkdownViewer.toggleGlobalCodePreview(sourceContext));

/* -- Find in page (Ctrl+F) -- custom highlight + scroll --- */
const findBar      = $('find-bar');
const findInput    = $('find-input');
const findCount    = $('find-count');
const findCaseBtn  = $('find-case');
const findRegexBtn = $('find-regex');
const FIND_DOC_CAP = 2000;          // hard cap on in-doc highlights
let findOpen = false;
let findMatchIndex = -1;
let findMatches = [];          // array of <mark> elements
let findLastQuery = '';
let findDebounce = null;
let findWrapTimer = null;
let findMatchCase = localStorage.getItem('mdv_find_case') === '1';
let findRegexMode = localStorage.getItem('mdv_find_regex') === '1';
let findPatternError = false;  // regex mode: query failed to compile
let findCapped = false;        // doc scan hit FIND_DOC_CAP
findCaseBtn.classList.toggle('on', findMatchCase);
findRegexBtn.classList.toggle('on', findRegexMode);

// Literal by default; raw pattern in regex mode. Returns null on bad pattern.
function _findRegex(query) {
    findPatternError = false;
    const flags = findMatchCase ? 'g' : 'gi';
    try {
        return new RegExp(findRegexMode ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags);
    } catch {
        findPatternError = true;
        return null;
    }
}

function _findGetTarget() {
    if (curTab === 'preview') return { mode: 'dom', roots: [{ root: prevBody, scroll: $('prev-scroll') }] };
    if (curTab === 'raw')     return { mode: 'ta',  editors: [{ ta: rawEditor, backdrop: $('raw-backdrop') }] };
    // Split: both textarea AND preview
    return {
        mode: 'both',
        editors: [{ ta: splitEd, backdrop: $('split-backdrop') }],
        roots:   [{ root: $('split-prev-body'), scroll: $('split-prev-scroll') }],
    };
}

function _findClear() {
    // Remove <mark> highlights from preview DOM nodes
    document.querySelectorAll('#prev-body .find-hl, #split-prev-body .find-hl').forEach(m => {
        const parent = m.parentNode;
        if (!parent) return;
        parent.replaceChild(document.createTextNode(m.textContent), m);
        parent.normalize();
    });
    // Remove any lingering active highlight class
    document.querySelectorAll('.find-hl-active').forEach(el => el.classList.remove('find-hl-active'));
    findMatches = [];
    findMatchIndex = -1;
    // Clear backdrops
    const rb = $('raw-backdrop');
    const sb = $('split-backdrop');
    if (rb) rb.textContent = '';
    if (sb) sb.textContent = '';
    // Clear line number highlights
    document.querySelectorAll('.ln.find-ln, .ln.find-active').forEach(el => {
        el.classList.remove('find-ln', 'find-active');
    });
}

/* -- Backdrop sync: keep backdrop scroll in sync with textarea -- */
function _syncBackdrop(ta, backdrop) {
    if (!ta || !backdrop) return;
    backdrop.scrollTop = ta.scrollTop;
    backdrop.scrollLeft = ta.scrollLeft;
}

/* -- Measure monospace character width using canvas -- */
let _cachedCharWidths = new WeakMap();
function _measureCharWidth(ta) {
    if (_cachedCharWidths.has(ta)) return _cachedCharWidths.get(ta);
    const style = window.getComputedStyle(ta);
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const w = ctx.measureText('0000000000').width / 10;
    _cachedCharWidths.set(ta, w);
    return w;
}

/* -- Calculate visual column accounting for tab stops -- */
function _getVisualCol(lineText, tabSize) {
    let col = 0;
    for (let i = 0; i < lineText.length; i++) {
        if (lineText[i] === '\t') col += tabSize - (col % tabSize);
        else col++;
    }
    return col;
}

/* -- Build backdrop highlights using calculated positions -- */
function _buildAndRenderBackdrop(ta, backdrop, query) {
    if (!ta || !backdrop) return [];
    const text = ta.value;
    const re = _findRegex(query);
    if (!re) return [];
    const indices = [];
    let m;
    while ((m = re.exec(text)) !== null) {
        if (!m[0]) { re.lastIndex++; continue; }   // zero-width: skip & advance
        indices.push({ index: m.index, len: m[0].length });
        if (indices.length >= FIND_DOC_CAP) { indices.capped = true; break; }
    }
    backdrop.innerHTML = '';
    if (!indices.length) return [];

    // Measure metrics from the textarea itself
    const style = window.getComputedStyle(ta);
    const lineH = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.65;
    const charW = _measureCharWidth(ta);
    const tabSize = parseInt(style.tabSize) || 4;
    const totalLines = text.split('\n').length;

    // Spacer provides correct scrollHeight to match textarea
    const spacer = document.createElement('div');
    spacer.style.cssText = `position:relative;height:${totalLines * lineH}px;width:${ta.scrollWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)}px;pointer-events:none;`;
    backdrop.appendChild(spacer);

    // Position each highlight mark at calculated coordinates
    for (let i = 0; i < indices.length; i++) {
        const { index, len } = indices[i];
        const before = text.slice(0, index);
        const lineNum = before.split('\n').length - 1;
        const lastNL = before.lastIndexOf('\n');
        const lineTextBefore = text.slice(lastNL + 1, index);
        const col = _getVisualCol(lineTextBefore, tabSize);

        const mark = document.createElement('mark');
        mark.className = 'find-hl';
        mark.dataset.findIdx = String(i);
        mark.textContent = text.slice(index, index + len);
        mark.style.cssText = `position:absolute;top:${lineNum * lineH}px;left:${col * charW}px;height:${lineH}px;line-height:${lineH}px;font-size:${style.fontSize};font-family:${style.fontFamily};`;
        spacer.appendChild(mark);
    }

    _syncBackdrop(ta, backdrop);
    return indices;
}

/* -- Highlight matches inside a DOM preview root ------------------
   Cross-node: the regex runs over the CONCATENATED text so phrases
   split by syntax-highlight spans (code blocks) or inline formatting
   (bold/italic) still match. Overlapped subranges are wrapped in
   <mark class="find-hl"> segments. Returns one record per logical
   match: { _type:'dom', _marks:[...], _scroll }. */
function _highlightDomRoot(root, query, scrollEl) {
    const re = _findRegex(query);
    const results = [];
    if (!re) return results;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    const nodes = [];          // [{ node, start }] -- start = offset in combined text
    let combined = '', node;
    while ((node = walker.nextNode())) {
        nodes.push({ node, start: combined.length });
        combined += node.nodeValue;
    }
    let m, ni = 0;
    while ((m = re.exec(combined)) !== null) {
        if (!m[0]) { re.lastIndex++; continue; }   // zero-width: skip & advance
        const mStart = m.index;
        const mEnd = m.index + m[0].length;
        // Skip nodes fully before this match
        while (ni < nodes.length && nodes[ni].start + (nodes[ni].node ? nodes[ni].node.nodeValue.length : 0) <= mStart) ni++;
        const marks = [];
        for (let i = ni; i < nodes.length; i++) {
            const rec = nodes[i];
            if (rec.start >= mEnd) break;          // matches ascend: nothing later overlaps
            if (!rec.node) continue;               // consumed by an earlier match
            const len = rec.node.nodeValue.length;
            if (rec.start + len <= mStart) continue;
            const s = Math.max(0, mStart - rec.start);
            const e = Math.min(len, mEnd - rec.start);
            if (e <= s) continue;
            const tn = rec.node;
            const mark = document.createElement('mark');
            mark.className = 'find-hl';
            mark.textContent = tn.nodeValue.slice(s, e);
            const frag = document.createDocumentFragment();
            if (s > 0) frag.appendChild(document.createTextNode(tn.nodeValue.slice(0, s)));
            frag.appendChild(mark);
            if (e < len) {
                const post = document.createTextNode(tn.nodeValue.slice(e));
                frag.appendChild(post);
                rec.node = post;                   // later matches may overlap the rest
            } else {
                rec.node = null;
            }
            rec.start += e;
            tn.parentNode.replaceChild(frag, tn);
            marks.push(mark);
        }
        if (marks.length) results.push({ _type: 'dom', _marks: marks, _scroll: scrollEl });
        if (results.length >= FIND_DOC_CAP) { results.capped = true; break; }
    }
    return results;
}

/* -- Markdown-syntax residual of a query ("## header-2" -> "header-2")
   Used as a preview fallback when the literal query (with md markers)
   obviously can't exist in rendered text. Returns null if nothing stripped. */
function _findMdResidual(query) {
    let q = query
        .replace(/^[ \t]{0,3}(#{1,6}|>+|\d{1,3}[)+]|[-*+])[ \t]+/, '')  // block markers
        .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')                       // links/images -> text
        .replace(/\*\*|__|~~|`/g, '')                                    // inline markers
        .trim();
    return (q && q !== query) ? q : null;
}

function _findHighlight(query) {
    _findClear();
    findBar.classList.remove('no-results');
    findCapped = false;
    if (!query) { findCount.textContent = ''; return; }
    findLastQuery = query;

    // Regex mode: fail fast on an invalid pattern, no scans
    if (findRegexMode && !_findRegex(query)) {
        findMatches = [];
        findMatchIndex = -1;
        findCount.textContent = 'Bad pattern';
        findBar.classList.add('no-results');
        return;
    }

    const target = _findGetTarget();

    // -- Raw mode: textarea only --
    if (target.mode === 'ta') {
        const { ta, backdrop } = target.editors[0];
        const indices = _buildAndRenderBackdrop(ta, backdrop, query);
        findCapped = !!indices.capped;
        findMatches = indices.map(mi => ({
            _taIndex: mi.index, _taLen: mi.len, _ta: ta, _backdrop: backdrop, _type: 'ta'
        }));
    }

    // -- Preview mode: DOM only --
    else if (target.mode === 'dom') {
        const { root, scroll } = target.roots[0];
        findMatches = _highlightDomRoot(root, query, scroll);
        // Raw-syntax queries ("## header-2") can't match rendered text
        // literally -- strip the markdown markers and locate the content
        if (!findMatches.length && !findRegexMode) {
            const residual = _findMdResidual(query);
            if (residual) {
                findMatches = _highlightDomRoot(root, residual, scroll);
                findCapped = !!findMatches.capped;
            }
        } else if (findMatches.capped) findCapped = true;
    }

    // -- Split mode: both textarea + preview --
    else if (target.mode === 'both') {
        const { ta, backdrop } = target.editors[0];
        const { root, scroll } = target.roots[0];

        // Textarea side
        const indices = _buildAndRenderBackdrop(ta, backdrop, query);
        findCapped = !!indices.capped;
        const taMatches = indices.map(mi => ({
            _taIndex: mi.index, _taLen: mi.len, _ta: ta, _backdrop: backdrop, _type: 'ta'
        }));

        // Preview side
        let domList = _highlightDomRoot(root, query, scroll);
        if (!domList.length && !findRegexMode) {
            const residual = _findMdResidual(query);
            if (residual) domList = _highlightDomRoot(root, residual, scroll);
        }
        if (domList.capped) findCapped = true;

        // Pair: each entry scrolls both sides
        findMatches = taMatches.map((tm, i) => {
            tm._pairedDom = domList[i] || null;
            return tm;
        });
        // Query may only exist in rendered form after markdown-stripping
        if (!findMatches.length && domList.length) findMatches = domList;
    }

    // Highlight all matching line numbers
    if (findMatches.length) {
        const lnEl = (target.mode === 'ta') ? lnums : (target.mode === 'both') ? splitLnums : null;
        if (lnEl && lnEl.children.length) {
            const matchedLines = new Set();
            for (const m of findMatches) {
                if (m._taIndex !== undefined && m._ta) {
                    matchedLines.add(m._ta.value.slice(0, m._taIndex).split('\n').length);
                }
            }
            for (const ln of matchedLines) {
                const span = lnEl.children[ln - 1];
                if (span) span.classList.add('find-ln');
            }
        }
        findMatchIndex = 0;
        _findSetActive(0);
        findCount.textContent = '1/' + findMatches.length + (findCapped ? '+' : '');
    } else {
        findMatchIndex = -1;
        findCount.textContent = 'No results';
        findBar.classList.add('no-results');
    }
}

function _findSetActive(idx) {
    document.querySelectorAll('.find-hl-active').forEach(el => el.classList.remove('find-hl-active'));
    document.querySelectorAll('.ln.find-active').forEach(el => el.classList.remove('find-active'));
    if (idx < 0 || idx >= findMatches.length) return;
    const match = findMatches[idx];
    // DOM marks -- one logical match may span several segments
    const domRec = (match._type === 'dom') ? match : match._pairedDom;
    if (domRec && domRec._marks) domRec._marks.forEach(el => el.classList.add('find-hl-active'));
    // Textarea backdrop mark
    if (match._backdrop) {
        const mark = match._backdrop.querySelector(`[data-find-idx="${idx}"]`);
        if (mark) mark.classList.add('find-hl-active');
    }
    // Highlight active line number
    if (match._taIndex !== undefined && match._ta) {
        const lineNum = match._ta.value.slice(0, match._taIndex).split('\n').length;
        const lnEl = match._ta === rawEditor ? lnums : splitLnums;
        const span = lnEl.children[lineNum - 1];
        if (span) span.classList.add('find-active');
    }
    _findScrollToMatch();
}

function _findScrollToMatch() {
    if (findMatchIndex < 0 || findMatchIndex >= findMatches.length) return;
    const match = findMatches[findMatchIndex];

    // Scroll textarea side
    if (match._taIndex !== undefined && match._ta) {
        const ta = match._ta;
        const backdrop = match._backdrop;
        const style = window.getComputedStyle(ta);
        const lineH = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.65;
        const textBefore = ta.value.slice(0, match._taIndex);
        const linesBefore = textBefore.split('\n').length - 1;
        ta.scrollTop = Math.max(0, linesBefore * lineH - ta.clientHeight / 3);

        // Horizontal: bring long unwrapped lines' match column into view
        const charW = _measureCharWidth(ta);
        const tabSize = parseInt(style.tabSize) || 4;
        const lineStart = textBefore.lastIndexOf('\n') + 1;
        const col = _getVisualCol(ta.value.slice(lineStart, match._taIndex), tabSize);
        const x1 = col * charW;
        const x2 = x1 + match._taLen * charW;
        const pad = 24;
        if (x1 < ta.scrollLeft + pad || x2 > ta.scrollLeft + ta.clientWidth - pad) {
            ta.scrollLeft = Math.max(0, x1 - ta.clientWidth / 3);
        }
        if (backdrop) _syncBackdrop(ta, backdrop);
    }

    // Scroll DOM/preview side
    const domRec = (match._type === 'dom') ? match : match._pairedDom;
    const firstMark = domRec && domRec._marks && domRec._marks[0];
    if (firstMark && domRec._scroll) _findScrollDomIntoView(firstMark, domRec._scroll);
}

// Bring a mark into view vertically AND horizontally. Unwrapped code
// blocks often scroll on their own <pre>, so walk up for a nested
// horizontal scroller too -- only adjust when actually off-screen.
function _findScrollDomIntoView(mark, scrollEl) {
    const markRect = mark.getBoundingClientRect();
    const pad = 24;

    const scrollRect = scrollEl.getBoundingClientRect();
    const offTop = markRect.top - scrollRect.top + scrollEl.scrollTop - scrollEl.clientHeight / 3;
    const tooRight = markRect.right > scrollRect.right - pad;
    const tooLeft = markRect.left < scrollRect.left + pad;
    const offLeft = markRect.left - scrollRect.left + scrollEl.scrollLeft - scrollEl.clientWidth / 3;
    scrollEl.scrollTo({
        top: Math.max(0, offTop),
        left: (tooRight || tooLeft) ? Math.max(0, offLeft) : scrollEl.scrollLeft,
        behavior: 'smooth',
    });

    // Nested horizontal scroller (unwrapped <pre> code block)
    let p = mark.parentElement;
    while (p && p !== scrollEl) {
        const ovx = window.getComputedStyle(p).overflowX;
        if ((ovx === 'auto' || ovx === 'scroll') && p.scrollWidth > p.clientWidth) {
            const pr = p.getBoundingClientRect();
            if (markRect.right > pr.right - pad || markRect.left < pr.left + pad) {
                const x = markRect.left - pr.left + p.scrollLeft - p.clientWidth / 3;
                p.scrollTo({ left: Math.max(0, x), behavior: 'smooth' });
            }
            break;
        }
        p = p.parentElement;
    }
}

function _findNavigate(backwards) {
    if (!findMatches.length) return;
    let wrapped = false;
    if (backwards) {
        if (findMatchIndex <= 0) { findMatchIndex = findMatches.length - 1; wrapped = true; }
        else findMatchIndex--;
    } else {
        if (findMatchIndex >= findMatches.length - 1) { findMatchIndex = 0; wrapped = true; }
        else findMatchIndex++;
    }
    _findSetActive(findMatchIndex);
    findCount.textContent = (findMatchIndex + 1) + '/' + findMatches.length + (findCapped ? '+' : '');
    // Flash the count so the user notices the search wrapped around
    if (wrapped) {
        findCount.classList.add('wrap');
        clearTimeout(findWrapTimer);
        findWrapTimer = setTimeout(() => findCount.classList.remove('wrap'), 700);
    }
}

// Current one-line editor/preview selection, usable as a find query
function _findGetSelectionText() {
    const ta = (curTab === 'raw') ? rawEditor : (curTab === 'split') ? splitEd : null;
    let sel = '';
    if (ta && ta.selectionStart !== ta.selectionEnd) {
        sel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
    } else {
        const s = window.getSelection();
        if (s && s.rangeCount && !s.isCollapsed && s.anchorNode) {
            const inPrev = prevBody.contains(s.anchorNode) || $('split-prev-body').contains(s.anchorNode);
            if (inPrev) sel = s.toString();
        }
    }
    return (sel && sel.indexOf('\n') === -1 && sel.trim()) ? sel : '';
}

function openFind() {
    findOpen = true;
    findBar.classList.add('show');
    // Adopt the current selection as the query (single-line only)
    const sel = _findGetSelectionText();
    if (sel) findInput.value = sel;
    setTimeout(() => { findInput.focus(); findInput.select(); }, 0);
    // If there's already a query, re-run highlighting
    if (findInput.value) {
        _findHighlight(findInput.value);
        if (findScope === 'root') _findSchedFolderSearch(findInput.value);
    }
}

function closeFind() {
    findOpen = false;
    findBar.classList.remove('show', 'no-results');
    _findStopFolderSearch();
    _findClear();
    findCount.textContent = '';
    // Keep findInput.value / findLastQuery so reopening resumes the last search

    // Return focus to editor
    if (curTab === 'raw') rawEditor.focus();
    else if (curTab === 'split') splitEd.focus();
}

function _findToggleCase() {
    findMatchCase = !findMatchCase;
    findCaseBtn.classList.toggle('on', findMatchCase);
    localStorage.setItem('mdv_find_case', findMatchCase ? '1' : '0');
    if (findInput.value) _findHighlight(findInput.value);
    if (findScope === 'root' && findInput.value && !findPatternError) _findSchedFolderSearch(findInput.value);
    findInput.focus();
}

function _findToggleRegex() {
    findRegexMode = !findRegexMode;
    findRegexBtn.classList.toggle('on', findRegexMode);
    localStorage.setItem('mdv_find_regex', findRegexMode ? '1' : '0');
    if (findInput.value) _findHighlight(findInput.value);
    if (findScope === 'root' && findInput.value && !findPatternError) _findSchedFolderSearch(findInput.value);
    findInput.focus();
}

/* -- Scope: current document (default) vs entire folder from root -- */
const findScopeBtn = $('find-scope');
const findResults  = $('find-results');
const FIND_MAX_FILES = 400;
const FIND_MAX_HITS_PER_FILE = 50;
let findScope = localStorage.getItem('mdv_find_scope') === 'root' ? 'root' : 'file';
const _findContentCache = new Map();   // 'sourceId:entryId' -> { mtime, size, content }
let _findFolderGen = 0;
let _findFolderDebounce = null;
let _findFolderStats = null;

function _findSyncScopeBtn() {
    const root = findScope === 'root';
    findScopeBtn.classList.toggle('on', root);
    findScopeBtn.textContent = root ? 'Root' : 'File';
    findScopeBtn.title = root
        ? 'Scope: entire folder from root (Alt+S)'
        : 'Scope: current document (Alt+S)';
}
_findSyncScopeBtn();

function _findStopFolderSearch() {
    _findFolderGen++;                // invalidate any in-flight scan
    clearTimeout(_findFolderDebounce);
    _findFolderStats = null;
    _renderFindResults();
}

function _findSchedFolderSearch(query) {
    clearTimeout(_findFolderDebounce);
    _findFolderDebounce = setTimeout(() => _findRunFolderSearch(query), 300);
}

function _findToggleScope() {
    if (findScope !== 'root' && !allFiles.length) { toast('\u26A0 Open a folder or bundle first'); return; }
    findScope = findScope === 'root' ? 'file' : 'root';
    localStorage.setItem('mdv_find_scope', findScope);
    _findSyncScopeBtn();
    _findStopFolderSearch();
    if (findScope === 'root' && findInput.value) _findSchedFolderSearch(findInput.value);
    findInput.focus();
}

// Live editor content wins for open tabs (may hold unsaved edits)
async function _findReadContent(file) {
    const tab = openTabs.find(t => t.sourceId === file.sourceId && t.entryId === file.entryId);
    if (tab && typeof tab.content === 'string') return tab.content;
    const key = file.sourceId + ':' + file.entryId;
    const cached = _findContentCache.get(key);
    if (cached && cached.mtime === file.mtime && cached.size === file.size) return cached.content;
    const content = file.source === 'bundle'
        ? await window.UnpackViewer.readEntry(file)
        : await window.electronAPI.readFile(file.entryId);
    if (typeof content === 'string') {
        if (_findContentCache.size > 500) _findContentCache.clear();
        _findContentCache.set(key, { mtime: file.mtime, size: file.size, content });
    }
    return content;
}

function _findHitsInText(text, query) {
    const re = _findRegex(query);
    const hits = [];
    if (!re) return { hits, total: 0, truncated: false };
    let total = 0, m;
    while ((m = re.exec(text)) !== null) {
        if (!m[0]) { re.lastIndex++; continue; }   // zero-width: skip & advance
        total++;
        if (hits.length >= FIND_MAX_HITS_PER_FILE) continue;
        const before = text.slice(0, m.index);
        const lineStart = before.lastIndexOf('\n') + 1;
        let lineEnd = text.indexOf('\n', m.index + m[0].length);
        if (lineEnd === -1) lineEnd = text.length;
        hits.push({
            line: before.split('\n').length,
            col: m.index - lineStart,
            len: m[0].length,
            lineText: text.slice(lineStart, lineEnd).slice(0, 240),
        });
    }
    return { hits, total, truncated: total > hits.length };
}

async function _findRunFolderSearch(query) {
    const gen = ++_findFolderGen;
    // Regex mode: don't fan out a folder scan on a broken pattern
    if (!_findRegex(query)) {
        _findFolderStats = { error: true, results: [], hits: 0, filesWithHits: 0, searching: false, anyTruncated: false, cappedFiles: false };
        _renderFindResults();
        return;
    }
    const sourceFiles = allFiles.filter(f => !activeSource || f.sourceId === activeSource.sourceId);
    const files = sourceFiles.slice(0, FIND_MAX_FILES);
    _findFolderStats = {
        results: [], hits: 0, filesWithHits: 0, searching: true, anyTruncated: false,
        cappedFiles: sourceFiles.length > FIND_MAX_FILES,
    };
    _renderFindResults();
    for (let i = 0; i < files.length; i++) {
        const content = await _findReadContent(files[i]);
        if (gen !== _findFolderGen) return;   // superseded or closed
        if (typeof content === 'string') {
            const r = _findHitsInText(content, query);
            if (r.hits.length) {
                _findFolderStats.results.push({ file: files[i], hits: r.hits, total: r.total });
                _findFolderStats.hits += r.total;
                _findFolderStats.filesWithHits++;
                if (r.truncated) _findFolderStats.anyTruncated = true;
            }
        }
        // Progressive repaint + yield so big folders never freeze the UI
        if (i % 12 === 11) { _renderFindResults(); await new Promise(r => setTimeout(r, 0)); }
    }
    if (gen !== _findFolderGen) return;
    _findFolderStats.searching = false;
    _renderFindResults();
}

function _renderFindResults() {
    findResults.textContent = '';
    const st = _findFolderStats;
    if (!st || !findOpen || findScope !== 'root') { findResults.classList.remove('show'); return; }
    findResults.classList.add('show');

    const hdr = document.createElement('div');
    hdr.className = 'fr-hdr';
    const plural = (n, s) => n + ' ' + s + (n === 1 ? '' : 's');
    let hdrText = st.error
        ? 'Invalid regex pattern'
        : st.searching
            ? 'Searching\u2026 ' + plural(st.hits, 'hit') + ' so far'
            : (st.hits ? plural(st.hits, 'hit') + ' in ' + plural(st.filesWithHits, 'file') : 'No results in folder');
    if (!st.searching && st.cappedFiles) hdrText += ' (first ' + FIND_MAX_FILES + ' files)';
    if (st.anyTruncated) hdrText += ' \u2022 more per file';
    hdr.textContent = hdrText;
    findResults.appendChild(hdr);

    st.results.forEach((res, fi) => {
        const fr = document.createElement('div');
        fr.className = 'fr-file';
        fr.dataset.fi = String(fi);
        fr.dataset.occ = '0';
        fr.title = res.file.relPath;
        const nm = document.createElement('span'); nm.textContent = res.file.name;
        const dir = document.createElement('span'); dir.className = 'fr-dir'; dir.textContent = res.file.dir || '';
        const n = document.createElement('span'); n.className = 'fr-n'; n.textContent = String(res.total);
        fr.append(nm, dir, n);
        findResults.appendChild(fr);
        res.hits.forEach((hit, oi) => {
            const row = document.createElement('div');
            row.className = 'fr-match';
            row.dataset.fi = String(fi);
            row.dataset.occ = String(oi);
            const ln = document.createElement('span'); ln.className = 'fr-ln'; ln.textContent = hit.line + ':';
            const before = document.createElement('span'); before.textContent = hit.lineText.slice(0, hit.col);
            const mk = document.createElement('span'); mk.className = 'fr-hit'; mk.textContent = hit.lineText.slice(hit.col, hit.col + hit.len);
            const after = document.createElement('span'); after.textContent = hit.lineText.slice(hit.col + hit.len);
            row.append(ln, before, mk, after);
            findResults.appendChild(row);
        });
    });
}

async function _findJumpToResult(fi, occ) {
    const res = _findFolderStats && _findFolderStats.results[fi];
    if (!res) return;
    await openFile(res.file);
    // Let render settle, then highlight and jump to that occurrence in the doc
    setTimeout(() => {
        if (!findOpen || !findInput.value) return;
        _findHighlight(findInput.value);
        const idx = Math.min(occ, findMatches.length - 1);
        if (idx >= 0) {
            findMatchIndex = idx;
            _findSetActive(idx);
            findCount.textContent = (idx + 1) + '/' + findMatches.length + (findCapped ? '+' : '');
        }
    }, 120);
}

findResults.addEventListener('click', e => {
    const row = e.target.closest('[data-fi]');
    if (!row) return;
    _findJumpToResult(parseInt(row.dataset.fi, 10), parseInt(row.dataset.occ, 10));
});
// Keep focus in the find input while browsing results (but let the scrollbar work)
findResults.addEventListener('mousedown', e => { if (e.target !== findResults) e.preventDefault(); });

// Typing -> debounced search
findInput.addEventListener('input', () => {
    clearTimeout(findDebounce);
    findDebounce = setTimeout(() => {
        const q = findInput.value;
        if (q === findLastQuery) return;
        findLastQuery = q;
        _findHighlight(q);
        if (findScope === 'root') {
            if (q) _findSchedFolderSearch(q);
            else _findStopFolderSearch();
        }
    }, 150);
});

// Keyboard in find input
findInput.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); _findNavigate(e.shiftKey); }
    if (e.key === 'F3') { e.preventDefault(); _findNavigate(e.shiftKey); return; }
    if (e.altKey && (e.key === 'c' || e.key === 'C')) { e.preventDefault(); _findToggleCase(); return; }
    if (e.altKey && (e.key === 'r' || e.key === 'R')) { e.preventDefault(); _findToggleRegex(); return; }
    if (e.altKey && (e.key === 's' || e.key === 'S')) { e.preventDefault(); _findToggleScope(); return; }
    if (e.key === 'Escape') { e.preventDefault(); closeFind(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key === 'f') { e.preventDefault(); findInput.select(); }
});
// Prevent focus loss on mousedown inside find bar
findBar.addEventListener('mousedown', e => {
    if (e.target !== findInput) { e.preventDefault(); findInput.focus(); }
});

$('find-next').addEventListener('click', () => _findNavigate(false));
$('find-prev').addEventListener('click', () => _findNavigate(true));
$('find-close').addEventListener('click', closeFind);
findCaseBtn.addEventListener('click', _findToggleCase);
findRegexBtn.addEventListener('click', _findToggleRegex);
findScopeBtn.addEventListener('click', _findToggleScope);

document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
        e.preventDefault();
        e.stopPropagation();
        if (findOpen) { findInput.focus(); findInput.select(); }
        else openFind();
        return;
    }
    // F3 / Shift+F3 keep working while focus is back in the editor/preview
    if (e.key === 'F3' && findOpen) { e.preventDefault(); _findNavigate(e.shiftKey); return; }
    if (e.key === 'Escape' && findOpen) { e.preventDefault(); closeFind(); return; }
});

/* -- Toast ------------------------------------------------ */
function toast(msg, dur = 1800) {
    const t = $('toast'); t.textContent = msg;
    t.classList.add('show');
    setTimeout(() => t.classList.remove('show'), dur);
}

/* -- Split divider drag ---------------------------------- */
(function() {
    const div = $('vdivider'), sr = $('split-raw'), sp = $('split-prev-scroll');
    let drag = false;
    const savedSplit = parseInt(localStorage.getItem('mdv_split_pct') || '50');
    sr.style.flex = `0 0 ${savedSplit}%`;
    sp.style.flex = `0 0 ${100 - savedSplit}%`;

    div.addEventListener('mousedown', () => {
        drag = true;
        div.classList.add('drag');
        document.body.classList.add('cursor-resize');
        document.body.style.userSelect = 'none';
    });
    document.addEventListener('mousemove', e => {
        if (!drag) return;
        const p = div.parentElement.getBoundingClientRect();
        const pct = Math.max(20, Math.min(80, (e.clientX - p.left) / p.width * 100));
        sr.style.flex = `0 0 ${pct}%`;
        sp.style.flex = `0 0 ${100 - pct}%`;
    });
    const stopDragging = () => {
        if (!drag) return;
        drag = false;
        div.classList.remove('drag');
        document.body.classList.remove('cursor-resize');
        document.body.style.userSelect = '';
        const curPct = parseFloat(sr.style.flex.match(/[\d.]+/)?.[0] || 50);
        localStorage.setItem('mdv_split_pct', Math.round(curPct));
    };
    document.addEventListener('mouseup', stopDragging);
    window.addEventListener('blur', stopDragging);
})();

/* -- Drag & drop files ----------------------------------- */
function isSupportedDropName(name) {
    return isSupportedTextName(name);
}

document.addEventListener('dragover', e => {
    e.preventDefault();
    if (dragTabId || ![...(e.dataTransfer?.types || [])].includes('Files')) return;
    const files = [...(e.dataTransfer?.files || [])];
    const valid = files.length === 0 || (files.length === 1 && isSupportedDropName(files[0].name));
    document.body.classList.toggle('cursor-copy', valid);
    document.body.classList.toggle('cursor-blocked', !valid);
});
document.addEventListener('dragleave', e => {
    if (!e.relatedTarget) document.body.classList.remove('cursor-copy', 'cursor-blocked');
});
document.addEventListener('drop', async e => {
    e.preventDefault();
    document.body.classList.remove('cursor-copy', 'cursor-blocked');
    const files = e.dataTransfer.files;
    if (!files.length) return;
    const file = files[0];
    if (!isSupportedTextName(file.name)) { toast('\u26A0 Unsupported file type (binary)'); return; }
    const reader = new FileReader();
    reader.onload = event => enter(event.target.result, file.name);
    reader.readAsText(file);
});

window.addEventListener('beforeunload', event => {
    saveActiveTabState();
    if (openTabs.some(tab => tab.isDirty)) {
        event.preventDefault();
        event.returnValue = '';
    }
});

/* -- Pill init + restore last dir ------------------------ */
window.addEventListener('load', async () => {
    syntaxHighlighter.configure({ tabReplace: '    ' });
    document.querySelectorAll('.t-btn').forEach(b => b.classList.toggle('on', b.dataset.tab === curTab));
    const b = document.querySelector('.t-btn.on');
    if (b) {
        const sr = tabs.getBoundingClientRect(), br = b.getBoundingClientRect();
        pill.style.left = (br.left - sr.left - 3) + 'px';
        pill.style.width = br.width + 'px';
    }

    // Restore last watched dir
    const lastDir = localStorage.getItem('mdv_last_dir');
    if (lastDir) {
        await openFolderByPath(lastDir);
    }
    renderRecentFolders();
    renderRecentBundles();
});