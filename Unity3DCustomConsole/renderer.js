// renderer.js -- Unity3DCustomConsole UI. Every string that came from Unity is
// untrusted and only ever reaches the DOM through textContent. The log is a
// virtual list: tab.rows is the flattened (entry + stack + expanded tree) row
// array, and a small pool of fixed-height row elements is re-filled on scroll.

"use strict";

(() => {
  const api = window.ccon;

  // -- Theme ------------------------------------------------------------------
  const rootStyle = getComputedStyle(document.documentElement);
  const missingTokens = new Set();
  function themeVar(name) {
    const v = rootStyle.getPropertyValue(name).trim();
    if (v) return v;
    if (!missingTokens.has(name)) {
      missingTokens.add(name);
      console.warn("[CCON] theme token missing: " + name);
    }
    return "#808080";
  }
  const ROW_H = parseInt(themeVar("--row-h"), 10) || 20;
  const INDENT = parseInt(themeVar("--indent"), 10) || 14;

  const ENTRY_CAP = 250000;
  const ENTRY_DROP = 10000;
  const REQUEST_TIMEOUT_MS = 120000;
  const SLOW_HINT_MS = 1500;
  const MAIN_THREAD_HINT = "waiting for Unity's main thread (Unity objects and getters need it) -- is Play paused, stopped at a breakpoint, or the Editor in the background with Run In Background off?";
  const GETTER = "(...)";
  // -> mirrored Debug.Log / LogWarning / LogError are the common case (gutter + tint already say the level):
  //    no chip. Only unusual origins get one; every mirrored row names its call in the time tooltip.
  const MIRROR_CHIP = { "Debug.Log": "", "Debug.LogWarning": "", "Debug.LogError": "", "Debug.LogException": "exc", "Debug.LogAssertion": "assert" };
  // -> display only: counts and ranges of 4+ digits get thousands separators like every other number here
  const groupDigits = (text) => text.replace(/\d{4,}/g, (d) => Number(d).toLocaleString("en-US"));
  const TRI_RIGHT = "\u25B6";
  const TRI_DOWN = "\u25BC";
  const NUMERIC = new Set(["int", "uint", "long", "ulong", "short", "ushort", "byte", "sbyte", "float", "double", "decimal"]);

  // -- DOM ----------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const viewport = $("viewport");
  const spacer = $("spacer");
  const rowsEl = $("rows");
  const emptyEl = $("empty");
  const tabsEl = $("tabs");
  const filterEl = $("filter");
  const followBtn = $("btn-follow");
  const mirrorBox = $("mirror");
  const popover = $("popover");
  const menu = $("menu");
  const toasts = $("toasts");

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  // -- State --------------------------------------------------------------------
  const tabs = new Map();
  const connTab = new Map();
  const pending = new Map();
  const filter = { text: "", levels: { log: true, warn: false, error: true } };
  let activeKey = null;
  let reqSeq = 0;
  let uidSeq = 0;
  let serverStatus = { listening: false, port: 0, host: "127.0.0.1", error: null };
  let invalidCount = 0;
  let lastInvalid = "";
  let selectedRow = null;
  let renderQueued = false;
  const pool = [];

  function makeTab(key, title, sub) {
    return {
      key, title, sub, project: "", platform: "", isEditor: false, unityVersion: "",
      connId: null, connected: false, session: null, saved: false,
      entries: [], rows: [], counts: { log: 0, warn: 0, error: 0 },
      scrollTop: 0, follow: true, dirty: true, lastRowSession: null, rateWindow: [], FAV: new Set(),
    };
  }

  const activeTab = () => tabs.get(activeKey) || null;
  const baseName = (p) => (p || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "Unity";
  const isLive = (tab, e) => !!tab && tab.connected && !tab.saved && e.session === tab.session;

  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(render);
  }

  function markDirty(tab) {
    tab.dirty = true;
    scheduleRender();
  }

  // -- Entries --------------------------------------------------------------------
  // -- Stack traces: readable frames (default) and the raw text ----------------------------
  // engine / runtime frames fold into one row; frames without source ("<hash>:0") count as engine
  const ENGINE_NS = /^(UnityEngine|UnityEditor|Unity\.|System|Mono|SPACE_UPM\.CustomConsole)[.:]/;

  function parseFrame(raw) {
    const text = raw.trim();
    let method = text;
    let file = null;
    let line = 0;
    let m = /^(.*?)\s*\(at (.+):(\d+)\)$/.exec(text);
    if (m) [method, file, line] = [m[1], m[2], +m[3]];
    else if ((m = /^at (.+?) in (.+):line (\d+)$/.exec(text))) [method, file, line] = [m[1], m[2].replace(/\\/g, "/"), +m[3]];
    else method = text.replace(/^at /, "");
    if (file && /^<[0-9a-f]*>$/i.test(file)) file = null;
    // -> "NS.Class:Method (args)" (Unity), "NS.Class.Method (args)" (exceptions), "Class.Method()" (.NET)
    const call = method.replace(/\s*\(.*$/, "");
    const cut = Math.max(call.lastIndexOf(":"), call.lastIndexOf("."));
    let owner = cut > 0 ? call.slice(0, cut) : "";
    let name = cut > 0 ? call.slice(cut + 1) : call;
    // -> coroutine / iterator body "Class+<Logic>d__2:MoveNext" reads as "Logic"
    // -> "<Logic>d__2" (iterator) and "<<Initialize>>d__0" (async) alike
    const iter = /<+([^<>]+)>+d__\d+$/.exec(owner);
    if (iter && name === "MoveNext") {
      name = iter[1];
      owner = owner.slice(0, iter.index).replace(/[+/]$/, "");
    }
    return {
      raw: text, file, line, name, owner: owner.split(/[.+/]/).pop() || "", isIter: !!iter,
      isEngine: !file || ENGINE_NS.test(call), isPackage: !!file && /^Packages\/|\/PackageCache\//.test(file),
    };
  }

  const parseStack = (stack) => (stack || "").split("\n").filter((l) => l.trim()).map(parseFrame);
  // -> origin = the first frame in your own code (Assets/), else the first frame with a source
  function originOf(FRAME) {
    const own = FRAME.findIndex((f) => !f.isEngine && !f.isPackage);
    return own >= 0 ? own : FRAME.findIndex((f) => !f.isEngine);
  }
  const stackFrames = (e) => e.frames || (e.frames = parseStack(e.stack));
  const stackOrigin = (e) => (e.origin !== undefined ? e.origin : (e.origin = originOf(stackFrames(e))));

  function firstSource(stack) {
    const FRAME = parseStack(stack);
    const f = FRAME[originOf(FRAME)];
    return f ? baseName(f.file) + ":" + f.line : "";
  }

  function makeRootNode(e) {
    return {
      name: "", kind: "root", type: e.root.type, preview: e.root.preview,
      child: e.root.hasChildren ? e.root : null, error: null, truncated: false,
      depth: 0, parent: null, e, expanded: false, children: null, loading: false, evaluated: true, sameAs: 0,
    };
  }

  function makeNode(item, parent) {
    const n = {
      name: item.name, kind: item.kind, type: item.type, preview: item.preview,
      child: item.child || null, error: item.error || null, truncated: !!item.truncated,
      depth: parent.depth + 1, parent, e: parent.e, expanded: false, children: null, loading: false,
      evaluated: !(item.kind === "getter" && item.preview === GETTER && !item.child), sameAs: 0,
    };
    computeSameAs(n);
    return n;
  }

  // A child whose handle is an ancestor's handle is the same object (handles are
  // deduped per entry on the Unity side), so the row says how far up it is.
  function computeSameAs(n) {
    n.sameAs = 0;
    if (!n.child || n.child.handle === null) return;
    let k = 1;
    for (let p = n.parent; p; p = p.parent, k++) {
      if (p.child && p.child.handle === n.child.handle) {
        n.sameAs = k;
        return;
      }
    }
  }

  function makeEntry(tab, m, recvAt) {
    const e = {
      isEntry: true, uid: ++uidSeq, tabKey: tab.key, entryId: m.entryId, session: m.session, time: m.time,
      level: m.level, label: m.label, stack: m.stack, text: m.text, thread: m.thread, root: m.root, snap: m.snap,
      recvAt, stackOpen: false, stackLines: null, search: null, node: null,
    };
    e.src = firstSource(e.stack);
    e.node = makeRootNode(e);
    return e;
  }

  function entryMessage(e) {
    if (e.text === undefined) return e.root.preview;
    const nl = e.text.indexOf("\n");
    return nl < 0 ? e.text : e.text.slice(0, nl) + " \u2026";
  }

  function searchText(e) {
    // -> the filter matches what is shown: rich-text tags removed
    if (e.search === null) e.search = (e.label + "\n" + (e.text !== undefined ? plainText(e) : e.root.preview) + "\n" + e.root.type).toLowerCase();
    return e.search;
  }

  const passes = (e) => filter.levels[e.level] && (!filter.text || searchText(e).includes(filter.text));

  function addEntry(tab, e) {
    tab.entries.push(e);
    tab.counts[e.level]++;
    if (tab.entries.length > ENTRY_CAP) dropOldest(tab, ENTRY_DROP);
    if (!tab.dirty && passes(e)) pushEntryRows(tab, tab.rows, e);
  }

  function dropOldest(tab, n) {
    const gone = tab.entries.splice(0, n);
    for (const e of gone) {
      tab.counts[e.level]--;
      tab.FAV.delete(e);
    }
    releaseEntries(tab, gone);
    tab.dirty = true;
  }

  function releaseEntries(tab, list) {
    if (!tab.connected || tab.saved) return;
    const ids = list.filter((e) => e.session === tab.session && e.root.handle !== null).map((e) => e.entryId);
    for (let i = 0; i < ids.length; i += 50000) api.send(tab.connId, { v: 1, op: "release", entries: ids.slice(i, i + 50000) });
  }

  // -- Rows ---------------------------------------------------------------------
  function pushChildren(rows, e, node) {
    const depth = node.depth + 1;
    if (node.loading) rows.push({ k: "note", e, depth, text: node.slow ? MAIN_THREAD_HINT : "loading\u2026" });
    // -> stale / saved-session refusals are information, not failures
    if (node.error) rows.push({ k: "note", e, depth, text: node.error, err: !isBenign(node.error) });
    if (!node.children) return;
    if (node.children.length === 0 && !node.error && !node.loading) rows.push({ k: "note", e, depth, text: "no members" });
    for (const c of node.children) {
      rows.push({ k: "node", e, n: c });
      if (c.expanded) pushChildren(rows, e, c);
    }
  }

  const textLines = (e) => (e.textLines || (e.textLines = (e.text || "").split("\n")));
  const isMultiLine = (e) => e.text !== undefined && e.text.indexOf("\n") >= 0;

  function pushEntryRows(tab, rows, e) {
    // -> a session change between two neighbours (Play start/stop, domain reload) gets a divider
    if (tab.lastRowSession !== null && tab.lastRowSession !== e.session) rows.push({ k: "sep", e });
    tab.lastRowSession = e.session;
    rows.push(e);
    if (e.textOpen) {
      const lines = textLines(e);
      for (let i = 1; i < lines.length; i++) rows.push({ k: "line", e, i });
    }
    if (e.stackOpen) {
      const FRAME = stackFrames(e);
      if (e.stackRaw || stackOrigin(e) < 0) {
        if (!e.stackLines) e.stackLines = e.stack.split("\n").filter((l) => l.trim());
        for (let i = 0; i < e.stackLines.length; i++) rows.push({ k: "stack", e, i });
      } else {
        for (let i = 0; i < FRAME.length; ) {
          if (!FRAME[i].isEngine) rows.push({ k: "frame", e, i: i++ });
          else {
            let j = i;
            while (j < FRAME.length && FRAME[j].isEngine) j++;
            rows.push({ k: "frames", e, from: i, to: j });
            i = j;
          }
        }
      }
    }
    if (e.node.expanded) pushChildren(rows, e, e.node);
  }

  function rebuild(tab) {
    const rows = [];
    tab.lastRowSession = null;
    for (const e of tab.entries) if (passes(e)) pushEntryRows(tab, rows, e);
    tab.rows = rows;
    tab.dirty = false;
  }

  const nodeOf = (row) => (!row ? null : row.isEntry ? row.node : row.k === "node" ? row.n : null);
  const entryOf = (row) => (!row ? null : row.isEntry ? row : row.e);

  function makeRowEl() {
    const r = el("div", "row");
    r.fav = r.appendChild(el("span", "fav"));
    r.gut = r.appendChild(el("span", "gut"));
    r.ind = r.appendChild(el("span", "ind"));
    r.dis = r.appendChild(el("span", "dis"));
    r.nm = r.appendChild(el("span", "nm"));
    r.val = r.appendChild(el("span", "val"));
    r.extra = r.appendChild(el("span", "extra"));
    r.meta = r.appendChild(el("span", "meta"));
    rowsEl.appendChild(r);
    return r;
  }

  const isBenign = (msg) => /^(stale|saved session)/.test(msg || "");

  function valueClass(n) {
    if (n.error && !isBenign(n.error)) return "val v-err";
    if (n.kind === "getter" && !n.evaluated) return "val v-getter";
    if (n.kind === "chunk" || n.kind === "statics") return "val v-dim";
    const p = n.preview;
    if (p === "null" || p === "null (destroyed)") return "val v-null";
    if (n.type === "string" || n.type === "char") return "val v-str";
    if (n.type === "bool") return "val v-bool";
    if (NUMERIC.has(n.type)) return "val v-num";
    if (!n.child && /^[A-Za-z_][\w.]*\.[A-Za-z_]\w*( \| [A-Za-z_][\w.]*\.[A-Za-z_]\w*)*$/.test(p)) return "val v-enum";
    return "val";
  }

  // Object previews ("Node {c: '#', pos: (1, 1), NEIGHBOUR: List<Node>(2)}") are split
  // into coloured tokens the way DevTools colours an object preview. Cached per text.
  const TOKEN_RE = /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(-?\b\d+(?:\.\d+)?(?:[eE][-+]?\d+)?\b)|\b(null|true|false)\b|([A-Za-z_<>][\w<>]*)(?=: )/g;
  const tokenCache = new Map();
  function previewTokens(text) {
    let toks = tokenCache.get(text);
    if (toks) return toks;
    toks = [];
    // -> Unity objects preview as "name (Namespace.Type)"
    const unity = /^([^{}]+?) \(([A-Za-z_][\w.]*)\)$/.exec(text);
    if (unity) {
      toks.push(["", unity[1] + " ("], ["t-type", unity[2]], ["", ")"]);
      tokenCache.set(text, toks);
      return toks;
    }
    let body = text;
    const head = /^([A-Za-z_][\w.]*(?:<[^{]*?>)?(?:\[[\d,]*\])*(?:\(\d+\))?)(?= \{|$|\()/.exec(text);
    if (head && !/^(null|true|false)$/.test(head[1])) {
      toks.push(["t-type", head[1]]);
      body = text.slice(head[1].length);
    }
    let last = 0;
    TOKEN_RE.lastIndex = 0;
    for (let m = TOKEN_RE.exec(body); m; m = TOKEN_RE.exec(body)) {
      if (m.index > last) toks.push(["", body.slice(last, m.index)]);
      toks.push([m[1] ? "t-str" : m[2] ? "t-num" : m[3] ? "t-kw" : "t-key", m[0]]);
      last = m.index + m[0].length;
    }
    if (last < body.length) toks.push(["", body.slice(last)]);
    if (tokenCache.size > 5000) tokenCache.clear();
    tokenCache.set(text, toks);
    return toks;
  }

  // Appends text, wrapping filter matches in <mark>.
  function appendText(parent, cls, text, mark) {
    const target = cls ? parent.appendChild(el("span", cls)) : parent;
    if (!mark) {
      target.appendChild(document.createTextNode(text));
      return;
    }
    const lower = text.toLowerCase();
    let at = 0;
    for (let i = lower.indexOf(mark); i >= 0; i = lower.indexOf(mark, at)) {
      if (i > at) target.appendChild(document.createTextNode(text.slice(at, i)));
      target.appendChild(el("mark", "", text.slice(i, i + mark.length)));
      at = i + mark.length;
    }
    if (at < text.length) target.appendChild(document.createTextNode(text.slice(at)));
  }

  // -- Unity rich text in messages ("x".colorTag("red"), "x".Tag(RichTag.bold), <b> <i> <u> <s>) --
  // Unity's named colors (Rich Text manual); anything else must be #rgb / #rgba / #rrggbb / #rrggbbaa
  const UNITY_COLORS = {
    aqua: "#00ffff", black: "#000000", blue: "#0000ff", brown: "#a52a2a", cyan: "#00ffff", darkblue: "#0000a0",
    fuchsia: "#ff00ff", green: "#008000", grey: "#808080", gray: "#808080", lightblue: "#add8e6", lime: "#00ff00",
    magenta: "#ff00ff", maroon: "#800000", navy: "#000080", olive: "#808000", orange: "#ffa500", purple: "#800080",
    red: "#ff0000", silver: "#c0c0c0", teal: "#008080", white: "#ffffff", yellow: "#ffff00",
  };
  const RICH_RE = /<(\/?)(color|b|i|u|s|size|material)(?:=([^<>]*))?>|<quad\b[^<>]*>/gi;

  function richColor(value) {
    const v = String(value || "").trim().replace(/^["']|["']$/g, "").toLowerCase();
    if (Object.prototype.hasOwnProperty.call(UNITY_COLORS, v)) return UNITY_COLORS[v];
    return /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(v) ? v : null;
  }

  // -> parsed once per entry: per line, [text, {color, b, i}] segments; open tags carry to later lines like Unity
  function richLines(e) {
    if (e.richLines) return e.richLines;
    const stack = [];
    const style = () => {
      const s = { color: null, b: false, i: false, u: false, s: false };
      for (const t of stack) if (t.tag === "color") s.color = t.color; else s[t.tag] = true;
      return s;
    };
    e.richLines = textLines(e).map((line) => {
      const segs = [];
      let last = 0;
      RICH_RE.lastIndex = 0;
      for (let m = RICH_RE.exec(line); m; m = RICH_RE.exec(line)) {
        const tag = m[2] ? m[2].toLowerCase() : "quad";
        const isClose = m[1] === "/";
        const color = tag === "color" && !isClose ? richColor(m[3]) : null;
        const openAt = isClose ? stack.map((t) => t.tag).lastIndexOf(tag) : -1;
        // -> a bad color value or an unmatched closing color / b / i stays visible text, as in Unity
        if ((tag === "color" && !isClose && !color) || (isClose && tag !== "size" && tag !== "material" && tag !== "quad" && openAt < 0)) continue;
        if (m.index > last) segs.push([line.slice(last, m.index), style()]);
        last = m.index + m[0].length;
        // -> size / material / quad are dropped: rows keep one height (the list is virtualized)
        if (tag === "size" || tag === "material" || tag === "quad") continue;
        if (isClose) stack.splice(openAt, 1);
        else stack.push({ tag, color });
      }
      if (last < line.length) segs.push([line.slice(last), style()]);
      return segs;
    });
    return e.richLines;
  }

  const hasRich = (e) => e.text !== undefined && (e.isRich !== undefined ? e.isRich
    : (e.isRich = e.text.indexOf("<") >= 0 && richLines(e).some((segs, i) => segs.length !== 1 || segs[0][0] !== textLines(e)[i])));
  const plainText = (e) => (hasRich(e) ? richLines(e).map((segs) => segs.map((s) => s[0]).join("")).join("\n") : e.text);

  function appendRich(parent, segs, mark) {
    for (const [text, st] of segs) {
      if (!st.color && !st.b && !st.i && !st.u && !st.s) {
        appendText(parent, "", text, mark);
        continue;
      }
      const span = parent.appendChild(el("span", "rt" + (st.b ? " rt-b" : "") + (st.i ? " rt-i" : "")));
      if (st.color) span.style.color = st.color;
      // -> <u> and <s> can be on together: one text-decoration-line with both values
      if (st.u || st.s) span.style.textDecorationLine = [st.u ? "underline" : "", st.s ? "line-through" : ""].join(" ").trim();
      appendText(span, "", text, mark);
    }
  }

  function fillTokens(span, text, mark) {
    span.textContent = "";
    for (const [cls, part] of previewTokens(text)) appendText(span, cls, cls === "t-type" ? part.replace(/([(\[])(\d{4,})(?=[)\]])/g, (m, open, d) => open + groupDigits(d)) : part, mark);
  }

  function setMeta(r, parts) {
    r.meta.textContent = "";
    for (const [cls, text, title] of parts) {
      const s = r.meta.appendChild(el("span", cls, text));
      if (title) s.title = title;
    }
  }

  function resetCells(r, depthPx) {
    r.gut.textContent = "";
    r.ind.style.width = depthPx + "px";
    r.dis.textContent = "";
    r.nm.className = "nm";
    r.nm.textContent = "";
    r.val.className = "val";
    r.val.textContent = "";
  }

  function fillRow(r, row, idx, tab) {
    const e = entryOf(row);
    const live = isLive(tab, e);
    let cls = "row";
    r.fav.textContent = "";
    r.fav.className = "fav";
    r.fav.title = "";
    r.title = "";
    if (e.level !== "log" && row.k !== "sep") cls += " lv-" + e.level;
    if (!live && !tab.saved && row.k !== "sep") cls += " stale";
    if (row === selectedRow) cls += " sel";
    r.dataset.idx = idx;
    r.extra.textContent = "";
    r.val.title = "";
    const mark = filter.text;
    if (row.isEntry) {
      cls += " entry";
      resetCells(r, 0);
      const multi = isMultiLine(e);
      r.dis.textContent = e.node.child ? (e.node.expanded ? TRI_DOWN : TRI_RIGHT) : multi ? (e.textOpen ? TRI_DOWN : TRI_RIGHT) : "";
      r.nm.className = "nm lbl";
      if (e.label && !e.label.startsWith("Debug.")) appendText(r.nm, "", e.label, mark);
      if (e.text !== undefined && hasRich(e)) {
        appendRich(r.val, richLines(e)[0], mark);
        if (!e.textOpen && isMultiLine(e)) appendText(r.val, "", " \u2026", mark);
      } else if (e.text !== undefined) appendText(r.val, "", e.textOpen ? textLines(e)[0] : entryMessage(e), mark);
      else fillTokens(r.val, e.root.preview, mark);
      if (!live && !tab.saved && e.node.child) r.extra.appendChild(el("span", "tag", "stale"));
      // -> LogSnapshot rows hold copies taken at log time: expanding shows that instant, not now
      if (e.snap) r.extra.appendChild(el("span", "tag", "snapshot")).title = e.snap + " -- values as they were when logged";
      // -> the left column: a faint outline star on hover / selection, a filled one when favourited
      const isFav = tab.FAV.has(e);
      if (isFav) cls += " faved";
      r.fav.textContent = isFav ? "\u2605" : "\u2606";
      // -> "star", not "btn": .btn is the global dialog-button style (padding + bevel)
      r.fav.className = "fav star" + (isFav ? " on" : "");
      r.fav.title = isFav ? "Remove favourite (Shift+F)" : "Favourite (Shift+F) -- F2 jumps between favourites";
      const parts = [];
      if (e.root.unity && live) parts.push(["ping", "ping", "Select in the Unity Editor"]);
      const isMirror = e.label.startsWith("Debug.");
      const chip = isMirror ? (e.label in MIRROR_CHIP ? MIRROR_CHIP[e.label] : e.label.slice(6, 12).toLowerCase()) : "";
      if (chip) parts.push(["origin", chip, "Mirrored from Unity's console: " + e.label]);
      if (e.src) parts.push(["src", e.src, e.stackOpen ? "Hide stack trace" : "Show stack trace"]);
      const time = formatTime(e.time);
      const timeTip = "thread " + e.thread + (isMirror ? "  \u00B7  mirrored from Unity's " + e.label : "");
      parts.push(["time", time.slice(0, 8), timeTip], ["ms", time.slice(8), timeTip]);
      setMeta(r, parts);
    } else if (row.k === "node") {
      const n = row.n;
      cls += " kid";
      resetCells(r, n.depth * INDENT);
      r.dis.textContent = n.child && n.child.hasChildren ? (n.expanded ? TRI_DOWN : TRI_RIGHT) : "";
      r.nm.className = "nm " + n.kind;
      const bare = n.kind === "chunk" || n.kind === "statics";
      r.nm.textContent = n.kind === "chunk" ? groupDigits(n.name) : bare ? n.name : n.name + ": ";
      r.val.className = valueClass(n);
      if (!bare) {
        if (r.val.className === "val") fillTokens(r.val, n.preview, "");
        else r.val.textContent = n.preview;
      }
      if (n.kind === "getter") r.nm.title = n.evaluated ? "property getter (already run)" : "";
      if (n.kind === "getter" && !n.evaluated) r.val.title = "Run this property getter in Unity";
      if (n.sameAs) {
        const s = r.extra.appendChild(el("span", "same", "same as \u2191" + n.sameAs));
        s.title = "This is the object " + n.sameAs + " level" + (n.sameAs > 1 ? "s" : "") + " up -- click to jump there";
      } else if (n.truncated) r.extra.appendChild(el("span", "", "capped at 10,000"));
      // -> the type only when the preview does not already say it; primitives show it on hover
      const isPrim = NUMERIC.has(n.type) || n.type === "string" || n.type === "bool" || n.type === "char";
      if (n.type && !bare && n.evaluated && !n.error && !n.preview.startsWith(n.type.replace(/\[.*$/, ""))) r.extra.appendChild(el("span", isPrim ? "ty prim" : "ty", n.type));
      setMeta(r, n.child && n.child.unity && live ? [["ping", "ping", "Select in the Unity Editor"]] : []);
    } else if (row.k === "stack") {
      cls += " stack";
      resetCells(r, INDENT);
      const line = e.stackLines[row.i];
      const at = line.lastIndexOf(" (at ");
      r.nm.className = "nm frame";
      r.nm.textContent = at >= 0 ? line.slice(0, at) : line;
      if (at >= 0) {
        r.val.className = "val loc";
        r.val.textContent = line.slice(at);
      }
      setMeta(r, []);
    } else if (row.k === "frame") {
      cls += " stack";
      resetCells(r, INDENT);
      const f = stackFrames(e)[row.i];
      const slash = f.file.lastIndexOf("/");
      r.nm.className = "nm fpath";
      if (slash >= 0) r.nm.appendChild(el("span", "fdir", f.file.slice(0, slash + 1)));
      r.nm.appendChild(el("span", "ffile", f.file.slice(slash + 1)));
      r.nm.appendChild(el("span", "fline", ":" + f.line));
      r.val.className = "val fcall";
      r.val.appendChild(el("span", "fmeth", f.name + "()" + (f.isIter ? " coroutine" : "")));
      if (f.owner) r.val.appendChild(el("span", "fowner", "  " + f.owner));
      if (row.i === stackOrigin(e)) r.extra.appendChild(el("span", "tag origin", "origin")).title = "First frame in your code: where it happened";
      if (f.isPackage) cls += " pkg";
      r.title = "Click: copy " + framePath(tab, f) + ":" + f.line;
      setMeta(r, []);
    } else if (row.k === "frames") {
      cls += " stack";
      resetCells(r, INDENT);
      const GROUP = stackFrames(e).slice(row.from, row.to);
      const names = GROUP.slice(0, 2).map((f) => (f.owner ? f.owner + "." : "") + f.name).join(", ") + (GROUP.length > 2 ? ", ..." : "");
      r.val.className = "val fgroup";
      r.val.textContent = "\u22ef " + GROUP.length + " Unity / engine frame" + (GROUP.length > 1 ? "s" : "") + " (" + names + ") \u2014 click for the raw stack trace";
      setMeta(r, []);
    } else if (row.k === "line") {
      cls += " line";
      resetCells(r, 0);
      if (hasRich(e)) appendRich(r.val, richLines(e)[row.i], mark);
      else appendText(r.val, "", textLines(e)[row.i], mark);
      setMeta(r, []);
    } else if (row.k === "sep") {
      cls += " sep";
      resetCells(r, 0);
      r.val.appendChild(document.createTextNode("new Unity session "));
      r.val.appendChild(el("b", "", (e.session || "").slice(0, 8)));
      r.val.appendChild(document.createTextNode("  \u00B7  rows above are read-only  \u00B7  " + formatTime(e.time) + "  \u00B7  Play start / stop or domain reload"));
      setMeta(r, []);
    } else {
      cls += " kid note" + (row.err ? " err" : "");
      resetCells(r, row.depth * INDENT);
      r.val.textContent = row.text;
      setMeta(r, []);
    }
    r.className = cls;
  }

  function formatTime(ms) {
    const d = new Date(ms);
    const p = (n, w) => String(n).padStart(w || 2, "0");
    return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds()) + "." + p(d.getMilliseconds(), 3);
  }

  // Every scroll the app makes itself goes through here (clamped, no-op when unchanged).
  function setScrollTop(value) {
    const max = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    const v = Math.max(0, Math.min(max, Math.round(value)));
    if (Math.abs(viewport.scrollTop - v) < 1) return;
    viewport.scrollTop = v;
  }

  function render() {
    renderQueued = false;
    const tab = activeTab();
    emptyEl.hidden = tabs.size > 0;
    if (tab && tab.dirty) rebuild(tab);
    const rows = tab ? tab.rows : [];
    spacer.style.height = rows.length * ROW_H + "px";
    if (tab && tab.follow) setScrollTop(rows.length * ROW_H);
    const first = Math.max(0, Math.floor(viewport.scrollTop / ROW_H) - 4);
    const need = Math.ceil(viewport.clientHeight / ROW_H) + 8;
    while (pool.length < need) pool.push(makeRowEl());
    for (let i = 0; i < pool.length; i++) {
      const r = pool[i];
      const idx = first + i;
      if (i >= need || idx >= rows.length) {
        r.style.display = "none";
        continue;
      }
      r.style.display = "";
      r.style.transform = "translateY(" + idx * ROW_H + "px)";
      fillRow(r, rows[idx], idx, tab);
    }
    refreshStatus();
  }

  // -- Requests to Unity ------------------------------------------------------------
  const REPLY_OP = { getProps: "props", invoke: "props", ping: "ack", copy: "copied", stats: "stats", call: "called", commands: "commandList" };

  function request(tab, body) {
    if (!tab || !tab.connected) return Promise.reject(new Error("Unity is not connected"));
    const reqId = ++reqSeq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(reqId);
        reject(new Error("Unity did not answer within 120 s -- its main thread is not running (paused, at a breakpoint, or unfocused with Run In Background off)"));
        scheduleRender();
      }, REQUEST_TIMEOUT_MS);
      pending.set(reqId, { resolve, reject, timer, tabKey: tab.key, connId: tab.connId, expect: REPLY_OP[body.op] });
      api.send(tab.connId, Object.assign({ v: 1, reqId }, body)).then((r) => {
        if (r.ok) return;
        clearTimeout(timer);
        pending.delete(reqId);
        reject(new Error(r.error || "send failed"));
      });
    });
  }

  function failPending(tabKey) {
    for (const [reqId, p] of pending) {
      if (p.tabKey !== tabKey) continue;
      clearTimeout(p.timer);
      pending.delete(reqId);
      p.reject(new Error("Unity disconnected"));
    }
  }

  function resolveReply(connId, msg) {
    const p = pending.get(msg.reqId);
    if (!p || p.connId !== connId || p.expect !== msg.op) return;
    clearTimeout(p.timer);
    pending.delete(msg.reqId);
    p.resolve(msg);
  }

  // -- Tree actions -------------------------------------------------------------------
  function tabOfEntry(e) {
    return tabs.get(e.tabKey);
  }

  // An expand or collapse the user asked for must not move the row they clicked: Follow would
  // re-pin the bottom and push everything above upward, so any tree edit pauses it (End resumes).
  function holdPosition(tab) {
    if (tab && tab.follow && tab.key === activeKey) setFollow(false);
  }

  // eg: collapseDeep(node) closes node and every expanded row beneath it.
  function collapseDeep(n) {
    const walk = (x) => {
      x.expanded = false;
      if (x.children) x.children.forEach(walk);
    };
    holdPosition(tabOfEntry(n.e));
    walk(n);
    markDirty(tabOfEntry(n.e));
  }

  function toggleNode(n) {
    const tab = tabOfEntry(n.e);
    holdPosition(tab);
    if (!n.child || !n.child.hasChildren) return Promise.resolve(n);
    if (n.expanded) {
      n.expanded = false;
      markDirty(tab);
      return Promise.resolve(n);
    }
    n.expanded = true;
    if (n.children && !(n.error && isLive(tab, n.e))) {
      markDirty(tab);
      return Promise.resolve(n);
    }
    if (!isLive(tab, n.e)) {
      n.error = tab.saved ? "saved session: only rows that were expanded before saving are available" : "stale: that Unity session has ended, so this object can no longer be expanded";
      n.children = n.children || [];
      markDirty(tab);
      return Promise.resolve(n);
    }
    n.error = null;
    n.loading = true;
    n.slow = false;
    // -> plain C# objects answer at once from Unity's socket thread; only a main-thread wait gets slow
    setTimeout(() => {
      if (!n.loading) return;
      n.slow = true;
      markDirty(tab);
    }, SLOW_HINT_MS);
    markDirty(tab);
    return request(tab, { op: "getProps", handle: n.child.handle }).then(
      (reply) => {
        n.loading = false;
        n.children = reply.items.map((item) => makeNode(item, n));
        if (reply.error) n.error = reply.error;
        else if (reply.total > reply.items.length) n.error = reply.total - reply.items.length + " more rows not shown";
        markDirty(tab);
        return n;
      },
      (err) => {
        n.loading = false;
        n.children = [];
        n.error = err.message;
        markDirty(tab);
        return n;
      }
    );
  }

  function invokeGetter(n) {
    const tab = tabOfEntry(n.e);
    holdPosition(tab);
    if (n.evaluated || !n.parent || !n.parent.child) return Promise.resolve(n);
    if (!isLive(tab, n.e)) {
      toast("Stale entry: that Unity session has ended", true);
      return Promise.resolve(n);
    }
    n.preview = "\u2026";
    markDirty(tab);
    return request(tab, { op: "invoke", handle: n.parent.child.handle, member: n.name }).then(
      (reply) => {
        const item = reply.items[0];
        if (reply.error || !item) {
          n.preview = reply.error || "no result";
          n.error = n.preview;
        } else {
          Object.assign(n, { type: item.type, preview: item.preview, child: item.child || null, error: item.error || null, truncated: !!item.truncated });
          computeSameAs(n);
        }
        n.evaluated = true;
        markDirty(tab);
        return n;
      },
      (err) => {
        n.preview = GETTER;
        toast(err.message, true);
        markDirty(tab);
        return n;
      }
    );
  }

  // -> absolute path: Unity frames are project-relative ("Assets/..."); the tab knows the project root
  function framePath(tab, f) {
    if (/^([A-Za-z]:)?\//.test(f.file) || !tab || !tab.project) return f.file;
    return tab.project.replace(/\/+$/, "") + "/" + f.file;
  }

  function copyFrameLocation(e, i) {
    const f = stackFrames(e)[i];
    if (!f || !f.file) return;
    const where = framePath(tabOfEntry(e), f) + ":" + f.line;
    api.copyText(where).then(() => toast("Copied " + where));
  }

  function toggleRawStack(e) {
    if (!e.stack) return;
    holdPosition(tabOfEntry(e));
    e.stackRaw = !e.stackRaw;
    e.stackOpen = true;
    markDirty(tabOfEntry(e));
  }

  function toggleStack(e) {
    if (!e.stack) return;
    holdPosition(tabOfEntry(e));
    e.stackOpen = !e.stackOpen;
    markDirty(tabOfEntry(e));
  }

  function pingNode(n) {
    const tab = tabOfEntry(n.e);
    if (!n.child || !isLive(tab, n.e)) return Promise.resolve(null);
    return request(tab, { op: "ping", handle: n.child.handle }).then(
      (ack) => {
        toast(ack.ok ? "Unity: " + ack.message : "Ping failed: " + ack.message, !ack.ok);
        return ack;
      },
      (err) => {
        toast(err.message, true);
        return null;
      }
    );
  }

  function localCopy(n) {
    const walk = (x, depth) => {
      if (!x.children || depth > 6) return x.preview;
      const out = {};
      for (const c of x.children) out[c.name] = walk(c, depth + 1);
      return out;
    };
    return typeof walk(n, 0) === "string" ? n.preview : JSON.stringify(walk(n, 0), null, 2);
  }

  function copyNode(n) {
    const tab = tabOfEntry(n.e);
    const done = (text, how) =>
      api.copyText(text).then(() => {
        toast("Copied " + how);
        return text;
      });
    if (n.child && n.child.handle !== null && isLive(tab, n.e)) {
      return request(tab, { op: "copy", handle: n.child.handle, depth: 3 }).then(
        (reply) => done(reply.text, "value (3 levels, fields only)"),
        (err) => {
          toast(err.message, true);
          return null;
        }
      );
    }
    if (n.kind === "root" && n.e.text !== undefined) return done(n.e.text, "message");
    return done(localCopy(n), n.children ? "expanded rows" : "preview");
  }

  // -- Copy value (full depth): Unity streams copyProgress + copyChunk, we join and copy ----
  // Every object is written once; repeats are {"$ref": n} (see FullCopyBuilder), so even the
  // day-06 grid stays linear. One job at a time; Cancel tells Unity to stop.
  const COPY_STALL_MS = 60000;
  const fullCopies = new Map();
  const copyBox = $("copy-progress");

  function renderCopyBox(job) {
    copyBox.hidden = !job;
    if (!job) return;
    const label = copyBox.querySelector(".cp-label");
    const fill = copyBox.querySelector(".cp-fill");
    const fmt = (n) => n.toLocaleString("en-US");
    copyBox.classList.toggle("scanning", job.phase === "scan");
    if (job.phase === "scan") {
      label.textContent = "Copy full value: scanning " + fmt(job.done) + " objects...";
      fill.style.width = "";
    } else if (job.phase === "write") {
      label.textContent = "Copy full value: writing " + fmt(job.done) + " / " + fmt(job.total) + " objects";
      fill.style.width = (job.total ? Math.min(100, (100 * job.done) / job.total) : 0) + "%";
    } else {
      label.textContent = "Copy full value: receiving " + fmt(Math.round(job.received / 1024)) + " / " + fmt(Math.round(job.chars / 1024)) + " KB";
      fill.style.width = (job.chars ? Math.min(100, (100 * job.received) / job.chars) : 0) + "%";
    }
  }

  function finishFullCopy(job, result) {
    if (!fullCopies.has(job.reqId)) return;
    fullCopies.delete(job.reqId);
    clearTimeout(job.stall);
    renderCopyBox(fullCopies.values().next().value || null);
    job.resolve(result);
  }

  function armStall(job) {
    clearTimeout(job.stall);
    job.stall = setTimeout(() => {
      toast("Copy full value: Unity stopped answering", true);
      finishFullCopy(job, { ok: false, note: "stalled" });
    }, COPY_STALL_MS);
  }

  function copyFullNode(n) {
    const tab = tabOfEntry(n.e);
    if (!n.child || n.child.handle === null) return copyNode(n);
    if (!isLive(tab, n.e) || !tab.connected) {
      toast("Full depth needs the live Unity session", true);
      return Promise.resolve({ ok: false, note: "stale" });
    }
    if (fullCopies.size) {
      toast("A full copy is already running", true);
      return Promise.resolve({ ok: false, note: "busy" });
    }
    const reqId = ++reqSeq;
    return new Promise((resolve) => {
      const job = { reqId, tab, connId: tab.connId, parts: [], phase: "scan", done: 0, total: 0, received: 0, chars: 0, resolve, stall: null };
      fullCopies.set(reqId, job);
      armStall(job);
      renderCopyBox(job);
      api.send(tab.connId, { v: 1, op: "copyFull", reqId, handle: n.child.handle }).then((r) => {
        if (!r.ok) finishFullCopy(job, { ok: false, note: "send failed: " + r.error });
      });
    });
  }

  function cancelFullCopy() {
    for (const job of fullCopies.values()) {
      if (job.tab.connected) api.send(job.connId, { v: 1, op: "copyCancel", reqId: job.reqId });
      toast("Copy full value cancelled");
      finishFullCopy(job, { ok: false, note: "cancelled" });
    }
  }
  $("cp-cancel").addEventListener("click", cancelFullCopy);

  function handleCopyStream(connId, msg) {
    const job = fullCopies.get(msg.reqId);
    if (!job || job.connId !== connId) return;
    armStall(job);
    if (msg.op === "copyProgress") {
      Object.assign(job, { phase: msg.phase, done: msg.done, total: msg.total });
      renderCopyBox(job);
      return;
    }
    job.parts[msg.seq] = msg.text;
    job.received += msg.text.length;
    job.chars = msg.chars;
    job.phase = "send";
    renderCopyBox(job);
    if (!msg.last) return;
    if (msg.note === "cancelled" || msg.note.startsWith("failed") || msg.note === "handle released") {
      toast("Copy full value: " + msg.note, msg.note !== "cancelled");
      finishFullCopy(job, { ok: false, note: msg.note });
      return;
    }
    const text = job.parts.join("");
    api.copyText(text).then((copied) => {
      const size = text.length >= 1024 * 1024 ? (text.length / (1024 * 1024)).toFixed(1) + " MB" : Math.max(1, Math.round(text.length / 1024)) + " KB";
      toast(copied ? "Copied full value: " + msg.objects.toLocaleString("en-US") + " objects, " + size + (msg.note === "complete" ? "" : " (" + msg.note + ")") : "Too large for the clipboard", !copied);
      finishFullCopy(job, { ok: copied, note: msg.note, chars: text.length, objects: msg.objects, text });
    });
  }

  // -- Incoming batches -----------------------------------------------------------------
  function tabForHello(connId, h) {
    const sub = h.isEditor ? "Editor" : h.platform;
    let key = h.project + "|" + sub;
    let tab = tabs.get(key);
    // -> a second live process of the same project (two Editors, or a helper process) gets its own
    //    tab; taking over the first one turned that Editor's new logs stale
    if (tab && tab.connected && tab.connId !== connId && tab.pid && h.pid && tab.pid !== h.pid) {
      key += "|" + h.pid;
      tab = tabs.get(key);
      if (!tab) {
        tab = makeTab(key, baseName(h.project), sub + " " + h.pid);
        tabs.set(key, tab);
      }
    }
    if (!tab) {
      tab = makeTab(key, baseName(h.project), sub);
      tabs.set(key, tab);
    }
    Object.assign(tab, { project: h.project, platform: h.platform, isEditor: h.isEditor, unityVersion: h.unityVersion, pid: h.pid || 0, isPlaying: h.isPlaying === true, isDisabled: h.disabled === true, connId, connected: true });
    if (tab.session !== h.session) {
      tab.session = h.session;
      tab.dirty = true;
    }
    connTab.set(connId, key);
    // -> every hello: a domain reload resets Unity's mirror flag to on
    api.send(connId, { v: 1, op: "mirror", enabled: mirrorBox.checked });
    if (!activeKey) activate(key);
    // -> the command list can change with every domain reload: fetch it per hello
    setTimeout(() => refreshCommands(tab), 0);
    return tab;
  }

  function handleMsg(connId, msg, recvAt) {
    if (msg.op === "copyProgress" || msg.op === "copyChunk") {
      handleCopyStream(connId, msg);
      return;
    }
    if (msg.op === "hello") {
      tabForHello(connId, msg);
      return;
    }
    if (msg.op === "log") {
      let tab = tabs.get(connTab.get(connId));
      if (!tab) tab = tabForHello(connId, { project: "unknown", platform: "?", isEditor: false, unityVersion: "?", session: msg.session });
      addEntry(tab, makeEntry(tab, msg, recvAt));
      return;
    }
    resolveReply(connId, msg);
  }

  api.onBatch((batch) => {
    const recvAt = Date.now();
    for (const ev of batch) {
      if (ev.t === "msg") {
        handleMsg(ev.connId, ev.msg, recvAt);
        if (ev.msg.op === "log") {
          const tab = tabs.get(connTab.get(ev.connId));
          if (tab) noteRate(tab, recvAt);
        }
      }
      else if (ev.t === "server") serverStatus = ev.status;
      else if (ev.t === "invalid") {
        invalidCount++;
        lastInvalid = ev.reason;
      } else if (ev.t === "close") {
        const key = connTab.get(ev.connId);
        connTab.delete(ev.connId);
        const tab = tabs.get(key);
        if (tab && tab.connId === ev.connId) {
          tab.connected = false;
          tab.connId = null;
          failPending(key);
          for (const job of [...fullCopies.values()]) if (job.connId === ev.connId) finishFullCopy(job, { ok: false, note: "Unity disconnected" });
          tab.dirty = true;
        }
      }
    }
    refreshChrome();
    scheduleRender();
  });

  // -- Chrome: tabs, toolbar, status ---------------------------------------------------
  function activate(key) {
    const prev = activeTab();
    if (prev) prev.scrollTop = viewport.scrollTop;
    activeKey = key;
    selectedRow = null;
    toasts.className = "";
    const tab = activeTab();
    if (tab) {
      tab.dirty = true;
      rebuild(tab);
      spacer.style.height = tab.rows.length * ROW_H + "px";
      setScrollTop(tab.follow ? tab.rows.length * ROW_H : tab.scrollTop);
    }
    refreshChrome();
    scheduleRender();
  }

  function closeTab(key) {
    const tab = tabs.get(key);
    if (!tab || tab.connected) return;
    tabs.delete(key);
    if (activeKey === key) activeKey = tabs.size ? tabs.keys().next().value : null;
    if (activeKey) activate(activeKey);
    else {
      refreshChrome();
      scheduleRender();
    }
  }

  function refreshChrome() {
    tabsEl.textContent = "";
    for (const tab of tabs.values()) {
      const t = el("div", "tab" + (tab.key === activeKey ? " active" : ""));
      t.setAttribute("role", "tab");
      t.title = tab.saved ? "Saved session (read-only)" : tab.project + "\nUnity " + tab.unityVersion + (tab.connected ? "\nconnected" : "\ndisconnected");
      t.appendChild(el("span", "dot" + (tab.saved ? " saved" : tab.connected ? " on" : "")));
      t.appendChild(el("span", "title", tab.title));
      t.appendChild(el("span", "sub", tab.sub));
      if (!tab.saved) t.appendChild(el("span", "kind", tab.isEditor ? "E" : "P")).title = tab.sub;
      if (tab.connected && tab.isDisabled) t.appendChild(el("span", "off-tag", "disabled")).title = "CCON.Disable() was called in this Unity process";
      if (tab.counts.error > 0) t.appendChild(el("span", "badge", tab.counts.error.toLocaleString("en-US"))).title = tab.counts.error.toLocaleString("en-US") + " error" + (tab.counts.error > 1 ? "s" : "") + " in this tab";
      if (!tab.connected) {
        const x = t.appendChild(el("span", "x"));
        x.title = "Close tab";
        x.addEventListener("click", (ev) => {
          ev.stopPropagation();
          closeTab(tab.key);
        });
      }
      t.addEventListener("click", () => activate(tab.key));
      tabsEl.appendChild(t);
    }
    const pill = $("server-pill");
    const anyLive = [...tabs.values()].some((t) => t.connected && !t.saved);
    pill.className = serverStatus.listening ? "on" + (anyLive ? "" : " idle") : serverStatus.error ? "bad" : "";
    const serverText = $("server-text");
    serverText.textContent = "";
    if (serverStatus.listening) {
      serverText.appendChild(el("span", "host", serverStatus.host + ":"));
      serverText.appendChild(document.createTextNode(String(serverStatus.port)));
    } else serverText.textContent = serverStatus.error
      ? "port " + serverStatus.port + ": " + serverStatus.error
      : "starting";
    pill.title = serverStatus.listening ? (anyLive ? "Listening on loopback; Unity is connected" : "Listening on loopback; no Unity connected yet") : "Not listening \u2014 change the port in Settings";
    $("empty-endpoint").textContent = serverStatus.host + ":" + (serverStatus.port || "...");
    const tab = activeTab();
    const counts = tab ? tab.counts : { log: 0, warn: 0, error: 0 };
    for (const level of ["log", "warn", "error"]) {
      const b = $("count-" + level);
      b.textContent = counts[level].toLocaleString("en-US");
      b.classList.toggle("zero", counts[level] === 0);
    }
    followBtn.classList.toggle("on", !!tab && tab.follow);
    $("fav-count").textContent = tab ? tab.FAV.size : 0;
    $("btn-fav").classList.toggle("on", !!tab && tab.FAV.size > 0);
    const note = $("disabled-note");
    note.hidden = !(tab && tab.connected && tab.isDisabled);
    if (!note.hidden) note.textContent = "CCON Is Disabled -- " + baseName(tab.project) + " ignores CCON.Log / Warn / Error / LogSnapshot and the Debug.Log mirror until CCON.Enable()";
    document.body.classList.toggle("no-tab", !tab);
    document.body.classList.toggle("saved-tab", !!tab && tab.saved);
    refreshHint();
    $("btn-save-label").textContent = tab && tab.saved ? "Save copy" : "Save";
    $("filter-clear").hidden = !filterEl.value;
    fitChrome();
  }

  // -- Narrow windows: the toolbar folds its labels away one step at a time (f1..f8 in
  //    index.html), only while the row does not fit or the filter is squeezed; the tab strip
  //    fades at its edge when tabs are hidden. Layout is read only when a width can change.
  const toolbarEl = $("toolbar");
  const filterWrap = toolbarEl.querySelector(".filter-wrap");
  const TOOLBAR_FOLDS = 8;
  const FILTER_COMFORT_PX = 200;
  let fitKey = "";
  function fitChrome(force) {
    const key = window.innerWidth + "|" + tabs.size + "|" + ["count-log", "count-warn", "count-error", "fav-count", "btn-save-label"].map((id) => $(id).textContent.length).join(",");
    if (!force && key === fitKey) return;
    fitKey = key;
    for (let k = 1; k <= TOOLBAR_FOLDS; k++) toolbarEl.classList.remove("f" + k);
    for (let k = 1; k <= TOOLBAR_FOLDS; k++) {
      if (toolbarEl.scrollWidth <= toolbarEl.clientWidth && filterWrap.getBoundingClientRect().width >= FILTER_COMFORT_PX) break;
      toolbarEl.classList.add("f" + k);
    }
    tabsEl.classList.toggle("overflow", tabsEl.scrollWidth > tabsEl.clientWidth + 1);
    fitPlaceholder();
  }

  // -> the filter hint is the longest one that fits whole: a hint cut mid-glyph read as a typo
  const FILTER_HINTS = ["Filter label, value, type  (Ctrl+F)", "Filter label, value, type", "Filter  (Ctrl+F)", "Filter"];
  const measureCtx = document.createElement("canvas").getContext("2d");
  function fitPlaceholder() {
    const cs = getComputedStyle(filterEl);
    measureCtx.font = cs.font;
    const room = filterEl.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    filterEl.placeholder = FILTER_HINTS.find((h) => measureCtx.measureText(h).width <= room) || "";
  }

  // Entries per second over the last 3 s, per tab.
  function noteRate(tab, now) {
    const w = tab.rateWindow;
    if (w.length && now - w[w.length - 1][0] < 250) w[w.length - 1][1]++;
    else w.push([now, 1]);
    while (w.length && now - w[0][0] > 3000) w.shift();
  }

  function rateOf(tab) {
    const now = Date.now();
    let n = 0;
    for (const [t, c] of tab.rateWindow) if (now - t <= 3000) n += c;
    return Math.round(n / 3);
  }

  function selectedPath() {
    const n = nodeOf(selectedRow);
    if (!n || n.kind === "root") return "";
    const names = [];
    for (let p = n; p && p.kind !== "root"; p = p.parent) names.unshift(p.name);
    return (n.e.label || "entry") + " > " + names.join(" > ");
  }

  function seg(parent, text, cls, title) {
    const s = parent.appendChild(el("span", "seg" + (cls ? " " + cls : ""), text));
    if (title) s.title = title;
    return s;
  }

  function refreshStatus() {
    const tab = activeTab();
    const left = $("status-left");
    const right = $("status-right");
    left.textContent = "";
    right.textContent = "";
    if (zoomLevel) seg(right, "zoom " + zoomPercent() + "%", "zoom", "Page zoom (Ctrl+wheel, Ctrl+= / Ctrl+-). Click or Ctrl+0: back to 100%");
    if (!tab) {
      seg(left, "No Unity instance yet");
      return;
    }
    const state = tab.saved ? "read-only" : tab.connected ? "connected" : "disconnected";
    seg(left, "\u25CF " + state, tab.connected ? "on" : tab.saved ? "" : "bad");
    seg(left, tab.saved ? "saved session " + tab.sub.replace(/^saved /, "") : tab.title + " \u00B7 " + tab.sub, "inst");
    if (tab.unityVersion) seg(left, "Unity " + tab.unityVersion, "ver");
    if (tab.session) seg(left, "session " + tab.session.slice(0, 8), "sess", "Entries of older sessions are stale: readable, not expandable");
    const path = selectedPath();
    if (path) seg(left, path, "path", path);
    const isFiltered = filter.text || !filter.levels.log || !filter.levels.warn || !filter.levels.error;
    if (pending.size) seg(right, "waiting for Unity (" + pending.size + ")", "busy");
    if (invalidCount) seg(right, invalidCount + " invalid line" + (invalidCount > 1 ? "s" : "") + " ignored", "bad", lastInvalid ? "Last ignored line: " + lastInvalid : "");
    const rate = rateOf(tab);
    if (rate > 0) seg(right, rate.toLocaleString("en-US") + "/s");
    const shown = isFiltered ? countShown(tab) : tab.entries.length;
    seg(right, (shown < tab.entries.length ? shown.toLocaleString("en-US") + " of " : "") + tab.entries.length.toLocaleString("en-US") + " entries");
    seg(right, tab.follow ? "following" : "paused", tab.follow ? "on" : "", "Follow keeps the newest entry in view (End)");
  }

  setInterval(() => {
    const tab = activeTab();
    if (tab && tab.rateWindow.length) {
      noteRate(tab, Date.now());
      tab.rateWindow[tab.rateWindow.length - 1][1]--;
      refreshStatus();
    }
  }, 1000);

  // -> tab.rows is either replaced (rebuild) or appended to in place (addEntry): a new array is
  //    counted from scratch, a grown one only over its new tail (the old identity-only cache froze
  //    "N of M entries" at whatever the array held when it was built, e.g. "0 of 81")
  function countShown(tab) {
    if (tab.shownCacheRows !== tab.rows) {
      tab.shownCacheRows = tab.rows;
      tab.shownCache = 0;
      tab.shownCacheLen = 0;
    }
    for (let i = tab.shownCacheLen; i < tab.rows.length; i++) if (tab.rows[i].isEntry) tab.shownCache++;
    tab.shownCacheLen = tab.rows.length;
    return tab.shownCache;
  }

  // -- Toasts, popover, context menu --------------------------------------------------
  // One transient message at a time, in the status bar, so it never covers a row.
  let toastTimer = null;
  function toast(text, bad) {
    toasts.textContent = text;
    toasts.className = "show" + (bad ? " bad" : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toasts.className = "";
    }, 2500);
  }

  function hideFloating() {
    popover.hidden = true;
    menu.hidden = true;
    for (const id of ["btn-settings", "btn-load"]) $(id).classList.remove("open");
    document.body.classList.remove("menu-open");
  }

  function placeFloating(box, x, y) {
    box.hidden = false;
    document.body.classList.add("menu-open");
    const w = box.offsetWidth;
    const h = box.offsetHeight;
    box.style.left = Math.max(6, Math.min(x, window.innerWidth - w - 6)) + "px";
    box.style.top = Math.max(6, Math.min(y, window.innerHeight - h - 6)) + "px";
  }

  function addMenuItem(parent, label, key, onClick, enabled) {
    const mi = parent.appendChild(el("div", "mi" + (enabled === false ? " off" : "")));
    mi.appendChild(el("span", "", label));
    if (key) mi.appendChild(el("span", "k", key));
    mi.addEventListener("click", () => {
      hideFloating();
      onClick();
    });
  }

  function openRowMenu(row, x, y) {
    const n = nodeOf(row);
    const e = entryOf(row);
    const tab = tabOfEntry(e);
    const live = isLive(tab, e);
    menu.textContent = "";
    // -> one kind of action per group: this node, copying, the stack trace, the bookmark
    const GROUPS = [[], [], [], []];
    const add = (g, label, key, onClick, enabled) => GROUPS[g].push([label, key, onClick, enabled]);
    const hasSource = !!e.stack && stackOrigin(e) >= 0;
    if (n && n.kind === "getter" && !n.evaluated) add(0, "Run getter", "Right", () => invokeGetter(n), live);
    if (n && n.child && n.child.hasChildren) add(0, n.expanded ? "Collapse node" : "Expand node", n.expanded ? "Left" : "Right", () => toggleNode(n));
    if (n && n.expanded) add(0, "Collapse all below", "Alt+Left", () => collapseDeep(n));
    add(0, "Collapse entry", "", () => collapseAll(e), e.node.expanded);
    if (n && n.child && n.child.unity && live) add(0, "Ping in Unity Editor", "", () => pingNode(n));
    if (n) add(1, "Copy value", "", () => copyNode(n));
    if (n && n.child && n.child.hasChildren) add(1, "Copy value (full depth)", "", () => copyFullNode(n), live);
    add(1, "Copy message", "", () => api.copyText(e.text !== undefined ? e.text : e.root.preview).then(() => toast("Copied message")));
    add(1, "Copy source location", "", () => copyFrameLocation(e, stackOrigin(e)), hasSource);
    add(2, e.stackOpen ? "Hide stack trace" : "Show stack trace", "", () => toggleStack(e), !!e.stack);
    add(2, e.stackRaw ? "Readable stack trace" : "Raw stack trace", "", () => toggleRawStack(e), hasSource);
    add(2, "Copy stack trace", "", () => api.copyText(e.stack).then(() => toast("Copied stack trace")), !!e.stack);
    add(3, tab.FAV.has(e) ? "Remove favourite" : "Favourite", "Shift+F", () => toggleFavourite(e));
    GROUPS.filter((g) => g.length).forEach((g, i) => {
      if (i) menu.appendChild(el("div", "mi-sep"));
      for (const [label, key, onClick, enabled] of g) addMenuItem(menu, label, key, onClick, enabled);
    });
    placeFloating(menu, x, y);
  }

  function collapseAll(e) {
    collapseDeep(e.node);
  }

  function openSettings() {
    popover.textContent = "";
    popover.appendChild(el("h2", "", "Settings"));
    const row = popover.appendChild(el("div", "form-row"));
    row.appendChild(el("span", "form-label", "Port"));
    const input = row.appendChild(el("input"));
    input.type = "number";
    input.min = "1024";
    input.max = "65535";
    input.value = String(serverStatus.port || 47321);
    const apply = row.appendChild(el("button", "btn", "Apply"));
    const note = popover.appendChild(el("div", "note", "Unity connects to 127.0.0.1 on this port. Match it in Unity with the CCON_PORT environment variable or CCON.SetPort(port). Default 47321."));
    const go = () => {
      const port = parseInt(input.value, 10);
      api.setPort(port).then((status) => {
        serverStatus = status;
        refreshChrome();
        note.className = "note" + (status.listening ? "" : " bad");
        note.textContent = status.listening ? "Listening on " + status.host + ":" + status.port : "Could not listen on " + port + ": " + status.error;
      });
    };
    apply.addEventListener("click", go);
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") go();
    });
    const r = $("btn-settings").getBoundingClientRect();
    placeFloating(popover, r.right - 340, r.bottom + 6);
    $("btn-load").classList.remove("open");
    $("btn-settings").classList.add("open");
    input.focus();
    input.select();
  }

  function openLoad() {
    popover.textContent = "";
    popover.appendChild(el("h2", "", "Saved sessions"));
    const r = $("btn-load").getBoundingClientRect();
    api.listSessions().then((list) => {
      if (!list.length) popover.appendChild(el("div", "note", "No saved sessions yet. Save writes the active tab, expanded rows included."));
      for (const s of list.slice(0, 30)) {
        const item = popover.appendChild(el("div", "session-item"));
        const when = new Date(s.savedAt || s.mtime);
        item.appendChild(el("span", "title", (s.title || "session") + (s.sub ? " \u00B7 " + s.sub : "")));
        const del = item.appendChild(el("span", "del", "Delete"));
        del.title = "Delete this session file (click twice)";
        item.appendChild(el("span", "when", when.toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) +
          "  \u00B7  " + (s.count !== undefined ? s.count.toLocaleString("en-US") + " entries  \u00B7  " : "") + Math.max(1, Math.round(s.bytes / 1024)).toLocaleString("en-US") + " KB"));
        del.addEventListener("click", (ev) => {
          ev.stopPropagation();
          if (!del.classList.contains("armed")) {
            del.classList.add("armed");
            del.textContent = "Confirm";
            return;
          }
          api.deleteSession(s.name).then((res) => {
            toast(res.ok ? "Deleted " + s.name : "Delete failed: " + res.error, !res.ok);
            openLoad();
          });
        });
        item.addEventListener("click", () => {
          hideFloating();
          loadSession(s.name);
        });
      }
      placeFloating(popover, r.right - 340, r.bottom + 6);
      $("btn-settings").classList.remove("open");
      $("btn-load").classList.add("open");
    });
  }

  // -- Sessions ---------------------------------------------------------------------
  // A refused or failed fetch (stale session, timeout, disconnect) is a fact about that
  // moment, not about the object: save such a node as "never fetched".
  function serializeNode(n) {
    const transient = n.loading || (n.error && n.children && n.children.length === 0);
    return {
      name: n.name, kind: n.kind, type: n.type, preview: n.preview, child: n.child, error: transient ? null : n.error,
      evaluated: n.evaluated, truncated: n.truncated, expanded: transient ? false : n.expanded, sameAs: n.sameAs,
      children: n.children && !transient ? n.children.map(serializeNode) : null,
    };
  }

  // Key order matters: main reads tab + count from the head of the file to list sessions.
  function buildSessionPayload(tab) {
    return {
      format: "ccon-session", v: 1, savedAt: Date.now(),
      tab: { title: tab.title, sub: tab.sub, project: tab.project, platform: tab.platform, unityVersion: tab.unityVersion },
      count: tab.entries.length,
      entries: tab.entries.map((e) => ({
        entryId: e.entryId, session: e.session, time: e.time, level: e.level, label: e.label, stack: e.stack,
        text: e.text, thread: e.thread, root: e.root, snap: e.snap, recvAt: e.recvAt, stackOpen: e.stackOpen, textOpen: !!e.textOpen, node: serializeNode(e.node),
      })),
    };
  }

  function saveSession() {
    const tab = activeTab();
    if (!tab || !tab.entries.length) {
      toast("Nothing to save in this tab", true);
      return Promise.resolve(null);
    }
    return api.saveSession(buildSessionPayload(tab)).then((r) => {
      toast(r.ok ? "Saved " + r.name : "Save failed: " + r.error, !r.ok);
      return r;
    });
  }

  const asStr = (v, d) => (typeof v === "string" ? v : d);

  // eg: savedLabel("session-20261209-041026.json") -> "Dec 9, 04:10"
  function savedLabel(name) {
    const m = /^session-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})/.exec(name);
    if (!m) return name;
    const d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    return d.toLocaleString("en-US", { month: "short", day: "numeric" }) + ", " + m[4] + ":" + m[5];
  }

  function restoreNode(raw, parent, e) {
    const n = {
      name: asStr(raw.name, ""), kind: asStr(raw.kind, "field"), type: asStr(raw.type, ""), preview: asStr(raw.preview, ""),
      child: raw.child && typeof raw.child === "object" ? { handle: null, type: asStr(raw.child.type, ""), preview: asStr(raw.child.preview, ""), hasChildren: !!raw.child.hasChildren, unity: !!raw.child.unity } : null,
      error: typeof raw.error === "string" ? raw.error : null, truncated: !!raw.truncated,
      depth: parent ? parent.depth + 1 : 0, parent, e, expanded: !!raw.expanded, children: null, loading: false, evaluated: raw.evaluated !== false,
      sameAs: Number.isInteger(raw.sameAs) && raw.sameAs > 0 ? raw.sameAs : 0,
    };
    if (Array.isArray(raw.children)) n.children = raw.children.filter((c) => c && typeof c === "object").map((c) => restoreNode(c, n, e));
    return n;
  }

  function loadSession(name) {
    return api.loadSession(name).then((r) => {
      if (!r.ok) {
        toast("Load failed: " + r.error, true);
        return null;
      }
      const meta = r.data.tab || {};
      const key = "saved:" + name;
      const tab = makeTab(key, asStr(meta.title, "session"), "saved " + savedLabel(name));
      Object.assign(tab, { saved: true, project: asStr(meta.project, ""), platform: asStr(meta.platform, ""), unityVersion: asStr(meta.unityVersion, "") });
      for (const raw of r.data.entries) {
        if (!raw || typeof raw !== "object" || !raw.root || typeof raw.root !== "object" || !["log", "warn", "error"].includes(raw.level)) continue;
        const m = {
          entryId: raw.entryId | 0, session: asStr(raw.session, ""), time: +raw.time || 0, level: raw.level, label: asStr(raw.label, ""),
          stack: asStr(raw.stack, ""), text: typeof raw.text === "string" ? raw.text : undefined, thread: raw.thread | 0, snap: typeof raw.snap === "string" ? raw.snap.slice(0, 124) : undefined,
          root: { handle: null, type: asStr(raw.root.type, ""), preview: asStr(raw.root.preview, ""), hasChildren: !!raw.root.hasChildren },
        };
        const e = makeEntry(tab, m, +raw.recvAt || 0);
        e.stackOpen = !!raw.stackOpen;
        e.textOpen = !!raw.textOpen;
        if (raw.node && typeof raw.node === "object") e.node = restoreNode(raw.node, null, e);
        tab.entries.push(e);
        tab.counts[e.level]++;
      }
      tabs.set(key, tab);
      tab.follow = false;
      activate(key);
      toast("Opened " + name + " (" + tab.entries.length + " entries)");
      return tab;
    });
  }

  // -- Prompt: "> ClassName.CCONIns.Method(args)" runs a game method in Unity (Play mode) ----
  // Not an eval: Unity parses one call and reaches only instance methods of classes with a static CCONIns.
  const promptEl = $("prompt-input");
  const hintEl = $("prompt-hint");
  const HISTORY = [];
  let historyAt = 0;

  function refreshCommands(tab) {
    if (!tab || !tab.connected) return;
    request(tab, { op: "commands" }).then((r) => {
      tab.commands = r.items;
      refreshHint();
    }, () => {});
  }

  function matchCommands(text) {
    const tab = activeTab();
    const word = (/^\s*([A-Za-z_][\w.]*)/.exec(text) || [])[1] || "";
    const list = (tab && tab.commands) || [];
    return { word, list: word ? list.filter((c) => c.name.toLowerCase().startsWith(word.toLowerCase())) : [] };
  }

  function refreshHint() {
    const tab = activeTab();
    const { word, list } = matchCommands(promptEl.value);
    const all = (tab && tab.commands) || [];
    if (!tab || tab.saved) hintEl.textContent = "";
    else if (!word) hintEl.textContent = all.length ? all.length + " command" + (all.length > 1 ? "s" : "") + " \u2014 type ClassName.CCONIns., Tab completes" : "no class with a static CCONIns yet (or not in Play mode)";
    else if (!list.length) hintEl.textContent = "no callable method starting with " + word + " \u2014 the form is ClassName.CCONIns.Method(args)";
    else hintEl.textContent = list[0].signature + (list[0].help ? "  \u2014 " + list[0].help : "") + (list.length > 1 ? "  (+" + (list.length - 1) + " more)" : "");
  }

  function runPrompt(text) {
    const tab = activeTab();
    const line = (text || "").trim();
    if (!line) return Promise.resolve(null);
    if (!tab || tab.saved || !tab.connected) {
      toast("No live Unity in this tab", true);
      return Promise.resolve(null);
    }
    if (HISTORY[HISTORY.length - 1] !== line) HISTORY.push(line);
    if (HISTORY.length > 200) HISTORY.shift();
    historyAt = HISTORY.length;
    // -> the result row arrives as a log entry: keep it in view
    setFollow(true);
    return request(tab, { op: "call", text: line }).then((r) => {
      if (!r.ok) toast(r.message, true);
      return r;
    }, (err) => {
      toast(err.message, true);
      return { ok: false, message: err.message };
    });
  }

  promptEl.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      const text = promptEl.value;
      promptEl.value = "";
      refreshHint();
      runPrompt(text);
    } else if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
      ev.preventDefault();
      historyAt = Math.max(0, Math.min(HISTORY.length, historyAt + (ev.key === "ArrowUp" ? -1 : 1)));
      promptEl.value = HISTORY[historyAt] || "";
      refreshHint();
    } else if (ev.key === "Tab") {
      ev.preventDefault();
      const { list } = matchCommands(promptEl.value);
      if (!list.length) return;
      // -> one match completes to "Name("; several complete to their common prefix
      let prefix = list[0].name;
      for (const c of list) while (!c.name.startsWith(prefix)) prefix = prefix.slice(0, -1);
      promptEl.value = list.length === 1 || list.every((c) => c.name === prefix) ? prefix + "(" : prefix;
      refreshHint();
    }
  });
  promptEl.addEventListener("input", refreshHint);

  // -- Input wiring ---------------------------------------------------------------------
  function rowFromEvent(ev) {
    const r = ev.target.closest(".row");
    const tab = activeTab();
    if (!r || !tab) return null;
    return tab.rows[+r.dataset.idx] || null;
  }

  function select(row) {
    selectedRow = row;
    scheduleRender();
  }

  rowsEl.addEventListener("click", (ev) => {
    const row = rowFromEvent(ev);
    if (!row) return;
    select(row);
    const t = ev.target;
    if (t.classList.contains("fav") && t.classList.contains("star")) return toggleFavourite(entryOf(row));
    const n = nodeOf(row);
    if (t.classList.contains("ping") && n) return pingNode(row.isEntry ? row.node : n);
    if (t.classList.contains("src")) return toggleStack(entryOf(row));
    if (t.classList.contains("same") && n) return jumpToAncestor(n, n.sameAs);
    if (!n) {
      if (row.k === "frame") copyFrameLocation(row.e, row.i);
      else if (row.k === "frames") toggleRawStack(row.e);
      else if (row.k === "stack") toggleStack(row.e);
      else if (row.k === "line") toggleText(row.e);
      return;
    }
    if (row.isEntry && !n.child && isMultiLine(row)) {
      if (!t.classList.contains("meta") && !t.parentNode.classList.contains("meta")) toggleText(row);
      return;
    }
    if (n.kind === "getter" && !n.evaluated) {
      if (t === t.parentNode.val || t.classList.contains("nm")) invokeGetter(n);
      return;
    }
    if (n.child && n.child.hasChildren && !t.classList.contains("meta") && !t.parentNode.classList.contains("meta")) {
      // -> Alt+click on an open row closes its whole subtree
      if (ev.altKey && n.expanded) collapseDeep(n);
      else toggleNode(n);
    }
  });

  function toggleText(e) {
    holdPosition(tabOfEntry(e));
    e.textOpen = !e.textOpen;
    markDirty(tabOfEntry(e));
  }

  function jumpToAncestor(n, levels) {
    let target = n;
    for (let i = 0; i < levels && target.parent; i++) target = target.parent;
    const tab = tabOfEntry(n.e);
    const row = target.kind === "root" ? n.e : tab.rows.find((r) => r.k === "node" && r.n === target);
    const idx = tab.rows.indexOf(row);
    if (idx < 0) return;
    selectedRow = row;
    setFollow(false);
    setScrollTop(idx * ROW_H - viewport.clientHeight / 3);
    scheduleRender();
  }

  rowsEl.addEventListener("contextmenu", (ev) => {
    const row = rowFromEvent(ev);
    if (!row) return;
    ev.preventDefault();
    select(row);
    // -> open just below the clicked row so its label stays readable
    const r = ev.target.closest(".row").getBoundingClientRect();
    openRowMenu(row, ev.clientX + 12, r.bottom + 2);
    // -> in the lower half, open upward so the rows below (the ones it acts on) stay visible
    if (r.top > window.innerHeight / 2) menu.style.top = Math.max(6, r.top - menu.offsetHeight - 2) + "px";
  });

  // -> Chromium fires synthetic mousemoves (movement 0) when content scrolls under a still pointer
  document.addEventListener("mousemove", (ev) => {
    if (ev.movementX || ev.movementY) document.body.classList.remove("kbd");
  });
  $("filter-clear").addEventListener("click", () => {
    filterEl.value = "";
    setFilter("", null);
    refreshChrome();
    filterEl.focus();
  });

  // Follow is changed only by the user's own scroll input (wheel, scrollbar drag, scroll keys).
  // The old "programmatic scroll" flag raced with streaming logs: a wheel-up was taken for the
  // app's own scroll, Follow stayed on and the next batch snapped the view back to the bottom.
  let userScrollAt = 0;
  let isDraggingBar = false;
  const noteUserScroll = () => {
    userScrollAt = performance.now();
  };
  viewport.addEventListener("wheel", (ev) => {
    if (ev.ctrlKey) return;
    noteUserScroll();
    if (ev.deltaY < 0) setFollow(false);
  }, { passive: true });
  viewport.addEventListener("mousedown", (ev) => {
    // -> a press right of the content box is on the scrollbar
    if (ev.offsetX >= viewport.clientWidth) {
      isDraggingBar = true;
      noteUserScroll();
    }
  });
  window.addEventListener("mouseup", () => {
    isDraggingBar = false;
  });
  viewport.addEventListener("scroll", () => {
    const tab = activeTab();
    if (tab && (isDraggingBar || performance.now() - userScrollAt < 400)) {
      // -> scrolling can only pause Follow; reaching the bottom never turns it back on
      //    (user, 2026-12-10): only the Follow button or End does
      const atBottom = viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - ROW_H;
      if (tab.follow && !atBottom) {
        tab.follow = false;
        refreshChrome();
      }
    }
    scheduleRender();
  });

  // -- Zoom: Ctrl+wheel / Ctrl+= / Ctrl+- / Ctrl+0, as markdown-viewer: Chromium page zoom in
  //    0.5-level steps (x1.2 per level), kept across launches. The list is laid out in CSS px, so
  //    zoom only fires a resize (re-render + toolbar refit); the pixel icons pick their image-set
  //    entry for the new device ratio.
  const ZOOM_KEY = "ccon_zoom";
  const ZOOM_STEP = 0.5;
  const ZOOM_MIN = -5;
  const ZOOM_MAX = 5;
  let zoomLevel = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, parseFloat(localStorage.getItem(ZOOM_KEY) || "0") || 0));
  const zoomPercent = () => Math.round(Math.pow(1.2, zoomLevel) * 100);
  function setZoom(level, announce) {
    zoomLevel = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(level / ZOOM_STEP) * ZOOM_STEP));
    api.setZoomLevel(zoomLevel);
    localStorage.setItem(ZOOM_KEY, String(zoomLevel));
    if (announce) refreshStatus();
  }
  setZoom(zoomLevel, false);
  document.addEventListener("keydown", (ev) => {
    // -> AltGr is Ctrl+Alt on Windows: those combinations type characters, never zoom
    if (!ev.ctrlKey || ev.altKey || ev.metaKey) return;
    if (ev.key === "=" || ev.key === "+") setZoom(zoomLevel + ZOOM_STEP, true);
    else if (ev.key === "-" || ev.key === "_") setZoom(zoomLevel - ZOOM_STEP, true);
    else if (ev.key === "0") setZoom(0, true);
    else return;
    ev.preventDefault();
  });
  // -> one step per wheel notch; a touchpad's stream of small deltas adds up to a notch first
  let zoomWheel = 0;
  document.addEventListener("wheel", (ev) => {
    if (!ev.ctrlKey) return;
    ev.preventDefault();
    const dy = ev.deltaMode === 1 ? ev.deltaY * 33 : ev.deltaMode === 2 ? ev.deltaY * 100 : ev.deltaY;
    if (!dy) return;
    if (Math.sign(dy) !== Math.sign(zoomWheel)) zoomWheel = 0;
    zoomWheel += dy;
    if (Math.abs(zoomWheel) < 50) return;
    setZoom(zoomLevel + (zoomWheel < 0 ? ZOOM_STEP : -ZOOM_STEP), true);
    zoomWheel = 0;
  }, { passive: false });
  $("status-right").addEventListener("click", (ev) => {
    if (ev.target.classList.contains("zoom")) setZoom(0, true);
  });

  window.addEventListener("resize", () => {
    fitChrome(true);
    scheduleRender();
  });
  document.addEventListener("mousedown", (ev) => {
    if (!popover.contains(ev.target) && !menu.contains(ev.target) && !ev.target.closest("#btn-settings, #btn-load")) hideFloating();
  });
  ["dragover", "drop"].forEach((type) => document.addEventListener(type, (ev) => ev.preventDefault()));

  let filterTimer = null;
  filterEl.addEventListener("input", () => {
    $("filter-clear").hidden = !filterEl.value;
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => setFilter(filterEl.value, null), 120);
  });

  function setFilter(text, levels) {
    filter.text = (text || "").trim().toLowerCase();
    if (levels) Object.assign(filter.levels, levels);
    document.querySelectorAll("#toolbar .lvl").forEach((b) => b.classList.toggle("on", filter.levels[b.dataset.level]));
    for (const tab of tabs.values()) tab.dirty = true;
    scheduleRender();
  }

  $("btn-stop").addEventListener("click", () => {
    const tab = activeTab();
    if (!tab || !tab.connected || tab.saved) return;
    api.send(tab.connId, { v: 1, op: "stop" });
    const btn = $("btn-stop");
    btn.classList.add("pending");
    clearTimeout(btn.pendingTimer);
    btn.pendingTimer = setTimeout(() => btn.classList.remove("pending"), 2000);
    toast("Stop requested -- loops that check CCON.ShouldStop() end");
  });

  mirrorBox.addEventListener("change", () => {
    for (const t of tabs.values()) if (t.connected && !t.saved) api.send(t.connId, { v: 1, op: "mirror", enabled: mirrorBox.checked });
    toast(mirrorBox.checked ? "Debug.Log mirror on" : "Debug.Log mirror off -- Unity skips its console lines");
  });

  document.querySelectorAll("#toolbar .lvl").forEach((b) =>
    b.addEventListener("click", () => setFilter(filter.text, { [b.dataset.level]: !filter.levels[b.dataset.level] }))
  );

  function setFollow(on) {
    const tab = activeTab();
    if (!tab) return;
    tab.follow = on;
    refreshChrome();
    scheduleRender();
  }

  function clearTab() {
    const tab = activeTab();
    if (!tab) return;
    releaseEntries(tab, tab.entries);
    tab.entries = [];
    tab.counts = { log: 0, warn: 0, error: 0 };
    // -> favourites are a temporary bookmark: Clear removes them with their entries
    tab.FAV.clear();
    selectedRow = null;
    markDirty(tab);
    refreshChrome();
  }

  function toggleFavourite(e) {
    const tab = e ? tabOfEntry(e) : null;
    if (!tab) return;
    if (tab.FAV.has(e)) tab.FAV.delete(e);
    else tab.FAV.add(e);
    scheduleRender();
    refreshChrome();
  }

  // -> next / previous favourite among the rows the filter shows, wrapping around
  function jumpToFavourite(dir) {
    const tab = activeTab();
    if (!tab || !tab.FAV.size) return toast("No favourites -- click the star left of a row, Shift+F, or right-click -> Favourite");
    const IDX = [];
    tab.rows.forEach((row, i) => row.isEntry && tab.FAV.has(row) && IDX.push(i));
    if (!IDX.length) return toast(tab.FAV.size + " favourite(s) hidden by the filter");
    const at = selectedRow ? tab.rows.indexOf(selectedRow) : -1;
    let k = dir > 0 ? IDX.findIndex((i) => i > at) : IDX.map((i) => i < at).lastIndexOf(true);
    if (k < 0) k = dir > 0 ? 0 : IDX.length - 1;
    const index = IDX[k];
    setFollow(false);
    selectedRow = tab.rows[index];
    setScrollTop(Math.max(0, index * ROW_H - Math.floor(viewport.clientHeight / 3)));
    scheduleRender();
    toast("Favourite " + (k + 1) + " / " + IDX.length);
  }

  $("btn-fav").addEventListener("click", (ev) => jumpToFavourite(ev.shiftKey ? -1 : 1));
  followBtn.addEventListener("click", () => setFollow(!(activeTab() && activeTab().follow)));
  $("btn-clear").addEventListener("click", clearTab);
  $("btn-save").addEventListener("click", saveSession);
  $("btn-load").addEventListener("click", () => (popover.hidden ? openLoad() : hideFloating()));
  $("btn-settings").addEventListener("click", () => (popover.hidden ? openSettings() : hideFloating()));

  function moveSelection(delta) {
    const tab = activeTab();
    if (!tab || !tab.rows.length) return;
    const idx = selectedRow ? tab.rows.indexOf(selectedRow) : -1;
    const next = Math.max(0, Math.min(tab.rows.length - 1, idx < 0 ? tab.rows.length - 1 : idx + delta));
    selectedRow = tab.rows[next];
    const top = next * ROW_H;
    if (top < viewport.scrollTop) setScrollTop(top);
    else if (top + ROW_H > viewport.scrollTop + viewport.clientHeight) setScrollTop(top + ROW_H - viewport.clientHeight);
    scheduleRender();
  }

  document.addEventListener("keydown", (ev) => {
    const typing = ev.target === filterEl || ev.target.tagName === "INPUT";
    if (ev.key === "Escape") {
      if (!popover.hidden || !menu.hidden) hideFloating();
      else if (typing) {
        filterEl.value = "";
        setFilter("", null);
        viewport.focus();
      }
      return;
    }
    if (ev.ctrlKey && ev.key.toLowerCase() === "f") {
      ev.preventDefault();
      filterEl.focus();
      filterEl.select();
      return;
    }
    if (ev.key === "F2") {
      ev.preventDefault();
      jumpToFavourite(ev.shiftKey ? -1 : 1);
      return;
    }
    if (ev.ctrlKey && ev.key.toLowerCase() === "l") {
      ev.preventDefault();
      clearTab();
      return;
    }
    if (typing) return;
    // -> Shift+F on a selected row favourites it; in the filter / prompt (typing, above) it stays a capital F
    if (ev.shiftKey && !ev.ctrlKey && !ev.altKey && !ev.metaKey && ev.key === "F" && selectedRow) {
      ev.preventDefault();
      toggleFavourite(entryOf(selectedRow));
      return;
    }
    // -> like a browser console: typing anywhere starts a prompt line
    if (ev.key.length === 1 && ev.key !== " " && !ev.ctrlKey && !ev.altKey && !ev.metaKey && !promptEl.closest("#prompt").matches("body.no-tab #prompt, body.saved-tab #prompt")) {
      promptEl.focus();
      return;
    }
    if (ev.key.startsWith("Arrow")) document.body.classList.add("kbd");
    if (ev.key === "PageUp" || ev.key === "PageDown" || ev.key === " ") noteUserScroll();
    const n = nodeOf(selectedRow);
    if (ev.key === "End") setFollow(true);
    else if (ev.key === "Home") {
      setFollow(false);
      setScrollTop(0);
    } else if (ev.key === "ArrowDown") moveSelection(1);
    else if (ev.key === "ArrowUp") moveSelection(-1);
    else if (ev.key === "ArrowRight" && n) {
      if (n.kind === "getter" && !n.evaluated) invokeGetter(n);
      else if (!n.expanded) toggleNode(n);
    } else if (ev.key === "ArrowLeft" && n && ev.altKey) {
      // -> Alt+Left: close everything below (the parent's subtree when this row is already closed)
      const target = n.expanded || !n.parent ? n : n.parent;
      collapseDeep(target);
      selectedRow = target.kind === "root" ? target.e : activeTab().rows.find((r) => r.k === "node" && r.n === target) || selectedRow;
    } else if (ev.key === "ArrowLeft" && n) {
      if (n.expanded) toggleNode(n);
      else if (n.parent) {
        const tab = activeTab();
        const target = n.parent.kind === "root" ? n.e : tab.rows.find((r) => r.k === "node" && r.n === n.parent);
        if (target) selectedRow = target;
        scheduleRender();
      }
    } else return;
    ev.preventDefault();
  });

  // -- Test hook (tools/harness.js, tools/shoot.js drive the UI through this) ---------------
  function findEntry(label, tabKey) {
    const tab = tabKey ? tabs.get(tabKey) : activeTab();
    if (!tab) return null;
    for (let i = tab.entries.length - 1; i >= 0; i--) if (tab.entries[i].label === label) return tab.entries[i];
    return null;
  }

  function summarizeNode(n) {
    return {
      name: n.name, kind: n.kind, type: n.type, preview: n.preview, error: n.error, evaluated: n.evaluated, truncated: n.truncated,
      handle: n.child ? n.child.handle : null, hasChildren: !!(n.child && n.child.hasChildren), count: n.child ? n.child.count : undefined,
      unity: !!(n.child && n.child.unity), sameAs: n.sameAs, expanded: n.expanded,
      children: n.children ? n.children.map((c) => ({ name: c.name, kind: c.kind, type: c.type, preview: c.preview, error: c.error, evaluated: c.evaluated, handle: c.child ? c.child.handle : null, hasChildren: !!(c.child && c.child.hasChildren), count: c.child ? c.child.count : undefined, sameAs: c.sameAs, unity: !!(c.child && c.child.unity) })) : null,
    };
  }

  function summarizeEntry(e, tab) {
    return {
      uid: e.uid, entryId: e.entryId, label: e.label, level: e.level, text: e.text, session: e.session, thread: e.thread, snap: e.snap,
      time: e.time, recvAt: e.recvAt, stack: e.stack, src: e.src, stale: !isLive(tab, e) && !tab.saved,
      rootType: e.root.type, rootPreview: e.root.preview, rootHandle: e.root.handle, rootCount: e.root.count, rootUnity: !!e.root.unity,
    };
  }

  async function walkPath(label, pathNames, tabKey) {
    const e = findEntry(label, tabKey);
    if (!e) throw new Error("no entry labelled " + label);
    let n = e.node;
    for (const name of pathNames) {
      if (!n.expanded || !n.children) {
        if (n.expanded) n.expanded = false;
        await toggleNode(n);
      }
      const next = (n.children || []).find((c) => c.name === name);
      if (!next) throw new Error("no child '" + name + "' under '" + (n.name || label) + "' (have: " + (n.children || []).map((c) => c.name).slice(0, 12).join(", ") + ")" + (n.error ? " error: " + n.error : ""));
      n = next;
    }
    return n;
  }

  window.__ccon = {
    state: () => ({
      tabs: [...tabs.values()].map((t) => ({ key: t.key, title: t.title, sub: t.sub, connected: t.connected, saved: t.saved, session: t.session, entries: t.entries.length, rows: t.rows.length, counts: t.counts, follow: t.follow, isPlaying: !!t.isPlaying, isEditor: !!t.isEditor, isDisabled: !!t.isDisabled })), mirror: mirrorBox.checked,
      active: activeKey, server: serverStatus, invalid: invalidCount, lastInvalid, pending: pending.size, filter: JSON.parse(JSON.stringify(filter)),
    }),
    activate: (key) => activate(key),
    entries: (tabKey) => {
      const tab = tabKey ? tabs.get(tabKey) : activeTab();
      return tab ? tab.entries.map((e) => summarizeEntry(e, tab)) : [];
    },
    entry: (label, tabKey) => {
      const e = findEntry(label, tabKey);
      return e ? summarizeEntry(e, tabOfEntry(e)) : null;
    },
    favourite: (label, tabKey) => {
      const e = findEntry(label, tabKey);
      if (e) toggleFavourite(e);
      return e ? tabOfEntry(e).FAV.has(e) : null;
    },
    favourites: (tabKey) => {
      const tab = tabKey ? tabs.get(tabKey) : activeTab();
      return tab ? [...tab.FAV].map((e) => e.label) : [];
    },
    openStack: (label, isRaw, tabKey) => {
      const e = findEntry(label, tabKey);
      if (!e) return null;
      e.stackOpen = true;
      e.stackRaw = !!isRaw;
      markDirty(tabOfEntry(e));
      return { src: e.src, origin: stackOrigin(e), frames: stackFrames(e).map((f) => [f.file, f.line, f.name, f.owner, f.isEngine, f.isPackage]) };
    },
    selectedLabel: () => (selectedRow ? entryOf(selectedRow).label : null),
    rich: (label, tabKey) => {
      const e = findEntry(label, tabKey);
      return e && e.text !== undefined ? { isRich: hasRich(e), lines: richLines(e), plain: plainText(e) } : null;
    },
    expand: async (label, pathNames, tabKey) => {
      const n = await walkPath(label, pathNames || [], tabKey);
      if (!n.expanded || !n.children || n.error) {
        if (n.expanded) n.expanded = false;
        await toggleNode(n);
      }
      return summarizeNode(n);
    },
    invoke: async (label, pathNames, member, tabKey) => {
      const parent = await walkPath(label, pathNames || [], tabKey);
      if (!parent.expanded || !parent.children) {
        if (parent.expanded) parent.expanded = false;
        await toggleNode(parent);
      }
      const n = (parent.children || []).find((c) => c.name === member);
      if (!n) throw new Error("no getter " + member);
      await invokeGetter(n);
      return summarizeNode(n);
    },
    call: (text) => runPrompt(text),
    copyFull: (label, pathNames, tabKey) => walkPath(label, pathNames || [], tabKey).then((n) => copyFullNode(n)).then((r) => Object.assign({}, r, { text: undefined, head: r.text ? r.text.slice(0, 200) : "" })),
    copyBox: () => ({ visible: !copyBox.hidden, label: copyBox.querySelector(".cp-label").textContent }),
    closeTab: (key) => closeTab(key),
    commands: () => (activeTab() && activeTab().commands) || null,
    promptHint: () => hintEl.textContent,
    peek: (label, pathNames, tabKey) => {
      const e = findEntry(label, tabKey);
      if (!e) return null;
      let n = e.node;
      for (const name of pathNames || []) {
        n = (n.children || []).find((c) => c.name === name);
        if (!n) return null;
      }
      return summarizeNode(n);
    },
    reinvoke: async (label, pathNames, member, tabKey) => {
      const parent = await walkPath(label, pathNames || [], tabKey);
      if (!parent.expanded || !parent.children) {
        if (parent.expanded) parent.expanded = false;
        await toggleNode(parent);
      }
      const n = (parent.children || []).find((c) => c.name === member);
      if (!n) throw new Error("no getter " + member);
      Object.assign(n, { evaluated: false, preview: GETTER, child: null, error: null, expanded: false, children: null });
      await invokeGetter(n);
      return summarizeNode(n);
    },
    ping: async (label, pathNames, tabKey) => pingNode(await walkPath(label, pathNames || [], tabKey)),
    copy: async (label, pathNames, tabKey) => {
      const n = await walkPath(label, pathNames || [], tabKey);
      const tab = tabOfEntry(n.e);
      if (!n.child || n.child.handle === null || !isLive(tab, n.e)) return localCopy(n);
      return (await request(tab, { op: "copy", handle: n.child.handle, depth: 3 })).text;
    },
    stats: (tabKey) => request(tabKey ? tabs.get(tabKey) : activeTab(), { op: "stats" }),
    setFilter: (text, levels) => {
      filterEl.value = text || "";
      setFilter(text, levels);
      refreshChrome();
    },
    clear: () => clearTab(),
    setFollow: (on) => setFollow(on),
    saveSession: () => saveSession(),
    listSessions: () => api.listSessions(),
    loadSession: (name) => loadSession(name).then((t) => (t ? t.key : null)),
    openSettings: () => openSettings(),
    openLoad: () => openLoad(),
    openMenu: (index, x, y) => {
      const tab = activeTab();
      openRowMenu(tab.rows[index], x, y);
    },
    hideFloating: () => hideFloating(),
    rowsInfo: () => {
      const tab = activeTab();
      return { rows: tab ? tab.rows.length : 0, scrollTop: viewport.scrollTop, clientHeight: viewport.clientHeight, pool: pool.length, domRows: rowsEl.children.length };
    },
    rowText: (index) => {
      const r = pool.find((p) => p.style.display !== "none" && +p.dataset.idx === index);
      return r ? r.textContent : null;
    },
    rowIndex: (label, pathNames) => {
      const tab = activeTab();
      const e = findEntry(label);
      if (!tab || !e) return -1;
      let target = e;
      if (pathNames && pathNames.length) {
        let n = e.node;
        for (const name of pathNames) n = (n.children || []).find((c) => c.name === name) || n;
        target = tab.rows.find((r) => r.k === "node" && r.n === n) || e;
      }
      return tab.rows.indexOf(target);
    },
    scrollToRow: (index) => {
      setFollow(false);
      setScrollTop(index * ROW_H - viewport.clientHeight / 3);
      render();
      const r = pool.find((p) => p.style.display !== "none" && +p.dataset.idx === index);
      if (!r) return null;
      const b = r.getBoundingClientRect();
      const part = (s) => {
        const c = r[s].getBoundingClientRect();
        return { x: c.left + Math.min(c.width / 2, 40), y: c.top + c.height / 2, w: c.width };
      };
      return { x: b.left, y: b.top, w: b.width, h: b.height, dis: part("dis"), nm: part("nm"), val: part("val") };
    },
    measureScroll: (frames, stepRows) =>
      new Promise((resolve) => {
        setFollow(false);
        const times = [];
        let last = performance.now();
        let i = 0;
        const step = () => {
          const now = performance.now();
          times.push(now - last);
          last = now;
          setScrollTop((viewport.scrollTop + stepRows * ROW_H) % Math.max(1, viewport.scrollHeight - viewport.clientHeight - ROW_H * 2));
          if (++i < frames) requestAnimationFrame(step);
          else {
            const sorted = times.slice(1).sort((a, b) => a - b);
            resolve({ frames: sorted.length, avg: sorted.reduce((a, b) => a + b, 0) / sorted.length, p95: sorted[Math.floor(sorted.length * 0.95)], max: sorted[sorted.length - 1] });
          }
        };
        requestAnimationFrame(step);
      }),
    themeVar,
    zoom: () => ({ level: zoomLevel, percent: zoomPercent(), stored: localStorage.getItem(ZOOM_KEY) }),
    setZoom: (level) => setZoom(level, true),
  };

  refreshChrome();
  scheduleRender();
  api.ready();
})();
