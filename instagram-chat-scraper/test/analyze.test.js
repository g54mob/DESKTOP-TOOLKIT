"use strict";
const A = require("../lib/analyze.js");
const t = require("./check.js")("analyze");

const at = (mo, d, h, mi) => new Date(2026, mo, d, h, mi).toISOString();
const LAUGH = "\u{1F602}";
const rec = (ts, sender, text, extra) => Object.assign({ id: "", timestamp: ts, time_label: "", sender, is_me: sender === "me", type: "text", text, link: "", media: [], reactions: [], reply_to: null }, extra || {});

// A hand-made week whose every number is worked out in the comments.
const msgs = [
  rec(at(10, 2, 10, 0), "bea", "hi there?"), //            session 1 starts (bea)
  rec(at(10, 2, 10, 5), "me", "hello " + LAUGH), //         me replies after 5m
  rec(at(10, 2, 10, 6), "me", "how are you"),
  rec(at(10, 2, 10, 20), "bea", "good good", { reactions: [{ emoji: "\u2764\uFE0F", sender: "you" }] }), // bea replies after 14m
  rec(at(10, 2, 22, 0), "me", "night"), //                 11h40 gap -> session 2 (me), no reply time
  { type: "action_log", text: "bea liked a message", sender: "bea", is_me: false, timestamp: at(10, 2, 22, 1), media: [], reactions: [] },
  rec(at(10, 3, 9, 0), "bea", "morning haha"), //          11h gap -> session 3 (bea)
  rec(at(10, 3, 9, 1), "me", "yo", { media: [{ kind: "image", url: "https://x" }] }), // me replies after 1m
  rec(at(10, 5, 12, 0), "bea", "lunch? " + LAUGH + LAUGH), // 2d 2h59m gap -> session 4 (bea)
];
const a = A.analyze(msgs, { title: "Bea", range: { from: "2026-11-01", to: "2026-11-07" }, method: "api", viewer: "me" }, { nowMs: new Date(2026, 11, 1).getTime() });
const P = Object.fromEntries(a.people.map((p) => [p.key, p]));

t.eq("messages exclude events", a.totals.messages, 8);
t.eq("events", a.totals.events, 1);
t.eq("you first, slot 0", [a.people[0].key, a.people[0].slot], ["me", 0]);
t.eq("other gets slot 1", P.bea.slot, 1);
t.eq("per-person counts", [P.me.messages, P.bea.messages], [4, 4]);
t.eq("sessions", a.highlights.sessions.count, 4);
t.eq("started", [P.bea.starts, P.me.starts], [3, 1]);
t.eq("ended", [P.bea.ends, P.me.ends], [2, 2]);
t.eq("reply times counted only inside a conversation", [P.me.reply.n, P.bea.reply.n], [2, 1]);
t.eq("reply median (5m and 1m)", P.me.reply.median, 180000);
t.eq("bea reply 14m", P.bea.reply.median, 14 * 60000);
t.eq("turns", [P.me.turns, P.bea.turns], [3, 4]);
t.eq("longest run", [P.me.longestRun, P.bea.longestRun], [2, 1]);
t.eq("active days", a.totals.activeDays, 3);
t.eq("calendar days from the range", a.totals.calendarDays, 7);
t.eq("longest streak", a.highlights.longestStreak, { days: 2, from: "2026-11-02", to: "2026-11-03" });
t.eq("longest silence", a.highlights.longestSilence.ms, (2 * 24 * 60 + 2 * 60 + 59) * 60000);
t.eq("laughs", [P.me.laughs, P.bea.laughs], [1, 2]);
t.eq("questions", [P.me.questions, P.bea.questions], [0, 2]);
t.eq("emoji counted per person", [P.me.topEmoji, P.bea.topEmoji], [[[LAUGH, 1]], [[LAUGH, 2]]]);
t.eq("reaction giver 'you' maps to the viewer", [P.me.reactionsGiven, P.bea.reactionsReceived], [1, 1]);
t.eq("media", P.me.media.image, 1);
t.eq("top word (stop words removed)", a.words[0], ["good", 2]);
t.ok("stop words gone", !a.words.some(([w]) => w === "there" || w === "are" || w === "you"));
t.eq("by hour", [a.activity.hourTotals[10], a.activity.hourTotals[22], a.activity.hourTotals[9], a.activity.hourTotals[12]], [4, 1, 2, 1]);
t.eq("heat: Monday 10:00", a.activity.heat[0][10], 4);
t.eq("timeline: one bucket per day of the range", [a.timeline.unit, a.timeline.buckets.length], ["day", 7]);
t.eq("timeline: Nov 2 split by series", a.timeline.buckets[1].counts, [3, 2].map((x, i) => (i === 0 ? 3 : 2)));
t.eq("busiest day", a.highlights.busiestDays[0], { day: "2026-11-02", n: 5 });
t.eq("busiest hour", a.highlights.busiestHour, 10);

const rep = A.reportText(a);
t.ok("report has every section", ["OVERVIEW", "PARTICIPANTS", "CONVERSATION DYNAMICS", "ACTIVITY BY HOUR", "ACTIVITY BY WEEKDAY", "DAILY MESSAGES", "TOP WORDS", "TOP EMOJI", "MEDIA", "LONGEST MESSAGE PER PERSON"].every((s) => rep.includes(s)));
t.ok("report names you", rep.includes("me (you)"));
t.ok("report CRLF lines", rep.includes("\r\n") && !/[^\r]\n/.test(rep));

// shares are not words or photos; reaction admin events count as reactions
const shares = [
  rec(at(10, 2, 9, 0), "bea", "", { type: "share", link: "https://www.instagram.com/reel/x/", share_from: "creator", share_title: "a long caption with many words", media: [{ kind: "preview", url: "https://x/p.jpg" }] }),
  rec(at(10, 2, 9, 1), "me", "lol nice"),
  rec(at(10, 2, 9, 2), "me", "", { type: "link", link: "https://example.com/a", text: "look https://example.com/a" }),
  { type: "action_log", text: "bea reacted \u{1F602} to your message", sender: "bea", is_me: false, timestamp: at(10, 2, 9, 3), media: [], reactions: [] },
];
const sa = A.analyze(shares, { range: {} }, { nowMs: new Date(2026, 10, 3).getTime() });
const SP = Object.fromEntries(sa.people.map((p) => [p.key, p]));
t.eq("share counted as share, not photo", [SP.bea.shares, SP.bea.media.image, sa.totals.media], [1, 0, 0]);
t.ok("caption words not counted", !sa.words.some(([w]) => w === "caption" || w === "shared") && SP.bea.words === 0);
t.eq("external link counted once", sa.totals.links, 1);
t.eq("reaction log counted", [sa.totals.reactions, SP.bea.reactionsGiven, sa.reactions[0][0]], [1, 1, "\u{1F602}"]);

// group chat: series fold past 4 identities
const many = [];
["me", "a", "b", "c", "d", "e"].forEach((s, i) => {
  for (let k = 0; k <= i; k++) many.push(rec(at(10, 2, 10 + i, k), s, "x" + k));
});
const g = A.analyze(many, { range: {} }, { nowMs: new Date(2026, 10, 3).getTime() });
t.eq("series capped at 4 with Others", g.series.map((s) => s.label), ["me", "e", "d", "Others (3)"]);
t.ok("Others uses the neutral slot", g.series[3].slot === -1);
t.eq("all people still listed", g.people.length, 6);

// empty and long ranges
const e = A.analyze([], { range: { from: "2026-01-01", to: "2026-01-31" } }, { nowMs: new Date(2026, 5, 1).getTime() });
t.eq("empty analysis is safe", [e.totals.messages, e.timeline.buckets.length], [0, 31]);
const long = A.analyze([rec(at(0, 1, 9, 0), "me", "a"), rec(new Date(2026, 9, 1, 9).toISOString(), "x", "b")], { range: { from: "2025-01-01", to: "2026-10-31" } }, { nowMs: new Date(2026, 11, 1).getTime() });
t.eq("long range buckets by week", long.timeline.unit, "week");
t.eq("format duration", [A.fmtDuration(45000), A.fmtDuration(600000), A.fmtDuration(4500000), A.fmtDuration(3 * 86400000)], ["45s", "10m", "1h 15m", "3d 0h"]);

module.exports = t;
