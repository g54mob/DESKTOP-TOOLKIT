/**
 * font.js -- header reader for TrueType, OpenType, WOFF and WOFF2 fonts.
 *
 * Same rule as every other reader in this app: the library scan answers the
 * import questions from the font's TABLES, never by rasterising a glyph. A
 * font is a directory of named tables, and everything the checklist needs
 * lives in six small ones:
 *
 *   name  family, style, version, designer, licence text
 *   head  units per em, style bits
 *   maxp  glyph count
 *   OS/2  weight, width, embedding permission (fsType)
 *   cmap  which Unicode code points actually have a glyph
 *   fvar  variation axes, if it is a variable font
 *
 * Only those are read. glyf/CFF (the outlines, which are most of the file)
 * are never touched here; the renderer hands the whole file to Chromium's own
 * font loader for the ONE font you click.
 *
 * Containers:
 *   - sfnt (.ttf/.otf): a table directory at the front; each table is read at
 *     its offset.
 *   - WOFF 1.0: the same directory with each table zlib-compressed on its own,
 *     so only the wanted tables are inflated.
 *   - WOFF2: one Brotli stream holding every table back to back. The stream
 *     has to be decompressed from its start to reach any table, so a WOFF2
 *     over WOFF2_SCAN_MAX reports its header only (measured: false) and the
 *     details are left for the click -- the FBX rule, applied to fonts.
 *   - TrueType collections (.ttc) are refused out loud: Unity imports one
 *     face per file, and picking face 0 silently would be a guess.
 */

const fsp = require("fs/promises");
const zlib = require("zlib");

const FONT_EXTS = [".ttf", ".otf", ".woff", ".woff2"];

// Any real web font is far below this; a CJK WOFF2 can approach it.
const WOFF2_SCAN_MAX = 16 * 1024 * 1024;
// A single table this large is not a font table we want at scan time.
const TABLE_READ_MAX = 16 * 1024 * 1024;
// Enough ranges for a full CJK font; the renderer uses them for the glyph
// grid and for marking characters the font does not have.
const RANGE_CAP = 8192;

const WANTED = ["head", "maxp", "OS/2", "name", "cmap", "fvar", "post"];

// WOFF2 spec section 5.1: a table's tag is usually a 6-bit index into this
// list rather than four bytes on disk.
const WOFF2_TAGS = [
  "cmap", "head", "hhea", "hmtx", "maxp", "name", "OS/2", "post", "cvt ", "fpgm",
  "glyf", "loca", "prep", "CFF ", "VORG", "EBDT", "EBLC", "gasp", "hdmx", "kern",
  "LTSH", "PCLT", "VDMX", "vhea", "vmtx", "BASE", "GDEF", "GPOS", "GSUB", "EBSC",
  "JSTF", "MATH", "CBDT", "CBLC", "COLR", "CPAL", "SVG ", "sbix", "acnt", "avar",
  "bdat", "bloc", "bsln", "cvar", "fdsc", "feat", "fmtx", "fvar", "gvar", "hsty",
  "just", "lcar", "mort", "morx", "opbd", "prop", "trak", "Zapf", "Silf", "Glat",
  "Gloc", "Feat", "Sill",
];

const SIG_WOFF = 0x774f4646;   // "wOFF"
const SIG_WOFF2 = 0x774f4632;  // "wOF2"
const SIG_TTCF = 0x74746366;   // "ttcf"
const SIG_OTTO = 0x4f54544f;   // "OTTO" -- CFF outlines
const SIG_TRUE = 0x74727565;   // "true" -- old Apple TrueType
const SIG_TT = 0x00010000;

// -- Container ---------------------------------------------------------------

async function readAt(fh, pos, len) {
  const buf = Buffer.alloc(len);
  const { bytesRead } = await fh.read(buf, 0, len, pos);
  return bytesRead === len ? buf : buf.subarray(0, bytesRead);
}

function flavorName(flavor) {
  if (flavor === SIG_OTTO) return "OTF";
  if (flavor === SIG_TT || flavor === SIG_TRUE) return "TTF";
  if (flavor === SIG_TTCF) return "TTC";
  return "?";
}

function readBase128(buf, o) {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    const b = buf[o.at++];
    if (b === undefined) throw new Error("truncated WOFF2 directory");
    if (i === 0 && b === 0x80) throw new Error("bad WOFF2 length encoding");
    value = value * 128 + (b & 0x7f);
    if (!(b & 0x80)) return value;
  }
  throw new Error("bad WOFF2 length encoding");
}

/**
 * Open a font's table directory. Returns { container, flavor, tags, get } or
 * null when the bytes are not a font at all. `get(tag)` resolves to the
 * table's bytes, or null when the table is absent (or, for an oversized
 * WOFF2, not decompressed).
 */
async function openTables(fh, size, full) {
  const head = await readAt(fh, 0, Math.min(48, size));
  if (head.length < 12) return null;
  const sig = head.readUInt32BE(0);

  if (sig === SIG_TTCF) {
    throw new Error("font collection (TTC) - one face per file is what an engine imports");
  }

  if (sig === SIG_TT || sig === SIG_OTTO || sig === SIG_TRUE) {
    const n = head.readUInt16BE(4);
    const dir = await readAt(fh, 12, n * 16);
    const entries = new Map();
    for (let i = 0; i + 16 <= dir.length && i < n * 16; i += 16) {
      entries.set(dir.toString("latin1", i, i + 4), {
        offset: dir.readUInt32BE(i + 8),
        length: dir.readUInt32BE(i + 12),
      });
    }
    return {
      container: flavorName(sig),
      flavor: sig,
      measured: true,
      tags: new Set(entries.keys()),
      get: async (tag) => {
        const e = entries.get(tag);
        if (!e || e.length > TABLE_READ_MAX || e.offset + e.length > size) return null;
        return readAt(fh, e.offset, e.length);
      },
    };
  }

  if (sig === SIG_WOFF) {
    if (head.length < 44) return null;
    const flavor = head.readUInt32BE(4);
    const n = head.readUInt16BE(12);
    const dir = await readAt(fh, 44, n * 20);
    const entries = new Map();
    for (let i = 0; i + 20 <= dir.length && i < n * 20; i += 20) {
      entries.set(dir.toString("latin1", i, i + 4), {
        offset: dir.readUInt32BE(i + 4),
        compLength: dir.readUInt32BE(i + 8),
        origLength: dir.readUInt32BE(i + 12),
      });
    }
    return {
      container: "WOFF",
      flavor,
      measured: true,
      tags: new Set(entries.keys()),
      get: async (tag) => {
        const e = entries.get(tag);
        if (!e || e.origLength > TABLE_READ_MAX || e.offset + e.compLength > size) return null;
        const raw = await readAt(fh, e.offset, e.compLength);
        return e.compLength < e.origLength ? zlib.inflateSync(raw) : raw;
      },
    };
  }

  if (sig === SIG_WOFF2) {
    if (head.length < 48) return null;
    const flavor = head.readUInt32BE(4);
    if (flavor === SIG_TTCF) {
      throw new Error("font collection (TTC) inside WOFF2 - one face per file is what an engine imports");
    }
    const n = head.readUInt16BE(12);
    const compressed = head.readUInt32BE(20);
    // Worst case per entry: flags, 4-byte tag, two 5-byte lengths.
    const dir = await readAt(fh, 48, Math.min(n * 15, Math.max(0, size - 48)));
    const o = { at: 0 };
    const list = [];
    for (let i = 0; i < n; i++) {
      const flags = dir[o.at++];
      if (flags === undefined) throw new Error("truncated WOFF2 directory");
      let tag;
      if ((flags & 0x3f) === 0x3f) {
        tag = dir.toString("latin1", o.at, o.at + 4);
        o.at += 4;
      } else {
        tag = WOFF2_TAGS[flags & 0x3f] || "????";
      }
      const version = (flags >> 6) & 3;
      const origLength = readBase128(dir, o);
      // glyf/loca are transformed unless version 3; every other table is
      // transformed unless version 0.
      const transformed = tag === "glyf" || tag === "loca" ? version !== 3 : version !== 0;
      const length = transformed ? readBase128(dir, o) : origLength;
      list.push({ tag, length });
    }
    const streamAt = 48 + o.at;
    const measured = (full || size <= WOFF2_SCAN_MAX) && streamAt + compressed <= size;
    // One promise, not one decompression per table: the tables are asked for
    // in parallel, and each would otherwise inflate the whole stream again.
    let loading = null;
    const load = () => loading || (loading = (async () => {
      const stream = zlib.brotliDecompressSync(await readAt(fh, streamAt, compressed));
      const tables = new Map();
      let at = 0;
      for (const t of list) {
        tables.set(t.tag, stream.subarray(at, at + t.length));
        at += t.length;
      }
      return tables;
    })());
    return {
      container: "WOFF2",
      flavor,
      measured,
      tags: new Set(list.map((t) => t.tag)),
      get: async (tag) => {
        if (!measured) return null;
        return (await load()).get(tag) || null;
      },
    };
  }

  return null;
}

// -- Tables ------------------------------------------------------------------

function clean(s) {
  return String(s || "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
}

/** name: every record, best platform per id (Windows English first). */
function parseName(b) {
  const out = {};
  if (!b || b.length < 6) return out;
  const count = b.readUInt16BE(2);
  const strings = b.readUInt16BE(4);
  const score = {};
  for (let i = 0; i < count; i++) {
    const r = 6 + i * 12;
    if (r + 12 > b.length) break;
    const platform = b.readUInt16BE(r);
    const lang = b.readUInt16BE(r + 4);
    const id = b.readUInt16BE(r + 6);
    const len = b.readUInt16BE(r + 8);
    const off = strings + b.readUInt16BE(r + 10);
    if (off + len > b.length) continue;
    const s = platform === 3 && lang === 0x409 ? 4 : platform === 3 ? 3 : platform === 0 ? 2
      : platform === 1 && lang === 0 ? 1 : 0;
    if (!s || (score[id] || 0) >= s) continue;
    let text;
    if (platform === 1) {
      text = b.toString("latin1", off, off + len);
    } else {
      // UTF-16BE: swap into a little-endian copy for Node's decoder.
      const le = Buffer.alloc(len - (len % 2));
      for (let k = 0; k + 1 < len; k += 2) {
        le[k] = b[off + k + 1];
        le[k + 1] = b[off + k];
      }
      text = le.toString("utf16le");
    }
    score[id] = s;
    out[id] = clean(text);
  }
  return out;
}

/** Push [lo, hi] onto a range list, merging with the previous one if adjacent. */
function pushRange(ranges, lo, hi) {
  const last = ranges[ranges.length - 1];
  if (last && lo <= last[1] + 1) {
    if (hi > last[1]) last[1] = hi;
  } else {
    ranges.push([lo, hi]);
  }
}

function normaliseRanges(ranges) {
  ranges.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [lo, hi] of ranges) pushRange(out, lo, hi);
  return out;
}

function cmapFormat4(b, off) {
  const segX2 = b.readUInt16BE(off + 6);
  const seg = segX2 / 2;
  const ends = off + 14;
  const starts = ends + segX2 + 2;
  const deltas = starts + segX2;
  const roffs = deltas + segX2;
  const ranges = [];
  for (let i = 0; i < seg; i++) {
    const end = b.readUInt16BE(ends + i * 2);
    const start = b.readUInt16BE(starts + i * 2);
    if (start === 0xffff || start > end) continue;
    const delta = b.readUInt16BE(deltas + i * 2);
    const roAt = roffs + i * 2;
    const ro = b.readUInt16BE(roAt);
    if (ro === 0) {
      pushRange(ranges, start, end);
      continue;
    }
    // Glyph ids come from an array; a 0 there means "no glyph".
    let runStart = -1;
    for (let c = start; c <= end; c++) {
      const at = roAt + ro + 2 * (c - start);
      const g = at + 2 <= b.length ? b.readUInt16BE(at) : 0;
      const has = g !== 0 && ((g + delta) & 0xffff) !== 0;
      if (has && runStart < 0) runStart = c;
      if (!has && runStart >= 0) {
        pushRange(ranges, runStart, c - 1);
        runStart = -1;
      }
    }
    if (runStart >= 0) pushRange(ranges, runStart, end);
  }
  return ranges;
}

function cmapFormat12(b, off) {
  const groups = b.readUInt32BE(off + 12);
  const ranges = [];
  for (let i = 0; i < groups; i++) {
    const g = off + 16 + i * 12;
    if (g + 12 > b.length) break;
    const lo = b.readUInt32BE(g);
    const hi = b.readUInt32BE(g + 4);
    if (hi < lo || lo > 0x10ffff) continue;
    ranges.push([lo, Math.min(hi, 0x10ffff)]);
  }
  return ranges;
}

/**
 * cmap: which code points have a glyph. The full-Unicode subtable (format 12)
 * wins over the BMP one, and a symbol cmap (3,0) is flagged, because its
 * "letters" live at U+F020.. and an ASCII check against it means nothing.
 */
function parseCmap(b) {
  if (!b || b.length < 4) return null;
  const n = b.readUInt16BE(2);
  const subs = [];
  for (let i = 0; i < n; i++) {
    const r = 4 + i * 8;
    if (r + 8 > b.length) break;
    const off = b.readUInt32BE(r + 4);
    if (off + 8 > b.length) continue;
    subs.push({ platform: b.readUInt16BE(r), encoding: b.readUInt16BE(r + 2), off, format: b.readUInt16BE(off) });
  }
  const pick = (test) => subs.find(test);
  const chosen =
    pick((s) => s.format === 12 && ((s.platform === 3 && s.encoding === 10) || s.platform === 0)) ||
    pick((s) => s.format === 4 && s.platform === 3 && s.encoding === 1) ||
    pick((s) => s.format === 4 && s.platform === 0) ||
    pick((s) => s.format === 4 && s.platform === 3 && s.encoding === 0);
  if (!chosen) return { ranges: [], count: 0, symbol: false, format: null };

  const raw = chosen.format === 12 ? cmapFormat12(b, chosen.off) : cmapFormat4(b, chosen.off);
  const ranges = normaliseRanges(raw);
  let count = 0;
  for (const [lo, hi] of ranges) count += hi - lo + 1;
  return {
    ranges,
    count,
    symbol: chosen.platform === 3 && chosen.encoding === 0,
    format: chosen.format,
  };
}

function parseFvar(b, names) {
  if (!b || b.length < 16) return null;
  const axesAt = b.readUInt16BE(4);
  const axisCount = b.readUInt16BE(8);
  const axisSize = b.readUInt16BE(10);
  const instances = b.readUInt16BE(12);
  const axes = [];
  for (let i = 0; i < axisCount; i++) {
    const a = axesAt + i * axisSize;
    if (a + 20 > b.length) break;
    const nameId = b.readUInt16BE(a + 18);
    axes.push({
      tag: b.toString("latin1", a, a + 4),
      min: b.readInt32BE(a + 4) / 65536,
      def: b.readInt32BE(a + 8) / 65536,
      max: b.readInt32BE(a + 12) / 65536,
      hidden: !!(b.readUInt16BE(a + 16) & 1),
      name: names[nameId] || null,
    });
  }
  return { axes, instances };
}

// -- Coverage ----------------------------------------------------------------

/** Scripts reported in the HUD: [label, first, last, code points needed]. */
const SCRIPTS = [
  ["Latin", 0x41, 0x7a, 52],
  ["Latin-1", 0xc0, 0xff, 56],
  ["Latin Ext", 0x100, 0x17f, 100],
  ["Greek", 0x391, 0x3c9, 45],
  ["Cyrillic", 0x410, 0x44f, 60],
  ["Hebrew", 0x5d0, 0x5ea, 20],
  ["Arabic", 0x621, 0x64a, 30],
  ["Devanagari", 0x905, 0x939, 40],
  ["Thai", 0xe01, 0xe3a, 40],
  ["Kana", 0x3041, 0x30ff, 150],
  ["CJK", 0x4e00, 0x9fff, 2000],
  ["Hangul", 0xac00, 0xd7a3, 2000],
  ["Emoji", 0x1f300, 0x1faff, 300],
];

function coveredIn(ranges, lo, hi) {
  let n = 0;
  for (const [a, b] of ranges) {
    if (b < lo) continue;
    if (a > hi) break;
    n += Math.min(b, hi) - Math.max(a, lo) + 1;
  }
  return n;
}

function hasCode(ranges, cp) {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < ranges[mid][0]) hi = mid - 1;
    else if (cp > ranges[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

// -- Public ------------------------------------------------------------------

const EMBEDDING = (fsType) => {
  if (fsType & 0x0002) return "restricted";
  if (fsType & 0x0004) return "preview & print";
  if (fsType & 0x0008) return "editable";
  return "installable";
};

/**
 * Header facts for one font file, or null when it is not a font. `full`
 * lifts the WOFF2 scan budget -- used for the one font you click.
 */
async function scan(filePath, fileSize, full) {
  const fh = await fsp.open(filePath, "r");
  try {
    const t = await openTables(fh, fileSize, !!full);
    if (!t) return null;

    const [headB, maxpB, os2B, nameB, cmapB, fvarB, postB] = await Promise.all(
      WANTED.map((tag) => t.get(tag))
    );
    const names = parseName(nameB);
    const cmap = parseCmap(cmapB);
    const fvar = parseFvar(fvarB, names);
    const tags = t.tags;

    const info = {
      container: t.container,
      flavor: flavorName(t.flavor),
      measured: t.measured,
      outlines: tags.has("glyf") ? "TrueType" : tags.has("CFF2") ? "CFF2"
        : tags.has("CFF ") ? "CFF (PostScript)"
          : tags.has("CBDT") || tags.has("sbix") || tags.has("EBDT") ? "bitmap" : "none",
      family: names[16] || names[1] || null,
      subfamily: names[17] || names[2] || null,
      fullName: names[4] || null,
      version: names[5] || null,
      postscript: names[6] || null,
      manufacturer: names[8] || null,
      designer: names[9] || null,
      copyright: names[0] || null,
      license: names[13] || null,
      licenseUrl: names[14] || null,
      tables: tags.size,
      color: ["COLR", "CBDT", "sbix", "SVG "].find((x) => tags.has(x)) || null,
      kerning: tags.has("GPOS") || tags.has("kern"),
      gsub: tags.has("GSUB"),
    };
    if (info.color) info.color = info.color.trim();

    if (headB && headB.length >= 54) {
      info.unitsPerEm = headB.readUInt16BE(18);
      info.macStyle = headB.readUInt16BE(44);
    }
    if (maxpB && maxpB.length >= 6) info.glyphs = maxpB.readUInt16BE(4);
    if (os2B && os2B.length >= 10) {
      info.weight = os2B.readUInt16BE(4);
      info.widthClass = os2B.readUInt16BE(6);
      info.fsType = os2B.readUInt16BE(8);
      info.embedding = EMBEDDING(info.fsType);
      if (os2B.length >= 64) info.fsSelection = os2B.readUInt16BE(62);
    }
    info.italic = !!((info.fsSelection || 0) & 1) || !!((info.macStyle || 0) & 2);
    if (postB && postB.length >= 16) info.monospace = postB.readUInt32BE(12) !== 0;
    if (fvar && fvar.axes.length) {
      info.variable = true;
      info.axes = fvar.axes;
      info.instances = fvar.instances;
    } else {
      info.variable = false;
    }

    if (cmap) {
      info.codepoints = cmap.count;
      info.symbol = cmap.symbol;
      info.cmapFormat = cmap.format;
      info.rangesTruncated = cmap.ranges.length > RANGE_CAP;
      info.ranges = cmap.ranges.slice(0, RANGE_CAP);
      const missing = [];
      for (let cp = 0x21; cp <= 0x7e; cp++) if (!hasCode(cmap.ranges, cp)) missing.push(cp);
      if (!hasCode(cmap.ranges, 0x20)) missing.unshift(0x20);
      info.asciiMissing = missing.length;
      info.asciiMissingList = missing.map((cp) => (cp === 0x20 ? "space" : String.fromCharCode(cp))).join(" ");
      info.latin1Covered = coveredIn(cmap.ranges, 0xa0, 0xff);
      info.scripts = SCRIPTS.filter(([, lo, hi, need]) => coveredIn(cmap.ranges, lo, hi) >= need)
        .map(([label]) => label);
    }

    info.warnings = buildFontWarnings(info, fileSize);
    return info;
  } finally {
    await fh.close();
  }
}

/**
 * The font import checklist, written against what Unity's font importer and
 * TextMeshPro actually do with a file.
 */
function buildFontWarnings(info, fileSize) {
  const w = [];
  const push = (level, text) => w.push({ level, text });

  if (info.container === "WOFF" || info.container === "WOFF2") {
    push("warn", info.container + " is a web-font container - Unity imports TTF/OTF only; convert it to ." +
      (info.flavor === "OTF" ? "otf" : "ttf") + " first");
  }
  if (!info.measured) {
    push("info", "Large WOFF2 - tables are read when the font is opened, not during the scan");
  }
  if (info.embedding === "restricted") {
    push("warn", "Embedding restricted (fsType 0x0002) - the licence forbids embedding it; shipping it inside a build needs separate permission");
  } else if (info.embedding === "preview & print") {
    push("info", "Embedding: preview & print only (fsType 0x0004) - check the licence before shipping it in a build");
  }
  if (info.measured && !info.family) {
    push("warn", "No family name in the name table - it will show up in font menus under its file name");
  }
  if (info.codepoints !== undefined) {
    if (info.symbol) {
      push("info", "Symbol font (Windows symbol cmap) - its glyphs sit at U+F020 and up, not on the ASCII letters");
    } else if (info.asciiMissing > 0) {
      push(info.asciiMissing > 10 ? "warn" : "info",
        "Missing " + info.asciiMissing + " of 95 printable ASCII characters (" +
        (info.asciiMissingList.length > 60 ? info.asciiMissingList.slice(0, 60) + " ..." : info.asciiMissingList) +
        ") - those will render as fallback or tofu");
    }
  }
  if (info.glyphs > 10000) {
    push("info", info.glyphs.toLocaleString("en-US") +
      " glyphs - a TextMeshPro atlas of the whole set is enormous; generate it from a character subset or use a dynamic atlas");
  }
  if (info.variable) {
    const axes = info.axes.filter((a) => !a.hidden)
      .map((a) => a.tag.trim() + " " + trim(a.min) + "-" + trim(a.max)).join(", ");
    push("info", "Variable font (" + axes + ") - Unity and TextMeshPro use the default instance only; export static instances for other weights");
  }
  if (info.color) {
    push("info", "Colour glyphs (" + info.color + ") - TextMeshPro renders outlines as SDF and drops colour layers; emoji need a sprite asset");
  }
  if (info.measured && !info.kerning && info.outlines !== "none") {
    push("info", "No kerning data (no GPOS or kern table) - pairs like AV and To will not tighten");
  }
  if (info.outlines === "none" && info.measured) {
    push("err", "No outline table (glyf / CFF) - nothing to rasterise");
  }
  if (fileSize > 10 * 1024 * 1024) {
    push("info", "Large file (" + (fileSize / 1048576).toFixed(1) + " MB) - most of it is glyphs a game rarely needs");
  }

  const order = { err: 0, warn: 1, info: 2 };
  return w.sort((a, b) => order[a.level] - order[b.level]);
}

function trim(n) {
  return String(Math.round(n * 100) / 100);
}

module.exports = { scan, hasCode, FONT_EXTS, WOFF2_SCAN_MAX };
