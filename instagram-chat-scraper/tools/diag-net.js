// tools/diag-net.js -- which endpoints does Instagram's web client use for
// DMs? Attaches to the running app's <webview>, records request URLs, the
// GraphQL operation names (fb_api_req_friendly_name) and WebSocket endpoints
// while it navigates to a URL, then prints a summary. Bodies are NOT printed
// except the size, and an optional keyword search reports only hit counts.
//   electron.exe tools/diag-net.js [port] [url] [seconds]   (Windows side)

"use strict";

const { Cdp, sleep } = require("./cdp.js");

const port = Number(process.argv[2]) || 9555;
const target = process.argv[3] || "https://www.instagram.com/direct/inbox/";
const seconds = Number(process.argv[4]) || 10;

async function main() {
  const list = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
  const wvT = list.find((t) => t.type === "webview");
  const cdp = await new Cdp(wvT.webSocketDebuggerUrl).open();
  const reqs = new Map();
  const ws = [];
  let frames = { recv: 0, sent: 0, recvBytes: 0, sample: [] };
  cdp.on((m, p) => {
    if (m === "Network.requestWillBeSent") {
      const r = p.request;
      if (!/^https:/.test(r.url) || /\.(js|css|png|jpg|webp|woff2?|ico|mp4|svg)(\?|$)/.test(r.url) || /static\.cdninstagram|scontent|fbcdn/.test(r.url)) return;
      let op = "";
      const body = r.postData || "";
      const fm = /fb_api_req_friendly_name=([^&]+)/.exec(body);
      if (fm) op = decodeURIComponent(fm[1]);
      const dm = /(?:^|&)doc_id=(\d+)/.exec(body);
      reqs.set(p.requestId, { url: r.url.replace(/\?.*$/, ""), method: r.method, type: p.type, op, docId: dm ? dm[1] : "", status: 0, ctype: "" });
    } else if (m === "Network.responseReceived") {
      const e = reqs.get(p.requestId);
      if (e) {
        e.status = p.response.status;
        e.ctype = (p.response.mimeType || "").slice(0, 30);
      }
    } else if (m === "Network.webSocketCreated") ws.push(p.url.replace(/\?.*$/, ""));
    else if (m === "Network.webSocketFrameReceived") {
      frames.recv++;
      frames.recvBytes += (p.response.payloadData || "").length;
      if (frames.sample.length < 3) frames.sample.push({ opcode: p.response.opcode, len: (p.response.payloadData || "").length });
    } else if (m === "Network.webSocketFrameSent") frames.sent++;
  });
  await cdp.send("Network.enable");
  await cdp.send("Page.enable");
  if (target !== "none") await cdp.send("Page.navigate", { url: target });
  await sleep(seconds * 1000);
  const rows = [...reqs.values()];
  const byKey = new Map();
  for (const r of rows) {
    const k = r.method + " " + r.url + (r.op ? "  op=" + r.op : "") + (r.docId ? " doc=" + r.docId : "");
    const e = byKey.get(k) || { n: 0, status: new Set(), ctype: r.ctype };
    e.n++;
    e.status.add(r.status);
    byKey.set(k, e);
  }
  for (const [k, e] of byKey) console.log(String(e.n).padStart(3) + "  " + k + "  [" + [...e.status].join(",") + " " + e.ctype + "]");
  console.log("websockets:", JSON.stringify(ws));
  console.log("ws frames:", JSON.stringify(frames));
  cdp.close();
}

main().catch((err) => {
  console.error("diag failed:", err.message);
  process.exit(1);
});
