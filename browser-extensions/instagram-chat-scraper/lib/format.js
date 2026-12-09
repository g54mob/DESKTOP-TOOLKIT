/**
 * lib/format.js -- pure helpers shared by the content script and the tests.
 *
 * Normalises Instagram's direct_v2 API items and DOM-scraped rows into ONE
 * message record shape, and serialises a list of records to JSON / CSV /
 * TXT / HTML. No DOM, no chrome.* -- so `node test/format.test.js` can
 * exercise every branch.
 *
 * Record shape:
 *   { id, timestamp (ISO or null), time_label, sender_id, sender,
 *     sender_name, is_me, type, text, link, media: [{kind,url}],
 *     reactions: [{emoji,sender}], reply_to: {id,sender,text} | null }
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.IGCS = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const HEART = "\u2764\uFE0F";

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

  function bestMedia(m) {
    if (!m || typeof m !== "object") return [];
    if (Array.isArray(m.carousel_media) && m.carousel_media.length) {
      return m.carousel_media.flatMap(bestMedia);
    }
    if (Array.isArray(m.video_versions) && m.video_versions[0] && m.video_versions[0].url) {
      return [{ kind: "video", url: m.video_versions[0].url }];
    }
    const cands = m.image_versions2 && m.image_versions2.candidates;
    if (Array.isArray(cands) && cands[0] && cands[0].url) {
      return [{ kind: "image", url: cands[0].url }];
    }
    return [];
  }

  function postLink(m) {
    return m && m.code ? `https://www.instagram.com/p/${m.code}/` : "";
  }

  function captionOf(m) {
    return (m && m.caption && m.caption.text) || "";
  }

  function userLabel(users, id, viewerId) {
    const sid = String(id === undefined || id === null ? "" : id);
    const u = users[sid];
    if (u && u.username) return u.username;
    if (sid && sid === String(viewerId)) return "you";
    return sid || "unknown";
  }

  // Pulls title/url pairs out of the many xma_* "extensible message" shapes.
  function xmaInfo(item) {
    const out = { text: "", link: "", media: [] };
    for (const key of Object.keys(item)) {
      if (!/^(xma|generic_xma)/.test(key)) continue;
      const list = Array.isArray(item[key]) ? item[key] : [item[key]];
      for (const x of list) {
        if (!x || typeof x !== "object") continue;
        const title = x.title_text || x.header_title_text || x.subtitle_text || "";
        if (title && !out.text) out.text = title;
        if (x.target_url && !out.link) out.link = x.target_url;
        const img = x.preview_url_info && x.preview_url_info.url;
        if (img) out.media.push({ kind: "image", url: img });
      }
    }
    return out;
  }

  function normalizeApiItem(it, users, viewerId) {
    const uid = String(it.user_id === undefined || it.user_id === null ? "" : it.user_id);
    const u = users[uid] || {};
    const rec = {
      id: String(it.item_id || ""),
      timestamp: tsToIso(it.timestamp),
      time_label: "",
      sender_id: uid,
      sender: userLabel(users, uid, viewerId),
      sender_name: u.full_name || "",
      is_me: uid !== "" && uid === String(viewerId),
      type: it.item_type || "unknown",
      text: "",
      link: "",
      media: [],
      reactions: [],
      reply_to: null,
    };

    switch (rec.type) {
      case "text":
        rec.text = it.text || "";
        break;
      case "link":
        rec.text = (it.link && it.link.text) || it.text || "";
        rec.link = (it.link && it.link.link_context && it.link.link_context.link_url) || "";
        break;
      case "like":
        rec.text = it.like || HEART;
        break;
      case "action_log":
        rec.text = (it.action_log && it.action_log.description) || "";
        break;
      case "placeholder":
        rec.text = (it.placeholder && (it.placeholder.message || it.placeholder.title)) || "";
        break;
      case "media":
        rec.media = bestMedia(it.media);
        break;
      case "raven_media":
      case "visual_media": {
        const vm = it.visual_media || {};
        rec.media = bestMedia(vm.media || it.raven_media);
        if (!rec.media.length) rec.text = "[disappearing media -- no longer available]";
        break;
      }
      case "animated_media": {
        const im = it.animated_media && it.animated_media.images;
        const url = im && im.fixed_height && im.fixed_height.url;
        if (url) rec.media = [{ kind: "gif", url }];
        break;
      }
      case "voice_media": {
        const a = it.voice_media && it.voice_media.media && it.voice_media.media.audio;
        if (a && a.audio_src) rec.media = [{ kind: "audio", url: a.audio_src }];
        break;
      }
      case "media_share":
      case "clip":
      case "felix_share": {
        const m = it.media_share || (it.clip && it.clip.clip) || (it.felix_share && it.felix_share.video);
        rec.media = bestMedia(m);
        rec.link = postLink(m);
        rec.text = it.text || captionOf(m);
        break;
      }
      case "story_share": {
        const s = it.story_share || {};
        rec.media = bestMedia(s.media);
        rec.text = s.message || s.title || it.text || "";
        break;
      }
      case "reel_share": {
        const r = it.reel_share || {};
        rec.media = bestMedia(r.media);
        rec.text = r.text || it.text || "";
        break;
      }
      case "profile": {
        const p = it.profile || {};
        rec.text = p.username ? `@${p.username}` : "";
        rec.link = p.username ? `https://www.instagram.com/${p.username}/` : "";
        break;
      }
      default: {
        const x = xmaInfo(it);
        rec.text = it.text || x.text;
        rec.link = x.link;
        rec.media = x.media;
      }
    }
    if (!rec.text && it.text) rec.text = it.text;

    const emojis = it.reactions && it.reactions.emojis;
    if (Array.isArray(emojis)) {
      rec.reactions = emojis.map((e) => ({ emoji: e.emoji || HEART, sender: userLabel(users, e.sender_id, viewerId) }));
    } else if (it.reactions && it.reactions.likes_count) {
      rec.reactions = (it.reactions.likes || []).map((l) => ({ emoji: HEART, sender: userLabel(users, l.sender_id, viewerId) }));
    }

    const rt = it.replied_to_message;
    if (rt) {
      rec.reply_to = {
        id: String(rt.item_id || ""),
        sender: userLabel(users, rt.user_id, viewerId),
        text: rt.text || (rt.link && rt.link.text) || "",
      };
    }
    return rec;
  }

  // Builds the user lookup from a direct_v2 thread object.
  function usersFromThread(thread, viewerId) {
    const users = {};
    for (const u of (thread && thread.users) || []) {
      const id = String(u.pk_id || u.pk || u.id || "");
      if (id) users[id] = { username: u.username || "", full_name: u.full_name || "" };
    }
    const inv = thread && thread.inviter;
    if (inv && String(inv.pk || inv.pk_id) === String(viewerId)) {
      users[String(viewerId)] = { username: inv.username || "you", full_name: inv.full_name || "" };
    }
    return users;
  }

  function sortChronological(records) {
    return records.slice().sort((a, b) => {
      if (a.timestamp && b.timestamp && a.timestamp !== b.timestamp) return a.timestamp < b.timestamp ? -1 : 1;
      return 0;
    });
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

  // -- serialisers ------------------------------------------------------

  // Quotes when needed; prefixes formula-looking cells with ' so a chat
  // message like "=HYPERLINK(...)" cannot execute when opened in Excel.
  function csvCell(v) {
    let s = v === null || v === undefined ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }

  const CSV_COLUMNS = [
    "timestamp", "time_label", "sender", "sender_name", "is_me", "type",
    "text", "link", "media", "reactions", "reply_to_sender", "reply_to_text", "id",
  ];

  function toCSV(meta, records) {
    const lines = [CSV_COLUMNS.join(",")];
    for (const r of records) {
      lines.push([
        r.timestamp || "",
        r.time_label || "",
        r.sender,
        r.sender_name,
        r.is_me ? "true" : "false",
        r.type,
        r.text,
        r.link,
        r.media.map((m) => m.url).join(" "),
        r.reactions.map((x) => `${x.emoji} ${x.sender}`).join("; "),
        r.reply_to ? r.reply_to.sender : "",
        r.reply_to ? r.reply_to.text : "",
        r.id,
      ].map(csvCell).join(","));
    }
    // BOM so Excel opens the file as UTF-8 (emoji, non-Latin scripts).
    return "\uFEFF" + lines.join("\r\n") + "\r\n";
  }

  function toJSON(meta, records) {
    return JSON.stringify({ meta, messages: records }, null, 2) + "\n";
  }

  function pad(n) {
    return String(n).padStart(2, "0");
  }

  function localStamp(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function humanDay(iso) {
    return new Date(iso).toLocaleDateString(undefined, { weekday: "short", year: "numeric", month: "short", day: "numeric" });
  }

  function humanStamp(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  }

  function toTXT(meta, records) {
    const out = [
      `Instagram conversation: ${meta.title || meta.thread_id || "unknown"}`,
      `Participants: ${(meta.participants || []).join(", ") || "unknown"}`,
      `Exported: ${humanStamp(meta.exported_at)}  (${records.length} messages, via ${meta.method})`,
      "",
    ];
    let lastLabel = "";
    for (const r of records) {
      if (!r.timestamp && r.time_label && r.time_label !== lastLabel) {
        out.push("", `-- ${r.time_label} --`);
        lastLabel = r.time_label;
      }
      const when = r.timestamp ? `[${localStamp(r.timestamp)}] ` : "";
      const who = r.is_me ? `${r.sender} (you)` : r.sender;
      if (r.reply_to) out.push(`${when}${who}: > ${r.reply_to.sender}: ${r.reply_to.text}`.replace(/\n/g, " "));
      const body = r.text || `[${r.type}]`;
      out.push(`${when}${who}: ${body.replace(/\n/g, "\n    ")}`);
      if (r.link) out.push(`    link: ${r.link}`);
      for (const m of r.media) out.push(`    [${m.kind}] ${m.url}`);
      if (r.reactions.length) out.push(`    reactions: ${r.reactions.map((x) => `${x.emoji} ${x.sender}`).join(", ")}`);
    }
    return out.join("\n") + "\n";
  }

  function esc(s) {
    return String(s === null || s === undefined ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function safeUrl(u) {
    return /^https:\/\//i.test(u || "") ? u : "";
  }

  function toHTML(meta, records) {
    const rows = [];
    let lastDay = "";
    let lastSender = null;
    records.forEach((r, i) => {
      const day = r.timestamp ? localStamp(r.timestamp).slice(0, 10) : r.time_label;
      if (day && day !== lastDay) {
        rows.push(`<div class="day">${esc(r.timestamp ? humanDay(r.timestamp) : day)}</div>`);
        lastDay = day;
        lastSender = null;
      }
      // Consecutive messages from one sender form a group: one name label,
      // tight spacing inside, a wider gap when the speaker changes.
      const senderKey = `${r.is_me}|${r.sender}`;
      const first = senderKey !== lastSender;
      lastSender = senderKey;
      const media = r.media.map((m) => {
        const u = safeUrl(m.url);
        if (!u) return "";
        if (m.kind === "image" || m.kind === "gif") {
          return `<a href="${esc(u)}" target="_blank" rel="noopener"><img src="${esc(u)}" alt="${esc(m.kind)}" loading="lazy"></a>`;
        }
        return `<a class="file" href="${esc(u)}" target="_blank" rel="noopener">${esc(m.kind)}</a>`;
      }).join("");
      const link = safeUrl(r.link) ? `<a class="link" href="${esc(r.link)}" target="_blank" rel="noopener">${esc(r.link)}</a>` : "";
      const reply = r.reply_to ? `<div class="reply">${esc(r.reply_to.sender)}: ${esc(r.reply_to.text)}</div>` : "";
      const reacts = r.reactions.length ? `<div class="reacts">${r.reactions.map((x) => esc(x.emoji)).join(" ")}</div>` : "";
      const text = r.text ? `<div class="text">${esc(r.text)}</div>` : (media || link ? "" : `<div class="text muted">[${esc(r.type)}]</div>`);
      const time = r.timestamp ? localStamp(r.timestamp).slice(11) : "";
      // Time shows under the last bubble of a group (or after a 5 min gap);
      // every bubble still carries it as a tooltip.
      const next = records[i + 1];
      const gap = next && r.timestamp && next.timestamp ? Date.parse(next.timestamp) - Date.parse(r.timestamp) : 0;
      const last = !next || `${next.is_me}|${next.sender}` !== senderKey || gap > 5 * 60000;
      rows.push(
        `<div class="msg ${r.is_me ? "me" : "them"}${first ? " first" : ""}">` +
        (r.is_me || !first ? "" : `<div class="who">${esc(r.sender)}</div>`) +
        `<div class="bubble"${time ? ` title="${esc(localStamp(r.timestamp))}"` : ""}>${reply}${text}${media}${link}</div>` +
        `${reacts}${last && time ? `<div class="meta">${esc(time)}</div>` : ""}</div>`
      );
    });
    const title = esc(meta.title || meta.thread_id || "Instagram conversation");
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
:root{--bg:#0b0b0f;--panel:#16161d;--them:#26262f;--me1:#7b3fe4;--me2:#d62976;--fg:#f2f2f5;--muted:#a3a3b0;}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.4 "Segoe UI",system-ui,sans-serif}
header{position:sticky;top:0;background:var(--panel);padding:14px 20px;border-bottom:1px solid #262630}
header h1{margin:0;font-size:17px}
header p{margin:4px 0 0;color:var(--muted);font-size:12px}
main{max-width:760px;margin:0 auto;padding:16px 16px 48px}
.day{text-align:center;color:var(--muted);font-size:12px;margin:18px 0 8px}
.msg{display:flex;flex-direction:column;align-items:flex-start;margin:2px 0;max-width:78%}
.msg.first{margin-top:6px}
.msg.me{align-items:flex-end;margin-left:auto}
.who{font-size:11.5px;color:var(--muted);margin:0 0 2px 12px}
.bubble{background:var(--them);padding:8px 12px;border-radius:18px;word-wrap:break-word;white-space:pre-wrap;max-width:100%}
.me .bubble{background:linear-gradient(135deg,var(--me1),var(--me2))}
.bubble img{display:block;max-width:280px;max-height:320px;border-radius:12px;margin-top:4px}
.reply{font-size:12px;opacity:.75;border-left:2px solid currentColor;padding-left:8px;margin-bottom:4px}
.link,.file{display:block;color:#9ecbff;font-size:13px;margin-top:4px;word-break:break-all}
.meta{font-size:11px;color:var(--muted);margin:1px 10px 0}
.reacts{font-size:13px;margin:-2px 8px 0}
.muted{color:var(--muted)}
</style></head><body>
<header><h1>${title}</h1><p>${esc((meta.participants || []).join(", "))} &middot; ${records.length} messages &middot; exported ${esc(humanStamp(meta.exported_at))}</p></header>
<main>
${rows.join("\n")}
</main></body></html>
`;
  }

  const FORMATS = {
    json: { ext: "json", mime: "application/json", build: toJSON },
    csv: { ext: "csv", mime: "text/csv", build: toCSV },
    txt: { ext: "txt", mime: "text/plain", build: toTXT },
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

  function exportFilename(meta, format) {
    const d = new Date(meta.exported_at || Date.now());
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
    return `instagram_${safeFilename(meta.title || meta.thread_id)}_${stamp}.${FORMATS[format].ext}`;
  }

  // Strips media URLs when the user opts out of them.
  function stripMedia(records) {
    return records.map((r) => Object.assign({}, r, { media: [] }));
  }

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

  // Parses Instagram DOM date/time separators ("Today 2:15 PM", "Yesterday",
  // "Mon 11:20 AM", "Oct 20, 2026, 3:11 PM", "20 Oct 2026", "3:15 PM") into
  // a millisecond timestamp relative to `nowMs`.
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

    if (/^today\b/i.test(s)) {
      return applyClock(new Date(ref.getFullYear(), ref.getMonth(), ref.getDate()));
    }
    if (/^yesterday\b/i.test(s)) {
      return applyClock(new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - 1));
    }

    // Month-first: "Oct 20, 2026, 3:11 PM" or "Oct 20, 3:11 PM"
    const m1 = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:[,\s]+(\d{4}))?\b/i.exec(s);
    if (m1) {
      const mon = MONTHS[m1[1].toLowerCase()];
      const day = Number(m1[2]);
      let yr = m1[3] ? Number(m1[3]) : ref.getFullYear();
      let ts = applyClock(new Date(yr, mon, day));
      if (!m1[3] && ts > refMs + 86400000) ts = applyClock(new Date(yr - 1, mon, day));
      return ts;
    }

    // Day-first: "20 Oct 2026, 15:11" or "20 Oct"
    const m2 = /\b(\d{1,2})\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?(?:[,\s]+(\d{4}))?\b/i.exec(s);
    if (m2) {
      const day = Number(m2[1]);
      const mon = MONTHS[m2[2].toLowerCase()];
      let yr = m2[3] ? Number(m2[3]) : ref.getFullYear();
      let ts = applyClock(new Date(yr, mon, day));
      if (!m2[3] && ts > refMs + 86400000) ts = applyClock(new Date(yr - 1, mon, day));
      return ts;
    }

    // Weekday only: "Mon 11:20 AM", "Wednesday at 8:00 PM"
    const mw = /^(sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)\b/i.exec(s);
    if (mw) {
      const target = WEEKDAYS[mw[1].toLowerCase()];
      let diff = (ref.getDay() - target + 7) % 7;
      if (diff === 0) {
        const candidate = applyClock(new Date(ref.getFullYear(), ref.getMonth(), ref.getDate()));
        if (candidate > refMs) diff = 7;
      }
      return applyClock(new Date(ref.getFullYear(), ref.getMonth(), ref.getDate() - diff));
    }

    // Bare clock ("3:15 PM") means today.
    if (clock && /^[\d:\s]+(am|pm)?$/i.test(s)) {
      return applyClock(new Date(ref.getFullYear(), ref.getMonth(), ref.getDate()));
    }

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

  // Filters chronological records to those at or after `cutoffMs` (ms epoch).
  function filterByCutoff(records, cutoffMs, nowMs) {
    if (!cutoffMs || cutoffMs <= 0) return records;
    let lastTooOldIdx = -1;
    for (let i = 0; i < records.length; i++) {
      const ms = recordTimeMs(records[i], nowMs);
      if (ms !== null && ms < cutoffMs) lastTooOldIdx = i;
    }
    return records.filter((r, i) => {
      if (i <= lastTooOldIdx) return false;
      const ms = recordTimeMs(r, nowMs);
      return ms === null || ms >= cutoffMs;
    });
  }

  return {
    tsToIso, bestMedia, normalizeApiItem, usersFromThread, sortChronological, dedupe,
    toCSV, toJSON, toTXT, toHTML, csvCell, esc, FORMATS, safeFilename, exportFilename, stripMedia,
    parseTimeLabel, recordTimeMs, filterByCutoff,
  };
});
