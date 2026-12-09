# com.space_upm.custom_console

SPACE UPM CustomConsole -- the Unity client of the Unity3DCustomConsole viewer
(`../` in DESKTOP-TOOLKIT). Namespace and asmdef: `SPACE_UPM.CustomConsole`.

## Install

Package Manager -> `+` -> Install package from disk -> this folder's `package.json`.
Unity 6000.6+. No dependencies.

## Call it

```csharp
using SPACE_UPM.CustomConsole;

CCON.Log(board, "day06.board");   // any object, any thread
CCON.Warn(list, "mutated");
CCON.Error(e, "load failed");
bool up = CCON.IsConnected();     // viewer connected?
CCON.SetPort(47400);              // default 47321, or env CCON_PORT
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
