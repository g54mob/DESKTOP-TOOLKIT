I picked a well-scoped, fully self-contained target: **Phase E's `RotaryDetented` system — the detented dial's CoreLogic** (`RotaryDetentedCore` + `DialProfileData` + a golden test), composed on top of the already-generated `phase-A` (FeelCore) and `phase-B` (InteractCore) systems.

Why this one, out of everything in `LEARN/phy-IronNest/`:
- It's real, non-trivial *new* work — phase E is still `Planned`, nothing to copy.
- It's fully self-contained in this repo: `PhaseMap.md`'s phase-E section already carries the distilled spec (dead-zone 80-100deg, 0.08s settle, 180deg/s cap, the two documented Gap Audit deviations). **I checked — `MAIN-SOURCE-PHY/ironNest/` and `escapeRoom2/` (the raw ILSpy/Skel/ES2 sources GOAL.md calls QUAD-SOURCE) aren't present in this workspace right now**, only `peoplePlayGround/`, `polyBridge/`, `TABS/` exist under `MAIN-SOURCE-PHY/`. So I deliberately built the prompt to need only files that *are* on disk. If you run this on a machine where the ironNest source is actually present, tell me and I'll fold in exact source-line citations as a stretch goal — not required for grading here.
- It forces genuine comprehension: the model must read `DetentQuantizerCore.cs` and `RateLimitCore.cs` and *compose* them rather than re-deriving detent/rate-limit math (a named Fixed Directive), and must correctly resolve a documented gap ("Limited quantizes in VALUE space, Unlimited in ANGLE space -> unify on ANGLE space").
- It ends in one objective, blind-gradable signal: `dotnet run -- test` exits 0.

Run each model in its **own isolated git branch/worktree of this exact commit** (so both start from identical state), then copy each result under `LEARN/phy-IronNest/llm/{model-name}/`.

Here's the prompt to paste into each model, verbatim, unmodified:

```
TASK: Implement phase-E's "RotaryDetented" CoreLogic (the detented dial) for the phy-IronNest
Unity rebuild project, following this repo's established conventions exactly. This is a scoped
slice of a larger phase build -- CoreLogic + a golden test only, no MonoBehaviour/SO_ shell.

=== MANDATORY READING (read all of these before writing anything) ===
1. LEARN/phy-IronNest/GOAL.md
2. LEARN/phy-IronNest/PhaseMap.md -- read the "Phase E -- RotaryInteractions" section in full,
   especially the RotaryDetented bullet, the Files tree, Vertical Slice Tests, and Gap Audit
   rows 1-3 (rows 4-9 are for OTHER Phase E systems, not this one -- ignore them).
3. LEARN/phy-IronNest/phase-A/_-Systems/FeelCore/CoreLogic/DetentQuantizerCore.cs
4. LEARN/phy-IronNest/phase-A/_-Systems/FeelCore/CoreLogic/DetentProfileData.cs
   (read its comment on minRotationAngle/maxRotationAngle carefully -- it explicitly says
   arc-clamping is NOT its job, it is phase E's job)
5. LEARN/phy-IronNest/phase-A/_-Systems/FeelCore/CoreLogic/RateLimitCore.cs
6. LEARN/phy-IronNest/phase-A/_-Systems/FeelCore/CoreLogic/FeelGoldenTests.cs (first ~70 lines
   is enough -- copy this RunAll(Action<bool,string,string> Check) pattern exactly)
7. LEARN/phy-IronNest/phase-B/_-Systems/InteractContracts/CoreLogic/ICursorDraggable.cs
8. LEARN/phy-IronNest/phase-B/_-Systems/InteractContracts/CoreLogic/IFloatValueProvider.cs
9. LEARN/phy-IronNest/phase-All/2-Data/Enums/CoreLogic/GlobalEnumsAll.cs -- read the file header
   rules and skim how later phases append enum values under their own "// Phase X:" marker.
10. .windsurf/rules/csharp-conventions.md (or .github/instructions/csharp-conventions.instructions.md)
    -- the binding C# rules: C# 7.0 only, doc-voice comments, "every public method gets a
    one-line comment with sample input -> output", naming/region conventions.
11. LEARN/phy-IronNest/_harness/Program.cs -- read the PhaseSuite class/array near the top and
    the RunPhaseAAssertions / RunPhaseBAssertions methods near the bottom, to see exactly how a
    phase wires into `dotnet run -- test`.

=== DO NOT MODIFY ===
- Any existing file under phase-A/ or phase-B/.
- Any existing enum VALUE or marker block in GlobalEnumsAll.cs. You may APPEND one new
  "// Phase E:" marker block at the end of the relevant enum(s), following the exact pattern
  already used by Phase C's marker -- additive only, never edit earlier markers.

=== DELIVERABLES (create exactly these new files) ===
A. LEARN/phy-IronNest/phase-E/_-Systems/RotaryDetented/CoreLogic/DialProfileData.cs
   A plain C# class (POCO, [Serializable], zero UnityEngine), the phase-E-owned profile for the
   dial widget. It must compose a DetentProfileData and a RateLimitProfileData as fields (never
   duplicate their tunables), and add exactly the dial-specific fields PhaseMap.md's RotaryDetented
   bullet calls for: a DialMode (unlimited, limited) field, and the arc bounds a "limited" dial
   clamps into (reuse DetentProfileData.minRotationAngle/maxRotationAngle for this -- do not add
   a second pair of bounds). Add DialMode to GlobalEnumsAll.cs under a new "// Phase E:" marker.

B. LEARN/phy-IronNest/phase-E/_-Systems/RotaryDetented/CoreLogic/RotaryDetentedCore.cs
   The dial's engine-free core. Requirements:
   - Composes ONE DetentQuantizerCore and ONE RateLimitCore internally (construct them from the
     profile's nested DetentProfileData/RateLimitProfileData). Do not re-implement quantization,
     settle, or rate-limiting math -- if you find yourself writing a SmoothDamp or a clamp-per-
     -frame speed cap from scratch, stop, you are duplicating an existing primitive.
   - Owns the ONE thing the source docs say does NOT belong in DetentProfileData/DetentQuantizerCore:
     clamping rotation to the limited arc when DialMode.limited is set. Implement this here.
   - Resolves PhaseMap.md's Gap Audit row 2 exactly as instructed: unify the limited and unlimited
     branches on ANGLE-space quantization (do not quantize in value space for one branch and angle
     space for the other). Say so in a comment, in this project's doc voice.
   - Implements ICursorDraggable (IsDragging / DragStarted / DragEnded) -- driven by explicit
     BeginDrag()/EndDrag() methods you add, not by any engine input.
   - Implements IFloatValueProvider.GetFloatValue() -- returns the dial's current visible angle.
   - Exposes a Drive(float deltaDegrees, float deltaTime) method that: runs the raw drag delta
     through RateLimitCore first (the 180 deg/s regression guard), then feeds the allowed delta
     into DetentQuantizerCore.Accumulate(), then calls DetentQuantizerCore.Step() and clamps the
     result into the arc if DialMode.limited, returning the value actually driven this frame.
   - Every public method gets a one-line doc comment with a concrete sample input -> output,
     matching the style in DetentQuantizerCore.cs/RateLimitCore.cs exactly.
   - Zero UnityEngine references anywhere in this file or DialProfileData.cs.

C. LEARN/phy-IronNest/phase-E/_-Systems/RotaryDetented/CoreLogic/RotaryDetentedGoldenTests.cs
   Following FeelGoldenTests.cs's exact shape: a static class with
   `public static bool RunAll(Action<bool,string,string> Check)`. Write at least these three
   golden assertions, each reporting through Check with a measured value on PASS as well as FAIL:
   1. DragDropDialSmoke -- a fresh core answers a sane default state (not dragging, angle 0).
   2. DetentFeelGolden -- driving Drive() repeatedly crosses a notch and the visible angle settles
      onto it within DetentProfileData's default smooth time, mirroring DetentQuantizeSettle's
      shape in FeelGoldenTests.cs.
   3. LimitedArcNeverExceeds -- with DialMode.limited and a huge/adversarial drag delta (mirror
      RateLimitCore's ValveSensitivityCap-style adversarial test), the driven angle never leaves
      [minRotationAngle, maxRotationAngle] and the underlying rate cap is respected.

=== HARNESS WIRING (make `dotnet run -- test` exercise the new code) ===
In LEARN/phy-IronNest/_harness/Program.cs, add ONE new entry to the SUITE array following the
exact shape of the existing "A" and "B" entries:
    phase = "E", RunAll = RunPhaseEAssertions, SCENE = new string[0], Record = null
(SCENE is empty on purpose -- no diffable trace recordings are in scope for this task, only the
pass/fail goldens.) Add one corresponding private method:
    static bool RunPhaseEAssertions() => RotaryDetentedGoldenTests.RunAll(Check);
Do not touch any other SUITE row or method.

=== ACCEPTANCE / DONE CRITERIA ===
1. `cd LEARN/phy-IronNest/_harness && dotnet run -- test` builds and exits 0, and the printed
   phase-E block shows every golden as PASS.
2. `dotnet build -getItem:Compile --nologo | ConvertFrom-Json | % { $_.Items.Compile.Count }`
   increases by exactly the number of new CoreLogic .cs files you added (verifies the new files
   were picked up by the existing glob and none of them leaked a UnityEngine reference).
3. C# 7.0 syntax only. Keyboard-typeable ASCII only in every file (no smart quotes/en-dashes/etc).
4. No file outside the DELIVERABLES list and the one sanctioned GlobalEnumsAll.cs append and the
   one sanctioned Program.cs append was modified.

=== OUTPUT ===
When done, list every file you created or touched with a one-line description of each, then paste
the final terminal output of `dotnet run -- test`.
```

A few practical notes for running the actual battle:
- Use fresh, identical checkouts for each model (same commit, no leftover phase-E folder from a previous run) or the harness `SUITE` array will collide.
- The prompt's ACCEPTANCE section gives you three objective, model-agnostic pass/fail signals (harness exit code, compile-item count, ASCII/C#7 compliance) you can check before even reading the code — good first filter for a blind judge.
- Everything referenced exists on disk right now in this workspace, so either model can run this immediately without needing `MAIN-SOURCE-PHY/ironNest`.