/**
 * lib/gql.js -- Instagram's web DMs, as they work since the direct_v2 REST
 * endpoints were switched off for the web (they answer 404 "Page Not Found",
 * verified 2026-12-14 from Instagram's own page context).
 *
 * The web client now reads DMs through GraphQL POSTs to /api/graphql:
 *   PolarisDirectInboxQuery     the inbox (threads, last activity)
 *   IGDThreadDetailQuery        one thread: meta + newest page of messages
 *   IGDMessageListOffMsysQuery  older pages: {after: end_cursor, first, id}
 * Each request carries the page's session tokens (fb_dtsg, lsd, __rev, ...)
 * and a doc_id that changes when Instagram deploys. So this module never
 * invents a request: main records the page's OWN requests (TemplateBook, fed
 * from a DevTools observer on the webview) and replays them from inside the
 * page with only the variables changed. KNOWN_DOCS are the ids seen on
 * 2026-12-14, used only until the page has shown us its current ones.
 *
 * Pure: no Electron, no network. The transport is injected (post), which is
 * what lets test/gql.test.js run all of it against a fake.
 */
"use strict";

const R = require("./records.js");

const GRAPHQL_PATH = "/api/graphql";
const OPS = {
  inbox: "PolarisDirectInboxQuery",
  thread: "IGDThreadDetailQuery",
  messages: "IGDMessageListOffMsysQuery",
};
const KNOWN_DOCS = {
  PolarisDirectInboxQuery: "30045970898424867",
  IGDThreadDetailQuery: "29251507271144508",
  IGDMessageListOffMsysQuery: "40498074069838002",
};
// Form fields that belong to ONE request, never copied onto another op.
const PER_REQUEST_FIELDS = new Set(["fb_api_req_friendly_name", "variables", "doc_id", "__crn", "qpl_active_flow_ids", "fb_api_analytics_tags"]);
// Request headers worth replaying (the browser sets the rest itself).
const HEADER_KEEP = /^(x-ig-app-id|x-asbd-id|x-fb-lsd|x-ig-max-touch-points|x-csrftoken|content-type)$/i;

/** GraphQL responses may be prefixed with for (;;); and stream extra JSON lines. */
function parseGqlText(text) {
  const clean = String(text || "").replace(/^for \(;;\);/, "").trim();
  if (!clean) return null;
  const first = clean.split(/\r?\n/)[0];
  try {
    return JSON.parse(first);
  } catch (err) {
    try {
      return JSON.parse(clean);
    } catch (err2) {
      return null;
    }
  }
}

/**
 * The page's own GraphQL requests, newest per operation. `record` takes what
 * a DevTools Network.requestWillBeSent gives (url, method, headers, postData).
 */
class TemplateBook {
  constructor() {
    this.byOp = new Map();
    this.common = null;
    this.updatedAt = 0;
  }

  record(req) {
    if (!req || req.method !== "POST" || !/\/api\/graphql\/?$/.test(String(req.url).replace(/\?.*$/, ""))) return null;
    const params = new URLSearchParams(req.postData || "");
    const op = params.get("fb_api_req_friendly_name");
    if (!op || !params.get("doc_id") || !params.get("fb_dtsg")) return null;
    let variables = {};
    try {
      variables = JSON.parse(params.get("variables") || "{}") || {};
    } catch (err) {
      variables = {};
    }
    const headers = {};
    for (const [k, v] of Object.entries(req.headers || {})) if (HEADER_KEEP.test(k)) headers[k.toLowerCase()] = v;
    const form = {};
    for (const [k, v] of params) form[k] = v;
    const t = { op, docId: params.get("doc_id"), form, headers, variables, at: Date.now() };
    this.byOp.set(op, t);
    this.common = t;
    this.updatedAt = t.at;
    return t;
  }

  has(op) {
    return this.byOp.has(op);
  }

  ready() {
    return !!this.common;
  }

  /**
   * Builds a replay of `op` with `variables`: the op's own template when we
   * have one, else the latest template of any op with this op's doc id.
   */
  build(op, variables) {
    const own = this.byOp.get(op);
    const base = own || this.common;
    if (!base) return null;
    const form = {};
    for (const [k, v] of Object.entries(base.form)) if (own || !PER_REQUEST_FIELDS.has(k)) form[k] = v;
    form.fb_api_req_friendly_name = op;
    form.doc_id = own ? own.docId : KNOWN_DOCS[op];
    form.variables = JSON.stringify(variables);
    if (!form.doc_id) return null;
    const headers = Object.assign({ "content-type": "application/x-www-form-urlencoded" }, base.headers, { "x-fb-friendly-name": op });
    if (form.lsd) headers["x-fb-lsd"] = form.lsd;
    return { path: GRAPHQL_PATH, body: new URLSearchParams(form).toString(), headers, docId: form.doc_id, fromOwn: !!own };
  }

  variablesOf(op) {
    const t = this.byOp.get(op);
    return t ? JSON.parse(JSON.stringify(t.variables)) : null;
  }

  // relay provider flags (__relay_internal__pv__*) from any template, so a
  // constructed request asks for the same fields the page would.
  providers() {
    const out = {};
    for (const t of this.byOp.values()) for (const [k, v] of Object.entries(t.variables)) if (k.startsWith("__relay_internal__pv__")) out[k] = v;
    return out;
  }
}

class GqlError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code || "gql";
  }
}

/**
 * Runs one replayed query. post(path, body, headers) resolves
 * { ok, status, text, page } (page: true when HTML came back).
 */
async function call(book, post, op, variables) {
  const req = book.build(op, variables);
  if (!req) throw new GqlError("Instagram's page has not made a GraphQL request yet -- open Messages in the Instagram tab", "template");
  const res = await post(req.path, req.body, req.headers);
  if (!res) throw new GqlError("no answer from the Instagram tab", "tab");
  if (res.status === 429) throw new GqlError("Instagram is rate limiting this account. Wait a few minutes, then try again.", "rate");
  if (res.page || res.status === 401 || res.status === 403) throw new GqlError("Instagram refused the request (HTTP " + res.status + "). Sign in again in the Instagram tab.", "auth");
  if (!res.ok) throw new GqlError("Instagram answered HTTP " + res.status + " to " + op, "http");
  const json = parseGqlText(res.text);
  if (!json) throw new GqlError("Instagram's answer to " + op + " was not readable", "parse");
  if (json.errors && json.errors.length && !json.data) {
    const msg = json.errors.map((e) => e.message || e.summary || "error").join("; ");
    throw new GqlError(op + " failed: " + msg, /doc|persisted|not found/i.test(msg) ? "doc" : "gql");
  }
  if (json.error && !json.data) throw new GqlError(op + " failed: " + (json.errorSummary || json.error), json.error === 1357001 ? "auth" : "gql");
  return { json, req };
}

// -- reading responses -------------------------------------------------------------

function msOf(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function threadNodeOf(json) {
  const d = json && json.data;
  if (!d) return null;
  const t = d.get_slide_thread_nullable || d.get_slide_thread || d.slide_thread || null;
  return t ? t.as_ig_direct_thread || t : null;
}

/** Message edges + page_info wherever a slide_messages connection sits. */
function messageConnectionOf(json) {
  let found = null;
  const walk = (v, depth) => {
    if (found || !v || typeof v !== "object" || depth > 8) return;
    if (v.slide_messages && Array.isArray(v.slide_messages.edges)) {
      found = v.slide_messages;
      return;
    }
    if (Array.isArray(v.edges) && v.page_info && v.edges.some((e) => e && e.node && e.node.message_id)) {
      found = v;
      return;
    }
    for (const k of Object.keys(v)) walk(v[k], depth + 1);
  };
  walk(json && json.data, 0);
  return found;
}

function usersOfThread(t) {
  return (t.users || []).map((u) => ({
    id: String(u.id || u.pk || ""),
    fbid: String(u.interop_messaging_user_fbid || u.fbid_v2 || ""),
    username: u.username || "",
    fullName: u.full_name || "",
  }));
}

function viewerOfThread(t) {
  const v = t.viewer || {};
  return { id: String(v.id || t.viewer_id || ""), fbid: String(v.interop_messaging_user_fbid || ""), username: v.username || "", fullName: v.full_name || "" };
}

function threadTitleOf(t, users) {
  return t.thread_title || users.map((u) => u.username).filter(Boolean).join(", ") || "";
}

/** Inbox response -> picker rows + viewer. */
function readInbox(json) {
  const box = json && json.data && (json.data.get_slide_mailbox_for_iris_subscription || json.data.get_slide_mailbox);
  const conn = box && box.threads_by_folder;
  const threads = [];
  let viewer = null;
  for (const e of (conn && conn.edges) || []) {
    const t = e && e.node && (e.node.as_ig_direct_thread || e.node);
    if (!t || !(t.thread_key || t.thread_fbid || t.id)) continue;
    const users = usersOfThread(t);
    if (!viewer && t.viewer) viewer = viewerOfThread(t);
    const last = t.slide_messages && t.slide_messages.edges && t.slide_messages.edges[0] && t.slide_messages.edges[0].node;
    threads.push({
      threadId: String(t.thread_key || t.thread_fbid || t.id),
      v2Id: String(t.thread_id || ""),
      title: threadTitleOf(t, users),
      users: users.map((u) => ({ username: u.username, fullName: u.fullName })),
      isGroup: !!t.is_group,
      lastMs: msOf(t.last_activity_timestamp_ms),
      lastText: last && typeof last.text_body === "string" ? last.text_body.replace(/\s+/g, " ").slice(0, 80) : "",
      unread: !!t.marked_as_unread,
    });
  }
  return { threads, viewer, hasMore: !!(conn && conn.page_info && conn.page_info.has_next_page), cursor: (conn && conn.page_info && conn.page_info.end_cursor) || "" };
}

// -- message normalisation -----------------------------------------------------------

function firstUrl(...cands) {
  for (const c of cands) {
    if (!c) continue;
    if (typeof c === "string" && /^https?:\/\//.test(c)) return c;
    if (typeof c === "object") {
      const u = c.url || c.uri || c.src || (c.image && (c.image.url || c.image.uri)) || (c.preview_image && (c.preview_image.url || c.preview_image.uri));
      if (typeof u === "string" && /^https?:\/\//.test(u)) return u;
    }
  }
  return "";
}

const KIND_BY_TYPENAME = [
  [/video/i, "video"],
  [/audio|voice/i, "audio"],
  [/gif|sticker|animated/i, "gif"],
  [/image|photo/i, "image"],
];

function kindOf(name) {
  for (const [rx, k] of KIND_BY_TYPENAME) if (rx.test(name || "")) return k;
  return "";
}

// Collects attachments from the content object without depending on one
// exact schema: any object carrying a media-ish __typename and a URL.
function mediaOf(content) {
  const out = [];
  const seen = new Set();
  const walk = (v, depth, hint) => {
    if (!v || typeof v !== "object" || depth > 6) return;
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1, hint);
      return;
    }
    const name = v.__typename || hint || "";
    const kind = kindOf(name) || kindOf(hint);
    const url = firstUrl(v.playable_url, v.video_url, v.audio_url, v.playable_url_original, v.image_url_full, v.original_image, v.large_preview, v.preview_image, v.image, v.url);
    if (kind && url && !seen.has(url)) {
      seen.add(url);
      out.push({ kind, url });
      return;
    }
    for (const k of Object.keys(v)) {
      if (k === "xma" || k === "sender" || k === "replied_to_message") continue;
      walk(v[k], depth + 1, /attachment|media|image|video|audio|voice|sticker|gif/i.test(k) ? k : hint);
    }
  };
  walk(content, 0, "");
  return out;
}

const TYPE_MAP = [
  [/admin|_log|action|system|event/i, "action_log"],
  [/xma|share|story|reel|clip|post|profile/i, "share"],
  [/like|heart/i, "like"],
  [/voice|audio/i, "voice_media"],
  [/sticker|gif|animated/i, "animated_media"],
  [/video|image|photo|media|attachment/i, "media"],
  [/link/i, "link"],
  [/text/i, "text"],
];

function simpleType(node) {
  const c = node.content || {};
  const name = String(c.__typename || "");
  if (/AdminText/i.test(name)) return "action_log";
  if (/XMA/i.test(name)) return "share";
  const raw = String(node.content_type || name);
  for (const [rx, t] of TYPE_MAP) if (rx.test(raw)) return t;
  return raw ? raw.toLowerCase() : "unknown";
}

function reactionsOf(node, nameOf) {
  const list = (node.msg_reactions && node.msg_reactions.length ? node.msg_reactions : node.reactions) || [];
  const out = [];
  for (const r of list) {
    if (!r || typeof r !== "object") continue;
    const emoji = r.reaction || r.emoji || r.reaction_emoji || (r.reaction_info && r.reaction_info.emoji) || "\u2764\uFE0F";
    const senderId = String(r.sender_fbid || r.actor_fbid || r.sender_id || (r.sender && (r.sender.id || r.sender.fbid)) || (r.actor && r.actor.id) || "");
    const name = (r.sender && r.sender.user_dict && r.sender.user_dict.username) || (r.actor && r.actor.username) || nameOf(senderId) || senderId || "unknown";
    if (typeof r.count === "number" && r.count > 1 && !senderId) {
      for (let i = 0; i < r.count; i++) out.push({ emoji, sender: "" });
    } else out.push({ emoji, sender: name });
  }
  return out;
}

/**
 * One slide message node -> the record shape of lib/records.js.
 * ctx: { viewer: {id, fbid, username}, nameOf(fbid) }
 */
function normalizeSlideMessage(node, ctx) {
  const sender = node.sender || {};
  const ud = sender.user_dict || {};
  const senderFbid = String(node.sender_fbid || sender.id || "");
  const v = ctx.viewer || {};
  const isMe = (!!v.fbid && senderFbid === v.fbid) || (!!v.id && String(sender.igid || "") === v.id);
  const username = ud.username || ctx.nameOf(senderFbid) || (isMe && v.username) || sender.name || senderFbid || "unknown";
  const c = node.content || {};
  const x = c.xma || null;
  // The sender's own words only. A shared post's caption and author are kept
  // apart (share_title / share_from): they are someone else's text, and
  // counting them would make "shared" the top word of every chat.
  let text = typeof node.text_body === "string" ? node.text_body : "";
  if (!text && typeof c.text_body === "string") text = c.text_body;
  let type = simpleType(node);
  let link = "";
  let shareFrom = "";
  let shareTitle = "";
  const media = [];
  if (x) {
    link = typeof x.target_url === "string" ? x.target_url : "";
    shareFrom = String(x.header_title_text || x.xmaHeaderTitle || "");
    shareTitle = String(x.title_text || x.xmaTitle || x.caption_body_text || c.xma_text_body || "").trim();
    let host = "";
    try {
      host = link ? new URL(link).hostname : "";
    } catch (err) {
      host = "";
    }
    if (type === "share" && host && !/(^|\.)instagram\.com$/.test(host)) type = "link";
    const img = firstUrl(x.preview_image, x.xmaPreviewImage);
    if (img) media.push({ kind: "preview", url: img });
  } else {
    for (const m of mediaOf(c)) media.push(m);
  }
  if (!text && Array.isArray(c.text_fragments)) text = c.text_fragments.map((f) => (f && f.plaintext) || "").join("").trim();
  const rt = node.replied_to_message;
  let reply = null;
  if (rt && typeof rt === "object") {
    const rs = rt.sender || {};
    reply = {
      id: String(rt.message_id || rt.id || node.replied_to_message_id || ""),
      sender: (rs.user_dict && rs.user_dict.username) || ctx.nameOf(String(rt.sender_fbid || rs.id || "")) || rs.name || "",
      text: typeof rt.text_body === "string" ? rt.text_body : (rt.content && typeof rt.content.text_body === "string" ? rt.content.text_body : ""),
    };
  } else if (node.replied_to_message_id) {
    reply = { id: String(node.replied_to_message_id), sender: "", text: "" };
  }
  if (node.tombstone_reason && !text) text = "[message unavailable]";
  return {
    id: String(node.message_id || node.id || ""),
    timestamp: R.tsToIso(node.timestamp_ms),
    time_label: "",
    sender_id: senderFbid,
    sender: username,
    sender_name: ud.full_name || (sender.name && sender.name !== username ? sender.name : ""),
    is_me: isMe,
    type,
    raw_type: String(node.content_type || c.__typename || ""),
    text,
    link,
    share_from: shareFrom,
    share_title: shareTitle.length > 300 ? shareTitle.slice(0, 297) + "..." : shareTitle,
    media,
    reactions: reactionsOf(node, ctx.nameOf),
    reply_to: reply,
  };
}

/**
 * Pages one thread inside a date range through GraphQL.
 * opts: { book, post, threadFbid, range, nowMs, sleep, delayMs, isCancelled,
 *         onProgress(p), log(msg), viewer }
 */
async function scrapeThreadGql(opts) {
  const b = R.rangeBounds(opts.range);
  const isCancelled = opts.isCancelled || (() => false);
  const progress = opts.onProgress || (() => {});
  const log = opts.log || (() => {});
  const delay = opts.delayMs || [700, 1300];
  const jitter = () => delay[0] + Math.random() * (delay[1] - delay[0]);
  const cancelled = () => Object.assign(new GqlError("Cancelled", "cancelled"));
  const nowMs = Number(opts.nowMs) || Date.now();

  if (isCancelled()) throw cancelled();
  const threadVars = Object.assign({}, opts.book.variablesOf(OPS.thread) || opts.book.providers(), { min_uq_seq_id: null, thread_fbid: String(opts.threadFbid) });
  const first = await call(opts.book, opts.post, OPS.thread, threadVars);
  const t = threadNodeOf(first.json);
  if (!t) throw new GqlError("Instagram returned no conversation for this id (it may be end-to-end encrypted -- use Page text)", "unreachable");
  const users = usersOfThread(t);
  const viewer = viewerOfThread(t);
  if (!viewer.username && opts.viewer && opts.viewer.username) viewer.username = opts.viewer.username;
  const byFbid = new Map();
  for (const u of users) {
    if (u.fbid) byFbid.set(u.fbid, u.username);
    if (u.id) byFbid.set(u.id, u.username);
  }
  if (viewer.fbid && viewer.username) byFbid.set(viewer.fbid, viewer.username);
  const ctx = { viewer, nameOf: (id) => byFbid.get(String(id)) || "" };

  const kept = new Map();
  let pages = 0;
  let fetched = 0;
  let newestMs = null;
  let oldestMs = null;
  const fraction = () => {
    if (!b.fromMs || oldestMs === null) return null;
    const top = Math.min(newestMs !== null ? newestMs : nowMs, b.toMs, nowMs);
    if (top <= b.fromMs) return 1;
    return Math.max(0, Math.min(1, (top - oldestMs) / (top - b.fromMs)));
  };
  const take = (conn) => {
    let reachedStart = false;
    for (const e of (conn && conn.edges) || []) {
      const n = e && e.node;
      if (!n || !(n.message_id || n.id)) continue;
      fetched++;
      const ms = msOf(n.timestamp_ms);
      if (ms !== null) {
        if (newestMs === null || ms > newestMs) newestMs = Math.min(ms, b.toMs);
        if (oldestMs === null || ms < oldestMs) oldestMs = ms;
        if (ms < b.fromMs) {
          reachedStart = true;
          continue;
        }
        if (ms > b.toMs) continue;
      }
      const rec = normalizeSlideMessage(n, ctx);
      if (rec.id && !kept.has(rec.id)) kept.set(rec.id, rec);
      else if (!rec.id) kept.set("anon-" + kept.size, rec);
    }
    return reachedStart;
  };

  let conn = messageConnectionOf(first.json);
  for (;;) {
    pages++;
    const reachedStart = take(conn);
    const skipping = kept.size === 0 && oldestMs !== null && oldestMs > b.toMs;
    progress({
      phase: skipping ? "Skipping messages newer than " + b.to + " (at " + R.ymd(oldestMs) + ")" : "Reading page " + pages + (oldestMs !== null ? " (back to " + R.ymd(oldestMs) + ")" : ""),
      pages, fetched, kept: kept.size, oldestMs, fraction: fraction(),
    });
    const pi = (conn && conn.page_info) || {};
    if (reachedStart) {
      log("Reached " + (b.from || "the start") + " after " + pages + " page(s)");
      break;
    }
    if (!pi.has_next_page || !pi.end_cursor) {
      log("Reached the first message of the conversation after " + pages + " page(s)");
      break;
    }
    if (isCancelled()) throw cancelled();
    await opts.sleep(jitter());
    if (isCancelled()) throw cancelled();
    const listVars = Object.assign({}, opts.book.providers(), opts.book.variablesOf(OPS.messages) || { before: null, first: 20, last: null, newer_than_message_id: null, older_than_message_id: null }, {
      after: pi.end_cursor, id: String(t.thread_fbid || t.thread_key || opts.threadFbid),
    });
    for (const k of Object.keys(listVars)) if (k.startsWith("__relay_internal__pv__") && !(k in (opts.book.variablesOf(OPS.messages) || {})) && !/InitialMessagePageCount|StoryReplyGrouping/.test(k)) delete listVars[k];
    const next = await call(opts.book, opts.post, OPS.messages, listVars);
    conn = messageConnectionOf(next.json);
    if (!conn) throw new GqlError("Instagram's older-messages answer had no messages in it", "parse");
  }

  const messages = R.sortChronological([...kept.values()]);
  const names = {};
  for (const u of users) if (u.username && u.fullName) names[u.username] = u.fullName;
  return {
    meta: {
      title: threadTitleOf(t, users),
      thread_id: String(t.thread_key || t.thread_fbid || opts.threadFbid),
      participants: users.filter((u) => !(viewer.id && u.id === viewer.id)).map((u) => u.username).filter(Boolean),
      participant_names: names,
      viewer: viewer.username || "",
      is_group: !!t.is_group,
    },
    messages,
    pages,
    fetched,
  };
}

module.exports = {
  GRAPHQL_PATH, OPS, KNOWN_DOCS, TemplateBook, GqlError, parseGqlText, call,
  readInbox, threadNodeOf, messageConnectionOf, normalizeSlideMessage, scrapeThreadGql, mediaOf,
};
