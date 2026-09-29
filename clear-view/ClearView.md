# ClearView -- incident log and troubleshooting reference

Durable notes for this app. The operational rules extracted from these
incidents live in the repo-root `AGENTS.md` ("Ad Blocking / Embedded YouTube");
this file is the evidence behind them, so a future session can tell what was
actually measured from what was merely assumed.

---

## 2026-09-20 -- YouTube error 282054944, "Something went wrong"

### Symptom

Every watch page renders, inside the normal YouTube shell, the text:

```
Something went wrong. Please try again later.
282054944
Learn more
```

Reported characteristics, all confirmed:

- Reloading does NOT clear it.
- EVERY video fails, not one particular video.
- It clears by itself after a day or so.
- Seen at least twice, with the SAME error number both times (282054944 is a
  fixed error class, not a random request id).

Screenshot of the original report:
`Documents/ig/impl/META-DATA-FOR--IMPL/_temp/history/clearView-error.png`

### Root cause

**A poisoned persisted YouTube session** in
`%APPDATA%/clearview/Partitions/youtube` (cookies + storage for the
`persist:youtube` partition).

It is NOT ad blocking, NOT the machine's IP, and NOT the corporate PAC proxy.

### The measurement that proves it

Same video, same machine, same network, within the same minute. The failing
profile was copied out of `%APPDATA%/clearview` and driven with
`--user-data-dir=<copy>` so the live app was never disturbed:

| profile | ad blocking | result |
|---|---|---|
| saved `persist:youtube` | on | error 282054944, `ytcfg.GL = AU`, `playabilityStatus ERROR` |
| saved `persist:youtube` | off | SAME error -- rules ad blocking out |
| saved, after `youtube:reset-session` | on | plays, `ytcfg.GL` back to `IN` |
| fresh empty profile | on | plays |

Supporting detail from the captured failure:

- Learn-more target:
  `support.google.com/youtube/?p=player_error1#zippy=%2Cupdate-your-browser`
  -- a PLAYER error pointing at "update your browser", not an abuse block.
- Error element: `yt-player-error-message-renderer`.
- `playabilityStatus` was `ERROR`; the document itself returned HTTP 200.
- The failing session reported country `AU` while a clean one on the same
  connection reported `IN`. The stale geo travels in the cookies, which is why
  a fresh session flips it back.

### Fix

`youtube:reset-session` in `main.js` -- `clearStorageData` over the partition's
cookies, localstorage, indexdb, serviceworkers and cachestorage, plus
`clearCache()`. Nothing else is touched: `history.json` lives outside the
partition and survives, and sign-in is not a consideration because Google
refuses OAuth from embedded Chromium anyway.

Reached three ways:

1. Automatically -- rung 2 of the recovery ladder in `index.html`
   (`checkForErrorPage` -> `runRecovery`), about 5 seconds after a failed load.
2. Manually -- right-click the header -> "Reset YouTube Session".
3. By hand -- delete `%APPDATA%/clearview/Partitions/youtube` with the app shut.

### How to detect it (and the traps)

Use either of these, both read off the captured failure:

```js
window.ytInitialPlayerResponse.playabilityStatus.status === "ERROR"
document.querySelector("yt-player-error-message-renderer")
```

Do NOT use any of the following -- each was tried and each is wrong:

| tempting check | why it fails |
|---|---|
| "is the YouTube app shell missing?" | the error renders INSIDE the normal shell, masthead and all |
| "is `#movie_player` missing?" | the dead player element is still in the DOM (`hasPlayer: true`) |
| matching the message text | localised, and the phrase also occurs in healthy pages' DOM |
| `did-fail-load` / HTTP status | the document is a perfectly ordinary 200 |

### Recovery ladder (index.html)

Each rung discards more state; rung 2 is the one that fixes this incident.

| rung | action | note |
|---|---|---|
| 1 | reload | covers a genuinely transient failure |
| 2 | reset YouTube session | THE fix for 282054944 |
| 3 | pause network ad blocking | last resort, different class of refusal |
| 4 | stop, show a manual RETRY | endless retries cannot fix an old Chromium |

### Residual risk

YouTube's own link for this error says "update your browser". The app pins
Electron `^35.1.2` = Chromium 134. The session reset removes the state that
carries the refusal, but an ageing Chromium is why the session goes bad in the
first place, so expect recurrence until Electron is upgraded. That upgrade is
the durable fix; the ladder only guarantees the failure no longer sticks.

### Wrong turn taken (recorded so it is not repeated)

The first diagnosis blamed YouTube's ad-block detection: ClearView was
trivially detectable (`window.google_ad_status` undefined, blocked requests
failing with `net::ERR_BLOCKED_BY_CLIENT`), and Google's own help page for this
message lists "turn off ad blockers" as a remedy. That reasoning was plausible
and WRONG -- switching ad blocking off entirely reproduces the error exactly.
The lesson: this error was only ever settled by capturing a live failure and
A/B-ing one variable at a time against it, never by reasoning from symptoms.

---

## Secondary findings from the same investigation

Real bugs found while chasing the above. None of them caused 282054944, all are
worth keeping fixed.

1. **The ad-block "inert stubs" never worked.** `blockResponseFor` redirected
   to `data:` URLs so the player would see an empty success. Chromium's
   `IsSafeRedirectTarget` rejects `data:` as a redirect target for every
   resource type -- not just frame navigations as the old comment assumed -- so
   all three stubs were silently identical to `{ cancel: true }`. Verified
   directly: the redirect produced `ERR_BLOCKED_BY_CLIENT` and
   `window.google_ad_status` stayed undefined.
   Replaced with the privileged `cvstub://` scheme, which IS a legal redirect
   target: verified `google_ad_status = 1`, blocked `fetch` -> `200`, blocked
   image -> a 1x1 gif that loads.
2. **`window.google_ad_status` was undefined**, the loudest ad-block tell there
   is. `ad_status.js` is now answered with `window.google_ad_status=1;`.
3. **UA / client-hint mismatch.** The UA was pinned to `Chrome/131` on a
   Chromium 134 build, while `Sec-CH-UA` is generated from the real engine and
   cannot be overridden by `setUserAgent`. Now built from
   `process.versions.chrome`.
4. **No single-instance lock.** Two copies share `%APPDATA%/clearview` and
   Chromium can only hold the cookie DB lock once; the loser runs on a cookie
   jar that never persists (observed: cookie count 0, `Unable to move the
   cache`, quota DB resets). Added `app.requestSingleInstanceLock()`; the
   second copy now focuses the first and exits without wiping `assets/`.
5. **Latent hazard: the npx cache holds `electron@^43.3.0`.** `clear-view.cmd`
   runs `npx electron .`, which today resolves to the project's local v35.1.2
   (checked: `npx electron --version` -> v35.1.2). If `node_modules` is ever
   missing, npx would silently run the cached 43.x instead -- a different
   Chromium than the app is tested against. Run `npm install` before
   `clear-view.cmd` on a fresh copy.

---

## Re-diagnosing this app from scratch

The app cannot be inspected with DevTools alone while it is running, and a
second copy is blocked by the single-instance lock. The working recipe:

```bash
# 1. separate profile (dodges the lock) + CDP
./node_modules/.bin/electron.cmd . \
  --user-data-dir="$TEMP/cv-probe" --remote-debugging-port=9333

# 2. drive it from Node 24 (global WebSocket, no dependencies)
#    http://127.0.0.1:9333/json/list -> pick the target:
#      url matching index.html  -> the ClearView host page
#      url matching youtube.com -> the guest webview
#    then Runtime.evaluate over the websocket
```

The host page's top-level `var`s are globals, so `tabs`, `activeId`,
`checkForErrorPage`, `ERROR_PROBE_JS` and `window.clearview.*` are all directly
callable from `Runtime.evaluate` -- which is how the recovery ladder was tested
by stubbing `webview.executeJavaScript` to report `"error-page"`.

To reproduce a profile-specific failure without disturbing the running app,
copy `%APPDATA%/clearview/Partitions` into a temp dir and point
`--user-data-dir` at it. The copy fails with "Device or resource busy" while
the app is actively writing the cookie DB; retry or close the app.
