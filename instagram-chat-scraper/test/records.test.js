"use strict";
const R = require("../lib/records.js");
const t = require("./check.js")("records");

// timestamps
t.eq("tsToIso microseconds", R.tsToIso("1761700000000000"), "2025-10-29T01:06:40.000Z");
t.eq("tsToIso ms", R.tsToIso(1761700000000), "2025-10-29T01:06:40.000Z");
t.eq("tsToIso seconds", R.tsToIso(1761700000), "2025-10-29T01:06:40.000Z");
t.eq("tsToIso junk", R.tsToIso("x"), null);

// range bounds are local and inclusive
const b = R.rangeBounds({ from: "2026-11-15", to: "2026-11-30" });
t.eq("from = local midnight", b.fromMs, new Date(2026, 10, 15).getTime());
t.eq("to = local end of day", b.toMs, new Date(2026, 10, 30, 23, 59, 59, 999).getTime());
t.eq("empty range", R.rangeBounds({}), { fromMs: 0, toMs: Infinity, from: "", to: "" });
t.ok("from after to refused", R.validateRange({ from: "2026-12-02", to: "2026-12-01" }) === "From is after To");
t.ok("bad date refused", /not a valid date/.test(R.validateRange({ from: "2026-02-30" })));
t.ok("future from refused", /future/.test(R.validateRange({ from: "2099-01-01" }, Date.now())));
t.ok("valid range ok", R.validateRange({ from: "2026-01-01", to: "2026-01-31" }, Date.now()) === null);

// filterByRange with exact and label-only (page scroll) records
const at = (y, mo, d, h, mi) => new Date(y, mo, d, h, mi).toISOString();
const rec = (o) => Object.assign({ id: "", timestamp: null, time_label: "", sender: "a", is_me: false, type: "text", text: "", link: "", media: [], reactions: [], reply_to: null }, o);
const exact = [rec({ timestamp: at(2026, 10, 14, 23, 59), text: "before" }), rec({ timestamp: at(2026, 10, 15, 0, 0), text: "first" }), rec({ timestamp: at(2026, 10, 30, 23, 59), text: "last" }), rec({ timestamp: at(2026, 11, 1, 0, 0), text: "after" })];
t.eq("exact range filter", R.filterByRange(exact, { from: "2026-11-15", to: "2026-11-30" }).map((r) => r.text), ["first", "last"]);
const nowMs = new Date(2026, 10, 20, 12, 0).getTime();
const dom = [
  rec({ time_label: "Nov 10, 2026, 3:00 PM", text: "old" }), rec({ text: "old2" }),
  rec({ time_label: "Nov 16, 2026, 9:00 AM", text: "in1" }), rec({ text: "in2" }),
  rec({ time_label: "Yesterday 8:00 PM", text: "in3" }),
];
t.eq("label-only range filter carries times forward", R.filterByRange(dom, { from: "2026-11-15", to: "" }, nowMs).map((r) => r.text), ["in1", "in2", "in3"]);
t.eq("parseTimeLabel yesterday", R.parseTimeLabel("Yesterday 8:00 PM", nowMs), new Date(2026, 10, 19, 20, 0).getTime());
t.eq("parseTimeLabel weekday", new Date(R.parseTimeLabel("Mon 11:20 AM", nowMs)).getDate(), 16);

t.eq("dedupe by id", R.dedupe([{ id: "a" }, { id: "a" }, { id: "" }, { id: "" }]).length, 3);
t.eq("stable chronological sort", R.sortChronological([rec({ timestamp: at(2026, 0, 2, 0, 0), text: "b" }), rec({ timestamp: at(2026, 0, 1, 0, 0), text: "a" }), rec({ timestamp: at(2026, 0, 2, 0, 0), text: "c" })]).map((r) => r.text), ["a", "b", "c"]);

// serialisers
t.eq("csv formula guard", R.csvCell("=HYPERLINK(1)"), "'=HYPERLINK(1)");
t.eq("csv quoting", R.csvCell('a,"b"'), '"a,""b"""');
const meta = { title: "Maya Lindqvist", participants: ["maya.l"], participant_names: { "maya.l": "Maya" }, viewer: "me.myself", range: { from: "2026-11-15", to: "2026-11-30" }, method: "api", exported_at: new Date(2026, 11, 1, 10, 0).toISOString(), tool: "Instagram Chat Scraper test" };
const msgs = [
  rec({ timestamp: at(2026, 10, 15, 9, 5), sender: "maya.l", text: "good morning\nsecond line" }),
  rec({ timestamp: at(2026, 10, 15, 9, 6), sender: "me.myself", is_me: true, text: "hey", reply_to: { id: "", sender: "maya.l", text: "good morning" }, reactions: [{ emoji: "<3", sender: "maya.l" }] }),
  rec({ timestamp: at(2026, 10, 16, 21, 0), sender: "maya.l", type: "media", media: [{ kind: "image", url: "https://x/p.jpg" }] }),
];
const txt = R.toTXT(meta, msgs);
t.ok("txt header title", txt.startsWith("Instagram conversation : Maya Lindqvist\r\n"));
t.ok("txt participants", txt.includes("Participants           : maya.l (Maya), me.myself (you)"));
t.ok("txt range line", txt.includes("Date range             : 2026-11-15 .. 2026-11-30"));
t.ok("txt day rule", txt.includes("--- Sunday, 15 November 2026 ---"));
t.ok("txt message line", txt.includes("[09:05] maya.l: good morning\r\n        second line"));
t.ok("txt reply + reactions indented", txt.includes("[09:06] me.myself: hey\r\n        | reply to maya.l: good morning\r\n        reactions: <3 maya.l"));
t.ok("txt media line", txt.includes("[21:00] maya.l: [media]\r\n        [image] https://x/p.jpg"));
const shareTxt = R.toTXT(meta, [rec({ timestamp: at(2026, 10, 15, 9, 5), sender: "maya.l", type: "share", link: "https://www.instagram.com/reel/x/", share_from: "creator", share_title: "cap\ntion", media: [{ kind: "preview", url: "https://x/p.jpg" }] })]);
t.ok("txt share line + caption + preview", shareTxt.includes("[09:05] maya.l: [shared from creator]\r\n        caption: cap tion\r\n        link: https://www.instagram.com/reel/x/\r\n        [preview] https://x/p.jpg"), shareTxt);
t.ok("txt footer", txt.includes("End of conversation (3 messages)"));
t.eq("export base name", R.exportBaseName(meta, meta.range), "instagram_Maya_Lindqvist_2026-11-15_to_2026-11-30");
t.ok("all-time base name", /^instagram_Maya_Lindqvist_all-time_to_\d{4}-\d{2}-\d{2}$/.test(R.exportBaseName(meta, {})));
const html = R.toHTML(Object.assign({}, meta, { title: "<script>x</script>" }), [rec({ timestamp: at(2026, 10, 15, 9, 5), text: "<img src=x onerror=1>", link: "javascript:alert(1)" })]);
t.ok("html escapes and drops non-https links", !html.includes("<script>x") && !html.includes("<img src=x") && !html.includes("javascript:"));
t.ok("json round-trips", JSON.parse(R.toJSON(meta, msgs)).messages.length === 3);

module.exports = t;
