/**
 * lib/records.js -- ONE message record shape, the date-range rules and the
 * serialisers. Pure: no DOM, no Electron, no Node APIs.
 *
 * Loaded two ways, so it is UMD:
 *   - require()d by main.js (API scraping, file writing, analysis) and the tests;
 *   - injected into Instagram's page (an isolated JS world, see lib/agent.js),
 *     where the page-scroll reader needs tsToIso / parseTimeLabel. There it
 *     sets globalThis.IGCS.
 *
 * Record shape:
 *   { id, timestamp (ISO or null), time_label, sender_id, sender, sender_name,
 *     is_me, type, text, link, media: [{kind,url}], reactions: [{emoji,sender}],
 *     reply_to: {id,sender,text} | null }
 *
 * Instagram's GraphQL message nodes are normalised into this shape by
 * lib/gql.js. The time-label parser and serialisers started as the browser
 * extension's lib/format.js (browser-extensions/instagram-chat-scraper); the
 * copy lives here because every app in this tree must build on its own.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.IGCS = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const DAY_MS = 86400000;

  // -- timestamps ------------------------------------------------------------

  function tsToIso(ts) {
    if (ts === undefined || ts === null || ts === "") return null;
    let n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return null;
    // direct_v2 timestamps are microseconds; accept ms / s too.
    if (n > 1e14) n = n / 1000;
    else if (n < 1e11) n = n * 1000;
    const d = new Date(n);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }

  function pad(n) {
    return String(n).padStart(2, "0");
  }

  /** Local calendar day of a ms timestamp, "YYYY-MM-DD". */
  function ymd(ms) {
    const d = new Date(ms);
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  }

  function parseYmd(s) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ""));
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]) - 1;
    const d = Number(m[3]);
    const date = new Date(y, mo, d);
    if (date.getFullYear() !== y || date.getMonth() !== mo || date.getDate() !== d) return null;
    return { y, mo, d };
  }

  /**
   * A date range as the user typed it ({from, to} as "YYYY-MM-DD" or empty)
   * -> local-time bounds, both inclusive: from 00:00:00.000 to 23:59:59.999.
   * An empty `from` is "the beginning", an empty `to` is "now".
   */
  function rangeBounds(range) {
    const r = range || {};
    const f = parseYmd(r.from);
    const t = parseYmd(r.to);
    const fromMs = f ? new Date(f.y, f.mo, f.d, 0, 0, 0, 0).getTime() : 0;
    const toMs = t ? new Date(t.y, t.mo, t.d, 23, 59, 59, 999).getTime() : Infinity;
    return { fromMs, toMs, from: f ? r.from : "", to: t ? r.to : "" };
  }

  function validateRange(range, nowMs) {
    const r = range || {};
    if (r.from && !parseYmd(r.from)) return "From is not a valid date";
    if (r.to && !parseYmd(r.to)) return "To is not a valid date";
    const b = rangeBounds(r);
    if (b.fromMs && b.toMs !== Infinity && b.fromMs > b.toMs) return "From is after To";
    if (b.fromMs && b.fromMs > (Number(nowMs) || Date.now())) return "From is in the future";
    return null;
  }

  function sortChronological(records) {
    return records
      .map((r, i) => ({ r, i }))
      .sort((a, b) => {
        const ta = a.r.timestamp;
        const tb = b.r.timestamp;
        if (ta && tb && ta !== tb) return ta < tb ? -1 : 1;
        return a.i - b.i;
      })
      .map((x) => x.r);
  }

  // De-duplicates by id, keeping the first occurrence.
  function dedupe(records) {
    const seen = new Set();
    const out = [];
    for (const r of records) {
      const key = r.id || null;
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      out.push(r);
    }
    return out;
  }

  function stripMedia(records) {
    return records.map((r) => Object.assign({}, r, { media: [] }));
  }

  // -- page-scroll time labels ---------------------------------------------------

  const MONTHS = {
    jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
    may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7,
    sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
  };
  const WEEKDAYS = {
    sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2,
    wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4,
    fri: 5, friday: 5, sat: 6, saturday: 6,
  };
  const MONTH_RX = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";

  function parseClock(s) {
    const m = /(\d{1,2}):(\d{2})(?:\s*(am|pm))?/i.exec(s || "");
    if (!m) return null;
    let h = Number(m[1]);
    const min = Number(m[2]);
    const ap = (m[3] || "").toLowerCase();
    if (ap === "pm" && h < 12) h += 12;
    else if (ap === "am" && h === 12) h = 0;
    return { h, min };
  }

  // Parses Instagram's on-screen date separators ("Today 2:15 PM", "Yesterday",
  // "Mon 11:20 AM", "Oct 20, 2026, 3:11 PM", "20 Oct 2026", "3:15 PM") into a
  // ms timestamp relative to `nowMs`. A label without a clock means the END of
  // that day, so a day-granular range keeps the whole day.
  function parseTimeLabel(label, nowMs) {
    if (!label || typeof label !== "string") return null;
    const refMs = Number(nowMs) > 0 ? Number(nowMs) : Date.now();
    const ref = new Date(refMs);
    const s = label.trim();
    const clock = parseClock(s);
    const applyClock = (d) => {
      if (clock) d.setHours(clock.h, clock.min, 0, 0);
      else d.setHours(23, 59, 59, 999);
      return d.getTime();
    };

    if (/^today\b/i.test(s)) return applyClock(new Date(ref.getFullYear(), ref.getMonth(), ref.getDate()));
    if (/^yesterday\b/i.test(s)) return applyClock(new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - 1));

    const m1 = new RegExp("\\b" + MONTH_RX + "\\.?\\s+(\\d{1,2})(?:[,\\s]+(\\d{4}))?\\b", "i").exec(s);
    if (m1) {
      const mon = MONTHS[m1[1].toLowerCase()];
      const day = Number(m1[2]);
      const yr = m1[3] ? Number(m1[3]) : ref.getFullYear();
      let ts = applyClock(new Date(yr, mon, day));
      if (!m1[3] && ts > refMs + DAY_MS) ts = applyClock(new Date(yr - 1, mon, day));
      return ts;
    }
    const m2 = new RegExp("\\b(\\d{1,2})\\s+" + MONTH_RX + "\\.?(?:[,\\s]+(\\d{4}))?\\b", "i").exec(s);
    if (m2) {
      const day = Number(m2[1]);
      const mon = MONTHS[m2[2].toLowerCase()];
      const yr = m2[3] ? Number(m2[3]) : ref.getFullYear();
      let ts = applyClock(new Date(yr, mon, day));
      if (!m2[3] && ts > refMs + DAY_MS) ts = applyClock(new Date(yr - 1, mon, day));
      return ts;
    }
    const mw = /^(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)\b/i.exec(s);
    if (mw) {
      const target = WEEKDAYS[mw[1].toLowerCase()];
      let diff = (ref.getDay() - target + 7) % 7;
      if (diff === 0 && applyClock(new Date(ref.getFullYear(), ref.getMonth(), ref.getDate())) > refMs) diff = 7;
      return applyClock(new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - diff));
    }
    if (clock && /^[\d:\s]+(am|pm)?$/i.test(s)) return applyClock(new Date(ref.getFullYear(), ref.getMonth(), ref.getDate()));

    const parsed = Date.parse(s);
    return Number.isNaN(parsed) ? null : parsed;
  }

  function recordTimeMs(r, nowMs) {
    if (r && r.timestamp) {
      const t = Date.parse(r.timestamp);
      if (!Number.isNaN(t)) return t;
    }
    if (r && r.time_label) return parseTimeLabel(r.time_label, nowMs);
    return null;
  }

  /**
   * One time per record, for filtering and analysis. API records have exact
   * timestamps; page-scroll records only know the separator above them, so a
   * record without its own time takes the last known time before it (and the
   * leading ones take the first known time). `exact` counts the records that
   * had a timestamp of their own.
   */
  function effectiveTimes(records, nowMs) {
    const out = new Array(records.length).fill(null);
    let last = null;
    let exact = 0;
    for (let i = 0; i < records.length; i++) {
      const own = records[i] && records[i].timestamp ? Date.parse(records[i].timestamp) : NaN;
      if (!Number.isNaN(own)) exact++;
      const t = recordTimeMs(records[i], nowMs);
      if (t !== null) last = t;
      out[i] = last;
    }
    const first = out.find((t) => t !== null);
    if (first !== undefined) for (let i = 0; i < out.length && out[i] === null; i++) out[i] = first;
    return { times: out, exact };
  }

  /** Keeps the records whose (effective) time falls inside the range. */
  function filterByRange(records, range, nowMs) {
    const b = rangeBounds(range);
    if (!b.fromMs && b.toMs === Infinity) return records.slice();
    const { times } = effectiveTimes(records, nowMs);
    return records.filter((r, i) => times[i] === null || (times[i] >= b.fromMs && times[i] <= b.toMs));
  }

  // -- serialisers ---------------------------------------------------------------

  // Quotes when needed; prefixes formula-looking cells with ' so a chat
  // message like "=HYPERLINK(...)" cannot execute when opened in Excel.
  function csvCell(v) {
    let s = v === null || v === undefined ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  const CSV_COLUMNS = [
    "timestamp", "time_label", "sender", "sender_name", "is_me", "type",
    "text", "link", "share_from", "share_title", "media", "reactions", "reply_to_sender", "reply_to_text", "id",
  ];

  function toCSV(meta, records) {
    const lines = [CSV_COLUMNS.join(",")];
    for (const r of records) {
      lines.push([
        r.timestamp || "", r.time_label || "", r.sender, r.sender_name, r.is_me ? "true" : "false", r.type,
        r.text, r.link, r.share_from || "", r.share_title || "", r.media.map((m) => m.url).join(" "),
        r.reactions.map((x) => x.emoji + " " + x.sender).join("; "),
        r.reply_to ? r.reply_to.sender : "", r.reply_to ? r.reply_to.text : "", r.id,
      ].map(csvCell).join(","));
    }
    // BOM so Excel opens the file as UTF-8 (emoji, non-Latin scripts).
    return "\uFEFF" + lines.join("\r\n") + "\r\n";
  }

  function toJSON(meta, records) {
    return JSON.stringify({ meta, messages: records }, null, 2) + "\n";
  }

  function localStamp(ms) {
    const d = new Date(ms);
    return ymd(ms) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }

  const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

  function longDay(ms) {
    const d = new Date(ms);
    return WEEKDAY_NAMES[d.getDay()] + ", " + d.getDate() + " " + MONTH_NAMES[d.getMonth()] + " " + d.getFullYear();
  }

  /** "UTC+05:30" for the machine's offset at `ms`. */
  function utcOffsetLabel(ms) {
    const off = -new Date(ms).getTimezoneOffset();
    const sign = off >= 0 ? "+" : "-";
    const a = Math.abs(off);
    return "UTC" + sign + pad(Math.floor(a / 60)) + ":" + pad(a % 60);
  }

  function rangeLabel(range) {
    const b = rangeBounds(range);
    return (b.from || "the beginning") + " .. " + (b.to || "now");
  }

  function participantsLine(meta) {
    const names = meta.participant_names || {};
    const list = (meta.participants || []).map((u) => (names[u] ? u + " (" + names[u] + ")" : u));
    if (meta.viewer) list.push(meta.viewer + " (you)");
    return list.join(", ") || "unknown";
  }

  // Messages exclude admin events, the definition every screen and report uses.
  function countLine(records) {
    const events = records.filter((r) => r.type === "action_log").length;
    return (records.length - events) + " messages" + (events ? " (+" + events + " events)" : "");
  }

  const METHOD_NAMES = { api: "Instagram's own data (GraphQL)", dom: "page text" };
  const RULE = "=".repeat(78);

  /**
   * The transcript: a header block, then one line per message under a rule for
   * every calendar day. Continuation lines, links, media, replies and
   * reactions are indented under the message they belong to.
   */
  function toTXT(meta, records) {
    const nowMs = meta.exported_at ? Date.parse(meta.exported_at) : Date.now();
    const exportedMs = Number.isNaN(nowMs) ? Date.now() : nowMs;
    const out = [
      "Instagram conversation : " + (meta.title || meta.thread_id || "unknown"),
      "Participants           : " + participantsLine(meta),
      "Date range             : " + rangeLabel(meta.range) + "   (times are local, " + utcOffsetLabel(exportedMs) + ")",
      "Messages               : " + countLine(records),
      "Exported               : " + localStamp(exportedMs) + " via " + (METHOD_NAMES[meta.method] || meta.method || "?"),
      "Tool                   : " + (meta.tool || "Instagram Chat Scraper"),
      RULE,
    ];
    if (meta.method === "dom") {
      out.splice(out.length - 1, 0, "Note                   : page-scroll mode reads the chat as drawn; times come from the date separators Instagram shows, not from each message.");
    }
    const { times } = effectiveTimes(records, exportedMs);
    const IND = "        ";
    let lastDay = "";
    records.forEach((r, i) => {
      const own = r.timestamp ? Date.parse(r.timestamp) : NaN;
      const t = times[i];
      const day = t !== null ? ymd(t) : (r.time_label || "");
      if (day && day !== lastDay) {
        const head = "--- " + (t !== null ? longDay(t) : day) + " ";
        out.push("", head + "-".repeat(Math.max(3, 78 - head.length)));
        lastDay = day;
      }
      const when = !Number.isNaN(own) ? "[" + localStamp(own).slice(11) + "] " : "[--:--] ";
      const who = r.sender || "unknown";
      out.push(when + who + ": " + bodyOf(r).replace(/\r?\n/g, "\r\n" + IND));
      if (r.text && r.share_from && r.type === "share") out.push(IND + "[shared from " + r.share_from + "]");
      if (r.share_title) out.push(IND + "caption: " + r.share_title.replace(/\s*\r?\n\s*/g, " "));
      if (r.reply_to) out.push(IND + "| reply to " + r.reply_to.sender + ": " + String(r.reply_to.text || "").replace(/\s*\r?\n\s*/g, " ").slice(0, 200));
      if (r.link) out.push(IND + "link: " + r.link);
      for (const m of r.media) out.push(IND + "[" + m.kind + "] " + (m.url || "(no url)"));
      if (r.reactions.length) out.push(IND + "reactions: " + r.reactions.map((x) => x.emoji + " " + x.sender).join(", "));
    });
    out.push("", RULE, "End of conversation (" + countLine(records) + ")");
    return out.join("\r\n") + "\r\n";
  }

  /** What a message says, for people: its text, else what it was. */
  function bodyOf(r) {
    if (r.text) return r.text;
    if (r.share_from) return r.type === "link" ? "[link from " + r.share_from + "]" : "[shared from " + r.share_from + "]";
    if (r.type === "share") return "[shared post]";
    return "[" + r.type + "]";
  }

  function esc(s) {
    return String(s === null || s === undefined ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function safeUrl(u) {
    return /^https:\/\//i.test(u || "") ? u : "";
  }

  // A self-contained chat view. Every value is escaped; only https URLs are
  // turned into links or images.
  function toHTML(meta, records) {
    const nowMs = meta.exported_at ? Date.parse(meta.exported_at) : Date.now();
    const { times } = effectiveTimes(records, nowMs);
    const rows = [];
    let lastDay = "";
    let lastSender = null;
    records.forEach((r, i) => {
      const t = times[i];
      const day = t !== null ? ymd(t) : r.time_label;
      if (day && day !== lastDay) {
        rows.push('<div class="day">' + esc(t !== null ? longDay(t) : day) + "</div>");
        lastDay = day;
        lastSender = null;
      }
      const senderKey = r.is_me + "|" + r.sender;
      const first = senderKey !== lastSender;
      lastSender = senderKey;
      const media = r.media.map((m) => {
        const u = safeUrl(m.url);
        if (!u) return "";
        if (m.kind === "image" || m.kind === "gif" || m.kind === "preview") return '<a href="' + esc(u) + '" target="_blank" rel="noopener"><img src="' + esc(u) + '" alt="' + esc(m.kind) + '" loading="lazy"></a>';
        return '<a class="file" href="' + esc(u) + '" target="_blank" rel="noopener">' + esc(m.kind) + "</a>";
      }).join("");
      const link = safeUrl(r.link) ? '<a class="link" href="' + esc(r.link) + '" target="_blank" rel="noopener">' + esc(r.link) + "</a>" : "";
      const reply = r.reply_to ? '<div class="reply">' + esc(r.reply_to.sender) + ": " + esc(r.reply_to.text) + "</div>" : "";
      const reacts = r.reactions.length ? '<div class="reacts">' + r.reactions.map((x) => esc(x.emoji)).join(" ") + "</div>" : "";
      const share = r.share_from || r.share_title ? '<div class="reply">' + esc(r.share_from ? "shared from " + r.share_from : "shared") + (r.share_title ? ": " + esc(r.share_title) : "") + "</div>" : "";
      const text = (r.text ? '<div class="text">' + esc(r.text) + "</div>" : (media || link || share ? "" : '<div class="text muted">' + esc(bodyOf(r)) + "</div>")) + share;
      const own = r.timestamp ? Date.parse(r.timestamp) : NaN;
      const time = Number.isNaN(own) ? "" : localStamp(own).slice(11);
      rows.push(
        '<div class="msg ' + (r.is_me ? "me" : "them") + (first ? " first" : "") + '">' +
        (r.is_me || !first ? "" : '<div class="who">' + esc(r.sender) + "</div>") +
        '<div class="bubble"' + (time ? ' title="' + esc(localStamp(own)) + '"' : "") + ">" + reply + text + media + link + "</div>" +
        reacts + (time ? '<div class="meta">' + esc(time) + "</div>" : "") + "</div>"
      );
    });
    const title = esc(meta.title || meta.thread_id || "Instagram conversation");
    return '<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8">\n' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
      "<title>" + title + "</title>\n<style>\n" +
      ":root{--bg:#161616;--panel:#262626;--them:#2c2c2c;--me:#3a2626;--fg:#e4d8d7;--muted:#8a8a8a;--line:#000}\n" +
      "*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 Consolas,'Cascadia Mono',monospace}\n" +
      "header{position:sticky;top:0;background:var(--panel);padding:12px 20px;border-bottom:2px solid var(--line)}\n" +
      "header h1{margin:0;font-size:16px}header p{margin:4px 0 0;color:var(--muted);font-size:12px}\n" +
      "main{max-width:780px;margin:0 auto;padding:16px 16px 48px}\n" +
      ".day{text-align:center;color:var(--muted);font-size:12px;margin:18px 0 8px}\n" +
      ".msg{display:flex;flex-direction:column;align-items:flex-start;margin:2px 0;max-width:78%}.msg.first{margin-top:8px}\n" +
      ".msg.me{align-items:flex-end;margin-left:auto}.who{font-size:11px;color:var(--muted);margin:0 0 2px 4px}\n" +
      ".bubble{background:var(--them);padding:6px 10px;white-space:pre-wrap;word-wrap:break-word;max-width:100%;box-shadow:inset 1px 1px 0 #4f4f4f,inset -1px -1px 0 #000}\n" +
      ".me .bubble{background:var(--me)}.bubble img{display:block;max-width:280px;max-height:320px;margin-top:4px}\n" +
      ".reply{font-size:12px;opacity:.75;border-left:2px solid #ff4444;padding-left:8px;margin-bottom:4px}\n" +
      ".link,.file{display:block;color:#8fb4d9;font-size:12px;margin-top:4px;word-break:break-all}\n" +
      ".meta{font-size:11px;color:var(--muted);margin:1px 4px 0}.reacts{font-size:13px;margin:-2px 6px 0}.muted{color:var(--muted)}\n" +
      "</style></head><body>\n<header><h1>" + title + "</h1><p>" + esc(participantsLine(meta)) + " &middot; " + esc(countLine(records)) +
      " &middot; " + esc(rangeLabel(meta.range)) + "</p></header>\n<main>\n" + rows.join("\n") + "\n</main></body></html>\n";
  }

  const FORMATS = {
    txt: { ext: "txt", mime: "text/plain", build: toTXT },
    json: { ext: "json", mime: "application/json", build: toJSON },
    csv: { ext: "csv", mime: "text/csv", build: toCSV },
    html: { ext: "html", mime: "text/html", build: toHTML },
  };

  function safeFilename(s) {
    const cleaned = String(s || "chat")
      .replace(/[\\/:*?"<>|\x00-\x1f]+/g, "_")
      .replace(/\s+/g, "_")
      .replace(/_+/g, "_")
      .replace(/^[._]+|[._]+$/g, "")
      .slice(0, 60);
    return cleaned || "chat";
  }

  /** "instagram_Maya_Lindqvist_2026-11-15_to_2026-11-30" (no extension). */
  function exportBaseName(meta, range, nowMs) {
    const b = rangeBounds(range);
    const to = b.to || ymd(Number(nowMs) || Date.now());
    return "instagram_" + safeFilename(meta.title || meta.thread_id) + "_" + (b.from || "all-time") + "_to_" + to;
  }

  return {
    DAY_MS, tsToIso, ymd, parseYmd, rangeBounds, validateRange, rangeLabel,
    sortChronological, dedupe, stripMedia,
    parseTimeLabel, recordTimeMs, effectiveTimes, filterByRange,
    csvCell, toCSV, toJSON, toTXT, toHTML, esc, bodyOf, FORMATS, safeFilename, exportBaseName,
    localStamp, longDay, utcOffsetLabel, participantsLine,
  };
});
