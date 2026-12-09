# Changelog

All notable changes to this package are documented here (Keep a Changelog, SemVer).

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
