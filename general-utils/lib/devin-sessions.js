/* --------------------------------------------------------------
   devin-sessions.js -- read a Devin CLI sessions.db, browse it,
   render sessions to Markdown and export them all to one ZIP.

   Pure Node (no electron import) so a headless script can drive it
   with ELECTRON_RUN_AS_NODE=1. SQLite comes from the built-in
   node:sqlite, required lazily in openDevinDb() so merely loading
   this module (i.e. launching the app) never prints Node's
   "SQLite is an experimental feature" warning.

   The user's database is NEVER written:
     - no -wal next to it  -> opened directly with readOnly: true
     - a -wal next to it   -> a CACHED copy in the cache folder is brought
       up to date and opened readOnly. Recent writes can live only in
       the WAL, and reading a live WAL database in place means sharing
       the writer's -shm (shared memory + locks). Devin writes from
       Linux inside WSL; this app reads from Windows over \\wsl$ (9P),
       where neither crosses the boundary -- a torn read at best, a
       damaged wal-index for Devin at worst.
       The cache (see "Cached copy" below) makes a re-open cost the
       -wal (tens of MB) plus only the chunks of sessions.db that
       changed, instead of a full multi-GB copy every time.
   The -shm is deliberately not copied: it is an index into the WAL,
   and a snapshot taken from a live writer can point past the end of
   the WAL copy. Without it SQLite rebuilds the index from the WAL
   itself, frame checksums included, and stops at the last commit.

   Data shapes (verified against Devin CLI 3000.16.16):
     sessions(id slug, ..., main_chain_id, metadata JSON with
              total_acu_cost, hidden)
     message_nodes(session_id, node_id, parent_node_id, chat_message
              JSON {message_id, role, content, tool_calls[{id, name,
              arguments{}}], tool_call_id, thinking{thinking},
              images[{width,height,base64_data}], metadata{request_id,
              generation_model, committed_acu_cost, metrics{...}}})
   A session is a forest. Nearly every assistant turn on the main chain
   has a sibling fork holding the SAME message_id, so totals are
   de-duplicated by message_id, and side branches only show messages
   the main chain does not already have.
   -------------------------------------------------------------- */

'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const crypto = require('crypto');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');
const { ZipWriter } = require('./zip-writer');

const SQLITE_MAGIC = Buffer.from('SQLite format 3\u0000', 'latin1');
const DEFAULT_TRUNCATE = 2000;
const VIEW_TEXT_CAP = 200000;    // user / assistant text sent to the viewer
const VIEW_PAYLOAD_CAP = 20000;  // tool args / results, system, thinking in the viewer
const PROMPT_TEXT_CAP = 20000;   // per-session prompt text kept for the list filter
const COPY_RETRIES = 3;
const CACHE_KEEP = 2;               // cached database copies kept (newest first)
const CHUNK = 4 * 1024 * 1024;       // compare / rewrite unit for the cached copy
const SESSION_COLUMNS = [
  'id', 'working_directory', 'backend_type', 'model', 'agent_mode', 'created_at',
  'last_activity_at', 'title', 'main_chain_id', 'workspace_dirs', 'hidden', 'metadata',
];
const ROLES = ['user', 'assistant', 'tool', 'system'];

const tick = () => new Promise((resolve) => setImmediate(resolve));

function abortError() {
  const err = new Error('Cancelled.');
  err.name = 'AbortError';
  err.canceled = true;
  return err;
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError();
}

function safeJson(text, fallback) {
  if (text == null || text === '') return fallback;
  try {
    const v = JSON.parse(text);
    return v == null ? fallback : v;
  } catch (_) {
    return fallback;
  }
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// -- Source inspection & opening ------------------------------------------

/**
 * Resolve what the user dropped/picked into the database file and its
 * WAL siblings. Accepts the .db itself, its folder, or a -wal / -shm.
 */
async function inspectSource(input) {
  let p = String(input || '').trim().replace(/^"(.*)"$/, '$1');
  if (!p) throw new Error('No path given. Drop a Devin sessions.db (or its folder).');
  p = path.resolve(p);
  // A dropped -wal / -shm stands for the database next to it (it may
  // already be gone: SQLite deletes both when the last writer closes).
  if (/-(wal|shm)$/i.test(p)) p = p.slice(0, -4);

  let st;
  try {
    st = await fsp.stat(p);
  } catch (_) {
    throw new Error('Path not found: ' + p);
  }
  if (st.isDirectory()) {
    const inside = path.join(p, 'sessions.db');
    if (!fs.existsSync(inside)) {
      throw new Error('No sessions.db inside the folder ' + p);
    }
    p = inside;
  }

  const dbStat = await fsp.stat(p).catch(() => null);
  if (!dbStat || !dbStat.isFile()) throw new Error('Database file not found: ' + p);

  const head = Buffer.alloc(100);
  const fh = await fsp.open(p, 'r');
  let read = 0;
  try {
    ({ bytesRead: read } = await fh.read(head, 0, 100, 0));
  } finally {
    await fh.close();
  }
  if (read < 100 || !head.subarray(0, 16).equals(SQLITE_MAGIC)) {
    throw new Error('Not a SQLite database: ' + path.basename(p));
  }
  // Header bytes 18/19 (file format write/read version) are 2 in WAL mode.
  const walMode = head[18] === 2 || head[19] === 2;

  const walPath = p + '-wal';
  const shmPath = p + '-shm';
  const walStat = await fsp.stat(walPath).catch(() => null);
  const shmStat = await fsp.stat(shmPath).catch(() => null);
  return {
    dbPath: p,
    dir: path.dirname(p),
    size: dbStat.size,
    mtimeMs: dbStat.mtimeMs,
    walMode,
    walPath,
    shmPath,
    hasWal: !!(walStat && walStat.isFile()),
    walSize: walStat && walStat.isFile() ? walStat.size : 0,
    hasShm: !!(shmStat && shmStat.isFile()),
  };
}

async function copyWithProgress(src, dst, { signal, onBytes } = {}) {
  let copied = 0;
  const counter = new Transform({
    transform(chunk, _enc, cb) {
      copied += chunk.length;
      if (onBytes) onBytes(chunk.length);
      cb(null, chunk);
    },
  });
  await pipeline(
    fs.createReadStream(src, { highWaterMark: 4 * 1024 * 1024 }),
    counter,
    fs.createWriteStream(dst),
    { signal }
  );
  return copied;
}

/** Remove throw-away copies left behind by an earlier run (best effort). */
function cleanupTempRoot(tempRoot) {
  if (!tempRoot) return;
  let names = [];
  try {
    names = fs.readdirSync(tempRoot);
  } catch (_) {
    return;
  }
  for (const name of names) {
    if (!/^copy-/.test(name)) continue;
    try {
      fs.rmSync(path.join(tempRoot, name), { recursive: true, force: true });
    } catch (_) {
      // Still open by another app instance -- leave it.
    }
  }
}

// -- Cached copy ------------------------------------------------------------
// One persistent copy per source database (tempRoot/cache-<hash>), so a
// re-open writes only what changed instead of 2.6 GB every time:
//   main .db same size + mtime as last time -> reused, only the -wal is copied
//   main .db changed (Devin checkpointed)   -> compared in 4 MB chunks, only
//                                              the chunks that differ rewritten
// The copy is opened readOnly, so SQLite never checkpoints the WAL into it on
// close -- the cached .db stays byte-identical to the source it came from.

function cacheDirFor(tempRoot, dbPath) {
  // \\wsl$\X and \\wsl.localhost\X are the same files: one cache, not two.
  const norm = path.resolve(dbPath).toLowerCase().replace(/^\\\\wsl\$\\/, '\\\\wsl.localhost\\');
  const key = crypto.createHash('sha1').update(norm).digest('hex').slice(0, 12);
  return path.join(tempRoot, 'cache-' + key);
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function lockOwner(dir) {
  try {
    const pid = Number(fs.readFileSync(path.join(dir, 'lock'), 'utf8'));
    return pid && pidAlive(pid) ? pid : 0;
  } catch (_) {
    return 0;
  }
}

// Another running app instance may have this cache open: never rewrite
// files under it. The caller then falls back to a throw-away copy.
function claimCacheDir(dir) {
  const owner = lockOwner(dir);
  if (owner && owner !== process.pid) return false;
  fs.writeFileSync(path.join(dir, 'lock'), String(process.pid));
  return true;
}

function releaseCacheDir(dir) {
  if (!dir) return;
  try {
    if (lockOwner(dir) === process.pid) fs.rmSync(path.join(dir, 'lock'), { force: true });
  } catch (_) {}
}

function readCacheMeta(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  } catch (_) {
    return null;
  }
}

function writeCacheMeta(dir, meta) {
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
}

function cacheDirs(tempRoot) {
  let names = [];
  try {
    names = fs.readdirSync(tempRoot);
  } catch (_) {
    return [];
  }
  return names.filter((n) => /^cache-/.test(n)).map((n) => {
    const dir = path.join(tempRoot, n);
    const meta = readCacheMeta(dir);
    return { dir, meta, at: (meta && meta.at) || 0 };
  });
}

/** Keep the newest CACHE_KEEP caches (plus any in use); delete the rest. */
function evictCaches(tempRoot, keepDir) {
  const all = cacheDirs(tempRoot).sort((a, b) => b.at - a.at);
  let kept = 0;
  for (const c of all) {
    if (c.dir === keepDir || lockOwner(c.dir)) {
      kept += 1;
      continue;
    }
    if (kept < CACHE_KEEP) {
      kept += 1;
      continue;
    }
    try { fs.rmSync(c.dir, { recursive: true, force: true }); } catch (_) {}
  }
}

/** Delete the cached copy of one source (unless an app instance holds it). */
function removeCacheFor(tempRoot, dbPath) {
  const dir = cacheDirFor(tempRoot, dbPath);
  if (lockOwner(dir)) return false;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  } catch (_) {
    return false;
  }
}

/** Delete every cached copy not currently in use. Returns bytes freed. */
function clearCaches(tempRoot) {
  let freed = 0;
  for (const c of cacheDirs(tempRoot)) {
    if (lockOwner(c.dir)) continue;
    for (const f of ['sessions.db', 'sessions.db-wal', 'sessions.db-shm']) {
      try { freed += fs.statSync(path.join(c.dir, f)).size; } catch (_) {}
    }
    try { fs.rmSync(c.dir, { recursive: true, force: true }); } catch (_) {}
  }
  return freed;
}

/**
 * Bring dst up to date with src. With reuse (dst is an earlier copy of the
 * same file) only chunks that differ are written; reading the source is the
 * same either way, writing is what wears an SSD.
 */
async function refreshFile(srcPath, dstPath, reuse, { signal, onBytes } = {}) {
  if (!reuse || !fs.existsSync(dstPath)) {
    const n = await copyWithProgress(srcPath, dstPath, { signal, onBytes });
    return { mode: 'full', written: n };
  }
  const fh = await fsp.open(dstPath, 'r+');
  const local = Buffer.alloc(CHUNK);
  let pos = 0;
  let written = 0;
  try {
    for await (const chunk of fs.createReadStream(srcPath, { highWaterMark: CHUNK, signal })) {
      const { bytesRead } = await fh.read(local, 0, chunk.length, pos);
      if (bytesRead !== chunk.length || !local.subarray(0, bytesRead).equals(chunk)) {
        await fh.write(chunk, 0, chunk.length, pos);
        written += chunk.length;
      }
      pos += chunk.length;
      if (onBytes) onBytes(chunk.length);
    }
    await fh.truncate(pos);
  } finally {
    await fh.close();
  }
  return { mode: 'delta', written };
}

/**
 * Open a sessions.db for browsing.
 * opts: { tempRoot, signal, onProgress({stage, percent, message}) }
 */
async function openDevinDb(input, opts = {}) {
  const { tempRoot, signal, onProgress } = opts;
  const src = await inspectSource(input);
  const warnings = [];
  let openPath = src.dbPath;
  let mode = 'direct';
  let tempDir = null;   // throw-away copy, deleted on close
  let cacheDir = null;  // persistent cached copy, kept on close
  let copy = null;
  let lockFallback = false;

  // eslint-disable-next-line global-require
  const { DatabaseSync } = require('node:sqlite');

  // No -wal: try the file in place, read-only. Over \\wsl.localhost / \\wsl$
  // that fails with "database is locked" even when nothing else has the file
  // open (SQLite's Windows file locks do not work across the WSL share), so
  // a lock error falls through to the cached copy below.
  let directDb = null;
  if (!src.hasWal) {
    try {
      directDb = new DatabaseSync(src.dbPath, { readOnly: true });
      directDb.prepare('SELECT count(*) FROM sqlite_master').get();
    } catch (err) {
      try { if (directDb) directDb.close(); } catch (_) {}
      directDb = null;
      if (!/locked|busy/i.test((err && err.message) || '')) throw err;
      lockFallback = true;
    }
  }

  if (src.hasWal || lockFallback) {
    if (!tempRoot) throw new Error('A cache folder is required to copy this database.');
    cleanupTempRoot(tempRoot);
    const wanted = cacheDirFor(tempRoot, src.dbPath);
    await fsp.mkdir(wanted, { recursive: true });
    if (claimCacheDir(wanted)) {
      cacheDir = wanted;
    } else {
      tempDir = path.join(tempRoot, 'copy-' + Date.now() + '-' + process.pid);
      await fsp.mkdir(tempDir, { recursive: true });
    }
    const dir = cacheDir || tempDir;
    const dstDb = path.join(dir, 'sessions.db');
    const dstWal = dstDb + '-wal';
    const dstShm = dstDb + '-shm';

    try {
      let stable = false;
      for (let attempt = 1; attempt <= COPY_RETRIES && !stable; attempt++) {
        const before = await inspectSource(src.dbPath);
        const meta = cacheDir ? readCacheMeta(cacheDir) : null;
        const dstStat = await fsp.stat(dstDb).catch(() => null);
        const sameDb = !!(meta && meta.complete && dstStat &&
          meta.size === before.size && meta.mtimeMs === before.mtimeMs && dstStat.size === before.size);
        const total = (sameDb ? 0 : before.size) + (src.hasWal ? before.walSize : 0);
        const verb = sameDb
          ? (src.hasWal ? 'Cached copy is current -- refreshing the -wal only' : 'Cached copy is current')
          : (dstStat ? 'Updating the cached copy (only changed chunks are written)' : 'First open: copying sessions.db' + (src.hasWal ? ' + -wal' : '') + ' to the cache');
        let done = 0;
        let lastPct = -1;
        const onBytes = (n) => {
          done += n;
          const pct = total ? Math.floor((done / total) * 100) : 100;
          if (pct !== lastPct && onProgress) {
            lastPct = pct;
            onProgress({
              stage: 'copy',
              percent: pct,
              message: verb + ' (' + fmtBytes(done) + ' / ' + fmtBytes(total) + ')' + (attempt > 1 ? ' -- retry ' + attempt : '') + '...',
            });
          }
        };
        // The -shm indexes the OLD -wal copy; SQLite rebuilds it from the new one.
        fs.rmSync(dstShm, { force: true });
        let dbResult = { mode: 'reused', written: 0 };
        if (!sameDb) {
          if (cacheDir) writeCacheMeta(cacheDir, { source: src.dbPath, complete: false, at: Date.now() });
          dbResult = await refreshFile(src.dbPath, dstDb, !!dstStat, { signal, onBytes });
        }
        let walWritten = 0;
        if (src.hasWal) walWritten = await copyWithProgress(src.walPath, dstWal, { signal, onBytes });
        else fs.rmSync(dstWal, { force: true }); // a stale -wal from an earlier open must not be replayed
        const after = await inspectSource(src.dbPath);
        // A checkpoint during the copy rewrites pages of the main file;
        // the copy could then mix old and new pages. Refresh again.
        stable = after.size === before.size && after.mtimeMs === before.mtimeMs;
        copy = {
          cached: !!cacheDir,
          dbMode: dbResult.mode,
          dbWritten: (copy && copy.dbWritten ? copy.dbWritten : 0) + dbResult.written,
          walSize: walWritten,
          reason: src.hasWal ? 'wal' : 'lock',
        };
        if (cacheDir && stable) {
          writeCacheMeta(cacheDir, { source: src.dbPath, size: before.size, mtimeMs: before.mtimeMs, complete: true, at: Date.now() });
        }
      }
      if (!stable) {
        warnings.push('sessions.db kept changing while it was copied (Devin is writing). The snapshot may be slightly inconsistent -- reopen it if something looks wrong.');
      }
    } catch (err) {
      if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
      releaseCacheDir(cacheDir);
      throw err;
    }
    if (cacheDir) evictCaches(tempRoot, cacheDir);
    openPath = dstDb;
    mode = 'copy';
  }
  if (!src.hasWal && src.walMode) {
    warnings.push('No sessions.db-wal next to this file. Recent sessions may be absent; also drop/keep sessions.db-wal next to sessions.db.');
  }

  throwIfAborted(signal);
  if (onProgress) onProgress({ stage: 'open', percent: 100, message: 'Opening SQLite database...' });

  let db;
  try {
    // readOnly for the copy too: no checkpoint on close keeps the cache valid.
    db = directDb || new DatabaseSync(openPath, { readOnly: true });
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    for (const t of ['sessions', 'message_nodes']) {
      if (!tables.has(t)) throw new Error('This SQLite file has no "' + t + '" table -- it is not a Devin CLI sessions.db.');
    }
    return new DevinStore(db, {
      source: src,
      openPath,
      mode,
      tempDir,
      cacheDir,
      copy,
      warnings,
      hasPromptHistory: tables.has('prompt_history'),
      hasSubagentHeads: tables.has('subagent_heads'),
    });
  } catch (err) {
    try { if (db) db.close(); } catch (_) {}
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    releaseCacheDir(cacheDir);
    throw err;
  }
}

// -- Message normalisation -------------------------------------------------

function isoFromMeta(value) {
  if (typeof value !== 'string' || !value) return null;
  // Devin writes nanoseconds; trim the fraction to milliseconds.
  const ms = Date.parse(value.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isFinite(ms) ? ms : null;
}

function contentToText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part.text === 'string') return part.text;
      return JSON.stringify(part);
    }).join('\n');
  }
  return JSON.stringify(content, null, 2);
}

function thinkingToText(thinking) {
  if (!thinking) return '';
  if (typeof thinking === 'string') return thinking;
  if (Array.isArray(thinking)) return thinking.map(thinkingToText).filter(Boolean).join('\n\n');
  if (typeof thinking.thinking === 'string') return thinking.thinking;
  if (typeof thinking.text === 'string') return thinking.text;
  return '';
}

function parseArgs(raw) {
  if (raw == null) return {};
  if (typeof raw === 'string') {
    const parsed = safeJson(raw, null);
    return parsed == null ? raw : parsed;
  }
  return raw;
}

/**
 * Readable tool arguments: one `key: value` line per top-level key,
 * multi-line strings as `key: |` blocks. Far easier to read than JSON
 * with \n escapes (edit / exec arguments are mostly code).
 */
function formatArgs(args) {
  if (args == null) return '';
  if (typeof args !== 'object' || Array.isArray(args)) {
    return typeof args === 'string' ? args : JSON.stringify(args, null, 2);
  }
  const lines = [];
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === 'string') {
      if (value.includes('\n')) {
        lines.push(key + ': |');
        for (const line of value.split('\n')) lines.push('  ' + line);
      } else {
        lines.push(key + ': ' + value);
      }
    } else if (value !== null && typeof value === 'object') {
      const json = JSON.stringify(value, null, 2);
      lines.push(key + ': ' + (json.length > 80 ? '\n' + json.split('\n').map((l) => '  ' + l).join('\n') : JSON.stringify(value)));
    } else {
      lines.push(key + ': ' + String(value));
    }
  }
  return lines.join('\n');
}

function parseNode(row, onMain) {
  let m = safeJson(row.chat_message, null);
  if (!m || typeof m !== 'object') m = { role: 'unknown', content: String(row.chat_message || '') };
  const meta = m.metadata && typeof m.metadata === 'object' ? m.metadata : {};
  const ext = meta.extensions && typeof meta.extensions === 'object' ? meta.extensions : {};
  const timing = ext['chisel/tool_call_timing'] || null;
  const resMeta = ext['chisel/tool_result_meta'] || null;
  const images = (Array.isArray(m.images) ? m.images : []).map((img) => ({
    width: num(img && img.width),
    height: num(img && img.height),
  }));
  const toolCalls = (Array.isArray(m.tool_calls) ? m.tool_calls : []).map((tc) => {
    const fn = tc && tc.function && typeof tc.function === 'object' ? tc.function : null;
    return {
      id: (tc && tc.id) || '',
      name: (tc && tc.name) || (fn && fn.name) || 'tool',
      args: parseArgs(tc && tc.arguments !== undefined ? tc.arguments : (fn ? fn.arguments : null)),
    };
  });
  const metrics = meta.metrics && typeof meta.metrics === 'object' ? meta.metrics : null;
  return {
    nodeId: row.node_id,
    parentId: row.parent_node_id,
    onMain: !!onMain,
    ts: isoFromMeta(meta.created_at) || (num(row.created_at) || 0) * 1000,
    role: String(m.role || 'unknown'),
    messageId: m.message_id || null,
    text: contentToText(m.content),
    images,
    thinking: thinkingToText(m.thinking),
    toolCalls,
    toolCallId: m.tool_call_id || null,
    toolName: null,
    requestId: meta.request_id || null,
    model: meta.generation_model || null,
    metrics: metrics ? {
      input: num(metrics.input_tokens) || 0,
      output: num(metrics.output_tokens) || 0,
      cacheRead: num(metrics.cache_read_tokens) || 0,
      cacheWrite: num(metrics.cache_creation_tokens) || 0,
      ttftMs: num(metrics.ttft_ms),
      totalMs: num(metrics.total_time_ms),
    } : null,
    acu: num(meta.committed_acu_cost),
    finishReason: meta.finish_reason || null,
    toolOk: resMeta && typeof resMeta.success === 'boolean' ? resMeta.success : null,
    durationMs: timing ? num(timing.duration_ms) : null,
  };
}

function emptyTotals() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, acu: 0, requests: 0 };
}

function addTotals(messages, totals, seen) {
  for (const msg of messages) {
    if (msg.role !== 'assistant') continue;
    const key = msg.messageId || ('node:' + msg.nodeId);
    if (seen.has(key)) continue;
    seen.add(key);
    if (msg.metrics) {
      totals.input += msg.metrics.input;
      totals.output += msg.metrics.output;
      totals.cacheRead += msg.metrics.cacheRead;
      totals.cacheWrite += msg.metrics.cacheWrite;
    }
    if (msg.acu) totals.acu += msg.acu;
    totals.requests += 1;
  }
  return totals;
}

function roleCounts(messages) {
  const counts = { user: 0, assistant: 0, tool: 0, system: 0, other: 0 };
  for (const msg of messages) {
    if (Object.prototype.hasOwnProperty.call(counts, msg.role)) counts[msg.role] += 1;
    else counts.other += 1;
  }
  return counts;
}

function nameToolResults(messages, names) {
  for (const msg of messages) {
    for (const tc of msg.toolCalls) if (tc.id) names.set(tc.id, tc.name);
  }
  for (const msg of messages) {
    if (msg.role === 'tool' && msg.toolCallId) msg.toolName = names.get(msg.toolCallId) || null;
  }
}

// -- Store ------------------------------------------------------------------

class DevinStore {
  constructor(db, info) {
    this.db = db;
    this.info = info;
    this.stmts = {};
    this.closed = false;
  }

  stmt(key, sql) {
    if (!this.stmts[key]) this.stmts[key] = this.db.prepare(sql);
    return this.stmts[key];
  }

  sessionColumns() {
    if (!this.cols) {
      const have = new Set(this.db.prepare('PRAGMA table_info(sessions)').all().map((r) => r.name));
      this.cols = SESSION_COLUMNS.filter((c) => have.has(c));
    }
    return this.cols;
  }

  sessionRow(id) {
    return this.stmt('sessionRow', 'SELECT ' + this.sessionColumns().join(', ') + ' FROM sessions WHERE id = ?').get(String(id));
  }

  normaliseSession(row, extra = {}) {
    const meta = safeJson(row.metadata, {});
    const dirs = safeJson(row.workspace_dirs, []);
    return {
      id: String(row.id),
      title: row.title || '',
      dir: row.working_directory || '',
      backend: row.backend_type || '',
      model: row.model || '',
      agentMode: row.agent_mode || '',
      createdAt: num(row.created_at) || 0,
      lastActivityAt: num(row.last_activity_at) || num(row.created_at) || 0,
      mainChainId: row.main_chain_id == null ? null : num(row.main_chain_id),
      workspaceDirs: Array.isArray(dirs) ? dirs.map(String) : [],
      hidden: Number(row.hidden) === 1,
      acu: meta && typeof meta === 'object' ? num(meta.total_acu_cost) : null,
      credits: meta && typeof meta === 'object' ? num(meta.total_credit_cost) : null,
      ...extra,
    };
  }

  /** Every session (hidden ones flagged), cheap: no chat_message is read. */
  listSessions() {
    const rows = this.db.prepare('SELECT ' + this.sessionColumns().join(', ') + ' FROM sessions').all();
    const counts = new Map();
    for (const r of this.db.prepare('SELECT session_id, COUNT(*) AS n FROM message_nodes GROUP BY session_id').all()) {
      counts.set(r.session_id, r.n);
    }
    const prompts = new Map();
    if (this.info.hasPromptHistory) {
      for (const r of this.db.prepare('SELECT session_id, content FROM prompt_history ORDER BY timestamp').all()) {
        const p = prompts.get(r.session_id) || { count: 0, text: '' };
        p.count += 1;
        if (p.text.length < PROMPT_TEXT_CAP) p.text += (p.text ? '\n' : '') + String(r.content || '').slice(0, PROMPT_TEXT_CAP);
        prompts.set(r.session_id, p);
      }
    }
    return rows.map((row) => {
      const p = prompts.get(row.id);
      return this.normaliseSession(row, {
        nodeCount: counts.get(row.id) || 0,
        promptCount: p ? p.count : 0,
        promptText: p ? p.text.slice(0, PROMPT_TEXT_CAP) : '',
      });
    });
  }

  dbSummary() {
    const s = this.info.source;
    const counts = this.db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(hidden), 0) AS h FROM sessions').get();
    return {
      path: s.dbPath,
      dir: s.dir,
      size: s.size,
      walSize: s.walSize,
      hasWal: s.hasWal,
      copy: this.info.copy,
      walMode: s.walMode,
      mode: this.info.mode,
      warnings: this.info.warnings.slice(),
      sessionCount: counts.n,
      hiddenCount: counts.h,
    };
  }

  /**
   * Load one session: the main chain (main_chain_id walked back to its
   * root) and, with { branches: true }, every other branch.
   */
  getSession(id, { branches = false } = {}) {
    const row = this.sessionRow(id);
    if (!row) throw new Error('Session not found: ' + id);
    const session = this.normaliseSession(row);

    const links = this.stmt('links', 'SELECT node_id, parent_node_id FROM message_nodes WHERE session_id = ?').all(session.id);
    const parentOf = new Map();
    for (const l of links) parentOf.set(l.node_id, l.parent_node_id);

    let head = session.mainChainId;
    if (head == null || !parentOf.has(head)) {
      // No usable main_chain_id: fall back to the newest node.
      head = links.reduce((max, l) => (max == null || l.node_id > max ? l.node_id : max), null);
    }
    const chainIds = [];
    const onMain = new Set();
    for (let cur = head; cur != null && parentOf.has(cur) && !onMain.has(cur); cur = parentOf.get(cur)) {
      onMain.add(cur);
      chainIds.push(cur);
    }
    chainIds.reverse();

    const nodeStmt = this.stmt('node', 'SELECT node_id, parent_node_id, created_at, chat_message FROM message_nodes WHERE session_id = ? AND node_id = ?');
    const main = [];
    for (const nid of chainIds) {
      const r = nodeStmt.get(session.id, nid);
      if (r) main.push(parseNode(r, true));
    }

    const names = new Map();
    nameToolResults(main, names);
    const mainTotals = addTotals(main, emptyTotals(), new Set());

    const out = {
      session,
      main,
      counts: roleCounts(main),
      totals: mainTotals,
      nodeCount: links.length,
      branches: null,
      branchStats: null,
      allCounts: null,
      allTotals: null,
    };

    if (branches) {
      const off = this.stmt('all', 'SELECT node_id, parent_node_id, created_at, chat_message FROM message_nodes WHERE session_id = ? ORDER BY node_id')
        .all(session.id)
        .filter((r) => !onMain.has(r.node_id))
        .map((r) => parseNode(r, false));
      const byId = new Map(off.map((m) => [m.nodeId, m]));
      const kids = new Map();
      for (const m of off) {
        if (m.parentId != null && byId.has(m.parentId)) {
          if (!kids.has(m.parentId)) kids.set(m.parentId, []);
          kids.get(m.parentId).push(m.nodeId);
        }
      }
      const heads = new Map();
      if (this.info.hasSubagentHeads) {
        for (const h of this.stmt('heads', 'SELECT agent_id, chain_node_id FROM subagent_heads WHERE session_id = ?').all(session.id)) {
          heads.set(h.chain_node_id, h.agent_id);
        }
      }
      const seenMsg = new Set(main.map((m) => m.messageId).filter(Boolean));
      const list = [];
      let duplicates = 0;
      for (const rootMsg of off) {
        if (rootMsg.parentId != null && byId.has(rootMsg.parentId)) continue; // not a branch root
        const ordered = [];
        const stack = [rootMsg.nodeId];
        let agent = null;
        while (stack.length) {
          const nid = stack.pop();
          const m = byId.get(nid);
          if (heads.has(nid)) agent = heads.get(nid);
          ordered.push(m);
          const ch = kids.get(nid) || [];
          for (let i = ch.length - 1; i >= 0; i--) stack.push(ch[i]);
        }
        const unique = [];
        for (const m of ordered) {
          if (m.messageId && seenMsg.has(m.messageId)) {
            duplicates += 1;
            continue;
          }
          if (m.messageId) seenMsg.add(m.messageId);
          unique.push(m);
        }
        if (!unique.length) continue;
        list.push({
          index: list.length + 1,
          rootNodeId: rootMsg.nodeId,
          forkNodeId: rootMsg.parentId,
          agentId: agent,
          messages: unique,
        });
      }
      const allMsgs = main.concat(...list.map((b) => b.messages));
      nameToolResults(allMsgs, names);
      out.branches = list;
      out.branchStats = { branches: list.length, messages: allMsgs.length - main.length, duplicates };
      out.allCounts = roleCounts(allMsgs);
      out.allTotals = addTotals(allMsgs, emptyTotals(), new Set());
    }
    return out;
  }

  /**
   * Find sessions by an assistant request_id (what /session-stats shows),
   * full UUID or a prefix of at least 8 hex digits. Scans session by
   * session and yields in between so the UI stays responsive.
   */
  async findByRequestId(query, { signal, onProgress } = {}) {
    const q = String(query || '').trim().toLowerCase();
    if (!looksLikeRequestId(q)) {
      throw new Error('A request_id looks like 5e73e1f0-87f7-4e7a-aa3f-e94f596f40a2 (at least the first 8 hex digits).');
    }
    const needle = '"request_id":"' + q;
    const ids = this.db.prepare('SELECT id FROM sessions ORDER BY last_activity_at DESC').all().map((r) => r.id);
    const hitStmt = this.stmt('find', 'SELECT node_id, chat_message FROM message_nodes WHERE session_id = ? AND instr(chat_message, ?) > 0');
    const hits = [];
    for (let i = 0; i < ids.length; i++) {
      throwIfAborted(signal);
      for (const r of hitStmt.all(ids[i], needle)) {
        const m = safeJson(r.chat_message, null);
        const rid = m && m.metadata && typeof m.metadata.request_id === 'string' ? m.metadata.request_id.toLowerCase() : '';
        if (!rid.startsWith(q)) continue; // the text merely quoted a request_id
        hits.push({ sessionId: ids[i], nodeId: r.node_id, role: m.role || '', requestId: m.metadata.request_id, messageId: m.message_id || null });
      }
      if (onProgress && (i % 8 === 0 || i === ids.length - 1)) {
        onProgress({ stage: 'find', percent: Math.round(((i + 1) / ids.length) * 100), message: 'Searching request_id in ' + (i + 1) + ' / ' + ids.length + ' sessions...' });
      }
      await tick();
    }
    return { query: q, hits, sessionIds: [...new Set(hits.map((h) => h.sessionId))] };
  }

  async exportOne(id, targetPath, options = {}) {
    const opts = normaliseOptions(options);
    const detail = this.getSession(id, { branches: opts.allBranches });
    const md = renderSessionMarkdown(detail, opts, { source: this.info.source.dbPath });
    await fsp.writeFile(targetPath, md, 'utf8');
    return { filePath: targetPath, bytes: Buffer.byteLength(md, 'utf8'), fileName: sessionFileName(detail.session) };
  }

  /**
   * Export every (non-hidden unless includeHidden) session to one ZIP:
   * one .md per session plus INDEX.md. Written to "<target>.partial"
   * and renamed at the end, so a cancelled or failed run never leaves a
   * truncated archive under the real name.
   */
  async exportAll(targetPath, options = {}, { signal, onProgress } = {}) {
    const opts = normaliseOptions(options);
    const sessions = this.listSessions()
      .filter((s) => opts.includeHidden || !s.hidden)
      .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    const partial = targetPath + '.partial';
    const zip = await new ZipWriter(partial).open();
    const index = [];
    try {
      for (let i = 0; i < sessions.length; i++) {
        throwIfAborted(signal);
        const s = sessions[i];
        const fileName = sessionFileName(s);
        let md;
        try {
          const detail = this.getSession(s.id, { branches: opts.allBranches });
          md = renderSessionMarkdown(detail, opts, { source: this.info.source.dbPath });
        } catch (err) {
          md = '# ' + (s.title || s.id) + '\n\n- **Session ID:** ' + mdCode(s.id) + '\n\n' +
            '**Export error:** ' + ((err && err.message) || String(err)) + '\n';
        }
        await zip.addFile(fileName, md, new Date((s.lastActivityAt || s.createdAt) * 1000));
        index.push({ session: s, fileName });
        if (onProgress) {
          onProgress({
            stage: 'export',
            percent: Math.round(((i + 1) / (sessions.length + 1)) * 100),
            done: i + 1,
            total: sessions.length,
            message: 'Exported ' + (i + 1) + ' / ' + sessions.length + ' -- ' + s.id,
          });
        }
        await tick();
      }
      throwIfAborted(signal);
      await zip.addFile('INDEX.md', renderIndexMarkdown(index, opts, { source: this.info.source.dbPath }), new Date());
      const res = await zip.finish();
      await fsp.rm(targetPath, { force: true });
      await fsp.rename(partial, targetPath);
      return { filePath: targetPath, sessions: sessions.length, entries: res.entries, bytes: res.bytes };
    } catch (err) {
      await zip.abort();
      await fsp.rm(partial, { force: true }).catch(() => {});
      throw err;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } catch (_) {}
    releaseCacheDir(this.info.cacheDir);
    if (this.info.tempDir) {
      try { fs.rmSync(this.info.tempDir, { recursive: true, force: true }); } catch (_) {}
    }
  }
}

function looksLikeRequestId(q) {
  return /^[0-9a-f]{8}(-[0-9a-f]{0,4}){0,3}(-[0-9a-f]{0,12})?$/i.test(String(q || '').trim());
}

// -- View payload (capped for IPC) ----------------------------------------

function capText(text, cap) {
  const s = String(text || '');
  if (!cap || s.length <= cap) return { text: s, cut: 0 };
  return { text: s.slice(0, cap), cut: s.length - cap };
}

function messageToView(m) {
  const textCap = m.role === 'user' || m.role === 'assistant' ? VIEW_TEXT_CAP : VIEW_PAYLOAD_CAP;
  const text = capText(m.text, textCap);
  const thinking = capText(m.thinking, VIEW_PAYLOAD_CAP);
  return {
    nodeId: m.nodeId,
    onMain: m.onMain,
    ts: m.ts,
    role: m.role,
    text: text.text,
    textCut: text.cut,
    textLength: m.text.length,
    thinking: thinking.text,
    thinkingCut: thinking.cut,
    thinkingLength: m.thinking.length,
    images: m.images,
    toolCalls: m.toolCalls.map((tc) => {
      const full = formatArgs(tc.args);
      const a = capText(full, VIEW_PAYLOAD_CAP);
      return { id: tc.id, name: tc.name, args: a.text, argsCut: a.cut, argsLength: full.length };
    }),
    toolCallId: m.toolCallId,
    toolName: m.toolName,
    toolOk: m.toolOk,
    durationMs: m.durationMs,
    requestId: m.requestId,
    model: m.model,
    metrics: m.metrics,
    acu: m.acu,
    finishReason: m.finishReason,
  };
}

function sessionToView(detail) {
  return {
    session: detail.session,
    counts: detail.counts,
    totals: detail.totals,
    nodeCount: detail.nodeCount,
    allCounts: detail.allCounts,
    allTotals: detail.allTotals,
    branchStats: detail.branchStats,
    messages: detail.main.map((m, i) => ({ ...messageToView(m), num: i + 1 })),
    branches: detail.branches ? (() => {
      // Same stable numbers as the Markdown export.
      const mainNum = new Map(detail.main.map((m, i) => [m.nodeId, i + 1]));
      let n = detail.main.length;
      return detail.branches.map((b) => ({
        index: b.index,
        rootNodeId: b.rootNodeId,
        forkNodeId: b.forkNodeId,
        forkNum: b.forkNodeId == null ? null : (mainNum.get(b.forkNodeId) || null),
        agentId: b.agentId,
        messages: b.messages.map((m) => ({ ...messageToView(m), num: ++n })),
      }));
    })() : null,
    fileName: sessionFileName(detail.session),
  };
}

// -- Markdown ---------------------------------------------------------------

function normaliseOptions(o = {}) {
  const t = Number(o.truncate);
  return {
    includeSystem: !!o.includeSystem,
    includeThinking: !!o.includeThinking,
    includeTools: o.includeTools !== false,
    allBranches: !!o.allBranches,
    includeHidden: !!o.includeHidden,
    truncate: Number.isFinite(t) && t >= 0 ? Math.floor(t) : DEFAULT_TRUNCATE,
  };
}

function isoUtc(msOrSec, isSeconds) {
  const ms = isSeconds ? Number(msOrSec) * 1000 : Number(msOrSec);
  if (!Number.isFinite(ms) || ms <= 0) return 'unknown';
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function fmtInt(n) {
  return Math.round(Number(n) || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function fmtAcu(v) {
  return v == null ? 'n/a' : Number(v).toFixed(3);
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 * 1024 * 1024) return (v / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  if (v >= 1024 * 1024) return (v / (1024 * 1024)).toFixed(1) + ' MB';
  if (v >= 1024) return (v / 1024).toFixed(1) + ' KB';
  return v + ' B';
}

function longestRun(text, ch) {
  let best = 0;
  let cur = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === ch) {
      cur += 1;
      if (cur > best) best = cur;
    } else {
      cur = 0;
    }
  }
  return best;
}

/** Fenced block whose fence is longer than any backtick run inside. */
function mdFence(text, lang) {
  const body = String(text == null ? '' : text);
  const fence = '`'.repeat(Math.max(3, longestRun(body, '`') + 1));
  return fence + (lang || '') + '\n' + body + (body.endsWith('\n') ? '' : '\n') + fence;
}

function mdCode(text) {
  const s = String(text == null ? '' : text).replace(/[\r\n]+/g, ' ');
  if (!s) return '``';
  const ticks = '`'.repeat(longestRun(s, '`') + 1);
  const pad = s.startsWith('`') || s.endsWith('`') ? ' ' : '';
  return ticks + pad + s + pad + ticks;
}

function truncateFor(text, limit) {
  const s = String(text == null ? '' : text);
  if (!limit || s.length <= limit) return s;
  return s.slice(0, limit) + '\n... [truncated ' + fmtInt(s.length - limit) + ' chars]';
}

function slugify(title, max = 60) {
  let s = String(title || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  // Any run of separators that contains a dash collapses to one dash
  // ("world. fork" -> "world-fork", not "world.-fork").
  s = s.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/[-.]*-[-.]*/g, '-').replace(/^[-.]+/, '');
  s = s.slice(0, max).replace(/[-. ]+$/, '');
  return s.toLowerCase() || 'untitled';
}

function sessionFileName(s) {
  const date = isoUtc(s.createdAt, true).slice(0, 10);
  const id = String(s.id || 'session').replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-').replace(/[. ]+$/, '') || 'session';
  return (date === 'unknown' ? '0000-00-00' : date) + '_' + id + '_' + slugify(s.title) + '.md';
}

function totalsLine(t) {
  return 'input ' + fmtInt(t.input) + ' / output ' + fmtInt(t.output) +
    ' / cache read ' + fmtInt(t.cacheRead) + ' / cache write ' + fmtInt(t.cacheWrite) +
    ' (' + fmtInt(t.requests) + ' requests)';
}

function countsLine(c) {
  const total = ROLES.reduce((a, r) => a + (c[r] || 0), 0) + (c.other || 0);
  return fmtInt(total) + ' (user ' + c.user + ', assistant ' + c.assistant + ', tool ' + c.tool +
    ', system ' + c.system + (c.other ? ', other ' + c.other : '') + ')';
}

function optionsLine(opts) {
  return 'system ' + (opts.includeSystem ? 'on' : 'off') +
    ', thinking ' + (opts.includeThinking ? 'on' : 'off') +
    ', tools ' + (opts.includeTools ? 'on' : 'off') +
    ', branches ' + (opts.allBranches ? 'all' : 'main chain') +
    ', truncate ' + (opts.truncate ? fmtInt(opts.truncate) + ' chars' : 'unlimited');
}

// `num` is the message's stable number (main-chain position; branch messages
// continue after the chain), so toggles never renumber a message.
function renderMessage(m, num, opts, out, suffix) {
  if (m.role === 'system' && !opts.includeSystem) return;
  if (m.role === 'tool' && !opts.includeTools) return;

  const body = [];
  if (m.role === 'tool') {
    const bits = [];
    if (m.toolOk === false) bits.push('failed');
    else if (m.toolOk === true) bits.push('ok');
    if (m.durationMs != null) bits.push(fmtInt(m.durationMs) + ' ms');
    body.push('**Result** ' + mdCode(m.toolName || 'tool') + (m.toolCallId ? ' ' + mdCode(m.toolCallId) : '') +
      (bits.length ? ' (' + bits.join(', ') + ')' : ''));
    body.push(mdFence(truncateFor(m.text, opts.truncate), 'text'));
  } else if (m.role === 'system') {
    if (m.text) body.push(mdFence(m.text, 'text'));
  } else {
    // Thinking first: it is what the model did before it replied.
    if (m.thinking && opts.includeThinking) {
      body.push('> **Thinking**\n>\n' + m.thinking.split('\n').map((l) => (l ? '> ' + l : '>')).join('\n'));
    }
    if (m.text) body.push(m.text);
  }

  if (m.images.length) {
    body.push('_[' + m.images.length + ' image' + (m.images.length === 1 ? '' : 's') + ' omitted: ' +
      m.images.map((i) => (i.width || '?') + 'x' + (i.height || '?')).join(', ') + ']_');
  }

  if (opts.includeTools) {
    for (const tc of m.toolCalls) {
      body.push('**Tool call** ' + mdCode(tc.name) + (tc.id ? ' ' + mdCode(tc.id) : ''));
      body.push(mdFence(truncateFor(formatArgs(tc.args), opts.truncate), 'text'));
    }
  }

  if (!body.length) return;
  const label = m.role === 'unknown' ? 'MESSAGE' : m.role.toUpperCase();
  out.push('## ' + num + ' ' + label + ' (' + isoUtc(m.ts) + ')' + (suffix || ''));
  out.push('');
  for (const block of body) {
    out.push(block);
    out.push('');
  }
}

function renderSessionMarkdown(detail, options = {}, ctx = {}) {
  const opts = normaliseOptions(options);
  const s = detail.session;
  const out = [];
  out.push('# ' + (s.title || s.id).replace(/[\r\n]+/g, ' '));
  out.push('');
  out.push('- **Session ID:** ' + mdCode(s.id));
  out.push('- **Title:** ' + (s.title ? s.title.replace(/[\r\n]+/g, ' ') : '(untitled)'));
  out.push('- **Directory:** ' + mdCode(s.dir));
  out.push('- **Workspace dirs:** ' + (s.workspaceDirs.length ? s.workspaceDirs.map(mdCode).join(', ') : 'none'));
  out.push('- **Model:** ' + mdCode(s.model));
  out.push('- **Agent mode:** ' + (s.agentMode || 'default'));
  if (s.backend) out.push('- **Backend:** ' + s.backend);
  out.push('- **Created:** ' + isoUtc(s.createdAt, true));
  out.push('- **Last activity:** ' + isoUtc(s.lastActivityAt, true));
  out.push('- **ACUs:** ' + fmtAcu(s.acu));
  out.push('- **Tokens (main chain):** ' + totalsLine(detail.totals));
  if (detail.allTotals) out.push('- **Tokens (all branches, de-duplicated):** ' + totalsLine(detail.allTotals));
  out.push('- **Messages (main chain):** ' + countsLine(detail.counts));
  if (detail.allCounts) out.push('- **Messages (all branches, de-duplicated):** ' + countsLine(detail.allCounts));
  if (s.hidden) out.push('- **Hidden:** yes');
  out.push('- **Exported:** ' + isoUtc(Date.now()) + ' (' + optionsLine(opts) + ')');
  if (ctx.source) out.push('- **Source:** ' + mdCode(ctx.source));
  out.push('');
  out.push('---');
  out.push('');

  detail.main.forEach((m, i) => renderMessage(m, i + 1, opts, out));
  const mainNum = new Map(detail.main.map((m, i) => [m.nodeId, i + 1]));
  let n = detail.main.length;

  if (opts.allBranches && detail.branches && detail.branches.length) {
    out.push('---');
    out.push('');
    out.push('# Side branches');
    out.push('');
    out.push('_' + detail.branches.length + ' branch' + (detail.branches.length === 1 ? '' : 'es') +
      ' off the main chain; ' + fmtInt(detail.branchStats.duplicates) + ' fork copies of main-chain messages skipped._');
    out.push('');
    for (const b of detail.branches) {
      out.push('# Branch ' + b.index + ': ' + (b.forkNodeId == null ? 'new root' : 'forks after #' + (mainNum.get(b.forkNodeId) || '?')) +
        (b.agentId ? ' -- subagent ' + mdCode(b.agentId) : '') + ' (' + b.messages.length + ' messages)');
      out.push('');
      for (const m of b.messages) renderMessage(m, ++n, opts, out, ' [branch ' + b.index + ']');
    }
  }
  return out.join('\n').replace(/\n{3,}$/g, '\n\n').trimEnd() + '\n';
}

function cell(text) {
  return String(text == null ? '' : text).replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|');
}

function renderIndexMarkdown(index, options = {}, ctx = {}) {
  const opts = normaliseOptions(options);
  const rows = index.slice().sort((a, b) => b.session.createdAt - a.session.createdAt || a.session.id.localeCompare(b.session.id));
  const acu = rows.reduce((sum, r) => sum + (r.session.acu || 0), 0);
  const out = [];
  out.push('# Devin sessions export');
  out.push('');
  if (ctx.source) out.push('- **Source:** ' + mdCode(ctx.source));
  out.push('- **Exported:** ' + isoUtc(Date.now()));
  out.push('- **Sessions:** ' + rows.length + (opts.includeHidden ? ' (hidden included)' : ' (hidden excluded)'));
  out.push('- **Total ACUs:** ' + acu.toFixed(3));
  out.push('- **Options:** ' + optionsLine(opts));
  out.push('');
  out.push('| Date | Session | Title | Directory | ACUs | File |');
  out.push('|---|---|---|---|---:|---|');
  for (const r of rows) {
    const s = r.session;
    out.push('| ' + isoUtc(s.createdAt, true).slice(0, 10) +
      ' | ' + cell(mdCode(s.id)) +
      ' | ' + cell(s.title || '(untitled)') +
      ' | ' + cell(mdCode(s.dir)) +
      ' | ' + fmtAcu(s.acu) +
      ' | [' + cell(r.fileName) + '](' + encodeURI(r.fileName) + ') |');
  }
  return out.join('\n') + '\n';
}

module.exports = {
  DEFAULT_TRUNCATE,
  inspectSource,
  openDevinDb,
  cleanupTempRoot,
  removeCacheFor,
  clearCaches,
  cacheDirFor,
  sessionToView,
  renderSessionMarkdown,
  renderIndexMarkdown,
  sessionFileName,
  slugify,
  mdFence,
  formatArgs,
  looksLikeRequestId,
  normaliseOptions,
  fmtBytes,
  fmtAcu,
};
