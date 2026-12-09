/**
 * test/format.test.js -- node test/format.test.js
 * Exercises lib/format.js against a direct_v2-shaped fixture.
 */
const assert = require("assert");
const F = require("../lib/format.js");

const VIEWER = "111";
const thread = {
  thread_id: "999",
  thread_title: "Maya",
  users: [{ pk: 222, username: "maya.l", full_name: "Maya Lindqvist" }],
  inviter: { pk: 111, username: "me.myself", full_name: "Me" },
};
const users = F.usersFromThread(thread, VIEWER);

const items = [
  { item_id: "a3", user_id: 111, timestamp: "1730000300000000", item_type: "text", text: "=cmd|' /C calc'!A0",
    replied_to_message: { item_id: "a1", user_id: 222, text: "hey \"you\"" },
    reactions: { emojis: [{ emoji: "\uD83D\uDE02", sender_id: 222 }] } },
  { item_id: "a1", user_id: 222, timestamp: "1730000100000000", item_type: "text", text: "hey \"you\"\nline2" },
  { item_id: "a2", user_id: 222, timestamp: "1730000200000000", item_type: "media",
    media: { image_versions2: { candidates: [{ url: "https://cdn.example/p.jpg" }] } } },
  { item_id: "a4", user_id: 222, timestamp: "1730000400000000", item_type: "clip",
    clip: { clip: { code: "XYZ", caption: { text: "funny reel" }, video_versions: [{ url: "https://cdn.example/v.mp4" }] } } },
  { item_id: "a5", user_id: 111, timestamp: "1730000500000000", item_type: "like", like: "\u2764\uFE0F" },
  { item_id: "a6", user_id: 222, timestamp: "1730000600000000", item_type: "voice_media",
    voice_media: { media: { audio: { audio_src: "https://cdn.example/a.m4a" } } } },
  { item_id: "a7", user_id: 222, timestamp: "1730000700000000", item_type: "xma_link",
    xma_link: [{ title_text: "A link", target_url: "https://example.com/x" }] },
  { item_id: "a8", user_id: 222, timestamp: "1730000800000000", item_type: "media",
    media: { image_versions2: { candidates: [{ url: "javascript:alert(1)" }] } } },
  { item_id: "a1", user_id: 222, timestamp: "1730000100000000", item_type: "text", text: "dup" },
];

const recs = F.sortChronological(F.dedupe(items.map((i) => F.normalizeApiItem(i, users, VIEWER))));

assert.strictEqual(recs.length, 8, "dedupe by id");
assert.deepStrictEqual(recs.map((r) => r.id), ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"], "chronological");
assert.strictEqual(recs[0].timestamp, new Date(1730000100000).toISOString(), "microsecond timestamps");
assert.strictEqual(recs[0].sender, "maya.l");
assert.strictEqual(recs[0].sender_name, "Maya Lindqvist");
assert.strictEqual(recs[2].sender, "me.myself");
assert.strictEqual(recs[2].is_me, true);
assert.strictEqual(recs[2].reply_to.sender, "maya.l");
assert.deepStrictEqual(recs[2].reactions, [{ emoji: "\uD83D\uDE02", sender: "maya.l" }]);
assert.deepStrictEqual(recs[1].media, [{ kind: "image", url: "https://cdn.example/p.jpg" }]);
assert.strictEqual(recs[3].link, "https://www.instagram.com/p/XYZ/");
assert.strictEqual(recs[3].text, "funny reel");
assert.strictEqual(recs[3].media[0].kind, "video");
assert.strictEqual(recs[5].media[0].kind, "audio");
assert.strictEqual(recs[6].text, "A link");
assert.strictEqual(recs[6].link, "https://example.com/x");

assert.strictEqual(F.tsToIso("1730000100"), new Date(1730000100000).toISOString(), "seconds");
assert.strictEqual(F.tsToIso("1730000100000"), new Date(1730000100000).toISOString(), "ms");
assert.strictEqual(F.tsToIso(null), null);

const meta = { title: "Maya / test:1", thread_id: "999", participants: ["maya.l"], exported_at: "2026-10-30T00:00:00.000Z", method: "api" };

// CSV: quoting, formula guard, BOM, row count.
const csv = F.toCSV(meta, recs);
assert.ok(csv.startsWith("\uFEFFtimestamp,"), "BOM + header");
assert.ok(csv.includes('"hey ""you""\nline2"'), "quotes + newline kept inside quoted cell");
assert.ok(csv.includes("'=cmd|"), "formula injection neutralised");
assert.strictEqual(F.csvCell("-5"), "'-5");
assert.strictEqual(F.csvCell("plain"), "plain");

// JSON round-trips.
const json = JSON.parse(F.toJSON(meta, recs));
assert.strictEqual(json.messages.length, 8);
assert.strictEqual(json.meta.title, meta.title);

// TXT has every message.
const txt = F.toTXT(meta, recs);
assert.ok(txt.includes("me.myself (you): =cmd"));
assert.ok(txt.includes("[video] https://cdn.example/v.mp4"));

// HTML escapes and drops non-https URLs.
const html = F.toHTML(meta, [...recs, Object.assign({}, recs[0], { id: "x", text: "<script>alert(1)</script>" })]);
assert.ok(!html.includes("<script>alert"), "text escaped");
assert.ok(html.includes("&lt;script&gt;"));
assert.ok(!html.includes("javascript:"), "unsafe URL dropped");
assert.ok(html.includes('src="https://cdn.example/p.jpg"'));

// Filenames.
assert.strictEqual(F.safeFilename('a/b:c*?"<>|  d'), "a_b_c_d");
assert.strictEqual(F.safeFilename("..."), "chat");
assert.ok(/^instagram_Maya_test_1_\d{8}-\d{4}\.csv$/.test(F.exportFilename(meta, "csv")), F.exportFilename(meta, "csv"));

// stripMedia.
assert.ok(F.stripMedia(recs).every((r) => r.media.length === 0));

// parseTimeLabel + filterByCutoff (days count cutoff).
const refNow = new Date(2026, 9, 30, 15, 0, 0).getTime(); // Fri Oct 30, 2026 15:00 local
assert.strictEqual(F.parseTimeLabel("Today 2:15 PM", refNow), new Date(2026, 9, 30, 14, 15, 0).getTime());
assert.strictEqual(F.parseTimeLabel("Yesterday 9:41 PM", refNow), new Date(2026, 9, 29, 21, 41, 0).getTime());
assert.strictEqual(F.parseTimeLabel("Mon 11:20 AM", refNow), new Date(2026, 9, 26, 11, 20, 0).getTime());
assert.strictEqual(F.parseTimeLabel("Oct 20, 2026, 3:11 PM", refNow), new Date(2026, 9, 20, 15, 11, 0).getTime());
assert.strictEqual(F.parseTimeLabel("20 Oct 2026, 15:11", refNow), new Date(2026, 9, 20, 15, 11, 0).getTime());

const cutoff10d = refNow - 10 * 86400000; // Oct 20, 2026 15:00 local
const datedRecs = [
  { id: "d1", timestamp: null, time_label: "", text: "very old above sep" },
  { id: "d2", timestamp: null, time_label: "Oct 18, 2026, 10:00 AM", text: "12d ago" },
  { id: "d3", timestamp: null, time_label: "Oct 20, 2026, 4:00 PM", text: "within 10d" },
  { id: "d4", timestamp: null, time_label: "Today 1:00 PM", text: "today" },
];
const kept = F.filterByCutoff(datedRecs, cutoff10d, refNow);
assert.deepStrictEqual(kept.map((r) => r.id), ["d3", "d4"], "filterByCutoff keeps last 10 days");

console.log("format.test.js: all assertions passed");
