# Unity3DCustomConsole

> New session? Read [`GOAL.md`](GOAL.md) first: purpose, paths (app, package source, the
> `WORKSPACE/UPM` copy), architecture, verification and the decisions that must hold.

A Chrome-DevTools-style console for Unity. `CCON.Log(anyObject)` in a running game
(Editor or a development player) shows a row in this Electron window. The row expands
lazily, **one level per click**, however deep or cyclic the object is: fields are read
on expand, properties show as `(...)` and run only when clicked, lists are chunked
(`[0 ... 99]`), dictionaries list their keys, statics sit under `[static]`, and a cycle
back to an ancestor says `same as ^N`.

Why lazy: serializing an object graph up front explodes on real data. Day-06's cyclic
`Node.NEIGHBOUR` grid through Newtonsoft (`ReferenceLoopHandling.Ignore`) writes every
self-avoiding walk -- 2,111 Node objects on a 4x4 grid, 13,591 on 4x5 -- and runs out of
memory on 14x9. Here the same Board expands 51 levels deep with about 180 handles and
2.4 MB of managed growth (harness checks B09-B12).

```
Unity3DCustomConsole/
  main.js preload.js renderer.js index.html theme.json theme-bootstrap.js generate-icon.js
  lib/server.js lib/protocol.js     TCP server + validation of every message (protocol.md)
  tools/harness.js fake-unity.js shoot.js cdp.js
  unity-package/                    com.space_upm.custom_console (the Unity client)
  _harness/                         dotnet tests for unity-package/Runtime/CoreLogic
  unity3d-custom-console.cmd        double-click launcher (needs ..\node-paths.cmd)
```

## Run the app

```bash
cd /mnt/u/DESKTOP-TOOLKIT/Unity3DCustomConsole
cmd.exe /c "npm install"
cmd.exe /c "npx install-electron --no"   # Electron 43+ fetches its binary lazily
cmd.exe /c "npx electron ."              # or double-click unity3d-custom-console.cmd
cmd.exe /c "npm run build"               # -> dist/Unity3DCustomConsole Setup 0.1.0.exe
```

Never run the Linux `npm` in this folder (see the root AGENTS.md). Settings
(`settings.json`, the port) and saved sessions (`sessions/`) live next to the app in
dev and in `%APPDATA%\unity3d-custom-console` when packaged. The server listens on
`127.0.0.1:47321` (Settings -> Port).

## Use it from Unity

1. Projects install the copy in `WORKSPACE/UPM/com.space_upm.custom_console/` (Package
   Manager -> `+` -> Install package from disk -> its `package.json`; advent uses
   `"file:../../../../UPM/com.space_upm.custom_console"`). `unity-package/` here is where the
   package is developed and tested; after changing it run `node tools/upm-sync.js` (dry run,
   exit 1 = drift) and then `--write`. Unity 6000.6 or newer.
2. In any script (every call with an example: `unity-package/API.md`): `using SPACE_UPM.CustomConsole;` then
   `CCON.Log(obj, "label")`, `CCON.Warn(...)`, `CCON.Error(...)` -- any thread.
3. Every Unity console line (`Debug.Log*`) is mirrored too. `CCON.Disable()` at run time makes
   every log call (and the mirror) return at once; the viewer shows a sticky "CCON Is Disabled"
   banner and a `disabled` tab tag (whatever the level filters; also when it connects later);
   `CCON.Enable()` resumes, `CCON.IsEnabled()` reports it. Release builds compile CCON out entirely.
   The toolbar's **Debug.Log mirror** checkbox (on at start) turns only the mirror off or on for
   every connected Unity process; Unity then skips those lines at the source. Order of checks for a
   console line: `CCON.Disable()` first, then the checkbox.
   **Loop guard:** `if (CCON.Over(1e3)) break;` (or `return;` atop a recursive method) trips past
   1000 passes of that line in one run (a new Unity frame starts a new run), also on Stop loops, and
   logs a `CCON.Over` error row with the line and recursion depth. Works in Release builds too.
   `CCON.Over(1e6, "solver")`: every call with that id shares one budget (several loops / methods).
   `CCON.OverTime(5)`: the same guard with a time budget (this run of the line lasted > 5 s).
   **Runaway loops:** a flood guard lets 2000 log calls per second through (`CCON.Log*`, snapshots
   and the mirror together); the rest return before any work and one error row reports how many
   were skipped. The toolbar's **Stop loops** button (agents: `ccon-query stop`) makes
   `CCON.ShouldStop()` return true -- set on Unity's socket thread, so it reaches a loop that is
   freezing the main thread: `if (ITER.iter_inc(1e3) || CCON.ShouldStop()) break;`. Rows labelled
   `CCON.Stop` say which loop stopped: one per call site on first sight (`Stopped by
   CCON.ShouldStop() at GetPath (Day06.cs:57)`, plus `recursion depth N` and the stack), then a
   summary with how often each site saw it (or "nothing checked ... no loop was stopped"). Loops that do
   not check it cannot be stopped from outside (no safe way exists), and an endless recursion still
   overflows the stack: guard those with a depth or iteration limit.
4. **Unity rich text** in messages (`Debug.Log("x".colorTag("red"))`, `CCON.Log("<b>x</b>")`) renders
   like Unity's console: `<color=name|#rgb[a]|#rrggbb[aa]>` (Unity's 22 named colors), `<b>`,
   `<i>`; open tags carry to later lines. `<size>`, `<material>`, `<quad>` are dropped (rows keep one
   height); unknown tags (`List<int>`), bad colors and unmatched closers stay literal text. The
   filter matches the visible text; Copy message copies the raw text, tags included. `<u>` and
   `<s>` render too. Build tags with `"text".Tag("lime", RichTag.bold)` (package, `API.md`).
   **Favourites:** the star left of a row, Shift+F on the selected row, or right-click -> Favourite stars it (gold star + bar); the toolbar
   star button / F2 / Shift+F2 jump between them; Clear removes them (temporary, not saved).
5. **Stack traces** open readable by default: each frame in your code shows `Assets/.../File.cs:104`
   first (folder dim, file link-colored, line bold), then `Method()` and its class; the first one is
   tagged **origin** (where it happened); coroutine bodies read `Logic() coroutine`; Unity / engine
   frames and frames without source (`<hash>:0`) fold into one row. Click a frame: its absolute
   `path:line` goes to the clipboard (IDE go-to). Right-click: **Raw stack trace** (Unity's text,
   also one click on a folded row), **Copy source location**; Copy stack trace stays raw. The row's
   source link prefers your own code over `Packages/` frames.
6. `CCON.Log` keeps a live reference (expanding shows the value NOW). To keep the value as it was
   at that instant, use `CCON.LogSnapshot(obj, label, depth = int.MaxValue)`: a deep copy made on
   the calling thread (each object once, cycles kept, Unity objects stay references, 100,000-object
   budget). `depth` counts the levels the viewer shows; deeper stays live. Rows get a `snapshot` tag.

### The `>` prompt: call game code from the viewer

One rule, Play mode only: **`ClassName.CCONIns.MethodName(args)`**. A class opts in by declaring a
static field or property named `CCONIns` (any visibility) and setting it, usually in `Awake`.
Type the call at the prompt under the log and press Enter; the return value arrives as a normal,
expandable row labelled `> <your text>`.

```csharp
public class Advent_Day_06 : MonoBehaviour
{
    /// <summary>Prompt target.</summary>
    static Advent_Day_06 CCONIns;
    /// <summary>Called as Advent_Day_06.CCONIns.Rerun()</summary>
    void Rerun() { StopAllCoroutines(); StartCoroutine(STIMULATE()); }
    /// <summary>Called as Advent_Day_06.CCONIns.Spawn("Box")</summary>
    GameObject Spawn(string name) { var c = GameObject.CreatePrimitive(PrimitiveType.Cube); c.name = name; return c; }
    /// <summary>Registers the prompt instance.</summary>
    void Awake() => CCONIns = this;
}
```

- Callable: every instance method declared in that class (private too) and in its own-code base
  classes. Never static methods, never inherited `MonoBehaviour` / `System` methods.
- `CCONIns` is read on every call: null (no `Awake` yet) or destroyed -> a clear error. Keeping
  it to one instance is the class's job; CCON calls whatever it holds.
- Anything else (`Name()`, `Type.Name()`, `Type.Ins.Name()`) is refused with the rule spelled out.
- Up/Down recalls history, Tab completes, the hint shows the signature, and typing anywhere in
  the log focuses the prompt. Arguments: numbers, `"strings"`, `true/false`, `null`, enum value
  names; optional parameters work. Calls run on Unity's main thread.

This is deliberately **not** a C# eval like a browser console's JavaScript: whatever reaches the
port could then run any code inside your game, and players have no runtime C# compiler. Only
the methods you mark are reachable. For arbitrary Editor code use the Unity CLI `script eval`.

### Headless mode (agents and scripts)

```bash
node_modules/electron/dist/electron.exe . --headless [--ccon-log=<file.jsonl>] [--ccon-port=47321] [--ccon-control=47322]
"/mnt/c/Program Files/nodejs/node.exe" tools/ccon-query.js status
"/mnt/c/Program Files/nodejs/node.exe" tools/ccon-query.js expand day06.board B_flat "[0]" NEIGHBOUR
"/mnt/c/Program Files/nodejs/node.exe" tools/ccon-query.js expand "#37"   # entryId 37: one iteration of a repeated label
```

The GUI viewer serves the same control port (Unity port + 1) while it is open, so agents can
query it as you watch (`--no-ccon-control` turns that off). With several Editors connected, add
`--project <part of the path>`; an ambiguous query is refused, never guessed.

No window; every message is appended to the JSONL file, and `tools/ccon-query.js` (Windows
node: WSL cannot reach Windows loopback) answers `status`, `entries`, `wait`, `expand`,
`invoke`, `copy` (`--full --out <file>` writes the whole value to a file), `call`, `commands`, `stats`, `quit` with one bounded JSON reply. The agent
recipe is the workspace skill `unity-ccon` (`WORKSPACE/.agents/skills/unity-ccon/SKILL.md`).

Details that matter:

- Classes are logged as **live references** (expanding later shows the current
  values); structs are **boxed snapshots** (the value at log time).
- Getters never run on expand. `Renderer.material`, `MeshFilter.mesh` and
  `Camera.main` have side effects; they run only when you click `(...)`. Proven by
  harness B31/B32: expanding a MeshRenderer leaves the Material count unchanged,
  invoking `.material` adds exactly one `(Instance)`.
- A destroyed `UnityEngine.Object` reads `null (destroyed)`.
- A new Unity session (Play start/stop, domain reload) makes older rows **stale**:
  everything already expanded stays readable, nothing new can be fetched. A dashed
  divider marks the boundary.
- Requests are answered on Unity's main thread. In Play mode the client sets
  `Application.runInBackground = true` while connected so a focused viewer does not
  freeze the game. An unfocused Edit-mode Editor does not tick, so Edit-mode
  expansions wait until it does.
- Logging stays cheap and safe: a log written right before a main-thread stall is
  delivered during the stall (B39), because a background thread owns the socket.
- Release builds: the client compiles only under
  `UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION` (the Instrumented, Checked and Debug
  Managed Code Variants). `CCON.*` calls are `[Conditional]`, so in a Release variant
  the call sites and their arguments vanish.

## The UI

Tabs (one per Unity instance: project + Editor/player), filter (label, value, type;
Ctrl+F, Esc clears), Logs/Warnings/Errors toggles with counts, Follow (End; scrolling up
pauses it), Clear (Ctrl+L), Save/Load sessions (Load lists title, date, entry count;
Delete takes two clicks). Rows: click to expand, `(...)` to run a getter, the source
link opens the stack, right-click for Copy value (3 levels, fields only), Copy message /
stack, Ping in Unity Editor (selects the object), and **Copy value (full depth)**: the whole object
graph, every object written once (`"$id"` / `{"$ref": n}` for repeats, so cycles stay finite),
streamed from Unity with a progress bar and Cancel, capped at 32M characters. Keyboard: Up/Down select,
Right expands or runs a getter, Left collapses or goes to the parent. Zoom: Ctrl+wheel, Ctrl+= / Ctrl+-,
Ctrl+0 resets (page zoom in x1.2^0.5 steps, kept across launches like markdown-viewer; a `zoom N%`
status segment shows while zoomed and resets on click). The status bar
shows connection, instance, Unity version, session, the selected path, entries/s,
entry counts and follow state.

The list is virtual: 100,000 rows scroll at ~8 ms per frame with 44 DOM rows (A22/A23).

Colours, fonts, cursors and metrics all live in `theme.json` (dark palette); `index.html` only
aliases them and composes the bevels. The look is the house retro-Windows chrome shared with
markdown-viewer / general-utils / asset-viewer: square 2px bevels, charcoal faces, a black log
well, red accent, Consolas, and the generated pixel cursors (`assets/cursor-*.png`).

UI rules (from the 2026-12-14 critique rounds):

- **Icons are generated pixel art** (`generate-icon.js` `ICONS`, coloured from `theme.json`):
  toolbar, level gutter, tab badge, check box, tab close. Each is written at 1x / 1.25x / 1.5x / 2x
  and used through CSS `image-set` classes (`.ico-<name>`), never a font glyph (glyph fallbacks came
  from different fonts and the Follow arrow read as "I").
- **Red means a problem** (error rows, error count / badge) plus one accent mark per component
  (active tab rule, selection bar, origin tag, menu highlight) -- and, by the user's call
  (2026-12-14), the Stop loops octagon, which is always red (a stop request latches the button for
  2 s). Selection is a neutral band, toasts are neutral with a green LED, level counts take their
  level colour (zero is dim), link hovers brighten. The favourite star, Save floppy and Load folder
  are monochrome grey like the other toolbar glyphs (the saved-tab marker reuses the floppy).
- **Narrow windows never lose a control.** `fitChrome()` (renderer.js) folds toolbar labels one step
  at a time (`#toolbar.f1` .. `f8`) only while the row overflows or the filter is under 200 px; level
  labels go last and the mirror box always keeps a word. Tabs shrink sub-label first and below 700 px swap it for an E / P tag (dot,
  badge and close stay; the strip fades when tabs are hidden); the status-bar toast only takes free space;
  milliseconds, the mirrored-call chip, session id and Unity version fold away by window width, long
  source names keep their end (`...ObjectTest.cs:68`), and the filter hint is the longest that fits
  whole (`fitPlaceholder`).
- **Mirrored lines are quiet:** plain `Debug.Log` / `LogWarning` / `LogError` rows get no chip (the
  gutter and tint already say the level; the time tooltip names the call); only unusual origins do
  (`exc`, `assert`). Stop loops is a stop-sign octagon so it never reads like Clear's slashed ring.
- Trees: per-level indent guides (`--guide`), members on a lifted band (`--row-child`), getters as
  raised `(...)` chips, thousands separators on counts and chunk ranges (display only).

## Verify it yourself

| What | Command (from this folder) | Expect |
|---|---|---|
| syntax | `for f in *.js lib/*.js tools/*.js; do node --check $f; done` | silent |
| ASCII | `LC_ALL=C grep -rlP '[^\x00-\x7F]' --include=*.js --include=*.html --include=*.json --include=*.cs --include=*.md . --exclude-dir=node_modules --exclude-dir=dist` | no files |
| CoreLogic | `cd _harness && "/mnt/c/Program Files/dotnet/dotnet.exe" run -- test` | `166 passed, 0 failed`, transcript MATCH, 22 compile items |
| app + fake Unity, headless | `ELECTRON_RUN_AS_NODE=1 WSLENV=ELECTRON_RUN_AS_NODE node_modules/electron/dist/electron.exe tools/harness.js` | `ALL PASS (68 checks)` (phase A 52 + C 16) |
| app + live Editor | same, plus `--unity-project 'U:\WORKSPACE\Unity3D-Projects\@CHALLENGE\advent'` (Editor open, stopped, `custom-console-test` scene active) | adds phase B (live Play, pause, prompt commands, domain reload) |
| UPM copy | `node tools/upm-sync.js` | `in sync` |
| screenshots | `... electron.exe tools/shoot.js --tag <name> [--width --height --scale 1.5]` | `shots/<name>/*.png`, `report.json` pass |

Harness phase B drives the Editor through the Unity CLI (Play, stop, a forced domain
reload, Play again) and restores auto-tick / run-in-background afterwards.

## Deviations, stated out loud

- **Hand-written JSON writer/reader** in the package (`JsonWriter`, `JsonReader`)
  instead of the house "never manual JSON / `.ToNSJson()`" rule: the package has no
  dependencies by rule, Newtonsoft is exactly what fails on these graphs, and the wire
  must stay ASCII with capped lines. No `PhaseXLOG` either (no DataService
  collections to snapshot); `HandleTable.GetSnapShotForTest()` uses the same writer.
- **`DEVELOPMENT_BUILD` replaced by `UNITY_INCLUDE_INSTRUMENTATION`**: Unity 6000.6
  deprecates `DEVELOPMENT_BUILD` (analyzer warning UAC0009 on every use), so the
  brief's `#if UNITY_EDITOR || DEVELOPMENT_BUILD` would have left 13 warnings in the
  console. Consequence: the package floor is `"unity": "6000.6"`, not the skill
  default 6000.5.
- **No GameEvents / SubManager / Orchestrator roles**: a tool package has no game
  systems to decouple; the outbound seam is plain delegates (`SetDestroyedProbe`,
  `SetPingHandler`) set once by `CconRuntime`.
- **`CCON` is all caps** (the name the brief asked for), not PascalCase.
- **Static state in Core** (`TypeMemberCache`, `ValueFormatter` caches and the
  destroyed probe) -- per-type reflection caches are the point of the design.
- **Threads, not async/await**, in the transport (the brief allowed async there; plain
  threads were simpler and need no SynchronizationContext).
- Test fixtures in advent use C# properties on purpose (the getter path is what is
  under test) and share one file (`CCON_TestFixtures.cs`, each type < 20 lines).
- Extra files beyond the planned layout: `theme-bootstrap.js` (house theming
  pattern), `tools/cdp.js` (shared by harness and shoot), package `CHANGELOG.md` and
  `LICENSE.md` (UPM skill), `.gitignore`.

## Known limits

- An unfocused Edit-mode Editor answers requests only when it ticks.
- `ToString()` overrides are called for previews; a pathological `ToString` is the
  one thing the expander cannot protect against.
- Dictionaries and `[enumerate]` results are snapshots taken at expansion time; lists
  and objects are live.
