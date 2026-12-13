// tools/diag-scroll.js -- open the most recent DM thread in the running app's
// webview, scroll its message list up a few times, and print the SHAPE of the
// GraphQL operations that fired (values redacted, via diag-gql's printer).
//   electron.exe tools/diag-scroll.js [port] [scrolls]
"use strict";
const { Cdp, sleep } = require("./cdp.js");
const port = Number(process.argv[2]) || 9555;
const scrolls = Number(process.argv[3]) || 6;
function shape(v, d) {
  if (d > 8) return "...";
  if (v === null) return "null";
  if (Array.isArray(v)) return v.length ? "[" + v.length + "] " + shape(v[0], d + 1) : "[0]";
  if (typeof v === "object") return "{" + Object.keys(v).slice(0, 30).map((k) => k + ": " + shape(v[k], d + 1)).join(", ") + "}";
  if (typeof v === "string") return /^\d{6,}$/.test(v) ? "id" + v.length : "str" + v.length;
  return typeof v;
}
(async () => {
  const list = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
  const cdp = await new Cdp(list.find((t) => t.type === "webview").webSocketDebuggerUrl).open();
  const hits = [];
  cdp.on((m, p) => {
    if (m === "Network.requestWillBeSent" && /graphql/.test(p.request.url)) {
      const q = new URLSearchParams(p.request.postData || "");
      let vars = null;
      try { vars = JSON.parse(q.get("variables") || "null"); } catch (e) {}
      hits.push({ id: p.requestId, op: q.get("fb_api_req_friendly_name"), doc: q.get("doc_id"), vars, headers: Object.keys(p.request.headers || {}), done: false });
    }
    if (m === "Network.loadingFinished") { const h = hits.find((x) => x.id === p.requestId); if (h) h.done = true; }
  });
  await cdp.send("Network.enable", { maxPostDataSize: 65536 });
  await cdp.send("Runtime.enable");
  const ev = async (expr) => (await cdp.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true })).result.value;
  await cdp.send("Page.enable");
  await cdp.send("Page.navigate", { url: "https://www.instagram.com/direct/inbox/" });
  await sleep(7000);
  const inbox = hits.find((h) => h.op === "PolarisDirectInboxQuery" && h.done);
  let key = null;
  if (inbox) {
    const r = await cdp.send("Network.getResponseBody", { requestId: inbox.id });
    const text = r.base64Encoded ? Buffer.from(r.body, "base64").toString("utf8") : r.body;
    const edges = JSON.parse(text.replace(/^for \(;;\);/, "").split(/\r?\n/)[0]).data.get_slide_mailbox_for_iris_subscription.threads_by_folder.edges;
    const pick = edges.map((e) => e.node.as_ig_direct_thread).sort((a, b) => b.slide_messages.edges.length - a.slide_messages.edges.length)[0];
    key = pick.thread_key;
    console.log("threads:", edges.length, "picked one with", pick.slide_messages.edges.length, "preview msgs; ids:", ["id", "thread_key", "thread_fbid", "thread_id"].map((k) => k + "=" + String(pick[k]).length + "d").join(" "));
  }
  hits.length = 0;
  if (key) await cdp.send("Page.navigate", { url: "https://www.instagram.com/direct/t/" + key + "/" });
  await sleep(5000);
  console.log("url now:", (await ev("location.pathname")).replace(/\d{6,}/g, (m) => "id" + m.length));
  for (let i = 0; i < scrolls; i++) {
    const r = await ev(`(() => {
      const els = [...document.querySelectorAll("div")].filter((e) => { const cs = getComputedStyle(e); return /(auto|scroll)/.test(cs.overflowY) && e.scrollHeight > e.clientHeight + 50 && e.getBoundingClientRect().left > 300; });
      els.sort((a, b) => b.scrollHeight - a.scrollHeight);
      const s = els[0]; if (!s) return null;
      const b = s.getBoundingClientRect();
      return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2), top: Math.round(s.scrollTop), h: s.scrollHeight };
    })()`);
    if (!r) { console.log("scroll", i + 1, "no scroller"); await sleep(1000); continue; }
    for (let k = 0; k < 6; k++) {
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: r.x, y: r.y, deltaX: 0, deltaY: -1200 });
      await sleep(120);
    }
    console.log("scroll", i + 1, "wheel at", r.x, r.y, "scrollTop was", r.top, "height", r.h);
    await sleep(2200);
  }
  for (const h of hits.filter((x) => /IGD|Message|Thread|Slide/i.test(x.op || ""))) {
    console.log("== " + h.op + " doc=" + h.doc);
    console.log("   variables: " + shape(h.vars, 0));
    console.log("   headers: " + h.headers.join(","));
    if (!h.done) continue;
    try {
      const r = await cdp.send("Network.getResponseBody", { requestId: h.id });
      const text = r.base64Encoded ? Buffer.from(r.body, "base64").toString("utf8") : r.body;
      const part = JSON.parse(text.replace(/^for \(;;\);/, "").split(/\r?\n/)[0]);
      const s = shape(part, 0);
      console.log("   response(" + text.length + "): " + s.slice(0, 900));
      const pi = JSON.stringify(part).match(/"page_info":\{[^}]*\}/g);
      if (pi) console.log("   page_info: " + pi.map((x) => x.replace(/"(start|end)_cursor":"[^"]*"/g, '"$1_cursor":"<cursor>"')).join(" | "));
    } catch (e) { console.log("   body: " + e.message); }
  }
  console.log("all ops:", [...new Set(hits.map((h) => h.op))].join(", "));
  cdp.close();
})().catch((e) => { console.error(e); process.exit(1); });
