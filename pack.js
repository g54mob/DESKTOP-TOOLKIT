const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const DELIMITER_PREFIX = '<!-- ==== FILE: ';
const DELIMITER_SUFFIX = ' ==== -->';
// Binary files embedded via -b64 get a DISTINCT sentinel so a parser can tell
// text from base64 without sniffing extensions; unpack.js restores the bytes.
const B64_PREFIX = '<!-- ==== B64FILE: ';
// Base64 emits as ONE line per file by default (machine-friendly); a pack a
// human will OPEN can opt into 76-col wrapping (-wrap, RFC 4648 MIME style).
// unpack.js strips all whitespace before decoding, so both round-trip the same.
const B64_WRAP = 76;
// Per-file embed cap for -b64 binaries ("1 MB for now") -- a binary at/over
// the cap is skipped and listed, never silently packed as UTF-8 garbage or as
// a multi-MB base64 swamp. Bump this constant when the embed budget grows.
const BINARY_MAX_BYTES = 1024 * 1024;
const BINARY_EXTS = new Set(['.png','.jpg','.jpeg','.gif','.bmp','.webp','.ico','.tiff','.heic',
    '.dll','.exe','.so','.dylib','.pdb','.mdb',
    '.ogg','.mp3','.wav','.flac','.aac',
    '.mp4','.avi','.mov','.mkv',
    '.zip','.rar','.7z','.gz','.tar',
    '.ttf','.otf','.woff','.woff2',
    '.asset','.prefab','.unity',".unitypackage",'.meta','.mat','.shader','.fbx','.obj','.blend',".DS_Store",
    '.cache']);

// Always skipped (Q3 decision) -- in addition to anything the user passes --
// UNLESS -b64 whitelists them. NOTE this set conflates two kinds: true binaries
// (.png, .dll, .fbx, NuGet's NUL-filled *.assets.cache -- corrupt as UTF-8) and
// Unity TEXT assets (.meta, .asset, .prefab, .mat, .unity, .shader -- YAML
// skipped as feed noise). An explicit -b64 list force-embeds either kind as
// base64, but "-b64 all" must NOT: it content-sniffs each file and packs the
// YAML ones as readable text.
const DEFAULT_IGNORE_DIRS = new Set(['.git', 'node_modules']);

// 'nul' -- the classic Windows accident: a POSIX-shell `> nul` redirect writes
// a REAL (usually empty) file named nul instead of using the null device.
// Never feed material, so it is ignored like the default dirs above.
const DEFAULT_IGNORE_NAMES = new Set(['nul']);

// ---------------------------------------------------------------------------
// -clean: ASCII substitution table.
//
// INLINED ON PURPOSE. pack.js is copied standalone into other workspaces that
// have no .common/ folder, so it must run with zero external requires. This
// block MIRRORS .common/scripts/clean-special-chars.js, which is the source of
// truth and the richer CLI. Change the table THERE first, then re-sync here;
// framework-check.js asserts the two stay identical.
// ---------------------------------------------------------------------------
const ASCII_FOLD = [
    [/[\u2018\u2019\u201a\u201b\u2032\u2035]/g, "'"],   // curly single, prime
    [/[\u201c\u201d\u201e\u201f\u2033\u2036]/g, '"'],   // curly double, double prime
    [/\u00ab/g, '<<'], [/\u00bb/g, '>>'],
    [/\u2039/g, '<'], [/\u203a/g, '>'],

    [/[\u2014\u2015]/g, '--'],                          // em dash, horizontal bar
    [/[\u2010\u2011\u2012\u2013\u2212]/g, '-'],         // hyphens, en dash, minus
    [/\u00ad/g, ''],                                    // soft hyphen

    [/\u2026/g, '...'],
    [/\u22ef/g, '...'], [/\u22ee/g, ':'],
    [/[\u00b7\u2022\u2023\u2043\u2219\u25cf\u25cb\u25aa\u25ab\u25a0\u25a1]/g, '*'],
    [/\u203c/g, '!!'], [/\u2047/g, '??'],
    [/\u2048/g, '?!'], [/\u2049/g, '!?'],
    [/\u00a1/g, '!'], [/\u00bf/g, '?'],
    [/\u00a7/g, 'Sec.'], [/\u00b6/g, 'Para.'],
    [/\u2116/g, 'No.'],

    [/\u2264/g, '<='], [/\u2265/g, '>='],
    [/\u2260/g, '!='], [/[\u2248\u223c\u223f]/g, '~='],
    [/\u2261/g, '=='],
    [/\u00d7/g, 'x'], [/\u00f7/g, '/'],
    [/\u00b0/g, 'deg'], [/\u00b1/g, '+/-'],
    [/\u221e/g, 'inf'], [/\u221a/g, 'sqrt'],
    [/\u2211/g, 'sum'], [/\u220f/g, 'prod'],
    [/\u222b/g, 'integral'], [/\u2202/g, 'd'],
    [/\u2205/g, '{}'],
    [/\u2208/g, ' in '], [/\u2209/g, ' not in '],
    [/\u2227/g, '&&'], [/\u2228/g, '||'], [/\u00ac/g, '!'],
    [/\u2200/g, 'forall'], [/\u2203/g, 'exists'],

    [/\u00bd/g, '1/2'], [/\u00bc/g, '1/4'], [/\u00be/g, '3/4'],
    [/\u2153/g, '1/3'], [/\u2154/g, '2/3'],
    [/\u215b/g, '1/8'], [/\u215c/g, '3/8'], [/\u215d/g, '5/8'], [/\u215e/g, '7/8'],

    [/\u00b2/g, '^2'], [/\u00b3/g, '^3'], [/\u00b9/g, '^1'],
    [/\u2070/g, '^0'], [/[\u2074-\u2079]/g, m => '^' + (m.codePointAt(0) - 0x2070)],
    [/[\u2080-\u2089]/g, m => '_' + (m.codePointAt(0) - 0x2080)],

    [/[\u2192\u27a1\u2794\u279c\u27f6\u21a6\u2799]/g, '->'],
    [/[\u2190\u27f5]/g, '<-'],
    [/[\u2194\u21d4\u27f7]/g, '<->'],
    [/[\u21d2\u27f9]/g, '=>'], [/[\u21d0\u27f8]/g, '<='],
    [/[\u2191\u21d1]/g, '^'], [/[\u2193\u21d3]/g, 'v'], [/\u2195/g, '^v'],

    [/[\u25b2\u25b4\u25b3]/g, '^'],
    [/[\u25bc\u25be\u25bd]/g, 'v'],
    [/[\u25b6\u25b8\u25b7\u276f\u203a]/g, '>'],
    [/[\u25c0\u25c2\u25c1\u276e]/g, '<'],
    [/[\u25c6\u25c7\u25ca]/g, '<>'],

    [/[\u2705\u2714\u2713]/g, '[x]'],
    [/[\u274c\u2717\u2718]/g, '[ ]'],
    [/[\u2715\u2716]/g, 'x'],                           // close/dismiss X, NOT a fail marker
    [/[\u26a0\u2757\u2755]/g, '(!)'],
    [/\u2795/g, '+'],
    [/\u2796/g, '-'],
    [/[\u2731\u2732\u2733\u273b\u273c]/g, '*'],

    [/\u{1F534}/gu, '[RED]'], [/\u{1F7E1}/gu, '[AMBER]'], [/\u{1F7E2}/gu, '[GREEN]'],
    [/\u{1F7E0}/gu, '[ORANGE]'], [/\u{1F535}/gu, '[BLUE]'], [/\u{1F7E3}/gu, '[PURPLE]'],
    [/\u26aa/g, '[WHITE]'], [/\u26ab/g, '[BLACK]'], [/\u26d4/g, '[STOP]'],

    [/\u2122/g, '(TM)'], [/\u00a9/g, '(C)'], [/\u00ae/g, '(R)'],
    [/\u2103/g, 'degC'], [/\u2109/g, 'degF'],
    [/\ufb01/g, 'fi'], [/\ufb02/g, 'fl'],

    [/\u2318/g, 'Cmd'], [/\u2325/g, 'Alt'], [/\u21e7/g, 'Shift'], [/\u2303/g, 'Ctrl'],
    [/[\u23ce\u21b5\u21a9]/g, 'Enter'],

    [/[\u2500\u2501\u2504\u2505\u2508\u2509\u254c\u254d\u2550]/g, '-'],
    [/[\u2502\u2503\u2506\u2507\u250a\u250b\u254e\u254f\u2551]/g, '|'],
    [/[\u2500-\u257f]/g, '+'],
    [/[\u2580-\u259f]/g, '#'],

    [/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, ' '],
    [/[\u2028\u2029]/g, '\n'],
    [/[\u200b-\u200d\u2060\ufeff\ufe0e\ufe0f]/g, ''],
];

// Fullwidth ASCII forms (U+FF01-FF5E) map 1:1 onto ASCII by subtracting 0xFEE0.
const foldFullwidth = s => s.replace(/[\uff01-\uff5e]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));

// Real CONTENT, never decoration: natural-language scripts plus Braille
// (used verbatim as CLI spinner frames). Folding these destroys meaning.
const PRESERVE_BLOCKS = [
    [0x0080, 0x024f, 'Latin-1 / accented Latin'],
    [0x0370, 0x03ff, 'Greek'],
    [0x0400, 0x04ff, 'Cyrillic'],
    [0x0590, 0x08ff, 'Hebrew / Arabic'],
    [0x0900, 0x0dff, 'Indic'],
    [0x0e00, 0x0e7f, 'Thai'],
    [0x20a0, 0x20bf, 'currency (may be data)'],
    [0x2800, 0x28ff, 'Braille (functional)'],
    [0x3040, 0x30ff, 'Kana (Japanese)'],
    [0x3400, 0x9fff, 'CJK ideograph'],
    [0xac00, 0xd7af, 'Hangul (Korean)'],
    [0xf900, 0xfaff, 'CJK compatibility'],
];

const CTRL_NAMES = {
    0: 'NUL', 1: 'SOH', 2: 'STX', 3: 'ETX', 4: 'EOT', 5: 'ENQ', 6: 'ACK', 7: 'BEL',
    8: 'BS', 11: 'VT', 12: 'FF', 14: 'SO', 15: 'SI', 26: 'SUB', 27: 'ESC', 127: 'DEL',
};
const ctrlName = cp => CTRL_NAMES[cp] || 'CTRL';
const cpOf = ch => 'U+' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0');

const preserveLabel = cp => {
    for (const [lo, hi, label] of PRESERVE_BLOCKS) if (cp >= lo && cp <= hi) return label;
    return null;
};

function foldToAscii(text) {
    let out = foldFullwidth(text);
    for (const [re, rep] of ASCII_FOLD) out = out.replace(re, rep);
    const leftover = new Map();
    for (const ch of out) {
        if (ch.codePointAt(0) <= 127) continue;
        leftover.set(ch, (leftover.get(ch) || 0) + 1);
    }
    return { text: out, leftover };
}

function splitLeftover(leftover) {
    const content = [], decor = [];
    for (const [ch, n] of leftover) {
        const label = preserveLabel(ch.codePointAt(0));
        (label ? content : decor).push({ ch, n, label });
    }
    const bycount = (a, b) => b.n - a.n;
    return { content: content.sort(bycount), decor: decor.sort(bycount) };
}

function countChars(text) {
    const m = new Map();
    for (const ch of text) {
        if (ch.codePointAt(0) <= 127) continue;
        m.set(ch, (m.get(ch) || 0) + 1);
    }
    return m;
}

// C0 controls are INSIDE the ASCII range, so a "codePoint > 127" test misses them.
function countControls(text) {
    const m = new Map();
    for (const ch of text) {
        const cp = ch.codePointAt(0);
        if (cp === 9 || cp === 10 || cp === 13) continue;
        if (cp <= 0x1f || cp === 0x7f) m.set(ch, (m.get(ch) || 0) + 1);
    }
    return m;
}

/** What one character folds to. '' means deleted; null means no mapping exists. */
function replacementFor(ch) {
    const out = foldToAscii(ch).text;
    return [...out].some(c => c.codePointAt(0) > 127) ? null : out;
}

/** Per-character counts of what actually got folded = before minus leftover. */
function foldedBreakdown(before, leftover) {
    const out = new Map();
    for (const [ch, n] of before) {
        const kept = leftover.get(ch) || 0;
        if (n - kept > 0) out.set(ch, n - kept);
    }
    return out;
}

function getAllFiles(dirPath, ignoreDirs) {
    let results = [];
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        if (ignoreDirs.has(entry.name.toLowerCase())) continue;
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) results = results.concat(getAllFiles(fullPath, ignoreDirs));
        else results.push(fullPath);
    }
    return results.sort();
}

// Pattern forms: "node_modules/" -> directory name, "*.md" / ".md" / "md" -> extension,
// anything else -> filename glob matched against the basename ("history.json", "*.log.txt").
function parsePatterns(str, ignoreExts, ignoreDirs, ignoreNames) {
    for (const pat of str.split(',')) {
        const trimmed = pat.trim();
        if (!trimmed) continue;
        if (trimmed.endsWith('/')) { ignoreDirs.add(trimmed.slice(0, -1).toLowerCase()); continue; }

        const low = trimmed.toLowerCase();
        if (/^\*?\.[^.*/\\]+$/.test(low)) {          // "*.md" or ".md"
            ignoreExts.add(low.replace(/^\*/, ''));
        } else if (!low.includes('.') && !low.includes('*')) {  // bare "md" -> extension
            ignoreExts.add('.' + low);
        } else {                                      // "history.json", "temp*.log"
            ignoreNames.add(low);
        }
    }
}

const globToRe = g => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');

// __PACK_META__ is a reserved synthetic name that appendMeta() regenerates on every
// pack. Skipping it on collection keeps pack -> unpack -> pack idempotent: an
// unpacked folder carries one on disk, and without this the re-pack would hold two.
const META_NAME = '__PACK_META__';

// b64Exts whitelists binary extensions for base64 embedding (-b64); an
// explicit -ignore on the same extension still wins.
function filterFiles(files, ignoreExts, ignoreNames, b64Exts) {
    const nameRes = [...(ignoreNames || [])].map(globToRe);
    return files.filter(f => {
        const base = path.basename(f);
        if (base === META_NAME) return false;
        if (nameRes.some(re => re.test(base.toLowerCase()))) return false;
        const ext = path.extname(f).toLowerCase();
        if (ignoreExts.has(ext)) return false;
        if (b64Exts.has(ext)) return true;
        return !BINARY_EXTS.has(ext);
    });
}

// Cheap binary sniff, used by `-b64 all` for EVERY collected file (extension
// membership is deliberately ignored there): a NUL byte in the first 8 KB
// almost never occurs in text. Capped read, so a huge text log costs nothing;
// empty files read as text.
function looksBinary(filePath) {
    const fd = fs.openSync(filePath, 'r');
    try {
        const head = Buffer.alloc(Math.min(8192, fs.fstatSync(fd).size));
        fs.readSync(fd, head, 0, head.length, 0);
        return head.includes(0);
    } finally { fs.closeSync(fd); }
}

// One binary file -> one self-contained B64FILE section: base64 of the raw
// bytes as ONE line by default (wrap = 0), or wrapped at B64_WRAP cols when
// -wrap asked for it. Inverse is unpack.js unpackBinary(), which strips all
// whitespace before decoding either way.
function packBinaryFile(filePath, relativePath, wrap) {
    const b64 = fs.readFileSync(filePath).toString('base64');
    const body = wrap ? b64.replace(new RegExp(`(.{${wrap}})`, 'g'), '$1\n') : b64;
    return B64_PREFIX + relativePath + DELIMITER_SUFFIX + '\n' + body + '\n';
}

// Stored path = location relative to basePath (forward-slashed). unpack.js rebuilds it.
// Exactly ONE separator newline is appended after each file's content; unpack.js
// strips exactly one, so the round-trip is byte-faithful (no phantom trailing newlines).
// b64All (bare -b64 / -b64 "all") decides by CONTENT, never by extension: every
// file is sniffed via looksBinary(), so an unknown binary type (.dat, .psd, ...)
// embeds instead of corrupting, and Unity text assets parked in BINARY_EXTS
// (.meta, .asset, .prefab, ...) pack as readable YAML text instead of
// being force-base64'd. An explicit list (-b64 "png") force-embeds that type.
// Binaries at/over BINARY_MAX_BYTES are NOT packed; they land in `oversize` so the
// caller can list them and keep the __PACK_META__ file count honest.
function packFiles(files, basePath, opts) {
    const { b64Exts, b64All, wrap } = opts;
    let packed = '';
    let b64Count = 0;
    const bomFiles = [];
    const oversize = [];
    const sniffed = [];
    for (const filePath of files) {
        const relativePath = path.relative(basePath, filePath).replace(/\\/g, '/');
        const ext = path.extname(filePath).toLowerCase();
        if (b64All ? looksBinary(filePath) : b64Exts.has(ext)) {
            const size = fs.statSync(filePath).size;
            if (size >= BINARY_MAX_BYTES) { oversize.push({ path: relativePath, size }); continue; }
            packed += packBinaryFile(filePath, relativePath, wrap);
            b64Count++;
            continue;
        }
        // The extension filter called this TEXT, but a NUL-bearing file
        // corrupts the pack itself (a C0 control) and truncates any clipboard
        // copy at that byte (CF_UNICODETEXT is a NUL-terminated C string).
        // Under b64All the content sniff already ran above; otherwise run it
        // here so unknown binary types (.dat, NuGet .assets.cache, ...) are
        // skipped loudly instead of poisoning the output.
        if (!b64All && looksBinary(filePath)) {
            sniffed.push(relativePath);
            continue;
        }
        let content = fs.readFileSync(filePath, 'utf8');
        if (content.charCodeAt(0) === 0xFEFF) {
            if (ext === '.cs') bomFiles.push(relativePath);
            content = content.slice(1);
        }
        packed += DELIMITER_PREFIX + relativePath + DELIMITER_SUFFIX + '\n' + content + '\n';
    }
    if (bomFiles.length) {
        console.warn(`\n  WARNING: ${bomFiles.length} file(s) saved with UTF-8 BOM (should be UTF-8 without BOM):`);
        for (const f of bomFiles) console.warn(`    - ${f}`);
        console.warn('');
    }
    return { packed, b64Count, oversize, sniffed };
}

// Append a synthetic __PACK_META__ entry at the very bottom of the packed output.
function appendMeta(packed, fileCount, b64Count) {
    const now = new Date();
    const mon = now.toLocaleString('en', { month: 'short' }).toLowerCase();
    const stamp = `${now.getFullYear()}-${mon}-${String(now.getDate()).padStart(2,'0')} ${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}:${String(now.getSeconds()).padStart(2,'0')}`;
    const lines = [
        `files:      ${fileCount}`,
        `chars:      ${packed.length}`,
        `packed_at:  ${stamp}`,
    ];
    if (b64Count) lines.splice(1, 0, `b64_files:  ${b64Count}`);
    return packed + DELIMITER_PREFIX + META_NAME + DELIMITER_SUFFIX + '\n' + lines.join('\n') + '\n';
}

// Ensure parent directory exists for a given file path.
function ensureOutputDir(filePath) {
    const dir = path.dirname(path.resolve(filePath));
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

// PowerShell Set-Clipboard, NOT clip.exe: clip.exe silently truncates large
// piped input (clipboard-cli#9; clipboardy dropped clip.exe for this) and
// mangles non-ASCII as the OEM codepage. The pipe goes out UTF-8 and PS reads
// it back UTF-8, so the round-trip is exact. NUL chars must be stripped in
// Node first: clipboard text formats are NUL-terminated C strings, so a single
// NUL silently cuts the paste at that offset no matter which tool writes it
// -- packFiles sniffing should already exclude such files, this is the guard.
function copyToClipboard(filePath) {
    try {
        let content = fs.readFileSync(path.resolve(filePath), 'utf8');
        const nulCount = content.split('\0').length - 1;
        if (nulCount) {
            content = content.replace(/\0/g, '');
            console.warn(`  (!) Clipboard: stripped ${nulCount} NUL char(s) -- clipboard text is NUL-terminated and would otherwise truncate there`);
        }
        execSync('powershell -NoProfile -Command "[Console]::InputEncoding = [Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())"',
            { input: content, stdio: ['pipe', 'ignore', 'ignore'] });
        console.log('Copied to clipboard');
    } catch (e) {
        console.error(`Clipboard copy failed: ${e.message}`);
    }
}

// Walk up from this script until we hit a repo marker -- works from the root
// copy and from the .common/scripts/ copy alike.
function findWorkspaceRoot(startDir) {
    const markers = ['.git', 'WORKSPACE-REG.md', 'CLAUDE.md'];
    let dir = startDir;
    while (true) {
        if (markers.some(m => fs.existsSync(path.join(dir, m)))) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) return startDir; // hit fs root, fall back
        dir = parent;
    }
}

// ---------------------------------------------------------------------------
// Named-flag mode:
//   node pack.js -i ".common, .github" -o "out-packed/meta.txt" -ignore "*.md, temp/"
// ---------------------------------------------------------------------------
function parseFlags(args) {
    const flags = {};
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if (a === '-b64') {
            // The ext list is OPTIONAL: bare "-b64" means "all binaries under the
            // cap". Only consume the next arg when it is a value (extensions never
            // start with "-"), so "-b64 -copy" does not eat the -copy flag.
            flags[a] = (i + 1 < args.length && !args[i + 1].startsWith('-')) ? args[++i] : 'all';
            continue;
        }
        if ((a === '-i' || a === '-o' || a === '-ignore') && i + 1 < args.length) {
            flags[a] = args[++i];
        }
    }
    return flags;
}

async function runFlagged(flags, copyFlag, cleanFlag, wrapFlag) {
    const root = findWorkspaceRoot(__dirname);
    const inputs = flags['-i'].split(',').map(s => s.trim()).filter(Boolean);
    const outputFile = flags['-o'] || 'pack-output.txt';

    const ignoreExts = new Set();
    const ignoreDirs = new Set(DEFAULT_IGNORE_DIRS);
    const ignoreNames = new Set(DEFAULT_IGNORE_NAMES);
    if (flags['-ignore']) parsePatterns(flags['-ignore'], ignoreExts, ignoreDirs, ignoreNames);

    // -b64 | -b64 "png,jpg" -- binaries embedded as base64 (B64FILE entries)
    // instead of skipped. The value is OPTIONAL: bare "-b64" means "all".
    // Explicit forms mirror -ignore ("*.png", ".png", "png") and FORCE-EMBED
    // the named extension; "all" instead lets looksBinary() decide per file,
    // so Unity YAML assets (.meta, .prefab, ...) pack as text and only true
    // binaries embed. Every embedded binary obeys the BINARY_MAX_BYTES cap.
    const b64Exts = new Set();
    let b64All = false;
    if (flags['-b64']) {
        for (const pat of flags['-b64'].split(',')) {
            let e = pat.trim().toLowerCase();
            if (!e) continue;
            if (e === 'all') { b64All = true; for (const x of BINARY_EXTS) b64Exts.add(x); continue; }
            if (e.startsWith('*')) e = e.slice(1);
            if (!e.startsWith('.')) e = '.' + e;
            if (!/\.[^.*/\\\s]+$/.test(e)) { console.error(`Bad -b64 extension: "${pat.trim()}"`); process.exit(1); }
            b64Exts.add(e);
        }
        const clobbered = [...b64Exts].filter(e => ignoreExts.has(e));
        if (clobbered.length) console.warn(`  (!) -ignore overrides -b64 for: ${clobbered.join(', ')}`);
    }

    let collected = [];
    for (const inp of inputs) {
        const full = path.resolve(root, inp);
        if (!fs.existsSync(full)) { console.error(`Not found: ${inp}`); process.exit(1); }
        if (fs.statSync(full).isDirectory()) collected = collected.concat(getAllFiles(full, ignoreDirs));
        else collected.push(full);
    }
    // Binaries filtered out only because no -b64 whitelist covered them. Naming
    // the extensions and files matters most when the ENTIRE selection was binary
    // (a lone PNG) -- otherwise the "no packable files" abort below reads as a bug.
    const binarySkipped = collected.filter(f => {
        const ext = path.extname(f).toLowerCase();
        return BINARY_EXTS.has(ext) && !b64Exts.has(ext);
    });

    // One detailed report for both branches below:
    //   <preamble> -- .png x12, .dll x3 (<hint>):
    //     - relative/path/to/file.png   (capped at 20 names, then overflow line)
    const reportBinarySkipped = (preamble, hint) => {
        if (!binarySkipped.length) return;
        const byExt = new Map();
        for (const f of binarySkipped) {
            const ext = path.extname(f).toLowerCase() || '(no ext)';
            byExt.set(ext, (byExt.get(ext) || 0) + 1);
        }
        const extLine = [...byExt].sort((a, b) => b[1] - a[1]).map(([e, n]) => `${e} x${n}`).join(', ');
        console.log(`${preamble} -- ${extLine} (${hint}):`);
        const names = binarySkipped.map(f => path.relative(root, f).replace(/\\/g, '/')).sort();
        for (const n of names.slice(0, 20)) console.log(`    - ${n}`);
        if (names.length > 20) console.log(`    ... and ${names.length - 20} more`);
    };

    collected = filterFiles(collected, ignoreExts, ignoreNames, b64Exts).sort();
    if (!collected.length) {
        console.log('No packable (text) files in selection. Aborted.');
        reportBinarySkipped(`  (All ${binarySkipped.length} file(s) were binary-skipped`, 're-run with -b64 to embed them, or -b64 "png" for a subset; 1 MB per-file cap');
        process.exit(0);
    }
    reportBinarySkipped(`Skipped ${binarySkipped.length} binary file(s) by default`, 'embed with -b64 or -b64 "<exts>"; 1 MB cap');

    ensureOutputDir(outputFile);
    const result = packFiles(collected, root, { b64Exts, b64All, wrap: wrapFlag ? B64_WRAP : 0 });
    const b64Count = result.b64Count;
    // Over-limit binaries were skipped during packing, so every derived count
    // (summary line, __PACK_META__ files:) must exclude them.
    const packedCount = collected.length - result.oversize.length - result.sniffed.length;
    let packed = appendMeta(result.packed, packedCount, b64Count);

    let beforeCounts = new Map(), leftover = new Map(), ctrls = new Map();
    if (cleanFlag) {
        beforeCounts = countChars(packed);
        ctrls = countControls(packed);
        const folded = foldToAscii(packed);
        packed = folded.text;
        leftover = folded.leftover;
    }

    fs.writeFileSync(path.resolve(outputFile), packed, 'utf8');
    const sizeMB = Buffer.byteLength(packed, 'utf8') / 1024 / 1024;

    console.log(`Packed ${packedCount} files${b64Count ? ` (${b64Count} base64-embedded)` : ''} -> ${outputFile} (${sizeMB.toFixed(2)} MB)`);
    if (result.oversize.length) {
        console.warn(`  (!) Skipped ${result.oversize.length} binary file(s) at/over the ${BINARY_MAX_BYTES / 1024 / 1024} MB -b64 embed limit:`);
        for (const o of result.oversize) console.warn(`    - ${o.path} (${(o.size / 1024 / 1024).toFixed(2)} MB)`);
    }
    if (result.sniffed.length) {
        console.warn(`  (!) Skipped ${result.sniffed.length} file(s) that sniff BINARY (NUL byte) despite passing the extension filter:`);
        for (const s of result.sniffed.slice(0, 10)) console.warn(`    - ${s}`);
        if (result.sniffed.length > 10) console.warn(`    ... and ${result.sniffed.length - 10} more`);
    }
    if (ignoreExts.size) console.log(`Ignored extensions: ${[...ignoreExts].join(', ')}`);
    if (ignoreNames.size) console.log(`Ignored filenames: ${[...ignoreNames].join(', ')}`);
    console.log(`Ignored folders: ${[...ignoreDirs].join(', ')}`);

    if (cleanFlag) {
        const sum = m => [...m.values()].reduce((a, b) => a + b, 0);
        const before = sum(beforeCounts);
        const after = sum(leftover);
        const foldedMap = foldedBreakdown(beforeCounts, leftover);
        const { content, decor } = splitLeftover(leftover);

        console.log(`ASCII clean: folded ${before - after} of ${before} non-ASCII char(s) in ${foldedMap.size} distinct glyph(s) (round-trip is no longer byte-faithful)`);

        // Pad by code POINTS - padEnd counts UTF-16 units, so emoji over-count by one.
        const col = (ch, arrow) => {
            const s = cpOf(ch) + " '" + ch + "'" + (arrow === undefined ? '' : ' -> ' + arrow);
            return s + ' '.repeat(Math.max(1, 30 - [...s].length));
        };
        const dump = (list, tag, note) => {
            for (const e of list.slice(0, 20)) console.log(`    ${tag}  ${col(e.ch)}x${e.n}${note ? '   ' + (e.label || note) : ''}`);
            if (list.length > 20) console.log(`    ... and ${list.length - 20} more`);
        };

        if (foldedMap.size) {
            console.log(`  FOLDED:`);
            for (const [ch, n] of [...foldedMap].sort((a, b) => b[1] - a[1]).slice(0, 25)) {
                const rep = replacementFor(ch);
                console.log(`    FOLD  ${col(ch, rep === '' ? '(deleted)' : "'" + rep + "'")}x${n}`);
            }
            if (foldedMap.size > 25) console.log(`    ... and ${foldedMap.size - 25} more`);
        }
        if (content.length) {
            console.log(`  PRESERVED as content: ${sum(new Map(content.map(e => [e.ch, e.n])))} char(s), ${content.length} glyph(s) -- natural language / functional, do NOT fold:`);
            dump(content, 'KEEP', 'content');
        }
        if (decor.length) {
            console.log(`  UNMAPPED decoration: ${sum(new Map(decor.map(e => [e.ch, e.n])))} char(s), ${decor.length} glyph(s) -- consider extending ASCII_FOLD:`);
            dump(decor, 'NONE', 'no keyboard equivalent');
        }
        if (ctrls.size) {
            console.warn(`  (!) CONTROL CHARACTERS: ${sum(ctrls)} char(s), ${ctrls.size} glyph(s) -- not typeable and NOT auto-folded, fix at the source:`);
            for (const [ch, n] of [...ctrls].sort((a, b) => b[1] - a[1])) {
                const s = cpOf(ch) + ' <' + ctrlName(ch.codePointAt(0)) + '>';
                console.warn(`    CTRL  ${s + ' '.repeat(Math.max(1, 30 - s.length))}x${n}`);
            }
        }
    }
    if (copyFlag) copyToClipboard(outputFile);
}

async function main() {
    const args = process.argv.slice(2);
    const copyFlag = args.includes('-copy');
    const cleanFlag = args.includes('-clean');
    const wrapFlag = args.includes('-wrap');

    const flags = parseFlags(args);
    if (!flags['-i']) {
        console.error('Usage: node pack.js -i "<paths>" [-o "<output>"] [-ignore "<patterns>"] [-b64 ["<exts>"]] [-wrap] [-clean] [-copy]');
        process.exit(1);
    }
    await runFlagged(flags, copyFlag, cleanFlag, wrapFlag);
}

main();

// Run in terminal (PowerShell) from the dir containing pack.js:
//   node pack.js -i ".common, .github" -o "out-packed/meta.txt"
//   node pack.js -i ".common, .github, WORKSPACE-REG.md" -o "out.txt" -ignore "*.md"
//   node pack.js -i ".common, .github, WORKSPACE-REG.md" -o "out.txt" -ignore "*.md" -copy
//   node pack.js -i ".common" -o "out.txt" -clean          # fold smart punctuation to plain ASCII
//   node pack.js -i "Assets/ui" -o "ui.txt" -b64           # ALL binaries under 1 MB (bare -b64 = "all";
//                                                          #  content-sniffed: .meta/.prefab YAML stay TEXT)
//   node pack.js -i "Assets/ui" -o "ui.txt" -b64 "png"     # only PNGs
//   node pack.js -i "Assets/ui" -o "ui.txt" -b64 "png,jpg" # or a specific subset
//   (add -wrap                             # 76-col wrapped base64; default is ONE line per file)
// Embedded binaries are capped at 1 MB each (BINARY_MAX_BYTES); bigger ones are
// skipped and listed. Reverse with:
//   node .common/scripts/unpack.js -i <packed.txt> [-o output-dir]
// (unpack.js restores B64FILE entries to their original binary bytes.)