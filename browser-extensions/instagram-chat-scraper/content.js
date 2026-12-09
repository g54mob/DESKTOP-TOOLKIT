/**
 * content.js -- runs inside instagram.com (isolated world).
 *
 * Exports the DM thread open in this tab. Two methods:
 *   api -- pages Instagram's own direct_v2 thread endpoint with the session
 *          the user is already logged in with. Exact timestamps, senders,
 *          reactions, replies and media URLs.
 *   dom -- scrolls the open conversation to the top, then walks down
 *          harvesting the rendered bubbles. Best effort (no exact times),
 *          used when the API refuses the thread (e.g. end-to-end encrypted
 *          chats, which only exist decrypted in the page).
 *   auto -- api, falling back to dom.
 *
 * Nothing is sent anywhere: the result is held in memory for the popup and
 * written to disk with a normal browser download.
 */
(() => {
  "use strict";
  if (window.__igcsLoaded) return;
  window.__igcsLoaded = true;

  const F = globalThis.IGCS;
  const IG_APP_ID = "936619743392459";
  const API_PAGE_DELAY_MS = [700, 1300];
  const INBOX_MAX_PAGES = 15;
  const MAX_RETRIES = 3;

  const job = {
    state: "idle", // idle | running | done | error | cancelled
    phase: "",
    method: null,
    count: 0,
    pages: 0,
    error: null,
    log: [],
    startedAt: 0,
    finishedAt: 0,
    cancel: false,
    result: null, // { meta, messages }
    files: [],
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const jitter = ([a, b]) => a + Math.random() * (b - a);

  function log(msg) {
    job.log.push(`${new Date().toLocaleTimeString()}  ${msg}`);
    if (job.log.length > 60) job.log.shift();
  }

  function checkCancel() {
    if (job.cancel) throw Object.assign(new Error("Cancelled"), { cancelled: true });
  }

  function threadIdFromUrl(href) {
    const m = /\/direct\/t\/([^/?#]+)/.exec(href || location.href);
    return m ? decodeURIComponent(m[1]) : null;
  }

  function guessTitle() {
    const t = (document.title || "").replace(/\s*[\u2022|]\s*(Direct|Instagram).*$/i, "").replace(/^\(\d+\)\s*/, "").trim();
    if (t && !/^instagram$/i.test(t) && !/^(inbox|chats?)$/i.test(t)) return t;
    const h = document.querySelector('[role="main"] header h2, [role="main"] h2, [role="main"] header span[dir="auto"]');
    return (h && h.textContent.trim()) || "";
  }

  function viewerIdFromCookie() {
    const m = /(?:^|;\s*)ds_user_id=(\d+)/.exec(document.cookie);
    return m ? m[1] : null;
  }

  function publicJob() {
    return {
      state: job.state,
      phase: job.phase,
      method: job.method,
      count: job.count,
      pages: job.pages,
      error: job.error,
      log: job.log.slice(-12),
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      hasResult: !!job.result,
      resultCount: job.result ? job.result.messages.length : 0,
      resultTitle: job.result ? job.result.meta.title : "",
      files: job.files.slice(-5),
      thread: threadIdFromUrl(),
      title: guessTitle(),
    };
  }

  function csrfTokenFromCookie() {
    const m = /(?:^|;\s*)csrftoken=([^;]+)/.exec(document.cookie);
    return m ? decodeURIComponent(m[1]) : "";
  }

  // -- API method ---------------------------------------------------------

  class HttpError extends Error {
    constructor(status, msg) {
      super(msg || `HTTP ${status}`);
      this.status = status;
    }
  }

  async function igGet(path) {
    const headers = {
      accept: "application/json",
      "x-ig-app-id": IG_APP_ID,
      "x-asbd-id": "129477",
      "x-requested-with": "XMLHttpRequest",
    };
    const csrf = csrfTokenFromCookie();
    if (csrf) headers["x-csrftoken"] = csrf;
    try {
      const claim = sessionStorage.getItem("www-claim-v2");
      if (claim) headers["x-ig-www-claim"] = claim;
    } catch (_) { /* storage blocked: header is optional */ }

    for (let attempt = 0; ; attempt++) {
      checkCancel();
      const res = await fetch(path, { credentials: "include", headers });
      if (res.status === 429 && attempt < MAX_RETRIES) {
        const wait = 20000 * (attempt + 1);
        log(`Rate limited -- waiting ${wait / 1000}s`);
        job.phase = `Rate limited, retrying in ${wait / 1000}s`;
        for (let t = 0; t < wait; t += 500) { checkCancel(); await sleep(500); }
        continue;
      }
      const type = res.headers.get("content-type") || "";
      if (!res.ok) throw new HttpError(res.status);
      if (!type.includes("json")) throw new HttpError(res.status, "Not JSON (logged out or checkpoint?)");
      const body = await res.json();
      if (body && body.status === "fail") throw new HttpError(res.status, body.message || "API refused");
      return body;
    }
  }

  function threadIdCandidatesFromDom(urlId) {
    const out = new Set([String(urlId)]);
    for (const s of document.querySelectorAll('script[type="application/json"]')) {
      const txt = s.textContent || "";
      if (!txt || !txt.includes(String(urlId))) continue;
      for (const m of txt.matchAll(/"thread_(?:v2_)?id"\s*:\s*"(\d{10,45})"/g)) out.add(m[1]);
    }
    return [...out];
  }

  async function resolveThreadId(urlId) {
    for (const cand of threadIdCandidatesFromDom(urlId)) {
      try {
        const probe = await igGet(`/api/v1/direct_v2/threads/${encodeURIComponent(cand)}/?limit=1`);
        if (probe && probe.thread) return cand;
      } catch (err) {
        if (err.cancelled) throw err;
        if (cand === String(urlId)) log(`Direct lookup failed (${err.message}); searching inbox`);
      }
    }
    let cursor = "";
    const title = guessTitle().toLowerCase();
    for (let page = 0; page < INBOX_MAX_PAGES; page++) {
      job.phase = `Finding thread in inbox (page ${page + 1})`;
      const q = `/api/v1/direct_v2/inbox/?limit=20&thread_message_limit=1&persistentBadging=true${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const body = await igGet(q);
      const inbox = body.inbox || {};
      for (const t of inbox.threads || []) {
        const ids = [t.thread_id, t.thread_v2_id, t.thread_igid].filter(Boolean).map(String);
        const users = (t.users || []).map((u) => (u.username || "").toLowerCase());
        const tTitle = String(t.thread_title || "").toLowerCase();
        if (ids.includes(String(urlId)) || (title && (tTitle === title || (users.length === 1 && users[0] === title)))) {
          for (const id of [t.thread_id, t.thread_v2_id].filter(Boolean)) {
            try {
              const p = await igGet(`/api/v1/direct_v2/threads/${encodeURIComponent(id)}/?limit=1`);
              if (p && p.thread) return String(id);
            } catch (e) { if (e.cancelled) throw e; }
          }
          if (t.thread_id) return String(t.thread_id);
        }
      }
      if (!inbox.has_older || !inbox.oldest_cursor) break;
      cursor = inbox.oldest_cursor;
      await sleep(jitter(API_PAGE_DELAY_MS));
    }
    throw new Error("Thread not reachable through the API");
  }

  async function scrapeApi(opts) {
    const urlId = threadIdFromUrl();
    const viewerId = viewerIdFromCookie();
    if (!viewerId) throw new Error("Not logged in (no ds_user_id cookie)");
    job.phase = "Resolving thread";
    const threadId = await resolveThreadId(urlId);

    const items = [];
    let users = {};
    let thread = null;
    let cursor = "";
    for (;;) {
      checkCancel();
      if (threadIdFromUrl() !== urlId) throw new Error("You navigated to another chat -- export stopped");
      job.phase = `Fetching page ${job.pages + 1}`;
      const q = `/api/v1/direct_v2/threads/${encodeURIComponent(threadId)}/?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const body = await igGet(q);
      const t = body.thread;
      if (!t) throw new Error("API returned no thread");
      if (!thread) {
        thread = t;
        users = F.usersFromThread(t, viewerId);
      }
      items.push(...(t.items || []));
      job.pages++;
      job.count = items.length;
      if (opts.cutoffMs > 0) {
        const hitCutoff = (t.items || []).some((it) => {
          const iso = F.tsToIso(it.timestamp);
          return iso && Date.parse(iso) < opts.cutoffMs;
        });
        if (hitCutoff) {
          log(`Reached messages older than ${opts.days}d -- stopping API pagination`);
          break;
        }
      }
      if (opts.max > 0 && items.length >= opts.max) break;
      if (!t.has_older || !t.oldest_cursor || t.oldest_cursor === cursor) break;
      cursor = t.oldest_cursor;
      await sleep(jitter(API_PAGE_DELAY_MS));
    }

    let messages = F.dedupe(items.map((it) => F.normalizeApiItem(it, users, viewerId)));
    messages = F.sortChronological(messages);
    if (opts.cutoffMs > 0) messages = F.filterByCutoff(messages, opts.cutoffMs, opts.nowMs);
    if (opts.max > 0) messages = messages.slice(-opts.max);
    const others = (thread.users || []).map((u) => u.username).filter(Boolean);
    return {
      meta: {
        title: thread.thread_title || others.join(", ") || guessTitle(),
        thread_id: threadId,
        url_thread_id: urlId,
        participants: others,
        is_group: !!thread.is_group,
      },
      messages,
    };
  }

  // -- DOM method ---------------------------------------------------------

  function isScrollableStyle(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    const cs = getComputedStyle(el);
    return /(auto|scroll|overlay)/.test(cs.overflowY);
  }

  function findComposer() {
    const scope = document.querySelector('[role="main"]') || document.body;
    for (const sel of [
      '[role="textbox"][contenteditable="true"]',
      '[contenteditable="true"][aria-label*="message" i]',
      'textarea[placeholder*="message" i]',
    ]) {
      const el = scope.querySelector(sel);
      if (el && el.getBoundingClientRect().width > 100) return el;
    }
    return null;
  }

  function findChatContext() {
    const main = document.querySelector('[role="main"]') || document.body;
    const composer = findComposer();
    const compRect = composer ? composer.getBoundingClientRect() : null;
    const labelled = document.querySelector(
      '[aria-label^="Messages in conversation" i], [aria-label*="messages in conversation" i], [aria-label*="Conversation with" i]'
    );

    // Determine horizontal bounds of the open chat column so we never pick
    // the left-hand inbox thread list or nav rail.
    let colLeft = window.innerWidth * 0.2;
    let colRight = window.innerWidth;
    if (compRect) {
      colLeft = Math.max(0, compRect.left - 60);
      colRight = Math.min(window.innerWidth, compRect.right + 60);
    } else if (labelled) {
      const lr = labelled.getBoundingClientRect();
      if (lr.width >= 200) { colLeft = lr.left - 20; colRight = lr.right + 20; }
    } else {
      const mr = main.getBoundingClientRect();
      if (mr.width >= 240 && mr.left > 0) { colLeft = mr.left - 10; colRight = mr.right + 10; }
    }

    const inColumn = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width < 180 || r.height < 120) return false;
      const overlap = Math.min(r.right, colRight) - Math.max(r.left, colLeft);
      return overlap >= Math.min(r.width, colRight - colLeft) * 0.5;
    };

    const root = labelled || main;
    const scrollerSet = new Set();

    // 1. If we already see message rows, walk UP their parent chain: the true
    //    scroll container of a row is guaranteed to be one of its ancestors.
    const initialRows = rowsOf(root, { left: colLeft, right: colRight });
    if (initialRows.length) {
      const probeRow = initialRows[Math.floor(initialRows.length / 2)];
      for (let p = probeRow.parentElement; p && p !== document.body; p = p.parentElement) {
        if (isScrollableStyle(p) && p.clientHeight >= 100 && p.scrollHeight >= p.clientHeight) {
          scrollerSet.add(p);
        }
      }
    }

    // 2. Also collect scrollable containers in the chat column, preferring
    //    those that actually overflow and hold message text nodes.
    const candidates = [];
    if (labelled) {
      for (let p = labelled; p && p !== document.body; p = p.parentElement) {
        if (isScrollableStyle(p) && inColumn(p)) candidates.push(p);
      }
    }
    for (const el of root.querySelectorAll("div, section, main")) {
      if (isScrollableStyle(el) && inColumn(el)) candidates.push(el);
    }
    if (!candidates.length) {
      for (const el of document.querySelectorAll("div")) {
        if (isScrollableStyle(el) && inColumn(el)) candidates.push(el);
      }
    }
    candidates.sort((a, b) => {
      const aOver = a.scrollHeight > a.clientHeight + 4 ? 1 : 0;
      const bOver = b.scrollHeight > b.clientHeight + 4 ? 1 : 0;
      if (aOver !== bOver) return bOver - aOver;
      return b.querySelectorAll('[dir="auto"]').length - a.querySelectorAll('[dir="auto"]').length;
    });
    for (const c of candidates) scrollerSet.add(c);

    const scrollers = [...scrollerSet];
    const primary = scrollers.find((s) => s.scrollHeight > s.clientHeight + 4) || scrollers[0] || null;
    return { root: primary || root, primary, scrollers, colLeft, colRight };
  }

  function rowsOf(root, colBounds) {
    const inCol = (el) => {
      if (!colBounds) return true;
      const r = el.getBoundingClientRect();
      return r.width === 0 || (r.right > colBounds.left + 30 && r.left < colBounds.right - 30);
    };

    const roleRows = [...root.querySelectorAll('[role="row"], [role="listitem"]')].filter(
      (r) => !r.querySelector('[role="row"], [role="listitem"]') && inCol(r)
    );

    // Also locate the vertical message-list container by scoring divs whose
    // direct children are stacked vertically and contain message content.
    let list = root;
    while (list.children.length === 1) list = list.children[0];
    let best = list;
    let bestScore = 0;
    for (const el of [list, ...list.querySelectorAll("div")]) {
      if (el.children.length < 2 || !inCol(el)) continue;
      const kids = [...el.children].filter((c) => c.getBoundingClientRect().height > 0);
      if (kids.length < 2) continue;
      let verticalPairs = 0;
      let contentKids = 0;
      for (let i = 0; i < kids.length; i++) {
        if (kids[i].querySelector('[dir="auto"], img, video, audio')) contentKids++;
        if (i > 0 && kids[i].getBoundingClientRect().top >= kids[i - 1].getBoundingClientRect().top - 2) {
          verticalPairs++;
        }
      }
      if (verticalPairs < Math.floor(kids.length * 0.6)) continue;
      const score = contentKids * 2 + kids.length;
      if (score > bestScore) { bestScore = score; best = el; }
    }
    const divRows = [...best.children].filter(inCol);

    const chosen = roleRows.length >= divRows.length || roleRows.length >= 3 ? roleRows : divRows;
    return chosen;
  }

  const NOISE = /^(seen(\s+by\s+.+|\s+just\s+now|\s+\d+\s*\w+\s+ago)?|delivered|sent|sending\.\.\.|active(\s+now|\s+\d+\s*\w+\s+ago)?|typing\.\.\.|reply|react|more|enter|edited|double\s+tap\s+to\s+like|view\s+profile|mute|report|block)$/i;
  const TIMEISH = /(\d{1,2}:\d{2})|^(today|yesterday|mon(day)?|tue(sday)?|wed(nesday)?|thu(rsday)?|fri(day)?|sat(urday)?|sun(day)?|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i;
  const REPLY_HDR = /^(you replied(\s+to\s+.*)?|.+?\s+replied\s+to\s+.+|replied\s+to\s+(story|your\s+story|their\s+story|note))$/i;
  const PURE_EMOJI = /^[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0F\u200D\s\d]{1,10}$/u;

  function isProfileIntroRow(row) {
    for (const el of row.querySelectorAll('a, button, [role="button"], span[dir="auto"]')) {
      const t = (el.textContent || "").trim();
      if (/^view profile$/i.test(t)) return true;
    }
    return false;
  }

  function leafTexts(row) {
    const out = [];
    for (const el of row.querySelectorAll('[dir="auto"]')) {
      if (el.querySelector('[dir="auto"]')) continue;
      if (el.closest('[aria-hidden="true"], button, [role="button"]')) continue;
      const text = (el.innerText || el.textContent || "").trim();
      if (!text || NOISE.test(text)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      out.push({ el, text, rect, size: parseFloat(getComputedStyle(el).fontSize) || 14 });
    }
    return out;
  }

  function bubbleKeyOf(el, row) {
    for (let p = el; p && p !== row; p = p.parentElement) {
      const cs = getComputedStyle(p);
      const bg = cs.backgroundColor || "";
      const bgImg = cs.backgroundImage || "";
      if ((bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") || (bgImg && bgImg !== "none")) {
        return p;
      }
    }
    return el;
  }

  function parseRow(row, box, convoTitle) {
    if (isProfileIntroRow(row)) return null;
    const rawTexts = leafTexts(row);
    const media = [];
    for (const img of row.querySelectorAll("img")) {
      const r = img.getBoundingClientRect();
      if (r.width <= 48 && r.height <= 48) continue; // avatars, emoji, icons
      const src = img.currentSrc || img.src;
      if (/^https:/.test(src)) media.push({ kind: "image", url: src, rect: r });
    }
    for (const v of row.querySelectorAll("video")) {
      const src = v.currentSrc || v.src || (v.querySelector("source") || {}).src;
      media.push({ kind: "video", url: /^https:/.test(src || "") ? src : "", rect: v.getBoundingClientRect() });
    }
    for (const a of row.querySelectorAll("audio")) {
      const src = a.currentSrc || a.src;
      media.push({ kind: "audio", url: /^https:/.test(src || "") ? src : "", rect: a.getBoundingClientRect() });
    }
    if (!rawTexts.length && !media.length) return null;

    const centre = box.left + box.width / 2;

    // 1. Extract any horizontally centred date/time separator FIRST so a row
    //    that contains both a timestamp header and a message bubble never
    //    confuses the timestamp with the sender or bubble anchor.
    let separator = "";
    const texts = [];
    for (const t of rawTexts) {
      const mid = t.rect.left + t.rect.width / 2;
      if (Math.abs(mid - centre) < box.width * 0.14 && t.text.length < 65 && TIMEISH.test(t.text)) {
        separator = t.text;
      } else {
        texts.push(t);
      }
    }
    if (!texts.length && !media.length) {
      return separator ? { separator, records: [] } : null;
    }

    // 2. Pull out reaction pills (tiny emoji badge at the bottom of a bubble).
    const reactions = [];
    if (texts.length >= 2) {
      const last = texts[texts.length - 1];
      if (last.rect.width < 64 && last.rect.height < 34 && PURE_EMOJI.test(last.text) && !/\d/.test(last.text)) {
        reactions.push({ emoji: last.text.trim(), sender: "" });
        texts.pop();
      }
    }

    // 3. Determine side (isMe) from the main bubble / media, not from headers.
    const mainAnchor = (texts[texts.length - 1] || media[0]).rect;
    const anchorMid = mainAnchor.left + mainAnchor.width / 2;
    const isMe = anchorMid > centre;

    // 4. Handle reply header + quoted text if present.
    let replyTo = null;
    if (texts.length >= 2 && REPLY_HDR.test(texts[0].text)) {
      const hdr = texts.shift().text;
      const quoted = texts.length >= 2 ? texts.shift().text : "";
      const whoMatch = /replied to\s+(.+)$/i.exec(hdr);
      replyTo = {
        id: "",
        sender: whoMatch ? whoMatch[1].replace(/^your\s+/i, "") : (isMe ? (convoTitle || "them") : "you"),
        text: quoted,
      };
    }

    let sender = isMe ? "you" : convoTitle || "them";
    // Group chats print the sender's name, smaller, above incoming bubbles.
    if (!isMe && texts.length >= 2 && texts[0].text.length <= 40 && texts[0].size < texts[1].size) {
      sender = texts.shift().text;
    }

    // Extract external/post link if the bubble wraps an anchor.
    let link = "";
    for (const a of row.querySelectorAll('a[href^="https://"]')) {
      const href = a.href || "";
      if (/instagram\.com\/[^/]+\/?$/.test(href) && a.querySelector("img")) continue; // avatar link
      link = href;
      break;
    }

    const timeEl = row.querySelector("time[datetime]");
    const isoTime = timeEl ? F.tsToIso(Date.parse(timeEl.getAttribute("datetime"))) : null;

    // 5. If this row wraps multiple distinct stacked message bubbles (and no
    //    reply quote), split them into separate records in top-to-bottom order.
    const groups = [];
    for (const t of texts) {
      const bk = bubbleKeyOf(t.el, row);
      const prev = groups[groups.length - 1];
      if (prev && (prev.bk === bk || t.rect.top < prev.bottom + 3)) {
        prev.items.push(t);
        prev.bottom = Math.max(prev.bottom, t.rect.bottom);
      } else {
        groups.push({ bk, items: [t], top: t.rect.top, bottom: t.rect.bottom });
      }
    }

    if (groups.length <= 1) {
      const body = texts.map((t) => t.text).join("\n");
      return {
        separator,
        records: [{
          id: "",
          timestamp: isoTime,
          time_label: "",
          sender_id: "",
          sender,
          sender_name: "",
          is_me: isMe,
          type: media.length ? (body ? "text+media" : media[0].kind) : "text",
          text: body,
          link,
          media: media.map(({ kind, url }) => ({ kind, url })),
          reactions,
          reply_to: replyTo,
        }],
      };
    }

    const records = groups.map((g, idx) => {
      const gMid = g.items[0].rect.left + g.items[0].rect.width / 2;
      const gMe = gMid > centre;
      const body = g.items.map((t) => t.text).join("\n");
      const attachMedia = idx === groups.length - 1 ? media.map(({ kind, url }) => ({ kind, url })) : [];
      return {
        id: "",
        timestamp: isoTime,
        time_label: "",
        sender_id: "",
        sender: gMe ? "you" : sender,
        sender_name: "",
        is_me: gMe,
        type: attachMedia.length ? (body ? "text+media" : attachMedia[0].kind) : "text",
        text: body,
        link: idx === groups.length - 1 ? link : "",
        media: attachMedia,
        reactions: idx === groups.length - 1 ? reactions : [],
        reply_to: idx === 0 ? replyTo : null,
      };
    });
    return { separator, records };
  }

  // Merges viewport snapshots (each sorted top-to-bottom on screen) into a
  // single chronological sequence. Works for both persistent DOM lists and
  // virtualised lists that unmount off-screen rows while scrolling.
  function createCollector() {
    const domIds = new WeakMap();
    let nextDomId = 1;
    let items = []; // [{ domKey, sig, kind: "sep"|"msg", separator?, record? }]

    function domKeyOf(el, subIdx) {
      let id = domIds.get(el);
      if (!id) { id = nextDomId++; domIds.set(el, id); }
      return `${id}:${subIdx}`;
    }

    function sigOf(entry) {
      if (entry.kind === "sep") return `sep:${entry.separator}`;
      const r = entry.record;
      return `msg:${r.is_me ? 1 : 0}|${r.sender}|${r.type}|${r.text}|${r.media.map((m) => m.url).join(",")}`;
    }

    function same(a, b) {
      return a.domKey === b.domKey || a.sig === b.sig;
    }

    // Harvests currently visible rows in top-to-bottom screen order.
    function snapshot(root, colBounds, convoTitle) {
      const box = root.getBoundingClientRect();
      const rawRows = rowsOf(root, colBounds)
        .map((row) => ({ row, rect: row.getBoundingClientRect() }))
        .filter((x) => x.rect.height > 0 && x.rect.bottom >= box.top - 400 && x.rect.top <= box.bottom + 400)
        .sort((a, b) => a.rect.top - b.rect.top);

      const snap = [];
      for (const { row } of rawRows) {
        const parsed = parseRow(row, box, convoTitle);
        if (!parsed) continue;
        if (parsed.separator) {
          const e = { domKey: domKeyOf(row, "sep"), kind: "sep", separator: parsed.separator, sig: "" };
          e.sig = sigOf(e);
          snap.push(e);
        }
        (parsed.records || []).forEach((rec, idx) => {
          const e = { domKey: domKeyOf(row, idx), kind: "msg", record: rec, sig: "" };
          e.sig = sigOf(e);
          snap.push(e);
        });
      }
      return snap;
    }

    function merge(snap, direction) {
      if (!snap.length) return;
      if (!items.length) { items = snap.slice(); return; }

      // 1. Exact DOM node identity match when nodes stay mounted across steps.
      const byDom = new Map(items.map((it, idx) => [it.domKey, idx]));
      const firstHit = snap.findIndex((s) => byDom.has(s.domKey));
      if (firstHit !== -1) {
        const anchorIdx = byDom.get(snap[firstHit].domKey);
        const older = snap.slice(0, firstHit).filter((s) => !byDom.has(s.domKey));
        if (older.length) items.splice(anchorIdx, 0, ...older);
        const byDomAfter = new Map(items.map((it, idx) => [it.domKey, idx]));
        let lastAnchor = anchorIdx + older.length;
        for (let i = firstHit + 1; i < snap.length; i++) {
          const existing = byDomAfter.get(snap[i].domKey);
          if (existing !== undefined) {
            lastAnchor = existing;
          } else {
            items.splice(lastAnchor + 1, 0, snap[i]);
            lastAnchor++;
            byDomAfter.set(snap[i].domKey, lastAnchor);
          }
        }
        return;
      }

      // 2. Virtualised list recycled the DOM nodes: find the longest contiguous
      //    overlap between `snap` and `items` by content signature.
      let bestRun = 0;
      let bestSnapIdx = -1;
      let bestItemIdx = -1;
      for (let i = 0; i < snap.length; i++) {
        for (let j = 0; j < items.length; j++) {
          if (!same(snap[i], items[j])) continue;
          let run = 0;
          while (i + run < snap.length && j + run < items.length && same(snap[i + run], items[j + run])) run++;
          if (run > bestRun || (run === bestRun && direction === "up" && j < bestItemIdx)) {
            bestRun = run;
            bestSnapIdx = i;
            bestItemIdx = j;
          }
        }
      }
      if (bestRun > 0) {
        if (bestItemIdx === 0 && bestSnapIdx > 0) {
          items.unshift(...snap.slice(0, bestSnapIdx));
        }
        if (bestItemIdx + bestRun === items.length && bestSnapIdx + bestRun < snap.length) {
          items.push(...snap.slice(bestSnapIdx + bestRun));
        }
      } else if (direction === "up") {
        items.unshift(...snap);
      } else {
        items.push(...snap);
      }
    }

    const mergeUp = (snap) => merge(snap, "up");
    const mergeDown = (snap) => merge(snap, "down");

    function messageCount() {
      let n = 0;
      for (const it of items) if (it.kind === "msg") n++;
      return n;
    }

    function oldestKnownTimeMs(nowMs) {
      for (const it of items) {
        if (it.kind === "sep") {
          const ms = F.parseTimeLabel(it.separator, nowMs);
          if (ms !== null) return ms;
        } else if (it.record) {
          const ms = F.recordTimeMs(it.record, nowMs);
          if (ms !== null) return ms;
        }
      }
      return null;
    }

    function finalize() {
      const messages = [];
      let label = "";
      for (const it of items) {
        if (it.kind === "sep") { label = it.separator; continue; }
        if (!it.record.time_label) it.record.time_label = label;
        messages.push(it.record);
      }
      return messages;
    }

    return { snapshot, mergeUp, mergeDown, messageCount, oldestKnownTimeMs, finalize };
  }

  function hasLoadingIndicator(root) {
    return !!root.querySelector('[role="progressbar"], svg[aria-label*="loading" i], [aria-busy="true"]');
  }

  function dispatchScrollEvents(target, deltaY) {
    try {
      target.dispatchEvent(new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }));
      target.dispatchEvent(new Event("scroll", { bubbles: true }));
    } catch (_) { /* synthetic events are best-effort */ }
  }

  async function scrapeDom(opts) {
    const ctx = findChatContext();
    if (!ctx.primary && !ctx.scrollers.length) {
      throw new Error("Couldn't find this chat's messages on the page");
    }
    const convoTitle = guessTitle();
    const startUrl = threadIdFromUrl();
    const colBounds = { left: ctx.colLeft, right: ctx.colRight };
    const collector = createCollector();

    const refreshScrollers = () => {
      const latest = findChatContext();
      for (const s of latest.scrollers) {
        if (!ctx.scrollers.includes(s)) ctx.scrollers.push(s);
      }
      if (!ctx.primary && latest.primary) ctx.primary = latest.primary;
    };

    const scrollByDelta = (dy) => {
      let moved = false;
      for (const s of ctx.scrollers) {
        const before = s.scrollTop;
        s.scrollTop += dy;
        if (Math.abs(s.scrollTop - before) > 1) moved = true;
      }
      const target = ctx.primary || ctx.root;
      dispatchScrollEvents(target, dy);
      return moved;
    };

    // Start at the visual bottom (maximum scrollTop in both normal and
    // column-reverse layouts) so the newest messages are captured first.
    scrollByDelta(1e9);
    await sleep(180);
    collector.mergeUp(collector.snapshot(ctx.root, colBounds, convoTitle));
    log(`Scroller ready (${ctx.scrollers.length} container(s), initial ${collector.messageCount()} msg)`);

    // 1. Step upward ~0.55 viewport at a time, harvesting every viewport so
    //    virtualised lists that unmount off-screen rows never lose messages.
    let stable = 0;
    let spinnerWaits = 0;
    let rounds = 0;
    let prevCount = collector.messageCount();
    let prevTopSig = "";
    let prevHeights = ctx.scrollers.map((s) => s.scrollHeight).join("|");

    while (stable < 5) {
      checkCancel();
      if (threadIdFromUrl() !== startUrl) throw new Error("You navigated to another chat -- export stopped");
      refreshScrollers();

      const vh = (ctx.primary && ctx.primary.clientHeight) || 500;
      const stepPx = Math.max(120, Math.floor(vh * 0.55));
      const moved = scrollByDelta(-stepPx);

      if (moved) {
        await sleep(180);
      } else {
        // At the current top edge: nudge IntersectionObserver / wheel
        // listeners so Instagram fetches the next page of older messages,
        // without jumping past newly inserted rows.
        const rows = rowsOf(ctx.root, colBounds);
        const topRow = rows[0];
        if (stable > 0) {
          scrollByDelta(Math.min(160, Math.floor(vh * 0.25)));
          await sleep(80);
          scrollByDelta(-Math.min(200, Math.floor(vh * 0.3)));
        }
        dispatchScrollEvents(topRow || ctx.root, -500);
        await sleep(600);
      }

      rounds++;
      const snap = collector.snapshot(ctx.root, colBounds, convoTitle);
      collector.mergeUp(snap);

      const count = collector.messageCount();
      const topSig = snap[0] ? snap[0].sig : prevTopSig;
      const heights = ctx.scrollers.map((s) => s.scrollHeight).join("|");
      const progressed = moved || count > prevCount || topSig !== prevTopSig || heights !== prevHeights;

      prevCount = count;
      prevTopSig = topSig;
      prevHeights = heights;

      if (progressed) {
        stable = 0;
        spinnerWaits = 0;
      } else if (hasLoadingIndicator(ctx.root) && spinnerWaits < 12) {
        spinnerWaits++;
      } else {
        stable++;
      }

      job.count = count;
      job.phase = `Loading history (round ${rounds}, ${count} messages)`;
      if (opts.cutoffMs > 0) {
        const oldestMs = collector.oldestKnownTimeMs(opts.nowMs);
        if (oldestMs !== null && oldestMs < opts.cutoffMs) {
          log(`Reached messages older than ${opts.days}d -- stopping history load`);
          break;
        }
      }
      if (opts.max > 0 && count >= opts.max * 1.2) break;
      if (rounds > 4000) break;
    }
    log(`History loaded after ${rounds} rounds (${collector.messageCount()} messages)`);

    // 2. Walk back down from top to bottom to pick up any rows that were
    //    skipped during a fast upward jump.
    for (let step = 0; step < 250; step++) {
      checkCancel();
      const snap = collector.snapshot(ctx.root, colBounds, convoTitle);
      collector.mergeDown(snap);
      job.count = collector.messageCount();
      job.phase = `Reading messages (${job.count})`;
      const vh = (ctx.primary && ctx.primary.clientHeight) || 500;
      const moved = scrollByDelta(Math.max(120, Math.floor(vh * 0.55)));
      await sleep(150);
      if (!moved) {
        collector.mergeDown(collector.snapshot(ctx.root, colBounds, convoTitle));
        break;
      }
    }

    let out = collector.finalize();
    if (opts.cutoffMs > 0) out = F.filterByCutoff(out, opts.cutoffMs, opts.nowMs);
    if (opts.max > 0) out = out.slice(-opts.max);
    out.forEach((m, i) => { m.id = `dom-${i + 1}`; });
    const participants = [...new Set(out.filter((m) => !m.is_me).map((m) => m.sender))];
    return {
      meta: { title: convoTitle, thread_id: startUrl, url_thread_id: startUrl, participants, is_group: participants.length > 1 },
      messages: out,
    };
  }

  // -- job control --------------------------------------------------------

  function saveResult(format) {
    if (!job.result) throw new Error("Nothing exported yet");
    const fmt = F.FORMATS[format];
    if (!fmt) throw new Error(`Unknown format: ${format}`);
    const { meta, messages } = job.result;
    const text = fmt.build(meta, messages);
    const name = F.exportFilename(meta, format);
    const url = URL.createObjectURL(new Blob([text], { type: `${fmt.mime};charset=utf-8` }));
    const a = document.createElement("a");
    a.href = url;
    a.download = name;
    a.style.display = "none";
    document.documentElement.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    job.files.push(name);
    log(`Saved ${name}`);
    return name;
  }

  async function run(opts) {
    Object.assign(job, {
      state: "running", phase: "Starting", method: null, count: 0, pages: 0,
      error: null, log: [], startedAt: Date.now(), finishedAt: 0, cancel: false, files: [],
    });
    const days = Math.max(0, Number(opts.days) || 0);
    const nowMs = Number(opts.now) > 0 ? Number(opts.now) : Date.now();
    const options = {
      method: ["auto", "api", "dom"].includes(opts.method) ? opts.method : "auto",
      format: F.FORMATS[opts.format] ? opts.format : "json",
      days,
      nowMs,
      cutoffMs: days > 0 ? nowMs - days * 86400000 : 0,
      max: Math.max(0, Math.floor(Number(opts.max) || 0)),
      includeMedia: opts.includeMedia !== false,
    };
    try {
      if (!threadIdFromUrl()) throw new Error("Open a conversation (instagram.com/direct/t/...) first");
      let result = null;
      if (options.method !== "dom") {
        job.method = "api";
        log("Trying Instagram API");
        try {
          result = await scrapeApi(options);
        } catch (err) {
          if (err.cancelled || options.method === "api") throw err;
          log(`API failed: ${err.message} -- falling back to page scroll`);
          job.pages = 0;
        }
      }
      if (!result) {
        job.method = "dom";
        log("Reading the conversation from the page");
        result = await scrapeDom(options);
      }
      if (!options.includeMedia) result.messages = F.stripMedia(result.messages);
      result.meta = Object.assign(result.meta, {
        exported_at: new Date().toISOString(),
        method: job.method,
        days_limit: options.days || null,
        message_count: result.messages.length,
        source_url: location.href,
        tool: "Instagram Chat Scraper 1.0.0",
      });
      job.result = result;
      job.count = result.messages.length;
      log(`Collected ${result.messages.length} messages via ${job.method}`);
      if (!result.messages.length) {
        throw new Error(options.days > 0
          ? `No messages found in the last ${options.days} day${options.days === 1 ? "" : "s"}`
          : "No messages found in this conversation");
      }
      saveResult(options.format);
      job.state = "done";
      job.phase = "Done";
    } catch (err) {
      job.state = err.cancelled ? "cancelled" : "error";
      job.error = err.cancelled ? null : err.message;
      job.phase = err.cancelled ? "Cancelled" : "Failed";
      log(err.cancelled ? "Cancelled" : `Error: ${err.message}`);
    } finally {
      job.finishedAt = Date.now();
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (!msg || typeof msg.type !== "string" || !msg.type.startsWith("igcs:")) return false;
    try {
      switch (msg.type) {
        case "igcs:status":
          reply({ ok: true, job: publicJob() });
          break;
        case "igcs:start":
          if (job.state === "running") reply({ ok: false, error: "An export is already running", job: publicJob() });
          else { run(msg.options || {}); reply({ ok: true, job: publicJob() }); }
          break;
        case "igcs:cancel":
          job.cancel = true;
          reply({ ok: true, job: publicJob() });
          break;
        case "igcs:save":
          reply({ ok: true, file: saveResult(msg.format), job: publicJob() });
          break;
        default:
          reply({ ok: false, error: "unknown message" });
      }
    } catch (err) {
      reply({ ok: false, error: err.message, job: publicJob() });
    }
    return false;
  });
})();
