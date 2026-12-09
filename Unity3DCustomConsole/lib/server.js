// lib/server.js -- the TCP server Unity connects to. Unity's Mono cannot host
// a WebSocket server, so the Electron main process listens (127.0.0.1 only)
// and each Unity instance is a client. One UTF-8 JSON object per line; a line
// longer than MAX_LINE is dropped whole (up to its newline) and reported, and
// every parsed line goes through lib/protocol.js before anyone sees it.

"use strict";

const net = require("net");
const { EventEmitter } = require("events");
const { MAX_LINE, validateInbound } = require("./protocol.js");

const HOST = "127.0.0.1";
const MAX_CONNECTIONS = 16;

class CconServer extends EventEmitter {
  constructor() {
    super();
    this.server = null;
    this.port = 0;
    this.conns = new Map();
    this.nextId = 1;
    this.status = { listening: false, port: 0, host: HOST, error: null };
  }

  /** Listens on 127.0.0.1:port; resolves with the status (error set on failure). */
  start(port) {
    return this.stop().then(
      () =>
        new Promise((resolve) => {
          const server = net.createServer((socket) => this._accept(socket));
          server.maxConnections = MAX_CONNECTIONS;
          server.once("error", (err) => {
            this.status = { listening: false, port, host: HOST, error: err.code || err.message };
            this.server = null;
            resolve(this.status);
          });
          server.listen(port, HOST, () => {
            this.server = server;
            this.port = port;
            this.status = { listening: true, port, host: HOST, error: null };
            resolve(this.status);
          });
        })
    );
  }

  /** Closes the listener and every connection. */
  stop() {
    for (const conn of this.conns.values()) conn.socket.destroy();
    this.conns.clear();
    if (!this.server) return Promise.resolve();
    const server = this.server;
    this.server = null;
    this.status = { listening: false, port: this.port, host: HOST, error: null };
    return new Promise((resolve) => server.close(() => resolve()));
  }

  /** Writes one validated request object to a connection. */
  send(connId, msg) {
    const conn = this.conns.get(connId);
    if (!conn || conn.socket.destroyed) return false;
    const line = JSON.stringify(msg) + "\n";
    if (line.length > MAX_LINE) return false;
    conn.socket.write(line);
    return true;
  }

  _accept(socket) {
    if (this.conns.size >= MAX_CONNECTIONS) {
      socket.destroy();
      return;
    }
    const connId = this.nextId++;
    const conn = { socket, chunks: [], size: 0, discarding: false };
    this.conns.set(connId, conn);
    socket.setNoDelay(true);
    socket.on("data", (buf) => this._data(connId, conn, buf));
    socket.on("error", () => {});
    socket.on("close", () => {
      this.conns.delete(connId);
      this.emit("close", { connId });
    });
    this.emit("connect", { connId, remote: socket.remoteAddress });
  }

  _data(connId, conn, buf) {
    let start = 0;
    let nl = buf.indexOf(10, start);
    while (nl !== -1) {
      const piece = buf.subarray(start, nl);
      if (!conn.discarding) {
        if (conn.size + piece.length > MAX_LINE) {
          this.emit("invalid", { connId, reason: "line longer than 1 MB dropped" });
        } else {
          const line = (conn.chunks.length ? Buffer.concat([...conn.chunks, piece]) : piece).toString("utf8");
          this._line(connId, line);
        }
      }
      conn.chunks = [];
      conn.size = 0;
      conn.discarding = false;
      start = nl + 1;
      nl = buf.indexOf(10, start);
    }
    if (start >= buf.length || conn.discarding) return;
    const rest = buf.subarray(start);
    if (conn.size + rest.length > MAX_LINE) {
      // -> keep nothing of an oversized line; skip bytes until its newline arrives
      conn.discarding = true;
      conn.chunks = [];
      conn.size = 0;
      this.emit("invalid", { connId, reason: "line longer than 1 MB dropped" });
      return;
    }
    conn.chunks.push(Buffer.from(rest));
    conn.size += rest.length;
  }

  _line(connId, line) {
    if (!line.trim()) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      this.emit("invalid", { connId, reason: "bad JSON: " + err.message.slice(0, 120) });
      return;
    }
    const result = validateInbound(parsed);
    if (!result.ok) {
      this.emit("invalid", { connId, reason: (result.unknown ? "unknown op " : "invalid " + result.op + ": ") + (result.unknown ? result.op : result.error) });
      return;
    }
    this.emit("message", { connId, msg: result.value });
  }
}

module.exports = { CconServer, HOST };
