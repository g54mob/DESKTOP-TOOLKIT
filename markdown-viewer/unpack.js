'use strict';

const fs = require('fs');
const path = require('path');

const DELIMITER_PREFIX = '<!-- ==== FILE: ';
const DELIMITER_SUFFIX = ' ==== -->';
const META_NAME = '__PACK_META__';
const DELIMITER_RE = /^<!-- ==== FILE: ([^\r\n]*?) ==== -->(\r?\n)/gm;
const COLLISION_HELP = 'The packed format cannot escape a literal delimiter line inside file content. A line shaped like "<!-- ==== FILE: name ==== -->" is interpreted as a new entry.';

function parseMeta(content) {
    const meta = {};
    for (const line of content.split(/\r?\n/)) {
        const match = line.match(/^([a-z_]+):\s*(.*)$/i);
        if (match) meta[match[1].toLowerCase()] = match[2].trim();
    }
    const safeCount = value => {
        if (!/^\d+$/.test(value || '')) return null;
        const number = Number(value);
        return Number.isSafeInteger(number) ? number : null;
    };
    return {
        files: safeCount(meta.files),
        chars: safeCount(meta.chars),
        packedAt: meta.packed_at || null,
    };
}

function isSafeRelativePath(entryPath) {
    if (typeof entryPath !== 'string' || !entryPath || /[\x00-\x1f\x7f]/.test(entryPath)) return false;
    const normalized = entryPath.replace(/\\/g, '/');
    if (normalized.startsWith('/') || normalized.startsWith('//') || /^[a-z]:/i.test(normalized)) return false;
    const parts = normalized.split('/');
    return parts.every(part => part && part !== '.' && part !== '..');
}

function readEntry(bundle, idOrIndex) {
    if (!bundle || typeof bundle.text !== 'string' || !Array.isArray(bundle.entries)) {
        throw new TypeError('A packed bundle index is required.');
    }
    const entry = typeof idOrIndex === 'number'
        ? bundle.entries[idOrIndex]
        : bundle.entries.find(item => item.id === idOrIndex);
    if (!entry) throw new RangeError('Packed entry not found.');
    return bundle.text.slice(entry.contentStart, entry.contentEnd);
}

function indexPacked(text, options = {}) {
    if (typeof text !== 'string') throw new TypeError('Packed bundle content must be a string.');
    const maxEntries = Number.isSafeInteger(options.maxEntries) && options.maxEntries > 0 ? options.maxEntries : Infinity;
    const maxPathLength = Number.isSafeInteger(options.maxPathLength) && options.maxPathLength > 0 ? options.maxPathLength : Infinity;
    const matches = [];
    const re = new RegExp(DELIMITER_RE.source, DELIMITER_RE.flags);
    let match;
    while ((match = re.exec(text)) !== null) {
        if (!match[1]) throw new Error('Invalid packed bundle: an entry has an empty path. ' + COLLISION_HELP);
        if (match[1].length > maxPathLength) throw new Error('Invalid packed bundle: an entry path is too long.');
        if (matches.length >= maxEntries) throw new Error('Invalid packed bundle: too many entries.');
        matches.push({ path: match[1], delimStart: match.index, contentStart: re.lastIndex, lineEnding: match[2] });
    }
    if (!matches.length) {
        throw new Error('Invalid packed bundle: no pack.js delimiter sections were found. ' + COLLISION_HELP);
    }
    const preamble = text.slice(0, matches[0].delimStart);
    if (preamble !== '' && preamble !== '\uFEFF') {
        throw new Error('Invalid packed bundle: unexpected content appears before the first delimiter. ' + COLLISION_HELP);
    }

    const entries = [];
    const counts = new Map();
    for (let index = 0; index < matches.length; index++) {
        const current = matches[index];
        const isLastEntry = index + 1 >= matches.length;
        const rawEnd = isLastEntry ? text.length : matches[index + 1].delimStart;
        let contentEnd = rawEnd;
        if (text.slice(rawEnd - 2, rawEnd) === '\r\n') contentEnd -= 2;
        else if (text.slice(rawEnd - 1, rawEnd) === '\n') contentEnd -= 1;
        // The very last entry is allowed to be missing its trailing separator newline:
        // pasting/copying/editing packed text commonly drops a final trailing newline,
        // and that is not a delimiter collision (every non-final entry's next delimiter
        // is matched with the multiline "^" anchor, so it is always preceded by a real
        // newline -- only the final entry can legitimately be unterminated).
        else if (!isLastEntry) throw new Error('Invalid packed bundle: entry "' + current.path + '" has no separator newline. ' + COLLISION_HELP);
        const occurrence = (counts.get(current.path) || 0) + 1;
        counts.set(current.path, occurrence);
        entries.push({
            id: 'entry:' + index,
            index,
            path: current.path,
            relPath: current.path,
            contentStart: current.contentStart,
            contentEnd,
            contentLength: contentEnd - current.contentStart,
            lineEnding: current.lineEnding === '\r\n' ? 'CRLF' : 'LF',
            occurrence,
            safeToUnpack: isSafeRelativePath(current.path),
            isMeta: current.path === META_NAME,
        });
    }

    const metaEntries = entries.filter(entry => entry.isMeta);
    if (metaEntries.length > 1) throw new Error('Invalid packed bundle: multiple __PACK_META__ entries were found.');
    if (metaEntries.length === 1 && metaEntries[0] !== entries[entries.length - 1]) throw new Error('Invalid packed bundle: __PACK_META__ must be the final entry.');

    const duplicatePaths = [...counts.entries()]
        .filter(([, count]) => count > 1)
        .map(([entryPath, count]) => ({ path: entryPath, count }));
    const warnings = duplicatePaths.map(item => 'Duplicate path "' + item.path + '" appears ' + item.count + ' times; unpacking is deterministic and the last entry wins.');
    const metaEntry = metaEntries[0] || null;
    const metadata = metaEntry ? parseMeta(readEntry({ text, entries }, metaEntry.id)) : { files: null, chars: null, packedAt: null };
    const byPath = new Map();
    for (const entry of entries) byPath.set(entry.path, entry.id);

    return {
        text,
        entries,
        byPath,
        metadata,
        duplicatePaths,
        warnings,
        collisionHelp: COLLISION_HELP,
        lineEndings: [...new Set(entries.map(entry => entry.lineEnding))],
    };
}

function parseIgnorePatterns(value) {
    return String(value || '').split(',').map(pattern => pattern.trim().replace(/\\/g, '/')).filter(Boolean).slice(0, 100);
}

function globToRegex(pattern) {
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp('^' + escaped + '$', 'i');
}

function isIgnored(relPath, patterns) {
    const normalized = relPath.replace(/\\/g, '/');
    const basename = path.posix.basename(normalized);
    return patterns.some(pattern => {
        if (pattern.endsWith('/')) {
            const directory = pattern.slice(0, -1).replace(/^\.\//, '');
            return normalized === directory || normalized.startsWith(directory + '/') || normalized.split('/').includes(directory);
        }
        const regex = globToRegex(pattern.replace(/^\.\//, ''));
        return regex.test(normalized) || regex.test(basename);
    });
}

function isInside(root, target, allowRoot = false) {
    const relative = path.relative(root, target);
    return (allowRoot && relative === '') || (relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

function ensureDestination(root, destination) {
    if (!isInside(root, destination)) return false;
    const parentRel = path.relative(root, path.dirname(destination));
    let current = root;
    for (const segment of parentRel.split(path.sep).filter(Boolean)) {
        current = path.join(current, segment);
        if (!fs.existsSync(current)) {
            fs.mkdirSync(current);
            continue;
        }
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink() || !stat.isDirectory() || !isInside(root, fs.realpathSync(current), true)) return false;
    }
    if (!fs.existsSync(destination)) return true;
    const stat = fs.lstatSync(destination);
    return !stat.isSymbolicLink() && stat.isFile() && stat.nlink === 1 && isInside(root, fs.realpathSync(destination));
}

function writeEntry(root, destination, content) {
    if (!ensureDestination(root, destination)) return false;
    let descriptor;
    try {
        descriptor = fs.openSync(destination, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o666);
        const opened = fs.fstatSync(descriptor);
        const currentPath = fs.realpathSync(destination);
        const current = fs.statSync(destination);
        if (opened.nlink !== 1 || opened.dev !== current.dev || opened.ino !== current.ino || !isInside(root, currentPath)) return false;
        fs.ftruncateSync(descriptor, 0);
        fs.writeFileSync(descriptor, content, 'utf8');
        return true;
    } finally {
        if (descriptor !== undefined) fs.closeSync(descriptor);
    }
}

function extractBundleToDirectory(bundle, outputDirectory, ignoreValue = '') {
    fs.mkdirSync(outputDirectory, { recursive: true });
    const root = fs.realpathSync(outputDirectory);
    const patterns = parseIgnorePatterns(ignoreValue);
    const selected = new Map();
    let skipped = 0;
    for (const entry of bundle.entries) {
        if (!entry.safeToUnpack || isIgnored(entry.relPath, patterns)) { skipped++; continue; }
        selected.set(entry.relPath.replace(/\\/g, '/').toLowerCase(), entry);
    }
    let written = 0;
    let overwritten = 0;
    for (const entry of selected.values()) {
        const destination = path.resolve(root, entry.relPath);
        const replacing = fs.existsSync(destination);
        try {
            if (!writeEntry(root, destination, readEntry(bundle, entry.id))) { skipped++; continue; }
            written++;
            if (replacing) overwritten++;
        } catch {
            skipped++;
        }
    }
    return { outputDir: root, written, overwritten, skipped };
}

function parseFlags(args) {
    const flags = {};
    for (let index = 0; index < args.length; index++) {
        if (['-i', '-o', '-ignore'].includes(args[index]) && index + 1 < args.length) flags[args[index]] = args[++index];
    }
    return flags;
}

function runCli() {
    const flags = parseFlags(process.argv.slice(2));
    if (!flags['-i']) {
        console.error('Usage: node unpack.js -i <packed-file> [-o <output-dir>] [-ignore <patterns>]');
        process.exitCode = 1;
        return;
    }
    try {
        const packedFile = path.resolve(flags['-i']);
        const outputDirectory = path.resolve(flags['-o'] || 'out-unpacked/' + path.basename(packedFile, '.txt'));
        const bundle = indexPacked(fs.readFileSync(packedFile, 'utf8'), { maxEntries: 100000, maxPathLength: 4096 });
        const result = extractBundleToDirectory(bundle, outputDirectory, flags['-ignore'] || '');
        console.log('Unpacked ' + result.written + ' file(s) -> ' + result.outputDir);
        if (result.overwritten) console.log('Overwritten: ' + result.overwritten);
        if (result.skipped) console.log('Skipped: ' + result.skipped);
    } catch (err) {
        console.error('Unpack failed: ' + err.message);
        process.exitCode = 1;
    }
}

if (require.main === module) runCli();

module.exports = {
    COLLISION_HELP,
    DELIMITER_PREFIX,
    DELIMITER_SUFFIX,
    META_NAME,
    extractBundleToDirectory,
    indexPacked,
    isIgnored,
    isSafeRelativePath,
    parseIgnorePatterns,
    parseMeta,
    readEntry,
};
