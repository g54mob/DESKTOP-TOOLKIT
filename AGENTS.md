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

### Single source of truth: `node-paths.cmd`

The absolute Node paths live in **one** file at the repo root: `node-paths.cmd`. To move or upgrade Node, edit the single `NODE_HOME` line in that file -- nothing else.

`.cmd` launchers must **never** hardcode a Node path. Call the shared file and use the variables it exports (`NODE_HOME`, `NODE_EXE`, `NPM_CMD`, `NPX_CMD`; it also prepends `NODE_HOME` to `PATH`):

```bat
@echo off
cd /d "%~dp0"
call "%~dp0..\node-paths.cmd" || exit /b 1
"%NPX_CMD%" electron .
if errorlevel 1 pause
```

Current consumers -- every Electron app in the tree has a double-clickable launcher named after its folder:

- `node-js.cmd` (root; runs the local Node with forwarded args)
- `clear-view/clear-view.cmd`
- `csv-viewer/csv-viewer.cmd`
- `markdown-viewer/markdown-viewer.cmd`
- `note-stash/note-stash.cmd`
- `screen-dimmer/screen-dimmer.cmd`
- `yt-transcript/yt-transcript.cmd`

> Note: two independent copies of Node v24.16.0 exist on this machine -- `Documents\nodeJs\node-v24` and `Documents\ig\nodeJs\node-v24`. The launchers used to disagree about which one to use. `node-paths.cmd` points at the former; switching is a one-line edit.

### Interactive terminal use

When running commands directly in a shell (not via a launcher), use the full paths:

| Standard Command | Use Instead |
|------------------|-------------|
| `node` | `C:\Users\PAVANK1\Documents\nodeJs\node-v24\node` |
| `npm` | `C:\Users\PAVANK1\Documents\nodeJs\node-v24\npm.cmd` |
| `npx` | `C:\Users\PAVANK1\Documents\nodeJs\node-v24\npx.cmd` |

### Examples

```powershell
# Running a script
& "C:\Users\PAVANK1\Documents\nodeJs\node-v24\node" app.js

# Installing dependencies
& "C:\Users\PAVANK1\Documents\nodeJs\node-v24\npm.cmd" install

# Running an npm script
& "C:\Users\PAVANK1\Documents\nodeJs\node-v24\npm.cmd" run dev

# Using npx
& "C:\Users\PAVANK1\Documents\nodeJs\node-v24\npx.cmd" create-react-app my-app

# Checking versions
& "C:\Users\PAVANK1\Documents\nodeJs\node-v24\node" --version
& "C:\Users\PAVANK1\Documents\nodeJs\node-v24\npm.cmd" --version
```

### Rules

- Never invoke bare `node`, `npm`, or `npx` from the system PATH.
- Always use the `&` call operator in PowerShell when the path contains spaces or is quoted.
- When creating `package.json` scripts, the scripts themselves can use bare `node`/`npm`/`npx` since they run within the npm lifecycle context. The full path is only required when invoking commands directly from the terminal.
- **`npm install` needs `NODE_HOME` on PATH, not just a full-path npm.** Some
  packages' postinstall scripts shell out to bare `node` themselves -- esbuild
  (a Remotion/Vite dependency) runs `node install.js` -- and npm hands those to
  `cmd.exe`, which searches PATH and fails with `'node' is not recognized`,
  leaving a half-written `node_modules`. Calling `npm.cmd` by absolute path does
  NOT fix this; the child process is what needs to find `node`. Prepend the
  directory for the install:

  ```powershell
  $env:PATH = "C:\Users\PAVANK1\Documents\nodeJs\node-v24;$env:PATH"
  & "C:\Users\PAVANK1\Documents\nodeJs\node-v24\npm.cmd" install
  ```

  The Electron apps never hit this because their launchers `call node-paths.cmd`,
  which already prepends `NODE_HOME` to PATH.

## Platform

- OS: Windows
- Shell: PowerShell
- Use Windows-compatible path separators (`\`) in file paths.
- Quote paths that contain spaces with double quotes.

## General Conventions

- Follow existing code style and patterns in each project.
- Prefer `const` over `let`; avoid `var`.
- Use ES modules (`import`/`export`) unless the project explicitly uses CommonJS.
- Run `npm install` (via the local Node.js path above) before attempting to build or test a project for the first time.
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
- **Thumbnails await `scene.whenReadyAsync()` before their one frame.** A mesh
  with a new attribute set compiles a new shader variant, and Babylon skips
  unready meshes: rendering immediately cached empty tiles. Any change to the
  tile renderer bumps `CACHE_VERSION` in main.js.
- Arrow keys walk the library in DRAWN order (`neighbourCard`, grouped by
  folder, 2-D in grid mode); the camera's keyboard input is removed so a key
  never does two things.
- The viewport toolbar must stay one row at 1067 px (the user's window); check
  the `.spring` width over CDP after adding a control.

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
  display-added/removed/metrics-changed and on cover-taskbar changes).
- **Dimmer state lives in main** and persists to `settings.json` (opacity,
  redTint, coverTaskbar; `enabled` always starts true, never saved). The
  pages render it via `dimmer:get-state` + `dimmer:state` -- HTML is never
  the source of truth.
- **note-stash's default profile path is derived at runtime**, never read
  from profiles.json (the file travels between machines; absolute paths do
  not). Unreachable profiles are reported `missing`, never created.
- **Flush pending auto-saves before any main-side mutation** (rename,
  delete, create, profile ops, undo/redo, close): the debounce targets
  `pendingName` captured at `input` time, never `selected` at fire time.
- **A paste preventDefault must be synchronous.** After an `await` it is a
  no-op, and text+image clipboards (Word/Excel) paste twice. Decide text-
  field vs image-note before the first await.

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
- After UI/asset changes, launch the app once (`npx electron .` with
  `NODE_HOME` prepended to `PATH`) and confirm the process starts clean.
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
- KNOWN ENVIRONMENT BLOCKER: `npm run build` (electron-builder) fails on this
  machine at `packaging` with `self-signed certificate in certificate chain`
  while fetching the winCodeSign tool -- the TLS chain here is intercepted and
  `%LOCALAPPDATA%\electron-builder\Cache\winCodeSign` is empty. `prebuild`
  (icons + fonts) and dev launches are unaffected. Do NOT "fix" it by
  disabling certificate verification; the tool needs to be cached or the
  corporate root trusted.

# As A Reviewer
the viewer should be asethetic and completely funcitonal the UI/ViewPricinPles/exporting(if there is such funcitonality inside the application) options
After each completed attempt viewing experience, visual, font and environment, a separate critic agent (a brutal UI viewer who writes no code) takes its own screenshots from several
viewpoints and zoom levels, and scores the aesthetics from 0-10: >8.5 = right quality, 7 = good indie, 5 = programmer art. Pass = >8.5 with zero errors. Below that, the builder gets the ranked
issue list. now go.
