# Unity3DCustomConsole protocol v1

TCP on `127.0.0.1` only. The **Electron main process is the server** (default port
47321, Settings in the app; Unity side: `CCON_PORT` environment variable or
`CCON.SetPort(port)`), every Unity instance is a client. Unity's Mono cannot host a
WebSocket server (`HttpListenerContext.AcceptWebSocketAsync` throws), which is why the
direction is this way round.

Framing: one UTF-8 JSON object per line (`\n`). Every message carries `"v": 1` and
`"op"`. Unity escapes every non-ASCII character as `\uXXXX`, so the wire is ASCII.

Limits and validation (both ends):

- A line longer than 1 MB is dropped whole, up to its newline, and counted as invalid.
- `lib/protocol.js` type-checks every field of every inbound message and copies only
  the known keys into a fresh object. Bad JSON, a wrong type, a missing field or an
  unknown op is ignored, logged by main, and counted in the status bar.
- Every request the renderer wants to send is validated again in main before it
  reaches a socket.
- Unity ignores unknown ops and malformed requests (no reply).

## Obj (a value descriptor)

```
Obj = { handle: int | null, type: string, preview: string, hasChildren: bool,
        count?: int, unity?: bool }
```

- `handle` is set only when `hasChildren`; primitives, strings, enums, `null` and
  destroyed Unity objects travel inline (`handle: null`, value in `preview`).
- `count`: elements of a collection or chunk.
- `unity`: the value derives from `UnityEngine.Object` (the app offers "ping").
- Handles are unique per Unity session. Within one log entry a reference-type object
  always gets the SAME handle, so a cycle back to an ancestor is visible as an equal
  handle (the app shows "same as ^N"). Value types are boxed snapshots and never share.

## Unity -> app

| op | fields |
|---|---|
| `hello` | `session` (`[A-Za-z0-9_-]{1,64}`), `project`, `unityVersion`, `platform`, `isEditor`, `pid?` (process id: one tab per process), `isPlaying?` (informational), `disabled?` (true after `CCON.Disable()`: sticky banner; re-sent on every switch) |
| `log` | `session`, `entryId`, `time` (Unix ms), `level` (`log`/`warn`/`error`), `label`, `stack`, `thread` (managed thread id), `text?` (raw text when the value is a string), `snap?` (LogSnapshot note: the objects are copies taken at log time), `root: Obj` |
| `props` | `reqId`, `handle`, `start`, `total`, `items: Item[]` (<= 1000), `error?` |
| `ack` | `reqId`, `handle`, `ok`, `message` (answer to `ping`) |
| `copied` | `reqId`, `handle`, `text` (answer to `copy`) |
| `stats` | `reqId`, `session`, `handles`, `entries`, `managedBytes` |
| `called` | `reqId`, `ok`, `message` (answer to `call`, sent AFTER the result `log` row) |
| `commandList` | `reqId`, `items: [{name, signature, help}]` (<= 500; answer to `commands`) |
| `copyProgress` | `reqId`, `phase` (`scan`/`write`/`send`), `done`, `total` (at most every 100 ms) |
| `copyChunk` | `reqId`, `seq`, `text` (<= 128K chars), `last`, `note` (`complete`, `cancelled`, `truncated at 32M characters`, `failed: ...`, `handle released`), `objects`, `chars` |

```
Item = { name, kind: field | getter | index | key | chunk | statics,
         type, preview, child: Obj | null, error?, truncated? }
```

- `field`: read on expand. `getter`: a property, NOT run on expand; `preview` is
  `(...)` until invoked. `index`: list/array element. `key`: dictionary entry (simple
  keys name the row, object keys get a `[i]` row expanding to `key` / `value`).
  `chunk`: an index range such as `[0 ... 99]` (lists over 100 elements are bucketed in
  powers of 100, so 1,000,000 elements = 100 buckets of 10,000 -> 100 chunks of 100).
  `statics`: the `[static]` group of a type.
- `error`: the read threw; `preview` holds `ExceptionType: message`.
- `truncated`: an `[enumerate]` result hit its 10,000 cap.

A new `session` (Play start/stop, domain reload, Editor start) means every older
handle is gone. The app keeps older entries readable but marks them **stale** and
never sends requests for them.

## app -> Unity

| op | fields | reply |
|---|---|---|
| `getProps` | `reqId`, `handle`, `start?`, `count?` | `props` |
| `invoke` | `reqId`, `handle`, `member` (a getter name, or `[enumerate]`) | `props` with exactly one item |
| `release` | `handles?: int[]`, `entries?: int[]` (one of them required) | none |
| `ping` | `reqId`, `handle` | `ack` (Editor selects and pings the object) |
| `copy` | `reqId`, `handle`, `depth?` (1-6, default 3) | `copied` (pretty JSON, fields only, lists capped at 100, cycles as `[Circular T]`) |
| `stats` | `reqId` | `stats` |
| `call` | `reqId`, `text` (1-2000 chars, eg `CCON_Add(2, 3)`) | a `log` row labelled `> text` (the return value, or the error), then `called` |
| `commands` | `reqId` | `commandList` |
| `copyFull` | `reqId`, `handle` | `copyProgress`* then `copyChunk`+ (see below) |
| `copyCancel` | `reqId` | the running copy ends with a `copyChunk` whose `note` is `cancelled` |
| `stop` | (none) | no reply; `CCON.ShouldStop()` returns true until a loop has seen it (or 2 s unseen). Handled on the socket thread, so it reaches a loop that blocks the main thread |
| `mirror` | `enabled` (bool) | no reply; Unity mirrors `Debug.Log*` lines only while true (and CCON is enabled). Sent on the checkbox change and with every hello |

`call` is not an eval. Unity's `CommandParser` accepts exactly one call,
`ClassName.CCONIns.MethodName(args)`, with an optional `;`; arguments are numbers, `"strings"`
(`\"` `\\` `\n` `\t`), `true`, `false`, `null` and bare words (enum value names). Anything after
the call is rejected. `ClassName` must declare a static field/property `CCONIns` (in an assembly
that references the package); it is read per call (null or destroyed -> error) and the method must
be an instance method declared in user code. Play mode only; every other form is refused.

Full-depth copy (`copyFull`) runs on its own Unity worker thread (256 MB stack, never the main
thread). Pass 1 finds objects reached more than once; pass 2 writes pretty JSON (fields only, no
getters) where every object appears ONCE: the first occurrence of a shared object carries
`"$id": n` (lists as `{"$id": n, "$values": [...]}`), later ones are `{"$ref": n}` -- the
Newtonsoft PreserveReferences convention, so cyclic graphs stay linear. Unity objects are written
as `"[Namespace.Type]"` (reading them needs the main thread). Plain `IEnumerable`s stop at 100,000
items, indentation stops growing at 32 levels, output stops at 32M characters.

Answer threads: `getProps`, `copy`, `stats` and `release` are answered straight from Unity's
socket thread when no `UnityEngine.Object` is involved (a paused or unfocused Unity still
expands plain C# objects). `invoke`, `ping`, `call`, `commands` and anything touching a Unity
object wait for the main thread.

`invoke` runs on Unity's main thread. `[enumerate]` calls `GetEnumerator()` on an
`IEnumerable` that is not a list or dictionary and copies at most 10,000 values; an
object that is only an `IEnumerator` never offers it (enumerating would consume it).

## Lifetimes

- Unity keeps the newest 2000 entries that own handles; older ones are released
  (ring buffer). The app also sends `release` when it clears a tab or drops entries
  past its own cap (250,000 rows per tab).
- Requests are answered on Unity's main thread (player loop in Play mode,
  `EditorApplication.update` in Edit mode). An Edit-mode Editor that is not focused
  does not tick, so requests wait until it does (focus it, or keep it ticking).
- The app times a request out after 15 s.

## Extensions over the original brief

`statics` kind, `truncated`, `text`, `thread`, `session` on `log`, the `ack` / `copy` /
`copied` / `stats` messages and `release.entries` are additions; the core
`hello` / `log` / `getProps` / `props` / `invoke` / `release` / `ping` set is as
specified.
