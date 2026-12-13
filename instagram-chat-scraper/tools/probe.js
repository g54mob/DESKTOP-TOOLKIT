// tools/probe.js -- attach to an ALREADY RUNNING copy of the app (started with
// --remote-debugging-port=<port>) and report on it without touching its data:
//   electron.exe tools/probe.js [port] [--shot file.png] [--eval "expr"] [--watch seconds]
// Prints the renderer's window.__igcs.snapshot(), any console errors seen
// while attached, and optionally a screenshot of the window (the webview is
// composited into it). Run on the Windows side with ELECTRON_RUN_AS_NODE=1.

"use strict";

const fs = require("fs");
const path = require("path");
const { Cdp, sleep } = require("./cdp.js");

const args = process.argv.slice(2);
const port = Number(args.find((a) => /^\d+$/.test(a))) || 9555;
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};

async function main() {
  const list = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
  const page = list.find((t) => t.type === "page" && /index\.html/.test(t.url));
  if (!page) throw new Error("app page not found; targets: " + list.map((t) => t.type + " " + t.url).join(" | "));
  const cdp = await new Cdp(page.webSocketDebuggerUrl).open();
  const errors = [];
  cdp.on((method, params) => {
    if (method === "Runtime.exceptionThrown") errors.push("exception: " + (params.exceptionDetails.exception ? params.exceptionDetails.exception.description : params.exceptionDetails.text));
    if (method === "Runtime.consoleAPICalled" && (params.type === "error" || params.type === "warning")) errors.push("console." + params.type + ": " + params.args.map((a) => a.value || a.description).join(" "));
  });
  await cdp.send("Runtime.enable");
  const watch = Number(opt("--watch")) || 0;
  const t0 = Date.now();
  do {
    const snap = await cdp.eval("window.__igcs ? window.__igcs.snapshot() : null");
    console.log(JSON.stringify(snap, null, 1));
    if (watch) await sleep(5000);
  } while (watch && Date.now() - t0 < watch * 1000);
  const expr = opt("--eval");
  if (expr) console.log("eval:", JSON.stringify(await cdp.eval(expr), null, 1));
  const shot = opt("--shot");
  if (shot) {
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(path.dirname(path.resolve(shot)), { recursive: true });
    fs.writeFileSync(shot, Buffer.from(data, "base64"));
    console.log("screenshot:", shot);
  }
  console.log("targets:", list.map((t) => t.type + " " + t.url.slice(0, 80)).join(" | "));
  console.log(errors.length ? "errors:\n  " + errors.join("\n  ") : "errors: none");
  cdp.close();
}

main().catch((err) => {
  console.error("probe failed:", err.message);
  process.exit(1);
});
