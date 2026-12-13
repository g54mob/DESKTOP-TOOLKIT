"use strict";
const R = require("../lib/records.js");
const G = require("../lib/gql.js");
const F = require("../tools/fake-ig.js");
const t = require("./check.js")("gql");

const NOW = new Date(2026, 11, 14, 12, 0).getTime();
const world = F.makeWorld(NOW);
const maya = world.threads.find((x) => x.members[0].username === "maya.l");
const crew = world.threads.find((x) => x.title === "Weekend crew");
const noSleep = async () => {};

// What the page's own request looks like (recorded by the DevTools observer).
function pageRequest(op, variables, docId) {
  const form = new URLSearchParams({ av: "17841400000000111", __user: "0", __a: "1", __req: "1a", __hs: "x", dpr: "1", __rev: "1031", fb_dtsg: "DTSG-TOKEN", jazoest: "26000", lsd: "LSD-TOKEN", fb_api_caller_class: "RelayModern", fb_api_req_friendly_name: op, variables: JSON.stringify(variables), doc_id: docId, __crn: "comet.igweb.PolarisDirectInboxRoute" });
  return { url: "https://www.instagram.com/api/graphql", method: "POST", headers: { "X-IG-App-ID": "936619743392459", "X-FB-LSD": "LSD-TOKEN", "X-CSRFToken": "csrf", "User-Agent": "ignored", "Content-Type": "application/x-www-form-urlencoded" }, postData: form.toString() };
}
const PROVIDERS = { __relay_internal__pv__IGDInitialMessagePageCountrelayprovider: 20, __relay_internal__pv__IGDStoryReplyGroupingEnabledrelayprovider: false, __relay_internal__pv__IGDEnableOffMsysChatThemesQErelayprovider: false };

function fakePost(state) {
  return async (path, body, headers) => {
    state.sent = state.sent || [];
    state.sent.push({ path, body, headers });
    const r = F.respondGql(state, body);
    return { ok: r.status < 400, status: r.status, text: r.body, page: /html/.test(r.type) };
  };
}

module.exports = t;
module.exports.done = (async () => {
  // -- TemplateBook
  const book = new G.TemplateBook();
  t.ok("empty book cannot build", book.build(G.OPS.thread, {}) === null);
  t.ok("non-graphql ignored", book.record({ url: "https://www.instagram.com/graphql/query", method: "POST", postData: "fb_api_req_friendly_name=x&doc_id=1&fb_dtsg=y" }) === null);
  book.record(pageRequest("PolarisDirectInboxQuery", { device_id_for_iris_subscription: "dev" }, "111"));
  const built = book.build(G.OPS.thread, { thread_fbid: "1" });
  const form = new URLSearchParams(built.body);
  t.eq("constructed op uses the known doc id", form.get("doc_id"), G.KNOWN_DOCS.IGDThreadDetailQuery);
  t.eq("tokens copied from the page", [form.get("fb_dtsg"), form.get("lsd"), form.get("__rev")], ["DTSG-TOKEN", "LSD-TOKEN", "1031"]);
  t.ok("per-request fields not copied", form.get("__crn") === null);
  t.eq("friendly name + header", [form.get("fb_api_req_friendly_name"), built.headers["x-fb-friendly-name"]], [G.OPS.thread, G.OPS.thread]);
  t.ok("browser headers dropped", !("user-agent" in built.headers) && built.headers["x-ig-app-id"] === "936619743392459");
  book.record(pageRequest(G.OPS.thread, Object.assign({ min_uq_seq_id: null, thread_fbid: "9" }, PROVIDERS), "222"));
  t.eq("own template wins (live doc id)", new URLSearchParams(book.build(G.OPS.thread, {}).body).get("doc_id"), "222");
  t.eq("providers collected", book.providers().__relay_internal__pv__IGDInitialMessagePageCountrelayprovider, 20);

  // -- inbox
  const st = { world };
  const inbox = await G.call(book, fakePost(st), G.OPS.inbox, {});
  const ib = G.readInbox(inbox.json);
  t.eq("inbox threads", ib.threads.length, 15);
  t.eq("inbox viewer from thread", [ib.viewer.username, ib.viewer.fbid], ["me.myself", F.fbidOf(111)]);
  t.ok("inbox group title", ib.threads.some((x) => x.title === "Weekend crew" && x.isGroup));
  t.ok("inbox hasMore", ib.hasMore === true);
  t.ok("parse strips for(;;);", G.parseGqlText("for (;;);{\"a\":1}\n{\"b\":2}").a === 1);

  // -- a range in the middle of a long chat
  const newest = Number(maya.items[0].timestamp) / 1000;
  const range = { from: R.ymd(newest - 30 * F.DAY), to: R.ymd(newest - 10 * F.DAY) };
  const b = R.rangeBounds(range);
  const want = maya.items.filter((it) => {
    const ms = Number(it.timestamp) / 1000;
    return ms >= b.fromMs && ms <= b.toMs;
  });
  const s1 = { world };
  const progress = [];
  const res = await G.scrapeThreadGql({ book, post: fakePost(s1), threadFbid: F.keyOf(maya), range, nowMs: NOW, sleep: noSleep, onProgress: (p) => progress.push(p) });
  t.eq("exact count in range", res.messages.length, want.length);
  t.ok("all inside range", res.messages.every((m) => Date.parse(m.timestamp) >= b.fromMs && Date.parse(m.timestamp) <= b.toMs));
  t.ok("chronological", res.messages.every((m, i, a) => i === 0 || a[i - 1].timestamp <= m.timestamp));
  t.ok("stopped at `from`", res.pages < Math.ceil(maya.items.length / 20), res.pages);
  t.ok("skipping phase first", /Skipping messages newer/.test(progress[0].phase), progress[0].phase);
  t.eq("first page via thread detail, then message list", [s1.ops[0], s1.ops[1]], [G.OPS.thread, G.OPS.messages]);
  const listVars = JSON.parse(new URLSearchParams(s1.sent[1].body).get("variables"));
  t.ok("older page asks with after cursor + thread id", listVars.after === "c20" && listVars.id === F.keyOf(maya) && listVars.first === 20, JSON.stringify(listVars));
  t.eq("meta", [res.meta.title, res.meta.viewer, res.meta.participants], ["maya.l", "me.myself", ["maya.l"]]);
  t.ok("is_me by viewer fbid", res.messages.filter((m) => m.is_me).every((m) => m.sender === "me.myself") && res.messages.some((m) => m.is_me));

  // -- every message type of the fixture, whole history
  const s2 = { world };
  const all = await G.scrapeThreadGql({ book, post: fakePost(s2), threadFbid: F.keyOf(maya), range: {}, nowMs: NOW, sleep: noSleep });
  t.eq("all time = every item", all.messages.length, maya.items.length);
  const types = new Set(all.messages.map((m) => m.type));
  t.ok("types mapped", ["text", "media", "voice_media", "share", "like", "action_log"].every((x) => types.has(x)), [...types].join(","));
  const img = all.messages.find((m) => m.type === "media");
  t.ok("image attachment url", img && img.media[0] && img.media[0].kind === "image" && /fake\/\d+\.jpg$/.test(img.media[0].url), JSON.stringify(img && img.media));
  const voice = all.messages.find((m) => m.type === "voice_media");
  t.eq("voice attachment", voice.media[0].kind, "audio");
  const reel = all.messages.find((m) => m.link && /\/reel\//.test(m.link));
  t.ok("reel share: link + preview, caption kept apart from text", reel && reel.text === "" && reel.share_from === "creator.account" && reel.media.length === 1 && reel.media[0].kind === "preview", JSON.stringify(reel));
  const ext = all.messages.find((m) => m.link && /example\.com/.test(m.link));
  t.ok("external link card is a link, its typed text kept", ext && ext.type === "link" && /^look at this/.test(ext.text), JSON.stringify(ext));
  const admin = all.messages.find((m) => m.type === "action_log");
  t.ok("admin text from fragments", admin && / liked a message$/.test(admin.text), admin && admin.text);
  const reacted = all.messages.find((m) => m.reactions.length);
  t.ok("reaction sender resolved to username", reacted && ["me.myself", "maya.l"].includes(reacted.reactions[0].sender), JSON.stringify(reacted && reacted.reactions));
  const replied = all.messages.find((m) => m.reply_to);
  t.ok("reply sender resolved", replied && ["me.myself", "maya.l"].includes(replied.reply_to.sender), JSON.stringify(replied && replied.reply_to));

  // -- group chat
  const s3 = { world };
  const grp = await G.scrapeThreadGql({ book, post: fakePost(s3), threadFbid: F.keyOf(crew), range: {}, nowMs: NOW, sleep: noSleep });
  t.eq("group participants", grp.meta.participants, ["jon_b", "ava.k", "leo.m"]);
  t.ok("group title", grp.meta.title === "Weekend crew" && grp.meta.is_group);

  // -- failures
  const bad = async (state, code, opts) => {
    try {
      await G.scrapeThreadGql(Object.assign({ book, post: fakePost(state), threadFbid: F.keyOf(maya), range: {}, nowMs: NOW, sleep: noSleep }, opts || {}));
      t.ok("raises " + code, false, "no error");
    } catch (err) {
      t.eq("raises " + code, err.code, code);
    }
  };
  await bad({ world, signedOut: true }, "auth");
  await bad({ world, rateLimitOnce: true }, "rate");
  await bad({ world, unreachable: [F.keyOf(maya)] }, "unreachable");
  await bad({ world, staleMessagesDoc: G.KNOWN_DOCS.IGDMessageListOffMsysQuery }, "doc");
  let calls = 0;
  const s4 = { world };
  const p4 = fakePost(s4);
  await bad(s4, "cancelled", { post: (a, b2, c) => (calls++, p4(a, b2, c)), isCancelled: () => calls >= 3 });

  // -- with the page's own message-list template the stale known doc is not used
  book.record(pageRequest(G.OPS.messages, Object.assign({ after: "x", before: null, first: 20, last: null, newer_than_message_id: null, older_than_message_id: null, id: "9" }, { __relay_internal__pv__IGDInitialMessagePageCountrelayprovider: 20, __relay_internal__pv__IGDStoryReplyGroupingEnabledrelayprovider: false }), "333"));
  const s5 = { world, staleMessagesDoc: G.KNOWN_DOCS.IGDMessageListOffMsysQuery };
  const healed = await G.scrapeThreadGql({ book, post: fakePost(s5), threadFbid: F.keyOf(maya), range: { from: R.ymd(newest - 3 * F.DAY), to: "" }, nowMs: NOW, sleep: noSleep });
  t.ok("live template replaces the stale doc id", healed.messages.length > 0 && s5.sent.slice(1).every((x) => new URLSearchParams(x.body).get("doc_id") === "333"));
})().catch((err) => {
  t.ok("gql tests crashed", false, err.stack);
});
