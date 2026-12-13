// tools/fake-ig.js -- a deterministic fake of the parts of Instagram's web API
// this app uses (direct_v2 inbox + threads with cursor paging), shared by
// test/scrape.test.js (plain Node) and tools/harness.js / tools/shoot.js
// (served to the real app through CDP request interception).
//
// Nothing here is Instagram's data or markup: generated people, generated
// chat, generated pages.

"use strict";

const VIEWER = { pk: 111, username: "me.myself", full_name: "Me Myself" };
const PEOPLE = {
  maya: { pk: 222, username: "maya.l", full_name: "Maya Lindqvist" },
  jon: { pk: 333, username: "jon_b", full_name: "Jon Baptiste" },
  ava: { pk: 444, username: "ava.k", full_name: "Ava Kowalski" },
  leo: { pk: 555, username: "leo.m", full_name: "Leo Marin" },
};

// mulberry32: small, fast, deterministic
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const LINES = [
  "are you up?", "just got home", "omg that is so funny haha", "lol", "did you see the photos?",
  "dinner tonight?", "running late, sorry!", "on my way", "coffee tomorrow morning?", "that movie was amazing",
  "can't stop thinking about the trip", "what time works for you?", "sounds good", "haha yes", "send me the link",
  "the weather is wild today", "miss you", "good night", "good morning!", "how was work?",
  "long day honestly", "let's plan the weekend", "pizza or sushi?", "sushi obviously", "you're the best",
  "ok see you soon", "wait what", "i'm so tired", "call me when you can", "that's hilarious \u{1F602}",
  "beach this weekend? \u2600\uFE0F", "\u2764\uFE0F", "love that", "new song is on repeat \u{1F3B6}", "brb",
  "did you finish the book?", "almost done, the ending is wild", "concert tickets are out!", "lmao", "thank you so much \u{1F64F}",
];

const DAY = 86400000;

/**
 * Builds one thread's items (newest first, like the API).
 * opts: { seed, startMs, endMs, count, members: [person], viewer }
 */
function makeItems(opts) {
  const r = rng(opts.seed);
  const members = [opts.viewer].concat(opts.members);
  const times = [];
  // sessions: bursts of messages; quiet nights
  let t = opts.startMs + Math.floor(r() * 3600000);
  while (times.length < opts.count && t < opts.endMs) {
    const burst = 2 + Math.floor(r() * 14);
    for (let i = 0; i < burst && times.length < opts.count && t < opts.endMs; i++) {
      times.push(t);
      t += 15000 + Math.floor(r() * r() * 900000);
    }
    let gap = (1 + r() * 9) * 3600000;
    const h = new Date(t + gap).getHours();
    if (h >= 1 && h < 8) gap += (8 - h) * 3600000;
    t += gap;
  }
  const items = [];
  let last = null;
  times.forEach((ms, i) => {
    let who = r() < 0.55 && last ? last : members[Math.floor(r() * members.length)];
    if (opts.members.length === 1 && r() < 0.5) who = members[Math.floor(r() * 2)];
    last = who;
    const it = { item_id: "it-" + opts.seed + "-" + (i + 1), user_id: who.pk, timestamp: String(ms * 1000), item_type: "text", text: LINES[Math.floor(r() * LINES.length)] };
    if (i % 23 === 7) {
      it.item_type = "media";
      delete it.text;
      it.media = { image_versions2: { candidates: [{ url: "https://scontent.cdninstagram.com/fake/" + i + ".jpg" }] } };
    } else if (i % 37 === 11) {
      it.item_type = "voice_media";
      delete it.text;
      it.voice_media = { media: { audio: { audio_src: "https://scontent.cdninstagram.com/fake/" + i + ".m4a" } } };
    } else if (i % 41 === 5) {
      it.item_type = "link";
      it.link = { text: "look at this https://example.com/a" + i, link_context: { link_url: "https://example.com/a" + i } };
    } else if (i % 53 === 9) {
      it.item_type = "clip";
      it.clip = { clip: { code: "C" + i, caption: { text: "a reel" }, image_versions2: { candidates: [{ url: "https://scontent.cdninstagram.com/fake/r" + i + ".jpg" }] } } };
    } else if (i % 61 === 3) {
      it.item_type = "like";
      it.like = "\u2764\uFE0F";
      delete it.text;
    } else if (i % 97 === 50) {
      it.item_type = "action_log";
      it.action_log = { description: who.username + " liked a message" };
      delete it.text;
    }
    if (i % 9 === 4) {
      const other = members.find((m) => m !== who) || who;
      it.reactions = { emojis: [{ emoji: r() < 0.6 ? "\u2764\uFE0F" : "\u{1F602}", sender_id: other.pk }] };
    }
    if (i % 29 === 13 && items.length) {
      const prev = items[items.length - 1];
      it.replied_to_message = { item_id: prev.item_id, user_id: prev.user_id, text: prev.text || "" };
    }
    items.push(it);
  });
  return items.reverse();
}

/** The fixture world: inbox threads + their items, all relative to `nowMs`. */
function makeWorld(nowMs) {
  const now = Number(nowMs) || Date.now();
  const end = now - 2 * 3600000;
  const threads = [
    { thread_id: "340282366841710300949128000000001", thread_v2_id: "17845000000000001", title: "", members: [PEOPLE.maya], seed: 7, start: end - 75 * DAY, count: 1400 },
    { thread_id: "340282366841710300949128000000002", thread_v2_id: "17845000000000002", title: "Weekend crew", members: [PEOPLE.jon, PEOPLE.ava, PEOPLE.leo], seed: 11, start: end - 40 * DAY, count: 600, is_group: true },
    { thread_id: "340282366841710300949128000000003", thread_v2_id: "17845000000000003", title: "", members: [PEOPLE.jon], seed: 13, start: end - 300 * DAY, count: 220 },
  ];
  const fillers = ["noor.h", "sam_r", "kai.t", "ella.v", "omar.f", "lina.p", "theo.b", "zara.q", "finn.c", "ines.d", "milo.g", "rhea.s", "yuki.n", "ben.o", "cara.w", "dev.j", "hana.e", "ivan.u", "june.x", "kofi.a", "luca.y", "mira.z", "nils.k"];
  fillers.forEach((u, i) => {
    threads.push({ thread_id: "3402823668417103009491281000000" + String(10 + i), thread_v2_id: "178451000000000" + String(10 + i), title: "", members: [{ pk: 1000 + i, username: u, full_name: u.replace(/[._]/g, " ") }], seed: 100 + i, start: end - (20 + i * 9) * DAY, count: 12 + i, quietUntil: end - (2 + i * 3) * DAY });
  });
  for (const t of threads) {
    t.items = makeItems({ seed: t.seed, startMs: t.start, endMs: t.quietUntil || end, count: t.count, members: t.members, viewer: VIEWER });
  }
  threads.sort((a, b) => Number(b.items[0].timestamp) - Number(a.items[0].timestamp));
  return { now, threads, viewer: VIEWER };
}

function threadJson(t) {
  return { thread_id: t.thread_id, thread_v2_id: t.thread_v2_id, thread_title: t.title || t.members.map((m) => m.username).join(", "), is_group: !!t.is_group, users: t.members, inviter: VIEWER, viewer_id: VIEWER.pk };
}

/**
 * Answers one API path like Instagram would, or null for a non-API path.
 * state: { world, apiDown, rateLimitOnce, signedOut, calls }
 */
function respond(state, rawPath) {
  const url = new URL(rawPath, "https://www.instagram.com");
  if (!url.pathname.startsWith("/api/")) return null;
  state.calls = (state.calls || 0) + 1;
  if (state.signedOut) return { status: 302, type: "text/html", body: "<!DOCTYPE html><title>Login</title>" };
  if (state.rateLimitOnce) {
    state.rateLimitOnce = false;
    return { status: 429, type: "application/json", body: JSON.stringify({ status: "fail", message: "Please wait a few minutes" }) };
  }
  const json = (status, obj) => ({ status, type: "application/json", body: JSON.stringify(obj) });
  if (url.pathname === "/api/v1/direct_v2/inbox/") {
    const start = Number(url.searchParams.get("cursor") || 0);
    const page = state.world.threads.slice(start, start + 20);
    const next = start + 20;
    return json(200, {
      status: "ok", viewer: VIEWER,
      inbox: { threads: page.map((t) => Object.assign(threadJson(t), { items: t.items.slice(0, 1), last_activity_at: t.items[0].timestamp })), has_older: next < state.world.threads.length, oldest_cursor: next < state.world.threads.length ? String(next) : null },
    });
  }
  const m = /^\/api\/v1\/direct_v2\/threads\/([^/]+)\/$/.exec(url.pathname);
  if (m) {
    const t = state.world.threads.find((x) => x.thread_id === m[1] || x.thread_v2_id === m[1]);
    if (!t || state.apiDown || (state.unreachable && state.unreachable.includes(t.thread_id))) return json(404, { status: "fail", message: "Thread not found" });
    if (t.thread_v2_id === m[1] && !state.acceptV2) return json(404, { status: "fail", message: "Thread not found" });
    const limit = Number(url.searchParams.get("limit")) || 20;
    const start = Number(url.searchParams.get("cursor") || 0);
    const page = t.items.slice(start, start + limit);
    const next = start + limit;
    state.threadPages = (state.threadPages || 0) + 1;
    return json(200, { status: "ok", thread: Object.assign(threadJson(t), { items: page, has_older: next < t.items.length, oldest_cursor: next < t.items.length ? String(next) : null }) });
  }
  return json(404, { status: "fail", message: "unknown endpoint" });
}

// -- GraphQL (the format Instagram's web client uses since late 2026) --------------
// The fixture items above are converted to "slide message" nodes shaped like
// the ones recorded from the real web client (tools/diag-types.js), so
// lib/gql.js reads the fake exactly as it reads Instagram.

const fbidOf = (pk) => "1784" + String(pk).padStart(13, "0");
const keyOf = (t) => String(t.thread_v2_id).slice(-15).padStart(15, "1");

function userJson(u) {
  return { id: String(u.pk), pk: String(u.pk), interop_messaging_user_fbid: fbidOf(u.pk), username: u.username, full_name: u.full_name };
}

function toSlide(it, t) {
  const members = [VIEWER].concat(t.members);
  const who = members.find((m) => m.pk === it.user_id) || VIEWER;
  const node = {
    id: "mid.$" + it.item_id, message_id: "mid.$" + it.item_id, sender_fbid: fbidOf(who.pk), timestamp_ms: String(Math.round(Number(it.timestamp) / 1000)),
    text_body: "", content_type: "TEXT", content: { __typename: "SlideMessageTextContent" }, msg_reactions: [], reactions: [], replied_to_message: null,
    sender: { name: who.full_name, id: fbidOf(who.pk), igid: String(who.pk), user_dict: { username: who.username, full_name: who.full_name } },
  };
  switch (it.item_type) {
    case "text": node.text_body = it.text; break;
    case "media": node.content_type = "MEDIA"; node.content = { __typename: "SlideMessageMediaContent", attachments: [{ __typename: "SlideImageAttachment", image: { url: it.media.image_versions2.candidates[0].url } }] }; break;
    case "voice_media": node.content_type = "VOICE"; node.content = { __typename: "SlideMessageVoiceContent", attachments: [{ __typename: "SlideAudioAttachment", playable_url: it.voice_media.media.audio.audio_src }] }; break;
    case "link": node.content_type = "MESSAGE_INLINE_SHARE"; node.text_body = it.link.text; node.content = { __typename: "SlideMessageXMAContent", xma_text_body: "", xma: { __typename: "XMA", target_url: it.link.link_context.link_url, header_title_text: "example.com", preview_image: { url: "https://scontent.cdninstagram.com/fake/l.jpg" } } }; break;
    case "clip": node.content_type = "MESSAGE_INLINE_SHARE"; node.content = { __typename: "SlideMessageXMAContent", xma_text_body: "", xma: { __typename: "XMA", target_url: "https://www.instagram.com/reel/" + it.clip.clip.code + "/", header_title_text: "creator.account", preview_image: { url: it.clip.clip.image_versions2.candidates[0].url } } }; break;
    case "like": node.content_type = "LIKE_HEART"; node.text_body = "\u2764\uFE0F"; break;
    case "action_log": node.content_type = "REACTION_LOG_XMAT"; node.content = { __typename: "SlideMessageAdminText", is_reaction_action_log: true, text_fragments: [{ plaintext: it.action_log.description, link_fragment: null }] }; break;
    default: node.text_body = it.text || "";
  }
  if (it.reactions && it.reactions.emojis) node.msg_reactions = it.reactions.emojis.map((e) => ({ reaction: e.emoji, sender_fbid: fbidOf(e.sender_id) }));
  if (it.replied_to_message) node.replied_to_message = { message_id: "mid.$" + it.replied_to_message.item_id, sender_fbid: fbidOf(it.replied_to_message.user_id), text_body: it.replied_to_message.text || "" };
  return node;
}

function threadNode(t, edges, pageInfo) {
  return {
    id: keyOf(t), thread_key: keyOf(t), thread_fbid: keyOf(t), thread_id: t.thread_id, thread_title: t.title || "",
    is_group: !!t.is_group, users: t.members.map(userJson), viewer_id: String(VIEWER.pk),
    viewer: { id: String(VIEWER.pk), interop_messaging_user_fbid: fbidOf(VIEWER.pk), username: VIEWER.username, full_name: "" },
    last_activity_timestamp_ms: String(Math.round(Number(t.items[0].timestamp) / 1000)), marked_as_unread: false,
    slide_messages: { edges, page_info: pageInfo },
  };
}

function pageOf(t, start, limit) {
  const items = t.items.slice(start, start + limit);
  const next = start + limit;
  return {
    edges: items.map((it, i) => ({ node: toSlide(it, t), cursor: "c" + (start + i) })),
    page_info: { end_cursor: next < t.items.length ? "c" + next : null, has_next_page: next < t.items.length, has_previous_page: start > 0, start_cursor: "c" + start },
  };
}

/**
 * Answers one POST /api/graphql body like Instagram's web client gets it.
 * state: { world, signedOut, rateLimitOnce, staleMessagesDoc, unreachable: [threadKey], calls }
 */
function respondGql(state, body) {
  const q = new URLSearchParams(body || "");
  const op = q.get("fb_api_req_friendly_name") || "";
  let vars = {};
  try { vars = JSON.parse(q.get("variables") || "{}"); } catch (e) { vars = {}; }
  state.calls = (state.calls || 0) + 1;
  state.ops = state.ops || [];
  state.ops.push(op);
  const js = (obj) => ({ status: 200, type: "text/javascript; charset=utf-8", body: "for (;;);" + JSON.stringify(obj) });
  if (state.signedOut) return { status: 200, type: "text/html; charset=utf-8", body: "<!DOCTYPE html><title>Login</title>" };
  if (state.rateLimitOnce) { state.rateLimitOnce = false; return { status: 429, type: "text/javascript", body: "" }; }
  if (!q.get("fb_dtsg")) return js({ error: 1357001, errorSummary: "Not logged in" });
  const findT = (id) => state.world.threads.find((t) => keyOf(t) === String(id));
  if (op === "PolarisDirectInboxQuery") {
    const edges = state.world.threads.slice(0, 15).map((t) => ({ node: { as_ig_direct_thread: threadNode(t, pageOf(t, 0, 1).edges, { has_next_page: true }), id: keyOf(t) }, cursor: "t" + keyOf(t) }));
    return js({ data: { get_slide_mailbox_for_iris_subscription: { threads_by_folder: { edges, page_info: { end_cursor: "tnext", has_next_page: state.world.threads.length > 15 } } } } });
  }
  if (op === "IGDThreadDetailQuery") {
    const t = findT(vars.thread_fbid);
    if (!t || (state.unreachable || []).includes(keyOf(t))) return js({ data: { get_slide_thread_nullable: null } });
    const pg = pageOf(t, 0, Number(vars.__relay_internal__pv__IGDInitialMessagePageCountrelayprovider) || 20);
    return js({ data: { get_slide_thread_nullable: { as_ig_direct_thread: threadNode(t, pg.edges, pg.page_info) } } });
  }
  if (op === "IGDMessageListOffMsysQuery") {
    if (state.staleMessagesDoc && q.get("doc_id") === state.staleMessagesDoc) return js({ errors: [{ message: "PersistedQueryNotFound: doc not found" }], data: null });
    const t = findT(vars.id);
    if (!t) return js({ data: { fetch__SlideThread: null } });
    const start = Number(String(vars.after || "c0").slice(1)) || 0;
    const pg = pageOf(t, start, Number(vars.first) || 20);
    return js({ data: { fetch__SlideThread: { as_ig_direct_thread: { slide_messages: pg } } } });
  }
  if (op === "IGDThreadListHeaderAccountSwitcherOffMsysQuery") return js({ data: { viewer: { xdt_user: { username: VIEWER.username, id: String(VIEWER.pk) } } } });
  return js({ data: {} });
}

module.exports = { VIEWER, PEOPLE, makeItems, makeWorld, respond, respondGql, toSlide, keyOf, fbidOf, rng, DAY };
