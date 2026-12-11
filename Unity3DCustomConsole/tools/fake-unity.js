// tools/fake-unity.js -- a protocol v1 client that pretends to be Unity, for
// testing the app without an Editor (harness phase A, screenshots, demos).
// It keeps a tiny handle table over plain JS "specs" and answers getProps /
// invoke / ping / copy / stats like the C# side does.
//
// CLI demo: node tools/fake-unity.js --port 47321 --count 300
// (run it under Windows node / electron.exe: WSL cannot reach the app's port)

"use strict";

const net = require("net");

let sessionSeq = 0;
const newSession = () => "fake" + Date.now().toString(36) + (++sessionSeq);

// spec: { type, preview, unity?, count?, fields?: () => [[name, value]], getters?: {name: () => value},
//         list?: () => array (index rows), keys?: () => [[keyText, value]], statics?: spec }
// value: a spec, or a JS primitive / null rendered inline.
function leafOf(v) {
  if (v === null || v === undefined) return { type: "object", preview: "null" };
  if (typeof v === "object" && v.leaf) return { type: v.type, preview: v.preview };
  if (typeof v === "string") return { type: "string", preview: JSON.stringify(v) };
  if (typeof v === "boolean") return { type: "bool", preview: String(v) };
  if (typeof v === "number") return { type: Number.isInteger(v) ? "int" : "float", preview: String(v) };
  return null;
}

class FakeUnity {
  constructor(opts) {
    this.port = opts.port;
    this.project = opts.project || "U:/Projects/FakeGame";
    this.pid = opts.pid || 4000 + Math.floor(Math.random() * 50000);
    this.isPlaying = !!opts.isPlaying;
    this.isEditor = opts.isEditor !== false;
    this.platform = opts.platform || "WindowsEditor";
    this.session = opts.session || newSession();
    this.entrySeq = 0;
    this.handleSeq = 0;
    this.handles = new Map();
    this.received = [];
    this.buffer = "";
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.socket = net.createConnection({ host: "127.0.0.1", port: this.port }, () => {
        this.sendHello();
        resolve(this);
      });
      this.socket.on("error", reject);
      this.socket.on("data", (d) => this._data(String(d)));
    });
  }

  close() {
    this.socket.destroy();
  }

  sendRaw(text) {
    this.socket.write(text);
  }

  send(msg) {
    this.socket.write(JSON.stringify(msg) + "\n");
  }

  sendHello() {
    this.send({ v: 1, op: "hello", session: this.session, project: this.project, unityVersion: "6000.6.3f1", platform: this.platform, isEditor: this.isEditor, pid: this.pid, isPlaying: !!this.isPlaying, ...(this.isDisabled ? { disabled: true } : {}) });
  }

  newSession() {
    this.session = newSession();
    this.handles.clear();
    this.sendHello();
  }

  // -> one handle per spec object, like the C# per-entry dedupe, so cycles show "same as"
  _reg(spec) {
    if (!this.specHandle) this.specHandle = new Map();
    if (this.specHandle.has(spec) && this.handles.has(this.specHandle.get(spec))) return this.specHandle.get(spec);
    const handle = ++this.handleSeq;
    this.handles.set(handle, spec);
    this.specHandle.set(spec, handle);
    return handle;
  }

  _obj(spec) {
    const hasChildren = !!(spec.fields || spec.getters || spec.list || spec.keys || spec.statics);
    const o = { handle: hasChildren ? this._reg(spec) : null, type: spec.type, preview: spec.preview, hasChildren };
    if (spec.count !== undefined) o.count = spec.count;
    if (spec.unity) o.unity = true;
    return o;
  }

  _item(name, kind, value) {
    const leaf = leafOf(value);
    if (leaf) return { name, kind, type: leaf.type, preview: leaf.preview, child: null };
    if (value.getterOnly) return { name, kind: "getter", type: value.type, preview: "(...)", child: null };
    return { name, kind, type: value.type, preview: value.preview, child: this._obj(value) };
  }

  /** Logs a value (spec or primitive) with label; returns the entry id. */
  log(value, label, level, stack, snap) {
    const entryId = ++this.entrySeq;
    const leaf = leafOf(value);
    const msg = {
      v: 1, op: "log", session: this.session, entryId, time: Date.now(), level: level || "log", label: label || "",
      stack: stack === undefined ? "Demo.Spawner:Update () (at Assets/Scripts/Spawner.cs:" + (40 + (entryId % 30)) + ")\nUnityEngine.PlayerLoop:Tick ()\n" : stack,
      thread: 1, root: leaf ? Object.assign({ handle: null, hasChildren: false }, leaf) : this._obj(value),
    };
    if (typeof value === "string") msg.text = value;
    if (snap) msg.snap = snap;
    this.send(msg);
    return entryId;
  }

  _items(spec, start, count) {
    const out = [];
    if (spec.fields) for (const [n, v] of spec.fields()) out.push(this._item(n, "field", v));
    if (spec.getters) for (const n of Object.keys(spec.getters)) out.push({ name: n, kind: "getter", type: spec.getterTypes ? spec.getterTypes[n] : "object", preview: "(...)", child: null });
    if (spec.keys) for (const [k, v] of spec.keys()) out.push(this._item(k, "key", v));
    if (spec.list) {
      const arr = spec.list();
      const from = spec.from || 0;
      const n = spec.len !== undefined ? spec.len : arr.length;
      if (n <= 100) for (let i = from; i < from + n; i++) out.push(this._item("[" + i + "]", "index", arr[i]));
      else {
        let size = 100;
        while (Math.ceil(n / size) > 100) size *= 100;
        for (let off = 0; off < n; off += size) {
          const s = from + off;
          const c = Math.min(size, n - off);
          out.push({ name: "[" + s + " ... " + (s + c - 1) + "]", kind: "chunk", type: "", preview: "", child: this._obj({ type: "", preview: "", list: spec.list, from: s, len: c, count: c }) });
        }
      }
    }
    if (spec.statics) out.push({ name: "[static]", kind: "statics", type: spec.type, preview: "", child: this._obj(spec.statics) });
    return { total: out.length, items: out.slice(start || 0, (start || 0) + (count || 1000)) };
  }

  _data(text) {
    this.buffer += text;
    let nl;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (!line.trim()) continue;
      const req = JSON.parse(line);
      this.received.push(req);
      this._answer(req);
    }
  }

  _answer(req) {
    const spec = this.handles.get(req.handle);
    const base = { v: 1, reqId: req.reqId, handle: req.handle || 0 };
    if (req.op === "getProps") {
      if (!spec) return this.send(Object.assign(base, { op: "props", start: 0, total: 0, items: [], error: "handle " + req.handle + " was released" }));
      const r = this._items(spec, req.start, req.count);
      return this.send(Object.assign(base, { op: "props", start: req.start || 0, total: r.total, items: r.items }));
    }
    if (req.op === "invoke") {
      const fn = spec && spec.getters && spec.getters[req.member];
      if (!fn) return this.send(Object.assign(base, { op: "props", start: 0, total: 1, items: [{ name: req.member, kind: "getter", type: "", preview: "no getter", child: null, error: "no getter named " + req.member }] }));
      let item;
      try {
        item = this._item(req.member, "getter", fn());
      } catch (err) {
        item = { name: req.member, kind: "getter", type: "", preview: err.message, child: null, error: err.message };
      }
      return this.send(Object.assign(base, { op: "props", start: 0, total: 1, items: [item] }));
    }
    if (req.op === "ping") return this.send(Object.assign(base, { op: "ack", ok: !!(spec && spec.unity), message: spec && spec.unity ? "selected " + spec.preview : "not a UnityEngine.Object" }));
    // -> full copy: progress, then the text in chunks every 40 ms (slow enough to test Cancel)
    if (req.op === "copyCancel") {
      this.copyCancelled = req.reqId;
      return;
    }
    if (req.op === "copyFull") {
      const body = JSON.stringify({ type: spec ? spec.type : "released", preview: spec ? spec.preview : "", BULK: Array.from({ length: 60000 }, (_, i) => i) }, null, 2);
      const size = 128 * 1024;
      const chunks = Math.max(1, Math.ceil(body.length / size));
      this.send({ v: 1, op: "copyProgress", reqId: req.reqId, phase: "scan", done: 1, total: 0 });
      this.send({ v: 1, op: "copyProgress", reqId: req.reqId, phase: "write", done: 1, total: 1 });
      let seq = 0;
      const next = () => {
        if (this.copyCancelled === req.reqId) return this.send({ v: 1, op: "copyChunk", reqId: req.reqId, seq, text: "", last: true, note: "cancelled", objects: 1, chars: body.length });
        const last = seq === chunks - 1;
        this.send({ v: 1, op: "copyChunk", reqId: req.reqId, seq, text: body.slice(seq * size, (seq + 1) * size), last, note: "complete", objects: 2, chars: body.length });
        if (!last) {
          seq += 1;
          setTimeout(next, 40);
        }
      };
      setTimeout(next, 40);
      return;
    }
    if (req.op === "copy") return this.send(Object.assign(base, { op: "copied", text: JSON.stringify({ type: spec ? spec.type : "released", preview: spec ? spec.preview : "" }, null, 2) }));
    if (req.op === "stats") return this.send({ v: 1, op: "stats", reqId: req.reqId, session: this.session, handles: this.handles.size, entries: this.entrySeq, managedBytes: 1234567 });
    // -> two fake Game.CCONIns methods, mirroring how Unity answers: a result log row, then "called"
    if (req.op === "commands") return this.send({ v: 1, op: "commandList", reqId: req.reqId, items: [
      { name: "Game.CCONIns.Add", signature: "Game.CCONIns.Add(int a, int b) -> int", help: "" },
      { name: "Game.CCONIns.Hello", signature: "Game.CCONIns.Hello() -> string", help: "" },
    ] });
    if (req.op === "call") {
      const m = /^\s*([\w.]+)\s*(?:\((.*)\))?\s*;?\s*$/.exec(req.text) || [];
      const args = (m[2] || "").split(",").map((x) => x.trim()).filter(Boolean).map(Number);
      const label = "> " + req.text.trim();
      if (m[1] === "Game.CCONIns.Hello") this.log("Hello from Unity!", label);
      else if (m[1] === "Game.CCONIns.Add" && args.length === 2) this.log({ type: "int", preview: String(args[0] + args[1]), leaf: true }, label);
      else {
        const message = "MissingMethodException: no command named " + (m[1] || req.text);
        this.log(message, label, "error");
        return this.send({ v: 1, op: "called", reqId: req.reqId, ok: false, message });
      }
      return this.send({ v: 1, op: "called", reqId: req.reqId, ok: true, message: "ran " + m[1] });
    }
  }
}

// -- Sample object graph (the shapes the screenshots and harness use) -------------
function sampleSpecs() {
  const nodes = [];
  for (let i = 0; i < 6; i++) nodes.push({ type: "Node", preview: "", fields: null });
  nodes.forEach((n, i) => {
    n.preview = "Node {c: '" + ".#ES"[i % 4] + "', pos: (" + i + ", 1), NEIGHBOUR: List<Node>(2)}";
    n.fields = () => [
      ["c", ".#ES"[i % 4]],
      ["pos", { type: "v2", preview: "(" + i + ", 1)", fields: () => [["x", i], ["y", 1]] }],
      ["NEIGHBOUR", { type: "List<Node>", preview: "List<Node>(2)", count: 2, list: () => [nodes[(i + 1) % 6], nodes[(i + 5) % 6]] }],
    ];
  });
  const board = {
    type: "Board<Node>",
    preview: "Board<Node> {w: 14, h: 9, m: (0, 0), M: (13, 8), ...}",
    fields: () => [["w", 14], ["h", 9], ["m", { type: "v2", preview: "(0, 0)", fields: () => [["x", 0], ["y", 0]] }], ["B_flat", { type: "Node[]", preview: "Node[6]", count: 6, list: () => nodes }], ["B_cache", null]],
  };
  // -> a million "elements" without a million-element array: index i reads as i
  const big = { type: "List<int>", preview: "List<int>(1000000)", count: 1000000, list: () => new Proxy({ length: 1000000 }, { get: (t, k) => (k === "length" ? 1000000 : Number(k)) }) };
  const transform = {
    type: "Transform", preview: "CCON_Cube (UnityEngine.Transform)", unity: true,
    fields: () => [["m_CachedPtr", "0x1f2a8c40"]],
    getters: { position: () => ({ type: "Vector3", preview: "(1.50, 0.00, -2.25)", fields: () => [["x", { leaf: true, type: "float", preview: "1.5" }], ["y", { leaf: true, type: "float", preview: "0" }], ["z", { leaf: true, type: "float", preview: "-2.25" }]] }), childCount: () => 0, name: () => "CCON_Cube" },
    getterTypes: { position: "Vector3", childCount: "int", name: "string" },
  };
  const thrower = { type: "Thrower", preview: "Thrower {calls: 0}", fields: () => [["calls", 0]], getters: { Boom: () => { throw new Error("InvalidOperationException: boom"); } }, getterTypes: { Boom: "int" } };
  const dict = {
    type: "Dictionary<string, List<int[]>>", preview: "Dictionary<string, List<int[]>>(2)", count: 2,
    keys: () => [["\"alpha\"", { type: "List<int[]>", preview: "List<int[]>(2)", count: 2, list: () => [{ type: "int[]", preview: "int[2]", count: 2, list: () => [1, 2] }, { type: "int[]", preview: "int[1]", count: 1, list: () => [3] }] }], ["\"beta\"", { type: "List<int[]>", preview: "List<int[]>(0)", count: 0 }]],
  };
  const statics = { type: "GameConfig", preview: "GameConfig {difficulty: 2, ...}", fields: () => [["difficulty", 2], ["playerName", "Ada"]], statics: { type: "", preview: "static members of GameConfig", fields: () => [["instanceCount", 42]], getters: { Version: () => "1.4.2" }, getterTypes: { Version: "string" } } };
  return { board, nodes, big, transform, thrower, dict, statics };
}

async function main() {
  const arg = (n, d) => {
    const hit = process.argv.find((a) => a.startsWith("--" + n + "="));
    const i = process.argv.indexOf("--" + n);
    return hit ? hit.split("=")[1] : i > 0 ? process.argv[i + 1] : d;
  };
  const fake = await new FakeUnity({ port: parseInt(arg("port", "47321"), 10), project: arg("project", "U:/Projects/FakeGame") }).connect();
  const s = sampleSpecs();
  fake.log("Fake Unity connected", "Debug.Log", "log", "");
  fake.log(s.board, "day06.board");
  fake.log(s.big, "list1m");
  fake.log(s.transform, "transform");
  fake.log(s.thrower, "throwing", "warn");
  fake.log(s.dict, "dict");
  fake.log(s.statics, "statics");
  const n = parseInt(arg("count", "100"), 10);
  for (let i = 0; i < n; i++) fake.log("frame " + i + " tick", "Debug.Log", i % 17 === 0 ? "warn" : i % 29 === 0 ? "error" : "log", "");
  console.log("fake-unity: sent " + (n + 7) + " entries to port " + fake.port + "; Ctrl+C to quit");
}

if (require.main === module) main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});

module.exports = { FakeUnity, sampleSpecs };
