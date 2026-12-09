# CustomConsole CoreLogic harness

Compiles ONLY `../unity-package/Runtime/CoreLogic/**/*.cs` plus `Program.cs` (C# 7.0,
no implicit usings), so a UnityEngine reference that leaks into Core fails the build.
`Program.cs` also declares a stand-in `UnityEngine.Object` to test the destroyed-object
path; the `Purity_NoUnityReference` check scans Core sources so that stand-in can never
hide a real leak.

```bash
cd /mnt/u/DESKTOP-TOOLKIT/Unity3DCustomConsole/_harness
"/mnt/c/Program Files/dotnet/dotnet.exe" run -- test
"/mnt/c/Program Files/dotnet/dotnet.exe" build -getItem:Compile --nologo | node -p "JSON.parse(require('fs').readFileSync(0,'utf8')).Items.Compile.length"
```

Expect `105 passed, 0 failed`, `transcript MATCH`, and a compile-item count of Core
files + 1 (13 today). `log/expected` and `log/actual` hold one deterministic protocol
transcript (hello, log, props, invoke) rewritten every run; DIFF is informational.

Mutation proof recorded: disabling the per-entry handle dedupe in `HandleTable`
turns `Cyclic_LapReturnsRootHandle` and `Cyclic_SecondLapAllocatesNothing` red.
