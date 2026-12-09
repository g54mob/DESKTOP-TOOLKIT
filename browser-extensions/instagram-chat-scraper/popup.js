/**
 * popup.js -- the toolbar popup. Owns no export state: the content script in
 * the Instagram tab does the work (so closing the popup never kills a running
 * export) and this page polls it for progress.
 *
 * Opened outside the extension (no chrome.tabs) it renders a static preview
 * picked by location.hash (#ready, #running, #done, #error, #wrong) -- used by
 * tools/shoot-popup.js for screenshots.
 */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const DM_URL = "https://www.instagram.com/direct/inbox/";
  const POLL_MS = 400;
  const DEFAULTS = { format: "json", method: "auto", days: 0, max: 0, includeMedia: true };
  const IS_EXT = typeof chrome !== "undefined" && !!(chrome.tabs && chrome.runtime && chrome.runtime.id);

  let tabId = null;
  let opts = Object.assign({}, DEFAULTS);
  let pollTimer = null;

  // -- options --------------------------------------------------------------

  function renderOptions() {
    for (const b of $("format").querySelectorAll("button")) {
      b.setAttribute("aria-checked", String(b.dataset.value === opts.format));
    }
    $("method").value = opts.method;
    $("days").value = opts.days > 0 ? String(opts.days) : "";
    $("max").value = opts.max > 0 ? String(opts.max) : "";
    $("media").checked = opts.includeMedia;
  }

  function persist() {
    if (IS_EXT && chrome.storage) chrome.storage.local.set({ options: opts });
  }

  async function loadOptions() {
    if (IS_EXT && chrome.storage) {
      const got = await chrome.storage.local.get("options");
      opts = Object.assign({}, DEFAULTS, got.options || {});
    }
    renderOptions();
  }

  $("format").addEventListener("click", (e) => {
    const v = e.target.dataset && e.target.dataset.value;
    if (!v) return;
    opts.format = v;
    renderOptions();
    persist();
  });
  $("method").addEventListener("change", () => { opts.method = $("method").value; persist(); });
  $("days").addEventListener("change", () => {
    opts.days = Math.max(0, Number($("days").value) || 0);
    renderOptions();
    persist();
  });
  $("max").addEventListener("change", () => {
    opts.max = Math.max(0, Math.floor(Number($("max").value) || 0));
    renderOptions();
    persist();
  });
  $("media").addEventListener("change", () => { opts.includeMedia = $("media").checked; persist(); });

  // -- view -----------------------------------------------------------------

  function setChip(text, cls) {
    const c = $("chip");
    c.textContent = text;
    c.className = `chip ${cls || ""}`;
  }

  function showTarget(title, sub, needsNav) {
    $("target-title").textContent = title;
    $("target-sub").textContent = sub || "";
    $("open-dms").classList.toggle("hidden", !needsNav);
  }

  function elapsed(job) {
    const end = job.finishedAt || Date.now();
    const s = Math.max(0, Math.round((end - job.startedAt) / 1000));
    return s >= 60 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${s}s`;
  }

  function renderJob(job) {
    const running = job.state === "running";
    const go = $("go");
    go.disabled = !job.thread && !running;
    go.textContent = running ? "Cancel"
      : job.state === "done" ? "Run new export"
        : job.state === "error" || job.state === "cancelled" ? "Retry export" : "Export conversation";
    document.body.classList.toggle("blocked", !job.thread && !running);
    go.classList.toggle("cancel", running);
    for (const el of $("options").querySelectorAll("button, select, input")) el.disabled = running;
    $("options").classList.toggle("locked", running);

    if (job.thread) {
      const sub = job.state === "done" && job.hasResult
        ? `${job.resultCount.toLocaleString()} messages exported`
        : "Open in this tab \u00B7 ready to export";
      showTarget(job.title || "Untitled conversation", sub, false);
    }
    const chipState = {
      running: ["Exporting", "busy"],
      done: ["Saved", "ready"],
      error: ["Failed", "bad"],
      cancelled: ["Cancelled", "bad"],
    }[job.state];
    if (chipState) setChip(...chipState);
    else if (job.thread) setChip("Ready", "ready");

    const visible = job.state !== "idle";
    $("progress").classList.toggle("hidden", !visible);
    window.scrollTo(0, 0);
    if (!visible) return;

    const fill = $("bar-fill");
    fill.className = "bar-fill" + (running ? " indeterminate" : job.state === "done" ? " ok" : "");
    $("bar").classList.toggle("hidden-bar", !running && job.state !== "done");
    $("hint").textContent = job.state === "error"
      ? (job.method === "dom" || opts.method === "dom"
        ? "Open the conversation so its messages are visible, then retry."
        : "Reopen the conversation, or set Method to Page scroll, then retry.")
      : job.state === "cancelled" ? "Nothing was saved. Export again to restart." : "";
    const phase = $("phase");
    phase.textContent = job.state === "error" ? job.error || "Failed" : job.phase + (job.method ? ` \u00B7 ${job.method === "api" ? "API" : "page"}` : "");
    phase.classList.toggle("err", job.state === "error");
    const n = job.state === "done" ? job.resultCount : job.count;
    $("count").textContent = job.startedAt && job.state !== "error" ? `${n.toLocaleString()} ${n === 1 ? "message" : "messages"} \u00B7 ${elapsed(job)}` : "";

    const saved = job.state === "done" && job.hasResult;
    $("saved").classList.toggle("hidden", !saved);
    if (saved) {
      const lastFile = job.files[job.files.length - 1] || "";
      $("saved-name").textContent = `\u2713 ${lastFile || "Saved"}`;
      const ext = (/\.(\w+)$/.exec(lastFile) || [])[1];
      for (const b of $("saved").querySelectorAll("[data-save]")) b.classList.toggle("hidden", b.dataset.save === ext);
    }
    $("log").textContent = (job.log || []).join("\n");
  }

  // -- talking to the tab ---------------------------------------------------

  function send(msg) {
    return chrome.tabs.sendMessage(tabId, msg);
  }

  async function ensureContentScript() {
    try {
      return await send({ type: "igcs:status" });
    } catch (_) {
      // Tab was open before the extension was installed/reloaded.
      await chrome.scripting.executeScript({ target: { tabId }, files: ["lib/format.js", "content.js"] });
      return send({ type: "igcs:status" });
    }
  }

  async function poll() {
    try {
      const res = await send({ type: "igcs:status" });
      if (res && res.job) {
        renderJob(res.job);
        if (!res.job.thread && res.job.state !== "running") noThread();
        if (res.job.state !== "running") stopPolling();
      }
    } catch (err) {
      stopPolling();
      setChip("Lost tab", "bad");
    }
  }

  function startPolling() {
    stopPolling();
    pollTimer = setInterval(poll, POLL_MS);
  }

  function stopPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
  }

  function noThread() {
    showTarget("No conversation open", "Pick a chat in your Instagram messages, then reopen this popup.", false);
    document.body.classList.add("blocked");
    setChip("Waiting", "bad");
  }

  $("go").addEventListener("click", async () => {
    const go = $("go");
    if (go.classList.contains("cancel")) {
      await send({ type: "igcs:cancel" });
      return;
    }
    go.disabled = true;
    const res = await send({ type: "igcs:start", options: opts });
    if (res && res.job) renderJob(res.job);
    startPolling();
  });

  $("progress").addEventListener("click", async (e) => {
    const fmt = e.target.dataset && e.target.dataset.save;
    if (!fmt) return;
    const res = await send({ type: "igcs:save", format: fmt });
    if (res && res.job) renderJob(res.job);
    if (res && !res.ok) $("phase").textContent = res.error;
  });

  $("open-dms").addEventListener("click", () => {
    if (IS_EXT) chrome.tabs.update(tabId, { url: DM_URL });
    window.close();
  });

  async function init() {
    await loadOptions();
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !/^https:\/\/www\.instagram\.com\//.test(tab.url || "")) {
      showTarget("Not on Instagram", "Open your Instagram messages to export a chat.", true);
      setChip("Unavailable", "");
      $("go").disabled = true;
      document.body.classList.add("blocked");
      return;
    }
    tabId = tab.id;
    let res;
    try {
      res = await ensureContentScript();
    } catch (err) {
      showTarget("Cannot reach the page", "Reload the Instagram tab and try again.", false);
      setChip("Error", "bad");
      return;
    }
    renderJob(res.job);
    if (!res.job.thread && res.job.state !== "running") noThread();
    if (res.job.state === "running") startPolling();
  }

  // -- preview (outside the extension) --------------------------------------

  function preview() {
    renderOptions();
    const now = Date.now();
    const base = {
      state: "idle", phase: "", method: null, count: 0, pages: 0, error: null,
      log: [], startedAt: 0, finishedAt: 0, hasResult: false, resultCount: 0,
      files: [], thread: "340282366841710300949128", title: "Maya Lindqvist",
    };
    const states = {
      ready: {},
      running: { state: "running", phase: "Fetching page 37", method: "api", count: 740, pages: 37, startedAt: now - 41000,
        log: ["02:41:10  Trying Instagram API", "02:41:11  Fetching page 1"] },
      done: { state: "done", phase: "Done", method: "api", count: 2318, resultCount: 2318, hasResult: true, startedAt: now - 96000, finishedAt: now,
        files: ["instagram_Maya_Lindqvist_20261030-0241.json"],
        log: ["02:41:10  Trying Instagram API", "02:42:46  Collected 2318 messages via api", "02:42:46  Saved instagram_Maya_Lindqvist_20261030-0241.json"] },
      error: { state: "error", phase: "Failed", method: "dom", error: "Couldn't find this chat's messages on the page", startedAt: now - 4000, finishedAt: now,
        log: ["02:41:10  Trying Instagram API", "02:41:11  API failed: HTTP 400 -- falling back to page scroll"] },
    };
    const key = (location.hash || "#ready").slice(1);
    if (key === "wrong") {
      showTarget("Not on Instagram", "Open your Instagram messages to export a chat.", true);
      setChip("Unavailable", "");
      $("go").disabled = true;
      document.body.classList.add("blocked");
      return;
    }
    renderJob(Object.assign(base, states[key] || {}));
  }

  if (IS_EXT) init();
  else preview();
})();
