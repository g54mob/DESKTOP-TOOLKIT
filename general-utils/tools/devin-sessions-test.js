/* --------------------------------------------------------------
   tools/devin-sessions-test.js -- headless check of lib/devin-sessions.js
   and lib/zip-writer.js. NOT shipped (build.files lists lib/** and
   assets/** only). Run it with Electron's Node so node:sqlite matches
   the app exactly:

     ELECTRON_RUN_AS_NODE=1 node_modules/electron/dist/electron.exe \
       tools/devin-sessions-test.js [sessions.db or folder] [--keep]

   Part 1 builds a small synthetic database (edge cases: backtick runs,
   hostile titles, hidden rows, side branches, WAL-mode file without a
   -wal) and needs nothing from the user.
   Part 2 runs only when a real sessions.db is given (or found at the
   default WSL path): it opens a COPY (the original is never opened),
   lists sessions, loads zircon-fennel, finds it by request_id, exports
   ALL sessions to a ZIP and re-reads that ZIP entry by entry.
   -------------------------------------------------------------- */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const lib = require('../lib/devin-sessions');

const DEFAULT_DB = '\\\\wsl$\\Ubuntu-26\\home\\dev\\.local\\share\\devin\\cli\\sessions.db';
const EXPECT_SESSION = 'zircon-fennel';
const EXPECT_REQUEST = '5e73e1f0-87f7-4e7a-aa3f-e94f596f40a2';
const EXPECT_ACU = '18.199';

const args = process.argv.slice(2);
const keep = args.includes('--keep');
const dbArg = args.find((a) => !a.startsWith('--'));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'devin-sessions-test-'));
// The real database is cached in a PERSISTENT folder, so re-running the test
// writes only the -wal and changed chunks, not a fresh multi-GB copy each time.
const REAL_CACHE_ROOT = path.join(__dirname, '..', 'cache', 'devin-sessions'); // shared with the app: one copy on disk

let failures = 0;
function check(label, ok, detail) {
  console.log((ok ? 'PASS ' : 'FAIL ') + label + (detail !== undefined ? '  -- ' + detail : ''));
  if (!ok) failures += 1;
}

// Independent ZIP reader: EOCD -> central directory -> local headers ->
// inflate -> CRC. Shares no code with zip-writer.js.
function readZip(file) {
  const buf = fs.readFileSync(file);
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('no end-of-central-directory record');
  const total = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  let p = buf.readUInt32LE(eocd + 16);
  if (p + cdSize !== eocd) throw new Error('central directory size/offset mismatch');
  const entries = [];
  for (let i = 0; i < total; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central header at ' + p);
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    p += 46 + nlen + xlen + clen;
    if (buf.readUInt32LE(off) !== 0x04034b50) throw new Error('bad local header for ' + name);
    const lnlen = buf.readUInt16LE(off + 26);
    const lxlen = buf.readUInt16LE(off + 28);
    const start = off + 30 + lnlen + lxlen;
    const data = method === 8 ? zlib.inflateRawSync(buf.subarray(start, start + csize)) : buf.subarray(start, start + csize);
    if (data.length !== usize) throw new Error('size mismatch for ' + name);
    if ((zlib.crc32(data) >>> 0) !== crc) throw new Error('CRC mismatch for ' + name);
    entries.push({ name, flags, method, size: usize, text: () => data.toString('utf8') });
  }
  return entries;
}

// Every fence that opens must close with a fence at least as long.
function fencesBalanced(md) {
  let open = null;
  for (const line of md.split('\n')) {
    const m = /^(`{3,})(.*)$/.exec(line);
    if (!m) continue;
    if (!open) open = m[1].length;
    else if (m[1].length >= open && m[2].trim() === '') open = null;
  }
  return open === null;
}

function buildSyntheticDb(file) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT NOT NULL, backend_type TEXT NOT NULL,
    model TEXT NOT NULL, agent_mode TEXT NOT NULL, created_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL,
    title TEXT, main_chain_id INTEGER, hidden INTEGER NOT NULL DEFAULT 0, metadata TEXT)`);
  db.exec(`CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
    node_id INTEGER NOT NULL, parent_node_id INTEGER, chat_message TEXT NOT NULL, created_at INTEGER NOT NULL,
    metadata TEXT, UNIQUE(session_id, node_id))`);
  db.exec('CREATE TABLE prompt_history (id INTEGER PRIMARY KEY, content TEXT NOT NULL, timestamp INTEGER NOT NULL, session_id TEXT NOT NULL, is_shell INTEGER NOT NULL DEFAULT 0)');
  const ins = db.prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?)');
  ins.run('alpha-one', '/work/a', 'windsurf', 'model-x', 'normal', 1790000000, 1790000500,
    'Caf\u00e9 <bad>:"title"/\\|?* with a very long tail that must be cut at sixty characters...', 6, 0,
    '{"total_credit_cost":0,"total_acu_cost":1.23456}');
  ins.run('beta-two', '/work/b', 'windsurf', 'model-y', '', 1790001000, 1790002000, '\u6f22\u5b57 only', 1, 0, '{"total_acu_cost":0.5}');
  ins.run('gamma-hidden', '/work/c', 'windsurf', 'model-x', 'normal', 1790003000, 1790003001, 'secret', null, 1, null);
  const msg = db.prepare('INSERT INTO message_nodes (session_id,node_id,parent_node_id,chat_message,created_at) VALUES (?,?,?,?,?)');
  const m = (o) => JSON.stringify(o);
  const meta = (extra) => ({ created_at: '2026-09-21T10:00:00.123456789Z', ...extra });
  msg.run('alpha-one', 1, null, m({ message_id: 's1', role: 'system', content: 'sys prompt', metadata: meta() }), 1790000000);
  msg.run('alpha-one', 2, 1, m({ message_id: 'u1', role: 'user', content: 'Hello \ud83d\ude00 with ```` four ticks', metadata: meta() }), 1790000001);
  msg.run('alpha-one', 3, 2, m({ message_id: 'a1', role: 'assistant', content: 'Running it.',
    thinking: { thinking: 'let me think', signature: 'x' },
    tool_calls: [{ id: 'call_1', name: 'exec', arguments: { command: 'echo ```` && ls\nsecond line', timeout: 5 }, index: 0, kind: 'function' }],
    metadata: meta({ request_id: 'aaaaaaaa-1111-2222-3333-444444444444', committed_acu_cost: 0.5,
      metrics: { input_tokens: 10, output_tokens: 20, cache_read_tokens: 30, cache_creation_tokens: 40 } }) }), 1790000002);
  msg.run('alpha-one', 4, 2, m({ message_id: 'a1', role: 'assistant', content: 'Running it.', metadata: meta() }), 1790000002); // fork copy
  msg.run('alpha-one', 5, 3, m({ message_id: 't1', role: 'tool', tool_call_id: 'call_1', content: 'x'.repeat(5000) + '```',
    metadata: meta({ extensions: { 'chisel/tool_result_meta': { success: true }, 'chisel/tool_call_timing': { duration_ms: 85 } } }) }), 1790000003);
  msg.run('alpha-one', 6, 5, m({ message_id: 'a2', role: 'assistant', content: 'Done.', images: [{ width: 7, height: 9, base64_data: 'AAAA' }],
    metadata: meta({ request_id: 'bbbbbbbb-1111-2222-3333-444444444444', committed_acu_cost: 0.25,
      metrics: { input_tokens: 1, output_tokens: 2, cache_read_tokens: 3, cache_creation_tokens: 4 } }) }), 1790000004);
  msg.run('alpha-one', 7, 2, m({ message_id: 'u-side', role: 'user', content: 'a genuinely different side branch', metadata: meta() }), 1790000005);
  msg.run('beta-two', 1, null, m({ message_id: 'b1', role: 'user', content: 'just a user line, quoting "request_id":"aaaaaaaa-1111" in text', metadata: meta() }), 1790001000);
  msg.run('gamma-hidden', 1, null, m({ message_id: 'g1', role: 'user', content: 'hidden', metadata: meta() }), 1790003000);
  db.prepare('INSERT INTO prompt_history (content, timestamp, session_id) VALUES (?,?,?)').run('find me by prompt', 1790000001, 'alpha-one');
  db.close(); // last connection closed -> WAL checkpointed and -wal removed
}

async function partSynthetic() {
  console.log('\n== Part 1: synthetic database ==');
  const dir = path.join(work, 'synthetic');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'sessions.db');
  buildSyntheticDb(file);
  const src = await lib.inspectSource(dir);
  check('folder drop resolves sessions.db', src.dbPath === file, src.dbPath);
  check('WAL-mode header detected, no -wal', src.walMode && !src.hasWal);
  const walRes = await lib.inspectSource(file + '-wal').catch((e) => e);
  check('dropping a -wal path resolves to the .db', walRes.dbPath === file);

  const store = await lib.openDevinDb(file, { tempRoot: path.join(work, 'tmp') });
  const sum = store.dbSummary();
  check('opened directly read-only when no -wal', sum.mode === 'direct');
  check('missing -wal warning raised', sum.warnings.some((w) => /sessions\.db-wal/.test(w)), sum.warnings[0]);
  let wrote = true;
  try { store.db.exec('CREATE TABLE nope (x)'); } catch (_) { wrote = false; }
  check('direct open refuses writes', !wrote);

  const list = store.listSessions();
  check('list includes hidden flag', list.length === 3 && list.filter((s) => s.hidden).length === 1);
  check('prompt text carried for the filter', list.find((s) => s.id === 'alpha-one').promptText.includes('find me by prompt'));

  const d = store.getSession('alpha-one');
  check('main chain walked root -> main_chain_id', d.main.map((x) => x.nodeId).join(',') === '1,2,3,5,6', d.main.map((x) => x.nodeId).join(','));
  check('tool result named from its call', d.main.find((x) => x.role === 'tool').toolName === 'exec');
  check('main-chain totals', d.totals.input === 11 && d.totals.output === 22 && d.totals.requests === 2);
  const b = store.getSession('alpha-one', { branches: true });
  check('fork copy skipped, side branch kept', b.branchStats.duplicates === 1 && b.branches.length === 1 && b.branches[0].messages[0].messageId === 'u-side');
  check('totals de-duplicated by message_id', b.allTotals.requests === 2);

  const md = lib.renderSessionMarkdown(d, { truncate: 2000 });
  check('ACU header', md.includes('- **ACUs:** 1.235'));
  check('section format, stable number (system #1 hidden, user stays #2)', /^## 2 USER \(2026-09-21T10:00:00Z\)$/m.test(md), (md.match(/^## .*$/m) || [''])[0]);
  check('user text verbatim (UTF-8)', md.includes('Hello \ud83d\ude00 with ```` four ticks'));
  check('fence longer than any backtick run', md.includes('`````text\ncommand: |\n  echo ```` && ls'));
  check('truncation marker', md.includes('... [truncated 3,003 chars]'));
  check('system hidden by default', !md.includes('sys prompt'));
  check('thinking hidden by default', !md.includes('let me think'));
  check('fences balanced', fencesBalanced(md));
  const mdAll = lib.renderSessionMarkdown(b, { includeSystem: true, includeThinking: true, allBranches: true, truncate: 0 });
  check('options: system + thinking + branches', mdAll.includes('sys prompt') && mdAll.includes('> let me think') && mdAll.includes('# Branch 1: forks after #2') && /^## 1 SYSTEM/m.test(mdAll) && /^## 6 USER .*\[branch 1\]$/m.test(mdAll) && mdAll.includes('a genuinely different side branch'));
  check('truncate 0 keeps everything', !mdAll.includes('[truncated') && mdAll.includes('x'.repeat(5000)));
  check('tools off drops calls and results', !lib.renderSessionMarkdown(d, { includeTools: false }).includes('**Tool call**'));

  const name = lib.sessionFileName(d.session);
  check('file name: date_id_slug, ASCII, <= 60-char slug', /^2026-09-21_alpha-one_[a-z0-9._-]{1,60}\.md$/.test(name) && !/[<>:"/\\|?*]/.test(name), name);
  check('slug of non-Latin title falls back', lib.sessionFileName(store.getSession('beta-two').session) === '2026-09-21_beta-two_only.md', lib.sessionFileName(store.getSession('beta-two').session));

  const f1 = await store.findByRequestId('aaaaaaaa');
  check('request_id prefix search', f1.sessionIds.length === 1 && f1.sessionIds[0] === 'alpha-one' && f1.hits[0].nodeId === 3, JSON.stringify(f1.sessionIds));
  check('quoted request_id in text is not a hit', !f1.sessionIds.includes('beta-two'));

  const zipPath = path.join(work, 'synthetic.zip');
  const ex = await store.exportAll(zipPath, {});
  const entries = readZip(zipPath);
  check('export skips hidden: 2 sessions + INDEX.md', ex.sessions === 2 && entries.length === 3, entries.map((e) => e.name).join(', '));
  check('UTF-8 name flag set', entries.every((e) => (e.flags & 0x0800) !== 0));
  check('INDEX.md newest first', /beta-two[\s\S]*alpha-one/.test(entries.find((e) => e.name === 'INDEX.md').text()));
  const exH = await store.exportAll(path.join(work, 'synthetic-hidden.zip'), { includeHidden: true });
  check('includeHidden exports hidden too', exH.sessions === 3);

  // Cancel: an aborted signal must leave no .zip and no .partial behind.
  const ctrl = new AbortController();
  ctrl.abort();
  const cancelled = await store.exportAll(path.join(work, 'cancel.zip'), {}, { signal: ctrl.signal }).catch((e) => e);
  check('cancel leaves nothing behind', cancelled && cancelled.canceled && !fs.existsSync(path.join(work, 'cancel.zip')) && !fs.existsSync(path.join(work, 'cancel.zip.partial')));
  store.close();
  await partCache();
}

// A live WAL database (writer still open, like Devin): the first open copies
// it into the cache, the second reuses it, a checkpoint makes the third a
// chunk delta -- and a closed reader never modifies the cached .db.
async function partCache() {
  console.log('\n== Part 1b: cached copy of a live WAL database ==');
  const { DatabaseSync } = require('node:sqlite');
  const dir = path.join(work, 'live');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'sessions.db');
  const tempRoot = path.join(work, 'cache-root');
  const w = new DatabaseSync(file);
  w.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
  w.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT NOT NULL, backend_type TEXT NOT NULL, model TEXT NOT NULL, agent_mode TEXT NOT NULL, created_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL, title TEXT, main_chain_id INTEGER, hidden INTEGER NOT NULL DEFAULT 0, metadata TEXT)');
  w.exec('CREATE TABLE message_nodes (row_id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, node_id INTEGER NOT NULL, parent_node_id INTEGER, chat_message TEXT NOT NULL, created_at INTEGER NOT NULL, metadata TEXT)');
  w.exec('CREATE TABLE pad (x BLOB)');
  const pad = w.prepare('INSERT INTO pad VALUES (randomblob(1000000))');
  for (let i = 0; i < 24; i++) pad.run(); // ~24 MB so chunks matter
  w.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const add = w.prepare("INSERT INTO sessions VALUES (?, '/w', 'b', 'm', 'normal', 1790000000, 1790000000, ?, NULL, 0, NULL)");
  add.run('s1', 'one');

  const open = async () => {
    const st = await lib.openDevinDb(file, { tempRoot });
    const info = { copy: st.dbSummary().copy, n: st.listSessions().length };
    st.close();
    return info;
  };
  const cacheDb = path.join(lib.cacheDirFor(tempRoot, file), 'sessions.db');

  const o1 = await open();
  check('first open: full copy into the cache', o1.copy.cached && o1.copy.dbMode === 'full' && o1.n === 1, JSON.stringify(o1.copy));
  const st1 = fs.statSync(cacheDb);

  add.run('s2', 'two'); // lands in the WAL only
  const o2 = await open();
  check('second open: cached .db reused, only the -wal written', o2.copy.dbMode === 'reused' && o2.copy.dbWritten === 0 && o2.n === 2, JSON.stringify(o2.copy));
  const st2 = fs.statSync(cacheDb);
  check('closing a reader never checkpoints into the cached .db', st1.size === st2.size && st1.mtimeMs === st2.mtimeMs);

  add.run('s3', 'three');
  w.exec('PRAGMA wal_checkpoint(TRUNCATE)'); // Devin checkpointed: main file changed
  const size = fs.statSync(file).size;
  const o3 = await open();
  check('after a checkpoint: only changed chunks rewritten', o3.copy.dbMode === 'delta' && o3.copy.dbWritten < size / 2 && o3.n === 3,
    JSON.stringify(o3.copy) + ' of ' + size + ' bytes');
  check('cached .db is byte-identical to the source', fs.readFileSync(cacheDb).equals(fs.readFileSync(file)));

  const lockFile = path.join(lib.cacheDirFor(tempRoot, file), 'lock');
  check('cache lock released on close', !fs.existsSync(lockFile));
  check('original untouched by the reader (writer still owns it)', fs.existsSync(file + '-wal'));
  check('clearCaches frees the cache', lib.clearCaches(tempRoot) > 0 && !fs.existsSync(cacheDb));
  w.close();
  await partShare();
}

// SQLite file locks do not work over \\wsl.localhost at all: even a lone
// read-only open of a file nobody else has open fails with "database is
// locked". The library must fall back to the cache instead of failing.
async function partShare() {
  const shareTmp = '\\\\wsl.localhost\\Ubuntu-26\\tmp';
  if (!fs.existsSync(shareTmp)) {
    console.log('\n(no ' + shareTmp + ' -- WSL share check skipped)');
    return;
  }
  console.log('\n== Part 1c: database on the WSL share, nothing else holding it ==');
  const dir = path.join(shareTmp, 'gu-locktest-' + process.pid);
  fs.mkdirSync(dir, { recursive: true });
  const local = path.join(work, 'synthetic', 'sessions.db');
  const remote = path.join(dir, 'sessions.db');
  fs.copyFileSync(local, remote);
  const tempRoot = path.join(work, 'share-cache');
  try {
    const a = await lib.openDevinDb(remote, { tempRoot });
    const sa = a.dbSummary();
    check('share without -wal: opens via the cache (lock fallback)', sa.mode === 'copy' && sa.copy.reason === 'lock' && a.listSessions().length === 3, JSON.stringify(sa.copy));
    a.close();
    const b = await lib.openDevinDb(remote, { tempRoot });
    const sb = b.dbSummary();
    check('share without -wal, re-open: nothing copied', sb.copy.dbMode === 'reused' && sb.copy.dbWritten === 0 && sb.copy.walSize === 0, JSON.stringify(sb.copy));
    b.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function partReal(dbInput) {
  console.log('\n== Part 2: real database ==');
  const src = await lib.inspectSource(dbInput);
  console.log('source', src.dbPath, (src.size / 1e9).toFixed(2) + ' GB', src.hasWal ? 'with -wal (' + (src.walSize / 1e6).toFixed(1) + ' MB)' : 'no -wal');
  let openInput = src.dbPath;
  if (!src.hasWal) {
    // No WAL: the lib would open the original read-only. The test still
    // works on a copy, as promised.
    const copyDir = path.join(work, 'real-copy');
    fs.mkdirSync(copyDir);
    openInput = path.join(copyDir, 'sessions.db');
    fs.copyFileSync(src.dbPath, openInput);
  }
  const before = fs.statSync(src.dbPath);
  let t = Date.now();
  let lastPct = -10;
  let store = await lib.openDevinDb(openInput, {
    tempRoot: REAL_CACHE_ROOT,
    onProgress: (p) => { if (p.percent >= lastPct + 25) { lastPct = p.percent; console.log('  ' + p.message); } },
  });
  const sum = store.dbSummary();
  check('opened a copy, never the original', sum.mode === 'copy' || openInput !== src.dbPath, sum.mode + ' in ' + (Date.now() - t) + ' ms, ' + JSON.stringify(sum.copy));
  if (sum.mode === 'copy') {
    // Re-open: the cache must make this cheap (no multi-GB rewrite).
    store.close();
    t = Date.now();
    const again = await lib.openDevinDb(openInput, { tempRoot: REAL_CACHE_ROOT });
    const c2 = again.dbSummary().copy;
    check('re-open writes only the -wal and changed chunks', c2.cached && (c2.dbMode === 'reused' || c2.dbMode === 'delta') && c2.dbWritten < src.size / 4,
      c2.dbMode + ', db bytes written ' + c2.dbWritten + ', wal ' + c2.walSize + ', ' + (Date.now() - t) + ' ms');
    again.close();
    store = await lib.openDevinDb(openInput, { tempRoot: REAL_CACHE_ROOT });
  }

  t = Date.now();
  const list = store.listSessions();
  const visible = list.filter((s) => !s.hidden);
  check('listed sessions', list.length > 0, list.length + ' sessions, ' + visible.length + ' not hidden, ' + (Date.now() - t) + ' ms');

  t = Date.now();
  const d = store.getSession(EXPECT_SESSION);
  check('loaded ' + EXPECT_SESSION, d.main.length > 0, d.main.length + ' main-chain messages, ' + (Date.now() - t) + ' ms');
  const view = lib.sessionToView(d);
  check('view payload is capped', view.messages.every((m) => m.text.length <= 200000), (JSON.stringify(view).length / 1e6).toFixed(2) + ' MB');

  t = Date.now();
  const f = await store.findByRequestId(EXPECT_REQUEST);
  check('found by request_id', f.sessionIds.includes(EXPECT_SESSION), JSON.stringify(f.hits.map((h) => h.sessionId + '#' + h.nodeId)) + ', ' + (Date.now() - t) + ' ms');
  const onMain = new Set(d.main.map((m) => m.nodeId));
  check('a request_id hit is on the main chain', f.hits.some((h) => onMain.has(h.nodeId)));

  const zipPath = path.join(work, 'devin-sessions-test.zip');
  t = Date.now();
  let lastLog = 0;
  const ex = await store.exportAll(zipPath, {}, {
    onProgress: (p) => { if (p.done - lastLog >= 50 || p.done === p.total) { lastLog = p.done; console.log('  ' + p.message); } },
  });
  check('export finished', fs.existsSync(zipPath), ex.entries + ' entries, ' + (ex.bytes / 1e6).toFixed(1) + ' MB, ' + ((Date.now() - t) / 1000).toFixed(1) + ' s');

  const entries = readZip(zipPath);
  check('entry count = non-hidden sessions + INDEX.md', entries.length === visible.length + 1, entries.length + ' vs ' + (visible.length + 1));
  check('every entry inflates with a matching CRC', true, 'checked ' + entries.length);
  const names = new Set(entries.map((e) => e.name));
  check('one file per non-hidden session', visible.every((s) => names.has(lib.sessionFileName(s))));
  const zf = entries.find((e) => e.name.includes('_' + EXPECT_SESSION + '_'));
  const zmd = zf ? zf.text() : '';
  check(EXPECT_SESSION + ' file shows ACUs ' + EXPECT_ACU, zmd.includes('- **ACUs:** ' + EXPECT_ACU), zf && zf.name);
  check(EXPECT_SESSION + ' fences balanced', fencesBalanced(zmd));
  const index = entries.find((e) => e.name === 'INDEX.md').text();
  check('INDEX.md lists every session', (index.match(/^\| \d{4}-\d{2}-\d{2} \|/gm) || []).length === visible.length);
  check('all entry names ASCII and Windows-safe', entries.every((e) => /^[\x20-\x7e]+$/.test(e.name) && !/[<>:"\\|?*]/.test(e.name)));

  store.close();
  const after = fs.statSync(src.dbPath);
  console.log('note: original sessions.db mtime ' + (after.mtimeMs === before.mtimeMs ? 'unchanged' : 'changed (Devin itself is writing)') + ' -- this test only read it');
  console.log('zip: ' + zipPath);
  return zipPath;
}

(async () => {
  console.log('node ' + process.versions.node + (process.versions.electron ? ' (electron ' + process.versions.electron + ')' : ''));
  console.log('work dir ' + work);
  await partSynthetic();
  const real = dbArg || (fs.existsSync(DEFAULT_DB) ? DEFAULT_DB : null);
  if (real) await partReal(real);
  else console.log('\n(no real sessions.db given or found at the default WSL path -- part 2 skipped)');
  console.log('\n' + (failures ? failures + ' FAILED' : 'ALL PASS'));
  if (!keep) {
    // Keep the real export for `unzip -t`; drop everything else.
    for (const name of fs.readdirSync(work)) {
      if (name !== 'devin-sessions-test.zip') fs.rmSync(path.join(work, name), { recursive: true, force: true });
    }
  }
  process.exitCode = failures ? 1 : 0;
})().catch((err) => {
  console.error('FATAL', err);
  process.exitCode = 1;
});
