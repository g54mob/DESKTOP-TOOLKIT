# GOAL -- Unity3DCustomConsole (CCON)

Read this first in any new session about CCON. It states the purpose, where everything lives,
how the two halves were built, how to verify them, and the decisions that must not be undone.
Details: `README.md` (features, deviations), `protocol.md` (wire format),
`unity-package/API.md` (game-side C# API), toolkit `../AGENTS.md` section "Unity3DCustomConsole".

## 1. Purpose

A Chrome-DevTools-style console for Unity. A game calls `CCON.Log(anyObject, "label")`; a
separate Windows app shows one row per call that expands **lazily, one level per click**, read
live from the running game. It replaces `Debug.Log(obj.ToNSJson())`, which serializes whole
graphs (a cyclic grid ran out of memory), runs every getter, and floods the console.

Two halves, one product:
- **CCON application** -- Electron viewer (GUI) + windowless headless mode + `ccon-query.js`
  so an LLM agent can inspect a running game from a terminal.
- **`com.space_upm.custom_console`** -- the Unity UPM package: the `CCON` API, a TCP client,
  the lazy object expander, loop guards and rich-text helpers.

The invariant: logging is cheap and bounded (one short line per call); the object stays in
Unity; the viewer fetches only what is opened. Getters never run unless asked.

## 2. Where everything lives

| What | Path |
|---|---|
| App root (this folder) | `U:\DESKTOP-TOOLKIT\Unity3DCustomConsole\` (WSL `/mnt/u/DESKTOP-TOOLKIT/Unity3DCustomConsole/`) |
| Package SOURCE (edit here only) | `<app>/unity-package/` (`package.json`, `Runtime/CoreLogic/`, `Runtime/UnityLogic/`, `API.md`, `CHANGELOG.md`) |
| Package COPY projects install | `U:\WORKSPACE\UPM\com.space_upm.custom_console\` -- never edit by hand; `node tools/upm-sync.js` (dry run, exit 1 = drift) then `--write` (`--prune` deletes removed files; Unity-written `.meta` files flow back) |
| Engine-free C# test harness | `<app>/_harness/` (`dotnet run -- test`; compiles `Runtime/CoreLogic/**` only) |
| Built app | `<app>/dist/win-unpacked/Unity3DCustomConsole.exe`, installer `<app>/dist/Unity3DCustomConsole Setup 0.1.0.exe` |
| Agent skill | `U:\WORKSPACE\.agents\skills\unity-ccon\SKILL.md` (one `CCON_APP` path at its top) |
| Test project (user-authorized) | `U:\WORKSPACE\Unity3D-Projects\@CHALLENGE\advent\` (Unity 6000.6.3f1); manifest `"file:../../../../UPM/com.space_upm.custom_console"`; test scene + script `Assets/Advent/custom-console/` (`custom-console-test.unity`, `CCON_ComplexObjectTest.cs`) |
| User-owned code (read only) | advent `Assets/Advent/day-*/` and `Assets/_/_/Scripts/UTIL/UTIL.cs` -- propose edits, never make them |

## 3. How it works (data flow)

```
Unity (package)                                    CCON app (Electron)
CconRuntime starts on domain load / player boot
  CconTransport: TcpClient -> 127.0.0.1:47321 ---->  lib/server.js (loopback only)
  hello {session, project, pid, isPlaying, disabled}  -> a tab per project+process
CCON.Log(obj, label)  (any thread)
  handle table keeps obj; one JSON line:
  {op:log, entryId, label, preview, stack, root:{handle}} -> validated (lib/protocol.js), row
click / ccon-query expand          <---- getProps {handle}
  ObjectExpander: ONE level; plain C# answered on the
  socket thread, Unity objects / getters / calls on the
  main thread (EditorApplication.update / player loop)
  props {items}                     ---->  children rendered + cached
```

- Port 47321 (Unity -> app; env `CCON_PORT` / `CCON.SetPort`); control port 47322 (agents ->
  app), served by the GUI too. JSON lines, 1 MB line cap, `v: 1`, validated both ways.
- A new Unity session (Play start/stop, domain reload) makes older rows stale (read-only).

## 4. The CCON application (how it was built)

Electron, plain JS, no framework, no bundler. Node v24+ in WSL; Electron binaries run on
Windows (WSL cannot reach a Windows process's loopback).

| File | Role |
|---|---|
| `main.js` | window, IPC, starts `lib/server.js` and the control port (`lib/headless.js` with `isGui`) |
| `lib/server.js` | loopback TCP server, line framing, connections |
| `lib/protocol.js` | inbound / outbound message validation (allow-list of ops and fields) |
| `lib/headless.js` | `--headless` mode + control-port commands used by `ccon-query.js` |
| `renderer.js` / `index.html` / `preload.js` | the UI: virtualized rows (one fixed row height), tabs, filters, prompt, menus, test hook `window.__ccon` |
| `theme.json` / `theme-bootstrap.js` | theme tokens (CSS variables) |
| `generate-icon.js` | generates every icon/logo (no hand-made bitmaps) |
| `tools/ccon-query.js` | agent CLI: status / entries / wait / expand / invoke / copy [--full --out] / call / commands / stats / stop / quit; `#<entryId>`; `--project` |
| `tools/harness.js` | end-to-end tests: phase A (GUI + fake Unity), C (headless + ccon-query), B (live Editor) |
| `tools/fake-unity.js`, `tools/shoot.js`, `tools/cdp.js` | fake Unity client, review screenshots, DevTools driver |
| `tools/upm-sync.js` | copies `unity-package/` to `WORKSPACE/UPM/` |

Viewer features: lazy tree (cycles marked `same as ^N`), getters as `(...)` run on click,
chunked big lists, readable stack traces (path:line first, origin tag, engine frames folded, raw view + click-to-copy path:line) + source links, level filters (warnings off by default),
text filter, Follow (only the button / End turn it on), saved sessions, `>` prompt
(`ClassName.CCONIns.Method(args)`), Copy value / Copy value (full depth, `$id`/`$ref`, progress
+ Cancel), Ping, snapshot tags, sticky "CCON Is Disabled" banner, Debug.Log mirror checkbox,
Stop loops, Unity rich text in messages (color / b / i / u / s), temporary favourites
(the star column left of each row, Shift+F, or right-click; gold star + bar; toolbar star button / F2 / Shift+F2 cycle; Clear removes).
Zoom: Ctrl+wheel / Ctrl+= / Ctrl+- / Ctrl+0 (renderer `setZoom`, preload `setZoomLevel` = webFrame, kept
in localStorage `ccon_zoom`; Ctrl+wheel never scrolls the log or pauses Follow).

## 5. The package `com.space_upm.custom_console` (how it was built)

Namespace and asmdef `SPACE_UPM.CustomConsole`, Unity 6000.6+, no dependencies, C# 7.0.
The runtime glue compiles only under `UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION`; `void`
calls are `[Conditional]` (gone in Release); `Over` / `OverTime` / `Tag` work in Release too.

| Folder | Files (role) |
|---|---|
| `Runtime/CoreLogic/` (engine-free, harness-tested) | `ConsoleSession` (protocol, requests, stop / mirror flags), `HandleTable` (handles, 2000-entry ring), `ObjectExpander` (one level), `TypeMemberCache`, `ValueFormatter` (previews, type names, anonymous types), `CopyTextBuilder` (bounded copy), `FullCopyBuilder` (every object once), `SnapshotCloner` (LogSnapshot), `StackFormatter` (+ recursion depth), `CommandParser` / `CommandRegistry` (`CCONIns` calls, no eval), `FloodGuard` (2000 logs/s), `SiteBudget` (Over / OverTime), `RichText` + `RichTag` (`string.Tag()`), JSON reader/writer, index sources, views |
| `Runtime/UnityLogic/` | `CCON` (public facade), `CconRuntime` (lifecycle, Debug.Log mirror, Run In Background, frame stamp, stop rows), `CconTransport` (TCP threads, 5000-line queue), `CconPump` (main-thread request pump) |

Public API (full text with examples: `unity-package/API.md`; `CCON.Help()` logs a cheat sheet):
`Log / Warn / Error(obj, label)` (live), `LogSnapshot(obj, label, depth)` (copy now),
`Over(limit, id)` / `OverTime(seconds, id)` (loop / recursion guards: per call site or shared
id, a new frame = a new run, error row on trip), `ShouldStop()` / `ReqStop` (Stop loops),
`Disable / Enable / IsEnabled`, `IsConnected`, `SetPort`, `Help`,
`"text".Tag("lime" | "#a0b12c", RichTag.bold, ...)`, and `static T CCONIns` in any class to
make its instance methods callable from the prompt in Play mode.

## 6. Build, run, verify

| Step | Command (from the app root unless noted) | Expected |
|---|---|---|
| Run GUI from source | `cmd.exe /c "npx electron ."` or `unity3d-custom-console.cmd` | window, listening on 47321 |
| Headless for agents | `node_modules/electron/dist/electron.exe . --headless [--ccon-log=<jsonl>]` | then `ccon-query.js status` |
| C# core tests | `cd _harness && dotnet run -- test` (Windows dotnet) | `166 passed, 0 failed`, transcript MATCH, 22 compile items |
| GUI + headless tests | `ELECTRON_RUN_AS_NODE=1 WSLENV=ELECTRON_RUN_AS_NODE node_modules/electron/dist/electron.exe tools/harness.js` | `ALL PASS (68 checks)`; A14c / A14c2 (scroll timing) can flake once -- rerun |
| Live Editor suite | `tools/harness.js --unity-project <advent path>` | needs the `custom-console-test` scene open |
| Screenshots | `... electron.exe tools/shoot.js --tag <name>` | `PASS 15 shots`, 0 console errors |
| Package copy | `node tools/upm-sync.js` | `in sync` |
| Installer | `cmd.exe /c "npm run build"` | fails with EBUSY while the packaged viewer runs: ask the user to close it |
| Unity compile | Unity CLI `script recompile` + `recompile_status` (check `editor status` playMode first) | 0 errors |

## 7. Rules that must hold

- Only `ClassName.CCONIns.Method(args)` (literal args, Play mode, main thread); never eval,
  never static or inherited methods. The app binds to loopback only; no secrets anywhere.
- Lazy by design: never send whole graphs at log time; getters only on request.
- Plain C# answered off the main thread; Unity objects / getters / calls only on it.
- Never start Play from the app (stale-code trap); never recompile while the user is in Play
  without asking ("Recompile And Continue Playing" resets runtime state).
- Never close or kill the user's viewer; never edit user-owned scripts; never print
  `Library/Pipeline/.unity-pipeline-port`.
- Generated / edited files are ASCII only; C# follows the workspace conventions (C# 7.0,
  one `///` line per member, camelCase enum values; `RichTag`, not `TagType`, which projects
  reserve for Unity tags). `ReqStop` is a property by explicit user request.
- Package edits: `unity-package/` first, then `upm-sync.js --write`; docs (README, API.md,
  protocol.md, CHANGELOG, toolkit AGENTS.md, the unity-ccon skill) updated with the code.

## 8. Decisions and traps (do not relearn)

- Asset import workers ran the client too and stole the tab -> they never connect.
- Reload mid-Play skipped Play hooks -> Editor pump on `EditorApplication.update`.
- Full-depth copy writes each object once (`$id`/`$ref`), streams chunks on a worker thread.
- `CCON.Log` is live, so per-iteration logs showed the final state -> `LogSnapshot(depth)`;
  previews are log-time. Anonymous `new { }` previews list members with counts.
- Disabled state and mirror flag ride on `hello` / `mirror` requests, never per-call messages.
- Flood guard + Stop loops (socket-thread flag) because a runaway loop freezes the main thread;
  nothing can abort a loop that does not check (no Thread.Abort).
- `Over` first used a 100 ms gap as the run boundary; it missed slow synchronous loops ->
  the run key is now the frame.
- Scripted anchor edits once matched twice (listener pasted into `setFilter`) -> anchor on a
  unique line and check each inserted block occurs once.
- Harness / shoot need a VISIBLE window: with the displays asleep or the window covered, Windows
  occlusion tracking marks it hidden (`document.visibilityState === "hidden"`), rAF stops, rows go
  stale and A14 dies on `scrollToRow` returning null (2026-12-14, looked like a UI regression). Same
  code passed 68/68 when launched with `--disable-features=CalculateNativeWinOcclusion
  --disable-backgrounding-occluded-windows --disable-renderer-backgrounding`.
- UI critique rounds (2026-12-14): pixel icons, red = problem only, measured toolbar folding
  (`fitChrome`), indent guides -- rules in README "The UI".

## 9. Open items

- Package version still 0.1.0 (`CHANGELOG.md` "Unreleased" lists everything since); bump on request.
- `npm audit` reported dev/build-dependency advisories (Electron, tar); not upgraded yet.
- Live suite B has not been re-run since the latest features (needs the test scene open).
