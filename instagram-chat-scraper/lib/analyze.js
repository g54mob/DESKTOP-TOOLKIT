/**
 * lib/analyze.js -- turns a list of records (lib/records.js shape) into the
 * numbers the Analysis tab draws and the *_analysis.txt report prints.
 * Pure CommonJS: main computes it once and hands the renderer plain JSON, so
 * the dashboard and the text file cannot disagree.
 *
 * Definitions (they are printed in the report too):
 *   - A "message" is any record except an action_log event ("X named the
 *     group", "liked a message").
 *   - A new CONVERSATION starts after SESSION_GAP_MS of silence (6 h). The
 *     person who writes first in it "started" it.
 *   - A REPLY TIME is the gap between someone's message and the next message
 *     from a different person, counted only inside one conversation.
 *   - A TURN is a run of consecutive messages from one person.
 *   - Days, hours and weekdays are local time on this machine.
 */
"use strict";

const R = require("./records.js");

const SESSION_GAP_MS = 6 * 3600000;
const MAX_SERIES = 4; // chart identities: you + 3 others; the rest fold into "Others"
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

// Common English function words plus chat filler. Everything else counts.
const STOPWORDS = new Set((
  "a an the and or but if then than so to of in on at by for with from up down out about into over under " +
  "after before again also just only very too more most much many some any all each every both few other " +
  "such own same this that these those there here where when what which who whom whose why how " +
  "i me my mine myself you your yours yourself he him his she her hers it its itself we us our ours " +
  "they them their theirs is am are was were be been being have has had having do does did doing done " +
  "will would shall should can could may might must not no nor yes ok okay oh ah um uh hmm yeah yea ya " +
  "im i'm ive i've id i'd ill i'll youre you're youve you've dont don't doesnt doesn't didnt didn't isnt isn't " +
  "wasnt wasn't arent aren't cant can't wont won't wouldnt wouldn't couldnt couldn't shouldnt shouldn't " +
  "its it's thats that's theres there's whats what's lets let's hes he's shes she's were we're theyre they're " +
  "get got gets go goes going gonna wanna gotta like really well now still even back way thing things " +
  "u ur r n im dm"
).split(/\s+/));

const LAUGH = /(?:\b(?:a?ha(?:ha)+h?|he(?:he)+|lol+|lmf?ao+|rofl)\b|\u{1F602}|\u{1F923}|\u{1F639})/iu;
const URL_RX = /https?:\/\/\S+/g;
const WORD_RX = /\p{L}[\p{L}\p{M}\p{N}'\u2019]*/gu;
const PICTO = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
const SHARE_TYPES = new Set(["share", "media_share", "clip", "felix_share", "story_share", "reel_share", "profile", "xma_media_share", "xma_clip", "xma_story_share", "xma_reel_share"]);

const segmenter = typeof Intl !== "undefined" && Intl.Segmenter ? new Intl.Segmenter("en", { granularity: "grapheme" }) : null;

function emojisOf(text) {
  const out = [];
  if (!text || !PICTO.test(text)) return out;
  const parts = segmenter ? Array.from(segmenter.segment(text), (s) => s.segment) : Array.from(text);
  for (const g of parts) if (PICTO.test(g)) out.push(g);
  return out;
}

function wordsOf(text) {
  if (!text) return [];
  const clean = text.replace(URL_RX, " ").toLocaleLowerCase();
  const out = [];
  for (const m of clean.matchAll(WORD_RX)) {
    const w = m[0].replace(/\u2019/g, "'").replace(/'+$/, "");
    out.push(w);
  }
  return out;
}

function bump(map, key, n) {
  map.set(key, (map.get(key) || 0) + (n || 1));
}

function top(map, n) {
  return [...map.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, n);
}

// Emoji keyed without the VS16 presentation selector, shown as first seen.
function emojiKey(e) {
  return e.replace(/\uFE0F/g, "");
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo));
}

function dayIndex(ms) {
  const d = new Date(ms);
  return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / R.DAY_MS);
}

function dayStart(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function addDays(ms, n) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime();
}

function newPerson(key, isMe, name) {
  return {
    key, label: key, name: name || "", isMe: !!isMe, messages: 0, words: 0, chars: 0,
    media: { image: 0, video: 0, audio: 0, gif: 0 }, shares: 0, links: 0, likes: 0,
    reactionsGiven: 0, reactionsReceived: 0, replies: 0, questions: 0, laughs: 0,
    turns: 0, longestRun: 0, starts: 0, ends: 0, night: 0,
    byHour: new Array(24).fill(0), byWeekday: new Array(7).fill(0),
    replyGaps: [], wordCounts: new Map(), emojiCounts: new Map(), longest: null, firstMs: null, lastMs: null,
  };
}

/**
 * @param records chronological records
 * @param meta    { title, range, method, participants, viewer, ... }
 * @param opts    { nowMs, sessionGapMs }
 */
function analyze(records, meta, opts) {
  const o = opts || {};
  const nowMs = Number(o.nowMs) || Date.now();
  const gapMs = Number(o.sessionGapMs) || SESSION_GAP_MS;
  const m = meta || {};
  const { times, exact } = R.effectiveTimes(records, nowMs);

  const people = new Map();
  const emojiShown = new Map();
  const overallWords = new Map();
  const overallEmoji = new Map();
  const reactionEmoji = new Map();
  const daily = new Map(); // day -> Map(personKey -> n)
  const heat = Array.from({ length: 7 }, () => new Array(24).fill(0));
  const names = m.participant_names || {};
  let meKey = null;
  let events = 0;
  let timedCount = 0;

  const personOf = (key, isMe) => {
    let p = people.get(key);
    if (!p) {
      p = newPerson(key, isMe, names[key]);
      people.set(key, p);
    }
    if (isMe) {
      p.isMe = true;
      meKey = key;
    }
    return p;
  };
  for (const r of records) if (r.is_me && r.type !== "action_log") personOf(r.sender, true);

  const sessions = [];
  let cur = null;
  let prev = null; // { key, t }
  let run = 0;
  let silence = { ms: 0, from: null, to: null };

  // Some chats record reactions as admin events ("X reacted <emoji> to your
  // message") instead of on the message; counted only when no message in the
  // set carries reactions itself, so the two can never double count.
  const hasInline = records.some((r) => r.reactions && r.reactions.length);
  const reactionLogs = [];
  records.forEach((r, i) => {
    if (r.type === "action_log") {
      events++;
      const m = /\breacted\s+(.+?)\s+to\b/i.exec(r.text || "");
      if (m && !hasInline) reactionLogs.push({ who: r.sender || "unknown", isMe: r.is_me, emoji: m[1].trim() });
      return;
    }
    const p = personOf(r.sender || "unknown", r.is_me);
    const t = times[i];
    p.messages++;
    const text = r.text || "";
    const words = r.type === "like" || r.type === "placeholder" ? [] : wordsOf(text);
    p.words += words.length;
    p.chars += text.length;
    for (const w of words) {
      if (w.length < 2 || STOPWORDS.has(w)) continue;
      bump(p.wordCounts, w);
      bump(overallWords, w);
    }
    for (const e of emojisOf(text)) {
      const k = emojiKey(e);
      if (!emojiShown.has(k)) emojiShown.set(k, e);
      bump(p.emojiCounts, k);
      bump(overallEmoji, k);
    }
    for (const md of r.media || []) if (p.media[md.kind] !== undefined) p.media[md.kind]++;
    if (SHARE_TYPES.has(r.type)) p.shares++;
    else if (r.link || /https?:\/\//.test(text)) p.links++;
    if (r.type === "like") p.likes++;
    if (r.reply_to) p.replies++;
    if (/\?/.test(text.replace(URL_RX, ""))) p.questions++;
    if (LAUGH.test(text)) p.laughs++;
    if (words.length && (!p.longest || words.length > p.longest.words)) {
      p.longest = { words: words.length, text: text.length > 280 ? text.slice(0, 277) + "..." : text, ms: t };
    }
    for (const x of r.reactions || []) {
      p.reactionsReceived++;
      const k = emojiKey(x.emoji || "");
      if (!emojiShown.has(k)) emojiShown.set(k, x.emoji);
      bump(reactionEmoji, k);
      const giverKey = x.sender === "you" && meKey ? meKey : x.sender;
      if (giverKey) personOf(giverKey, giverKey === meKey).reactionsGiven++;
    }

    // -- turns and runs (order only, no clock needed)
    if (prev && prev.key === p.key) run++;
    else {
      if (prev) {
        const pp = people.get(prev.key);
        pp.longestRun = Math.max(pp.longestRun, run);
      }
      p.turns++;
      run = 1;
    }

    if (t !== null) {
      timedCount++;
      const d = new Date(t);
      const h = d.getHours();
      const wd = (d.getDay() + 6) % 7;
      p.byHour[h]++;
      p.byWeekday[wd]++;
      heat[wd][h]++;
      if (h < 5) p.night++;
      if (p.firstMs === null) p.firstMs = t;
      p.lastMs = t;
      const day = R.ymd(t);
      if (!daily.has(day)) daily.set(day, new Map());
      bump(daily.get(day), p.key);

      const gap = prev && prev.t !== null ? t - prev.t : null;
      if (gap === null || gap > gapMs || !cur) {
        if (cur) sessions.push(cur);
        cur = { start: t, end: t, count: 0, starter: p.key, ender: p.key };
      }
      cur.count++;
      cur.end = t;
      cur.ender = p.key;
      if (gap !== null && gap > silence.ms) silence = { ms: gap, from: prev.t, to: t };
      if (prev && prev.key !== p.key && gap !== null && gap <= gapMs && gap >= 0) p.replyGaps.push(gap);
    }
    prev = { key: p.key, t };
  });
  if (prev) {
    const pp = people.get(prev.key);
    pp.longestRun = Math.max(pp.longestRun, run);
  }
  if (cur) sessions.push(cur);
  for (const x of reactionLogs) {
    const giver = personOf(x.who, x.isMe);
    giver.reactionsGiven++;
    const k = emojiKey(x.emoji);
    if (!emojiShown.has(k)) emojiShown.set(k, x.emoji);
    bump(reactionEmoji, k);
  }
  for (const s of sessions) {
    people.get(s.starter).starts++;
    people.get(s.ender).ends++;
  }

  // -- people: you first, then by message count
  const list = [...people.values()].sort((a, b) => (b.isMe - a.isMe) || (b.messages - a.messages) || (a.key < b.key ? -1 : 1));
  const totalMessages = list.reduce((n, p) => n + p.messages, 0);
  let slot = 1;
  const personOut = list.map((p) => {
    const gaps = p.replyGaps.slice().sort((a, b) => a - b);
    const mean = gaps.length ? Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length) : null;
    const out = {
      key: p.key, label: p.label, name: p.name, isMe: p.isMe,
      slot: p.isMe ? 0 : slot++,
      messages: p.messages, share: totalMessages ? p.messages / totalMessages : 0,
      words: p.words, chars: p.chars, avgWords: p.messages ? p.words / p.messages : 0,
      media: p.media, mediaTotal: p.media.image + p.media.video + p.media.audio + p.media.gif,
      shares: p.shares, links: p.links, likes: p.likes,
      reactionsGiven: p.reactionsGiven, reactionsReceived: p.reactionsReceived,
      replies: p.replies, questions: p.questions, laughs: p.laughs,
      turns: p.turns, perTurn: p.turns ? p.messages / p.turns : 0, longestRun: p.longestRun,
      starts: p.starts, ends: p.ends, nightShare: p.messages ? p.night / p.messages : 0,
      reply: { n: gaps.length, median: quantile(gaps, 0.5), p90: quantile(gaps, 0.9), mean },
      topWords: top(p.wordCounts, 12),
      topEmoji: top(p.emojiCounts, 8).map(([k, n]) => [emojiShown.get(k) || k, n]),
      longest: p.longest, firstMs: p.firstMs, lastMs: p.lastMs,
      byHour: p.byHour, byWeekday: p.byWeekday,
    };
    return out;
  });

  // -- chart series: up to MAX_SERIES identities, the tail folded into "Others"
  const ranked = personOut.filter((p) => p.messages > 0);
  const named = ranked.slice(0, ranked.length > MAX_SERIES ? MAX_SERIES - 1 : MAX_SERIES);
  const folded = ranked.slice(named.length);
  const series = named.map((p) => ({ key: p.key, label: p.label, isMe: p.isMe, slot: p.slot, members: [p.key] }));
  if (folded.length) series.push({ key: "__others__", label: "Others (" + folded.length + ")", isMe: false, slot: -1, members: folded.map((p) => p.key) });
  const seriesOf = new Map();
  series.forEach((s, si) => s.members.forEach((k) => seriesOf.set(k, si)));
  const sumBySeries = (pick) => series.map((s) => s.members.reduce((acc, k) => {
    const p = personOut.find((x) => x.key === k);
    const arr = pick(p);
    return acc.map((v, i) => v + arr[i]);
  }, new Array(pick(personOut[0]).length).fill(0)));

  const byHour = personOut.length ? sumBySeries((p) => p.byHour) : [];
  const byWeekday = personOut.length ? sumBySeries((p) => p.byWeekday) : [];

  // -- calendar: active days, streaks, timeline buckets
  const days = [...daily.keys()].sort();
  const activeDays = days.length;
  let longestStreak = { days: 0, from: null, to: null };
  let streak = 0;
  let streakStart = null;
  let lastIdx = null;
  for (const day of days) {
    const ms = new Date(day + "T12:00:00").getTime();
    const idx = dayIndex(ms);
    if (lastIdx !== null && idx === lastIdx + 1) streak++;
    else {
      streak = 1;
      streakStart = day;
    }
    if (streak > longestStreak.days) longestStreak = { days: streak, from: streakStart, to: day };
    lastIdx = idx;
  }

  const bounds = R.rangeBounds(m.range);
  const firstMs = times.find((t) => t !== null);
  const lastMs = [...times].reverse().find((t) => t !== null);
  const spanStart = bounds.fromMs ? dayStart(bounds.fromMs) : firstMs !== undefined ? dayStart(firstMs) : null;
  let spanEnd = bounds.toMs !== Infinity ? dayStart(Math.min(bounds.toMs, nowMs)) : dayStart(nowMs);
  if (lastMs !== undefined && dayStart(lastMs) > spanEnd) spanEnd = dayStart(lastMs);
  const calendarDays = spanStart !== null && spanEnd >= spanStart ? dayIndex(spanEnd) - dayIndex(spanStart) + 1 : 0;

  const timeline = { unit: "day", buckets: [] };
  if (calendarDays > 0) {
    timeline.unit = calendarDays <= 120 ? "day" : calendarDays <= 730 ? "week" : "month";
    const keyOf = (ms) => {
      const d = new Date(ms);
      if (timeline.unit === "day") return R.ymd(ms);
      if (timeline.unit === "month") return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0");
      return R.ymd(addDays(ms, -((d.getDay() + 6) % 7))); // Monday of that week
    };
    const index = new Map();
    for (let ms = spanStart; ms <= spanEnd; ms = addDays(ms, 1)) {
      const k = keyOf(ms);
      if (!index.has(k)) {
        index.set(k, timeline.buckets.length);
        timeline.buckets.push({ key: k, startMs: ms, counts: new Array(series.length).fill(0), total: 0 });
      }
    }
    for (const [day, counts] of daily) {
      const b = timeline.buckets[index.get(keyOf(new Date(day + "T12:00:00").getTime()))];
      if (!b) continue;
      for (const [k, n] of counts) {
        const si = seriesOf.get(k);
        if (si !== undefined) b.counts[si] += n;
        b.total += n;
      }
    }
  }

  const dayTotals = days.map((d) => ({ day: d, n: [...daily.get(d).values()].reduce((a, b) => a + b, 0) }));
  const busiestDays = dayTotals.slice().sort((a, b) => b.n - a.n || (a.day < b.day ? -1 : 1)).slice(0, 5);
  const hourTotals = new Array(24).fill(0);
  const weekdayTotals = new Array(7).fill(0);
  for (let wd = 0; wd < 7; wd++) for (let h = 0; h < 24; h++) {
    hourTotals[h] += heat[wd][h];
    weekdayTotals[wd] += heat[wd][h];
  }
  const argmax = (arr) => arr.reduce((best, v, i) => (v > arr[best] ? i : best), 0);

  const sessionCount = sessions.length;
  const longestSession = sessions.reduce((best, s) => (!best || s.count > best.count ? s : best), null);
  const media = personOut.reduce((acc, p) => {
    for (const k of Object.keys(acc.kinds)) acc.kinds[k] += p.media[k];
    acc.shares += p.shares;
    acc.links += p.links;
    return acc;
  }, { kinds: { image: 0, video: 0, audio: 0, gif: 0 }, shares: 0, links: 0 });

  return {
    version: 1,
    meta: {
      title: m.title || "", threadId: m.thread_id || "", method: m.method || "", viewer: m.viewer || meKey || "",
      range: { from: bounds.from, to: bounds.to }, exportedAt: m.exported_at || null,
      utcOffset: R.utcOffsetLabel(nowMs), approxTimes: records.length > 0 && exact < records.length * 0.5,
      sessionGapMs: gapMs,
    },
    totals: {
      messages: totalMessages, events, records: records.length, timed: timedCount,
      words: personOut.reduce((n, p) => n + p.words, 0),
      chars: personOut.reduce((n, p) => n + p.chars, 0),
      media: media.kinds.image + media.kinds.video + media.kinds.audio + media.kinds.gif,
      mediaKinds: media.kinds, shares: media.shares, links: media.links,
      reactions: Math.max(personOut.reduce((n, p) => n + p.reactionsReceived, 0), personOut.reduce((n, p) => n + p.reactionsGiven, 0)),
      replies: personOut.reduce((n, p) => n + p.replies, 0),
      questions: personOut.reduce((n, p) => n + p.questions, 0),
      laughs: personOut.reduce((n, p) => n + p.laughs, 0),
      firstMs: firstMs === undefined ? null : firstMs, lastMs: lastMs === undefined ? null : lastMs,
      activeDays, calendarDays,
      perActiveDay: activeDays ? totalMessages / activeDays : 0,
      perDay: calendarDays ? totalMessages / calendarDays : 0,
    },
    people: personOut.map((p) => {
      const c = Object.assign({}, p);
      delete c.byHour;
      delete c.byWeekday;
      return c;
    }),
    series,
    activity: { byHour, byWeekday, hourTotals, weekdayTotals, heat, weekdays: WEEKDAYS },
    timeline,
    highlights: {
      busiestDays,
      busiestHour: totalMessages && timedCount ? argmax(hourTotals) : null,
      busiestWeekday: totalMessages && timedCount ? argmax(weekdayTotals) : null,
      longestStreak,
      longestSilence: silence.ms ? silence : null,
      sessions: {
        count: sessionCount,
        avgMessages: sessionCount ? sessions.reduce((n, s) => n + s.count, 0) / sessionCount : 0,
        avgMinutes: sessionCount ? sessions.reduce((n, s) => n + (s.end - s.start), 0) / sessionCount / 60000 : 0,
        longest: longestSession ? { messages: longestSession.count, ms: longestSession.end - longestSession.start, start: longestSession.start, starter: longestSession.starter } : null,
      },
    },
    words: top(overallWords, 30),
    emoji: top(overallEmoji, 16).map(([k, n]) => [emojiShown.get(k) || k, n]),
    reactions: top(reactionEmoji, 10).map(([k, n]) => [emojiShown.get(k) || k, n]),
  };
}

// -- formatting shared by the report (and mirrored by renderer.js) --------------

function fmtInt(n) {
  return Math.round(Number(n) || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function fmtDec(n, d) {
  return (Number(n) || 0).toFixed(d === undefined ? 1 : d);
}

function fmtPct(f) {
  return (100 * (Number(f) || 0)).toFixed(1) + "%";
}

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

// -- the *_analysis.txt report ---------------------------------------------------

const BAR = "\u2588";
const RULE = "=".repeat(78);

function bar(n, max, width) {
  if (!max || !n) return "";
  return BAR.repeat(Math.max(1, Math.round((n / max) * width)));
}

function cols(cells, widths) {
  return cells.map((c, i) => {
    const s = String(c);
    return i === 0 ? s.padEnd(widths[i]) : s.padStart(widths[i]);
  }).join("  ");
}

function reportText(a) {
  const L = [];
  const t = a.totals;
  const h = a.highlights;
  const who = (p) => p.label + (p.isMe ? " (you)" : "");
  const range = (a.meta.range.from || "the beginning") + " .. " + (a.meta.range.to || "now");
  L.push("INSTAGRAM CHAT ANALYSIS");
  L.push("Conversation : " + (a.meta.title || a.meta.threadId || "unknown"));
  L.push("Date range   : " + range + "  (" + fmtInt(t.calendarDays) + " days; times are local, " + a.meta.utcOffset + ")");
  L.push("Messages     : " + fmtInt(t.messages) + (t.events ? "  (+" + fmtInt(t.events) + " events)" : "") + "   via " + (a.meta.method === "dom" ? "page text" : "Instagram's own data (GraphQL)"));
  if (a.meta.approxTimes) L.push("Note         : most messages had no exact time (page-text mode); time-of-day figures use the date separators.");
  L.push(RULE);

  L.push("", "OVERVIEW");
  const kv = [
    ["Messages", fmtInt(t.messages)], ["Active days", fmtInt(t.activeDays) + " of " + fmtInt(t.calendarDays)],
    ["Words", fmtInt(t.words)], ["Messages / active day", fmtDec(t.perActiveDay)],
    ["Photos + videos + voice + gifs", fmtInt(t.media)], ["Shared posts / reels / stories", fmtInt(t.shares)],
    ["Links", fmtInt(t.links)], ["Reactions", fmtInt(t.reactions)],
    ["Quote replies", fmtInt(t.replies)], ["Questions asked", fmtInt(t.questions)],
    ["Laughs (haha / lol / laughing emoji)", fmtInt(t.laughs)],
    ["First message", t.firstMs ? R.localStamp(t.firstMs) : "-"], ["Last message", t.lastMs ? R.localStamp(t.lastMs) : "-"],
  ];
  for (const [k, v] of kv) L.push("  " + (k + " ").padEnd(40, ".") + " " + v);

  L.push("", "PARTICIPANTS");
  const w = [24, 7, 7, 8, 6, 6, 6, 10, 6, 6];
  L.push("  " + cols(["name", "msgs", "share", "words", "w/msg", "media", "links", "reacts in", "?", "laughs"], w));
  for (const p of a.people) {
    L.push("  " + cols([who(p).slice(0, 24), fmtInt(p.messages), fmtPct(p.share), fmtInt(p.words), fmtDec(p.avgWords), fmtInt(p.mediaTotal), fmtInt(p.links), fmtInt(p.reactionsReceived), fmtInt(p.questions), fmtInt(p.laughs)], w));
  }
  L.push("");
  for (const p of a.people.filter((x) => x.messages)) L.push("  " + who(p).slice(0, 24).padEnd(24) + " " + bar(p.share, 1, 40).padEnd(40) + " " + fmtPct(p.share));

  L.push("", "CONVERSATION DYNAMICS  (a new conversation starts after " + fmtDuration(a.meta.sessionGapMs) + " of silence)");
  const s = h.sessions;
  L.push("  Conversations ........ " + fmtInt(s.count) + (s.count ? "   avg " + fmtDec(s.avgMessages) + " messages, " + fmtDuration(s.avgMinutes * 60000) : ""));
  if (s.longest) L.push("  Longest .............. " + fmtInt(s.longest.messages) + " messages over " + fmtDuration(s.longest.ms) + ", from " + R.localStamp(s.longest.start));
  if (h.longestStreak.days) L.push("  Longest daily streak . " + h.longestStreak.days + " days (" + h.longestStreak.from + " .. " + h.longestStreak.to + ")");
  if (h.longestSilence) L.push("  Longest silence ...... " + fmtDuration(h.longestSilence.ms) + " (" + R.localStamp(h.longestSilence.from) + " -> " + R.localStamp(h.longestSilence.to) + ")");
  L.push("");
  const w2 = [24, 9, 9, 9, 10, 9, 9];
  L.push("  " + cols(["name", "started", "ended", "reply med", "reply p90", "msg/turn", "max run"], w2));
  for (const p of a.people.filter((x) => x.messages)) {
    L.push("  " + cols([who(p).slice(0, 24), fmtInt(p.starts), fmtInt(p.ends), fmtDuration(p.reply.median), fmtDuration(p.reply.p90), fmtDec(p.perTurn), fmtInt(p.longestRun)], w2));
  }

  if (t.timed) {
    L.push("", "ACTIVITY BY HOUR (local)");
    const maxH = Math.max(...a.activity.hourTotals);
    a.activity.hourTotals.forEach((n, hr) => L.push("  " + String(hr).padStart(2, "0") + ":00  " + bar(n, maxH, 50).padEnd(50) + " " + fmtInt(n)));
    L.push("", "ACTIVITY BY WEEKDAY");
    const maxW = Math.max(...a.activity.weekdayTotals);
    a.activity.weekdayTotals.forEach((n, wd) => L.push("  " + a.activity.weekdays[wd] + "    " + bar(n, maxW, 50).padEnd(50) + " " + fmtInt(n)));

    const tl = a.timeline;
    L.push("", (tl.unit === "day" ? "DAILY" : tl.unit === "week" ? "WEEKLY (weeks start Monday)" : "MONTHLY") + " MESSAGES");
    const maxB = Math.max(1, ...tl.buckets.map((b) => b.total));
    for (const b of tl.buckets) {
      const label = tl.unit === "day" ? b.key + " " + a.activity.weekdays[(new Date(b.startMs).getDay() + 6) % 7] : b.key;
      L.push("  " + label.padEnd(15) + bar(b.total, maxB, 50).padEnd(50) + " " + (b.total ? fmtInt(b.total) : ""));
    }
    if (h.busiestDays.length) {
      L.push("", "BUSIEST DAYS");
      for (const d of h.busiestDays) L.push("  " + d.day + "  " + fmtInt(d.n) + " messages");
    }
  }

  L.push("", "TOP WORDS  (common words removed)");
  L.push("  " + (a.words.length ? a.words.map(([wd, n]) => wd + " " + n).join(", ") : "-"));
  for (const p of a.people.filter((x) => x.topWords.length)) L.push("  " + who(p) + ": " + p.topWords.map(([wd, n]) => wd + " " + n).join(", "));
  L.push("", "TOP EMOJI");
  L.push("  " + (a.emoji.length ? a.emoji.map(([e, n]) => e + " " + n).join("   ") : "-"));
  for (const p of a.people.filter((x) => x.topEmoji.length)) L.push("  " + who(p) + ": " + p.topEmoji.map(([e, n]) => e + " " + n).join("   "));
  L.push("", "TOP REACTIONS");
  L.push("  " + (a.reactions.length ? a.reactions.map(([e, n]) => e + " " + n).join("   ") : "-"));

  L.push("", "MEDIA");
  const mk = t.mediaKinds;
  L.push("  photos " + fmtInt(mk.image) + "   videos " + fmtInt(mk.video) + "   voice " + fmtInt(mk.audio) + "   gifs " + fmtInt(mk.gif) + "   shared posts " + fmtInt(t.shares) + "   links " + fmtInt(t.links));

  const longest = a.people.filter((p) => p.longest);
  if (longest.length) {
    L.push("", "LONGEST MESSAGE PER PERSON");
    for (const p of longest) {
      L.push("  " + who(p) + " -- " + p.longest.words + " words" + (p.longest.ms ? ", " + R.localStamp(p.longest.ms) : ""));
      L.push("    \"" + p.longest.text.replace(/\s*\r?\n\s*/g, " ") + "\"");
    }
  }
  L.push("", RULE, "Generated by Instagram Chat Scraper");
  return L.join("\r\n") + "\r\n";
}

module.exports = { analyze, reportText, fmtInt, fmtDec, fmtPct, fmtDuration, wordsOf, emojisOf, SESSION_GAP_MS, STOPWORDS };
