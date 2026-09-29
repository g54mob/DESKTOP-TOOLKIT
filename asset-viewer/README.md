# AssetViewer

Retro asset library for game-dev source assets (glTF/GLB, OBJ, FBX, textures,
audio, fonts). Run: `npx electron .` (or `asset-viewer.cmd`). Build:
`npm install` then `npm run build`.

## Command line: `asset-report.js`

Uses the same readers as the app, so the CLI and the HUD always report the same numbers.

```powershell
node asset-report.js -i model.glb -o out            # numbers + rendered views
node asset-report.js -i model.glb -no-render -tree  # numbers + node tree
node asset-report.js -i <folder> -json -tree        # whole project, one row per file
node asset-report.js -i <folder> -kind audio -json  # sound catalog
node asset-report.js -i <folder> -kind image -sheet # texture list + contact sheet(s)
```

### One asset

| Flag | Meaning |
|---|---|
| `-o <path>` | output folder, or a `.png` / `.json` file |
| `-views <list>` | `iso,front,right,top` by default, `none` to skip |
| `-sheet` / `-json` / `-grid` | contact sheet / JSON report / keep ground grid |
| `-no-render` | numbers only, no Electron (instant) |
| `-quiet` | no text block |

Exit code 1 means the asset could not be read.

### Folder mode: `-i <folder>`

Scans every asset under the folder, skipping the same folders as the library
(`Library`, `Temp`, `node_modules`, ...). Folder mode reports numbers only, unless you add `-sheet`. It prints one line
per file:

```
Prefabs/Viking2_Water_0.glb   2 m x 4 m x 44.963 m   208 tris   pivot 8.653 m off-centre   [WARN: ...]
Audio/Sfx_Vehicle_Ambulance_Drive_Loop.wav   PCM 16-bit   0:04.00   48000 Hz   1 ch
Textures/Leaf.png   512 x 512 px   PNG RGBA   alpha cutout
```

| Flag | Writes |
|---|---|
| `-json` | JSONL, one row per file -> `<folder>_assets.jsonl` (empty columns dropped) |
| `-csv` | CSV -> `<folder>_assets.csv` |
| `-o x.jsonl` / `.csv` / `.json` / `.txt` | the file extension picks the format (`.txt` = the printed text) |
| `-o -` | JSONL to stdout (CSV with `-csv`) |
| `-kind audio,image` | only those kinds (`mesh`, `image`, `audio`, `font`) |
| `-sheet` | texture contact sheets, next to the rows file or beside the folder: `<name>_sheet[_NN].png` |

The columns match the app's Export > report exactly (both come from
`library-rows.js`). Folder mode exits 0 even if some files are unreadable; those rows say `readable: no`.

**Audio rows:** `format` (codec), `duration_s`, `sample_rate`, `channels`. A
WAV whose header gives the data size as 0 or as running past the end of the file (AssetRipper writes these)
gets its duration from the file size, plus a WARN. The app still plays such files.

**Image rows:** `image_width` / `image_height`, `image_alpha` (does the format have an alpha channel), and
`image_alpha_use`: `unused` (every texel 255), `cutout` (only 0 or 255), or
`blended`. The CLI decodes PNG itself to fill `image_alpha_use`. For JPEG
there is no channel. For GIF, WebP and BMP the field stays blank (not measured).

**Contact sheet (`-sheet`):** up to 100 textures per PNG (`-per-sheet <n>`),
each drawn in a 128 px tile (`-cell <px>`) over a checkerboard, so
transparency is visible. Each tile is labelled with the file name and
`WxH ext alpha-use`. Tiles appear in the same order as the rows. Small textures are enlarged by whole
multiples without smoothing. The sheet is drawn by the app, so this step launches
Electron.

**From WSL:** runs that need Electron (`-sheet`, rendered views) re-run
themselves through the Windows `electron.exe`, because WSL cannot reach the
Windows app directly. Printed paths are then in Windows form. Runs that only
report numbers stay native. Set `ASSET_REPORT_NO_BRIDGE=1` to turn this off.

### Hierarchy: `-tree`

Adds the node tree to the text, and a `tree` field to the JSON/JSONL output:

```
Viking2_Water  pos (8.653, 0, 0)
  Collider  scl (1, 1, 50)
  Mesh  [mesh Viking2_Water_0  208 tris  mat Water  size 2 m x 4 m x 44.963 m at (8.653, 0, 0)]
Canvas
  Label x33  pos range (0, -640, 0)..(0, 0, 0)
```

- Positions, rotations and scales are **local**, in glTF space (metres,
  right-handed, +Y up). Parts that are identity are left out.
- `rot` is in Euler degrees, using Unity's order (Z, X, Y). For a Unity export
  mirrored on X (the usual convention), the Unity Inspector shows
  pos `(-x, y, z)` and rot `(x, -y, -z)`.
- `[...]` is the node's own mesh: triangles, materials, and its own world
  bounding box (`size ... at centre`). When a parent's scale changes a
  mesh-less node's world scale, the line also shows `world scl`, which is the only size hint a collider node has.
- Repeated siblings collapse to `Name xN` (Unity `Name (3)` and Blender
  `Name.003` count as repeats). The line shows the first one's values and the range of positions.
  Use `-no-collapse` to list every node.
- Limits: `-depth <n>` (default 8) and `-max-nodes <n>` (default 300 lines
  per asset). Anything hidden is counted in the header line.
- Only glTF has a real tree. OBJ and FBX list their draw parts flat, in world
  metres.
- `extras` / `extensions` keys are shown when a node has them. The tree only
  shows what the file stores. Rigidbody, joint and script data never reach a
  `.glb`.
