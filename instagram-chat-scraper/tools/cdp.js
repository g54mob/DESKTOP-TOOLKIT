// tools/cdp.js -- shared by harness.js, probe.js and the diag-*.js tools. Launches the app on its
// own temp profile and data dir, attaches over the Chrome DevTools Protocol
// and collects console errors. Must run on the WINDOWS side (from WSL the
// app's 127.0.0.1 is unreachable):
//   ELECTRON_RUN_AS_NODE=1 WSLENV=ELECTRON_RUN_AS_NODE node_modules/electron/dist/electron.exe tools/<script>.js

"use strict";

const { spawn, execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const APP_DIR = path.resolve(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tempDir(tag) {
  const dir = path.join(os.tmpdir(), "igcs-" + tag + "-" + process.pid + "-" + Date.now());
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

async function getJson(url) {
  const res = await fetch(url);
  return res.json();
}

class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.waiting = new Map();
    this.listeners = [];
  }

  open() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.onopen = () => resolve(this);
      this.ws.onerror = (e) => reject(new Error("CDP socket error " + (e.message || "")));
      this.ws.onmessage = (ev) => {
        const msg = JSON.parse(ev.data);
        if (msg.id && this.waiting.has(msg.id)) {
          const w = this.waiting.get(msg.id);
          this.waiting.delete(msg.id);
          clearTimeout(w.timer);
          if (msg.error) w.reject(new Error(msg.error.message));
          else w.resolve(msg.result);
        } else if (msg.method) {
          for (const l of this.listeners) l(msg.method, msg.params);
        }
      };
    });
  }

  send(method, params, timeoutMs) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error("CDP timeout: " + method));
      }, timeoutMs || 180000);
      this.waiting.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }

  on(fn) {
    this.listeners.push(fn);
  }

  /** Evaluates an expression in the page (promises awaited) and returns its JSON value. */
  async eval(expr, timeoutMs) {
    const r = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, timeoutMs);
    if (r.exceptionDetails) throw new Error("page threw: " + (r.exceptionDetails.exception ? r.exceptionDetails.exception.description : r.exceptionDetails.text));
    return r.result.value;
  }

  close() {
    try {
      this.ws.close();
    } catch (err) {
      // already closed
    }
  }
}

/** Launches the app; resolves {proc, cdp, errors, dataDir} once the page answers. */
async function launchApp(opts) {
  const cdpPort = opts.cdpPort;
  const profile = tempDir("profile");
  const dataDir = opts.dataDir || tempDir("data");
  const env = Object.assign({}, process.env);
  delete env.ELECTRON_RUN_AS_NODE;
  const exe = path.join(APP_DIR, "node_modules", "electron", "dist", "electron.exe");
  const args = [APP_DIR, "--remote-debugging-port=" + cdpPort, "--user-data-dir=" + profile, "--igcs-data=" + dataDir];
  if (opts.width && opts.height) args.push("--igcs-size=" + opts.width + "x" + opts.height);
  for (const a of opts.extraArgs || []) args.push(a);
  const proc = spawn(exe, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  const output = [];
  proc.stdout.on("data", (d) => output.push(String(d)));
  proc.stderr.on("data", (d) => output.push(String(d)));
  let page = null;
  for (let i = 0; i < 100 && !page; i++) {
    await sleep(200);
    try {
      page = (await getJson("http://127.0.0.1:" + cdpPort + "/json/list")).find((t) => t.type === "page" && /index\.html/.test(t.url));
    } catch (err) {
      // not up yet
    }
  }
  if (!page) {
    kill(proc);
    throw new Error("app did not start; output:\n" + output.join(""));
  }
  try {
    return await attach(proc, page, cdpPort, opts, dataDir, profile, output);
  } catch (err) {
    kill(proc);
    throw err;
  }
}

async function attach(proc, page, cdpPort, opts, dataDir, profile, output) {
  const cdp = await new Cdp(page.webSocketDebuggerUrl).open();
  cdp.targetId = page.id;
  cdp.cdpPort = cdpPort;
  const errors = [];
  cdp.on((method, params) => {
    if (method === "Runtime.exceptionThrown") errors.push("exception: " + (params.exceptionDetails.exception ? params.exceptionDetails.exception.description : params.exceptionDetails.text));
    if (method === "Runtime.consoleAPICalled" && (params.type === "error" || params.type === "assert")) errors.push("console." + params.type + ": " + params.args.map((a) => a.value || a.description).join(" "));
    if (method === "Log.entryAdded" && params.entry.level === "error") errors.push("log: " + params.entry.text);
  });
  await cdp.send("Runtime.enable");
  await cdp.send("Log.enable");
  await cdp.send("Page.enable");
  for (let i = 0; i < 50; i++) {
    if (await cdp.eval("!!window.__igcs && window.__igcs.ready && document.readyState === 'complete'")) break;
    await sleep(100);
  }
  return { proc, cdp, errors, dataDir, profile, output };
}

// Electron's CDP has no Browser.setWindowBounds: the real window size comes from
// --igcs-size at launch, and other display scales (125 %, 150 %) are emulated.
async function setScale(cdp, width, height, deviceScaleFactor) {
  if (!deviceScaleFactor || deviceScaleFactor === 1) await cdp.send("Emulation.clearDeviceMetricsOverride");
  else await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile: false });
  await sleep(250);
}

async function screenshot(cdp, file) {
  const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(data, "base64"));
}

async function click(cdp, x, y, button) {
  const b = button || "left";
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: b, clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: b, clickCount: 1 });
}

async function hover(cdp, x, y) {
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
}

function kill(proc) {
  try {
    execFileSync("taskkill", ["/F", "/T", "/PID", String(proc.pid)], { stdio: "ignore" });
  } catch (err) {
    // already gone
  }
}

module.exports = { APP_DIR, sleep, tempDir, launchApp, setScale, screenshot, click, hover, kill, Cdp };
