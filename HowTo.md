# HowTo -- Run an app from source

How to get one of these Electron apps running after copying its files
somewhere new, **without** `node_modules/` or `dist/`.

Worked example: `markdown-viewer`. Substitute any other app folder
(`clear-view`, `csv-viewer`, `screen-dimmer`, `yt-transcript`) -- the steps
are identical.

> **`<path>`** throughout means wherever you keep this stuff -- the folder
> holding `nodeJs\`. On the machine these apps were built on that is
> `absolutePath\`, so `<path>\nodeJs\node-v24` expands to
> `absolutePath\nodeJs\node-v24`. Swap in your own.

---

## 0. Bring the right files

Each app's `.gitignore` is the rule: **copy everything except
`node_modules/` and `dist/`.**

```
markdown-viewer/
  main.js  preload.js  renderer.js  index.html
  package.json  package-lock.json
  markdown-viewer.cmd
```

The sources contain no hardcoded absolute paths, so the app folders are
portable as-is.

## 1. Keep `node-paths.cmd` one level up  <- the usual first failure

Every launcher calls `..\node-paths.cmd`, so the app folder must sit
**beside** it:

```
MyApps\
  node-paths.cmd          <-- required
  markdown-viewer\
    markdown-viewer.cmd
```

Copy the app folder on its own and it dies instantly, with the window
flashing shut before you can read it:

```
'...\markdown-viewer\..\node-paths.cmd' is not recognized as an
internal or external command
```

Fix: copy `node-paths.cmd` into the parent folder, or hardcode the path
back into that one launcher.

## 2. Point `node-paths.cmd` at your Node install

Install Node (**v24.16.0** to match), then edit the single `SET` line --
this is the only place any Node path is written:

```bat
set "NODE_HOME=<path>\nodeJs\node-v24"
```

Get it wrong and it says so, naming the file to fix, instead of failing
obscurely.

## 3. Pre-seed the Electron binary cache (do this *before* step 4)

On a TLS-intercepting corporate network Electron's binary download fails
with `SELF_SIGNED_CERT_IN_CHAIN`, leaving a half-extracted `dist/` and:

```
Error: Electron failed to install correctly, please delete
node_modules/electron and try installing again
```

Copy the cache across to the same location on the target machine and the
install resolves offline:

```
%LOCALAPPDATA%\electron\Cache\
```

It already holds a zip for **every** app (~103-115 MB each):

| App | Electron | Cached |
|---|---|---|
| `markdown-viewer` | 35.1.2 | yes |
| `clear-view` | 35.1.2 | yes |
| `csv-viewer` | 28.3.3 | yes |
| `screen-dimmer` | 34.5.8 | yes |
| `yt-transcript` | 35.7.5 | yes |

## 4. Install dependencies -- with Node on `PATH`

```powershell
cd MyApps\markdown-viewer

# The PATH line is NOT optional: electron's postinstall shells out to a
# bare `node`, and silently half-installs if it cannot find one.
$env:PATH = "<path>\nodeJs\node-v24;$env:PATH"

& "<path>\nodeJs\node-v24\npm.cmd" ci
```

`ci` rather than `install` -- the lockfiles are in sync, so you get the
exact pinned versions.

## 5. Verify, then launch

```powershell
Test-Path .\node_modules\electron\dist\electron.exe    # must be True
```

`False` means the download failed -- revisit step 3; launching is pointless
until this passes.

```powershell
.\markdown-viewer.cmd        # or just double-click it
```

---

## Recovering a broken Electron install

If step 5 returns `False`, delete the partial install and retry -- the
half-extracted `dist/` makes the installer *think* it succeeded, so it
will not retry on its own:

```powershell
Remove-Item .\node_modules\electron -Recurse -Force
$env:PATH = "<path>\nodeJs\node-v24;$env:PATH"
& "<path>\nodeJs\node-v24\npm.cmd" install electron
```

Last resort -- extract the cached zip by hand:

```powershell
Expand-Archive `
  "$env:LOCALAPPDATA\electron\Cache\<hash>\electron-v35.1.2-win32-x64.zip" `
  -DestinationPath .\node_modules\electron\dist -Force
Set-Content .\node_modules\electron\path.txt "electron.exe" -NoNewline
```

`path.txt` is required -- Electron reads it to locate its own executable.

## Known limitation

`markdown-viewer` loads **mermaid from a CDN**, so diagrams will not
render offline or behind the proxy. Everything else (highlight.js, marked,
chokidar) resolves locally, and the UI uses system fonts, so the rest of
the app works fully offline.
