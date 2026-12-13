// lib/headless.js -- the viewer without a window, for agents and scripts.
// Keeps the newest entries per Unity connection, appends every message to a
// JSONL file, and answers one-JSON-line commands on a loopback control port
// (tools/ccon-query.js is the client). Every request to Unity goes through
// lib/protocol.js validateOutbound, exactly like the windowed app.

"use strict";

const fs = require("fs");
const net = require("net");
const path = require("path");
const { validateOutbound } = require("./protocol.js");

const HOST = "127.0.0.1";
const ENTRY_CAP = 20000;
const REQUEST_TIMEOUT_MS = 30000;
const MAX_CONTROL_LINE = 64 * 1024;
const MAX_LIST = 500;
const REPLY_OP = { getProps: "props", invoke: "props", ping: "ack", copy: "copied", stats: "stats", call: "called", commands: "commandList" };

function startHeadless({ server, logPath, controlPort, onQuit, isGui }) {
  const conns = new Map();
  const entries = [];
  const pending = new Map();
  const waiters = new Set();
  // -> in GUI mode the window shares these connections: start far above its reqIds so replies never mix
  let reqSeq = 1000000000;
  let logStream = null;
  if (logPath) {
    fs.mkdirSync(path.dirname(path.resolve(logPath)), { recursive: true });
    logStream = fs.createWriteStream(logPath, { flags: "a" });
  }
  const writeLog = (obj) => logStream && logStream.write(JSON.stringify(Object.assign({ at: new Date().toISOString() }, obj)) + "\n");

  server.on("connect", ({ connId }) => {
    conns.set(connId, { connId, hello: null, connected: true });
    writeLog({ t: "connect", connId });
  });
  server.on("close", ({ connId }) => {
    const c = conns.get(connId);
    if (c) c.connected = false;
    for (const [id, p] of pending) if (p.connId === connId) finish(id, null, "Unity disconnected");
    writeLog({ t: "close", connId });
  });
  server.on("invalid", ({ connId, reason }) => writeLog({ t: "invalid", connId, reason }));
  server.on("message", ({ connId, msg }) => {
    if (msg.op === "hello") {
      conns.set(connId, { connId, hello: msg, connected: true });
      writeLog({ t: "hello", connId, msg });
      return;
    }
    if (msg.op === "log") {
      const e = { connId, entryId: msg.entryId, session: msg.session, time: msg.time, level: msg.level, label: msg.label, thread: msg.thread, text: msg.text, stack: msg.stack, root: msg.root, snap: msg.snap };
      entries.push(e);
      if (entries.length > ENTRY_CAP) entries.splice(0, entries.length - ENTRY_CAP);
      writeLog({ t: "log", connId, msg });
      for (const w of waiters) if (w.test(e)) w.done(e);
      return;
    }
    if (msg.op === "copyProgress" || msg.op === "copyChunk") {
      const job = fullJobs.get(msg.reqId);
      if (job && job.connId === connId) job.take(msg);
      return;
    }
    const p = pending.get(msg.reqId);
    if (p && p.connId === connId && p.expect === msg.op) finish(msg.reqId, msg, null);
  });

  // -> full-depth copy: Unity streams copyProgress + copyChunk lines; join them, or write a file
  const fullJobs = new Map();
  function copyFull(connId, handle, timeoutMs) {
    const reqId = ++reqSeq;
    const checked = validateOutbound({ v: 1, op: "copyFull", reqId, handle });
    if (!checked.ok) return Promise.reject(new Error(checked.error));
    return new Promise((resolve, reject) => {
      const parts = [];
      let stall = null;
      const arm = () => {
        clearTimeout(stall);
        stall = setTimeout(() => {
          fullJobs.delete(reqId);
          server.send(connId, { v: 1, op: "copyCancel", reqId });
          reject(new Error("Unity sent nothing for " + Math.round((timeoutMs || 60000) / 1000) + " s during the full copy"));
        }, timeoutMs || 60000);
      };
      fullJobs.set(reqId, {
        connId,
        take: (msg) => {
          arm();
          if (msg.op !== "copyChunk") return;
          parts[msg.seq] = msg.text;
          if (!msg.last) return;
          clearTimeout(stall);
          fullJobs.delete(reqId);
          if (msg.note === "cancelled" || msg.note === "handle released" || msg.note.startsWith("failed")) reject(new Error("full copy: " + msg.note));
          else resolve({ text: parts.join(""), note: msg.note, objects: msg.objects });
        },
      });
      arm();
      if (!server.send(connId, checked.value)) {
        clearTimeout(stall);
        fullJobs.delete(reqId);
        reject(new Error("send failed"));
      }
    });
  }

  function finish(reqId, msg, error) {
    const p = pending.get(reqId);
    if (!p) return;
    pending.delete(reqId);
    clearTimeout(p.timer);
    if (error) p.reject(new Error(error));
    else p.resolve(msg);
  }

  const isLive = (e) => {
    const c = conns.get(e.connId);
    return !!(c && c.connected && c.hello && c.hello.session === e.session);
  };

  // -> the newest connected Unity, optionally the one whose project path contains `project`
  // -> several Editors at once: never guess -- with more than one live project, --project is required
  function pickConn(project) {
    const live = [...conns.values()].filter((c) => c.connected && c.hello && (!project || c.hello.project.toLowerCase().includes(String(project).toLowerCase())));
    if (!live.length) throw new Error(project ? "no connected Unity whose project contains " + project : "no Unity connected (is Play running with the package installed?)");
    const projects = [...new Set(live.map((c) => c.hello.project))];
    if (projects.length > 1) throw new Error((project ? "--project " + project + " matches " : "") + projects.length + " connected projects: " + projects.join(", ") + " -- add --project <part of the path>");
    return live[live.length - 1];
  }
  const projectOf = (connId) => {
    const c = conns.get(connId);
    return c && c.hello ? c.hello.project : "";
  };

  function request(connId, body, timeoutMs) {
    const reqId = ++reqSeq;
    const checked = validateOutbound(Object.assign({ v: 1, reqId }, body));
    if (!checked.ok) return Promise.reject(new Error(checked.error));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(reqId, null, "Unity did not answer within " + Math.round((timeoutMs || REQUEST_TIMEOUT_MS) / 1000) + " s (main thread not running? Unity objects and getters need it)"), timeoutMs || REQUEST_TIMEOUT_MS);
      pending.set(reqId, { resolve, reject, timer, connId, expect: REPLY_OP[body.op] });
      if (!server.send(connId, checked.value)) finish(reqId, null, "send failed");
    });
  }

  const srcOf = (stack) => {
    const ALL = [...String(stack || "").matchAll(/\(at ([^)<>]+):(\d+)\)/g)].map((m) => m[1] + ":" + m[2]);
    return ALL.find((s) => !s.startsWith("Packages/")) || ALL[0] || "";
  };
  const summarize = (e) => ({
    entryId: e.entryId, project: projectOf(e.connId), label: e.label, level: e.level, time: new Date(e.time).toISOString(), stale: !isLive(e),
    type: e.root.type, preview: e.text !== undefined ? e.text : e.root.preview, handle: e.root.handle, hasChildren: e.root.hasChildren,
    // -> first source in the project's own code (skip Packages/ and "<hash>:0" frames without source)
    src: srcOf(e.stack),
    snap: e.snap,
  });
  const summarizeItem = (it) => ({ name: it.name, kind: it.kind, type: it.type, preview: it.preview, hasChildren: !!(it.child && it.child.hasChildren), error: it.error || undefined, truncated: it.truncated || undefined });

  function findEntry(label, project) {
    // -> match entries by their project path, across every connection of that project
    const want = project ? String(project).toLowerCase() : null;
    // -> "#37" picks entryId 37: one label logged per loop iteration still reaches every iteration
    const byId = /^#(\d+)$/.exec(label);
    const HIT = entries.filter((e) => (byId ? e.entryId === Number(byId[1]) : e.label === label) && (!want || projectOf(e.connId).toLowerCase().includes(want)));
    if (!HIT.length) throw new Error((byId ? "no entry with entryId " + byId[1] : "no entry labelled " + JSON.stringify(label)) + (project ? " in a project containing " + project : ""));
    // -> the same label from two live projects is ambiguous: say so instead of picking one
    const liveProjects = [...new Set(HIT.filter(isLive).map((e) => projectOf(e.connId)))];
    if (liveProjects.length > 1) throw new Error(JSON.stringify(label) + " is logged by " + liveProjects.length + " projects: " + liveProjects.join(", ") + " -- add --project <part of the path>" + (project ? " that matches only one" : ""));
    return HIT[HIT.length - 1];
  }

  // -> one getProps per path step; a step names an item (field, getter result, "[3]", "[0 ... 99]", key)
  async function walk(cmd) {
    const e = findEntry(String(cmd.label || ""), cmd.project);
    if (!isLive(e)) throw new Error("entry " + e.entryId + " is stale: its Unity session ended, so it cannot be expanded");
    if (!e.root.hasChildren || e.root.handle === null) throw new Error(cmd.label + " is a leaf: " + (e.text !== undefined ? e.text : e.root.preview));
    let handle = e.root.handle;
    const trail = [cmd.label];
    for (const step of cmd.path || []) {
      const reply = await request(e.connId, { op: "getProps", handle, count: 1000 }, cmd.timeoutMs);
      if (reply.error) throw new Error(trail.join(" > ") + ": " + reply.error);
      const item = reply.items.find((it) => it.name === String(step));
      if (!item) throw new Error(trail.join(" > ") + " has no item " + JSON.stringify(step) + "; items: " + reply.items.slice(0, 40).map((it) => it.name).join(", "));
      if (item.kind === "getter" && !item.child) throw new Error(step + " is a getter: use invoke " + cmd.label + " " + trail.slice(1).concat([step]).join(" "));
      if (!item.child || !item.child.hasChildren) throw new Error(trail.concat([step]).join(" > ") + " is a leaf: " + item.preview);
      handle = item.child.handle;
      trail.push(String(step));
    }
    return { e, handle, trail };
  }

  async function run(cmd) {
    switch (cmd.cmd) {
      case "status":
        return {
          listening: server.status.listening, port: server.status.port, controlPort, entries: entries.length, log: logPath || null,
          connections: [...conns.values()].map((c) => ({ connId: c.connId, connected: c.connected, project: c.hello && c.hello.project, isEditor: c.hello && c.hello.isEditor, unityVersion: c.hello && c.hello.unityVersion, session: c.hello && c.hello.session, pid: c.hello && c.hello.pid, disabled: !!(c.hello && c.hello.disabled) })),
        };
      case "entries": {
        const last = Math.max(1, Math.min(MAX_LIST, cmd.last | 0 || 50));
        const list = entries.filter((e) => (!cmd.label || e.label === cmd.label || (cmd.contains && e.label.includes(cmd.label))) && (!cmd.level || e.level === cmd.level) && (!cmd.since || e.entryId > cmd.since));
        return { total: list.length, entries: list.slice(-last).map(summarize) };
      }
      case "expand": {
        const { e, handle, trail } = await walk(cmd);
        const body = { op: "getProps", handle, count: Math.max(1, Math.min(1000, cmd.count | 0 || 200)) };
        if (cmd.start) body.start = cmd.start | 0;
        const reply = await request(e.connId, body, cmd.timeoutMs);
        if (reply.error) throw new Error(reply.error);
        return { path: trail, start: reply.start, total: reply.total, items: reply.items.map(summarizeItem) };
      }
      case "invoke": {
        const { e, handle, trail } = await walk(cmd);
        const reply = await request(e.connId, { op: "invoke", handle, member: String(cmd.member || "") }, cmd.timeoutMs);
        if (reply.error) throw new Error(reply.error);
        return { path: trail, item: summarizeItem(reply.items[0]) };
      }
      case "copy": {
        const { e, handle, trail } = await walk(cmd);
        if (!cmd.full) {
          const reply = await request(e.connId, { op: "copy", handle, depth: Math.max(1, Math.min(6, cmd.depth | 0 || 3)) }, cmd.timeoutMs);
          return { path: trail, text: reply.text };
        }
        const full = await copyFull(e.connId, handle, cmd.timeoutMs);
        const summary = { path: trail, full: true, note: full.note, objects: full.objects, chars: full.text.length };
        if (!cmd.out) return Object.assign(summary, { text: full.text });
        // -> big values go to a file; the answer stays small (path, size, the first 400 chars)
        const file = path.resolve(String(cmd.out));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, full.text);
        return Object.assign(summary, { file, head: full.text.slice(0, 400) });
      }
      case "call": {
        const conn = pickConn(cmd.project);
        const text = String(cmd.text || "").trim();
        const before = entries.length ? entries[entries.length - 1].entryId : 0;
        const reply = await request(conn.connId, { op: "call", text }, cmd.timeoutMs);
        // -> Unity sends the result row first, then "called": it is already stored
        const row = [...entries].reverse().find((x) => x.connId === conn.connId && x.label === "> " + text && x.entryId > before);
        return { ok: reply.ok, message: reply.message, result: row ? summarize(row) : null };
      }
      case "commands":
        return { items: (await request(pickConn(cmd.project).connId, { op: "commands" }, cmd.timeoutMs)).items };
      case "stats":
        return await request(pickConn(cmd.project).connId, { op: "stats" }, cmd.timeoutMs);
      case "stop": {
        // -> no reply: Unity sets the flag on its socket thread, even while a loop blocks the main thread
        const conn = pickConn(cmd.project);
        server.send(conn.connId, { v: 1, op: "stop" });
        return { ok: true, project: conn.hello.project, message: "stop requested: loops that check CCON.ShouldStop() end" };
      }
      case "wait": {
        const label = String(cmd.label || "");
        const since = cmd.since | 0;
        const hit = entries.find((e) => e.label === label && e.entryId > since && isLive(e));
        if (hit) return summarize(hit);
        const ms = Math.max(100, Math.min(600000, cmd.timeoutMs | 0 || 30000));
        return await new Promise((resolve, reject) => {
          const w = { test: (e) => e.label === label && e.entryId > since, done: (e) => {
            waiters.delete(w);
            clearTimeout(w.timer);
            resolve(summarize(e));
          } };
          w.timer = setTimeout(() => {
            waiters.delete(w);
            reject(new Error("no entry labelled " + JSON.stringify(label) + " within " + ms + " ms"));
          }, ms);
          waiters.add(w);
        });
      }
      case "quit":
        if (isGui) throw new Error("the GUI viewer is serving this control port: close its window to stop it");
        setTimeout(onQuit, 50);
        return { quitting: true };
      default:
        throw new Error("unknown command " + JSON.stringify(cmd.cmd) + " (status, entries, expand, invoke, copy, call, commands, stats, wait, quit)");
    }
  }

  const control = net.createServer((socket) => {
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buf += chunk;
      if (buf.length > MAX_CONTROL_LINE) return socket.destroy();
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let cmd;
        try {
          cmd = JSON.parse(line);
          if (!cmd || typeof cmd !== "object" || Array.isArray(cmd)) throw new Error("command must be a JSON object");
        } catch (err) {
          socket.write(JSON.stringify({ ok: false, error: "bad command: " + err.message }) + "\n");
          continue;
        }
        run(cmd).then(
          (value) => socket.write(JSON.stringify({ ok: true, value }) + "\n"),
          (err) => socket.write(JSON.stringify({ ok: false, error: err.message }) + "\n")
        );
      }
    });
  });
  control.on("error", (err) => console.error("[ccon] control port " + controlPort + ": " + err.message));
  control.listen(controlPort, HOST, () => console.log("[ccon] " + (isGui ? "GUI" : "headless") + ": Unity port " + server.status.port + ", control port " + controlPort + (logPath ? ", log " + logPath : "")));
  return { stop: () => control.close() };
}

module.exports = { startHeadless };
