I'll start by loading the relevant skills — networking, C# conventions, and charset rules all apply here.Skills loaded. Let me check the target directory structure.The directory exists but is empty. I'll create the deliverable as a small self-contained system following the CoreLogic/UnityLogic innermost split:

```
_temp/llm-k3/
+-- CoreLogic/
|   \-- SwitchDoorDataService.cs     portable pure-C# authority: rules + validation
\-- UnityLogic/
    +-- NetworkedSwitchDoor.cs       FishNet NetworkBehaviour thin shim
    \-- Field_SwitchDoor.cs          display-only door visuals
```

Key design decisions, per the skills:
- **DataService is engine-free AND FishNet-free** — it unit-tests via `new` with zero network. The shim feeds it only *server-computed* values (distance from the server's own transforms, `Time.time` on the server), never client-supplied state. The ServerRpc carries no gameplay payload at all.
- **SyncVar is written by the server only** — clients never mutate it; `OnChange` drives visuals on every peer (incl. late joiners via `OnStartClient`).
- Denial feedback goes back to only the requester via `[TargetRpc]`.
- C# 7.0 only, keyboard-typeable chars only (`->` not the unicode arrow).Now the mandatory charset audit on the new files:It only scanned 1 file — the script appears to take a single `-i` argument. Let me scan the other two individually.All three files are charset-clean. One convention fix before I finish: in `Field_SwitchDoor` I placed the public refs inside a `#region private API` block — contradictory. The Field_ convention (skill example) is public refs first, unregioned, then the standard regions. Fixing:Done. Three files delivered under `_temp/llm-k3/`:

**CoreLogic/**
- [SwitchDoorDataService.cs](file:///C:/Users/PAVANK1/Documents/) — portable pure-C# authority. Imports only `System` (no UnityEngine, no FishNet), so it unit-tests off the network via `new`. Owns every rule: `isLocked`, `maxInteractDist`, `toggleCooldown`, and the single `isOn` state the door derives from. `ServerTryToggle()` re-validates inside the mutation (never trusts the caller) in anti-exploit order: locked → tooFar → cooldown.

**UnityLogic/**
- [NetworkedSwitchDoor.cs](file:///C:/Users/PAVANK1/Documents/ig/) — the thin FishNet shim. `Interact()` → `[ServerRpc(RequireOwnership = false)]` with **zero gameplay payload**; the server computes distance from *its own* transforms (`sender.FirstObject`) and time from *its own* clock, then asks the DataService. On success the server alone writes the `SyncVar` → FishNet broadcasts `HandleIsOnChanged` to every peer; on denial a `[TargetRpc]` tells only the requester why. Late joiners get state via `OnStartClient`. `ServerSetLocked()` is guarded by `IsServer`.
- [Field_SwitchDoor.cs](file:///C:/Users/PAVANK1/Documents/ig/impl/) — display-only door slide; no input, no network, no decisions.

**Convention checklist applied:** `[AddComponentMenu]` on both MonoBehaviours; C# 7.0 only; camelCase consts/enum-values (`ToggleDeny.tooFar`); `_camelCase` private `[SerializeField]`; Field_ public refs; `==`/`!=` (not `?.`/`??`) on `UnityEngine.Object` operands; plain loop in the `Update` hot path; mandatory region order; `///` summaries + `// ->` markers. Charset audit: all 3 files clean.

**Setup notes:** the switch GO needs a `NetworkObject` + `NetworkedSwitchDoor` + `_switchAnchor`, with `_fieldDoor` pointing at the door's `Field_SwitchDoor`; register the prefab in the NetworkManager's spawnable list if spawned at runtime. Always test with 2+ peers (ParrelSync or two builds) — denial paths and SyncVar broadcast only manifest with a second client. If this graduates into a real phase, cross-system notification (audio, quests) would go through `GameEvents.Raise...()` from the `OnChange` handler, per the networking skill's coupling allowlist.