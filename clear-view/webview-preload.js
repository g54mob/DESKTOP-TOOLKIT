// ---------------------------------------------------------------------------
// Webview preload -- installs the ad-pruning hooks in the page's MAIN world
// before any YouTube script runs.
//
// Why webFrame.executeJavaScript and not a <script> element:
// at webview-preload time `document.readyState` is "loading" but BOTH
// `document.documentElement` and `document.head` are still null, so the old
// `(document.head || document.documentElement).prepend(script)` threw
// synchronously and none of this ever ran. Waiting for DOMContentLoaded would
// be far too late -- YouTube's inline bootstrap has already assigned
// `ytInitialPlayerResponse` by then. `webFrame.executeJavaScript` evaluates in
// the page's main world at document-start and is not subject to page CSP.
// ---------------------------------------------------------------------------

const { webFrame, ipcRenderer } = require("electron");

const PAGE_SCRIPT = `(function() {
  "use strict";

  if (window.__clearViewAdPrune) return;
  window.__clearViewAdPrune = true;

  var _parse     = JSON.parse;
  var _stringify = JSON.stringify;
  var hasOwn     = Object.prototype.hasOwnProperty;

  function own(o, k) { return hasOwn.call(o, k); }

  // ---- Ad-bearing keys ---------------------------------------------------
  // adBreakHeartbeatParams is what schedules midroll polling; leaving it in
  // while removing adPlacements is the worst case -- the player still expects
  // an ad break, then stalls on a creative it can never fetch.
  var AD_KEYS = [
    "adPlacements",
    "playerAds",
    "adSlots",
    "adBreakHeartbeatParams",
    "adSignalsInfo",
    "bkaEnforcementMessageViewModel",
    "enforcementMessageViewModel"
  ];

  // Renaming a key is enough to make the player ignore it, and unlike
  // parse -> mutate -> re-stringify it works at any nesting depth for free.
  var RENAMES = [
    ['"adPlacements"',                   '"cvNoAds1"'],
    ['"playerAds"',                      '"cvNoAds2"'],
    ['"adSlots"',                        '"cvNoAds3"'],
    ['"adBreakHeartbeatParams"',         '"cvNoAds4"'],
    ['"bkaEnforcementMessageViewModel"', '"cvNoAds5"'],
    ['"enforcementMessageViewModel"',    '"cvNoAds6"']
  ];

  function rewriteAdKeys(text) {
    if (typeof text !== "string") return text;
    for (var i = 0; i < RENAMES.length; i++) {
      if (text.indexOf(RENAMES[i][0]) !== -1) {
        text = text.split(RENAMES[i][0]).join(RENAMES[i][1]);
      }
    }
    return text;
  }

  // ---- Object pruning ----------------------------------------------------
  // Iterative, depth- and budget-capped so a hooked JSON.parse can never turn
  // into a pathological walk over a multi-megabyte response.
  function prune(root) {
    if (!root || typeof root !== "object") return root;
    var stack = [[root, 0]];
    var budget = 60000;
    while (stack.length > 0 && budget-- > 0) {
      var frame = stack.pop();
      var node = frame[0];
      var depth = frame[1];
      if (depth > 8) continue;

      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) {
          if (node[i] && typeof node[i] === "object") stack.push([node[i], depth + 1]);
        }
        continue;
      }

      for (var a = 0; a < AD_KEYS.length; a++) {
        if (own(node, AD_KEYS[a])) delete node[AD_KEYS[a]];
      }
      for (var key in node) {
        if (!own(node, key)) continue;
        var v = node[key];
        if (v && typeof v === "object") stack.push([v, depth + 1]);
      }
    }
    return root;
  }

  // Cheap gate so we only walk things that look like InnerTube payloads.
  var MARKERS = [
    "playerResponse", "streamingData", "videoDetails", "playabilityStatus",
    "contents", "responseContext", "onResponseReceivedActions",
    "onResponseReceivedEndpoints", "raw_player_response", "args"
  ];

  function looksInteresting(o) {
    for (var i = 0; i < MARKERS.length; i++) if (own(o, MARKERS[i])) return true;
    for (var j = 0; j < AD_KEYS.length; j++) if (own(o, AD_KEYS[j])) return true;
    return false;
  }

  // ---- JSON.parse hook (backstop for XHR/text paths) ---------------------

  JSON.parse = function() {
    var result = _parse.apply(this, arguments);
    if (result && typeof result === "object" && looksInteresting(result)) prune(result);
    return result;
  };

  // ---- Request-side: ask for an ad-free inline playback -------------------
  // Splicing the flag into the serialised body sidesteps YouTube's "locker"
  // script, which defines isInlinePlaybackNoAd as non-writable on the object.

  JSON.stringify = function() {
    var result = _stringify.apply(this, arguments);
    if (typeof result === "string" && result.indexOf('"contentPlaybackContext":{') !== -1) {
      result = result.split('"contentPlaybackContext":{')
                     .join('"contentPlaybackContext":{"isInlinePlaybackNoAd":true,');
    }
    return result;
  };

  // ---- Response-side: fetch ----------------------------------------------

  var RE_INNERTUBE = /\\/youtubei\\/v1\\/(player|next|browse|search|guide|reel\\/reel_watch_sequence)(?:\\?|$)/;

  function urlOf(input) {
    try {
      if (typeof input === "string") return input;
      if (input instanceof Request) return input.url;
      return (input && input.url) || "";
    } catch (_) { return ""; }
  }

  // Rebuild a Response around a rewritten body.
  function rebuild(res, body) {
    var headers = new Headers();
    res.headers.forEach(function(value, name) {
      var lower = name.toLowerCase();
      // These describe the original wire bytes; keeping them would leave the
      // declared length/encoding disagreeing with the body we actually pass.
      if (lower === "content-encoding" || lower === "content-length") return;
      try { headers.append(name, value); } catch (_) {}
    });

    var out = new Response(body, {
      status: res.status,
      statusText: res.statusText,
      headers: headers
    });

    // The Response constructor always produces url:"" and type:"default";
    // restore the real values for callers that inspect them.
    try {
      Object.defineProperties(out, {
        ok:         { value: res.ok },
        redirected: { value: res.redirected },
        type:       { value: res.type },
        url:        { value: res.url }
      });
    } catch (_) {}

    return out;
  }

  var _fetch = window.fetch;
  window.fetch = function(input, init) {
    var url = urlOf(input);
    var pending = _fetch.apply(this, arguments);
    if (!RE_INNERTUBE.test(url)) return pending;

    return pending.then(function(res) {
      if (!res || !res.body) return res;
      var ct = res.headers.get("content-type") || "";
      if (ct.indexOf("json") === -1) return res;

      // Read the body once. The old code used clone(), which buffers BOTH
      // branches in memory and then abandoned the unread one.
      return res.text().then(function(text) {
        return rebuild(res, rewriteAdKeys(text));
      }, function() {
        return res;
      });
    });
  };

  // ---- Response-side: XMLHttpRequest -------------------------------------
  // YouTube uses XHR for some InnerTube calls, and with responseType "json"
  // the native parse bypasses the JSON.parse hook entirely.

  try {
    var XP = XMLHttpRequest.prototype;
    var dText = Object.getOwnPropertyDescriptor(XP, "responseText");
    var dResp = Object.getOwnPropertyDescriptor(XP, "response");
    var _open = XP.open;

    XP.open = function(method, url) {
      try { this.__cvUrl = String(url); } catch (_) {}
      return _open.apply(this, arguments);
    };

    function watched(xhr) {
      return !!xhr.__cvUrl && RE_INNERTUBE.test(xhr.__cvUrl);
    }

    if (dText && dText.get) {
      Object.defineProperty(XP, "responseText", {
        configurable: true,
        enumerable: dText.enumerable,
        get: function() {
          var raw = dText.get.call(this);
          if (!watched(this) || typeof raw !== "string") return raw;
          return rewriteAdKeys(raw);
        }
      });
    }

    if (dResp && dResp.get) {
      Object.defineProperty(XP, "response", {
        configurable: true,
        enumerable: dResp.enumerable,
        get: function() {
          var raw = dResp.get.call(this);
          if (!watched(this)) return raw;
          if (typeof raw === "string") return rewriteAdKeys(raw);
          // responseType "json": mutate in place -- Chromium hands back the
          // same cached object on every read, so this is idempotent.
          if (raw && typeof raw === "object" && !(raw instanceof Blob) &&
              !(raw instanceof ArrayBuffer) && looksInteresting(raw)) {
            prune(raw);
          }
          return raw;
        }
      });
    }
  } catch (_) {}

  // ---- Cold-load globals -------------------------------------------------
  // Real accessors with BOTH a getter and a setter. The previous version
  // installed a setter-only property, so every read before the first
  // assignment returned undefined, and after the first assignment it replaced
  // itself with a plain writable value that was never pruned again.

  function guardGlobal(name) {
    var backing = window[name];
    if (backing && typeof backing === "object") prune(backing);
    try {
      Object.defineProperty(window, name, {
        configurable: true,
        enumerable: true,
        get: function() { return backing; },
        set: function(v) {
          if (v && typeof v === "object") prune(v);
          backing = v;
        }
      });
    } catch (_) {}
  }

  guardGlobal("ytInitialPlayerResponse");
  guardGlobal("ytInitialData");

  // NOTE: deliberately NOT touching Object.prototype. The old
  // adBlocksFound / hasAllowedInstreamAd traps applied to every object in the
  // page and their no-op setters meant the player could never clear its own
  // ad state -- an easy way to deadlock the playback state machine. Those
  // filters have also been obsolete upstream for years.
  //
  // NOTE: also no longer deleting playbackTracking.ptrackingUrl / qoeUrl.
  // Those are QoE telemetry, not ads, and removing them only pushes the
  // player's tracking module into retrying.

  console.log("[ClearView] player-response ad pruning active");
})();`;

try {
  webFrame.executeJavaScript(PAGE_SCRIPT);
  try {
    ipcRenderer.sendToHost("clearview:preload-ready");
  } catch (_) {
    /* host may not be listening */
  }
} catch (err) {
  console.error("[ClearView] failed to install ad pruning:", err && err.message);
}
