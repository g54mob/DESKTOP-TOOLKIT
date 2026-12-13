/**
 * lib/agent.js -- runs INSIDE Instagram's page, in an isolated JS world that
 * main creates with webContents.executeJavaScriptInIsolatedWorld (the same
 * mechanism a browser uses for extension content scripts). It shares the
 * page's DOM, cookies and origin but none of its JavaScript, and has no Node
 * or Electron access at all. lib/records.js is injected first (IGCS).
 *
 * Main talks to it only by evaluating `IGAgent.<method>(...)` and reading the
 * (JSON-safe) value back:
 *   info()          where the page is, who is signed in, which chat is open
 *   post(path, body, headers)
 *                   a same-origin POST of a GraphQL request main built from
 *                   the page's own template -> { ok, status, text, page }
 *   domStart(opts) / domStatus() / domResult() / domCancel()
 *                   the page-scroll reader, for chats the API cannot see
 *
 * Nothing here sends data anywhere except Instagram itself.
 */
(() => {
  "use strict";
  if (globalThis.IGAgent) return;
  const F = globalThis.IGCS;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function cookie(name) {
    const m = new RegExp("(?:^|;\\s*)" + name + "=([^;]+)").exec(document.cookie);
    return m ? decodeURIComponent(m[1]) : "";
  }

  function threadIdFromUrl(href) {
    const m = /\/direct\/(?:e2ee\/)?t\/([^/?#]+)/.exec(href || location.href);
    return m ? decodeURIComponent(m[1]) : "";
  }

  // "Maya \u2022 Direct" names the chat; "Instagram \u2022 Messages" (live
  // 2026-12-14) and "Inbox \u2022 Direct" do not -- then the chat's own header
  // is used: the topmost heading inside the chat column (an h2 in the profile
  // link on live Instagram), never the chat list's heading further left.
  function guessTitle() {
    const raw = (document.title || "").replace(/^\(\d+\)\s*/, "").trim();
    const t = raw.replace(/\s*[\u2022|]\s*(Direct|Instagram|Chats?|Messages?)\b.*$/i, "").trim();
    if (t && !/^(instagram|inbox|chats?|messages?|direct)$/i.test(t)) return t;
    const comp = findComposer();
    const minLeft = comp ? comp.getBoundingClientRect().left - 120 : -Infinity;
    for (const h of document.querySelectorAll("h1, h2")) {
      const r = h.getBoundingClientRect();
      if (r.width > 0 && r.top >= 0 && r.top < 140 && r.left >= minLeft && h.textContent.trim()) return h.textContent.trim();
    }
    return "";
  }

  // -- GraphQL replay -----------------------------------------------------------

  // A same-origin POST of a GraphQL request main built from the page's own
  // template (lib/gql.js). Only /api/graphql is allowed; the CSRF header is
  // refreshed from the cookie at send time.
  async function post(path, body, headers) {
    if (path !== "/api/graphql" || typeof body !== "string" || body.length > 200000) return { ok: false, status: 0, error: "refused" };
    const h = {};
    for (const [k, v] of Object.entries(headers || {})) if (/^(content-type|x-[a-z0-9-]+)$/i.test(k) && typeof v === "string") h[k] = v;
    const csrf = cookie("csrftoken");
    if (csrf) h["x-csrftoken"] = csrf;
    let res;
    try {
      res = await fetch(path, { method: "POST", credentials: "include", headers: h, body });
    } catch (err) {
      return { ok: false, status: 0, error: "network error: " + err.message };
    }
    const type = res.headers.get("content-type") || "";
    const text = await res.text();
    return { ok: res.ok, status: res.status, text, page: /text\/html/.test(type) && res.status !== 429 };
  }

  function info() {
    const viewerId = cookie("ds_user_id");
    const path = location.pathname;
    return {
      href: location.href,
      host: location.host,
      path,
      viewerId,
      signedIn: !!viewerId,
      threadId: threadIdFromUrl(),
      e2ee: /\/direct\/e2ee\//.test(path),
      inDirect: /^\/direct\//.test(path),
      title: threadIdFromUrl() ? guessTitle() : "",
      visible: document.visibilityState,
      width: window.innerWidth,
      height: window.innerHeight,
    };
  }

  // -- page-scroll reader ------------------------------------------------------
  // Ported from the browser extension's content.js: find the chat column, step
  // up through the history harvesting every viewport (Instagram virtualises
  // the list and uses column-reverse scrolling), merge the snapshots, then
  // walk back down to catch rows a fast step skipped.

  const job = {
    state: "idle", phase: "", count: 0, rounds: 0, error: "", log: [], startedAt: 0, finishedAt: 0,
    cancel: false, oldestMs: null, result: null,
  };

  function log(msg) {
    job.log.push(msg);
    if (job.log.length > 40) job.log.shift();
  }

  function checkCancel() {
    if (job.cancel) throw Object.assign(new Error("Cancelled"), { cancelled: true });
  }

  function isScrollableStyle(el) {
    if (!el || el === document.body || el === document.documentElement) return false;
    return /(auto|scroll|overlay)/.test(getComputedStyle(el).overflowY);
  }

  function findComposer() {
    const scope = document.querySelector('[role="main"]') || document.body;
    for (const sel of ['[role="textbox"][contenteditable="true"]', '[contenteditable="true"][aria-label*="message" i]', 'textarea[placeholder*="message" i]']) {
      const el = scope.querySelector(sel);
      if (el && el.getBoundingClientRect().width > 100) return el;
    }
    return null;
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
        if (i > 0 && kids[i].getBoundingClientRect().top >= kids[i - 1].getBoundingClientRect().top - 2) verticalPairs++;
      }
      if (verticalPairs < Math.floor(kids.length * 0.6)) continue;
      const score = contentKids * 2 + kids.length;
      if (score > bestScore) {
        bestScore = score;
        best = el;
      }
    }
    const divRows = [...best.children].filter(inCol);
    return roleRows.length >= divRows.length || roleRows.length >= 3 ? roleRows : divRows;
  }

  function findChatContext() {
    const main = document.querySelector('[role="main"]') || document.body;
    const composer = findComposer();
    const compRect = composer ? composer.getBoundingClientRect() : null;
    const labelled = document.querySelector('[aria-label^="Messages in conversation" i], [aria-label*="messages in conversation" i], [aria-label*="Conversation with" i]');
    let colLeft = window.innerWidth * 0.2;
    let colRight = window.innerWidth;
    if (compRect) {
      colLeft = Math.max(0, compRect.left - 60);
      colRight = Math.min(window.innerWidth, compRect.right + 60);
    } else if (labelled) {
      const lr = labelled.getBoundingClientRect();
      if (lr.width >= 200) {
        colLeft = lr.left - 20;
        colRight = lr.right + 20;
      }
    } else {
      const mr = main.getBoundingClientRect();
      if (mr.width >= 240 && mr.left > 0) {
        colLeft = mr.left - 10;
        colRight = mr.right + 10;
      }
    }
    const inColumn = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width < 180 || r.height < 120) return false;
      const overlap = Math.min(r.right, colRight) - Math.max(r.left, colLeft);
      return overlap >= Math.min(r.width, colRight - colLeft) * 0.5;
    };
    const root = labelled || main;
    const scrollerSet = new Set();
    const initialRows = rowsOf(root, { left: colLeft, right: colRight });
    if (initialRows.length) {
      const probeRow = initialRows[Math.floor(initialRows.length / 2)];
      for (let p = probeRow.parentElement; p && p !== document.body; p = p.parentElement) {
        if (isScrollableStyle(p) && p.clientHeight >= 100 && p.scrollHeight >= p.clientHeight) scrollerSet.add(p);
      }
    }
    const cands = [];
    if (labelled) for (let p = labelled; p && p !== document.body; p = p.parentElement) if (isScrollableStyle(p) && inColumn(p)) cands.push(p);
    for (const el of root.querySelectorAll("div, section, main")) if (isScrollableStyle(el) && inColumn(el)) cands.push(el);
    if (!cands.length) for (const el of document.querySelectorAll("div")) if (isScrollableStyle(el) && inColumn(el)) cands.push(el);
    cands.sort((a, b) => {
      const aOver = a.scrollHeight > a.clientHeight + 4 ? 1 : 0;
      const bOver = b.scrollHeight > b.clientHeight + 4 ? 1 : 0;
      if (aOver !== bOver) return bOver - aOver;
      return b.querySelectorAll('[dir="auto"]').length - a.querySelectorAll('[dir="auto"]').length;
    });
    for (const c of cands) scrollerSet.add(c);
    const scrollers = [...scrollerSet];
    const primary = scrollers.find((s) => s.scrollHeight > s.clientHeight + 4) || scrollers[0] || null;
    return { root: primary || root, primary, scrollers, colLeft, colRight };
  }

  const NOISE = /^(seen(\s+by\s+.+|\s+just\s+now|\s+\d+\s*\w+\s+ago)?|delivered|sent|sending\.\.\.|active(\s+now|\s+\d+\s*\w+\s+ago)?|typing\.\.\.|reply|react|more|enter|edited|double\s+tap\s+to\s+like|view\s+profile|mute|report|block)$/i;
  const TIMEISH = /(\d{1,2}:\d{2})|^(today|yesterday|mon(day)?|tue(sday)?|wed(nesday)?|thu(rsday)?|fri(day)?|sat(urday)?|sun(day)?|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/i;
  const REPLY_HDR = /^(you replied(\s+to\s+.*)?|.+?\s+replied\s+to\s+.+|replied\s+to\s+(story|your\s+story|their\s+story|note))$/i;
  const PURE_EMOJI = /^[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0F\u200D\s\d]{1,10}$/u;

  function isProfileIntroRow(row) {
    for (const el of row.querySelectorAll('a, button, [role="button"], span[dir="auto"]')) {
      if (/^view profile$/i.test((el.textContent || "").trim())) return true;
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
      if ((bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") || (bgImg && bgImg !== "none")) return p;
    }
    return el;
  }

  function record(fields) {
    return Object.assign({ id: "", timestamp: null, time_label: "", sender_id: "", sender: "", sender_name: "", is_me: false, type: "text", text: "", link: "", media: [], reactions: [], reply_to: null }, fields);
  }

  function parseRow(row, box, convoTitle, viewerName) {
    if (isProfileIntroRow(row)) return null;
    const rawTexts = leafTexts(row);
    const media = [];
    for (const img of row.querySelectorAll("img")) {
      const r = img.getBoundingClientRect();
      if (r.width <= 48 && r.height <= 48) continue;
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
    let separator = "";
    const texts = [];
    for (const t of rawTexts) {
      const mid = t.rect.left + t.rect.width / 2;
      if (Math.abs(mid - centre) < box.width * 0.14 && t.text.length < 65 && TIMEISH.test(t.text)) separator = t.text;
      else texts.push(t);
    }
    if (!texts.length && !media.length) return separator ? { separator, records: [] } : null;
    const reactions = [];
    if (texts.length >= 2) {
      const last = texts[texts.length - 1];
      if (last.rect.width < 64 && last.rect.height < 34 && PURE_EMOJI.test(last.text) && !/\d/.test(last.text)) {
        reactions.push({ emoji: last.text.trim(), sender: "" });
        texts.pop();
      }
    }
    const mainAnchor = (texts[texts.length - 1] || media[0]).rect;
    const isMe = mainAnchor.left + mainAnchor.width / 2 > centre;
    let replyTo = null;
    if (texts.length >= 2 && REPLY_HDR.test(texts[0].text)) {
      const hdr = texts.shift().text;
      const quoted = texts.length >= 2 ? texts.shift().text : "";
      const whoMatch = /replied to\s+(.+)$/i.exec(hdr);
      replyTo = { id: "", sender: whoMatch ? whoMatch[1].replace(/^your\s+/i, "") : isMe ? convoTitle || "them" : viewerName, text: quoted };
    }
    let sender = isMe ? viewerName : convoTitle || "them";
    if (!isMe && texts.length >= 2 && texts[0].text.length <= 40 && texts[0].size < texts[1].size) sender = texts.shift().text;
    let link = "";
    for (const a of row.querySelectorAll('a[href^="https://"]')) {
      const href = a.href || "";
      if (/instagram\.com\/[^/]+\/?$/.test(href) && a.querySelector("img")) continue;
      link = href;
      break;
    }
    const timeEl = row.querySelector("time[datetime]");
    const isoTime = timeEl ? F.tsToIso(Date.parse(timeEl.getAttribute("datetime"))) : null;
    const groups = [];
    for (const t of texts) {
      const bk = bubbleKeyOf(t.el, row);
      const prev = groups[groups.length - 1];
      if (prev && (prev.bk === bk || t.rect.top < prev.bottom + 3)) {
        prev.items.push(t);
        prev.bottom = Math.max(prev.bottom, t.rect.bottom);
      } else groups.push({ bk, items: [t], top: t.rect.top, bottom: t.rect.bottom });
    }
    const plainMedia = media.map(({ kind, url }) => ({ kind, url }));
    if (groups.length <= 1) {
      const body = texts.map((t) => t.text).join("\n");
      return {
        separator,
        records: [record({ timestamp: isoTime, sender, is_me: isMe, type: media.length ? (body ? "text+media" : media[0].kind) : "text", text: body, link, media: plainMedia, reactions, reply_to: replyTo })],
      };
    }
    const records = groups.map((g, idx) => {
      const gMe = g.items[0].rect.left + g.items[0].rect.width / 2 > centre;
      const body = g.items.map((t) => t.text).join("\n");
      const lastGroup = idx === groups.length - 1;
      const attach = lastGroup ? plainMedia : [];
      return record({
        timestamp: isoTime, sender: gMe ? viewerName : sender, is_me: gMe,
        type: attach.length ? (body ? "text+media" : attach[0].kind) : "text", text: body,
        link: lastGroup ? link : "", media: attach, reactions: lastGroup ? reactions : [], reply_to: idx === 0 ? replyTo : null,
      });
    });
    return { separator, records };
  }

  function createCollector(viewerName) {
    const domIds = new WeakMap();
    let nextDomId = 1;
    let items = [];
    const domKeyOf = (el, sub) => {
      let id = domIds.get(el);
      if (!id) {
        id = nextDomId++;
        domIds.set(el, id);
      }
      return id + ":" + sub;
    };
    const sigOf = (e) => {
      if (e.kind === "sep") return "sep:" + e.separator;
      const r = e.record;
      return "msg:" + (r.is_me ? 1 : 0) + "|" + r.sender + "|" + r.type + "|" + r.text + "|" + r.media.map((m) => m.url).join(",");
    };
    const same = (a, b) => a.domKey === b.domKey || a.sig === b.sig;

    function snapshot(root, colBounds, convoTitle) {
      const box = root.getBoundingClientRect();
      const rawRows = rowsOf(root, colBounds)
        .map((row) => ({ row, rect: row.getBoundingClientRect() }))
        .filter((x) => x.rect.height > 0 && x.rect.bottom >= box.top - 400 && x.rect.top <= box.bottom + 400)
        .sort((a, b) => a.rect.top - b.rect.top);
      const snap = [];
      for (const { row } of rawRows) {
        const parsed = parseRow(row, box, convoTitle, viewerName);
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
      if (!items.length) {
        items = snap.slice();
        return;
      }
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
          if (existing !== undefined) lastAnchor = existing;
          else {
            items.splice(lastAnchor + 1, 0, snap[i]);
            lastAnchor++;
            byDomAfter.set(snap[i].domKey, lastAnchor);
          }
        }
        return;
      }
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
        if (bestItemIdx === 0 && bestSnapIdx > 0) items.unshift(...snap.slice(0, bestSnapIdx));
        if (bestItemIdx + bestRun === items.length && bestSnapIdx + bestRun < snap.length) items.push(...snap.slice(bestSnapIdx + bestRun));
      } else if (direction === "up") items.unshift(...snap);
      else items.push(...snap);
    }

    function messageCount() {
      let n = 0;
      for (const it of items) if (it.kind === "msg") n++;
      return n;
    }

    function oldestKnownTimeMs(nowMs) {
      for (const it of items) {
        const ms = it.kind === "sep" ? F.parseTimeLabel(it.separator, nowMs) : F.recordTimeMs(it.record, nowMs);
        if (ms !== null) return ms;
      }
      return null;
    }

    function finalize() {
      const messages = [];
      let label = "";
      for (const it of items) {
        if (it.kind === "sep") {
          label = it.separator;
          continue;
        }
        if (!it.record.time_label) it.record.time_label = label;
        messages.push(it.record);
      }
      return messages;
    }

    return { snapshot, mergeUp: (s) => merge(s, "up"), mergeDown: (s) => merge(s, "down"), messageCount, oldestKnownTimeMs, finalize };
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
    if (!ctx.primary && !ctx.scrollers.length) throw new Error("Couldn't find this chat's messages on the page. Open the chat in the Instagram tab first.");
    const convoTitle = guessTitle();
    const viewerName = opts.viewerName || "you";
    const startUrl = threadIdFromUrl();
    const colBounds = { left: ctx.colLeft, right: ctx.colRight };
    const collector = createCollector(viewerName);
    const refresh = () => {
      const latest = findChatContext();
      for (const s of latest.scrollers) if (!ctx.scrollers.includes(s)) ctx.scrollers.push(s);
      if (!ctx.primary && latest.primary) ctx.primary = latest.primary;
    };
    const scrollByDelta = (dy) => {
      let moved = false;
      for (const s of ctx.scrollers) {
        const before = s.scrollTop;
        s.scrollTop += dy;
        if (Math.abs(s.scrollTop - before) > 1) moved = true;
      }
      dispatchScrollEvents(ctx.primary || ctx.root, dy);
      return moved;
    };

    scrollByDelta(1e9);
    await sleep(180);
    collector.mergeUp(collector.snapshot(ctx.root, colBounds, convoTitle));
    log("Scroller ready (" + ctx.scrollers.length + " container(s))");

    let stable = 0;
    let spinnerWaits = 0;
    let prevCount = collector.messageCount();
    let prevTopSig = "";
    let prevHeights = ctx.scrollers.map((s) => s.scrollHeight).join("|");
    while (stable < 5) {
      checkCancel();
      if (threadIdFromUrl() !== startUrl) throw new Error("The Instagram tab moved to another chat -- reading stopped");
      refresh();
      const vh = (ctx.primary && ctx.primary.clientHeight) || 500;
      const moved = scrollByDelta(-Math.max(120, Math.floor(vh * 0.55)));
      if (moved) await sleep(180);
      else {
        const topRow = rowsOf(ctx.root, colBounds)[0];
        if (stable > 0) {
          scrollByDelta(Math.min(160, Math.floor(vh * 0.25)));
          await sleep(80);
          scrollByDelta(-Math.min(200, Math.floor(vh * 0.3)));
        }
        dispatchScrollEvents(topRow || ctx.root, -500);
        await sleep(600);
      }
      job.rounds++;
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
      } else if (hasLoadingIndicator(ctx.root) && spinnerWaits < 12) spinnerWaits++;
      else stable++;
      job.count = count;
      const oldest = collector.oldestKnownTimeMs(opts.nowMs);
      job.oldestMs = oldest;
      job.phase = "Scrolling back through the chat (" + count + " messages" + (oldest ? ", at " + F.ymd(oldest) : "") + ")";
      if (opts.fromMs > 0 && oldest !== null && oldest < opts.fromMs) {
        log("Reached messages older than the range start");
        break;
      }
      if (job.rounds > 6000) break;
    }
    for (let step = 0; step < 400; step++) {
      checkCancel();
      collector.mergeDown(collector.snapshot(ctx.root, colBounds, convoTitle));
      job.count = collector.messageCount();
      job.phase = "Reading messages on the way down (" + job.count + ")";
      const vh = (ctx.primary && ctx.primary.clientHeight) || 500;
      const moved = scrollByDelta(Math.max(120, Math.floor(vh * 0.55)));
      await sleep(150);
      if (!moved) {
        collector.mergeDown(collector.snapshot(ctx.root, colBounds, convoTitle));
        break;
      }
    }
    const out = collector.finalize();
    out.forEach((m, i) => {
      m.id = "dom-" + (i + 1);
    });
    const participants = [...new Set(out.filter((m) => !m.is_me).map((m) => m.sender))];
    return { meta: { title: convoTitle, thread_id: startUrl, participants, participant_names: {}, viewer: viewerName, is_group: participants.length > 1 }, messages: out };
  }

  function domStart(opts) {
    if (job.state === "running") return { ok: false, error: "already reading" };
    Object.assign(job, { state: "running", phase: "Starting", count: 0, rounds: 0, error: "", log: [], startedAt: Date.now(), finishedAt: 0, cancel: false, oldestMs: null, result: null });
    const o = opts || {};
    scrapeDom({ fromMs: Number(o.fromMs) || 0, nowMs: Number(o.nowMs) || Date.now(), viewerName: String(o.viewerName || "you") })
      .then((res) => {
        job.result = res;
        job.state = "done";
        job.phase = "Done";
      })
      .catch((err) => {
        job.state = err.cancelled ? "cancelled" : "error";
        job.error = err.cancelled ? "" : err.message;
        job.phase = err.cancelled ? "Cancelled" : "Failed";
      })
      .finally(() => {
        job.finishedAt = Date.now();
      });
    return { ok: true };
  }

  // -- focus: hide Instagram's whole left side while a chat is open --------------
  // Instagram's class names are generated, so the left side is found by
  // LAYOUT: walking up from the open chat's message box, every sibling column
  // that lies entirely left of it and is at least half the page tall (the icon
  // rail, the chat list -- live Instagram 2026-12-14: the list is
  // role=navigation "Thread list", the rail an absolute 72 px column in a
  // 0-wide fixed box with a 72 px padding-left spacer on the content). Short things beside the composer (emoji button) are
  // never tall enough; the column holding the composer is never touched. On
  // Messages (no chat open) nothing is hidden, so a chat can still be picked.
  // A 1 s check catches columns Instagram re-renders while focus is on.
  const HIDE_ATTR = "data-igcs-hidden";
  const SHIFT_ATTR = "data-igcs-shift";
  let focusOn = false;
  let focusTimer = null;

  // A box inside `el` that reads as a left column: tall, at most half the page
  // wide, entirely left of the chat. A zero-width wrapper (Instagram puts its
  // icon rail, position:absolute, inside a 0-wide fixed box) is searched a few
  // levels down for the column it holds.
  function columnIn(el, left, depth) {
    const r = el.getBoundingClientRect();
    if (r.width > 0) return r.right <= left + 2 && r.width <= window.innerWidth * 0.5 && r.height >= window.innerHeight * 0.5 ? r : null;
    if (depth >= 5) return null;
    for (const c of el.children) {
      const box = columnIn(c, left, depth + 1);
      if (box) return box;
    }
    return null;
  }

  // [{ el, shift }]: shift > 0 when the column floats out of the flow, so the
  // page keeps a spacer of that width that has to be closed too.
  function leftOfChat() {
    const comp = findComposer();
    if (!comp) return [];
    const left = comp.getBoundingClientRect().left;
    const out = [];
    for (let node = comp; node && node.parentElement && node !== document.body; node = node.parentElement) {
      for (const sib of node.parentElement.children) {
        if (sib === node || sib.contains(comp) || sib.hasAttribute(HIDE_ATTR) || /^(SCRIPT|STYLE|LINK|META)$/.test(sib.tagName)) continue;
        const box = columnIn(sib, left, 0);
        if (box) out.push({ el: sib, shift: sib.getBoundingClientRect().width === 0 ? Math.round(box.width) : 0 });
      }
    }
    return out;
  }

  // The chat's wrapper that reserves `w` px for a floating column (Instagram:
  // padding-left 72px for the icon rail) gets that space back while hidden.
  function closeSpacer(w) {
    const comp = findComposer();
    let found = null;
    for (let e = comp; e && e !== document.documentElement; e = e.parentElement) {
      const cs = getComputedStyle(e);
      for (const prop of ["padding-left", "margin-left"]) {
        if (Math.abs(parseFloat(cs.getPropertyValue(prop)) - w) <= 2) found = { e, prop };
      }
    }
    if (!found) return;
    found.e.setAttribute(SHIFT_ATTR, found.prop);
    found.e.style.setProperty(found.prop, "0px", "important");
  }

  function unhideAll() {
    for (const el of document.querySelectorAll("[" + HIDE_ATTR + "]")) {
      el.style.removeProperty("display");
      el.removeAttribute(HIDE_ATTR);
    }
    for (const el of document.querySelectorAll("[" + SHIFT_ATTR + "]")) {
      el.style.removeProperty(el.getAttribute(SHIFT_ATTR));
      el.removeAttribute(SHIFT_ATTR);
    }
  }

  function applyFocus() {
    if (!focusOn || !threadIdFromUrl()) {
      unhideAll();
      return 0;
    }
    for (const { el, shift } of leftOfChat()) {
      el.setAttribute(HIDE_ATTR, "1");
      el.style.setProperty("display", "none", "important");
      if (shift) closeSpacer(shift);
    }
    return document.querySelectorAll("[" + HIDE_ATTR + "]").length;
  }

  function focusChat(on) {
    focusOn = !!on;
    clearInterval(focusTimer);
    focusTimer = focusOn ? setInterval(applyFocus, 1000) : null;
    return { on: focusOn, hidden: applyFocus() };
  }

  function domStatus() {
    return { state: job.state, phase: job.phase, count: job.count, rounds: job.rounds, error: job.error, log: job.log.slice(-8), oldestMs: job.oldestMs, startedAt: job.startedAt };
  }

  function domResult() {
    return job.result;
  }

  function domCancel() {
    job.cancel = true;
    return true;
  }

  globalThis.IGAgent = { version: 5, info, post, focusChat, domStart, domStatus, domResult, domCancel };
})();
