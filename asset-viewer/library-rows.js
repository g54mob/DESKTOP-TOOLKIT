/**
 * library-rows.js -- one asset, one flat report row.
 *
 * The app's Export > report (renderer.js) and `asset-report.js -i <folder>`
 * both build their CSV / JSON rows here, so the two can never disagree about
 * a column. Loaded as a plain <script> in the renderer (window.LibraryRows)
 * and with require() in Node.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.LibraryRows = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  /** Every warning list in the app, whichever kind produced it. */
  function warningsOf(a) {
    return (a.mesh && a.mesh.warnings) || (a.image && a.image.warnings) ||
      (a.font && a.font.warnings) || (a.audio && a.audio.warnings) || a.warnings || [];
  }

  function worstLevel(warnings) {
    if (!warnings || !warnings.length) return "ok";
    if (warnings.some((w) => w.level === "err")) return "err";
    if (warnings.some((w) => w.level === "warn")) return "warn";
    return "ok";
  }

  /**
   * The texture findings only decoded pixels can produce. Shared so the HUD
   * (after a click) and asset-report.js (png-pixels.js) word them the same.
   */
  function derivedImageWarnings(m) {
    const out = [];
    if (m.alpha && m.alphaUsed === false) {
      out.push({
        level: "warn",
        derived: true,
        text: "Alpha channel is fully opaque - it costs a quarter of the memory and carries nothing; re-export without it",
      });
    }
    if (m.alphaBinary) {
      out.push({
        level: "info",
        derived: true,
        text: "Alpha is fully on or off - an alpha-test / cutout material is enough, no blending needed",
      });
    }
    return out;
  }

  function mergeDerivedWarnings(m) {
    const order = { err: 0, warn: 1, info: 2 };
    const kept = (m.warnings || []).filter((w) => !w.derived);
    m.warnings = kept.concat(derivedImageWarnings(m))
      .sort((a, b) => order[a.level] - order[b.level]);
  }

  /** "" = no channel or not measured; otherwise unused / cutout / blended. */
  function alphaUse(t) {
    if (!t.alpha || t.alphaUsed === undefined) return "";
    return !t.alphaUsed ? "unused" : t.alphaBinary ? "cutout" : "blended";
  }

  function csvCell(v) {
    const s = v === undefined || v === null ? "" : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  /** `a.rel` is the path relative to the scanned folder, "/" separated. */
  function rowFor(a) {
    const m = a.mesh || {};
    const t = a.image || {};
    const f = a.font || {};
    const warnings = warningsOf(a);
    return {
      file: a.rel,
      kind: a.kind,
      format: m.format || (a.image && a.image.format) || (a.audio && a.audio.codec) || f.container || "",
      readable: a.ok ? "yes" : "no",
      bytes: a.size,
      triangles: m.triangles || "",
      vertices: m.vertices || "",
      meshes: m.meshes || "",
      primitives: m.primitives || "",
      materials: m.materials || "",
      textures: m.textures || "",
      images: m.images || "",
      animations: m.animations || "",
      skins: m.skins || "",
      width_m: m.size ? m.size[0] : "",
      height_m: m.size ? m.size[1] : "",
      depth_m: m.size ? m.size[2] : "",
      max_dim_m: m.maxDim || "",
      pivot_offset_m: m.pivotDist === undefined ? "" : m.pivotDist,
      unbaked_transforms: m.unbakedTransforms === undefined ? "" : m.unbakedTransforms,
      gltf_version: m.gltfVersion || "",
      generator: m.generator || "",
      attributes: (m.attributes || []).join(" "),
      duration_s: a.audio && a.audio.duration ? a.audio.duration : "",
      sample_rate: a.audio && a.audio.sampleRate ? a.audio.sampleRate : "",
      channels: a.audio && a.audio.channels ? a.audio.channels : "",
      image_format: t.format || "",
      image_width: t.width || "",
      image_height: t.height || "",
      image_bit_depth: t.bitDepth || "",
      image_alpha: t.alpha === undefined ? "" : t.alpha ? "yes" : "no",
      image_alpha_use: alphaUse(t),
      image_power_of_two: t.pot === undefined ? "" : t.pot ? "yes" : "no",
      image_block_aligned: t.blockAligned === undefined ? "" : t.blockAligned ? "yes" : "no",
      image_vram_mips_bytes: t.vramMipBytes || "",
      font_family: f.family || "",
      font_style: f.subfamily || "",
      font_glyphs: f.glyphs || "",
      font_codepoints: f.codepoints === undefined ? "" : f.codepoints,
      font_ascii_missing: f.asciiMissing === undefined ? "" : f.asciiMissing,
      font_outlines: f.outlines || "",
      font_variable: f.variable === undefined ? "" : f.variable ? "yes" : "no",
      font_embedding: f.embedding || "",
      worst: worstLevel(warnings),
      warnings: warnings.map((w) => w.level.toUpperCase() + ": " + w.text).join(" | "),
    };
  }

  function toCsv(rows) {
    if (!rows.length) return "";
    const cols = Object.keys(rows[0]);
    return [cols.join(",")]
      .concat(rows.map((r) => cols.map((c) => csvCell(r[c])).join(",")))
      .join("\r\n") + "\r\n";
  }

  return {
    warningsOf, worstLevel, csvCell, rowFor, toCsv, derivedImageWarnings, mergeDerivedWarnings, alphaUse,
  };
});
