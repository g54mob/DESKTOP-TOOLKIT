# Changelog

All notable changes to this package are documented here (Keep a Changelog, SemVer).

## [Unreleased]

### Added
- `API.md`: every public call with a short example; `CCON.Help()` logs the same as a cheat sheet.
- `CCON.LogSnapshot(obj, label, depth)`: deep copy taken at log time (cycle-safe, 100,000-object budget).
- `CCON.Disable() / Enable() / IsEnabled()`: run-time switch for all logging and the Debug.Log
  mirror; the viewer shows a sticky banner (hello `disabled`).
- `CCON.ShouldStop()`: the viewer's Stop loops / `stop` request, handled on the socket thread;
  `CCON.Stop` rows name the call site, recursion depth and per-site counts.
- `CCON.Over(limit, id = null)`: one-line loop / recursion guard per call site (or one shared budget per
  equal id; the id is any value: int, string, enum) (a new frame = a new run), includes
  Stop loops, error row `CCON.Over` on trip; works in Release builds.
- `string.Tag(color, params RichTag[])` + `RichTag` enum: rich-text helper (named / hex colors, bold, italic,
  underline, strikethrough); invalid colors are skipped.
- `CCON.OverTime(seconds, id = null)`: time budget per call site / id, same run and report rules.
- `CCON.ReqStop`: property form of `ShouldStop()` for loop conditions (`while (busy && !CCON.ReqStop)`).
- Flood guard: 2000 log calls per second, the rest skipped and reported in one error row.
- `mirror` request: the viewer's Debug.Log mirror checkbox.
- Anonymous objects preview as `{A: List<int>(3), B: ...}` instead of the compiler's ToString.

### Changed
- Queue drops are reported while connected too, not only after a reconnect.

## [0.1.0] - 2026-12-09

### Added
- `CCON.Log / Warn / Error / IsConnected / SetPort` facade.
- Lazy one-level expander: fields on expand, getters only on invoke, lists bucketed
  by powers of 100, dictionaries, multi-dimensional arrays, `[static]` group,
  `[enumerate]` for other `IEnumerable` (capped at 10,000), never enumerating a bare
  `IEnumerator`, destroyed `UnityEngine.Object` as `null (destroyed)`.
- Per-entry handle dedupe (cycles show as equal handles), 2000-entry ring.
- Background TCP client with reconnect and an offline queue; requests answered on the
  main thread; `Application.logMessageReceivedThreaded` mirrored.
- Compiler-generated names shown as source names (`Infinite() iterator`, `state`).
