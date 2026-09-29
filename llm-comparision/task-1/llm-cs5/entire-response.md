Clean. Both files pass the typeable-charset audit.

Let me double check the final files read back correctly and there are no stray issues (e.g. C# 7.0 compatibility, correct FishNet member usage per skill).This looks correct and consistent with the conventions. Since there's no `dotnet` harness here (this is a `NetworkBehaviour`, which is inherently non-portable/UnityLogic and can't compile outside Unity+FishNet anyway), I can't build it standalone, but I did verify the typeable-charset compliance and reviewed it against the `unity-networking` and `unity-csharp-conventions` skills.

Summary of what I built in `_temp\llm-cs5\`:

- **`CoreLogic\DoorSwitchDataService.cs`** -- portable, engine-free DataService holding the *only* copy of the gameplay rule: `TryActivateSwitch(serverTimeNow)` latches the door open once and enforces a cooldown, `CanActivate`/`IsDoorOpen` are pure queries. Testable via plain `new DoorSwitchDataService()`, no Unity/FishNet dependency at all.
- **`UnityLogic\NetworkedDoorSwitch.cs`** -- thin FishNet `NetworkBehaviour` shim following the skill's exact pattern: `[ServerRpc(RequireOwnership = false)]` lets any co-op player trigger it, the RPC body runs only on the server and defers 100% of the decision to the DataService, and a `[SyncVar(OnChange = ...)]` broadcasts the accepted result to all peers (including late joiners) which only updates visuals — never re-derives state client-side.

Two deliberate, explicitly-flagged deviations from the full convention set, both commented in the code:
1. The `AnimParamType` enum is declared locally instead of in `GlobalEnumsAll.cs`, since this demo lives in `_temp/` outside any numbered phase folder.
2. `GetSnapShotForTest()` formats inline instead of routing through `Phase{X}LOG`, for the same reason (no phase infra here).

If you want this wired into a real project (e.g. `coop-GWF`, which already has networking-flavored docs but no built phases yet), I'd place these under `_-Systems/DoorSwitchSystem/{CoreLogic,UnityLogic}/` instead and route the enum/log through the shared phase-All infra. Want me to do that, or is the `_temp` demo what you needed?