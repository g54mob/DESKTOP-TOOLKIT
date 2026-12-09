// tools/upm-sync.js -- keep WORKSPACE/UPM/com.space_upm.custom_console equal to ./unity-package.
// unity-package/ is where the package is developed (the dotnet _harness compiles it); the UPM copy
// is what Unity projects install. Dry run by default; --write applies:
//   - every non-.meta file: unity-package -> UPM when missing or different
//   - .meta files (written by Unity on import): copied to whichever side lacks one, so GUIDs never fork
//   - a non-.meta file only in UPM is reported; deleted only with --prune
//   node tools/upm-sync.js [--write] [--prune] [--upm <dir>]
// Exit 0 = in sync (or synced with --write), 1 = drift found in a dry run.

"use strict";

const fs = require("fs");
const path = require("path");

const SRC = path.join(__dirname, "..", "unity-package");
const argAt = process.argv.indexOf("--upm");
const DST = argAt > 0 ? path.resolve(process.argv[argAt + 1]) : path.resolve(__dirname, "..", "..", "..", "WORKSPACE", "UPM", "com.space_upm.custom_console");
const isWrite = process.argv.includes("--write");
const isPrune = process.argv.includes("--prune");

function listFiles(root) {
  const out = new Set();
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, d.name);
      if (d.isDirectory()) walk(full);
      else out.add(path.relative(root, full).split(path.sep).join("/"));
    }
  };
  walk(root);
  return out;
}

const same = (a, b) => fs.existsSync(a) && fs.existsSync(b) && fs.readFileSync(a).equals(fs.readFileSync(b));
function copy(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

function main() {
  if (!fs.existsSync(DST)) {
    console.log("UPM copy missing: " + DST + (isWrite ? " -> creating it" : " (run with --write to create it)"));
    if (!isWrite) return 1;
  }
  const src = listFiles(SRC);
  const dst = listFiles(DST);
  const actions = [];
  for (const rel of src) {
    const a = path.join(SRC, rel);
    const b = path.join(DST, rel);
    if (rel.endsWith(".meta")) {
      if (!dst.has(rel)) actions.push(["meta -> UPM", rel, () => copy(a, b)]);
      else if (!same(a, b)) actions.push(["META DIFFERS (left alone, check GUIDs)", rel, null]);
    } else if (!dst.has(rel)) actions.push(["add", rel, () => copy(a, b)]);
    else if (!same(a, b)) actions.push(["update", rel, () => copy(a, b)]);
  }
  // -> a .meta belongs to the file or folder of the same name without ".meta"; when that asset is
  //    gone from unity-package/ the .meta is an orphan: never copy it back, prune it with the asset
  const hasAsset = (rel) => {
    const asset = rel.slice(0, -".meta".length);
    return src.has(asset) || fs.existsSync(path.join(SRC, asset));
  };
  for (const rel of dst) {
    if (src.has(rel)) continue;
    const b = path.join(DST, rel);
    if (rel.endsWith(".meta") && hasAsset(rel)) actions.push(["meta <- UPM (Unity wrote it)", rel, () => copy(b, path.join(SRC, rel))]);
    else actions.push([isPrune ? "delete from UPM" : "only in UPM (keep; --prune deletes)", rel, isPrune ? () => fs.unlinkSync(b) : null]);
  }
  if (!actions.length) {
    console.log("in sync: " + src.size + " files, " + DST);
    return 0;
  }
  for (const [what, rel, run] of actions) {
    console.log((isWrite && run ? "DONE " : "") + what.padEnd(36) + rel);
    if (isWrite && run) run();
  }
  console.log(actions.length + " difference(s)" + (isWrite ? " handled" : " -- dry run, nothing written (add --write)"));
  return isWrite ? 0 : 1;
}

process.exitCode = main();
