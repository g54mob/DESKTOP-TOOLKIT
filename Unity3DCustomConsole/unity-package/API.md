# CCON API

Everything a game script can call. One static class, `CCON`, in namespace
`SPACE_UPM.CustomConsole`:

```csharp
using SPACE_UPM.CustomConsole;
```

**Where it runs:** the Unity Editor, and player builds with Managed Code Variant
Instrumented / Checked / Debug (`UNITY_INCLUDE_INSTRUMENTATION`). In a Release build every
`void` call below is removed by the compiler (zero cost) and the `bool` calls return `false`.
Every call is safe from any thread and never throws into your code.

| Call | Does |
|---|---|
| `CCON.Log(obj, label)` | logs any object; expanding it later shows its CURRENT state |
| `CCON.Warn(obj, label)` | same, warning level |
| `CCON.Error(obj, label)` | same, error level |
| `CCON.LogSnapshot(obj, label, depth)` | logs a COPY taken now; expanding shows that instant |
| `CCON.Over(limit, id)` | loop / recursion guard: `true` past `limit` passes of this line (or of `id`), or after Stop loops |
| `CCON.OverTime(seconds, id)` | time guard: `true` once this run of the line (or `id`) lasted past `seconds`, or after Stop loops |
| `CCON.ShouldStop()` | `true` after the viewer's Stop loops button (manual brake only) |
| `CCON.ReqStop` | same as `ShouldStop()`, no parentheses: `while (busy && !CCON.ReqStop)` |
| `CCON.Disable()` / `CCON.Enable()` | switch all logging (and the Debug.Log mirror) off / on |
| `CCON.IsEnabled()` | `false` between `Disable()` and `Enable()` |
| `CCON.IsConnected()` | `true` while the viewer app is connected |
| `CCON.SetPort(port)` | reconnect to a viewer on another port |
| `"text".Tag(...)` | wraps text in rich-text tags: `Tag("lime")`, `Tag("#a0b12c")`, `Tag(RichTag.bold, RichTag.underline)` |
| `CCON.Help()` | logs this API as a one-line-per-call cheat sheet (row `CCON.Help`) |
| `static T CCONIns` (your class) | lets the viewer call `T.CCONIns.Method(args)` in Play mode |

---

## Log / Warn / Error

```csharp
public static void Log(object obj, string label = "")
public static void Warn(object obj, string label = "")
public static void Error(object obj, string label = "")
```

Sends one row to the viewer: a one-line preview, the label and the stack trace. Nothing
else is sent until you expand the row; then Unity reads one level of the object at that
moment. Cyclic graphs and huge collections are fine.

- **Classes are live references:** expanding later shows the object as it is NOW.
- **Structs are copied** when logged (`Vector3`, tuples): they show the logged value.
- The **preview** (the row's text) is always from log time.
- `label` is the row's name in the viewer and the key agents query by: keep it unique and
  stable (`"day06.board"`, not `"board"`).

```csharp
CCON.Log(board, "day06.board");                  // expand to walk the grid
CCON.Warn(player.transform, "player.transform"); // Unity objects work too
CCON.Error(exception, "save.load");
CCON.Log(new { RED, BLUE, minRed }, "iter");     // row: {RED: List<..>(3), BLUE: List<..>(1), minRed: (..)}
```

## LogSnapshot

```csharp
public static void LogSnapshot(object obj, string label = "", int depth = int.MaxValue)
```

Deep-copies `obj` right now, on the calling thread, and logs the copy. Use it when the
same object changes after logging (one row per loop iteration).

- `depth` counts the levels the viewer shows: the root is 1, its fields / items are 2, and
  so on. Objects deeper than `depth` stay live references. Default: copy everything reachable.
- Each object is copied once (cycles stay cycles). Unity objects are never copied.
- At most 100,000 objects per call; past that the copy stops and the row says
  `snapshot cut at N objects`. The row shows a `snapshot` tag.
- It costs time in proportion to what it copies: **always pass a depth inside loops.**

```csharp
while (RED.Count > 0)
{
    var minRed = RED.minMaxA(red => red.dist, splice: true);
    CCON.LogSnapshot(RED, "iter", depth: 3);  // list = 1, tuples = 2, their List fields = 3
    // ...
}
```

## Over

```csharp
public static bool Over(double limit, object id = null)   // the compiler fills in method, file and line
```

The one-line guard for loops and recursion. Returns `true` when this line has run more than
`limit` times in the current run, or after the viewer's Stop loops button.

- **Each line counts on its own** (the compiler passes file + line): no reset / create / done.
  Two loops in different methods, or in the same method, never share a count.
- **`id` (optional, any value: `1`, `"solver"`, an enum):** every call with an EQUAL id shares ONE
  budget (cap a whole solver across several loops / methods), and the id is shown in the error
  row. Equal = same value: `1` and `1` share, `"a"` and `"a"` share however the string was built;
  `1`, `"1"` and `1L` are three different ids. Without an id the line is the key, and calls
  without an id never touch an id's budget.
- **Keep the id fixed.** `CCON.Over(1e5, "step" + i)` inside the loop makes a new id every pass,
  so no budget ever grows and the guard never trips. Use a constant id, or none.
- **A run = one Unity frame** (one Editor update in Edit mode). A loop that freezes Unity runs
  inside one frame, however slow each pass is, so it counts up and trips; your next click or
  call comes in a later frame and starts at 0. A coroutine that yields gets a fresh count each
  frame (it does not freeze Unity). On worker threads a run lasts the whole thread.
- Nested loops: the inner line counts all its passes in the run (outer x inner).
- Recursion: put it at the top; it counts calls, like Python's recursion limit (1000).
- When it trips: one error row `CCON.Over` with the line, the count, `recursion depth N`
  and the stack -- the result after that point is partial, treat it as a failure.
- Works in Release builds too (count only; one `Debug.LogError` per run). About 50-70 ns per call.

```csharp
while (RED.Count > 0)
{
    if (CCON.Over(1e4)) break;          // replaces ITER.iter_inc(1e4) || CCON.ShouldStop()
    // ...
}

for (...) { if (CCON.Over(1e6, "solver")) break; /* phase 1 */ }   // one shared budget of 1e6
for (...) { if (CCON.Over(1e6, "solver")) break; /* phase 2 */ }   // for both loops together

int Walk(Node node, int depth)
{
    if (CCON.Over(1000)) return depth;  // Python-like recursion limit
    return Walk(node.next, depth + 1);
}
```

## OverTime

```csharp
public static bool OverTime(double seconds, object id = null)   // caller filled in by the compiler
```

The time version of `Over`: `true` once this line's run has lasted longer than `seconds`
(the clock starts at the run's first pass), or after Stop loops. Same rules as `Over`: one
clock per line, an `id` shares one clock across lines, a new frame starts a new run, one
`CCON.Over` error row per run (`still running after N ms`), works in Release builds.

```csharp
while (open.Count > 0)
{
    if (CCON.OverTime(5)) break;        // give the path search 5 s, then fail loudly
    // ...
}
if (CCON.Over(1e6) || CCON.OverTime(5)) break;   // both budgets: whichever comes first
```

Time budgets depend on the machine (a slower PC stops earlier); prefer `Over` when you need
the same result on every run, and `OverTime` when you only care about not waiting forever.

## ShouldStop

```csharp
public static bool ShouldStop()   // the compiler fills in the calling method, file and line
```

Returns `true` after the viewer's **Stop loops** button (or `ccon-query stop`). It works
even while your loop freezes Unity, because the request is handled on CCON's own socket
thread. It turns back to `false` once a loop has seen it (or 2 s later if none checks).

- Cost while no stop is pending: one flag read, no allocation. Fine in hot loops.
- The viewer logs which loop stopped (rows labelled `CCON.Stop`): method, file, line,
  `recursion depth N` for recursive methods, then a summary with how often each place saw it.
- It only stops code that checks it; keep your own iteration / depth guard as well.

```csharp
while (true)
{
    if (ITER.iter_inc(1e3) || CCON.ShouldStop()) break;   // automatic + manual stop
    for (int i = 0; i < count; i++)
    {
        if (CCON.ShouldStop()) break;                     // inner loop gets its own CCON.Stop row
        // ...
    }
}

int Walk(Node node, int depth)
{
    if (CCON.ShouldStop() || depth > 10000) return depth; // recursion: check at the top
    return Walk(node.next, depth + 1);
}
```

## ReqStop

```csharp
public static bool ReqStop { get; }   // "request stop": same value as ShouldStop()
```

Short form for loop conditions. `true` means a stop was requested, so negate it:

```csharp
while (RED.Count > 0 && !CCON.ReqStop) { /* ... */ }
```

Same `CCON.Stop` rows as `ShouldStop()`. A property gets no compiler caller info, so the
line is read from the stack -- only while a stop is pending; otherwise it is one flag read.

## Disable / Enable / IsEnabled

```csharp
public static void Disable()
public static void Enable()
public static bool IsEnabled()
```

`Disable()` makes every `Log` / `Warn` / `Error` / `LogSnapshot` call and the Debug.Log
mirror return at once (one flag check). The viewer shows a sticky **CCON Is Disabled**
banner, also when it connects later. `Enable()` turns everything back on. Enabled by default.

```csharp
void Start()
{
    if (!Application.isEditor) CCON.Disable();   // e.g. silence an instrumented build
}
```

The viewer's **Debug.Log mirror** checkbox only controls Unity's own console lines;
`Disable()` always wins over it.

## IsConnected

```csharp
public static bool IsConnected()
```

`true` while the viewer app is running and connected. Logging does not need it: rows logged
while the viewer is closed wait in a queue (newest 5000 lines) and arrive when it opens.

```csharp
if (CCON.IsConnected()) CCON.Log(BuildExpensiveReport(), "report");  // skip costly work offline
```

## SetPort

```csharp
public static void SetPort(int port)
```

Reconnects to a viewer on another port. The default is 47321; the environment variable
`CCON_PORT` (set before Unity starts) changes it without code.

```csharp
CCON.SetPort(47400);   // a second viewer started with --ccon-port=47400
```

## Help

```csharp
public static void Help()
```

Logs one row, labelled `CCON.Help`: every public call, what it does, and why / where to use
it. Handy when you forget a name; removed from Release builds like `Log`.

```csharp
CCON.Help();
```

## Tag (string extension)

```csharp
public static string Tag(this string text, params RichTag[] TAG)
public static string Tag(this string text, string color, params RichTag[] TAG)
```

Wraps text in Unity rich-text tags for `CCON.Log` and `Debug.Log`. `color`: one of Unity's named
colors (`"lime"`, `"cyan"`, any case) or `#rgb` / `#rgba` / `#rrggbb` / `#rrggbbaa`; an invalid
color is left out (no broken tag). `RichTag`: `bold`, `italic`, `underline`, `strikethrough` and
the same named colors. Each tag wraps the previous result (the last one is outermost).

```csharp
CCON.Log("hp ".Tag(RichTag.bold, RichTag.lime) + "mana".Tag("#a0b12c", RichTag.italic), "stats");
Debug.Log("[save] ".Tag("cyan") + "done".Tag(RichTag.underline));
```

The CCON viewer renders color, bold, italic, underline and strikethrough. Unity's own console
renders color, bold and italic; it shows `<u>` / `<s>` as raw text.

## Calling your methods from the viewer: `CCONIns`

Declare a static field (or property) named exactly `CCONIns` in your class and set it.
In Play mode, the viewer's `>` prompt (and `ccon-query call`) can then run any instance
method declared in that class, private ones too:

```csharp
public class Advent_Day_06 : MonoBehaviour
{
    static Advent_Day_06 CCONIns;                 // the name is the opt-in; any visibility
    void Awake() => CCONIns = this;

    void Rerun() { /* ... */ }
    int Add(int a, int b) => a + b;
}
```

```text
> Advent_Day_06.CCONIns.Rerun()
> Advent_Day_06.CCONIns.Add(2, 3)        -> 5 (an expandable row)
```

- Exactly one form: `ClassName.CCONIns.Method(args)`, Play mode only, on Unity's main thread.
- Arguments are literals only: numbers, `"strings"`, `true` / `false`, `null`, enum names.
  It is not an eval: no expressions, no static methods, no inherited Unity / .NET methods.
- `CCONIns` is read on every call: null or destroyed gives a clear error row.

## Limits worth knowing

| Limit | Value |
|---|---|
| Log calls let through per second (flood guard; the rest are skipped and counted in one error row) | 2000 |
| Logged objects Unity keeps expandable (older rows become "handle released") | newest 2000 |
| Unsent lines queued while the viewer is closed or busy (oldest dropped, then reported) | 5000 |
| Objects per `LogSnapshot` call | 100,000 |
| Viewer port / agent control port | 47321 / 47322 |

A new Unity session (Play start or stop, a script reload) makes older rows read-only
("stale"): what you already expanded stays visible, nothing more can be fetched.
