// lib/protocol.js -- protocol v1 validation. Every line from Unity is
// untrusted: each field is type-checked and copied into a fresh object with
// only the known keys (no merging, so no prototype pollution), and every
// request the renderer wants to send is checked the same way before main
// writes it to a socket. See protocol.md for the message shapes.

"use strict";

const VERSION = 1;
const MAX_LINE = 1024 * 1024;
const MAX_ITEMS = 1000;
const MAX_PREVIEW = 20000;
const MAX_INT = 2147483647;
const LEVELS = ["log", "warn", "error"];
const KINDS = ["field", "getter", "index", "key", "chunk", "statics"];
const INBOUND_OPS = ["hello", "log", "props", "ack", "copied", "stats", "called", "commandList", "copyProgress", "copyChunk"];
const OUTBOUND_OPS = ["getProps", "invoke", "release", "ping", "copy", "stats", "call", "commands", "copyFull", "copyCancel", "mirror", "stop"];

class ProtocolError extends Error {}

function fail(what) {
  throw new ProtocolError(what);
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function int(v, name, min, max) {
  if (!Number.isInteger(v) || v < min || v > max) fail(name + " must be an integer in [" + min + ", " + max + "]");
  return v;
}

function optInt(v, name, min, max) {
  return v === undefined ? undefined : int(v, name, min, max);
}

function str(v, name, max, min) {
  if (typeof v !== "string" || v.length > max || v.length < (min || 0)) fail(name + " must be a string of length " + (min || 0) + ".." + max);
  return v;
}

function optStr(v, name, max) {
  return v === undefined ? undefined : str(v, name, max);
}

function bool(v, name) {
  if (typeof v !== "boolean") fail(name + " must be a boolean");
  return v;
}

function oneOf(v, name, list) {
  if (!list.includes(v)) fail(name + " must be one of " + list.join("|"));
  return v;
}

function finite(v, name) {
  if (typeof v !== "number" || !Number.isFinite(v)) fail(name + " must be a finite number");
  return v;
}

function session(v) {
  str(v, "session", 64, 1);
  if (!/^[A-Za-z0-9_-]+$/.test(v)) fail("session has illegal characters");
  return v;
}

// Obj = {handle|null, type, preview, hasChildren, count?, unity?}
function obj(v, name) {
  if (!isPlainObject(v)) fail(name + " must be an object");
  const out = {
    handle: v.handle === null ? null : int(v.handle, name + ".handle", 1, MAX_INT),
    type: str(v.type, name + ".type", 512),
    preview: str(v.preview, name + ".preview", MAX_PREVIEW),
    hasChildren: bool(v.hasChildren, name + ".hasChildren"),
  };
  if (out.hasChildren && out.handle === null) fail(name + " hasChildren without a handle");
  const count = optInt(v.count, name + ".count", 0, MAX_INT);
  if (count !== undefined) out.count = count;
  if (v.unity !== undefined) out.unity = bool(v.unity, name + ".unity");
  return out;
}

function item(v, i) {
  const name = "items[" + i + "]";
  if (!isPlainObject(v)) fail(name + " must be an object");
  const out = {
    name: str(v.name, name + ".name", 400),
    kind: oneOf(v.kind, name + ".kind", KINDS),
    type: str(v.type, name + ".type", 512),
    preview: str(v.preview, name + ".preview", MAX_PREVIEW),
    child: v.child === null ? null : obj(v.child, name + ".child"),
  };
  const error = optStr(v.error, name + ".error", 4000);
  if (error !== undefined) out.error = error;
  if (v.truncated !== undefined) out.truncated = bool(v.truncated, name + ".truncated");
  return out;
}

const INBOUND = {
  hello: (m) => ({
    session: session(m.session),
    project: str(m.project, "project", 400),
    unityVersion: str(m.unityVersion, "unityVersion", 64),
    platform: str(m.platform, "platform", 64),
    isEditor: bool(m.isEditor, "isEditor"),
    pid: optInt(m.pid, "pid", 1, MAX_INT) || 0,
    isPlaying: m.isPlaying === undefined ? undefined : bool(m.isPlaying, "isPlaying"),
    disabled: m.disabled === undefined ? undefined : bool(m.disabled, "disabled"),
  }),
  log: (m) => {
    const out = {
      session: session(m.session),
      entryId: int(m.entryId, "entryId", 1, MAX_INT),
      time: finite(m.time, "time"),
      level: oneOf(m.level, "level", LEVELS),
      label: str(m.label, "label", 400),
      stack: str(m.stack, "stack", MAX_PREVIEW),
      snap: m.snap === undefined ? undefined : str(m.snap, "snap", 124),
      thread: int(m.thread, "thread", -MAX_INT, MAX_INT),
      root: obj(m.root, "root"),
    };
    const text = optStr(m.text, "text", MAX_PREVIEW);
    if (text !== undefined) out.text = text;
    return out;
  },
  props: (m) => {
    if (!Array.isArray(m.items) || m.items.length > MAX_ITEMS) fail("items must be an array of at most " + MAX_ITEMS);
    const out = {
      reqId: int(m.reqId, "reqId", 0, MAX_INT),
      handle: int(m.handle, "handle", 0, MAX_INT),
      start: int(m.start, "start", 0, MAX_INT),
      total: int(m.total, "total", 0, MAX_INT),
      items: m.items.map(item),
    };
    const error = optStr(m.error, "error", 4000);
    if (error !== undefined) out.error = error;
    return out;
  },
  ack: (m) => ({
    reqId: int(m.reqId, "reqId", 0, MAX_INT),
    handle: int(m.handle, "handle", 0, MAX_INT),
    ok: bool(m.ok, "ok"),
    message: str(m.message, "message", 400),
  }),
  copied: (m) => ({
    reqId: int(m.reqId, "reqId", 0, MAX_INT),
    handle: int(m.handle, "handle", 0, MAX_INT),
    text: str(m.text, "text", MAX_LINE),
  }),
  stats: (m) => ({
    reqId: int(m.reqId, "reqId", 0, MAX_INT),
    session: session(m.session),
    handles: int(m.handles, "handles", 0, MAX_INT),
    entries: int(m.entries, "entries", 0, MAX_INT),
    managedBytes: finite(m.managedBytes, "managedBytes"),
  }),
  copyProgress: (m) => {
    if (!["scan", "write", "send"].includes(m.phase)) fail("phase must be scan, write or send");
    return { reqId: int(m.reqId, "reqId", 0, MAX_INT), phase: m.phase, done: int(m.done, "done", 0, MAX_INT), total: int(m.total, "total", 0, MAX_INT) };
  },
  copyChunk: (m) => ({
    reqId: int(m.reqId, "reqId", 0, MAX_INT), seq: int(m.seq, "seq", 0, 100000), text: str(m.text, "text", MAX_LINE), last: bool(m.last, "last"),
    note: str(m.note, "note", 400), objects: int(m.objects, "objects", 0, MAX_INT), chars: int(m.chars, "chars", 0, MAX_INT),
  }),
  called: (m) => ({ reqId: int(m.reqId, "reqId", 0, MAX_INT), ok: bool(m.ok, "ok"), message: str(m.message, "message", 404) }),
  commandList: (m) => {
    if (!Array.isArray(m.items) || m.items.length > 500) fail("items must be an array of at most 500");
    return {
      reqId: int(m.reqId, "reqId", 0, MAX_INT),
      items: m.items.map((c, i) => {
        if (!c || typeof c !== "object") fail("items[" + i + "] must be an object");
        return { name: str(c.name, "name", 200, 1), signature: str(c.signature, "signature", 404), help: str(c.help, "help", 404) };
      }),
    };
  },
};

function intList(v, name) {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > 100000) fail(name + " must be an array of at most 100000");
  return v.map((x, i) => int(x, name + "[" + i + "]", 1, MAX_INT));
}

const OUTBOUND = {
  getProps: (m) => {
    const out = { reqId: int(m.reqId, "reqId", 0, MAX_INT), handle: int(m.handle, "handle", 1, MAX_INT) };
    const start = optInt(m.start, "start", 0, MAX_INT);
    const count = optInt(m.count, "count", 1, MAX_ITEMS);
    if (start !== undefined) out.start = start;
    if (count !== undefined) out.count = count;
    return out;
  },
  invoke: (m) => ({ reqId: int(m.reqId, "reqId", 0, MAX_INT), handle: int(m.handle, "handle", 1, MAX_INT), member: str(m.member, "member", 256, 1) }),
  release: (m) => {
    const out = {};
    const handles = intList(m.handles, "handles");
    const entries = intList(m.entries, "entries");
    if (handles === undefined && entries === undefined) fail("release needs handles or entries");
    if (handles !== undefined) out.handles = handles;
    if (entries !== undefined) out.entries = entries;
    return out;
  },
  ping: (m) => ({ reqId: int(m.reqId, "reqId", 0, MAX_INT), handle: int(m.handle, "handle", 1, MAX_INT) }),
  copy: (m) => ({ reqId: int(m.reqId, "reqId", 0, MAX_INT), handle: int(m.handle, "handle", 1, MAX_INT), depth: optInt(m.depth, "depth", 1, 6) || 3 }),
  stats: (m) => ({ reqId: int(m.reqId, "reqId", 0, MAX_INT) }),
  // -> the text is parsed by Unity's CommandParser and reaches only ClassName.CCONIns.Method(args)
  call: (m) => ({ reqId: int(m.reqId, "reqId", 0, MAX_INT), text: str(m.text, "text", 2000, 1) }),
  commands: (m) => ({ reqId: int(m.reqId, "reqId", 0, MAX_INT) }),
  copyFull: (m) => ({ reqId: int(m.reqId, "reqId", 0, MAX_INT), handle: int(m.handle, "handle", 1, MAX_INT) }),
  copyCancel: (m) => ({ reqId: int(m.reqId, "reqId", 0, MAX_INT) }),
  mirror: (m) => ({ enabled: bool(m.enabled, "enabled") }),
  stop: () => ({}),
};

function run(table, ops, msg) {
  try {
    if (!isPlainObject(msg)) fail("message must be a JSON object");
    if (msg.v !== VERSION) fail("v must be " + VERSION);
    if (typeof msg.op !== "string") fail("op must be a string");
    if (!ops.includes(msg.op)) return { ok: false, unknown: true, op: msg.op.slice(0, 40), error: "unknown op" };
    return { ok: true, value: Object.assign({ v: VERSION, op: msg.op }, table[msg.op](msg)) };
  } catch (err) {
    if (err instanceof ProtocolError) return { ok: false, op: typeof msg?.op === "string" ? msg.op.slice(0, 40) : "", error: err.message };
    throw err;
  }
}

/** Validates a parsed Unity -> app message; returns {ok, value} or {ok:false, error, unknown?}. */
function validateInbound(msg) {
  return run(INBOUND, INBOUND_OPS, msg);
}

/** Validates an app -> Unity request built by the renderer. */
function validateOutbound(msg) {
  return run(OUTBOUND, OUTBOUND_OPS, msg);
}

module.exports = { VERSION, MAX_LINE, LEVELS, KINDS, validateInbound, validateOutbound };
