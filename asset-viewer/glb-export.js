/**
 * glb-export.js -- rewrite a mesh so it lands in Unity at an identity
 * transform, looking exactly like the viewport.
 *
 * WHY .OBJ IS THE DEFAULT
 *
 * Unity 6000.x reads .fbx, .dae, .dxf and .obj natively. It has NO built-in
 * glTF importer, so .glb is only useful to someone who has installed glTFast
 * or UnityGLTF -- it is offered here as a secondary option, not the default.
 *
 * Of the native formats, OBJ is the one that meets the requirement
 * "position 0, rotation 0, scale 1, same size, same orientation" without any
 * guesswork:
 *
 *   - Unity's default Scale Factor is per format: .fbx is 0.01 (Autodesk's
 *     centimetre convention), while OBJ imports 1:1. Writing FBX in metres
 *     means encoding UnitScaleFactor to match Unity's expectation and hoping
 *     "Convert Units" agrees -- a scale bug waiting to happen.
 *   - OBJ stores no transforms at all, so the root GameObject is identity by
 *     construction rather than by convention.
 *   - OBJ is defined as right-handed, and Unity converts it by NEGATING X.
 *     glTF is also right-handed, and the glTF-to-Unity conversion is also an
 *     X flip (Babylon spells it as a 180-degree Y rotation plus a -1 Z scale,
 *     which is the same operation). So writing glTF coordinates verbatim into
 *     an OBJ reproduces the viewport in Unity exactly, with no per-importer
 *     pre-compensation that would corrupt the file for other tools.
 *
 * OBJ cannot carry vertex colours or a second UV set; the GLB writer is kept
 * for when those matter and a glTF importer is available.
 *
 * WHAT IT ACTUALLY CHANGES
 *
 *  1. Bakes every node transform into the vertex data, so the output scene is
 *     a flat list of identity nodes. Unity then instantiates the prefab at
 *     position 0, rotation 0, scale 1 with the geometry already in the right
 *     place -- which is the "scale (1,1,1) rotation (0,0,0)" requirement.
 *  2. Optionally re-anchors the pivot (origin / bbox centre / base centre).
 *  3. Drops vertex attributes that carry no information. On these merged
 *     exports that is over half the file: Mesh.CombineMeshes unions the
 *     vertex layout across sources and zero-fills whatever a source lacked,
 *     leaving all-zero UV sets, constant UV sets, tangents with no textures
 *     to orient, and a fully transparent COLOR_0.
 *
 * Geometry, dimensions and orientation are preserved exactly; only the
 * container and the dead channels change.
 */

const fsp = require("fs/promises");
const { mat4Identity, mat4Multiply, nodeLocalMatrix } = require("./inspect.js");

const COMP_SIZE = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const NUM_COMP = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

const COMPONENT = { FLOAT: 5126, UNSIGNED_INT: 5125 };
const TARGET_ARRAY_BUFFER = 34962;
const TARGET_ELEMENT_ARRAY_BUFFER = 34963;

// -- GLB container -----------------------------------------------------------

function parseGlb(buf) {
  if (buf.length < 20 || buf.toString("ascii", 0, 4) !== "glTF") {
    throw new Error("not a GLB");
  }
  const jsonLen = buf.readUInt32LE(12);
  const json = JSON.parse(buf.toString("utf8", 20, 20 + jsonLen));

  let offset = 20 + jsonLen;
  while (offset % 4 !== 0) offset++;
  let bin = Buffer.alloc(0);
  if (offset + 8 <= buf.length) {
    const chunkLen = buf.readUInt32LE(offset);
    const chunkType = buf.readUInt32LE(offset + 4);
    if (chunkType === 0x004e4942) {
      bin = buf.subarray(offset + 8, offset + 8 + chunkLen);
    }
  }
  return { json, bin };
}

function padTo4(n) {
  return (4 - (n % 4)) % 4;
}

function writeGlb(json, bin) {
  const jsonBuf = Buffer.from(JSON.stringify(json), "utf8");
  const jsonPad = padTo4(jsonBuf.length);
  const binPad = padTo4(bin.length);

  const jsonChunkLen = jsonBuf.length + jsonPad;
  const binChunkLen = bin.length + binPad;
  const total = 12 + 8 + jsonChunkLen + (bin.length ? 8 + binChunkLen : 0);

  const out = Buffer.alloc(total);
  let o = 0;
  out.write("glTF", o, "ascii"); o += 4;
  out.writeUInt32LE(2, o); o += 4;
  out.writeUInt32LE(total, o); o += 4;

  out.writeUInt32LE(jsonChunkLen, o); o += 4;
  out.writeUInt32LE(0x4e4f534a, o); o += 4; // 'JSON'
  jsonBuf.copy(out, o); o += jsonBuf.length;
  // JSON chunk pads with spaces, BIN chunk pads with zeros (glTF 2.0).
  for (let i = 0; i < jsonPad; i++) out.writeUInt8(0x20, o++);

  if (bin.length) {
    out.writeUInt32LE(binChunkLen, o); o += 4;
    out.writeUInt32LE(0x004e4942, o); o += 4; // 'BIN'
    bin.copy(out, o); o += bin.length;
    for (let i = 0; i < binPad; i++) out.writeUInt8(0, o++);
  }
  return out;
}

// -- Accessor reading --------------------------------------------------------

/** Read an accessor into a plain Float64Array of count*numComponents values. */
function readAccessor(g, bin, index) {
  const a = g.accessors[index];
  if (!a) return null;
  const n = NUM_COMP[a.type];
  const comp = COMP_SIZE[a.componentType];
  const out = new Float64Array(a.count * n);

  if (a.bufferView === undefined) return out; // spec: treat as zeros
  const bv = g.bufferViews[a.bufferView];
  const stride = bv.byteStride || comp * n;
  const base = (bv.byteOffset || 0) + (a.byteOffset || 0);

  for (let i = 0; i < a.count; i++) {
    const o = base + i * stride;
    for (let c = 0; c < n; c++) {
      let v;
      switch (a.componentType) {
        case 5126: v = bin.readFloatLE(o + c * 4); break;
        case 5125: v = bin.readUInt32LE(o + c * 4); break;
        case 5123: v = bin.readUInt16LE(o + c * 2); if (a.normalized) v /= 65535; break;
        case 5122: v = bin.readInt16LE(o + c * 2); if (a.normalized) v = Math.max(v / 32767, -1); break;
        case 5121: v = bin.readUInt8(o + c); if (a.normalized) v /= 255; break;
        case 5120: v = bin.readInt8(o + c); if (a.normalized) v = Math.max(v / 127, -1); break;
        default: v = 0;
      }
      out[i * n + c] = v;
    }
  }
  return out;
}

// -- Maths -------------------------------------------------------------------

function transformPoint(m, x, y, z) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

/**
 * Inverse transpose of the upper 3x3, so normals survive a non-uniform scale.
 * Falls back to the plain 3x3 when the matrix is singular.
 */
function normalMatrix(m) {
  const a = [m[0], m[1], m[2], m[4], m[5], m[6], m[8], m[9], m[10]];
  const det =
    a[0] * (a[4] * a[8] - a[5] * a[7]) -
    a[3] * (a[1] * a[8] - a[2] * a[7]) +
    a[6] * (a[1] * a[5] - a[2] * a[4]);
  if (Math.abs(det) < 1e-12) return a;
  const id = 1 / det;
  // inverse(A) then transpose, folded into one indexing pass.
  return [
    (a[4] * a[8] - a[5] * a[7]) * id,
    (a[5] * a[6] - a[3] * a[8]) * id,
    (a[3] * a[7] - a[4] * a[6]) * id,
    (a[2] * a[7] - a[1] * a[8]) * id,
    (a[0] * a[8] - a[2] * a[6]) * id,
    (a[1] * a[6] - a[0] * a[7]) * id,
    (a[1] * a[5] - a[2] * a[4]) * id,
    (a[2] * a[3] - a[0] * a[5]) * id,
    (a[0] * a[4] - a[1] * a[3]) * id,
  ];
}

function transformNormal(nm, x, y, z) {
  const rx = nm[0] * x + nm[3] * y + nm[6] * z;
  const ry = nm[1] * x + nm[4] * y + nm[7] * z;
  const rz = nm[2] * x + nm[5] * y + nm[8] * z;
  const len = Math.hypot(rx, ry, rz) || 1;
  return [rx / len, ry / len, rz / len];
}

// -- Dead-channel analysis ---------------------------------------------------

/**
 * Should this specific accessor be carried over?
 *
 * The decision is PER PRIMITIVE, not per semantic. A merged scene typically
 * has real UV2 data on the handful of sub-meshes that were lightmapped and a
 * zero-fill on all the rest; judging the semantic globally would keep the
 * channel everywhere and preserve most of the waste. glTF is perfectly happy
 * for one primitive to carry TEXCOORD_2 while its neighbour does not.
 */
function shouldKeepAttribute(g, bin, sem, accessorIndex, hasTextures) {
  if (sem === "POSITION" || sem === "NORMAL") return true;
  // Tangents only exist to orient a normal map. With no textures in the file
  // there is nothing for them to orient.
  if (sem === "TANGENT" && !hasTextures) return false;
  return isInformative(g, bin, accessorIndex);
}

function isInformative(g, bin, accessorIndex) {
  const a = g.accessors[accessorIndex];
  if (!a || a.count === 0) return false;
  const n = NUM_COMP[a.type];
  const comp = COMP_SIZE[a.componentType];
  if (a.bufferView === undefined) return false;
  const bv = g.bufferViews[a.bufferView];
  const stride = bv.byteStride || comp * n;
  const base = (bv.byteOffset || 0) + (a.byteOffset || 0);

  const step = Math.max(1, Math.floor(a.count / 512));
  let first = null;
  let allZero = true;
  let constant = true;
  let maxAlpha = 0;

  for (let i = 0; i < a.count; i += step) {
    const o = base + i * stride;
    const vals = [];
    for (let c = 0; c < n; c++) {
      let v;
      switch (a.componentType) {
        case 5126: v = bin.readFloatLE(o + c * 4); break;
        case 5123: v = bin.readUInt16LE(o + c * 2) / (a.normalized ? 65535 : 1); break;
        case 5121: v = bin.readUInt8(o + c) / (a.normalized ? 255 : 1); break;
        default: v = 0;
      }
      vals.push(v);
      if (v !== 0) allZero = false;
    }
    if (n === 4) maxAlpha = Math.max(maxAlpha, vals[3]);
    if (first === null) first = vals;
    else if (constant) {
      for (let c = 0; c < n; c++) {
        if (Math.abs(first[c] - vals[c]) > 1e-6) { constant = false; break; }
      }
    }
    if (!allZero && !constant) break;
  }

  if (allZero || constant) return false;
  // A COLOR_0 that is transparent everywhere hides the mesh in any renderer
  // that honours vertex alpha; it is a defect, not data worth carrying.
  if (n === 4 && maxAlpha <= 0.004) return false;
  return true;
}

// -- Export ------------------------------------------------------------------

/**
 * Read the source, flatten its scene graph and bake every transform into the
 * vertex data. Shared by both writers so the two formats can never disagree
 * about geometry.
 *
 * @param {string} srcPath  source .glb
 * @param {object} opts     { pivot: "keep"|"center"|"base", strip: boolean }
 */
async function bakeForExport(srcPath, opts) {
  const options = Object.assign({ pivot: "keep", strip: true, scale: 1 }, opts || {});
  // A unit multiplier, not a transform: it is baked into the vertices like
  // everything else, so the output still arrives at scale (1,1,1). Anything
  // non-finite or non-positive would silently destroy the geometry, so it is
  // clamped to the identity rather than trusted.
  const unitScale =
    typeof options.scale === "number" && isFinite(options.scale) && options.scale > 0
      ? options.scale
      : 1;
  options.scale = unitScale;
  const srcBuf = await fsp.readFile(srcPath);
  const { json: g, bin } = parseGlb(srcBuf);

  const hasTextures = (g.textures || []).length > 0;
  // semantic -> how many primitives it was dropped from. A count rather than
  // a flag because stripping is per primitive: "COLOR_0" can be dead on 11
  // sub-meshes and real on 3, and a bare "dropped COLOR_0" would read as a
  // lie when the output still contains it.
  const droppedCounts = new Map();

  // -- Flatten the scene graph, baking transforms as we go ------------------
  const flat = [];
  const scene = (g.scenes || [])[g.scene || 0] || { nodes: (g.nodes || []).map((_, i) => i) };

  const visit = (index, parent, depth) => {
    if (depth > 256) return;
    const node = (g.nodes || [])[index];
    if (!node) return;
    const local = nodeLocalMatrix(node);
    const world = local ? mat4Multiply(parent, local) : parent;
    if (node.mesh !== undefined && (g.meshes || [])[node.mesh]) {
      for (const prim of g.meshes[node.mesh].primitives || []) {
        if ((prim.attributes || {}).POSITION === undefined) continue;
        flat.push({ prim, world, name: node.name || g.meshes[node.mesh].name || "mesh" });
      }
    }
    for (const child of node.children || []) visit(child, world, depth + 1);
  };
  for (const root of scene.nodes || []) visit(root, mat4Identity(), 0);

  if (!flat.length) throw new Error("no renderable primitives to export");

  // -- Pass 1: bake vertices, find the world bounds -------------------------
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];

  for (const item of flat) {
    const attrs = item.prim.attributes;
    const pos = readAccessor(g, bin, attrs.POSITION);
    const count = pos.length / 3;
    const baked = new Float32Array(pos.length);
    for (let i = 0; i < count; i++) {
      const p = transformPoint(item.world, pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
      baked[i * 3] = p[0];
      baked[i * 3 + 1] = p[1];
      baked[i * 3 + 2] = p[2];
      for (let c = 0; c < 3; c++) {
        if (p[c] < min[c]) min[c] = p[c];
        if (p[c] > max[c]) max[c] = p[c];
      }
    }
    item.count = count;
    item.position = baked;

    if (attrs.NORMAL !== undefined) {
      const nrm = readAccessor(g, bin, attrs.NORMAL);
      const nm = normalMatrix(item.world);
      const bakedN = new Float32Array(nrm.length);
      for (let i = 0; i < count; i++) {
        const v = transformNormal(nm, nrm[i * 3], nrm[i * 3 + 1], nrm[i * 3 + 2]);
        bakedN[i * 3] = v[0];
        bakedN[i * 3 + 1] = v[1];
        bakedN[i * 3 + 2] = v[2];
      }
      item.normal = bakedN;
    }

    item.extra = {};
    for (const [sem, ai] of Object.entries(attrs)) {
      if (sem === "POSITION" || sem === "NORMAL") continue;
      if (options.strip && !shouldKeepAttribute(g, bin, sem, ai, hasTextures)) {
        droppedCounts.set(sem, (droppedCounts.get(sem) || 0) + 1);
        continue;
      }
      const data = readAccessor(g, bin, ai);
      item.extra[sem] = { data: Float32Array.from(data), n: NUM_COMP[g.accessors[ai].type] };
    }

    if (item.prim.indices !== undefined) {
      const idx = readAccessor(g, bin, item.prim.indices);
      item.indices = Uint32Array.from(idx);
    }
  }

  // -- Pivot ----------------------------------------------------------------
  let shift = [0, 0, 0];
  if (options.pivot === "center") {
    shift = [-(min[0] + max[0]) / 2, -(min[1] + max[1]) / 2, -(min[2] + max[2]) / 2];
  } else if (options.pivot === "base") {
    shift = [-(min[0] + max[0]) / 2, -min[1], -(min[2] + max[2]) / 2];
  }
  if (shift[0] || shift[1] || shift[2]) {
    for (const item of flat) {
      for (let i = 0; i < item.count; i++) {
        item.position[i * 3] += shift[0];
        item.position[i * 3 + 1] += shift[1];
        item.position[i * 3 + 2] += shift[2];
      }
    }
    for (let c = 0; c < 3; c++) { min[c] += shift[c]; max[c] += shift[c]; }
  }

  // -- Unit scale ------------------------------------------------------------
  // Applied AFTER the pivot shift so a re-anchored origin stays at the origin.
  // Normals are untouched: a uniform positive scale does not change direction,
  // and its inverse-transpose is the same matrix up to a positive factor.
  if (unitScale !== 1) {
    for (const item of flat) {
      for (let i = 0; i < item.position.length; i++) item.position[i] *= unitScale;
    }
    for (let c = 0; c < 3; c++) { min[c] *= unitScale; max[c] *= unitScale; }
  }

  const droppedLabels = Array.from(droppedCounts, ([sem, n]) =>
    sem + " (" + n + "/" + flat.length + ")"
  );

  return { g, flat, min, max, droppedLabels, srcBytes: srcBuf.length, options };
}

// -- GLB writer --------------------------------------------------------------

function buildGlb(baked) {
  const { g, flat, min, max, droppedLabels, options } = baked;
  const chunks = [];
  let byteLength = 0;
  const bufferViews = [];
  const accessors = [];

  const pushView = (typedArray, target) => {
    const buf = Buffer.from(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength);
    const pad = padTo4(byteLength);
    if (pad) { chunks.push(Buffer.alloc(pad)); byteLength += pad; }
    const view = { buffer: 0, byteOffset: byteLength, byteLength: buf.length };
    if (target) view.target = target;
    bufferViews.push(view);
    chunks.push(buf);
    byteLength += buf.length;
    return bufferViews.length - 1;
  };

  const pushAccessor = (typedArray, type, componentType, count, target, bounds) => {
    const view = pushView(typedArray, target);
    const acc = { bufferView: view, componentType, count, type };
    if (bounds) { acc.min = bounds.min; acc.max = bounds.max; }
    accessors.push(acc);
    return accessors.length - 1;
  };

  const meshes = [];
  const nodes = [];

  for (const item of flat) {
    const attributes = {};

    // POSITION needs min/max per the spec; compute per primitive.
    const pmin = [Infinity, Infinity, Infinity];
    const pmax = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < item.count; i++) {
      for (let c = 0; c < 3; c++) {
        const v = item.position[i * 3 + c];
        if (v < pmin[c]) pmin[c] = v;
        if (v > pmax[c]) pmax[c] = v;
      }
    }
    attributes.POSITION = pushAccessor(
      item.position, "VEC3", COMPONENT.FLOAT, item.count, TARGET_ARRAY_BUFFER,
      { min: pmin, max: pmax }
    );
    if (item.normal) {
      attributes.NORMAL = pushAccessor(
        item.normal, "VEC3", COMPONENT.FLOAT, item.count, TARGET_ARRAY_BUFFER
      );
    }
    for (const [sem, info] of Object.entries(item.extra)) {
      const type = info.n === 2 ? "VEC2" : info.n === 3 ? "VEC3" : "VEC4";
      attributes[sem] = pushAccessor(
        info.data, type, COMPONENT.FLOAT, item.count, TARGET_ARRAY_BUFFER
      );
    }

    const primitive = { attributes, mode: item.prim.mode === undefined ? 4 : item.prim.mode };
    if (item.indices) {
      primitive.indices = pushAccessor(
        item.indices, "SCALAR", COMPONENT.UNSIGNED_INT, item.indices.length,
        TARGET_ELEMENT_ARRAY_BUFFER
      );
    }
    if (item.prim.material !== undefined) primitive.material = item.prim.material;

    meshes.push({ name: item.name, primitives: [primitive] });
    // Identity node: no translation, rotation or scale written at all, which
    // is what makes Unity show 0/0/1 on import.
    nodes.push({ name: item.name, mesh: meshes.length - 1 });
  }

  const outBin = Buffer.concat(chunks, byteLength);

  const out = {
    asset: {
      version: "2.0",
      generator: "AssetViewer export for Unity (baked transforms" +
        (options.scale !== 1 ? ", unit scale x" + f(options.scale) : "") +
        (droppedLabels.length ? ", stripped " + droppedLabels.join(", ") : "") + ")",
    },
    scene: 0,
    scenes: [{ nodes: nodes.map((_, i) => i) }],
    nodes,
    meshes,
    accessors,
    bufferViews,
    buffers: [{ byteLength: outBin.length }],
  };
  if (g.materials) out.materials = g.materials;
  if (g.samplers) out.samplers = g.samplers;

  return writeGlb(out, outBin);
}

// -- OBJ writer --------------------------------------------------------------

/** Compact float: 6 decimals with trailing zeros trimmed. An 800k-triangle
 *  scene is millions of numbers, and "0.123400" vs "0.1234" is megabytes. */
function f(n) {
  if (!isFinite(n)) return "0";
  let s = n.toFixed(6);
  if (s.indexOf(".") !== -1) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return s === "-0" ? "0" : s;
}

function buildObj(baked, mtlName) {
  const { g, flat, droppedLabels, options } = baked;
  const lines = [];
  lines.push("# Exported by AssetViewer for Unity");
  lines.push("# Transforms baked; no object transform is stored, so Unity");
  lines.push("# imports this at position 0, rotation 0, scale 1.");
  lines.push(
    options.scale === 1
      ? "# Units are metres and OBJ imports 1:1 in Unity."
      : "# Vertices were multiplied by " + f(options.scale) +
        " (unit scale), baked in; OBJ still imports 1:1 in Unity."
  );
  lines.push("# Coordinates are left in glTF (right-handed) space: Unity");
  lines.push("# negates X on import, which is the same conversion a glTF");
  lines.push("# importer applies, so the result matches the viewport.");
  lines.push("# pivot=" + options.pivot + "  unitScale=" + f(options.scale));
  if (droppedLabels.length) lines.push("# stripped: " + droppedLabels.join(", "));
  if (mtlName) lines.push("mtllib " + mtlName);

  // OBJ indices are 1-based and global across the whole file.
  let vBase = 1;
  let vtBase = 1;
  let vnBase = 1;
  const usedMaterials = new Set();

  for (let gi = 0; gi < flat.length; gi++) {
    const item = flat[gi];
    const safeName = (item.name || "mesh").replace(/[\s]+/g, "_");
    lines.push("g " + safeName + "_" + gi);

    for (let i = 0; i < item.count; i++) {
      lines.push(
        "v " + f(item.position[i * 3]) + " " +
        f(item.position[i * 3 + 1]) + " " + f(item.position[i * 3 + 2])
      );
    }

    const uv = item.extra.TEXCOORD_0;
    if (uv) {
      for (let i = 0; i < item.count; i++) {
        // glTF UV origin is top-left, OBJ is bottom-left.
        lines.push("vt " + f(uv.data[i * 2]) + " " + f(1 - uv.data[i * 2 + 1]));
      }
    }
    if (item.normal) {
      for (let i = 0; i < item.count; i++) {
        lines.push(
          "vn " + f(item.normal[i * 3]) + " " +
          f(item.normal[i * 3 + 1]) + " " + f(item.normal[i * 3 + 2])
        );
      }
    }

    if (item.prim.material !== undefined) {
      const mat = (g.materials || [])[item.prim.material];
      const name = ((mat && mat.name) || "material_" + item.prim.material).replace(/\s+/g, "_");
      usedMaterials.add(name);
      lines.push("usemtl " + name);
    }

    const ref = (k) => {
      const v = vBase + k;
      if (uv && item.normal) return v + "/" + (vtBase + k) + "/" + (vnBase + k);
      if (uv) return v + "/" + (vtBase + k);
      if (item.normal) return v + "//" + (vnBase + k);
      return String(v);
    };

    if (item.indices) {
      for (let i = 0; i + 2 < item.indices.length; i += 3) {
        lines.push("f " + ref(item.indices[i]) + " " + ref(item.indices[i + 1]) + " " + ref(item.indices[i + 2]));
      }
    } else {
      for (let i = 0; i + 2 < item.count; i += 3) {
        lines.push("f " + ref(i) + " " + ref(i + 1) + " " + ref(i + 2));
      }
    }

    vBase += item.count;
    if (uv) vtBase += item.count;
    if (item.normal) vnBase += item.count;
  }

  return { obj: lines.join("\n") + "\n", usedMaterials };
}

function buildMtl(g, usedMaterials) {
  const lines = ["# Exported by AssetViewer"];
  for (const mat of g.materials || []) {
    const name = (mat.name || "").replace(/\s+/g, "_");
    if (name && !usedMaterials.has(name)) continue;
    const pbr = mat.pbrMetallicRoughness || {};
    const base = pbr.baseColorFactor || [0.8, 0.8, 0.8, 1];
    lines.push("newmtl " + (name || "material"));
    lines.push("Kd " + f(base[0]) + " " + f(base[1]) + " " + f(base[2]));
    lines.push("Ka 0 0 0");
    lines.push("Ks 0 0 0");
    if (base[3] !== undefined && base[3] < 1) lines.push("d " + f(base[3]));
    lines.push("illum 2");
  }
  // Fall back to a single default so "usemtl" never dangles.
  if (lines.length === 1) {
    lines.push("newmtl material");
    lines.push("Kd 0.8 0.8 0.8");
    lines.push("illum 2");
  }
  return lines.join("\n") + "\n";
}

// -- Public entry point ------------------------------------------------------

/**
 * @param {string} srcPath   source .glb / .gltf
 * @param {string} destPath  destination; extension selects the writer
 * @param {object} opts      { pivot, strip }
 */
async function exportForUnity(srcPath, destPath, opts) {
  const baked = await bakeForExport(srcPath, opts);
  const { flat, min, max, droppedLabels, srcBytes, options, g } = baked;

  const ext = destPath.slice(destPath.lastIndexOf(".")).toLowerCase();
  let outBytes = 0;
  const written = [destPath];

  if (ext === ".glb") {
    const glb = buildGlb(baked);
    await fsp.writeFile(destPath, glb);
    outBytes = glb.length;
  } else {
    const mtlPath = destPath.replace(/\.obj$/i, "") + ".mtl";
    const mtlName = mtlPath.slice(mtlPath.replace(/\\/g, "/").lastIndexOf("/") + 1);
    const { obj, usedMaterials } = buildObj(baked, mtlName);
    await fsp.writeFile(destPath, obj, "utf8");
    const mtl = buildMtl(g, usedMaterials);
    await fsp.writeFile(mtlPath, mtl, "utf8");
    outBytes = Buffer.byteLength(obj) + Buffer.byteLength(mtl);
    written.push(mtlPath);
  }

  return {
    destPath,
    written,
    format: ext === ".glb" ? "glb" : "obj",
    srcBytes,
    outBytes,
    primitives: flat.length,
    vertices: flat.reduce((a, i) => a + i.count, 0),
    triangles: flat.reduce((a, i) => a + (i.indices ? i.indices.length / 3 : i.count / 3), 0),
    dropped: droppedLabels,
    pivot: options.pivot,
    scale: options.scale,
    size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    min,
    max,
  };
}

module.exports = { exportForUnity, bakeForExport, parseGlb, writeGlb };
