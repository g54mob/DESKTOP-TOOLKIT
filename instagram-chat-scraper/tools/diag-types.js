// tools/diag-types.js -- inventory of DM message node SHAPES (no values) from
// the GraphQL responses the running app's webview already received: for each
// content_type / content.__typename, how often it occurs and the key tree of
// one example. Also prints the relay-provider variable values and `first`.
//   electron.exe tools/diag-types.js [port] [scrolls]
"use strict";
const { Cdp, sleep } = require("./cdp.js");
const port = Number(process.argv[2]) || 9555;
const scrolls = Number(process.argv[3]) || 2;
function shape(v, d) {
  if (d > 6) return "...";
  if (v === null) return "null";
  if (Array.isArray(v)) return v.length ? "[" + v.length + "] " + shape(v[0], d + 1) : "[0]";
  if (typeof v === "object") return "{" + Object.keys(v).map((k) => k + ": " + shape(v[k], d + 1)).join(", ") + "}";
  if (typeof v === "string") return /^\d{6,}$/.test(v) ? "id" + v.length : /^https?:/.test(v) ? "url" : "str" + v.length;
  return typeof v;
}
(async () => {
  const list = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
  const cdp = await new Cdp(list.find((t) => t.type === "webview").webSocketDebuggerUrl).open();
  const hits = [];
  cdp.on((m, p) => {
    if (m === "Network.requestWillBeSent" && /graphql/.test(p.request.url)) {
      const q = new URLSearchParams(p.request.postData || "");
      hits.push({ id: p.requestId, op: q.get("fb_api_req_friendly_name"), vars: q.get("variables"), done: false });
    }
    if (m === "Network.loadingFinished") { const h = hits.find((x) => x.id === p.requestId); if (h) h.done = true; }
  });
  await cdp.send("Network.enable", { maxPostDataSize: 65536 });
  await cdp.send("Runtime.enable");
  await cdp.send("Page.enable");
  const ev = async (expr) => (await cdp.send("Runtime.evaluate", { expression: expr, returnByValue: true }, 20000)).result.value;
  await cdp.send("Page.navigate", { url: "https://www.instagram.com/direct/inbox/" });
  await sleep(7000);
  const inbox = hits.find((h) => h.op === "PolarisDirectInboxQuery" && h.done);
  if (!inbox) throw new Error("inbox query not seen");
  const ib = await cdp.send("Network.getResponseBody", { requestId: inbox.id });
  const ibText = ib.base64Encoded ? Buffer.from(ib.body, "base64").toString("utf8") : ib.body;
  const edgesI = JSON.parse(ibText.replace(/^for \(;;\);/, "").split(/\r?\n/)[0]).data.get_slide_mailbox_for_iris_subscription.threads_by_folder.edges;
  const pick = edgesI.map((e) => e.node.as_ig_direct_thread).sort((a, b) => b.slide_messages.edges.length - a.slide_messages.edges.length)[0];
  await cdp.send("Page.navigate", { url: "https://www.instagram.com/direct/t/" + pick.thread_key + "/" });
  await sleep(6000);
  for (let i = 0; i < scrolls; i++) {
    const r = await ev(`(() => { const els = [...document.querySelectorAll("div")].filter((e) => /(auto|scroll)/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight + 50 && e.getBoundingClientRect().left > 300); els.sort((a, b) => b.scrollHeight - a.scrollHeight); const b = els[0] && els[0].getBoundingClientRect(); return b ? { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) } : null; })()`);
    if (r) for (let k = 0; k < 6; k++) { await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: r.x, y: r.y, deltaX: 0, deltaY: -1200 }); await sleep(120); }
    await sleep(2500);
  }
  const types = new Map();
  const tops = new Map();
  for (const h of hits.filter((x) => x.done && /IGDThreadDetailQuery|IGDMessageListOffMsysQuery/.test(x.op))) {
    let r;
    try { r = await cdp.send("Network.getResponseBody", { requestId: h.id }); } catch (e) { continue; }
    const text = r.base64Encoded ? Buffer.from(r.body, "base64").toString("utf8") : r.body;
    const json = JSON.parse(text.replace(/^for \(;;\);/, "").split(/\r?\n/)[0]);
    if (!tops.has(h.op)) {
      const v = JSON.parse(h.vars);
      for (const k of Object.keys(v)) if (/^\d{6,}$/.test(String(v[k])) || (typeof v[k] === "string" && v[k].length > 40)) v[k] = "<redacted>";
      tops.set(h.op, { vars: v, dataPath: shape(json.data, 0).slice(0, 300) });
    }
    const edges = [];
    JSON.stringify(json, (k, val) => { if (k === "edges" && Array.isArray(val) && val[0] && val[0].node && val[0].node.message_id) edges.push(...val); return val; });
    for (const e of edges) {
      const n = e.node;
      const key = n.content_type + " / " + (n.content && n.content.__typename);
      const t = types.get(key) || { n: 0, ex: null, react: null, reply: null, flags: new Set() };
      t.n++;
      if (!t.ex) t.ex = shape(n.content, 0);
      if (n.msg_reactions && n.msg_reactions.length && !t.react) t.react = shape(n.msg_reactions, 0);
      if (n.reactions && n.reactions.length && !t.react) t.react = "reactions: " + shape(n.reactions, 0);
      if (n.replied_to_message && !t.reply) t.reply = shape(n.replied_to_message, 0);
      if (n.text_body) t.flags.add("text_body");
      if (n.is_unsent || n.tombstone_reason) t.flags.add("tombstone");
      types.set(key, t);
    }
  }
  for (const [op, t] of tops) console.log("OP " + op + "\n  vars: " + JSON.stringify(t.vars) + "\n  data: " + t.dataPath);
  for (const [k, t] of types) {
    console.log("\nTYPE " + k + "  x" + t.n + "  flags=" + [...t.flags].join(","));
    console.log("  content: " + t.ex.slice(0, 1500));
    if (t.react) console.log("  reactions: " + t.react.slice(0, 500));
    if (t.reply) console.log("  reply: " + t.reply.slice(0, 500));
  }
  cdp.close();
})().catch((e) => { console.error(e); process.exit(1); });
