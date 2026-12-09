/**
 * build.js -- assembles dist/instagram-chat-scraper/, the folder you point
 * brave://extensions -> "Load unpacked" at. Dependency-free.
 *
 * The file list is explicit (like electron-builder's `files`): a new module
 * the extension loads must be added here, and the manifest check below fails
 * the build if the manifest names a file that is not shipped.
 */
const fs = require("fs");
const path = require("path");

const ROOT = __dirname;
const OUT = path.join(ROOT, "dist", "instagram-chat-scraper");
const FILES = [
  "manifest.json",
  "content.js",
  "lib/format.js",
  "popup.html",
  "popup.css",
  "popup.js",
  "assets/icon16.png",
  "assets/icon32.png",
  "assets/icon48.png",
  "assets/icon128.png",
];

const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8"));
const referenced = new Set([
  manifest.action.default_popup,
  ...Object.values(manifest.icons),
  ...Object.values(manifest.action.default_icon),
  ...manifest.content_scripts.flatMap((c) => c.js),
]);
const missing = [...referenced].filter((f) => !FILES.includes(f));
if (missing.length) {
  console.error(`[build] manifest references files not in FILES: ${missing.join(", ")}`);
  process.exit(1);
}

fs.rmSync(OUT, { recursive: true, force: true });
for (const rel of FILES) {
  const src = path.join(ROOT, rel);
  if (!fs.existsSync(src)) {
    console.error(`[build] missing ${rel} (run "node generate-icon.js" for assets/)`);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(path.join(OUT, rel)), { recursive: true });
  fs.copyFileSync(src, path.join(OUT, rel));
}
console.log(`[build] ${FILES.length} files -> ${path.relative(ROOT, OUT)}`);
console.log("[build] Brave: brave://extensions -> Developer mode -> Load unpacked -> pick that folder");
