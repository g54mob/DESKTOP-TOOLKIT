'use strict';
const { spawn, spawnSync } = require('child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function killTree(pid) {
  try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) {}
}

async function targetList(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  return res.json();
}

async function browserWs(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`);
  return (await res.json()).webSocketDebuggerUrl;
}

async function waitForTargets(port, predicate, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = (await targetList(port)).filter((t) => t.type === 'page');
      if (predicate(targets)) return targets;
    } catch (_) {}
    await sleep(250);
  }
  throw new Error('timed out waiting for targets on port ' + port);
}

class Cdp {
  static async open(wsUrl) {
    const c = new Cdp();
    c.ws = new WebSocket(wsUrl);
    c.id = 0;
    c.pending = new Map();
    c.handlers = new Map();
    await new Promise((resolve, reject) => {
      c.ws.onopen = resolve;
      c.ws.onerror = (e) => reject(new Error('ws error ' + (e && e.message)));
    });
    c.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id !== undefined && c.pending.has(msg.id)) {
        const { resolve, reject } = c.pending.get(msg.id);
        c.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of c.handlers.get(msg.method) || []) fn(msg.params);
      }
    };
    return c;
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  async eval(expression, awaitPromise = false) {
    const r = await this.send('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise,
    });
    if (r.exceptionDetails) {
      throw new Error('page eval failed: ' + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails));
    }
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

module.exports = { Cdp, killTree, sleep, targetList, browserWs, waitForTargets };
