const fs = require('fs');
const path = require('path');

// Matches the delimiter line written by pack.js, tolerating CRLF.
const DELIM_RE = /<!-- ==== FILE: (.*?) ==== -->\r?\n/g;

// ANSI helpers (graceful no-color fallback for non-TTY / NO_COLOR)
const NO_COLOR = !process.stdout.isTTY || process.env.NO_COLOR != null;
const C = NO_COLOR
    ? Object.fromEntries(['reset','bold','dim','green','cyan','yellow','white','inverse'].map(k => [k, '']))
    : { reset:'\x1b[0m', bold:'\x1b[1m', dim:'\x1b[2m', green:'\x1b[32m', cyan:'\x1b[36m', yellow:'\x1b[33m', white:'\x1b[37m', inverse:'\x1b[7m' };

// Walk up from this script until we hit a repo marker.
function findWorkspaceRoot(startDir) {
    const markers = ['.git', 'WORKSPACE-REG.md', 'CLAUDE.md'];
    let dir = startDir;
    while (true) {
        if (markers.some(m => fs.existsSync(path.join(dir, m)))) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) return startDir;
        dir = parent;
    }
}

// True only if `target` resolves to something strictly inside `base` (blocks ../ escapes).
function isInside(base, target) {
    const rel = path.relative(base, target);
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function parsePacked(text) {
    const matches = [];
    let m;
    while ((m = DELIM_RE.exec(text)) !== null) {
        matches.push({ path: m[1], delimStart: m.index, contentStart: m.index + m[0].length });
    }
    const sections = [];
    for (let i = 0; i < matches.length; i++) {
        const start = matches[i].contentStart;
        const end = (i + 1 < matches.length) ? matches[i + 1].delimStart : text.length;
        // pack.js appends exactly one separator newline after each file -- drop exactly one
        // to recover the original bytes faithfully.
        const content = text.slice(start, end).replace(/\r?\n$/, '');
        sections.push({ path: matches[i].path, content });
    }
    return sections;
}

function parseFlags(args) {
    const flags = {};
    for (let i = 0; i < args.length; i++) {
        const a = args[i];
        if ((a === '-i' || a === '-o') && i + 1 < args.length) {
            flags[a] = args[++i];
        }
    }
    return flags;
}

// Condense the synthetic __PACK_META__ body into one line for display.
function formatMeta(body) {
    const get = key => {
        const m = body.match(new RegExp('^' + key + ':\\s*(.+)$', 'm'));
        return m ? m[1].trim() : null;
    };
    const files = get('files'), chars = get('chars'), at = get('packed_at');
    const parts = [];
    if (files) parts.push(files + ' file(s)');
    if (chars) parts.push(Number(chars).toLocaleString('en-US') + ' chars');
    if (at) parts.push('packed ' + at);
    return parts.length ? parts.join(', ') : null;
}

// Core unpack: parse packed file, write each entry into outDir.
// Existing files are overwritten. Files NOT in the bundle are left untouched.
// The output directory (and subdirs) are created as needed, never deleted.
function unpackTo(packedFile, outDir) {
    const text = fs.readFileSync(packedFile, 'utf8');
    const sections = parsePacked(text);

    // __PACK_META__ is written like any other entry. pack.js skips it when
    // collecting, so re-packing an unpacked folder still yields exactly one.
    const meta = sections.find(s => s.path === '__PACK_META__');
    if (meta) {
        const line = formatMeta(meta.content);
        if (line) console.log(`  ${C.cyan}i${C.reset} Source pack: ${line}`);
    }

    if (!sections.length) {
        console.error('No "<!-- ==== FILE: ... ==== -->" delimiters found -- is this a pack.js output?');
        process.exit(1);
    }

    fs.mkdirSync(outDir, { recursive: true });

    let written = 0, replaced = 0, skipped = 0;
    for (const s of sections) {
        const dest = path.resolve(outDir, s.path);
        if (!isInside(outDir, dest)) {
            console.warn(`  ${C.yellow}!${C.reset} Skipping unsafe path: ${s.path}`);
            skipped++;
            continue;
        }
        if (fs.existsSync(dest)) replaced++;
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, s.content, 'utf8');
        written++;
    }

    console.log(`\n  ${C.green}+${C.reset} Unpacked ${C.bold}${written}${C.reset} file(s) -> ${C.bold}${outDir}${C.reset}`);
    if (replaced) console.log(`  ${C.yellow}~${C.reset} ${replaced} existing file(s) replaced.`);
    if (skipped) console.log(`  ${C.yellow}!${C.reset} Skipped ${skipped} unsafe path(s).`);
}

function main() {
    const args = process.argv.slice(2);
    const flags = parseFlags(args);

    if (!flags['-i']) {
        console.error('Usage: node unpack.js -i <packed-file> [-o <output-dir>]');
        console.error('');
        console.error('  -i      Packed .txt file (required)');
        console.error('  -o      Output directory (default: out-unpacked/<basename>/)');
        console.error('');
        console.error('Files in the bundle are written (or overwritten) into -o, including the');
        console.error('__PACK_META__ record (file count, char count, packed_at timestamp).');
        console.error('Existing files NOT in the bundle are left untouched.');
        process.exit(1);
    }

    const root = findWorkspaceRoot(__dirname);
    const packedFile = path.resolve(root, flags['-i']);
    if (!fs.existsSync(packedFile)) { console.error(`File not found: ${flags['-i']}`); process.exit(1); }

    const outDir = path.resolve(root, flags['-o'] || 'out-unpacked/' + path.basename(packedFile, '.txt'));

    unpackTo(packedFile, outDir);
}

main();

// Usage:
//   node unpack.js -i "LEARN/logic-FWR.txt" -o "LEARN-Unpacked/logic-FWR/"
// Note: round-trip is byte-faithful for normal text. Caveat: a literal delimiter line
// ("<!-- ==== FILE: ... ==== -->") inside packed content is not escaped (low risk for text/docs).


