// tools/diag-gql.js -- the SHAPE of Instagram's DM GraphQL traffic, values
// redacted: for every /api/graphql request whose operation matches a pattern
// it prints the request's form keys and `variables` keys (types only), and
// the response's key tree (strings -> str(len), arrays -> [len] + first item).
//   electron.exe tools/diag-gql.js [port] [url|none] [seconds] [opRegex]

"use strict";

const { Cdp, sleep } = require("./cdp.js");

const port = Number(process.argv[2]) || 9555;
const target = process.argv[3] || "none";
const seconds = Number(process.argv[4]) || 10;
const opRx = new RegExp(process.argv[5] || "IGD|Direct|Thread|Message", "i");

function shape(v, depth) {
  if (depth > 9) return "...";
  if (v === null) return "null";
  if (Array.isArray(v)) return v.length ? "[" + v.length + "] " + shape(v[0], depth + 1) : "[0]";
  if (typeof v === "object") {
    const keys = Object.keys(v);
    return "{" + keys.slice(0, 40).map((k) => k + ": " + shape(v[k], depth + 1)).join(", ") + (keys.length > 40 ? ", +" + (keys.length - 40) : "") + "}";
  }
  if (typeof v === "string") return /^\d{6,}$/.test(v) ? "id" + v.length : "str" + v.length;
  return typeof v;
}

async function main() {
  const list = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
  const wvT = list.find((t) => t.type === "webview");
  const cdp = await new Cdp(wvT.webSocketDebuggerUrl).open();
  const hits = [];
  cdp.on((m, p) => {
    if (m === "Network.requestWillBeSent" && /\/api\/graphql|\/graphql\/query/.test(p.request.url)) {
      const body = p.request.postData || "";
      const params = new URLSearchParams(body);
      const op = params.get("fb_api_req_friendly_name") || "";
      if (!opRx.test(op)) return;
      let vars = null;
      try {
        vars = JSON.parse(params.get("variables") || "null");
      } catch (e) {
        vars = "unparsable";
      }
      hits.push({ id: p.requestId, op, doc: params.get("doc_id"), formKeys: [...params.keys()], vars, done: false });
    } else if (m === "Network.loadingFinished") {
      const h = hits.find((x) => x.id === p.requestId);
      if (h) h.done = true;
    }
  });
  await cdp.send("Network.enable", { maxPostDataSize: 65536 });
  await cdp.send("Page.enable");
  if (target !== "none") await cdp.send("Page.navigate", { url: target });
  await sleep(seconds * 1000);
  for (const h of hits) {
    console.log("== " + h.op + " doc=" + h.doc);
    console.log("   form: " + h.formKeys.join(","));
    console.log("   variables: " + shape(h.vars, 0));
    if (!h.done) {
      console.log("   (response not finished)");
      continue;
    }
    try {
      const r = await cdp.send("Network.getResponseBody", { requestId: h.id });
      const text = r.base64Encoded ? Buffer.from(r.body, "base64").toString("utf8") : r.body;
      const parts = text.replace(/^for \(;;\);/, "").split(/\r?\n/).filter((l) => l.trim());
      console.log("   response: " + text.length + " chars, " + parts.length + " JSON part(s)");
      parts.slice(0, 3).forEach((part, i) => {
        try {
          console.log("   part" + i + ": " + shape(JSON.parse(part), 0).slice(0, 3000));
        } catch (e) {
          console.log("   part" + i + ": not JSON (" + part.length + ")");
        }
      });
    } catch (err) {
      console.log("   body unavailable: " + err.message);
    }
  }
  cdp.close();
}

main().catch((err) => {
  console.error("diag failed:", err.message);
  process.exit(1);
});
