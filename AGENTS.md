# Project Guidelines:

## Purpose (the one invariant everything serves)

Every app in this tree is a portable Electron tool. The text-based sources
(`*.js`, `*.html`, style/theme files -- everything except `node_modules/` and
`dist/`) travel to another machine via the pack/unpack bundle. On the target
machine, with Node/npm locally installed:

```powershell
npm install
npm run build
```

and the resulting `./dist/.../*.exe` must run out of the box. No manual file
copying, no missing icons, no crashes on first launch.

Consequences that are NOT optional:

- **Never write runtime data under `__dirname`.** In a packaged build that is
  inside `app.asar` -- a read-only virtual filesystem; writes there fail or
  crash the app. Runtime data (history, profiles, notes, settings) goes to
  `app.getPath("userData")` when `app.isPackaged`, and stays next to the app
  in dev so it can travel with the bundle.
- **Binary assets regenerate programmatically** (`generate-icon.js` + the
  `prebuild` script), because binaries do not travel in the bundle -- see
  Generated Assets below.
- **Source stays pure ASCII** so the bundle survives byte-faithfully -- see
  ASCII-Only Source below.

## Node.js Runtime

### Agent shell: WSL bash, bare `node` works

The coding agent runs in a **bash shell inside WSL2 on Windows 10**. The repo
is `/mnt/u/DESKTOP-TOOLKIT` there (`U:\DESKTOP-TOOLKIT` on the Windows side).
Two Node installs are reachable from that shell:

| Invoke as | Resolves to | Last checked |
|-----------|-------------|--------------|
| `node`, `npm`, `npx` | Linux Node via nvm (`~/.nvm/versions/node/<ver>/bin/`) | node v26.10.0, npm 12.1.0 |
| `cmd.exe /c "npm ..."`, `"/mnt/c/Program Files/nodejs/node.exe"` | Windows Node, `C:\Program Files\nodejs\` | node v24.13.1, npm 11.8.0 |

Rules:

- **Call bare `node` directly** for anything that is plain Node: `node --check`,
  `node pack.js`, `node unpack.js`, `node asset-report.js ... -no-render`,
  generators, one-off scripts. No full path and no PowerShell `&` needed.
- Paths in the agent shell are POSIX (`/mnt/u/...`, forward slashes). When a
  Windows program needs a path argument, convert it with `wslpath -w <path>`.
  The PowerShell snippets elsewhere in this file are for a human at a Windows
  prompt.
- **Search before you call.** Check that a script exists and what it offers
  with bash (`ls`, `cat <app>/package.json`, `which node`, a file search)
  instead of guessing. Some files this document names are not always in the
  tree (see the `node-paths.cmd` warning below).
- **Never run the Linux `npm install` / `npx electron` / `npm run build` inside
  an Electron app folder.** Each app's `node_modules` is a Windows install
  (`node_modules/electron/dist/electron.exe`; koffi, esbuild and friends ship
  per-platform native binaries). A Linux install swaps those for Linux builds,
  and then the `.cmd` launchers and the Windows `npm run build` break. Install,
  launch and build through the Windows toolchain from the app folder:

  ```bash
  cd /mnt/u/DESKTOP-TOOLKIT/asset-viewer
  cmd.exe /c "npm install"
  cmd.exe /c "npm run build"
  cmd.exe /c "npx electron ."
  ```

  `cmd.exe` starts in the matching `U:\...` folder and has the Windows Node
  directory on its PATH, so postinstall scripts that call bare `node`
  (esbuild's `node install.js`) resolve too.
- Scripts that have to drive Windows (power.js via PowerShell, CDP harnesses)
  run under the Windows `node.exe`: `./power-toolkit.sh` and asset-report.js's
  "WSL bridge" already do this. For a new one, copy the pattern:
  `"/mnt/c/Program Files/nodejs/node.exe" "$(wslpath -w script.js)"`.
- In `package.json` scripts, bare `node`/`npm`/`npx` is always fine.

### Windows launchers: `node-paths.cmd`

> **Last checked 2026-12-09:** `node-paths.cmd` was missing and was recreated
> (user-approved) with `NODE_HOME=C:\Program Files\nodejs` (the old
> `C:\Users\PAVANK1\Documents\nodeJs\node-v24` does not exist here). Verified:
> a `call` from a probe batch resolves node v24.13.1 / npx 11.8.0. CRLF line
> endings, like every launcher.

The absolute Windows Node paths live in **one** file at the repo root: `node-paths.cmd`. To move or upgrade Node, edit the single `NODE_HOME` line in that file -- nothing else.

`.cmd` launchers must **never** hardcode a Node path. Call the shared file and use the variables it exports (`NODE_HOME`, `NODE_EXE`, `NPM_CMD`, `NPX_CMD`; it also prepends `NODE_HOME` to `PATH`):

```bat
@echo off
cd /d "%~dp0"
call "%~dp0..\node-paths.cmd" || exit /b 1
"%NPX_CMD%" electron .
if errorlevel 1 pause
```

Current consumers -- every Electron app in the tree has a double-clickable launcher named after its folder:

- `asset-viewer/asset-viewer.cmd`
- `clear-view/clear-view.cmd`
- `markdown-viewer/markdown-viewer.cmd`
- `note-stash/note-stash.cmd`
- `screen-dimmer/screen-dimmer.cmd`
- `yt-transcript/yt-transcript.cmd`
- `Unity3DCustomConsole/unity3d-custom-console.cmd`
- `instagram-chat-scraper/instagram-chat-scraper.cmd`

### Windows prompt (a human in PowerShell)

On a Windows machine whose Node is NOT on PATH (a portable copy, like the old
`Documents\nodeJs\node-v24`), call it by full path with PowerShell's `&`
operator, and **put its folder on PATH for `npm install`**. Some packages'
postinstall scripts shell out to bare `node` themselves (esbuild runs
`node install.js`). npm hands those to `cmd.exe`, which searches PATH and fails
with `'node' is not recognized`, leaving a half-written `node_modules`. Calling
`npm.cmd` by absolute path does NOT fix this, because the child process is the
one that needs to find `node`:

```powershell
$env:PATH = "<NODE_HOME>;$env:PATH"
& "<NODE_HOME>\npm.cmd" install
```

The launchers avoid this by `call`ing `node-paths.cmd`, which prepends
`NODE_HOME` to PATH. The `cmd.exe /c` route from WSL avoids it too, because
Windows Node here is a normal install that is already on PATH.

## Platform

- Target OS: Windows 10. The apps, launchers and `dist/*.exe` are Windows.
- Agent shell: bash in WSL2 (repo at `/mnt/u/DESKTOP-TOOLKIT`). Use POSIX
  paths there, and `wslpath -w` / `cmd.exe /c` to cross over (see Node.js
  Runtime).
- A human at a Windows prompt uses PowerShell and `\` separators.
- Quote paths that contain spaces with double quotes (e.g. `"/mnt/c/Program Files/nodejs/node.exe"`).

## General Conventions

- Follow existing code style and patterns in each project.
- Prefer `const` over `let`; avoid `var`.
- Use ES modules (`import`/`export`) unless the project explicitly uses CommonJS.
- Run `npm install` (from WSL: `cmd.exe /c "npm install"` in the app folder, see Node.js Runtime) before attempting to build or test a project for the first time.
- Always check `package.json` for available scripts before guessing build/test/lint commands.

## ASCII-Only Source (special characters)

Every source file must be pure ASCII so the pack/unpack transfer (below)
survives byte-faithfully. Never leave a literal non-typeable glyph in source:

- In JS strings use `\uXXXX` escapes (e.g. `'\u2713 Saved'`, `'\u2026'`).
- In HTML markup use `&#NNNN;` entities (e.g. `&#9776;`, `&#128194;`).
- Comment decorations (box-drawing `=`, `-` lookalikes, em dashes) must also
  be plain ASCII. Write `--` / `==` style dividers, not Unicode ones.
- `clean-special-chars.js` (repo root) is the source of truth for the
  substitution table. Scan with:
  `node clean-special-chars.js -i "<app-folder>" -ignore "*.json, *.bak" --quiet`
  and rewrite in place by adding `--write`. It must report `folded: 0` for app
  source before packing.
  **Last checked: `clean-special-chars.js` is MISSING from the repo root**
  (like `node-paths.cmd`). Until it is back, check files directly:
  `LC_ALL=C grep -c -P '[^\x00-\x7F]' <file>` must print 0.
- Data files holding real user content (e.g. `clear-view/history.json`) are
  exempt: never fold natural-language content (Korean, emoji, currency). pack.js
  preserves those blocks by design.

## Generated Assets (icons, logos, in-app images)

Binary assets (any `.ico` / `.png` an app uses) must NOT be hand-committed or
hand-copied. Every app owns a `generate-icon.js` that renders them
programmatically into `assets/`:

- `main.js` must erase and regenerate `assets/` on every dev launch, guarded
  by `!app.isPackaged` and wrapped in try/catch so a failure never blocks
  startup:

  ```js
  if (!app.isPackaged) {
    try {
      fs.rmSync(path.join(__dirname, "assets"), { recursive: true, force: true });
      require("./generate-icon.js");
    } catch (err) {
      console.error("[app] icon generation failed:", err.message);
    }
  }
  ```

- The window icon must be referenced as `path.join(__dirname, "assets", "icon.ico")`.
- In-app imagery (logos, button icons) must also be generated PNGs in
  `assets/` and referenced from HTML as `assets/<name>.png` with
  `image-rendering: pixelated` for the retro look.
- Prefer dependency-free generators (raw Buffer BMP-in-ICO / PNG encoding).
  If a generator needs a package (e.g. pngjs), it must be in that app's
  package.json so `npm install` covers it.
- electron-builder builds must include the assets three ways:
  `win.icon: "assets/icon.ico"` (baked into the exe), `"assets/**/*"` in
  `files` (shipped in app.asar), and a `"prebuild": "node generate-icon.js"`
  script so a fresh copy can build without launching first.
- `assets/` belongs in `.gitignore` -- it is a generated artifact.

### Theming (asset-viewer)

Same mechanism as markdown-viewer, dark palette only. Every colour, font
family and cursor decision lives in `asset-viewer/theme.json`; the rules say
HOW it is wired, and deviating from them re-introduces invisible literals.

- `theme.json` is the single source, `dark` only. `index.html` `<head>` loads
  `theme-bootstrap.js` BEFORE the `<style>` block; the preload answers the
  bootstrap's synchronous `get-theme` round trip (`ipcMain.on("get-theme")`
  re-reads the file on every launch), so editing theme.json and re-running
  `npx electron .` is the whole workflow -- no rebuild.
- CSS keeps only composed values (bevels) and aliases (`var(...)`). No colour
  literal in any selector, no `style=` colour, no rgba() shadow that skips the
  file. Luminances, not roles, decide whether a literal collapses onto an
  existing token.
- JS reads the palette through ONE helper: `themeVar(name)` at the top of
  viewer.js (it loads before renderer.js; `themeRgb` next to it gives the
  `r,g,b` triple canvas `rgba()` concatenation needs). A missing token logs
  `[AssetViewer] theme token missing` once and falls back to `#808080`.
- Anything Babylon consumes goes through `Color3.FromHexString(themeVar())`,
  so every Babylon-fed token MUST be `#rrggbb` hex. Canvas/CSS consumers may
  take any colour string.
- Thumbnail tile colours are part of the picture the cache keys, so bump
  `CACHE_VERSION` in main.js whenever they change.
- The UI is typeset in Consolas now: `--font-mono` in theme.json is the
  family, `MONO` in renderer.js is `themeVar("--font-mono")`, and
  `MONO_ADVANCE` is 0.55 (Consolas advance is 1126/2048 em). No webfont, no
  `fontsReady()` -- a system face is there before first paint.
- Semantic/data colours are deliberately NOT accent-coloured: axes, warn/err/
  ok, the measure ruler and the face-orientation pair keep their own hues so
  information stays legible against the red chrome.
- `generate-fonts.js` survives only as the source of the WOFF2/OFL test
  sample: `tools/make-sample-fonts.js` requires it on demand before copying
  `assets/fonts/CourierPrime-Regular-latin.woff2`. It is NOT called at launch
  or build time and must not be re-wired there.

## Asset kinds (asset-viewer)

`inspect.js` `kindFor()` is the one place that decides what a file IS, and
every kind is header-only at scan time -- the payload is read for the ONE
asset you click. Three kinds exist:

- `mesh` (.glb/.gltf/.obj/.fbx) -- Babylon viewport.
- `audio` (.ogg/.wav/.mp3/...) -- waveform pane.
- `image` (.png/.jpg/.jpeg/.webp/.gif/.bmp) -- texture pane.

Rules that are easy to break:

- **Only list image formats Chromium can decode.** `.tga` / `.dds` / `.ktx2`
  are common in game folders and deliberately NOT listed: the pane draws real
  pixels through `createImageBitmap`, so listing a format it cannot decode
  would put a dead row in the library. Adding one means writing a decoder.
- **Exactly one preview surface is visible at a time** -- go through
  `showPane("mesh" | "audio" | "image" | "empty")` in renderer.js, never
  `style.display` at the call site.
- A new kind needs: `kindFor`, an `inspect*` header parser + warning builder,
  `kindCounts`, `warningsOf`, the filter `<select>`, the card meta line, a
  `render*Hud`, and columns in `libraryRows()` (the CSV/JSON report).
- Texture thumbnails go through the browser decoder (`renderImageThumb`), not
  the Babylon `ThumbRenderer`, and share the same on-disk thumb cache keyed by
  path + mtime + size.
- Pixel-level facts (is the alpha channel actually used? what colour is this
  texel?) need a CPU copy of the pixels and are therefore capped at
  `PIXEL_SCAN_MAX` (32 Mpx). Above it the texture still displays; the
  eyedropper and channel isolation switch themselves off.
- Magnified textures MUST draw with `imageSmoothingEnabled = false`, and Fit
  snaps an upscale to a whole multiple -- a texture viewer that shows
  interpolated texels is answering a different question than the one asked.

## Mesh formats: glTF, OBJ, FBX (asset-viewer)

Three formats, two loading paths, ONE set of conventions.

- **glTF/GLB** is loaded by Babylon from bytes (`viewer.load`). It stays the
  reference format: metres by specification, one file, real materials, and the
  only one the Unity exporter can write.
- **OBJ and FBX** have no Babylon loader, so they are parsed in the MAIN
  process (`obj.js`, `fbx.js`) and handed to the renderer as typed arrays over
  `assets:read-mesh`. Main parses because FBX needs zlib for its arrays and
  OBJ needs to open the .mtl it names -- a filesystem decision the renderer is
  never given. `viewer.loadGeometry` builds the meshes.

Rules with teeth:

- **Geometry built by hand MUST be parented under a `__root__` carrying
  rotation [0,1,0,0] and scale [1,1,-1]** -- the same conversion Babylon's
  glTF loader applies, which is what makes the viewport agree with Unity.
  Without it an .fbx is a MIRROR of the same asset as .glb, and both cannot be
  right. `containerFromGeometry()` in viewer.js is the only place this is
  done, and it is shared with the thumbnail renderer so a tile and the big
  preview cannot disagree.
- **Both readers de-index** (one vertex per polygon corner). OBJ and FBX index
  position, normal and UV separately, so welding on position alone smooths
  every hard edge in the file.
- **FBX is converted to metres and Y-up, and says so.** `UnitScaleFactor` is
  centimetres-per-unit, so metres = value * unitScale / 100; a Z-up file is
  rotated. The HUD shows "cm -> metres (up Y)" rather than silently rescaling.
  Unity's Convert Units does the same thing, which is the point.
- **FBX ASCII is supported as well as binary**, through a tokeniser that emits
  the same record tree, so `scan()`/`read()` never learn which they got. The
  plan was to refuse ASCII as "nobody ships it" -- then both files reached for
  as test data were ASCII.
- **The scan never decompresses vertex data.** An FBX array announces its
  length in its header, so vertex counts are free; only polygon indices are
  inflated, within `SCAN_INFLATE_BUDGET`, to make the triangle count exact. A
  format that cannot be measured cheaply reports `measured: false` and the
  dimensions arrive from the loaded geometry (`applyMeasuredBounds`), the same
  way a texture's alpha and an audio peak do.
- **Export for Unity is glTF-only** and refused out loud everywhere else
  (`assertExportable` in main, `exportable()` in the renderer). The exporter
  rebuilds a glTF document; re-exporting OBJ/FBX would need one bakery per
  format.
- **A new module means a new entry in electron-builder's `files` array.** That
  list is explicit (main.js, preload.js, inspect.js, glb-export.js, obj.js,
  fbx.js, ...), so a module that is required at runtime but not listed makes
  the PACKAGED app die on its first require while dev runs fine. The only
  local requires allowed to be absent are `generate-icon.js` and
  `generate-fonts.js` -- the icon generator is reached solely inside
  `if (!app.isPackaged)`, and the font generator only via
  tools/make-sample-fonts.js on demand (see "Theming (asset-viewer)").
- Verification worth keeping: `tools/make-sample-objs.js` writes .obj twins of
  the bundled .glb samples with the app's own exporter (so shots 20/21 compare
  the same mesh in two formats), and `tools/probe-winding.js` asks the
  renderer whether triangle winding agrees with stored normals in every
  format -- a disagreement looks like "slightly wrong shading" and nothing
  else. All three formats must report 100%.
- FBX test files are not in the repo (samples/ is gitignored and binaries do
  not travel in the bundle). The two used here came from the three.js
  examples: `stanford-bunny.fbx` (ASCII, and an asset whose own node scale
  makes it 500 m -- good for the units warning) and `Samba Dancing.fbx`
  (binary 7.4, skinned, 106 deformers).

## Audio selection, isolation and cropping (asset-viewer)

- Drag on the waveform makes a SELECTION; a click seeks. Both on one button is
  impossible, and drag-to-scrub was the thing that gave way -- see the comment
  on `wireWaveSelection()`. Grabbing within 6 px of an edge moves that edge.
- Isolation play is enforced by the Web Audio graph, not by a timer: a
  one-shot region gets `source.stop(at)` scheduled at its end, a looping one
  gets `loopStart`/`loopEnd`. Watching the playhead in rAF and stopping when it
  looks late is not sample-accurate. Anything that changes the schedule (loop,
  isolate, a new selection) re-arms the source via `restartIfPlaying()`.
- `playRegion` (what the running source was started against) is deliberately
  separate from `audioSel` (what is currently selected) -- the selection can be
  edited mid-playback.
- **Crops are cut from a buffer decoded at the FILE's sample rate**, not the
  playback buffer: the live AudioContext resamples everything to the device
  rate, so cropping that would silently write a 48 kHz file out of a 44.1 kHz
  asset. `cropSourceBuffer()` re-decodes through an `OfflineAudioContext` at
  the header's rate and falls back to the playback buffer if that fails.
- Writing bytes goes through `assets:save-bytes`, which accepts only the
  formats in `SAVE_BYTES_KINDS`. Do not widen it into a general "write this
  file there".
- `tools/shoot.js` asserts these features rather than only photographing them:
  shot 12 returns the WAV header `cropPreview()` builds, shot 13 returns the
  playhead and region while the loop is running, shot 13b writes a real file.
  Keep those assertions alive.
- `tools/make-sample-textures.js` regenerates `samples/Textures` (gitignored,
  and binaries do not travel in the bundle). The seven files are chosen so that
  every texture warning has a file that raises it.

### The standing crop destination (cropDir)

Crops go to a folder you set once (`To:` in the selection strip), so trimming
a folder of SFX is one click each instead of a dialog each. The rules around
it are security rules, not preferences:

- **The renderer never names the write path.** It passes `useStoredDir: true`
  and main resolves which folder that is (`resolveCropDir()`), so the target
  is always a folder the user chose. Shift-click on Crop (or Shift+C) forces
  the save dialog for a one-off; with no folder set, that is the only
  behaviour.
- **`app:set-settings` filters `cropDir`.** A renderer-supplied value is
  accepted only when it is an existing directory INSIDE the open asset folder
  (a crop next to the clip it came from); anything else must come from
  `audio:pick-crop-dir`, which is a native picker. Every other setting stays
  freely renderer-writable -- this one is a write target, which is different.
- **Never overwrite.** `freeDestination()` adds `_1`, `_2`, ... because a crop
  filename carries its time range, so cropping the same range twice would
  otherwise replace the earlier export silently. That is the one failure that
  costs work rather than time.
- **The folder is re-validated at boot** (`app:folders` returns a checked
  `cropDir`), so a destination on a drive that is gone shows "ask each time"
  again instead of failing at the moment you press Crop.
- Shot `13b-audio-crop-to-folder` is the only shot in the harness that WRITES.
  It aims cropDir at `samples/crops`, crops the same range TWICE, and the
  runner then checks the folder on disk: two files, each bigger than a bare
  44-byte header. The written WAV also reads back through this app's own
  `inspectWav` (44.1 kHz, 16-bit, mono, 1.397 s) -- keep that loop closed.

## Library behaviour (asset-viewer)

- **A same-folder rescan keeps the selection.** The watcher fires on every
  file that lands in the open folder -- including the app's own crops -- so
  `openFolder(root)` reuses asset objects whose content key is unchanged and
  only reloads the selection if its file actually changed. Calling
  `selectAsset(null)` on every scan deselected a clip a second after cropping
  it (and blanked shots 14/15 of the harness).
- **Thumbnails wait for `scene.isReady()` before their one frame.** A mesh
  with a new attribute set compiles a new shader variant, and Babylon skips
  unready meshes: rendering immediately cached empty tiles. Any change to the
  tile renderer's LOOK bumps `CACHE_VERSION` in main.js.
- **Thumbnail throughput rules** (measured on Megabonk: 1,163 .glb + 1,209
  .png on an RTX 5060 -- the GPU was never the bottleneck, `scene.render` is
  ~0.3 ms). Before: ~4.5 tiles/s with the renderer busy 100% of the time.
  After: the whole folder (2,160 tiles) in ~68 s, cached reopen ~5 s, tiles
  pixel-identical to the old renderer (33/33 .glb, 14/14 .obj, max diff 0).
  - `ThumbRenderer` keeps ONE stage (scene, lights, clay, backdrop; rebuilt
    every `STAGE_REUSE` tiles) and polls readiness itself (`ready()`, 4 ms).
    `scene.whenReadyAsync()` re-checks on a fixed 100 ms timer, which cost
    ~120 ms per 4 ms tile. The camera stays per-tile: `setTarget()` derives
    the angles from the camera's current position, so a shared one would
    frame each tile from where the previous asset left it.
  - The glTF loader runs with `skipMaterials` for tiles (clay replaces them
    anyway); decoding a file's textures was most of its load time.
  - `.card` has `content-visibility: auto` (+ `contain-intrinsic-height`).
    Without it every finished tile re-laid-out and repainted all ~2,700
    cards; that, not the 3D work, was the 100% busy renderer. Keep it.
  - `queueThumbs` asks `cache:thumb-keys` once (one readdir) instead of one
    `get-thumb` per asset before rendering, streams cached tiles in a small
    pool alongside rendering, prefetches the next asset's bytes, and renders
    in DRAWN order. Texture tiles decode straight to tile size
    (`createImageBitmap` resize options, from the header's dimensions).
- Arrow keys walk the library in DRAWN order (`neighbourCard`, grouped by
  folder, 2-D in grid mode); the camera's keyboard input is removed so a key
  never does two things.
- The viewport toolbar must stay one row at 1067 px (the user's window); check
  the `.spring` width over CDP after adding a control.

## Home page (asset-viewer)

The app opens on a home page (markdown-viewer's landing page, in this app's
chrome): Open Folder / Samples tiles, a "What it reads" reference box, and the
Recent Folders list. It never re-opens last session's folder at launch -- a
whole Unity project is a scan (and a watcher) the user should choose.

- **`body.home` is the one switch.** `showHome()` / `hideHome()` in renderer.js;
  `#home` OVERLAYS `#main` (never `display:none` on the library or the canvas,
  so Babylon keeps its size) and hides both toolbars. `openFolder()` always
  leaves home; Esc / the open row go back WITHOUT a rescan (`backToLibrary`).
- **Main owns the history.** `recentFolders` in settings.json is written only by
  `rememberFolder()` from a SUCCESSFUL `assets:list` (counts per kind, total,
  truncated, ts). `app:set-settings` strips it; the renderer can only
  `app:recent-folders` (each entry stat'ed -> `missing`, `open`),
  `app:forget-folder`, `app:clear-recent`. The samples folder and NEW folders
  that scan to 0 assets are never added. Seeding from `lastFolder` happens only
  while `recentFolders` has never been written.
- **While home is up it owns the keyboard** (first branch of the main keydown
  handler; Ctrl+F is guarded too), and the watcher does not rescan the folder
  behind it -- `homeMissedChange` defers that to the way back.
- The "What it reads" box and the scan limits come from main (`app:folders`
  `kinds` / `scan`, i.e. inspect.js's own lists). Never hard-code that copy.
- Samples tile and the toolbar Samples button are disabled when samples/ holds
  no assets (`samplesCount`): a button that opens an empty library is a dead end.
- Clear is two clicks judged by TIMESTAMP (`CLEAR_ARM_MS`), not by a timer
  firing -- a busy app swallowed the timer version. Armed = `.armed` class.
- A folder dropped from Explorer onto the home page opens (`wireHomeDrop`,
  path via `webUtils.getPathForFile` in preload). Every OTHER drop in the app is
  `preventDefault`ed: Chromium's default navigates the window to the file.
- Layout: the LEFT column's natural height sets the row; the list is absolute
  inside `.home-list-wrap` and scrolls, so the columns always end on the same
  pixel. Below 640 px tall the reads box hides and the block fills the page.
- Verify with `tools/home-check.js [tag] [port]` (Windows node, like shoot.js):
  32 checks driven by real CDP mouse/keyboard/drag input, seeded from repo
  folders + one guaranteed-missing path, settings.json saved and restored. It
  must report 32/32. shoot.js shot `00-home` asserts launch lands on home with
  nothing scanned.

## Ad Blocking / Embedded YouTube (clear-view)

> **Incident log and the evidence behind these rules: `clear-view/ClearView.md`.**
> Read it before re-diagnosing anything in this section -- it records what was
> measured, what was disproved, and the CDP recipe used to capture a live
> failure. Keep it updated when a new ClearView incident is solved.

### "Something went wrong. Please try again later." (error 282054944)

**Cause: a poisoned persisted YouTube session -- NOT ad blocking, NOT the IP.**
Established by capturing a live failure and A/B-ing one variable at a time
(full matrix in `clear-view/ClearView.md`); ad blocking off reproduces the
error exactly, a session reset clears it. The state rides on the
`persist:youtube` partition's cookies/storage, which is why it survives
reloads, hits every video, and clears by itself days later.

**The fix is `youtube:reset-session`** (`clearStorageData` on the partition);
the recovery ladder does it automatically on rung 2. A recurrence that survives
a reset means Chromium is genuinely too old for what YouTube is serving -- the
Learn-more link is `p=player_error1`, anchored at "update your browser" -- and
that needs an Electron upgrade (the app pins 35 = Chromium 134), not retrying.

Detect it with `ytInitialPlayerResponse.playabilityStatus.status === "ERROR"`
or `document.querySelector("yt-player-error-message-renderer")`. **Do not** key
off the masthead, `#movie_player` or the message text: the error renders inside
the normal app shell, the dead `#movie_player` is still in the DOM, and the
text is localised.

### Ad-blocking rules

These are real improvements found while chasing the above, and worth keeping,
but none of them was the cause of error 282054944.

- **Never redirect a blocked request to a `data:` URL.** Chromium's
  `IsSafeRedirectTarget` rejects `data:` as a redirect target for *every*
  resource type, not just frame navigations. The request fails with
  `net::ERR_BLOCKED_BY_CLIENT` instead, so a "stub" written that way is
  silently identical to `{ cancel: true }`. Verified in Electron 35.
- **Stub through the privileged `cvstub://` scheme instead** (registered with
  `protocol.registerSchemesAsPrivileged` before app ready, served per session
  with `ses.protocol.handle`). A custom standard+secure scheme IS a legal
  redirect target: the request completes with a real 200 and an inert body.
- **A failed ad request is a loud "I block ads" signal.** YouTube's page JS sees
  the rejection directly. Answer with an inert 200; only cancel where no body
  makes sense (documents, media).
- **Keep `window.google_ad_status` defined.** The real
  `static.doubleclick.net/instream/ad_status.js` sets it and YouTube's detector
  reads it; an empty stub leaves it `undefined`, which is the single loudest
  tell. Serve `window.google_ad_status=1;` (what uBlock Origin's neutered
  ad_status.js does).
- **Never hardcode a Chrome version in the spoofed UA.** `Sec-CH-UA` client
  hints are generated from the real engine and cannot be overridden by
  `setUserAgent`, so a pinned `Chrome/131` on a Chromium 134 build advertises a
  UA that contradicts its own hints. Build the string from
  `process.versions.chrome`.
- **Electron allows ONE `webRequest` listener per event per session** --
  re-registering silently replaces the previous one. To toggle blocking at
  runtime, check a flag inside the handler; never re-register.
- **Any app with a persistent partition must take
  `app.requestSingleInstanceLock()`.** Two copies share the same
  `%APPDATA%/<app>` profile and Chromium can only hold the cookie DB lock once;
  the loser runs on a cookie jar that never persists (verified: cookie count 0
  while the other copy is up, plus `Unable to move the cache` / quota DB errors
  in the log). Every page load then looks like a brand-new visitor.
- Recovery ladder (renderer, `checkForErrorPage` in `index.html`): reload ->
  `youtube:reset-session` (the rung that actually fixes error 282054944) ->
  pause network ad blocking -> stop and tell the user. Retrying the same page
  in the same session is the one thing that cannot work.
- To verify any of this end to end, run the app with
  `--remote-debugging-port=<port> --user-data-dir=<temp>` (a temp profile keeps
  the single-instance lock from blocking the test copy) and drive it over CDP
  with Node's global `WebSocket`. Assert: `google_ad_status` is 1, a blocked
  `fetch` resolves 200, a blocked image loads 1x1, and the player exists.

## Lazy Loading (markdown-viewer)

Deliberate design, do not regress -- large directories must open fast:

- File CONTENTS are read only on click (`read-file` in `openFile`). The
  sidebar scan (`scan-dir`) returns metadata only: name/path/size/mtime.
- Open tabs cache their content (`tab.content`); switching tabs never
  re-reads from disk.
- The directory watcher refreshes the tree hierarchy only (fs-add/fs-unlink).
  Content is re-read on fs-change ONLY for files currently open in a tab
  (and not dirty).
- Startup opens at most one file (the first in the tree).

## Theming (markdown-viewer)

- All theme/style decisions live in `markdown-viewer/theme.json` -- colours,
  syntax palette, fonts, metrics, and prose decisions like `--quote-style` /
  `--quote-color`. Both `dark` and `light` palettes are kept there.
- The bootstrap in `index.html` `<head>` reads `theme.json` fresh on every
  launch (synchronous `fs` read before first paint) and applies the active
  palette as CSS custom properties. Editing `theme.json` and re-running
  `npx electron .` is all it takes -- no rebuild.
- CSS keeps only composed values (bevels) and aliases (`var(--...)`
  references); new style decisions go into `theme.json`, not hardcoded into
  selectors. Reference them as `var(--name)`.
- `theme.json` is listed in the electron-builder `files` array.

## File kinds (markdown-viewer)

- Unity shaders (`.shader`, `.hlsl`, `.hlsli`, `.cginc`, `.compute`) are code
  files: highlighted by the HLSL/ShaderLab grammar registered at the top of
  renderer.js (`disableAutodetect`, so it never claims unlabelled fences).
  pack.js must NOT list `.shader` as binary -- that silently dropped shaders
  from every bundle.
- `.png` / `.jpg` / `.jpeg` list behind the `{ }` code toggle and open as
  READ-ONLY tabs whose content IS a one-line base64 data URI: Raw shows it,
  Preview points an `<img>` at it. Rules with teeth:
  - `makeFolderRecord` marks images `readOnly`; that is what keeps the 3 s
    auto-save from writing base64 text over the image. main.js also refuses
    `save-file` / `save-sibling-file` on an image, independently.
  - `save-file-as` under an image name decodes the data URI back to bytes
    (type must match the extension) and refuses anything else.
  - `PREVIEW_IMAGE_TYPES` / `MAX_IMAGE_BYTES` (main.js) are mirrored by
    `IMAGE_EXTENSIONS` / `IMAGE_MAX_BYTES` (markdown-viewer.js). 10 MB cap:
    a 9 MB PNG opens Preview in ~0.3 s, Raw (12.6 M chars) in ~1.2 s.
- The sidebar kind filter (`#sidebar-ext-filter`, `syncExtFilterOptions()` in
  renderer.js) is rebuilt from `allFiles` on every `renderFileList()`, so it
  only ever offers extensions that are listed right now and follows the `{ }`
  toggles. A kind that vanishes falls back to `all` (also the default and the
  state after opening a new source). Bundle meta entries are only in `all`.
- CDP check recipe: `cmd.exe /c "node_modules\\electron\\dist\\electron.exe .
  --remote-debugging-port=9333 --user-data-dir=%TEMP%\\mdv-probe-profile"`
  (own profile, so a running packaged MarkdownView.exe does not collide),
  then drive it with a Windows `node.exe` script (global `fetch`/`WebSocket`).
- `security-smoke.js` (last checked 2026-10-04) stops at its `.ftab`
  `cursor-grab` assertion: no `.ftab` rule sets that cursor, at HEAD either,
  so every assertion after it is unverified until test or CSS is reconciled.

## remotion-dev (the one non-Electron app)

A [Remotion](https://www.remotion.dev/) sample that renders a Doppler effect
explainer to MP4. It is React-in-Chromium, not Electron, so most conventions
above do NOT apply to it: no `main.js`, no launcher `.cmd`, no `generate-icon.js`,
no `assets/` regeneration, no electron-builder. The ASCII-only source rule DOES
still apply (`\uXXXX` escapes -- see `LAMBDA` in `Field.tsx`).

```powershell
cd remotion-dev
npm run dev        # Remotion Studio on :3000, hot reload + timeline scrubbing
npm run verify     # asserts the simulation against the closed-form physics
npm run typecheck
npm run render     # -> out/doppler.mp4
```

- **`src/doppler/physics.ts` is the single source of truth.** Nothing in the
  video is keyframed: the on-screen pitch readouts, the waveforms and the
  wavelength brackets are all derived from two constants (`WAVE_SPEED`,
  `SOURCE_SPEED`) plus the current time. Change a constant and the whole
  diagram stays self-consistent. Do not hardcode a frequency into a component
  to "fix" a reading -- that is how a diagram starts lying.
- `observedFrequency()` bisects the arrival-time equation rather than applying
  `f*c/(c-v)` directly, so the pass-by instant and any future off-axis observer
  stay correct. `npm run verify` is what pins it to the textbook values; keep
  those assertions alive when editing the model.
- Panel waveform phase comes from `arrivingPhase()` (the emission phase the
  crest was born with), NOT from integrating the observed frequency. That is
  what keeps the wave continuous through the pitch drop instead of jumping.
- Fades keyed to an event (the pass-by flare) need a guard, not
  `extrapolateLeft: 'clamp'` -- clamping holds the value at full strength for
  the entire approach, which looked like a permanent glow.
- No webfont on purpose: a Google Font would need the network at render time
  and would silently change the output if the fetch failed.
- The first `remotion still`/`render` downloads a ~113 MB Chrome Headless Shell
  and frequently times out connecting on that very first launch. Just re-run it.
- `out/` and `node_modules/` are gitignored; the MP4 is a build artifact.

## screen-dimmer / note-stash

Rules with teeth, learned the hard way:

- **koffi takes HWNDs as BigInt/`intptr_t`, never the Buffer.**
  `getNativeWindowHandle()` hands you the handle's bytes; a Buffer passed to
  a `void*` param is its DATA address, not the value inside. Declare
  `intptr_t`, read the Buffer with `readBigInt64LE`, pass the BigInt.
- **Closing the screen-dimmer control window quits the app.** The overlays
  keep `window-all-closed` from ever firing; without `closed -> app.quit()`
  the screen stays dimmed with no UI.
- **One overlay per display** (`Map` keyed by `display.id`, synced on
  display-added/removed/metrics-changed). Each covers the full
  `display.bounds`, taskbar included, at 'screen-saver' level -- there is no
  "cover taskbar" option any more.
- **Dimmer state lives in main** and persists to `settings.json` (opacity,
  redTint; `enabled` always starts true, never saved). The
  control page renders it via `dimmer:get-state` + `dimmer:state` -- HTML is
  never the source of truth. The overlays have no renderer logic at all:
  main paints them (`applyOverlayLook`).
- **The overlay is an OPAQUE window at window-level alpha, never
  `transparent: true`.** Dim + tint collapse to one colour at one alpha
  (`overlayLook()`), applied with `setBackgroundColor` + `setOpacity`
  (LWA_ALPHA, blended by DWM). A `transparent: true` Chromium window is an
  UpdateLayeredWindow (per-pixel, CPU-fed) layer: flicker-prone, and on
  Windows 10 `setContentProtection` silently fails on it (affinity stays
  0 -- measured, not assumed).
- **Every window is excluded from screen capture** (`excludeFromCapture`,
  WDA_EXCLUDEFROMCAPTURE) -- PrintScreen, Snipping Tool, OBS and screen
  sharing see the undimmed desktop. Only on build >= 19041: older Windows
  treats the flag as WDA_MONITOR and would record a black screen. Chromium
  applies the affinity on first show, so check it after `show`, not at
  creation.
- **Z-order re-assert is atomic and lazy** (`restack()`): skip entirely while
  the order is already right; otherwise one DeferWindowPos batch, control
  panel on top, overlays directly beneath. Raising windows one at a time let
  an overlay sit above the panel for a frame (a dimmed-panel flash). Call it
  after anything that shows windows or changes their level. A window still
  above us right after a restack is in a higher z-order band (Clock's "keep
  on top" mini view, Explorer's ThumbnailDeviceHelperWnd and
  EdgeUiInputWndClass -- all seen on this machine) and is put in
  `outOfReach` instead of being fought every second. Those windows are not
  dimmed; that needs UIAccess.
- Testing from WSL works: run `node_modules/electron/dist/electron.exe .` in
  the app folder, then inspect windows with a PowerShell `Add-Type` user32
  script (GetWindowDisplayAffinity, GetLayeredWindowAttributes, GW_HWNDNEXT
  walk) and compare a `Graphics.CopyFromScreen` mean with/without the app.
  Killing the WSL shell does NOT always end electron.exe -- `taskkill /F /T`
  the PID you launched. An orphaned instance keeps the single-instance lock,
  so the next launch quits silently with exit code 0 and you end up testing
  the OLD code: check `Get-Process electron` before every run.
- **note-stash's default profile path is derived at runtime**, never read
  from profiles.json (the file travels between machines; absolute paths do
  not). Unreachable profiles are reported `missing`, never created.
- **Flush pending auto-saves before any main-side mutation** (rename,
  delete, create, profile ops, undo/redo, close): the debounce targets
  `pendingName` captured at `input` time, never `selected` at fire time.
- **A paste preventDefault must be synchronous.** After an `await` it is a
  no-op, and text+image clipboards (Word/Excel) paste twice. Decide text-
  field vs image-note before the first await.

## Unity3DCustomConsole

**Start with `Unity3DCustomConsole/GOAL.md`** (purpose, every path incl. the `WORKSPACE/UPM` copy,
architecture of app + package, verification, rules, decisions).

Chrome-DevTools-style console for Unity: `CCON.Log(anyObject)` in a game shows a
row that expands lazily, one level per click. Electron app + a local UPM package
(`unity-package/`, `com.space_upm.custom_console`, C# 7.0) + a dotnet harness for
its engine-free half. Wire format: `Unity3DCustomConsole/protocol.md`; usage and
deviations: its `README.md`. Rules with teeth:

- **Electron main is the TCP server (127.0.0.1 only), Unity is the client.** Unity's
  Mono cannot host a WebSocket server. Every inbound line goes through
  `lib/protocol.js` (typed copy of known keys; >1 MB lines dropped whole) and every
  renderer request is validated again in main. Renderer text is `textContent` only.
- **Getters never run on expand** -- only on an explicit `invoke`. `Renderer.material`
  instantiates a copy (harness B31/B32 prove expand = +0 Materials, invoke = +1).
- **Handles are deduped per log entry by reference** (`HandleTable`): that is what
  makes a cyclic graph cost one level per call and what lets the UI say
  "same as ^N" (equal handle = same object). Mutation-proved in `_harness`.
- **Never `Application.quitting` in the Editor**: Unity raises it on every Play stop,
  which silently stopped the transport for the rest of the Editor session. The
  Editor uses `EditorApplication.quitting` + `beforeAssemblyReload`.
- **Unity 6000.6 deprecates `DEVELOPMENT_BUILD`** (UAC0009 per use): gate on
  `UNITY_EDITOR || UNITY_INCLUDE_INSTRUMENTATION` (Instrumented/Checked/Debug
  variants define it; Release does not). Package floor is therefore 6000.6.
- **advent has domain reload OFF on Play** (`EnterPlayModeOptions: 3`): statics and
  the PlayerLoop survive, so the session renews in `SubsystemRegistration` and the
  pump is inserted only if absent. A real domain reload (harness B42) uses
  `EditorUtility.RequestScriptReload()`.
- **In the Editor, `Application.runInBackground = x` writes Player Settings** (the
  CLI showed `projectValue: true` after an Edit-mode write; a project save would
  persist it). The client touches it only while playing and restores it on
  `ExitingPlayMode`.
- **An unfocused Edit-mode Editor does not tick**, so Edit-mode requests wait;
  Play mode sets `runInBackground` while connected. Harness phase B keeps
  `set_auto_tick` on and restores it at the end.
- **`playmode start` right after a domain reload is silently ignored** (unity-cli
  trap 35): wait for `status: ready`, start, then poll `playMode: playing`.
- **Scrolling only ever turns Follow OFF** (user, 2026-12-10): reaching the bottom by wheel or
  scrollbar never re-enables it; only the Follow button or End does (harness A14c2).
- **Every app-made scroll goes through `setScrollTop()`** (renderer.js) so the scroll
  handler can tell it from the user's; a raw `scrollTop =` flipped Follow and moved
  rows under a CDP click. Keyboard mode ignores Chromium's synthetic mousemoves
  (`movementX/Y == 0`) that fire when content scrolls under a still pointer.
- **Electron's CDP has no `Browser.setWindowBounds`**: harness/shoot size the window
  with the test-only `--ccon-size=WxH` flag (like `--ccon-port`, `--ccon-data`);
  other scales are `Emulation.setDeviceMetricsOverride` + a page reload so `srcset`
  picks the asset drawn for that scale (logos are rendered at 1x/1.5x/2x, so
  `image-rendering: pixelated` never upscales).
- Saved sessions: main names the file; the renderer writes `savedAt`, `tab`, `count`
  before `entries` so `session-list` reads only the first 4 KB of each file.
- **Plain C# expands without Unity's main thread**: `getProps/copy/stats/release` are
  answered on the socket thread; meeting any `UnityEngine.Object` (even `== null` is
  native code) throws `MainThreadRequiredException` and the request goes to the main
  thread instead. A frozen Play (unfocused, Run In Background off) showed "loading"
  forever before this; Run In Background is also re-asserted every tick now.
- **The `>` prompt is not an eval, and has ONE form**: `ClassName.CCONIns.MethodName(args)`,
  Play mode only. `CommandParser` reads one call with literal args; `CommandRegistry` reaches
  only instance methods declared in user code on classes with a static `CCONIns`. Static
  commands, `[CconCommand]` and `ICconCallable` were removed (user, 2026-12-09: keep it
  simple). Never widen it to arbitrary code: anything reaching the port would run it.
- **Unity's asset import workers load editor scripts too** (`Unity.exe -batchMode -name
  AssetImportWorkerHW1`, own pids). Each ran `[InitializeOnLoadMethod]`, connected as
  "advent / Editor" with its own session and took the Editor's tab over, so after a
  recompile the real Editor's new logs showed stale. `HandleEditorLoad` now returns when
  `AssetDatabase.IsAssetImportWorkerProcess()`; `hello` carries `pid` and a second live
  process of one project gets its own tab. Proof: netstat showed 3 connections (1 Editor
  + 2 workers) before, 1 after.
- **Recompile And Continue Playing** (`ScriptCompilationDuringPlay = 0`) reloads the domain
  mid-Play: `RuntimeInitializeOnLoadMethod`s (the player-loop pump insert) do not run
  again, only `InitializeOnLoad`. So the Editor pumps from `EditorApplication.update` in
  both modes (it also answers while Play is paused); the player loop pumps only in builds.
  The forced-runInBackground flag lives in `SessionState` so the reload cannot lose it.
  Verified live: codeLoadCount 2 -> 3 while playing, then log, Transform expand, getter,
  `call` and the `Debug.Log` mirror all worked.
- **No Play / Stop from the viewer** (built, then removed 2026-12-09): `unity command editor.playmode
  start` sent from the viewer entered Play in an unfocused Editor WITHOUT recompiling changed
  scripts -- Unity's Auto Refresh only runs when its window gets focus. Re-adding it needs an
  `asset refresh` + `script recompile` (and a wait for it) before `start`.
- **Copy value (full depth) writes every object ONCE** (`FullCopyBuilder`: scan for shared
  objects, then `"$id"` on first sight, `{"$ref": n}` after) -- following references without
  that is the Newtonsoft self-avoiding-walk explosion. It runs on its own 256 MB-stack thread
  (a 10,000-node chain recurses 10,000 deep), never touches the Unity API (Unity objects ->
  `"[Type]"`), caps indent at 32 levels (else a deep chain is quadratic: 500M chars measured)
  and streams `copyChunk` lines of <= 128K chars under the 1 MB line cap.
- **The GUI serves the control port too** (`startHeadless(..., isGui: true)`, Unity port + 1;
  `--no-ccon-control` turns it off): agents query while the user watches. Its reqIds start at
  1,000,000,000 so they never collide with the window's; `quit` is refused in GUI mode.
- **Several Editors, one viewer: never guess** (headless `findEntry` / `pickConn`): a label logged
  by two live projects, or `call` with two connected projects, is refused with the project list
  until `--project` names one; entries carry `project` (harness C08c).
- **Anonymous `new { }` previews** (user, 2026-12-12): the compiler-generated ToString prints
  `System.Collections.Generic.List`1[...]` (no counts), so `ValueFormatter` ignores it for anonymous
  types and writes `{RED: List<..>(3), BLUE: ..}` (all members up to 8, type shown as `anonymous`).
- **`CCON.LogSnapshot` = `SnapshotCloner`** (user, 2026-12-12): lists / dictionaries / arrays are
  rebuilt through their API so `depth` counts the levels the viewer shows (a field-wise copy of
  `List<T>` would spend a level on its private `_items`); other types copy field-wise via
  `MemberwiseClone`. Never copy Unity objects or types with a finalizer (a copied SafeHandle-style
  object would release the ORIGINAL's native resource when collected). Synchronous on purpose.
- **`CCON.Disable()` / `Enable()`** (user, 2026-12-12): a volatile flag checked first in every
  submit path and the `Debug.Log` mirror; never a message per call. The state rides on `hello`
  (`disabled: true`, re-sent on every switch and every connect) and the viewer shows a STICKY
  banner + tab tag, not a warn row (user: warnings are filtered out 98% of the time; harness A14k).
  Gate verified live via `unity command script eval` (nothing logged while disabled arrived).
- **Debug.Log mirror checkbox** (user, 2026-12-12; on at start, not persisted): the viewer sends
  `{op:"mirror", enabled}` on change AND with every hello (a domain reload resets Unity's flag to
  on); Unity gates `HandleUnityLog` on `!isDisabled && session.IsMirrorOn()`, so Disable() always
  wins. Answered off the main thread. Harness A14l, CoreLogic Mirror_RequestFlipsGate.
- **`#<entryId>` targets** (2026-12-12): headless `findEntry` accepts `#37` for any label/step
  command, so a label logged once per loop iteration reaches every iteration; `entries` carries
  `snap` (headless stores it on the entry -- forgetting that field hid it; harness C04b).
- **Runaway loops** (user, 2026-12-13): `FloodGuard` (2000 log calls/s, checked BEFORE the stack
  trace so skipped calls cost one lock) + one error row per window with the skip count; the
  transport now also reports queue drops while connected. `CCON.ShouldStop()` + **Stop loops** /
  `Q stop`: op handled off the main thread (the loop holds it); cleared once seen or after 2 s
  unseen (a frame update may run before the coroutine that checks it). Nothing can stop a loop
  that does not check (Thread.Abort is unsafe in Unity), nor an endless recursion.
  Which loop stopped: `ShouldStop([CallerMemberName], [CallerFilePath], [CallerLineNumber])` names
  the call site at compile time; the site string is built only AFTER the volatile pre-check, so
  an idle check stays allocation-free. First sight per site -> a `CCON.Stop` row (stack +
  `StackFormatter.GetRecursionDepth`); expiry -> one summary row with per-site counts. Verified
  live via `script eval` + `Q stop`: nested loop ended at 3.1 s, recursion reported depth 50.
- **`CCON.Over(limit)`** (user, 2026-12-13: "least API, like ITER.iter_inc"): `SiteBudget` (CoreLogic,
  compiled in Release too) keys a [ThreadStatic] dictionary by caller file reference + line; a
  run key is the FRAME (user, 2026-12-13: the earlier 100 ms gap rule was dropped -- it reset a
  loop whose single pass took > 100 ms, so a slow synchronous loop never tripped). Frame =
  CconRuntime.frameStamp (+1 per Pump) on the main thread, Time.frameCount in Release, 0 on
  workers. `OverTime(seconds, id)` = same keys, a clock per run. Live: OverTime(2) ended at
  2003 ms; a 150 ms-per-pass loop with Over(10) tripped at 11. ~51-68 ns/call CoreCLR, 53 ns Mono. Same line = same
  counter (a one-line `script eval` shared it -- test with newline-separated code). Optional
  `object id` keys the budget instead of the line (shared across lines/methods); ids compare by
  VALUE (`Equals` / `GetHashCode`: 1 == 1, built strings == literals, 1 != "1" != 1L), lines by
  literal reference. Live: string id 600 + 400 and int id 700 + 300 = 1000 shared.
- **`CCON.ReqStop`** (user, 2026-12-13; first named REQS): property alias of ShouldStop() for loop conditions. A property
  by explicit user request (WORKSPACE conventions prefer Get/Is methods: deviation accepted for
  the facade). No caller info on properties -> call site from StackTrace, only while
  a stop is pending; `<Name>d__N.MoveNext` frames are shown as `Name` (live: `Initialize (eval.cs:3)`).
- **Unity rich text in messages** (user, 2026-12-13; advent logs 151 `.colorTag()` calls): renderer
  `richLines` parses color / b / i into DOM spans (no innerHTML; colors only from Unity's name
  table or a validated #hex), carries open tags across lines, drops size / material / quad (the
  virtual list needs one row height), leaves unknown tags literal. Only message text (string
  entries, Debug.Log mirror) -- never object previews / string field values. Harness A14n.
- **`string.Tag()` + `RichTag`** (user, 2026-12-13): CoreLogic `RichText`; enum named `RichTag`,
  not the requested `TagType` (workspace projects reserve `TagType` for Unity tags -> ambiguity
  with `using SPACE_UPM.CustomConsole`). Viewer renders u / s too. **Favourites**: `tab.FAV` Set,
  memory only, cleared by Clear and by the entry cap; star column (16 px, left of the gutter),
  Shift+F on the selected row (in the filter / prompt it stays a capital F), right-click; F2 jumps.
  Traps: the row class must not reuse the cell class (`.fav` on the row hid the whole row) -> `faved`;
  never name a cell `btn` -- `.btn` is the global dialog-button style (padding + bevel) -> `star`.
  Harness A14o / A14p / A14q.
- **Readable stack traces** (user, 2026-12-13): renderer `parseFrame` reads Unity (`NS.Class:Method (args)
  (at file:line)`), exception (`NS.Class.Method (...)`) and .NET (`at X in path:line N`) frames;
  `<hash>:0` = no source; engine = no file or UnityEngine / UnityEditor / Unity. / System / Mono;
  `<Logic>d__2` and `<<Name>>d__0` (async, seen live) read as the method. Default view folds
  engine runs, tags the origin (first non-package source frame); raw view per entry. Harness A14r;
  parser also run on real Debug.LogException / LogError stacks captured from advent.
- **Trap: anchor-based edits can match twice.** A replace anchored on `  mirrorBox.addEventListener`
  also matched inside `setFilter()` and pasted listener code into it (every level click added a
  listener). Anchor on a unique line; after scripted edits grep that each inserted block occurs once.
- **Headless** (`--headless`, `lib/headless.js`): no window, JSONL log, loopback control
  port (Unity port + 1); `tools/ccon-query.js` is the client and must run under Windows
  node. Agent recipe: `WORKSPACE/.agents/skills/unity-ccon/SKILL.md`.
- **Two package copies**: develop in `unity-package/` (the `_harness` compiles it);
  projects install `WORKSPACE/UPM/com.space_upm.custom_console/`. `node tools/upm-sync.js`
  (dry run, exit 1 = drift; `--write` copies, `.meta` files flow to the side lacking one).
- Verify: `node --check`; `_harness` `dotnet run -- test` (166 checks, compile items
  22); `tools/harness.js` (68 checks: phase A fake Unity 52 + phase C headless 16;
  phase B with `--unity-project` against the advent Editor in `custom-console-test.unity`);
  `tools/shoot.js --tag x` (15 states, `report.json` pass = zero console errors). All must
  print ALL PASS.
- Critic score history: 7.1 -> 8.2 -> 8.5 -> 8.8 (pass is > 8.5); UI critique round 2026-12-14:
  7.5 -> 8.3 -> 8.6 -> 8.8.
- **UI rules from the 2026-12-14 round** (full list: its README "The UI"): icons are generated
  pixel art (`generate-icon.js` `ICONS`, colours read from theme.json, 1x/1.25x/1.5x/2x via CSS
  `image-set` classes `.ico-*`), never font glyphs. Red = a problem (error rows / count / badge)
  plus one accent mark per component, and the Stop loops octagon (user, 2026-12-14: always red);
  star / Save / Load icons are monochrome grey (user); selection is neutral `--row-sel`.
  Narrow windows never lose a control: `fitChrome()` folds toolbar labels `#toolbar.f1..f8`
  only while the row overflows (level labels last; Mirror keeps a word), verified at
  640..1600 px with 6-digit counts; tabs drop the sub-label (E / P tag instead) before the title.
  Plain mirrored Debug.Log rows carry no chip.
- **Zoom** (user, 2026-12-14, as markdown-viewer): Ctrl+wheel / Ctrl+= / Ctrl+- / Ctrl+0 ->
  `webFrame.setZoomLevel` (preload), 0.5-level steps clamped +-5, localStorage `ccon_zoom`. The
  viewport's wheel handler returns on Ctrl, else a zoom gesture paused Follow. The list is laid out in
  CSS px, so zoom is just a resize (re-render + `fitChrome`).
  Off the drawn icon scales (1 / 1.25 / 1.5 / 2 dppx) the shrunk pixel art uses `image-rendering: auto`
  (a resolution media query): nearest-neighbour shrinking dropped whole pixel rows at 69 %.
- **Trap: harness/shoot need a visible window.** Displays asleep or the window covered -> Windows
  occlusion tracking hides it, rAF stops and A13/A14 click the wrong row (`scrollToRow` null).
  Launch with `--disable-features=CalculateNativeWinOcclusion --disable-backgrounding-occluded-windows
  --disable-renderer-backgrounding` (same code then passed 68/68).
- **Theme = the house retro chrome** (2026-12-10): theme.json carries the markdown-viewer /
  general-utils bevel tokens (`--face*`, `--hi-*`, `--sh-*`, `--field`, `--accent` #ff4444) plus
  the log's own `--tok-*` / `--warn-*` / `--err-*` / `--row-*`; index.html composes
  `--bevel-out/in/field/groove/tab` and holds no colour literal. Entry labels stay neutral
  (`--tok-label`), not accent-red, so error rows keep the only red text. Cursors come from
  `generate-icon.js` (`cursor-default/pointer/text.png`, same pixel art as general-utils).
  renderer.js reads only `--row-h` / `--indent`, main.js only `--bg`: keep those keys.

## instagram-chat-scraper (Electron: sign in, pick a DM, date range -> .txt + analysis)

**Start with `instagram-chat-scraper/README.md`.** Instagram runs in a `<webview>` on
`persist:instagram`; the scrape writes `<chat>_<from>_to_<to>.txt` + `_analysis.txt` and the
Analysis tab draws the same numbers (`lib/analyze.js` computes once in main). Rules with teeth:

- **The direct_v2 REST API is dead on the web** (verified 2026-12-14: `/api/v1/direct_v2/inbox/`
  answers 404 "Page Not Found" even from Instagram's own page context). DMs are GraphQL:
  `PolarisDirectInboxQuery`, `IGDThreadDetailQuery` (newest 20 + `page_info`), then
  `IGDMessageListOffMsysQuery` `{after: end_cursor, first: 20, id: thread_fbid}` for older pages.
  The browser extension (below) still uses REST and is broken for the same reason.
- **Never invent a GraphQL request.** `main.js` attaches `webContents.debugger` to the guest and
  records the page's OWN `/api/graphql` POSTs into `lib/gql.js` `TemplateBook` (tokens, doc_id,
  relay-provider variables); replays change only variables and go out through `lib/agent.js`
  `post()` from inside the page. Our own bodies are kept out of the book (`ownBodies`).
  `KNOWN_DOCS` are a fallback only; a stale messages doc self-heals by wheel-scrolling the open
  chat (`learnMessageList`, trusted `Input.dispatchMouseEvent` -- synthetic scrollTop changes do
  NOT make Instagram page).
- **The agent runs in an isolated world** (`executeJavaScriptInIsolatedWorld(1201, ...)`), never
  the page's main world; the webview has no preload, `sandbox: true`, partition + URL pinned in
  `will-attach-webview`. Verified: isolated-world fetches carry the page origin and cookies.
- **Thread id = `thread_key` / `thread_fbid`** (15 digits, the `/direct/t/<id>/` URL id). The
  39-digit `thread_id` is the old REST id; the inbox exposes it as `v2Id` only.
- **A share's caption is not its sender's text.** `normalizeSlideMessage` keeps `text` =
  `text_body` only; `share_from` / `share_title` carry the post's author and caption, previews
  are `kind: "preview"` (not photos). Before this, a real chat of forwarded reels showed
  "shared" as its top word and captions as "longest message" -- regression tests in
  test/analyze.test.js and test/gql.test.js.
- Reactions can arrive as admin events ("X reacted <emoji> to your message"); counted only when
  no message carries inline reactions, so the two never double count.
- End-to-end encrypted chats never pass through GraphQL: `Auto` falls back to the page-text
  reader (agent `domStart`, ported from the extension), which needs the chat ON SCREEN -- the
  Instagram pane stays laid out under the others (z-index, never `display:none`) and a cover
  asks the user not to touch it.
- Exports: never overwrite (`freePair` keeps `.txt` and `_analysis.txt` suffixes together);
  the renderer addresses runs by id, never by path. `runs/`, `history.json`, `settings.json`
  hold other people's messages -- gitignored; keep them out of pack.js bundles.
- Verify: `npm test` (115 checks), then `tools/harness.js` (63 checks against a fake Instagram
  served through DevTools `Fetch` interception on the webview, `--proxy-server=127.0.0.1:9`
  keeps it offline). Live-session diagnostics: `tools/probe.js`, `tools/diag-*.js` print
  endpoints and response SHAPES only, never message content.
- Layout guards in the harness exist because each one regressed once: the empty Transcript pane
  covering the status bar (`#tr-empty` must stay `height:auto`), the inbox list growing to its
  content height inside the scrollable sidebar (`#g-convo` / `.list` need flex-basis 0 + a
  min-height), START scrolling out of view (sticky `#run-box`), and the sidebar overflowing at
  1280x720 (the common 1920x1080 @150% size).
- **Two list toggles, never coupled** (user, 2026-12-14): the sidebar's **Hide list**
  (`body.inbox-collapsed`, settings `inboxCollapsed`) collapses step 1 to the picked chat;
  the Instagram toolbar's **Show/Hide chat list** (settings `igFocus`, default ON) hides
  Instagram's OWN left side while a chat is open -- what the user actually asked for. Agent
  `focusChat()` finds it by LAYOUT (classes are generated): walking up from the composer, every
  sibling column entirely left of it, >= 50% page tall, <= 50% wide. Live Instagram: the list
  is `role=navigation` "Thread list"; the rail is an absolute 72 px column inside a ZERO-WIDTH
  fixed box (so zero-width siblings are searched inside, `columnIn`), and the content keeps a
  72 px `padding-left` spacer that `closeSpacer` zeroes (and restores). Never hidden on
  Messages (no chat open). fake-pages.js mirrors that exact structure.
- Live page title is the generic "Instagram \u2022 Messages": `guessTitle` falls back to the
  topmost h1/h2 inside the chat column (an h2 in the profile link).
- Bump `IGAgent.version` (agent.js + the check in main.js) whenever agent.js changes, or a
  page that already holds the old agent keeps running it.
- Critic score history: 7.8 -> 8.3 -> 8.7, then 8.6 for the two list toggles (pass is > 8.5).

## browser-extensions/instagram-chat-scraper (Brave/Chrome MV3 extension, not Electron)

Exports the open Instagram DM thread to JSON/CSV/TXT/HTML. No launcher, no
electron-builder; `npm run build` (dependency-free) regenerates `assets/`
icons and copies an explicit file list to `dist/instagram-chat-scraper/` for
`brave://extensions` -> Load unpacked. ASCII-only and generated icons apply.

- The export runs in `content.js` (the tab), never in the popup: a popup
  dies when it loses focus. The popup only polls `igcs:status`.
- Page-scroll mode (`scrapeDom`) steps by `-stepPx` / `+stepPx` rather than
  setting `scrollTop = 0`, because Instagram's Comet chat uses
  `flex-direction: column-reverse` (where `scrollTop === 0` is the bottom and
  upward scroll is negative) and virtualises the message list (~7 rows mounted
  at a time). Every viewport step is harvested on the way up and merged by DOM
  node identity + content-signature overlap.
- `lib/format.js` is the ONE record shape + serialisers (UMD, shared with
  `test/format.test.js`). CSV cells starting `= + - @` get a `'` prefix;
  HTML export escapes everything and drops non-https URLs. Keep both.
- Nothing leaves the browser: no background fetches to third parties.
- Verify: `npm test`, then `tools/harness.js` under any app's electron.exe
  (fake instagram.com with lazy-loading history + paged direct_v2 API; real
  content script in api / auto->dom / cancel modes). Must print ALL PASS.

## power.js (root CLI: close-all / sleep / hibernate / shutdown / restart)

Standalone, dependency-free CommonJS script like pack.js. `node power.js --help`.

- Actions chain left to right (`close-all shutdown`); the chain STOPS on the
  first failure, so an app still showing a "Save?" prompt blocks the shutdown
  queued behind it. `--force` is the only thing that kills or forces.
- close-all posts WM_CLOSE to the Alt+Tab window set (user32 via Add-Type) --
  it never kills by default. It skips the shell (by class, not explorer.exe,
  so File Explorer windows still close) and every ancestor of the script
  (the terminal/editor running it).
- PowerShell scripts are constants sent via `-EncodedCommand`; inputs go
  through env vars validated as integers. Never splice user input into them.
- Every sleep/hibernate/shutdown/restart first appends a row to
  `power-log.md` next to the script (`--log <file>` overrides), fsynced
  BEFORE the power call. If that write fails the action is refused -- the log
  is the guarantee, so never make it best-effort. `--dry-run` only prints the
  row it would write.
- Test only with `--dry-run` -- a real run closes the machine's apps.
  From WSL: `./power-toolkit.sh <args>` (runs the Windows node.exe).

## Transfer to Another Machine (pack.js / unpack.js)

Projects travel as a single ASCII `.txt` bundle:

```powershell
node pack.js -i "clear-view, yt-transcript, markdown-viewer, screen-dimmer, CLAUDE.md, pack.js, unpack.js, HowTo.md" -o "out-packed/nodeJsApps.txt" -ignore "ignored/, node_modules/, dist/, *.bak" -clean -copy
```

- Always add `*.bak` to `-ignore` (stale backups carry stale glyphs).
- `-clean` folds any remaining decoration; `-copy` puts the bundle on the
  clipboard. Expect `folded: 0` for app source (see ASCII rule above).
- Binary files (icons, screenshots) are auto-excluded -- they regenerate on
  first launch (see Generated Assets above).
- On the target machine: `node unpack.js -i <bundle.txt>`, then
  `npm install`, then `npx electron .` per app.

## Verification

- `node --check` every modified `.js` file.
- After UI/asset changes, launch the app once (from WSL:
  `cmd.exe /c "npx electron ."` in the app folder) and confirm the process
  starts clean.
- For generated images, decode the output and eyeball it before shipping.
- `asset-viewer/asset-report.js` is the command-line face of the app:
  `node asset-report.js -i <asset> -o <out>` prints the numbers (from the same
  inspect.js / obj.js / fbx.js readers the app uses, so a report and the HUD
  cannot disagree) and renders views by driving the app's own viewport over
  CDP -- `-no-render` skips Electron entirely for an instant, numbers-only
  pass. It saves and restores `settings.json` around the run, because a report
  must not move the user's window or last-opened folder. Renders default to
  `shaded`, not the app's shaded-wireframe, since a dense wireframe covers the
  surface it is drawn on.
- `asset-report.js -i <folder>` is folder mode (numbers only, never renders;
  `-json` JSONL / `-csv` / `-o .jsonl|.csv|.json|.txt|-`), and `-tree` dumps
  the glTF node tree (local TRS, own mesh + materials + world AABB, repeated
  siblings folded to `Name xN`, `-depth` / `-max-nodes` limits). Usage lives
  in `asset-viewer/README.md`. Rules with teeth:
  - Report rows have ONE definition: `library-rows.js` (UMD: a `<script>` in
    index.html before viewer.js, `require` in the CLI, listed in `files`).
    Never re-grow a copy of the columns in renderer.js.
  - `walk()` / `inspectAll()` / `SKIP_DIRS` live in inspect.js so folder mode
    scans exactly like the library; main.js imports them.
  - `gltfNodeTree()` (inspect.js) is header-only like the rest of the scan --
    per-node bounds come from accessor min/max, never from buffers.
  - Euler output is Unity order (Z, X, Y) on purpose: an X-mirrored export then
    reads (x, -y, -z) in Unity's Inspector. Recomposition was checked on 20k
    random quaternions; keep it that way if the maths is touched.
  - Folder mode sets `process.exitCode` instead of calling `process.exit()`:
    Windows pipes are async and exit() truncates a large `-o -` stream.
  - `window.__assetViewer.reportRows()` returns the app's report rows so a CDP
    harness can diff them against `asset-report.js -i <folder> -o -` (last
    check: 0 column diffs).
- From WSL (NAT networking) the Windows app's CDP port on 127.0.0.1 is NOT
  reachable, and killing a spawned `electron.exe` from WSL orphans its process
  tree. Run CDP harnesses on the Windows side with
  `ELECTRON_RUN_AS_NODE=1 WSLENV=ELECTRON_RUN_AS_NODE electron.exe script.js`.
  asset-report.js does exactly this by itself ("WSL bridge"): any run that
  needs the app re-execs through electron.exe with wslpath-translated paths,
  and `withApp()` strips ELECTRON_RUN_AS_NODE before spawning the app (without
  that the app starts as plain Node and "did not start").
- Audio/texture facts in folder mode (`-kind`, `-sheet`), rules with teeth:
  - `inspectWav` walks chunks by seeking and treats a `data` size of 0 or past
    EOF as "runs to end of file" (AssetRipper writes those) with a WARN in
    `audio.warnings` (which `warningsOf` includes). Chromium's decoder ignores
    the zero header too -- verified: such clips decode full length and play,
    so the renderer needs no repair. `loadAudio` keeps the header fields
    (`...header`) so the warning survives the decode.
  - `png-pixels.js` (CLI-only, NOT in `files`) decodes PNG with zlib to fill
    alphaUsed/alphaBinary/... with the same stride sampling as renderer.js
    `analyseAlpha`. Last check: 14 synthetic PNGs (every colour type, 1-16 bit,
    tRNS, Adam7, all filters) matched the expected values, and the CLI rows
    matched the app's own rows on every column after selecting each texture.
    The derived warning text lives in library-rows.js for both.
  - The contact sheet is drawn by the renderer (`__assetViewer.imageSheet`,
    `buildImageSheet`) from the real files; the CLI only pages and labels.
  - `CDP.send` clears its 180 s timer on reply. A live timer per call kept
    folder mode (which uses exitCode, not exit()) alive for three minutes.
- asset-viewer has a repeatable review harness:
  `node tools/shoot.js --tag <pass> --port <free port>` launches the app on its
  own temp profile, walks every state it has (viewpoints, zoom, modes, the
  three mesh formats, audio selection and crop, the texture pane, the export
  dialog) and writes `shots/<pass>/*.png` plus a `report.json` whose `pass`
  flag is false if the run logged a single console error, produced no crop, or
  failed any of the in-shot assertions.
- KNOWN ENVIRONMENT BLOCKER (historical): `npm run build` used to fail here
  at `packaging` with `self-signed certificate in certificate chain` while
  fetching the winCodeSign tool. **Last checked 2026-10-04: the Windows build
  (`cmd.exe /c "npm run build"`) completes and signs fine** -- the tool is
  cached now. If it comes back, do NOT "fix" it by disabling certificate
  verification; the tool needs to be cached or the corporate root trusted.
- `npm run build` from the LINUX npm fails with `wine is required` (it tries
  to stamp a Windows exe from Linux). The same Linux `npm install` had also
  rewritten package.json to floating ranges (`^43.7.7`, chokidar `^5.0.0`)
  and swapped node_modules. Recovery: `git checkout` package.json +
  package-lock.json, then the Windows toolchain only (see Node.js Runtime).
- **Electron 43 has no postinstall download.** After any `npm install` the
  binary is fetched lazily on first `npx electron .`, or explicitly with
  `cmd.exe /c "npx install-electron --no"`. Until then
  `node_modules/electron/dist/electron.exe` does not exist and every harness
  (shoot.js, home-check.js) fails to spawn the app.

# As A Reviewer
the viewer should be asethetic and completely funcitonal the UI/ViewPricinPles/exporting(if there is such funcitonality inside the application) options
After each completed attempt viewing experience, visual, font and environment, a separate critic agent (a brutal UI viewer who writes no code) takes its own screenshots from several
viewpoints and zoom levels, and scores the aesthetics from 0-10: >8.5 = right quality, 7 = good indie, 5 = programmer art. Pass = >8.5 with zero errors. Below that, the builder gets the ranked
issue list. now go.
