# com.space_upm.custom_console

SPACE UPM CustomConsole -- the Unity client of the Unity3DCustomConsole viewer
(`../` in DESKTOP-TOOLKIT). Namespace and asmdef: `SPACE_UPM.CustomConsole`.

## Install

Package Manager -> `+` -> Install package from disk -> this folder's `package.json`.
Unity 6000.6+. No dependencies.

## Call it

Full API with examples: [`API.md`](API.md).

```csharp
using SPACE_UPM.CustomConsole;

CCON.Log(board, "day06.board");            // any object, any thread; live reference
CCON.Warn(list, "mutated");
CCON.Error(e, "load failed");
CCON.LogSnapshot(RED, "iter", depth: 3);   // a copy taken now
if (CCON.Over(1e3)) break;                 // loop / recursion guard (+ Stop loops)
while (busy && !CCON.ReqStop) { }             // short ShouldStop(): Stop loops ends it
CCON.Disable(); CCON.Enable();             // all logging off / on
bool up = CCON.IsConnected();              // viewer connected?
CCON.SetPort(47400);                       // default 47321, or env CCON_PORT
CCON.Help();                               // logs this API as a cheat sheet
```

Compiled only under `UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION`; the `CCON.*`
methods are `[Conditional]`, so Release Managed Code Variant builds lose the calls and
their argument expressions.

## Layout

- `Runtime/CoreLogic/` -- engine-free (compiled by `../_harness` too): `ConsoleSession`
  (protocol), `HandleTable` (handles, per-entry dedupe, 2000-entry ring),
  `ObjectExpander` (one level per call), `TypeMemberCache`, `ValueFormatter`
  (previews, type names), `CopyTextBuilder`, `StackFormatter`, `JsonWriter`,
  `JsonReader`, index sources and views.
- `Runtime/UnityLogic/` -- `CCON` (facade), `CconRuntime` (session lifecycle, Unity
  log mirror, destroyed / ping hooks), `CconTransport` (TCP client threads),
  `CconPump` (main-thread request pump).

Wire format: `../protocol.md`. Deviations and verification: `../README.md`.
