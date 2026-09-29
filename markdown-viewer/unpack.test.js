'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { extractBundleToDirectory, indexPacked, isSafeRelativePath, readEntry } = require('./unpack.js');

function makeBundle(entries, eol = '\n') {
    return entries.map(entry => '<!-- ==== FILE: ' + entry.path + ' ==== -->' + eol + entry.content + eol).join('');
}

test('indexes LF and CRLF bundles lazily', () => {
    for (const eol of ['\n', '\r\n']) {
        const bundle = indexPacked(makeBundle([{ path: 'docs/readme.md', content: '# Readme' }], eol));
        assert.equal(bundle.entries[0].lineEnding, eol === '\n' ? 'LF' : 'CRLF');
        assert.equal(Object.hasOwn(bundle.entries[0], 'content'), false);
        assert.equal(readEntry(bundle, bundle.entries[0].id), '# Readme');
    }
});

test('preserves empty files and exact trailing newlines', () => {
    const bundle = indexPacked(makeBundle([
        { path: 'empty.txt', content: '' },
        { path: 'none.txt', content: 'none' },
        { path: 'one.txt', content: 'one\n' },
    ]));
    assert.deepEqual(bundle.entries.map(entry => readEntry(bundle, entry.id)), ['', 'none', 'one\n']);
});

test('tolerates a missing trailing newline on the final entry only', () => {
    // Pasting, copying, or hand-editing packed text commonly drops the very last
    // newline (browsers/clipboards/editors routinely trim trailing EOF newlines).
    // That must not be mistaken for a delimiter collision.
    const withoutFinalNewline = makeBundle([
        { path: 'a.md', content: '# A' },
        { path: '__PACK_META__', content: 'files: 1' },
    ]).replace(/\n$/, '');
    const bundle = indexPacked(withoutFinalNewline);
    assert.deepEqual(bundle.entries.map(entry => readEntry(bundle, entry.id)), ['# A', 'files: 1']);
});

test('parses a unique final metadata entry', () => {
    const bundle = indexPacked(makeBundle([
        { path: 'a.md', content: '# A' },
        { path: '__PACK_META__', content: 'files: 1\nchars: 3\npacked_at: 2026-aug-21 12:00:00' },
    ]));
    assert.deepEqual(bundle.metadata, { files: 1, chars: 3, packedAt: '2026-aug-21 12:00:00' });
    assert.equal(bundle.entries.at(-1).isMeta, true);
});

test('rejects misplaced or duplicate metadata entries', () => {
    assert.throws(() => indexPacked(makeBundle([
        { path: '__PACK_META__', content: 'files: 1' },
        { path: 'a.txt', content: 'a' },
    ])), /must be the final entry/);
    assert.throws(() => indexPacked(makeBundle([
        { path: '__PACK_META__', content: 'files: 0' },
        { path: '__PACK_META__', content: 'files: 0' },
    ])), /multiple __PACK_META__/);
});

test('indexes duplicate paths deterministically', () => {
    const bundle = indexPacked(makeBundle([
        { path: 'same.txt', content: 'first' },
        { path: 'same.txt', content: 'second' },
    ]));
    assert.equal(bundle.byPath.get('same.txt'), 'entry:1');
    assert.match(bundle.warnings[0], /last entry wins/);
    assert.equal(readEntry(bundle, bundle.byPath.get('same.txt')), 'second');
});

test('rejects invalid input and configured limits', () => {
    assert.throws(() => indexPacked('ordinary text'), /Invalid packed bundle/);
    const bundle = makeBundle([
        { path: 'one.txt', content: '1' },
        { path: 'two.txt', content: '2' },
    ]);
    assert.throws(() => indexPacked(bundle, { maxEntries: 1 }), /too many entries/);
    assert.throws(() => indexPacked(bundle, { maxPathLength: 3 }), /path is too long/);
});

test('extracts locally with ignore patterns and metadata', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'markdown-viewer-unpack-'));
    const output = path.join(temp, 'output');
    try {
        const bundle = indexPacked(makeBundle([
            { path: 'docs/a.md', content: '# A' },
            { path: 'skip.bak', content: 'skip' },
            { path: '__PACK_META__', content: 'files: 2\nchars: 4' },
        ]));
        const result = extractBundleToDirectory(bundle, output, '*.bak');
        assert.equal(result.written, 2);
        assert.equal(result.skipped, 1);
        assert.equal(fs.readFileSync(path.join(output, 'docs', 'a.md'), 'utf8'), '# A');
        assert.match(fs.readFileSync(path.join(output, '__PACK_META__'), 'utf8'), /files: 2/);
        assert.equal(fs.existsSync(path.join(output, 'skip.bak')), false);
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
});

test('supports the standalone pack CLI command', () => {
    const temp = fs.mkdtempSync(path.join(__dirname, '.pack-cli-'));
    const source = path.join(temp, 'source');
    const output = path.join(temp, 'bundle.txt');
    try {
        fs.mkdirSync(source);
        fs.writeFileSync(path.join(source, 'a.txt'), 'A', 'utf8');
        fs.writeFileSync(path.join(source, 'skip.bak'), 'skip', 'utf8');
        const result = spawnSync(process.execPath, [path.join(__dirname, 'pack.js'), '-i', source, '-o', output, '-ignore', '*.bak', '-clean'], { encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        const bundle = indexPacked(fs.readFileSync(output, 'utf8'));
        assert.equal(bundle.metadata.files, 1);
        assert.equal(bundle.entries.filter(entry => !entry.isMeta).length, 1);
        assert.match(readEntry(bundle, 0), /A/);
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
});

test('supports the standalone unpack CLI command', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'markdown-viewer-cli-'));
    const packedFile = path.join(temp, 'bundle.txt');
    const output = path.join(temp, 'output');
    try {
        fs.writeFileSync(packedFile, makeBundle([
            { path: 'keep.txt', content: 'keep' },
            { path: 'skip.bak', content: 'skip' },
        ]), 'utf8');
        const result = spawnSync(process.execPath, [path.join(__dirname, 'unpack.js'), '-i', packedFile, '-o', output, '-ignore', '*.bak'], { encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /Unpacked 1 file/);
        assert.equal(fs.readFileSync(path.join(output, 'keep.txt'), 'utf8'), 'keep');
        assert.equal(fs.existsSync(path.join(output, 'skip.bak')), false);
    } finally {
        fs.rmSync(temp, { recursive: true, force: true });
    }
});

test('classifies portable safe and unsafe paths', () => {
    assert.equal(isSafeRelativePath('safe/nested.txt'), true);
    for (const unsafe of ['../escape.txt', '/absolute.txt', 'C:/drive.txt', 'a\\..\\escape.txt', 'a//b.txt', 'bad\x1bname.txt']) {
        assert.equal(isSafeRelativePath(unsafe), false, JSON.stringify(unsafe));
    }
});
