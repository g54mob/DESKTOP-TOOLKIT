// tools/diag-api.js -- diagnose API access in a RUNNING app (started with
// --remote-debugging-port). Attaches to the Instagram <webview>, lists its JS
// worlds (the page's own + the app's isolated agent world) and runs the same
// read-only request (inbox, limit 1) from each, printing status, content type,
// redirect and -- for JSON -- only the top-level keys, never the content.
//   electron.exe tools/diag-api.js [port]   (ELECTRON_RUN_AS_NODE=1, Windows side)

"use strict";

const { Cdp, sleep } = require("./cdp.js");

const port = Number(process.argv[2]) || 9555;
const PROBE = `(async () => {
  const csrf = (document.cookie.match(/(?:^|;\\s*)csrftoken=([^;]+)/) || [])[1] || "";
  const out = { origin: location.origin, href: location.pathname, hasCsrf: !!csrf, hasDsUser: /ds_user_id=/.test(document.cookie), claim: (() => { try { return !!sessionStorage.getItem("www-claim-v2"); } catch (e) { return "blocked"; } })() };
  try {
    const r = await fetch("/api/v1/direct_v2/inbox/?persistentBadging=true&folder=&limit=1&thread_message_limit=1", { credentials: "include", headers: { accept: "application/json", "x-ig-app-id": "936619743392459", "x-asbd-id": "129477", "x-requested-with": "XMLHttpRequest", "x-csrftoken": decodeURIComponent(csrf) } });
    const t = await r.text();
    let keys = null;
    try { keys = Object.keys(JSON.parse(t)); } catch (e) { keys = null; }
    Object.assign(out, { status: r.status, type: r.headers.get("content-type"), url: r.url.replace(/\\?.*$/, "?..."), redirected: r.redirected, len: t.length, jsonKeys: keys, title: keys ? null : ((t.match(/<title[^>]*>([^<]{0,80})/i) || [])[1] || t.slice(0, 40).replace(/[^\\x20-\\x7e]/g, "?")) });
  } catch (err) { out.error = String(err); }
  return out;
})()`;

async function main() {
  const list = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
  const wvT = list.find((t) => t.type === "webview");
  if (!wvT) throw new Error("no webview target");
  const cdp = await new Cdp(wvT.webSocketDebuggerUrl).open();
  const contexts = [];
  cdp.on((m, p) => {
    if (m === "Runtime.executionContextCreated") contexts.push(p.context);
  });
  await cdp.send("Runtime.enable");
  await sleep(500);
  for (const c of contexts) {
    const kind = c.auxData && c.auxData.type;
    if (c.auxData && c.auxData.frameId && kind !== "default" && kind !== "isolated") continue;
    const r = await cdp.send("Runtime.evaluate", { expression: PROBE, contextId: c.id, awaitPromise: true, returnByValue: true });
    console.log("[" + kind + " id=" + c.id + " name=" + JSON.stringify(c.name) + " origin=" + c.origin + "]");
    console.log("  " + JSON.stringify(r.result ? r.result.value : r));
  }
  cdp.close();
}

main().catch((err) => {
  console.error("diag failed:", err.message);
  process.exit(1);
});
