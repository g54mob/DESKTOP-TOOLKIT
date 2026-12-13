// tools/fake-pages.js -- the HTML side of the fake Instagram used by
// tools/harness.js: a login page, a Messages page and a chat page. They are
// generated test fixtures (not Instagram's markup): just enough for the app's
// real code paths -- the pages POST the same GraphQL operations the web client
// does (so the app's DevTools observer learns templates and reads the inbox),
// and the chat page draws rows the page-text reader can read.

"use strict";

const STYLE = `
body{margin:0;font:14px system-ui,Segoe UI,sans-serif;background:#000;color:#f5f5f5;display:flex;height:100vh;overflow:hidden}
.railwrap{position:fixed;left:0;top:0;width:0;height:100vh;z-index:2}
nav.rail{position:absolute;left:0;top:0;box-sizing:border-box;width:72px;height:100vh;border-right:1px solid #262626;display:flex;flex-direction:column;align-items:center;padding-top:22px;gap:22px;background:#000}
.app{flex:1;display:flex;min-width:0;height:100vh;padding-left:72px}
nav.rail i{width:24px;height:24px;border:2px solid #f5f5f5;border-radius:7px;display:block}
.list{width:360px;border-right:1px solid #262626;overflow-y:auto}
.list h1{font-size:20px;margin:28px 24px 16px}
.th{display:flex;gap:12px;align-items:center;padding:8px 24px;cursor:pointer}
.th:hover{background:#121212}
.av{width:48px;height:48px;border-radius:50%;background:linear-gradient(135deg,#444,#222);flex:none}
.th b{display:block;font-weight:500}.th span{color:#a8a8a8;font-size:12px}
main{flex:1;display:flex;flex-direction:column;min-width:0}
header.ch{height:74px;border-bottom:1px solid #262626;display:flex;align-items:center;gap:12px;padding:0 16px}
#scroll{flex:1;overflow-y:auto;padding:0 16px}
.r{display:flex;margin:3px 0}.r.me{justify-content:flex-end}.r.sep{justify-content:center;color:#a8a8a8;font-size:12px;margin:16px 0}
.b{max-width:60%;background:#262626;border-radius:18px;padding:8px 12px}.me .b{background:#3797f0}
#composer{margin:16px;border:1px solid #363636;border-radius:22px;padding:10px 16px;color:#a8a8a8}
.empty{margin:auto;text-align:center;color:#a8a8a8}
.login{margin:auto;width:350px;text-align:center}
.login input{display:block;width:100%;box-sizing:border-box;margin:8px 0;padding:12px;background:#121212;border:1px solid #363636;border-radius:6px;color:#fff}
.login button{width:100%;padding:10px;border:0;border-radius:8px;background:#0095f6;color:#fff;font-weight:600}
`;

const GQL = `
function gql(op, variables, docId) {
  const body = new URLSearchParams({ av: "17841400000000111", __user: "0", __a: "1", __req: "1", __hs: "fake", dpr: "1", __rev: "1031000", fb_dtsg: "FAKE-DTSG", jazoest: "26000", lsd: "FAKE-LSD", fb_api_caller_class: "RelayModern", fb_api_req_friendly_name: op, variables: JSON.stringify(variables), doc_id: docId, server_timestamps: "true" });
  return fetch("/api/graphql", { method: "POST", credentials: "include", headers: { "content-type": "application/x-www-form-urlencoded", "x-fb-friendly-name": op, "x-fb-lsd": "FAKE-LSD", "x-ig-app-id": "936619743392459", "x-asbd-id": "129477" }, body: body.toString() })
    .then((r) => r.text()).then((t) => JSON.parse(t.replace(/^for \\(;;\\);/, "")));
}
const PV = { __relay_internal__pv__IGDInitialMessagePageCountrelayprovider: 20, __relay_internal__pv__IGDStoryReplyGroupingEnabledrelayprovider: false };
`;

// Like Instagram: the icon rail floats (absolute, in a 0-wide fixed box) and the
// content reserves its width with padding-left -- the layout lib/agent.js's
// focus mode has to undo.
const RAIL = "<nav class=\"rail\"><i></i><i></i><i></i></nav>";
function page(title, body, script) {
  if (body.startsWith(RAIL)) body = "<div class=\"railwrap\">" + RAIL + "</div><div class=\"app\">" + body.slice(RAIL.length) + "</div>";
  return "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>" + title + "</title><style>" + STYLE + "</style></head><body>" + body + "<script>" + GQL + (script || "") + "</script></body></html>";
}

function loginPage() {
  return page("Login \u2022 Instagram", "<div class=\"login\"><h2>Fake Instagram (test fixture)</h2><input placeholder=\"Phone number, username, or email\"><input type=\"password\" placeholder=\"Password\"><button>Log in</button></div>");
}

function homePage() {
  return page("Instagram", "<nav class=\"rail\"><i></i><i></i><i></i></nav><main><div class=\"empty\"><h2>Home feed (test fixture)</h2></div></main>",
    "gql('IGDThreadListHeaderAccountSwitcherOffMsysQuery', {}, '27105976072392132');");
}

const LIST_SCRIPT = `
gql("PolarisDirectInboxQuery", { device_id_for_iris_subscription: "fake-device" }, "30045970898424867").then((j) => {
  const list = document.getElementById("threads");
  for (const e of j.data.get_slide_mailbox_for_iris_subscription.threads_by_folder.edges) {
    const t = e.node.as_ig_direct_thread;
    const d = document.createElement("div");
    d.className = "th";
    d.setAttribute("role", "button");
    const title = t.thread_title || t.users.map((u) => u.username).join(", ");
    d.innerHTML = '<div class="av"></div><div><b></b><span></span></div>';
    d.querySelector("b").textContent = title;
    d.querySelector("span").textContent = (t.slide_messages.edges[0] && t.slide_messages.edges[0].node.text_body || "sent an attachment").slice(0, 40);
    d.onclick = () => { location.href = "/direct/t/" + t.thread_key + "/"; };
    list.appendChild(d);
  }
});
gql("IGDThreadListHeaderAccountSwitcherOffMsysQuery", {}, "27105976072392132");
`;

function inboxPage() {
  return page("Inbox \u2022 Direct", "<nav class=\"rail\"><i></i><i></i><i></i></nav><div class=\"list\" id=\"threads\"><h1>me.myself</h1></div><main><div class=\"empty\"><h2>Your messages</h2><p>Send a message to start a chat.</p></div></main>", LIST_SCRIPT);
}

function threadPage(key) {
  const script = LIST_SCRIPT + `
  const KEY = ${JSON.stringify(key)};
  gql("IGDThreadDetailQuery", Object.assign({ min_uq_seq_id: null, thread_fbid: KEY }, PV), "29251507271144508").then((j) => {
    const t = j.data.get_slide_thread_nullable && j.data.get_slide_thread_nullable.as_ig_direct_thread;
    const title = t ? (t.thread_title || t.users.map((u) => u.username).join(", ")) : "Encrypted chat";
    document.title = "Instagram \\u2022 Messages"; // live Instagram's generic title: the name comes from the header
    document.getElementById("who").textContent = title;
    const nodes = t ? t.slide_messages.edges.map((e) => e.node).reverse() : ENCRYPTED;
    const list = document.getElementById("list");
    let lastDay = "";
    for (const n of nodes) {
      const d = new Date(Number(n.timestamp_ms));
      const day = d.toDateString();
      if (day !== lastDay) {
        lastDay = day;
        const s = document.createElement("div");
        s.className = "r sep"; s.setAttribute("role", "row");
        s.innerHTML = "<span dir=auto></span>";
        s.firstChild.textContent = d.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
        list.appendChild(s);
      }
      const me = n.sender_fbid === "17840000000000111";
      const r = document.createElement("div");
      r.className = "r" + (me ? " me" : ""); r.setAttribute("role", "row");
      r.innerHTML = '<div class="b"><div dir="auto"></div></div>';
      r.querySelector("[dir]").textContent = n.text_body || (n.content && n.content.xma && n.content.xma.header_title_text ? "shared a post" : "sent an attachment");
      list.appendChild(r);
    }
    const sc = document.getElementById("scroll");
    sc.scrollTop = sc.scrollHeight;
  });
  // Encrypted chats arrive outside GraphQL: drawn straight into the page.
  const ENCRYPTED = Array.from({ length: 26 }, (_, i) => ({ timestamp_ms: String(Date.now() - (26 - i) * 3600000), sender_fbid: i % 3 === 0 ? "17840000000000111" : "x", text_body: "encrypted line " + (i + 1) }));
  `;
  return page("Direct", "<nav class=\"rail\"><i></i><i></i><i></i></nav><div class=\"list\" id=\"threads\"><h1>me.myself</h1></div><main role=\"main\"><header class=\"ch\"><div class=\"av\"></div><h2 id=\"who\"></h2></header><div id=\"scroll\" aria-label=\"Messages in conversation\"><div id=\"list\"></div></div><div id=\"composer\" role=\"textbox\" contenteditable=\"true\">Message...</div></main>", script);
}

/** Routes a document request to a fixture page. */
function pageFor(url, signedIn) {
  const u = new URL(url);
  if (!signedIn) return loginPage();
  const m = /^\/direct\/t\/([^/]+)\/?$/.exec(u.pathname);
  if (m) return threadPage(m[1]);
  if (/^\/direct\//.test(u.pathname)) return inboxPage();
  return homePage();
}

module.exports = { pageFor, loginPage, homePage, inboxPage, threadPage };
