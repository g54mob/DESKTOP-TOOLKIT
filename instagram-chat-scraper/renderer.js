// renderer.js -- Instagram Chat Scraper UI. Sandboxed: everything goes through
// window.igcs (preload.js). All data-derived text is inserted with
// textContent / createTextNode, never innerHTML: chat titles, usernames and
// messages are other people's text.

"use strict";

const api = window.igcs;
const $ = (id) => document.getElementById(id);

// -- theme ------------------------------------------------------------------------
const themeWarned = new Set();
function themeVar(name) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!v && !themeWarned.has(name)) {
    themeWarned.add(name);
    console.warn("[igcs] theme token missing", name);
  }
  return v || "#808080";
}
const SERIES_VARS = ["--series-1", "--series-2", "--series-3", "--series-4"];
const seriesVar = (slot) => "var(" + (slot >= 0 && slot < SERIES_VARS.length ? SERIES_VARS[slot] : "--series-other") + ")";

// -- tiny DOM helpers --------------------------------------------------------------
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = String(text);
  return e;
}
const SVG_NS = "http://www.w3.org/2000/svg";
function svgEl(tag, attrs, parent) {
  const e = document.createElementNS(SVG_NS, tag);
  for (const k of Object.keys(attrs || {})) {
    if (k === "style") Object.assign(e.style, attrs.style);
    else if (k === "text") e.textContent = attrs.text;
    else e.setAttribute(k, attrs[k]);
  }
  if (parent) parent.appendChild(e);
  return e;
}
function initialOf(s) {
  const ch = Array.from(String(s || "?").replace(/^[@\s]+/, ""))[0];
  return ch || "?";
}

// -- formatting (mirrors lib/analyze.js) -------------------------------------------
const fmtInt = (n) => Math.round(Number(n) || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const fmtDec = (n, d) => (Number(n) || 0).toFixed(d === undefined ? 1 : d);
const fmtPct = (f) => (100 * (Number(f) || 0)).toFixed(1) + "%";
function fmtDuration(ms) {
  if (ms === null || ms === undefined) return "-";
  const s = Math.round(ms / 1000);
  if (s < 60) return s + "s";
  const mins = Math.round(s / 60);
  if (mins < 60) return mins + "m";
  const h = Math.floor(mins / 60);
  if (h < 48) return h + "h " + String(mins % 60).padStart(2, "0") + "m";
  const d = Math.floor(h / 24);
  return d + "d " + (h % 24) + "h";
}
const pad2 = (n) => String(n).padStart(2, "0");
function ymd(d) {
  return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
}
function parseYmd(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || "");
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function shortDay(ms) {
  const d = new Date(ms);
  return MONTHS[d.getMonth()] + " " + d.getDate();
}
function longDay(ms) {
  const d = new Date(ms);
  return WD[d.getDay()] + " " + d.getDate() + " " + MONTHS[d.getMonth()] + " " + d.getFullYear();
}
// Dates never break across lines: U+2011 is a hyphen that does not wrap.
function nb(s) {
  return String(s).replace(/(\d)-(\d)/g, "$1\u2011$2");
}
function stampLocal(ms) {
  const d = new Date(ms);
  return ymd(d) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
}
function ago(ms) {
  if (!ms) return "";
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return "now";
  if (s < 3600) return Math.floor(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  if (s < 7 * 86400) return Math.floor(s / 86400) + "d";
  if (s < 52 * 7 * 86400) return Math.floor(s / (7 * 86400)) + "w";
  const d = new Date(ms);
  return MONTHS[d.getMonth()] + " " + d.getFullYear();
}
function safeName(s) {
  const c = String(s || "chat").replace(/[\\/:*?"<>|\x00-\x1f]+/g, "_").replace(/\s+/g, "_").replace(/_+/g, "_").replace(/^[._]+|[._]+$/g, "").slice(0, 60);
  return c || "chat";
}

// -- state --------------------------------------------------------------------------
const S = {
  ig: { signedIn: false },
  viewer: null,
  inbox: { threads: [], hasMore: false, loading: false, error: "", loadedFor: "" },
  target: null,
  preset: "30",
  job: null,
  runs: [],
  run: null, // { id, meta, analysis, transcript, files }
  settings: {},
  outDir: "",
  pane: "ig",
  signOutArmed: 0,
  inboxCollapsed: false,
  igFocus: true,
};

// -- tooltip -----------------------------------------------------------------------
const tip = $("tooltip");
function showTip(ev, build) {
  tip.replaceChildren();
  build(tip);
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  let x = ev.clientX + 14;
  let y = ev.clientY + 14;
  if (x + r.width > window.innerWidth - 6) x = ev.clientX - r.width - 14;
  if (y + r.height > window.innerHeight - 6) y = ev.clientY - r.height - 14;
  tip.style.left = Math.max(4, x) + "px";
  tip.style.top = Math.max(4, y) + "px";
}
function hideTip() {
  tip.hidden = true;
}
function tipRows(box, title, value, rows) {
  box.appendChild(el("div", "tv", value));
  box.appendChild(el("div", "", title));
  for (const r of rows || []) {
    const row = el("div", "tr");
    const key = el("i");
    key.style.background = r.color;
    row.append(key, el("b", "", r.value), el("span", "", r.label));
    box.appendChild(row);
  }
}

// -- toasts --------------------------------------------------------------------------
// One toast per group (a new export replaces the last export toast); an
// error clears stale successes; at most two on screen, short-lived.
function toast(kind, title, body, actions, group) {
  const box = $("toasts");
  if (group) for (const old of box.querySelectorAll('.toast[data-group="' + group + '"]')) old.remove();
  if (kind === "err") for (const old of box.querySelectorAll(".toast.ok")) old.remove();
  const t = el("div", "toast " + (kind || ""));
  if (group) t.dataset.group = group;
  t.appendChild(el("div", "t1", title));
  if (body) {
    const b2 = el("div", "t2", body);
    b2.title = body;
    t.appendChild(b2);
  }
  if (actions && actions.length) {
    const row = el("div", "acts");
    for (const a of actions) {
      const btn = el("button", "btn", a.label);
      btn.addEventListener("click", () => {
        a.run();
        if (a.close !== false) t.remove();
      });
      row.appendChild(btn);
    }
    const x = el("button", "btn", "Dismiss");
    x.addEventListener("click", () => t.remove());
    row.appendChild(x);
    t.appendChild(row);
  }
  box.appendChild(t);
  setTimeout(() => t.remove(), kind === "err" ? 10000 : actions && actions.length ? 7000 : 4000);
  while (box.children.length > 2) box.firstChild.remove();
}

function status(msg) {
  $("st-main").textContent = msg;
}

// -- panes ---------------------------------------------------------------------------
function showPane(name) {
  S.pane = name;
  for (const p of ["ig", "analysis", "transcript"]) {
    $("pane-" + p).classList.toggle("active", p === name);
    $("tab-" + p).classList.toggle("active", p === name);
  }
  if (name === "transcript") renderTranscript();
  if (name === "analysis" && S.run) renderCharts();
}
for (const t of document.querySelectorAll(".tab")) t.addEventListener("click", () => showPane(t.dataset.pane));

// -- Instagram tab ---------------------------------------------------------------------
const wv = $("wv");
$("nav-back").addEventListener("click", () => api.nav("back"));
$("nav-fwd").addEventListener("click", () => api.nav("forward"));
$("nav-reload").addEventListener("click", () => api.nav("reload"));
$("nav-inbox").addEventListener("click", () => api.goto("inbox"));

// -- Instagram's own left side (icon rail + chat list) -------------------------------
// Hidden while a chat is open so the conversation gets the whole pane; this
// button brings it back when you need it. Remembered by main (settings.json).
function applyIgFocus() {
  const b = $("ig-side");
  const chatOpen = !!(S.ig.signedIn && S.ig.threadId);
  b.disabled = !chatOpen;
  b.classList.toggle("on", chatOpen && !S.igFocus);
  $("ig-side-label").textContent = S.igFocus ? "Show chat list" : "Hide chat list";
  b.querySelector(".chev").textContent = S.igFocus ? "\u25B6" : "\u25C0";
  b.title = !chatOpen ? "Open a chat first: Instagram's list is only hidden beside an open chat" : S.igFocus ? "Show Instagram's own chat list and icons beside the open chat" : "Hide Instagram's chat list and icons so the open chat gets the whole pane";
}
$("ig-side").addEventListener("click", async () => {
  S.igFocus = !S.igFocus;
  applyIgFocus();
  await api.focus(S.igFocus);
});
wv.addEventListener("did-fail-load", (e) => {
  if (e.isMainFrame && e.errorCode !== -3) {
    $("ig-chip").className = "chip warn";
    $("ig-chip").textContent = "Couldn't load (" + e.errorDescription + ")";
  }
});

function applyIgState(st) {
  const was = S.ig;
  S.ig = st || { signedIn: false };
  if (st.viewer) S.viewer = st.viewer;
  if (!st.signedIn) S.viewer = null;
  let urlText = "";
  try {
    const u = new URL(st.url);
    urlText = u.host + u.pathname;
  } catch (err) {
    urlText = st.url || "";
  }
  $("url-text").textContent = urlText || "instagram.com";
  $("nav-back").disabled = !st.canBack;
  $("nav-fwd").disabled = !st.canForward;

  const chip = $("ig-chip");
  if (st.loading) {
    chip.className = "chip";
    chip.textContent = "Loading\u2026";
  } else if (!st.signedIn) {
    chip.className = "chip warn";
    chip.textContent = "Sign in below";
  } else if (st.threadId) {
    chip.className = "chip ok";
    chip.textContent = "Chat open" + (st.title ? ": " + st.title.slice(0, 28) : "");
  } else {
    chip.className = "chip ok";
    chip.textContent = "Signed in";
  }

  const acc = $("account");
  acc.className = "pill " + (st.signedIn ? "on" : "warn");
  $("account-text").textContent = st.signedIn ? (S.viewer && S.viewer.username ? "@" + S.viewer.username : "Signed in") : "Not signed in";
  $("sign-out").disabled = !st.signedIn;
  $("use-open").disabled = !(st.signedIn && st.threadId);
  $("use-open").title = st.threadId ? "Use \"" + (st.title || st.threadId) + "\"" : "Open a chat in the Instagram tab first";

  const key = st.signedIn ? st.viewerId : "";
  if (key && S.inbox.loadedFor !== key && !S.inbox.loading) loadInbox(false);
  if (!st.signedIn && (was.signedIn || S.inbox.loadedFor)) {
    S.inbox = { threads: [], hasMore: false, loading: false, error: "", loadedFor: "" };
    renderInbox();
  } else if (!st.signedIn) renderInbox();
  applyInboxCollapsed();
  applyIgFocus();
  updateStartState();
}
api.onIgState(applyIgState);

$("sign-out").addEventListener("click", async () => {
  const now = Date.now();
  if (now - S.signOutArmed > 3000) {
    S.signOutArmed = now;
    $("sign-out").textContent = "Click again to sign out";
    $("sign-out").classList.add("on");
    setTimeout(() => {
      if (Date.now() - S.signOutArmed >= 3000) {
        $("sign-out").textContent = "Sign out";
        $("sign-out").classList.remove("on");
      }
    }, 3100);
    return;
  }
  S.signOutArmed = 0;
  $("sign-out").textContent = "Sign out";
  $("sign-out").classList.remove("on");
  const r = await api.signOut();
  if (!r.ok) toast("err", "Can't sign out now", r.error);
  else {
    setTarget(null);
    status("Signed out of Instagram in this app");
    showPane("ig");
  }
});

// -- inbox / conversation picker -----------------------------------------------------
async function loadInbox(refresh) {
  if (S.inbox.loading) return;
  S.inbox.loading = true;
  S.inbox.error = "";
  renderInbox();
  const res = await api.inbox(!!refresh);
  S.inbox.loading = false;
  S.inbox.loadedFor = S.ig.viewerId || "";
  if (!res.ok) S.inbox.error = res.error || "unknown error";
  else applyInbox(res);
  renderInbox();
}

function applyInbox(res) {
  if (res.viewer && res.viewer.username) {
    S.viewer = res.viewer;
    $("account-text").textContent = "@" + res.viewer.username;
  }
  S.inbox.threads = res.threads || [];
  S.inbox.hasMore = !!res.hasMore;
  S.inbox.error = "";
}

api.onInbox((res) => {
  if (S.inbox.loading) return;
  applyInbox(res);
  S.inbox.loadedFor = S.ig.viewerId || S.inbox.loadedFor;
  renderInbox();
});

function threadSub(t) {
  const names = t.users.map((u) => "@" + u.username).join(", ");
  return names || (t.isGroup ? "group" : "");
}

function renderInbox() {
  const box = $("inbox");
  box.replaceChildren();
  $("inbox-refresh").disabled = !S.ig.signedIn || S.inbox.loading;
  applyInboxCollapsed();
  if (!S.ig.signedIn) {
    const m = el("div", "empty-msg");
    m.append(el("b", "", "Sign in to Instagram"), document.createTextNode(" in the panel on the right. The session stays in this app's own browser profile, so you only do it once."));
    box.appendChild(m);
    return;
  }
  const q = $("inbox-filter").value.trim().toLowerCase();
  const list = S.inbox.threads.filter((t) => !q || t.title.toLowerCase().includes(q) || t.users.some((u) => u.username.toLowerCase().includes(q) || u.fullName.toLowerCase().includes(q)));
  for (const t of list) {
    const row = el("div", "thread" + (S.target && S.target.threadId === t.threadId ? " sel" : ""));
    row.dataset.id = t.threadId;
    row.appendChild(el("div", "avatar", initialOf(t.title)));
    const tt = el("div", "tt");
    const t1 = el("div", "t1");
    t1.appendChild(el("span", "nm", t.title || "(untitled)"));
    if (t.isGroup) t1.appendChild(el("span", "grp", "group"));
    t1.appendChild(el("span", "ago", ago(t.lastMs)));
    tt.append(t1, el("div", "t2", threadSub(t)));
    row.appendChild(tt);
    row.title = t.title + "\n" + threadSub(t);
    row.addEventListener("click", () => pickThread(t));
    box.appendChild(row);
  }
  if (S.inbox.loading) box.appendChild(el("div", "empty-msg", "Loading your inbox\u2026"));
  else if (S.inbox.error) {
    const m = el("div", "empty-msg");
    m.append(el("b", "", "Couldn't load the inbox. "), document.createTextNode(S.inbox.error + " You can still open the chat in the Instagram tab and press \"Use chat open in tab\"."));
    box.appendChild(m);
  } else if (!list.length) box.appendChild(el("div", "empty-msg", q ? "No conversation matches \"" + q + "\"." : "No conversations found."));
  if (!S.inbox.loading && S.inbox.hasMore && list.length) box.appendChild(el("div", "empty-msg", "Older chats are not listed: open one in the Instagram tab, then press \"Use chat open in tab\"."));
}

// -- collapsing the list: only the picked chat stays on screen ------------------------
// The state is remembered (settings.json). Signed out, the list always shows,
// because it is where the "sign in" explanation lives.
function applyInboxCollapsed() {
  const on = S.inboxCollapsed && !!S.ig.signedIn;
  document.body.classList.toggle("inbox-collapsed", on);
  const n = S.inbox.threads.length;
  const chats = n + (n === 1 ? " chat" : " chats");
  $("inbox-toggle").disabled = !S.ig.signedIn;
  $("inbox-toggle").querySelector(".chev").textContent = on ? "\u25BC" : "\u25B2";
  $("inbox-toggle-label").textContent = on ? (n ? "Show " + chats : "Show list") : "Hide list";
  $("inbox-toggle").title = on ? "Show the chat list again" + (S.inbox.hasMore ? " (" + chats + ", the most recent)" : "") : "Hide the other chats: only the one you picked stays on screen";
  if (!S.target) $("target").querySelector(".t2").textContent = on ? "Click to show your chats" : "Pick one below";
  $("target").title = on ? "Click to show the chat list" : "";
}

function setInboxCollapsed(on) {
  S.inboxCollapsed = !!on;
  applyInboxCollapsed();
  api.setSettings({ inboxCollapsed: S.inboxCollapsed });
}

$("inbox-toggle").addEventListener("click", () => setInboxCollapsed(!S.inboxCollapsed));

// The fade above START means "the steps continue underneath": only true while
// the sidebar actually overflows.
function syncSideOverflow() {
  const side = $("side");
  side.classList.toggle("overflowing", side.scrollHeight > side.clientHeight + 1);
}
new ResizeObserver(syncSideOverflow).observe($("side"));
new MutationObserver(syncSideOverflow).observe($("side"), { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "hidden"] });
new MutationObserver(syncSideOverflow).observe(document.body, { attributes: true, attributeFilter: ["class"] });
$("target").addEventListener("click", () => {
  if (document.body.classList.contains("inbox-collapsed")) setInboxCollapsed(false);
});

$("inbox-filter").addEventListener("input", renderInbox);
$("inbox-refresh").addEventListener("click", () => loadInbox(true));

function pickThread(t) {
  setTarget({ threadId: t.threadId, v2Id: t.v2Id || "", title: t.title, sub: threadSub(t), isGroup: t.isGroup });
  api.goto({ threadId: t.threadId });
}

$("use-open").addEventListener("click", () => {
  const st = S.ig;
  if (!st.threadId) return;
  const known = S.inbox.threads.find((t) => t.threadId === st.threadId || t.v2Id === st.threadId);
  if (known) setTarget({ threadId: known.threadId, v2Id: known.v2Id, title: known.title, sub: threadSub(known), isGroup: known.isGroup });
  else setTarget({ threadId: st.threadId, v2Id: "", title: st.title || "", sub: "open in the Instagram tab" + (st.e2ee ? " (encrypted: page text)" : ""), e2ee: st.e2ee });
  if (st.e2ee && $("method").value === "api") {
    $("method").value = "dom";
    saveSettings();
  }
});

function setTarget(t) {
  S.target = t;
  const box = $("target");
  box.classList.toggle("empty", !t);
  box.replaceChildren();
  box.appendChild(el("div", "avatar", t ? initialOf(t.title) : "?"));
  const tt = el("div", "tt");
  tt.append(el("div", "t1", t ? t.title || "(untitled chat)" : "No conversation picked"), el("div", "t2", t ? t.sub || t.threadId : "Pick one below"));
  box.appendChild(tt);
  applyInboxCollapsed();
  $("g-convo").classList.toggle("done", !!t);
  for (const r of document.querySelectorAll("#inbox .thread")) r.classList.toggle("sel", !!t && r.dataset.id === t.threadId);
  updateFileName();
  updateStartState();
}

// -- date range -----------------------------------------------------------------------
function today() {
  return ymd(new Date());
}
function applyPreset(p) {
  S.preset = p;
  const to = new Date();
  $("to").value = ymd(to);
  if (p === "all") $("from").value = "";
  else {
    const n = Number(p);
    const from = new Date(to.getFullYear(), to.getMonth(), to.getDate() - (n - 1));
    $("from").value = ymd(from);
  }
  rangeChanged(false);
}
for (const b of document.querySelectorAll("#presets .btn")) b.addEventListener("click", () => applyPreset(b.dataset.preset));
$("from").addEventListener("change", () => rangeChanged(true));
$("to").addEventListener("change", () => rangeChanged(true));

function rangeError() {
  const f = $("from").value;
  const t = $("to").value;
  const fd = parseYmd(f);
  const td = parseYmd(t);
  if (f && !fd) return "From is not a valid date";
  if (t && !td) return "To is not a valid date";
  if (fd && td && fd > td) return "From is after To";
  if (fd && fd.getTime() > Date.now()) return "From is in the future";
  return "";
}

function rangeChanged(manual) {
  if (manual) S.preset = "";
  for (const b of document.querySelectorAll("#presets .btn")) b.classList.toggle("on", b.dataset.preset === S.preset);
  $("to").max = today();
  $("from").max = $("to").value || today();
  const fromEmpty = !$("from").value;
  $("from").classList.toggle("empty", fromEmpty);
  $("from-ph").hidden = !fromEmpty;
  const err = rangeError();
  const note = $("range-note");
  note.replaceChildren();
  note.classList.toggle("bad", !!err);
  if (err) note.textContent = err;
  else {
    const f = parseYmd($("from").value);
    const t = parseYmd($("to").value) || new Date();
    if (f) {
      const days = Math.round((Date.UTC(t.getFullYear(), t.getMonth(), t.getDate()) - Date.UTC(f.getFullYear(), f.getMonth(), f.getDate())) / 86400000) + 1;
      note.append(el("b", "", fmtInt(days) + (days === 1 ? " day" : " days")), document.createTextNode(", " + longDay(f.getTime()) + " to " + longDay(t.getTime())));
    } else {
      note.append(el("b", "", "Whole history"), document.createTextNode(" up to " + longDay(t.getTime()) + ". Long chats take a while."));
    }
  }
  $("g-range").classList.toggle("done", !err);
  api.setSettings({ preset: S.preset, range: err ? undefined : { from: $("from").value, to: $("to").value } });
  updateFileName();
  updateStartState();
}

// -- output ------------------------------------------------------------------------------
function showOutDir(dir) {
  S.outDir = dir;
  const f = $("out-dir");
  f.querySelector("bdi").textContent = dir;
  f.title = dir;
  $("g-out").classList.add("done");
}
function baseName() {
  const title = S.target ? S.target.title || S.target.threadId : "chat";
  return "instagram_" + safeName(title) + "_" + ($("from").value || "all-time") + "_to_" + ($("to").value || today());
}
function updateFileName() {
  updateStartState();
}
$("out-pick").addEventListener("click", async () => {
  const r = await api.pickOutDir();
  showOutDir(r.outDir);
  if (r.ok) status("Exports will be saved to " + r.outDir);
});
$("out-open").addEventListener("click", () => api.openOutDir());
function saveSettings() {
  api.setSettings({ method: $("method").value, includeMedia: $("opt-media").checked, writeAnalysis: $("opt-analysis").checked });
  updateFileName();
}
$("method").addEventListener("change", saveSettings);
$("opt-media").addEventListener("change", saveSettings);
$("opt-analysis").addEventListener("change", saveSettings);

// -- start / progress ----------------------------------------------------------------------
function running() {
  return S.job && S.job.state === "running";
}

function updateStartState() {
  const b = $("start");
  const why = $("why");
  if (running()) {
    b.disabled = false;
    b.textContent = "CANCEL";
    b.classList.add("cancel");
    why.textContent = "";
    return;
  }
  b.classList.remove("cancel");
  b.textContent = "START SCRAPING";
  let reason = "";
  if (!S.ig.signedIn) reason = "Sign in to Instagram first";
  else if (!S.target) reason = "Pick a conversation (step 1)";
  else if (rangeError()) reason = rangeError();
  b.disabled = !!reason;
  why.replaceChildren();
  why.title = "";
  if (reason) why.textContent = reason;
  else {
    why.append(document.createTextNode("Saves "), el("b", "", baseName() + ".txt"), document.createTextNode($("opt-analysis").checked ? " + _analysis.txt" : ""));
    why.title = "Saves to " + S.outDir + "\n" + baseName() + ".txt" + ($("opt-analysis").checked ? "\n" + baseName() + "_analysis.txt" : "");
  }
}

$("start").addEventListener("click", async () => {
  if (running()) {
    $("start").disabled = true;
    await api.cancel();
    return;
  }
  if (!S.target) return;
  const req = {
    target: { threadId: S.target.threadId, v2Id: S.target.v2Id || "", title: S.target.title || "" },
    method: $("method").value,
    range: { from: $("from").value, to: $("to").value },
    includeMedia: $("opt-media").checked,
    writeAnalysis: $("opt-analysis").checked,
  };
  const r = await api.start(req);
  if (!r.ok) {
    toast("err", "Can't start", r.error);
    return;
  }
  applyJob(r.job);
});
$("cover-cancel").addEventListener("click", () => api.cancel());

let lastJobState = "";
function applyJob(job) {
  S.job = job;
  const box = $("progress");
  box.hidden = !job || job.state === "idle";
  $("run-box").classList.toggle("busy", !box.hidden);
  if (!job || job.state === "idle") {
    updateStartState();
    return;
  }
  const bar = $("pbar");
  const done = job.state === "done";
  const indet = job.state === "running" && (job.fraction === null || job.fraction === undefined);
  bar.classList.toggle("indet", indet);
  bar.classList.toggle("done", done);
  bar.classList.toggle("err", job.state === "error" || job.state === "cancelled");
  bar.firstChild.style.width = indet ? "" : "calc(" + Math.round((done ? 1 : job.fraction || 0) * 1000) / 10 + "% - 6px)";
  const ph = $("phase");
  ph.classList.toggle("err", job.state === "error");
  // finished: the counts (the status bar and the tooltip carry the file name)
  ph.textContent = job.state === "error" ? job.error : done ? "Saved " + fmtInt(job.kept) + " messages" + (job.events ? " + " + fmtInt(job.events) + " events" : "") : job.phase;
  ph.title = (done ? job.phase + "\n\n" : "") + job.log.join("\n");
  const c = $("counters");
  c.replaceChildren();
  const add = (k, v) => {
    const s = el("span");
    s.append(document.createTextNode(k + " "), el("b", "", v));
    c.appendChild(s);
  };
  if (job.method) add("via", job.method === "dom" ? "page text" : "IG data");
  if (job.pages) add("pages", fmtInt(job.pages));
  if (job.state === "done") add("saved", fmtInt(job.kept) + (job.events ? " + " + fmtInt(job.events) + " events" : ""));
  else add("in range", fmtInt(job.kept));
  if (job.state === "running" && job.fraction > 0) add("done", Math.round(job.fraction * 100) + "%");
  if (job.oldestMs && job.state === "running") add("at", ymd(new Date(job.oldestMs)));
  const elapsed = ((job.finishedAt || Date.now()) - job.startedAt) / 1000;
  if (job.state === "running" && job.fraction > 0.04 && elapsed > 4) add("left", "~" + fmtDuration((elapsed / job.fraction - elapsed) * 1000));
  else add("time", fmtDuration(elapsed * 1000));

  // Page-scroll reading needs the chat on screen and a still mouse.
  const cover = $("dom-cover");
  const domRun = job.state === "running" && job.method === "dom" && /scroll|Reading|Opening/i.test(job.phase || "");
  cover.hidden = !domRun;
  $("cover-phase").textContent = job.phase;
  if (domRun && S.pane !== "ig") showPane("ig");

  if (job.state !== lastJobState) {
    if (job.state === "running") status("Scraping " + (job.target ? job.target.title || job.target.threadId : ""));
    if (lastJobState === "running") onJobFinished(job);
    lastJobState = job.state;
  }
  updateStartState();
}
api.onProgress(applyJob);
setInterval(() => {
  if (running()) applyJob(S.job);
}, 1000);

async function onJobFinished(job) {
  if (job.state === "done") {
    await refreshRuns();
    await openRun(job.runId, true);
    const files = S.run ? S.run.files : {};
    const what = fmtInt(job.kept) + " messages" + (job.events ? " + " + fmtInt(job.events) + " events" : "");
    // No toast: the Analysis tab just opened on this export, with Open .txt /
    // report / folder in its toolbar -- a toast would only cover its charts.
    status("Saved " + what + " to " + (files.txt ? files.txt.name : "the export folder"));
    for (const t of document.querySelectorAll('#toasts .toast[data-group="run"]')) t.remove();
  } else if (job.state === "error") {
    status("Scrape failed: " + job.error);
    const acts = job.code === "auth" ? [{ label: "Go to Instagram", run: () => showPane("ig") }] : [];
    toast("err", "Scrape failed", job.error, acts, "run");
  } else if (job.state === "cancelled") {
    status("Scrape cancelled");
  }
}

// -- runs / analysis -------------------------------------------------------------------------
async function refreshRuns() {
  S.runs = await api.runs();
  renderRunSelect();
  if (!S.run) renderAnalysis();
}

// "Oct 5"; the year only when it is not this year
function shortDate(s) {
  const d = parseYmd(s);
  if (!d) return "";
  return MONTHS[d.getMonth()] + " " + d.getDate() + (d.getFullYear() !== new Date().getFullYear() ? " " + d.getFullYear() : "");
}
function runLabel(r) {
  const to = r.range.to || ymd(new Date(r.createdAt));
  const range = r.range.from ? shortDate(r.range.from) + " - " + shortDate(to) : "all to " + shortDate(to);
  return (r.title || r.threadId) + " \u00b7 " + range + " \u00b7 " + fmtInt(r.count) + " msgs";
}

function renderRunSelect() {
  const sel = $("an-select");
  sel.replaceChildren();
  if (!S.runs.length) {
    const o = el("option", "", "No exports yet");
    o.value = "";
    sel.appendChild(o);
    sel.disabled = true;
  } else {
    sel.disabled = false;
    if (!S.run) {
      const o = el("option", "", "Pick an earlier export\u2026");
      o.value = "";
      sel.appendChild(o);
    }
    for (const r of S.runs) {
      const o = el("option", "", runLabel(r));
      o.value = r.id;
      sel.appendChild(o);
    }
    sel.value = S.run ? S.run.id : "";
  }
  const has = !!S.run;
  const f = has ? S.run.files || {} : {};
  $("an-open-txt").disabled = !has || !f.txt || f.txt.missing;
  $("an-open-report").disabled = !has || !f.analysis || f.analysis.missing;
  $("an-folder").disabled = !has;
  for (const k of ["json", "csv", "html"]) $("an-" + k).disabled = !has;
  $("an-forget").disabled = !has;
  $("tr-open").disabled = !has || !f.txt || f.txt.missing;
  $("tr-folder").disabled = !has;
  $("tab-analysis").replaceChildren(document.createTextNode("Analysis"));
  if (S.runs.length && !has) $("tab-analysis").appendChild(el("span", "badge", String(S.runs.length)));
}

$("an-select").addEventListener("change", (e) => {
  if (e.target.value) openRun(e.target.value, false);
});
$("an-open-txt").addEventListener("click", () => S.run && openFile("txt"));
$("an-open-report").addEventListener("click", () => S.run && openFile("analysis"));
$("an-folder").addEventListener("click", () => S.run && openFile("folder"));
$("tr-open").addEventListener("click", () => S.run && openFile("txt"));
$("tr-folder").addEventListener("click", () => S.run && openFile("folder"));
for (const k of ["json", "csv", "html"]) {
  $("an-" + k).addEventListener("click", async () => {
    if (!S.run) return;
    const r = await api.exportRun(S.run.id, k);
    if (!r.ok) toast("err", "Couldn't save " + k.toUpperCase(), r.error);
    else {
      toast("ok", "Saved " + r.name, "", [{ label: "Show in folder", run: () => api.openRun(S.run.id, "folder") }], "export");
      status("Saved " + r.name);
    }
  });
}
$("an-forget").addEventListener("click", async () => {
  if (!S.run) return;
  const id = S.run.id;
  await api.forgetRun(id);
  S.run = null;
  S.transcript = null;
  await refreshRuns();
  renderAnalysis();
  status("Removed the run from the list (its files are untouched)");
});

async function openFile(kind) {
  const r = await api.openRun(S.run.id, kind);
  if (!r.ok) toast("err", "Can't open", r.error || "unknown error");
}

async function openRun(id, switchPane) {
  const r = await api.loadRun(id);
  if (!r.ok) {
    toast("err", "Can't open this export", r.error);
    return;
  }
  S.run = r;
  S.transcript = null;
  renderRunSelect();
  renderAnalysis();
  if (switchPane) showPane("analysis");
  else if (S.pane === "transcript") renderTranscript();
}

function renderAnalysis() {
  const root = $("an-scroll");
  root.replaceChildren();
  if (!S.run) {
    root.appendChild(buildEmptyState());
    return;
  }
  root.appendChild(buildDashboard(S.run));
  // The pane is laid out even when hidden (z-index stacking), so widths are
  // real now; drawing synchronously never leaves an empty well behind.
  renderCharts();
}

function buildEmptyState() {
  const wrap = el("div", "empty-state");
  const inner = el("div", "inner");
  const img = el("img", "logo");
  img.srcset = "assets/logo-96.png 1x, assets/logo-144.png 1.5x, assets/logo-192.png 2x";
  img.src = "assets/logo-96.png";
  img.width = 96;
  img.height = 96;
  img.alt = "";
  inner.append(img, el("h2", "", "No analysis yet"));
  inner.appendChild(el("p", "", "Pick a conversation and a date range on the left and press Start. The chat is saved as a .txt file, and its analysis appears here: who writes most, reply times, when you talk, streaks, top words and emoji."));
  if (S.runs.length) {
    const rec = el("div", "recent");
    rec.appendChild(el("h3", "", "Recent exports"));
    const list = el("div", "recent-list");
    for (const r of S.runs.slice(0, 12)) {
      const row = el("div", "run");
      row.appendChild(el("div", "avatar", initialOf(r.title)));
      const tt = el("div", "tt");
      tt.append(el("div", "t1", r.title || r.threadId), el("div", "t2", (r.range.from || "all") + " .. " + (r.range.to || "now") + "  \u00b7  " + fmtInt(r.count) + " messages  \u00b7  saved " + stampLocal(r.createdAt) + (r.files.txt && r.files.txt.missing ? "  \u00b7  file moved" : "")));
      row.appendChild(tt);
      const open = el("button", "btn", "Open");
      open.addEventListener("click", (e) => {
        e.stopPropagation();
        openRun(r.id, false);
      });
      row.appendChild(open);
      row.addEventListener("click", () => openRun(r.id, false));
      list.appendChild(row);
    }
    rec.appendChild(list);
    inner.appendChild(rec);
  }
  wrap.appendChild(inner);
  return wrap;
}

// -- dashboard ---------------------------------------------------------------------------
let chartJobs = [];

function card(title, hint, opts) {
  const c = el("section", "card");
  const h = el("div", "card-h");
  h.appendChild(el("h2", "", title));
  if (hint) h.appendChild(el("span", "hint", hint));
  c.appendChild(h);
  const body = el("div", "card-b");
  c.appendChild(body);
  if (opts && opts.table) {
    const btn = el("button", "btn", "Table");
    btn.title = "Show the numbers behind this chart";
    let tableOn = false;
    btn.addEventListener("click", () => {
      tableOn = !tableOn;
      btn.classList.toggle("on", tableOn);
      btn.textContent = tableOn ? "Chart" : "Table";
      body.replaceChildren();
      if (tableOn) body.appendChild(opts.table());
      else {
        opts.chart(body);
        renderCharts();
      }
    });
    h.appendChild(btn);
    opts.chart(body);
  }
  return { card: c, body };
}

function legend(series) {
  const l = el("div", "legend");
  for (const s of series) {
    const it = el("span");
    const sw = el("i");
    sw.style.background = seriesVar(s.slot);
    it.append(sw, document.createTextNode(s.label + (s.isMe ? " (you)" : "")));
    l.appendChild(it);
  }
  return l;
}

// headers: "label" or ["label", "what it means"] (shown as a tooltip);
// classes: optional per-column class ("opt" columns hide on narrow windows)
function table(headers, rows, classes) {
  const wrap = el("div", "tbl-wrap");
  const t = el("table", "tbl");
  const tr = el("tr");
  headers.forEach((h, i) => {
    const th = el("th", (classes && classes[i]) || "", Array.isArray(h) ? h[0] : h);
    if (Array.isArray(h)) th.title = h[1];
    tr.appendChild(th);
  });
  const thead = el("thead");
  thead.appendChild(tr);
  t.appendChild(thead);
  const tb = el("tbody");
  for (const r of rows) {
    const row = el("tr");
    r.forEach((v, i) => {
      const td = el("td", (classes && classes[i]) || "");
      if (v instanceof Node) td.appendChild(v);
      else td.textContent = v;
      row.appendChild(td);
    });
    tb.appendChild(row);
  }
  t.appendChild(tb);
  wrap.appendChild(t);
  return wrap;
}

function nameCell(p) {
  const f = document.createDocumentFragment();
  const sw = el("span", "sw");
  sw.style.background = seriesVar(p.slot);
  f.append(sw, el("b", "", p.label));
  if (p.isMe) f.appendChild(el("span", "muted", " (you)"));
  return f;
}

function tile(label, value, sub, hero) {
  const t = el("div", "tile" + (hero ? " hero" : ""));
  t.append(el("div", "l", label), el("div", "v", value), el("div", "s", sub || "\u00a0"));
  if (sub) t.title = label + ": " + value + "\n" + sub;
  return t;
}

function buildDashboard(run) {
  chartJobs = [];
  const a = run.analysis;
  const t = a.totals;
  const h = a.highlights;
  const d = el("div", "dash");

  // header
  const head = el("div", "an-head");
  const left = el("div");
  left.appendChild(el("h1", "", a.meta.title || a.meta.threadId));
  const sub = el("div", "sub");
  const people = a.people.map((p) => p.label + (p.isMe ? " (you)" : "")).join(", ");
  const range = (a.meta.range.from || "the beginning") + " .. " + (a.meta.range.to || "now");
  sub.append(el("b", "", nb(range)), document.createTextNode("  \u00b7  " + people + "  \u00b7  via " + (a.meta.method === "dom" ? "page text" : "Instagram data") + "  \u00b7  times local (" + a.meta.utcOffset + ")"));
  left.appendChild(sub);
  head.appendChild(left);
  d.appendChild(head);
  if (a.meta.approxTimes) d.appendChild(el("div", "notice", "Most messages had no exact time (page-text mode). Times of day come from the date separators Instagram shows, so hour-level figures are approximate."));

  // tiles
  const tiles = el("div", "tiles");
  const mk = t.mediaKinds;
  tiles.append(
    tile("Messages", fmtInt(t.messages), t.events ? "+" + fmtInt(t.events) + " events" : fmtInt(t.calendarDays) + " days in range", true),
    tile("Active days", fmtInt(t.activeDays), "of " + fmtInt(t.calendarDays) + " (" + (t.calendarDays ? Math.round((100 * t.activeDays) / t.calendarDays) : 0) + "%)"),
    tile("Messages / active day", fmtDec(t.perActiveDay), fmtDec(t.perDay) + " per calendar day"),
    tile("Words", fmtInt(t.words), fmtDec(t.messages ? t.words / t.messages : 0) + " per message"),
    tile("Media & shares", fmtInt(t.media + t.shares), [[mk.image, "photos"], [mk.video, "videos"], [mk.audio, "voice"], [mk.gif, "gifs"], [t.shares, "shares"], [t.links, "links"]].filter((x) => x[0]).map((x) => fmtInt(x[0]) + " " + x[1]).join(" \u00b7 ") || "none"),
    tile("Reactions", fmtInt(t.reactions), a.reactions.length ? "top " + a.reactions.slice(0, 3).map((x) => x[0]).join(" ") : "none"),
    tile("Longest streak", h.longestStreak.days ? h.longestStreak.days + (h.longestStreak.days === 1 ? " day" : " days") : "-", h.longestStreak.days ? nb(h.longestStreak.from) + " .. " + nb(h.longestStreak.to) : ""),
    tile("Conversations", fmtInt(h.sessions.count), h.sessions.count ? "avg " + fmtDec(h.sessions.avgMessages) + " msgs" + (a.meta.approxTimes ? "" : ", " + fmtDuration(h.sessions.avgMinutes * 60000)) : "")
  );
  d.appendChild(tiles);

  // participants
  const pc = card("Participants", a.people.length + (a.people.length === 1 ? " person" : " people"));
  const seg = el("div", "segbar");
  const talkers = a.people.filter((p) => p.messages);
  for (const p of talkers) {
    const part = el("div");
    part.style.flex = String(p.messages);
    part.style.background = seriesVar(p.slot);
    part.dataset.label = fmtPct(p.share);
    part.addEventListener("pointermove", (ev) => showTip(ev, (b) => tipRows(b, p.label + (p.isMe ? " (you)" : ""), fmtInt(p.messages) + " messages", [{ color: seriesVar(p.slot), value: fmtPct(p.share), label: "of all messages" }])));
    part.addEventListener("pointerleave", hideTip);
    seg.appendChild(part);
  }
  pc.body.appendChild(seg);
  chartJobs.push(() => {
    for (const part of seg.children) part.textContent = part.clientWidth >= 64 ? part.dataset.label : "";
  });
  pc.body.appendChild(legend(a.series.length > 0 ? a.people.filter((p) => p.messages).map((p) => ({ label: p.label, slot: a.series.some((s) => s.key === p.key) ? p.slot : -1, isMe: p.isMe })) : []));
  const PCOLS = [
    [["msgs", "messages"], (p) => fmtInt(p.messages), true], [["share", "share of all messages"], (p) => fmtPct(p.share), true],
    [["words", "words written"], (p) => fmtInt(p.words), true], [["w/msg", "words per message"], (p) => fmtDec(p.avgWords), true],
    [["photos", "photos sent", "opt"], (p) => fmtInt(p.media.image)], [["videos", "videos sent", "opt"], (p) => fmtInt(p.media.video)],
    [["voice", "voice messages", "opt"], (p) => fmtInt(p.media.audio)], [["gifs", "gifs and stickers", "opt"], (p) => fmtInt(p.media.gif)],
    [["shares", "posts, reels and stories shared", "opt"], (p) => fmtInt(p.shares)], [["links", "outside links", "opt"], (p) => fmtInt(p.links)],
    [["\u2665 in", "reactions received"], (p) => fmtInt(p.reactionsReceived)], [["\u2665 out", "reactions given"], (p) => fmtInt(p.reactionsGiven)],
    [["asks", "questions asked (messages with a ?)"], (p) => fmtInt(p.questions)], [["laughs", "haha / lol / laughing emoji"], (p) => fmtInt(p.laughs)],
    [["night", "share of messages sent 00:00-04:59"], (p) => fmtPct(p.nightShare), true],
  ];
  // A column that is zero for everyone says nothing; keep the table one screen wide.
  const shown = PCOLS.filter(([, f, always]) => always || a.people.some((p) => !/^0(\.0%)?$/.test(f(p))));
  pc.body.appendChild(table(["name"].concat(shown.map((c) => c[0])), a.people.map((p) => [nameCell(p)].concat(shown.map((c) => c[1](p)))), ["", ...shown.map((c) => c[0][2] || "")]));
  d.appendChild(pc.card);

  // timeline
  const unit = a.timeline.unit;
  const tl = a.timeline.buckets;
  const tlCard = card(unit === "day" ? "Messages per day" : unit === "week" ? "Messages per week" : "Messages per month", unit === "week" ? "weeks start Monday" : "", {
    chart: (body) => {
      body.appendChild(legend(a.series));
      const plot = el("div", "plot");
      body.appendChild(plot);
      chartJobs.push(() => columns(plot, {
        height: 170,
        series: a.series,
        buckets: tl.map((b) => ({ counts: b.counts, total: b.total, title: unit === "day" ? longDay(b.startMs) : unit === "week" ? "Week of " + longDay(b.startMs) : MONTHS[new Date(b.startMs).getMonth()] + " " + new Date(b.startMs).getFullYear() })),
        xLabel: (i) => {
          const b = tl[i];
          const dt = new Date(b.startMs);
          return unit === "month" ? MONTHS[dt.getMonth()] + (dt.getMonth() === 0 || i === 0 ? " " + dt.getFullYear() : "") : shortDay(b.startMs);
        },
      }));
    },
    table: () => table(["period"].concat(a.series.map((s) => s.label)).concat(["total"]), tl.map((b) => [unit === "day" ? b.key + " " + WD[new Date(b.startMs).getDay()] : b.key].concat(b.counts.map(fmtInt)).concat([fmtInt(b.total)]))),
  });
  d.appendChild(tlCard.card);

  // hour + weekday
  const two = el("div", "cards2");
  const hourCard = card("By hour of day", "local time", {
    chart: (body) => {
      body.appendChild(legend(a.series));
      const plot = el("div", "plot");
      body.appendChild(plot);
      chartJobs.push(() => columns(plot, {
        height: 150,
        series: a.series,
        buckets: Array.from({ length: 24 }, (_, hr) => ({ counts: a.activity.byHour.map((s) => s[hr]), total: a.activity.hourTotals[hr], title: pad2(hr) + ":00 - " + pad2(hr) + ":59" })),
        xLabel: (i) => (i % 3 === 0 ? pad2(i) : ""),
        everyLabel: true,
      }));
    },
    table: () => table(["hour"].concat(a.series.map((s) => s.label)).concat(["total"]), a.activity.hourTotals.map((n, hr) => [pad2(hr) + ":00"].concat(a.activity.byHour.map((s) => fmtInt(s[hr]))).concat([fmtInt(n)]))),
  });
  const wdCard = card("By weekday", "", {
    chart: (body) => {
      body.appendChild(legend(a.series));
      const plot = el("div", "plot");
      body.appendChild(plot);
      chartJobs.push(() => columns(plot, {
        height: 150,
        series: a.series,
        buckets: a.activity.weekdays.map((w, i) => ({ counts: a.activity.byWeekday.map((s) => s[i]), total: a.activity.weekdayTotals[i], title: w })),
        xLabel: (i) => a.activity.weekdays[i],
        everyLabel: true,
      }));
    },
    table: () => table(["weekday"].concat(a.series.map((s) => s.label)).concat(["total"]), a.activity.weekdayTotals.map((n, i) => [a.activity.weekdays[i]].concat(a.activity.byWeekday.map((s) => fmtInt(s[i]))).concat([fmtInt(n)]))),
  });
  two.append(hourCard.card, wdCard.card);
  d.appendChild(two);

  // heatmap
  const heatCard = card("When you talk", "weekday x hour, all participants", {
    chart: (body) => {
      const plot = el("div", "plot");
      body.appendChild(plot);
      chartJobs.push(() => heatmap(plot, a.activity));
    },
    table: () => {
      const hours = Array.from({ length: 24 }, (_, i) => pad2(i));
      const rows = a.activity.heat.map((row, i) => [a.activity.weekdays[i]].concat(row.map((n) => (n ? fmtInt(n) : ""))));
      return table(["weekday"].concat(hours), rows);
    },
  });
  d.appendChild(heatCard.card);

  // dynamics
  const dyn = card("Conversation dynamics", "a new conversation starts after " + fmtDuration(a.meta.sessionGapMs) + " of silence");
  const facts = el("div", "facts");
  const fact = (k, v, m) => {
    facts.appendChild(el("div", "k", k));
    const vv = el("div", "v", nb(v));
    if (m) vv.appendChild(el("span", "muted", nb(m)));
    facts.appendChild(vv);
  };
  const ls = h.sessions.longest;
  // page-text times are separator-level: durations would read as 0s, so they are left out
  const approx = a.meta.approxTimes;
  fact("Conversations", fmtInt(h.sessions.count), h.sessions.count ? "avg " + fmtDec(h.sessions.avgMessages) + " messages" + (approx ? "" : " over " + fmtDuration(h.sessions.avgMinutes * 60000)) : "");
  if (ls) fact("Longest conversation", fmtInt(ls.messages) + " messages" + (approx ? "" : ", " + fmtDuration(ls.ms)), "started " + stampLocal(ls.start) + " by " + ls.starter);
  if (h.longestStreak.days) fact("Longest daily streak", h.longestStreak.days + " days", h.longestStreak.from + " .. " + h.longestStreak.to);
  if (h.longestSilence) fact("Longest silence", fmtDuration(h.longestSilence.ms), stampLocal(h.longestSilence.from) + " -> " + stampLocal(h.longestSilence.to));
  if (h.busiestDays.length) fact("Busiest day", fmtInt(h.busiestDays[0].n) + " messages", longDay(parseYmd(h.busiestDays[0].day).getTime()));
  if (h.busiestHour !== null) fact("Busiest hour", pad2(h.busiestHour) + ":00", "and busiest weekday " + a.activity.weekdays[h.busiestWeekday]);
  dyn.body.appendChild(facts);
  dyn.body.appendChild(el("div", "", "\u00a0"));
  dyn.body.appendChild(table(
    ["name", "started", "ended", "reply median", "reply p90", "replies timed", "msgs / turn", "longest run"],
    talkers.map((p) => [nameCell(p), fmtInt(p.starts) + (h.sessions.count ? " (" + Math.round((100 * p.starts) / h.sessions.count) + "%)" : ""), fmtInt(p.ends), fmtDuration(p.reply.median), fmtDuration(p.reply.p90), fmtInt(p.reply.n), fmtDec(p.perTurn), fmtInt(p.longestRun)])
  ));
  d.appendChild(dyn.card);

  // words + emoji
  const two2 = el("div", "cards2");
  const wc = card("Top words", "common words removed");
  const cols = el("div", "who-cols");
  const wordCol = (title, slot, words) => {
    const col = el("div", "who-col");
    const h3 = el("h3");
    const sw = el("i");
    sw.style.background = slot === null ? "var(--text-dim)" : seriesVar(slot);
    h3.append(sw, document.createTextNode(title));
    col.appendChild(h3);
    const bars = el("div", "bars-h");
    const max = words.length ? words[0][1] : 1;
    for (const [w, n] of words.slice(0, 10)) {
      const r = el("div", "bh");
      const tr = el("div", "track");
      const fill = el("i");
      fill.style.width = Math.max(2, Math.round((100 * n) / max)) + "%";
      fill.style.background = slot === null ? "var(--text-muted)" : seriesVar(slot);
      tr.appendChild(fill);
      r.append(el("span", "n", w), tr, el("span", "c", fmtInt(n)));
      bars.appendChild(r);
    }
    if (!words.length) bars.appendChild(el("div", "muted", "no words"));
    col.appendChild(bars);
    return col;
  };
  if (talkers.length <= 3) for (const p of talkers) cols.appendChild(wordCol(p.label + (p.isMe ? " (you)" : ""), p.slot, p.topWords));
  else cols.appendChild(wordCol("Everyone", null, a.words));
  wc.body.appendChild(cols);
  const ec = card("Emoji & reactions", "");
  const emoBlock = (title, list) => {
    const col = el("div", "who-col");
    col.appendChild(el("h3", "", title));
    const box = el("div", "emojis");
    for (const [e, n] of list) {
      const chip = el("span", "emo");
      chip.append(el("span", "e", e), el("span", "c", fmtInt(n)));
      box.appendChild(chip);
    }
    if (!list.length) box.appendChild(el("span", "muted", "none"));
    col.appendChild(box);
    col.style.marginBottom = "10px";
    return col;
  };
  ec.body.appendChild(emoBlock("Most used in messages", a.emoji.slice(0, 12)));
  for (const p of talkers.slice(0, 3)) if (p.topEmoji.length) ec.body.appendChild(emoBlock(p.label + (p.isMe ? " (you)" : ""), p.topEmoji.slice(0, 8)));
  ec.body.appendChild(emoBlock("Reactions", a.reactions));
  two2.append(wc.card, ec.card);
  d.appendChild(two2);

  // longest messages
  const lm = talkers.filter((p) => p.longest);
  if (lm.length) {
    const c = card("Longest message", "per person, by words");
    const g = el("div", "who-cols");
    for (const p of lm.slice(0, 4)) {
      const col = el("div", "who-col");
      const h3 = el("h3");
      const sw = el("i");
      sw.style.background = seriesVar(p.slot);
      h3.append(sw, document.createTextNode(p.label + (p.isMe ? " (you)" : "")));
      const q = el("div", "quote", p.longest.text);
      q.appendChild(el("span", "m", p.longest.words + " words" + (p.longest.ms ? " \u00b7 " + stampLocal(p.longest.ms) : "")));
      col.append(h3, q);
      g.appendChild(col);
    }
    c.body.appendChild(g);
    d.appendChild(c.card);
  }
  return d;
}

function renderCharts() {
  for (const job of chartJobs) {
    try {
      job();
    } catch (err) {
      console.error("[igcs] chart failed:", err);
    }
  }
}

// Axis top: the smallest "round" number >= v that splits into 4 clean steps.
function niceMax(v) {
  if (v <= 3) return 4;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  // the peak sits at most 90% up, so its label never rides the top gridline
  for (const m of [1, 1.2, 1.6, 2, 2.4, 3.2, 4, 5, 6, 8, 10, 12, 16]) if (v <= 0.9 * m * p && Number.isInteger((m * p) / 4)) return m * p;
  return 20 * p;
}

// Stacked columns: one series per participant (the fold "Others" last).
// Thin marks (<= 24 px), 2 px surface gap between stacked parts, 4 px rounded
// cap on top, one baseline, hairline grid; the hover target is the whole band.
function columns(plot, o) {
  plot.replaceChildren();
  const W = Math.max(200, plot.clientWidth - 16);
  const H = o.height;
  const left = 36;
  const bottom = 18;
  const top = 6;
  const pw = W - left - 4;
  const ph = H - bottom - top;
  const n = o.buckets.length;
  const max = niceMax(Math.max(1, ...o.buckets.map((b) => b.total)));
  const svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, height: H, role: "img" });
  for (let i = 0; i <= 4; i++) {
    const v = (max * i) / 4;
    if (max < 4 && v % 1) continue;
    const y = top + ph - (ph * i) / 4;
    svgEl("line", { x1: left, x2: W - 4, y1: Math.round(y) + 0.5, y2: Math.round(y) + 0.5, class: i === 0 ? "axis" : "grid" }, svg);
    svgEl("text", { x: left - 6, y: y + 3, "text-anchor": "end", text: fmtInt(v) }, svg);
  }
  const band = pw / Math.max(1, n);
  const bw = Math.max(1, Math.min(24, Math.floor(band * 0.72)));
  const gap = bw >= 4 ? 2 : 0;
  const labelEvery = o.everyLabel ? 1 : Math.max(1, Math.ceil(56 / band));
  o.buckets.forEach((b, i) => {
    const x = left + i * band + (band - bw) / 2;
    const g = svgEl("g", { class: "mark" }, svg);
    let y = top + ph;
    const parts = b.counts.map((c, si) => ({ c, si })).filter((p) => p.c > 0);
    parts.forEach((p, k) => {
      const hgt = (ph * p.c) / max;
      const isTop = k === parts.length - 1;
      const h2 = Math.max(1, hgt - (k > 0 ? gap : 0));
      const y0 = y - hgt + (k > 0 ? 0 : 0);
      const color = seriesVar(o.series[p.si].slot);
      if (isTop && bw >= 6 && h2 >= 5) {
        const r = Math.min(4, bw / 2);
        const yy = y - (k > 0 ? gap : 0) - h2;
        const d = "M" + x + "," + (yy + h2) + " V" + (yy + r) + " Q" + x + "," + yy + " " + (x + r) + "," + yy + " H" + (x + bw - r) + " Q" + (x + bw) + "," + yy + " " + (x + bw) + "," + (yy + r) + " V" + (yy + h2) + " Z";
        svgEl("path", { d, class: "mk", style: { fill: color } }, g);
      } else {
        svgEl("rect", { x, y: y - (k > 0 ? gap : 0) - h2, width: bw, height: h2, class: "mk", style: { fill: color } }, g);
      }
      y = y0;
    });
    const hit = svgEl("rect", { x: left + i * band, y: top, width: band, height: ph + 2, class: "hit" }, g);
    hit.addEventListener("pointermove", (ev) => showTip(ev, (box) => tipRows(box, b.title, fmtInt(b.total) + (b.total === 1 ? " message" : " messages"), o.series.map((s, si) => ({ color: seriesVar(s.slot), value: fmtInt(b.counts[si]), label: s.label })).filter((r, si) => b.counts[si] > 0))));
    hit.addEventListener("pointerleave", hideTip);
    if (i % labelEvery === 0) {
      const lbl = o.xLabel(i);
      if (lbl) svgEl("text", { x: left + i * band + band / 2, y: H - 4, "text-anchor": "middle", class: "lbl", text: lbl }, svg);
    }
  });
  // label the tallest bucket once (selective direct label)
  if (n > 1) {
    let bi = 0;
    o.buckets.forEach((b, i) => {
      if (b.total > o.buckets[bi].total) bi = i;
    });
    const b = o.buckets[bi];
    if (b.total > 0) {
      const x = left + bi * band + band / 2;
      const y = top + ph - (ph * b.total) / max - 4;
      svgEl("text", { x: Math.min(W - 16, Math.max(left + 10, x)), y: Math.max(10, y), "text-anchor": "middle", class: "val", text: fmtInt(b.total) }, svg);
    }
  }
  plot.appendChild(svg);
}

function heatmap(plot, act) {
  plot.replaceChildren();
  const W = Math.max(300, plot.clientWidth - 16);
  const left = 36;
  const top = 4;
  const bottom = 18;
  const gap = 2;
  const cw = (W - left - 4) / 24;
  const ch = Math.max(14, Math.min(22, cw * 0.62));
  const H = top + 7 * ch + bottom;
  const max = Math.max(1, ...act.heat.flat());
  const svg = svgEl("svg", { viewBox: "0 0 " + W + " " + H, height: H, role: "img" });
  const level = (n) => (n <= 0 ? 0 : Math.min(5, 1 + Math.floor((4.999 * n) / max)));
  act.heat.forEach((row, wd) => {
    svgEl("text", { x: left - 6, y: top + wd * ch + ch / 2 + 3, "text-anchor": "end", class: "lbl", text: act.weekdays[wd] }, svg);
    row.forEach((n, hr) => {
      const r = svgEl("rect", { x: left + hr * cw + gap / 2, y: top + wd * ch + gap / 2, width: Math.max(1, cw - gap), height: ch - gap, class: "cell", style: { fill: "var(--heat-" + level(n) + ")" } }, svg);
      r.addEventListener("pointermove", (ev) => showTip(ev, (box) => tipRows(box, act.weekdays[wd] + " " + pad2(hr) + ":00 - " + pad2(hr) + ":59", fmtInt(n) + (n === 1 ? " message" : " messages"), [])));
      r.addEventListener("pointerleave", hideTip);
    });
  });
  for (let hr = 0; hr < 24; hr += 3) svgEl("text", { x: left + hr * cw + cw / 2, y: H - 4, "text-anchor": "middle", class: "lbl", text: pad2(hr) }, svg);
  const scale = el("div", "legend");
  const hs = el("div", "heat-scale");
  hs.appendChild(document.createTextNode("fewer"));
  for (let i = 0; i <= 5; i++) {
    const sw = el("i");
    sw.style.background = "var(--heat-" + i + ")";
    hs.appendChild(sw);
  }
  hs.appendChild(document.createTextNode("more (max " + fmtInt(max) + ")"));
  scale.appendChild(hs);
  plot.append(scale, svg);
}

let resizeTimer = null;
new ResizeObserver(() => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (S.pane === "analysis" && S.run) renderCharts();
    if (S.pane === "transcript") drawTranscript();
  }, 120);
}).observe($("stage"));

// -- transcript (virtualised) -----------------------------------------------------------------
const TR = { lines: [], matches: [], cur: -1, query: "", lineH: 18, viewer: "" };
function renderTranscript() {
  const empty = !S.run;
  $("tr-empty").hidden = !empty;
  for (const id of ["tr-find", "tr-prev", "tr-next"]) $(id).disabled = empty;
  if (empty) {
    TR.lines = [];
    S.transcript = null;
    $("tr-info").textContent = "";
    $("tr-count").textContent = "";
  } else if (S.transcript !== S.run.id) {
    S.transcript = S.run.id;
    TR.lines = S.run.transcript.replace(/^\uFEFF/, "").split(/\r?\n/);
    TR.viewer = S.run.meta.viewer || "";
    $("tr-info").textContent = fmtInt(S.run.meta.message_count) + " messages \u00b7 " + fmtInt(TR.lines.length) + " lines";
    $("tr-info").title = $("tr-info").textContent;
    $("tr-view").scrollTop = 0;
    runFind();
  }
  TR.lineH = parseFloat(themeVar("--line-h")) || 18;
  $("tr-spacer").style.height = TR.lines.length * TR.lineH + "px";
  drawTranscript();
}

const MSG_RX = /^(\[[0-9:-]{5}\]) ([^:]+?): /;
function appendHighlighted(parent, text, offset, lineIdx) {
  if (!TR.query) {
    parent.appendChild(document.createTextNode(text));
    return;
  }
  const q = TR.query;
  const low = text.toLowerCase();
  let pos = 0;
  for (;;) {
    const i = low.indexOf(q, pos);
    if (i < 0) break;
    if (i > pos) parent.appendChild(document.createTextNode(text.slice(pos, i)));
    const m = el("mark", "", text.slice(i, i + q.length));
    const cur = TR.matches[TR.cur];
    if (cur && cur.line === lineIdx && cur.start === offset + i) m.className = "cur";
    parent.appendChild(m);
    pos = i + q.length;
  }
  if (pos < text.length) parent.appendChild(document.createTextNode(text.slice(pos)));
}

function drawTranscript() {
  const view = $("tr-view");
  const box = $("tr-lines");
  box.replaceChildren();
  const first = Math.max(0, Math.floor(view.scrollTop / TR.lineH) - 5);
  const last = Math.min(TR.lines.length, Math.ceil((view.scrollTop + view.clientHeight) / TR.lineH) + 5);
  let inHeader = true;
  for (let i = 0; i < last; i++) {
    if (/^={20,}/.test(TR.lines[i])) {
      inHeader = false;
      if (i >= first) break;
    }
  }
  for (let i = first; i < last; i++) {
    const text = TR.lines[i];
    const ln = el("div", "ln");
    ln.style.top = i * TR.lineH + "px";
    ln.appendChild(el("span", "no", String(i + 1)));
    const m = MSG_RX.exec(text);
    if (m) {
      const ts = el("span", "ts");
      appendHighlighted(ts, m[1], 0, i);
      const who = el("span", "who" + (m[2] === TR.viewer ? " me" : ""));
      appendHighlighted(who, m[2], m[1].length + 1, i);
      ln.append(ts, document.createTextNode(" "), who);
      appendHighlighted(ln, text.slice(m[1].length + 1 + m[2].length), m[1].length + 1 + m[2].length, i);
    } else {
      if (/^--- /.test(text)) ln.classList.add("day");
      else if (/^ {8}/.test(text)) ln.classList.add("sub");
      else if (i < 12 && inHeader) ln.classList.add("head");
      appendHighlighted(ln, text, 0, i);
    }
    box.appendChild(ln);
  }
}
$("tr-view").addEventListener("scroll", drawTranscript);

function runFind() {
  TR.query = $("tr-find").value.trim().toLowerCase();
  TR.matches = [];
  TR.cur = -1;
  if (TR.query) {
    TR.lines.forEach((line, li) => {
      const low = line.toLowerCase();
      for (let i = low.indexOf(TR.query); i >= 0 && TR.matches.length < 20000; i = low.indexOf(TR.query, i + TR.query.length)) TR.matches.push({ line: li, start: i });
    });
    if (TR.matches.length) TR.cur = 0;
  }
  updateFindCount();
  if (TR.cur >= 0) scrollToMatch();
  else drawTranscript();
}
function updateFindCount() {
  const none = !!TR.query && !TR.matches.length;
  $("tr-count").textContent = !TR.query ? "" : TR.matches.length ? TR.cur + 1 + " / " + fmtInt(TR.matches.length) : "no matches";
  $("tr-count").classList.toggle("nomatch", none);
  $("tr-find").classList.toggle("nomatch", none);
}
function scrollToMatch() {
  const m = TR.matches[TR.cur];
  if (!m) return;
  const view = $("tr-view");
  const y = m.line * TR.lineH;
  if (y < view.scrollTop + TR.lineH * 2 || y > view.scrollTop + view.clientHeight - TR.lineH * 3) view.scrollTop = Math.max(0, y - view.clientHeight / 3);
  updateFindCount();
  drawTranscript();
}
function stepMatch(d) {
  if (!TR.matches.length) return;
  TR.cur = (TR.cur + d + TR.matches.length) % TR.matches.length;
  scrollToMatch();
}
let findTimer = null;
$("tr-find").addEventListener("input", () => {
  clearTimeout(findTimer);
  findTimer = setTimeout(runFind, 150);
});
$("tr-find").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    stepMatch(e.shiftKey ? -1 : 1);
  } else if (e.key === "Escape") {
    $("tr-find").value = "";
    runFind();
  }
});
$("tr-prev").addEventListener("click", () => stepMatch(-1));
$("tr-goto-analysis").addEventListener("click", () => showPane("analysis"));
$("tr-next").addEventListener("click", () => stepMatch(1));

// -- keyboard --------------------------------------------------------------------------------
document.addEventListener("keydown", (e) => {
  if (e.ctrlKey && (e.key === "f" || e.key === "F")) {
    e.preventDefault();
    showPane("transcript");
    $("tr-find").focus();
    $("tr-find").select();
  } else if (e.ctrlKey && /^[1-3]$/.test(e.key)) {
    e.preventDefault();
    showPane(["ig", "analysis", "transcript"][Number(e.key) - 1]);
  }
});

// -- boot ---------------------------------------------------------------------------------------
async function boot() {
  const init = await api.init();
  $("ver").textContent = "v" + init.version;
  S.settings = init.settings;
  S.inboxCollapsed = init.settings.inboxCollapsed === true;
  S.igFocus = init.settings.igFocus !== false;
  applyIgFocus();
  $("method").value = init.settings.method;
  $("opt-media").checked = init.settings.includeMedia;
  $("opt-analysis").checked = init.settings.writeAnalysis;
  showOutDir(init.outDir);
  const r = init.settings.range;
  if (init.settings.preset && init.settings.preset !== "") applyPreset(init.settings.preset);
  else if (r && (r.from || r.to)) {
    $("from").value = r.from;
    $("to").value = r.to;
    S.preset = "";
    rangeChanged(true);
  } else applyPreset("30");
  $("st-tz").textContent = "times: local " + utcLabel();
  $("st-data").textContent = "data: " + init.dataDir;
  S.runs = init.history;
  renderRunSelect();
  renderAnalysis();
  applyIgState(init.ig);
  if (init.job && init.job.state !== "idle") {
    lastJobState = init.job.state;
    applyJob(init.job);
  }
  window.__igcs = {
    ready: true,
    snapshot: () => ({
      pane: S.pane, signedIn: S.ig.signedIn, viewer: S.viewer, inbox: S.inbox.threads.length, inboxError: S.inbox.error,
      target: S.target, from: $("from").value, to: $("to").value, job: S.job, run: S.run ? { id: S.run.id, count: S.run.meta.message_count } : null,
      runs: S.runs.length, startDisabled: $("start").disabled, why: $("why").textContent,
    }),
  };
}

function utcLabel() {
  const off = -new Date().getTimezoneOffset();
  const a = Math.abs(off);
  return "UTC" + (off >= 0 ? "+" : "-") + pad2(Math.floor(a / 60)) + ":" + pad2(a % 60);
}

boot().catch((err) => {
  console.error("[igcs] boot failed:", err);
  status("Startup failed: " + err.message);
});
