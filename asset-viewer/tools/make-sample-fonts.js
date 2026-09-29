/**
 * make-sample-fonts.js -- fill samples/Fonts with one file per font check.
 *
 * samples/ is gitignored and binaries do not travel in the pack.js bundle, so
 * the font test set is rebuilt from what is already on the machine:
 *
 *   CourierPrime-Regular-latin.woff2   the app's own font (OFL): WOFF2, and a
 *                                      latin SUBSET, so ASCII is complete but
 *                                      most of Unicode is not
 *   Georgia-Bold.woff                  a Windows TTF re-wrapped as WOFF 1.0
 *                                      here (zlib per table), so the WOFF
 *                                      reader has a file to read
 *   <Windows fonts>                    a variable TTF (Bahnschrift), a plain
 *                                      TTF, a monospace one, a colour-emoji
 *                                      TTF and a symbol-cmap one -- whichever
 *                                      of these exist
 *
 * The Windows fonts are copied for LOCAL testing only; they are never
 * committed (samples/ is ignored) and never packed.
 *
 * Usage: node tools/make-sample-fonts.js
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const APP_DIR = path.resolve(__dirname, "..");
const OUT = path.join(APP_DIR, "samples", "Fonts");
const WIN_FONTS = path.join(process.env.WINDIR || "C:\\Windows", "Fonts");

/** WOFF 1.0 from an sfnt: same tables, each deflated on its own. */
function sfntToWoff(sfnt) {
  const flavor = sfnt.readUInt32BE(0);
  const n = sfnt.readUInt16BE(4);
  const tables = [];
  for (let i = 0; i < n; i++) {
    const r = 12 + i * 16;
    const offset = sfnt.readUInt32BE(r + 8);
    const length = sfnt.readUInt32BE(r + 12);
    const data = sfnt.subarray(offset, offset + length);
    const packed = zlib.deflateSync(data);
    tables.push({
      tag: sfnt.subarray(r, r + 4),
      checksum: sfnt.readUInt32BE(r + 4),
      orig: data,
      body: packed.length < data.length ? packed : data,
    });
  }
  const pad4 = (x) => (x + 3) & ~3;
  let at = 44 + n * 20;
  const dir = Buffer.alloc(n * 20);
  const bodies = [];
  tables.forEach((t, i) => {
    t.tag.copy(dir, i * 20);
    dir.writeUInt32BE(at, i * 20 + 4);
    dir.writeUInt32BE(t.body.length, i * 20 + 8);
    dir.writeUInt32BE(t.orig.length, i * 20 + 12);
    dir.writeUInt32BE(t.checksum, i * 20 + 16);
    const padded = Buffer.alloc(pad4(t.body.length));
    t.body.copy(padded);
    bodies.push(padded);
    at += padded.length;
  });
  const total = at;
  const sfntSize = 12 + n * 16 + tables.reduce((s, t) => s + pad4(t.orig.length), 0);
  const header = Buffer.alloc(44);
  header.write("wOFF", 0, "latin1");
  header.writeUInt32BE(flavor, 4);
  header.writeUInt32BE(total, 8);
  header.writeUInt16BE(n, 12);
  header.writeUInt32BE(sfntSize, 16);
  header.writeUInt16BE(1, 20);
  return Buffer.concat([header, dir].concat(bodies));
}

function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const wrote = [];
  const copy = (src, name) => {
    if (!fs.existsSync(src)) return false;
    fs.copyFileSync(src, path.join(OUT, name));
    wrote.push(name);
    return true;
  };

  // The app's own WOFF2 lives only in assets/fonts/, and nothing decodes it
  // there at launch or build time any more -- generate it on demand before
  // copying, so a fresh checkout still gets the test sample.
  if (!fs.existsSync(path.join(APP_DIR, "assets", "fonts", "CourierPrime-Regular-latin.woff2"))) {
    require("../generate-fonts.js");
  }
  copy(path.join(APP_DIR, "assets", "fonts", "CourierPrime-Regular-latin.woff2"),
    "CourierPrime-Regular-latin.woff2");

  for (const [file, name] of [
    ["bahnschrift.ttf", "Bahnschrift_variable.ttf"],
    ["georgia.ttf", "Georgia.ttf"],
    ["consola.ttf", "Consolas_mono.ttf"],
    ["seguiemj.ttf", "SegoeEmoji_colour.ttf"],
    ["symbol.ttf", "Symbol_cmap.ttf"],
  ]) {
    copy(path.join(WIN_FONTS, file), name);
  }

  // A WOFF 1.0 made here from a TTF, so the per-table zlib path is covered.
  const georgia = path.join(WIN_FONTS, "georgiab.ttf");
  if (fs.existsSync(georgia)) {
    fs.writeFileSync(path.join(OUT, "Georgia-Bold.woff"), sfntToWoff(fs.readFileSync(georgia)));
    wrote.push("Georgia-Bold.woff");
  }

  for (const name of wrote) {
    process.stdout.write("  wrote samples/Fonts/" + name + "  (" +
      fs.statSync(path.join(OUT, name)).size + " bytes)\n");
  }
}

main();
