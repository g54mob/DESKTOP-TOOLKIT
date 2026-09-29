/**
 * inspect.js -- header-only asset diagnostics.
 *
 * The whole point of this module is that it NEVER reads an asset's payload.
 * A .glb carries its scene description in a JSON chunk at the front of the
 * file, so everything the pre-import checklist needs -- dimensions, pivot,
 * triangle counts, vertex attributes, required extensions -- can be had by
 * reading a few kilobytes and doing arithmetic on accessor min/max values.
 * Same story for Ogg/WAV: duration comes from the container headers plus the
 * last page granule, not from decoding audio.
 *
 * That is what keeps the library grid instant on a folder of hundreds of
 * assets: scanning is header math, and the GPU only ever sees the one mesh
 * you actually clicked on.
 */

const fsp = require("fs/promises");
const path = require("path");

const objFormat = require("./obj.js");
const fbxFormat = require("./fbx.js");
const fontFormat = require("./font.js");

// glTF is the format this app measures everything in (metres, one file, a
// real specification). OBJ and FBX are the two formats that actually arrive
// from a DCC, and each needs its own reader -- see obj.js and fbx.js.
const MESH_EXTS = [".glb", ".gltf", ".obj", ".fbx"];
const GLTF_EXTS = [".glb", ".gltf"];
const AUDIO_EXTS = [".ogg", ".wav", ".mp3", ".m4a", ".flac", ".aac", ".opus"];
// Only formats Chromium itself can decode: the viewer draws the real pixels,
// and a format we can list but not show is a dead row in the library. That
// rules out .tga / .dds / .ktx2, which would each need their own decoder.
const IMAGE_EXTS = [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"];
// The four containers Chromium's font loader decodes (see font.js). .ttc is
// deliberately absent: one face per file is what an engine imports.
const FONT_EXTS = fontFormat.FONT_EXTS;

// -- Minimal column-major 4x4 matrix maths ----------------------------------
// glTF stores node.matrix column-major, and world = parent * local with
// column-vector convention, so these match the spec directly.

function mat4Identity() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function mat4Multiply(a, b) {
  const out = new Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[0 * 4 + r] * b[c * 4 + 0] +
        a[1 * 4 + r] * b[c * 4 + 1] +
        a[2 * 4 + r] * b[c * 4 + 2] +
        a[3 * 4 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function mat4FromTRS(t, q, s) {
  const [x, y, z, w] = q;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;

  const m = [
    (1 - (yy + zz)) * s[0], (xy + wz) * s[0],       (xz - wy) * s[0],       0,
    (xy - wz) * s[1],       (1 - (xx + zz)) * s[1], (yz + wx) * s[1],       0,
    (xz + wy) * s[2],       (yz - wx) * s[2],       (1 - (xx + yy)) * s[2], 0,
    t[0],                   t[1],                   t[2],                   1,
  ];
  return m;
}

function transformPoint(m, p) {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
}

function nodeLocalMatrix(node) {
  if (node.matrix) return node.matrix.slice();
  const hasTRS = node.translation || node.rotation || node.scale;
  if (!hasTRS) return null; // identity -- reported as "baked"
  return mat4FromTRS(
    node.translation || [0, 0, 0],
    node.rotation || [0, 0, 0, 1],
    node.scale || [1, 1, 1]
  );
}

// -- glTF / GLB --------------------------------------------------------------

/**
 * Pull the glTF JSON document out of a file without reading its buffers.
 * For .glb that means header (12b) + chunk header (8b) + the JSON chunk.
 * For .gltf the whole file is the document.
 */
async function readGltfJson(filePath) {
  if (path.extname(filePath).toLowerCase() === ".gltf") {
    const text = await fsp.readFile(filePath, "utf8");
    return { json: JSON.parse(text), binary: false };
  }

  const fh = await fsp.open(filePath, "r");
  try {
    const head = Buffer.alloc(20);
    const { bytesRead } = await fh.read(head, 0, 20, 0);
    if (bytesRead < 20) throw new Error("file too short to be a GLB");
    if (head.toString("ascii", 0, 4) !== "glTF") throw new Error("not a GLB (bad magic)");

    const version = head.readUInt32LE(4);
    const jsonLen = head.readUInt32LE(12);
    const chunkType = head.readUInt32LE(16);
    if (chunkType !== 0x4e4f534a) throw new Error("first GLB chunk is not JSON");
    if (jsonLen <= 0 || jsonLen > 64 * 1024 * 1024) throw new Error("implausible JSON chunk length");

    const jsonBuf = Buffer.alloc(jsonLen);
    await fh.read(jsonBuf, 0, jsonLen, 20);
    return { json: JSON.parse(jsonBuf.toString("utf8")), binary: true, version };
  } finally {
    await fh.close();
  }
}

function inspectGltfDoc(g) {
  const nodes = g.nodes || [];
  const meshes = g.meshes || [];
  const accessors = g.accessors || [];
  const scene = (g.scenes || [])[g.scene || 0] || { nodes: nodes.map((_, i) => i) };

  let triangles = 0;
  let vertices = 0;
  let primitives = 0;
  let unbakedTransforms = 0;
  let nonTriangleMode = false;
  let unindexed = false;

  const attrsPresent = new Set();
  const attrsMissingOn = { NORMAL: 0, TEXCOORD_0: 0, TANGENT: 0 };

  let min = [Infinity, Infinity, Infinity];
  let max = [-Infinity, -Infinity, -Infinity];
  let haveBounds = false;

  const visit = (index, parentMatrix, depth) => {
    if (depth > 256) return; // cycle guard on malformed files
    const node = nodes[index];
    if (!node) return;

    const local = nodeLocalMatrix(node);
    if (local) unbakedTransforms++;
    const world = local ? mat4Multiply(parentMatrix, local) : parentMatrix;

    if (node.mesh !== undefined && meshes[node.mesh]) {
      for (const prim of meshes[node.mesh].primitives || []) {
        primitives++;
        const mode = prim.mode === undefined ? 4 : prim.mode;
        if (mode !== 4) nonTriangleMode = true;

        for (const key of Object.keys(prim.attributes || {})) attrsPresent.add(key);
        for (const key of Object.keys(attrsMissingOn)) {
          if (!(prim.attributes || {})[key]) attrsMissingOn[key]++;
        }

        const posIdx = (prim.attributes || {}).POSITION;
        const pos = posIdx === undefined ? null : accessors[posIdx];
        if (pos) {
          vertices += pos.count || 0;
          if (prim.indices !== undefined && accessors[prim.indices]) {
            triangles += Math.floor((accessors[prim.indices].count || 0) / 3);
          } else {
            unindexed = true;
            triangles += Math.floor((pos.count || 0) / 3);
          }

          if (Array.isArray(pos.min) && Array.isArray(pos.max) && pos.min.length >= 3) {
            // Transform all eight corners so the result stays a valid AABB
            // even when an ancestor rotates the geometry.
            for (let corner = 0; corner < 8; corner++) {
              const p = [
                corner & 1 ? pos.max[0] : pos.min[0],
                corner & 2 ? pos.max[1] : pos.min[1],
                corner & 4 ? pos.max[2] : pos.min[2],
              ];
              const w = transformPoint(world, p);
              for (let i = 0; i < 3; i++) {
                if (w[i] < min[i]) min[i] = w[i];
                if (w[i] > max[i]) max[i] = w[i];
              }
              haveBounds = true;
            }
          }
        }
      }
    }

    for (const child of node.children || []) visit(child, world, depth + 1);
  };

  for (const root of scene.nodes || []) visit(root, mat4Identity(), 0);

  if (!haveBounds) {
    min = [0, 0, 0];
    max = [0, 0, 0];
  }

  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const center = [(max[0] + min[0]) / 2, (max[1] + min[1]) / 2, (max[2] + min[2]) / 2];
  const maxDim = Math.max(size[0], size[1], size[2]);
  const pivotDist = Math.sqrt(center[0] ** 2 + center[1] ** 2 + center[2] ** 2);

  const extUsed = g.extensionsUsed || [];
  const extRequired = g.extensionsRequired || [];

  const info = {
    format: "glTF",
    generator: (g.asset || {}).generator || "unknown",
    gltfVersion: (g.asset || {}).version || "?",
    nodes: nodes.length,
    meshes: meshes.length,
    primitives,
    materials: (g.materials || []).length,
    textures: (g.textures || []).length,
    images: (g.images || []).length,
    animations: (g.animations || []).length,
    skins: (g.skins || []).length,
    cameras: (g.cameras || []).length,
    triangles,
    vertices,
    extensionsUsed: extUsed,
    extensionsRequired: extRequired,
    attributes: Array.from(attrsPresent).sort(),
    bboxMin: min,
    bboxMax: max,
    size,
    center,
    maxDim,
    pivotDist,
    unbakedTransforms,
  };

  info.warnings = buildMeshWarnings(info, {
    attrsMissingOn,
    primitives,
    nonTriangleMode,
    unindexed,
  });

  return info;
}

/**
 * The pre-import checklist. Ordered worst-first so the grid can show the
 * single most important thing about an asset without the detail panel open.
 */
function buildMeshWarnings(info, ctx) {
  const w = [];
  const push = (level, text) => w.push({ level, text });

  if (info.extensionsRequired.length) {
    push("err", "Requires extension: " + info.extensionsRequired.join(", "));
  }
  if (ctx.primitives === 0) {
    push("err", "No renderable primitives");
  }
  if (ctx.attrsMissingOn.NORMAL >= ctx.primitives && ctx.primitives > 0) {
    push("err", "No normals - will shade flat or black");
  } else if (ctx.attrsMissingOn.NORMAL > 0) {
    push("warn", ctx.attrsMissingOn.NORMAL + " of " + ctx.primitives + " primitives lack normals");
  }

  if (ctx.attrsMissingOn.TEXCOORD_0 >= ctx.primitives && ctx.primitives > 0) {
    push("warn", "No UVs - cannot texture without re-unwrapping");
  } else if (ctx.attrsMissingOn.TEXCOORD_0 > 0) {
    push("warn", ctx.attrsMissingOn.TEXCOORD_0 + " of " + ctx.primitives + " primitives lack UVs");
  }

  if (info.maxDim > 0) {
    // A pivot far from the geometry is the classic reason a prefab rotates
    // around thin air once it is dropped into a Unity scene.
    //
    // The test is relative AND absolute. Relative alone made the Turret's
    // 8.5 m offset a grey INFO (because the asset is 52 m long) while the
    // Kitchen's 11.5 m was a red WARN -- but to someone placing a prefab in
    // Unity, metres from the origin is metres from the origin, and anything
    // over a metre is a hand-placement problem regardless of asset size.
    const ratio = info.pivotDist / info.maxDim;
    if (ratio > 0.5 || info.pivotDist > 1) {
      push("warn", "Pivot far off-centre (" + fmtLen(info.pivotDist) + " from origin)");
    } else if (ratio > 0.15) {
      push("info", "Pivot offset " + fmtLen(info.pivotDist) + " from origin");
    }
  }

  if (info.maxDim > 100) push("warn", "Very large (" + fmtLen(info.maxDim) + ") - check export units");
  else if (info.maxDim > 0 && info.maxDim < 0.01) push("warn", "Very small (" + fmtLen(info.maxDim) + ") - check export units");

  if (info.unbakedTransforms > 0) {
    push("info", info.unbakedTransforms + " node transform(s) not baked into vertices");
  }
  if (ctx.nonTriangleMode) push("warn", "Contains non-triangle primitive modes");
  if (ctx.unindexed) push("info", "Contains non-indexed geometry");
  if (info.skins > 0) push("info", info.skins + " skin(s) - needs rig setup on import");
  if (info.animations > 0) push("info", info.animations + " animation clip(s)");
  if (info.images > 0) push("info", info.images + " embedded image(s)");

  const order = { err: 0, warn: 1, info: 2 };
  w.sort((a, b) => order[a.level] - order[b.level]);
  return w;
}

// -- glTF node hierarchy -----------------------------------------------------

/**
 * Euler degrees from a row-major 3x3 rotation, in Unity's order: R = Ry*Rx*Rz
 * (Z applied first, then X, then Y). Unity's order is chosen so that a file
 * exported with the usual X mirror reads (x, -y, -z) in Unity's Inspector.
 */
function eulerZXY(m) {
  const deg = 180 / Math.PI;
  const tidy = (v) => {
    const d = Math.round(v * deg * 1e4) / 1e4;
    return d === 0 || d === -180 ? Math.abs(d) : d;
  };
  const sx = Math.max(-1, Math.min(1, -m[1][2]));
  const x = Math.asin(sx);
  if (Math.abs(sx) > 0.999999) {
    return [tidy(x), tidy(Math.atan2(-m[2][0], m[0][0])), 0];
  }
  return [tidy(x), tidy(Math.atan2(m[0][2], m[2][2])), tidy(Math.atan2(m[1][0], m[1][1]))];
}

function quatToRows(q) {
  const [x, y, z, w] = q;
  return [
    [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
    [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
    [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
  ];
}

/** Column-major 4x4 -> { t, s, rows } (scale sign carried on X when mirrored). */
function decomposeMatrix(m) {
  const col = (c) => [m[c * 4], m[c * 4 + 1], m[c * 4 + 2]];
  const cols = [col(0), col(1), col(2)];
  const s = cols.map((c) => Math.hypot(c[0], c[1], c[2]));
  const det =
    cols[0][0] * (cols[1][1] * cols[2][2] - cols[2][1] * cols[1][2]) -
    cols[1][0] * (cols[0][1] * cols[2][2] - cols[2][1] * cols[0][2]) +
    cols[2][0] * (cols[0][1] * cols[1][2] - cols[1][1] * cols[0][2]);
  if (det < 0) s[0] = -s[0];
  const rows = [0, 1, 2].map((r) => [0, 1, 2].map((c) => (s[c] ? cols[c][r] / s[c] : 0)));
  return { t: [m[12], m[13], m[14]], s, rows };
}

/**
 * The scene's node tree with each node's LOCAL transform plus the facts that
 * are free in the JSON chunk: the node's own mesh (triangles, materials) and
 * its own world-space AABB from accessor min/max -- no buffer is read. Nodes
 * reachable twice (a malformed DAG) or deeper than 256 are dropped.
 */
function gltfNodeTree(g) {
  const nodes = g.nodes || [];
  const meshes = g.meshes || [];
  const accessors = g.accessors || [];
  const materials = g.materials || [];
  const scene = (g.scenes || [])[g.scene || 0] || { nodes: nodes.map((_, i) => i) };
  const seen = new Set();

  const visit = (index, parentWorld, depth) => {
    const node = nodes[index];
    if (!node || seen.has(index) || depth > 256) return null;
    seen.add(index);

    const localM = nodeLocalMatrix(node);
    const world = localM ? mat4Multiply(parentWorld, localM) : parentWorld;
    let t = node.translation || [0, 0, 0];
    let s = node.scale || [1, 1, 1];
    let rows = quatToRows(node.rotation || [0, 0, 0, 1]);
    if (node.matrix) ({ t, s, rows } = decomposeMatrix(node.matrix));

    const out = {
      name: node.name || "node#" + index,
      index,
      translation: t.slice(),
      rotation: node.rotation ? node.rotation.slice() : null,
      euler: eulerZXY(rows),
      scale: s.slice(),
      worldScale: decomposeMatrix(world).s,
      mesh: null,
      children: [],
    };
    if (node.matrix) out.matrix = true;
    if (node.camera !== undefined) out.camera = true;
    if (node.skin !== undefined) out.skin = true;
    if (node.extras && typeof node.extras === "object") out.extras = node.extras;
    if (node.extensions) out.extensions = Object.keys(node.extensions);

    const mesh = node.mesh === undefined ? null : meshes[node.mesh];
    if (mesh) {
      const info = { name: mesh.name || "mesh#" + node.mesh, triangles: 0, vertices: 0, materials: [] };
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      for (const prim of mesh.primitives || []) {
        const pos = accessors[(prim.attributes || {}).POSITION];
        if (prim.material !== undefined) {
          const mname = (materials[prim.material] || {}).name || "material#" + prim.material;
          if (info.materials.indexOf(mname) === -1) info.materials.push(mname);
        }
        if (!pos) continue;
        info.vertices += pos.count || 0;
        const idx = prim.indices === undefined ? null : accessors[prim.indices];
        info.triangles += Math.floor(((idx || pos).count || 0) / 3);
        if (!Array.isArray(pos.min) || !Array.isArray(pos.max) || pos.min.length < 3) continue;
        for (let corner = 0; corner < 8; corner++) {
          const w = transformPoint(world, [
            corner & 1 ? pos.max[0] : pos.min[0],
            corner & 2 ? pos.max[1] : pos.min[1],
            corner & 4 ? pos.max[2] : pos.min[2],
          ]);
          for (let i = 0; i < 3; i++) {
            if (w[i] < min[i]) min[i] = w[i];
            if (w[i] > max[i]) max[i] = w[i];
          }
        }
      }
      if (min[0] !== Infinity) {
        info.bboxMin = min;
        info.bboxMax = max;
        info.size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
        info.center = [(max[0] + min[0]) / 2, (max[1] + min[1]) / 2, (max[2] + min[2]) / 2];
      }
      out.mesh = info;
    }

    for (const child of node.children || []) {
      const c = visit(child, world, depth + 1);
      if (c) out.children.push(c);
    }
    return out;
  };

  return (scene.nodes || []).map((i) => visit(i, mat4Identity(), 0)).filter(Boolean);
}

/**
 * Must stay byte-identical in behaviour to renderer.js's fmtLen: this one
 * writes the warning text, that one writes the HUD row immediately above it,
 * and when the two disagreed the same pivot offset printed as 11.55 m in one
 * line and 11.555 m in the next.
 */
function fmtLen(v) {
  if (!isFinite(v)) return "-";
  const a = Math.abs(v);
  const u = a >= 1
    ? { scale: 1, suffix: "m", dp: 3 }
    : a >= 0.01
      ? { scale: 100, suffix: "cm", dp: 2 }
      : { scale: 1000, suffix: "mm", dp: 1 };
  let s = (v * u.scale).toFixed(u.dp);
  if (s.indexOf(".") !== -1) s = s.replace(/0+$/, "").replace(/\.$/, "");
  return (s === "-0" ? "0" : s) + " " + u.suffix;
}

// -- Audio containers --------------------------------------------------------

/** Ogg: sample rate from the Vorbis/Opus id header, length from the last granule. */
async function inspectOgg(filePath, fileSize) {
  const fh = await fsp.open(filePath, "r");
  try {
    const head = Buffer.alloc(Math.min(4096, fileSize));
    await fh.read(head, 0, head.length, 0);
    if (head.toString("ascii", 0, 4) !== "OggS") return null;

    const segs = head.readUInt8(26);
    const dataStart = 27 + segs;
    let sampleRate = 0;
    let channels = 0;
    let codec = "ogg";

    if (head.toString("ascii", dataStart + 1, dataStart + 7) === "vorbis") {
      codec = "Vorbis";
      channels = head.readUInt8(dataStart + 11);
      sampleRate = head.readUInt32LE(dataStart + 12);
    } else if (head.toString("ascii", dataStart, dataStart + 8) === "OpusHead") {
      codec = "Opus";
      channels = head.readUInt8(dataStart + 9);
      sampleRate = 48000; // Opus granule positions are always at 48 kHz
    } else {
      return null;
    }

    // Walk backwards for the final page header to get the total granule.
    const tailLen = Math.min(65536, fileSize);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, fileSize - tailLen);
    let lastGranule = null;
    for (let i = tailLen - 27; i >= 0; i--) {
      if (
        tail[i] === 0x4f && tail[i + 1] === 0x67 &&
        tail[i + 2] === 0x67 && tail[i + 3] === 0x53
      ) {
        lastGranule = Number(tail.readBigUInt64LE(i + 6));
        break;
      }
    }

    const duration = lastGranule && sampleRate ? lastGranule / sampleRate : null;
    return { codec, sampleRate, channels, duration };
  } finally {
    await fh.close();
  }
}

const WAV_FORMATS = { 1: "PCM", 2: "MS ADPCM", 3: "IEEE float", 6: "A-law", 7: "mu-law", 0x11: "IMA ADPCM", 0x55: "MP3" };

/**
 * WAV: duration straight out of the fmt + data chunk headers.
 *
 * The chunk walk seeks rather than reading a fixed prefix, so a big LIST/bext
 * chunk in front of `data` does not hide it. A `data` size of 0, or one that
 * runs past the end of the file, is a streaming writer that never went back
 * to patch the header (AssetRipper exports do this): the audio runs to the
 * end of the file, so the size is taken from there and flagged.
 */
async function inspectWav(filePath, fileSize) {
  const fh = await fsp.open(filePath, "r");
  try {
    const hdr = Buffer.alloc(12);
    await fh.read(hdr, 0, 12, 0);
    if (hdr.toString("ascii", 0, 4) !== "RIFF" || hdr.toString("ascii", 8, 12) !== "WAVE") {
      return null;
    }

    let offset = 12;
    let tag = 0, sampleRate = 0, channels = 0, bits = 0, byteRate = 0, blockAlign = 0;
    let dataOffset = -1, dataBytes = 0;
    for (let guard = 0; offset + 8 <= fileSize && guard < 4096; guard++) {
      await fh.read(hdr, 0, 8, offset);
      const id = hdr.toString("ascii", 0, 4);
      const size = hdr.readUInt32LE(4);
      if (id === "fmt ") {
        const fmt = Buffer.alloc(Math.min(Math.max(size, 16), 40));
        await fh.read(fmt, 0, fmt.length, offset + 8);
        tag = fmt.readUInt16LE(0);
        channels = fmt.readUInt16LE(2);
        sampleRate = fmt.readUInt32LE(4);
        byteRate = fmt.readUInt32LE(8);
        blockAlign = fmt.readUInt16LE(12);
        bits = fmt.readUInt16LE(14);
        // WAVE_FORMAT_EXTENSIBLE: the real format is the sub-format GUID's
        // first two bytes.
        if (tag === 0xfffe && fmt.length >= 26) tag = fmt.readUInt16LE(24);
      } else if (id === "data") {
        dataOffset = offset;
        dataBytes = size;
        break;
      }
      offset += 8 + size + (size % 2);
    }

    const available = dataOffset < 0 ? 0 : Math.max(0, fileSize - (dataOffset + 8));
    const repaired = available > 0 && (dataBytes === 0 || dataBytes > available);
    if (repaired) {
      dataBytes = available;
      if (blockAlign > 0) dataBytes -= dataBytes % blockAlign;
    }
    if (!byteRate && tag === 1) byteRate = (sampleRate * channels * bits) / 8;

    const name = WAV_FORMATS[tag] || "format 0x" + tag.toString(16);
    const info = {
      codec: name + (bits && tag !== 2 && tag !== 0x11 && tag !== 0x55 ? " " + bits + "-bit" : ""),
      sampleRate,
      channels,
      duration: byteRate && dataOffset >= 0 ? dataBytes / byteRate : null,
    };
    if (repaired) {
      info.headerRepaired = true;
      info.warnings = [{
        level: "warn",
        text: "WAV header gives the data size as 0 or past the end of the file - duration taken " +
          "from the file size; a tool that trusts the header sees an empty or cut clip",
      }];
    }
    return info;
  } finally {
    await fh.close();
  }
}

/**
 * MP3: the first real MPEG audio frame header.
 *
 * Worth parsing even though the renderer learns the duration by decoding
 * anyway, because the FILE's sample rate is what a crop has to be written at
 * -- the playback context resamples everything to the device rate, and a
 * 44.1 kHz asset that comes back out at 48 kHz is a silently damaged asset.
 */
async function inspectMp3(filePath, fileSize) {
  const fh = await fsp.open(filePath, "r");
  try {
    const buf = Buffer.alloc(Math.min(65536, fileSize));
    await fh.read(buf, 0, buf.length, 0);

    // Skip an ID3v2 tag: its size is four 7-bit bytes.
    let o = 0;
    if (buf.length > 10 && buf.toString("ascii", 0, 3) === "ID3") {
      o = 10 + ((buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9]);
    }

    const RATES = {
      3: [44100, 48000, 32000],   // MPEG 1
      2: [22050, 24000, 16000],   // MPEG 2
      0: [11025, 12000, 8000],    // MPEG 2.5
    };
    const BITRATES_V1L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];

    for (; o + 4 <= buf.length; o++) {
      if (buf[o] !== 0xff || (buf[o + 1] & 0xe0) !== 0xe0) continue;
      const version = (buf[o + 1] >> 3) & 3;      // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5
      const layer = (buf[o + 1] >> 1) & 3;        // 1 = Layer III
      const rateIndex = (buf[o + 2] >> 2) & 3;
      const bitrateIndex = (buf[o + 2] >> 4) & 15;
      const mode = (buf[o + 3] >> 6) & 3;         // 3 = single channel
      if (version === 1 || layer === 0 || rateIndex === 3 || bitrateIndex === 15) continue;

      const sampleRate = RATES[version][rateIndex];
      if (!sampleRate) continue;
      const layerName = { 3: "Layer I", 2: "Layer II", 1: "Layer III" }[layer] || "MPEG";
      const kbps = version === 3 && layer === 1 ? BITRATES_V1L3[bitrateIndex] : 0;
      return {
        codec: "MP3 " + layerName + (kbps ? " " + kbps + " kbps" : ""),
        sampleRate,
        channels: mode === 3 ? 1 : 2,
        duration: null, // learnt from the decode; a VBR file cannot be timed from one frame
      };
    }
    return null;
  } finally {
    await fh.close();
  }
}

async function inspectAudio(filePath, fileSize) {
  const ext = path.extname(filePath).toLowerCase();
  try {
    if (ext === ".ogg" || ext === ".opus") return await inspectOgg(filePath, fileSize);
    if (ext === ".wav") return await inspectWav(filePath, fileSize);
    if (ext === ".mp3") return await inspectMp3(filePath, fileSize);
  } catch (_) {
    /* malformed header -- the renderer still gets duration after decoding */
  }
  return null;
}

// -- OBJ and FBX -------------------------------------------------------------
//
// Both are adapted into the SAME `mesh` shape the glTF path produces, so the
// HUD, the library card, the report and the flagged filter keep working
// without learning a third and fourth vocabulary. Fields a format genuinely
// cannot answer are left undefined rather than zeroed: "0 materials" and "no
// material information in this format" are different statements, and the HUD
// renders them differently.

async function inspectObjFile(filePath, fileSize) {
  const buf = await fsp.readFile(filePath);
  const s = objFormat.scan(buf);
  if (!s || (!s.vertices && !s.faces)) return null;

  const attributes = ["POSITION"];
  if (s.normals) attributes.push("NORMAL");
  if (s.uvs) attributes.push("TEXCOORD_0");

  const info = {
    format: "OBJ",
    triangles: s.triangles,
    vertices: s.vertices,
    faces: s.faces,
    quads: s.quads,
    ngons: s.ngons,
    groups: s.groups,
    meshes: Math.max(1, s.groups),
    primitives: Math.max(1, s.groups),
    materials: s.materialNames.length,
    materialNames: s.materialNames,
    mtllib: s.mtllib,
    attributes,
    // OBJ carries none of these, and saying "0 animations" would imply it
    // could have had some.
    textures: undefined,
    images: undefined,
    animations: undefined,
    skins: undefined,
    generator: undefined,
    measured: s.measured,
  };

  if (s.measured) {
    info.bboxMin = s.bboxMin;
    info.bboxMax = s.bboxMax;
    info.size = s.size;
    info.center = s.center;
    info.maxDim = Math.max(s.size[0], s.size[1], s.size[2]);
    info.pivotDist = Math.sqrt(
      s.center[0] ** 2 + s.center[1] ** 2 + s.center[2] ** 2
    );
  }

  info.warnings = buildObjWarnings(info, s, fileSize);
  return info;
}

function buildObjWarnings(info, s, fileSize) {
  const w = [];
  const push = (level, text) => w.push({ level, text });

  if (!s.faces) push("err", "No faces - this OBJ has points or lines only");
  if (!s.normals) {
    push("warn", "No vertex normals (no vn lines) - the viewport computes flat ones, and an importer will too unless you let it smooth");
  }
  if (!s.uvs) push("warn", "No UVs (no vt lines) - cannot texture without re-unwrapping");
  if (s.ngons) {
    push("warn", s.ngons + " face(s) with more than 4 sides - fan-triangulated here, and a concave one will triangulate wrong in any importer");
  }
  if (s.freeform) {
    push("info", "Contains free-form geometry (curv/surf) - not renderable, ignored");
  }
  if (s.mtllib) {
    push("info", "References material library " + s.mtllib + (s.materialNames.length ? " (" + s.materialNames.length + " material(s) used)" : ""));
  } else if (!s.materialNames.length) {
    push("info", "No materials - OBJ stores them in a separate .mtl file");
  }
  if (!info.measured) {
    push("info", "Too large to measure during the scan (" + (fileSize / 1048576).toFixed(1) + " MB) - dimensions appear when it is opened");
  } else if (info.maxDim > 100) {
    push("warn", "Very large (" + fmtLen(info.maxDim) + ") - OBJ has no unit information, so check the export scale");
  } else if (info.maxDim > 0 && info.maxDim < 0.01) {
    push("warn", "Very small (" + fmtLen(info.maxDim) + ") - OBJ has no unit information, so check the export scale");
  }
  if (info.measured && info.maxDim > 0) {
    const ratio = info.pivotDist / info.maxDim;
    if (ratio > 0.5 || info.pivotDist > 1) {
      push("warn", "Geometry is far from the origin (" + fmtLen(info.pivotDist) + ") - OBJ has no pivot, so this offset IS the pivot");
    }
  }
  if (fileSize > 32 * 1024 * 1024) {
    push("info", "Large text file (" + (fileSize / 1048576).toFixed(1) + " MB) - a .glb of the same mesh is typically a tenth of this");
  }

  const order = { err: 0, warn: 1, info: 2 };
  return w.sort((a, b) => order[a.level] - order[b.level]);
}

async function inspectFbxFile(filePath, fileSize) {
  const buf = await fsp.readFile(filePath);
  const s = fbxFormat.scan(buf);
  if (!s) return null;

  const attributes = ["POSITION"];
  if (s.hasNormals) attributes.push("NORMAL");
  if (s.hasUvs) attributes.push("TEXCOORD_0");
  if (s.hasColors) attributes.push("COLOR_0");

  const info = {
    format: "FBX",
    fbxVersion: s.versionName,
    fbxBinary: s.binary,
    generator: s.creator,
    triangles: s.triangles,
    exactTriangles: s.exactTriangles,
    vertices: s.vertices,
    ngons: s.ngons,
    meshes: s.counts.geometries,
    primitives: s.counts.geometries,
    models: s.counts.models,
    materials: s.counts.materials,
    textures: s.counts.textures,
    images: s.counts.videos,
    animations: s.counts.animStacks,
    skins: s.counts.deformers,
    nurbs: s.counts.nurbs,
    unitName: s.settings.unitName,
    metresPerUnit: s.settings.metresPerUnit,
    upAxis: s.settings.upAxis === 2 ? "Z" : s.settings.upAxis === 0 ? "X" : "Y",
    attributes,
    // Vertex positions live behind a compressed array the scan does not
    // inflate, so the box arrives with the first draw.
    measured: false,
  };

  info.warnings = buildFbxWarnings(info, s, fileSize);
  return info;
}

function buildFbxWarnings(info, s, fileSize) {
  const w = [];
  const push = (level, text) => w.push({ level, text });

  if (!s.counts.geometries && !s.counts.nurbs) {
    push("err", "No geometry in this FBX");
  }
  if (s.counts.nurbs) {
    push("warn", s.counts.nurbs + " NURBS object(s) - not renderable here, and Unity ignores them too; convert to polygons before exporting");
  }
  if (!s.hasNormals) push("warn", "No normals - the viewport computes flat ones");
  if (!s.hasUvs) push("warn", "No UVs - cannot texture without re-unwrapping");
  if (s.ngons) {
    push("warn", s.ngons + " face(s) with more than 4 sides - fan-triangulated here; triangulate on export to control it");
  }
  if (s.settings.unitScale !== 1) {
    push("info", "File unit is " + s.settings.unitName + " (UnitScaleFactor " + s.settings.unitScale + ") - converted to metres here, and Unity's Convert Units does the same");
  }
  if (info.upAxis !== "Y") {
    push("warn", info.upAxis + "-up file - rotated to Y-up for display; Unity will do the same, so bake the rotation if you want it explicit");
  }
  if (s.counts.deformers) {
    push("info", s.counts.deformers + " deformer(s) - this is a skinned mesh, drawn here in its bind pose");
  }
  if (s.counts.animStacks) {
    push("info", s.counts.animStacks + " animation stack(s) - not played here");
  }
  if (s.counts.videos) {
    push("info", s.counts.videos + " embedded media file(s) - they inflate the FBX and Unity extracts them on import");
  }
  if (!s.binary) {
    push("warn", "ASCII FBX - readable but several times larger and much slower to parse than binary; re-export as binary");
  }
  if (!s.exactTriangles) {
    push("info", "Triangle count is estimated from polygon indices - the exact figure appears when the file is opened");
  }
  if (s.version < 7100) {
    push("warn", "FBX " + info.fbxVersion + " is older than 7.1 - some tools no longer read it");
  }
  if (fileSize > 64 * 1024 * 1024) {
    push("info", "Large file (" + (fileSize / 1048576).toFixed(1) + " MB)");
  }

  const order = { err: 0, warn: 1, info: 2 };
  return w.sort((a, b) => order[a.level] - order[b.level]);
}

// -- Images (textures) -------------------------------------------------------
//
// Header-only, exactly like the mesh and audio paths: a 4096x4096 PNG is 30 MB
// of pixels and 25 bytes of IHDR, and every question the import checklist asks
// -- dimensions, channels, bit depth, interlacing -- is answered by the header.
// The pixels are only ever decoded for the one texture you click on.

/** PNG: IHDR is always the first chunk; the rest of the walk is for flags. */
function inspectPng(buf) {
  if (buf.length < 33) return null;
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < 8; i++) if (buf[i] !== sig[i]) return null;
  if (buf.toString("ascii", 12, 16) !== "IHDR") return null;

  const colorType = buf.readUInt8(25);
  const info = {
    format: "PNG",
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bitDepth: buf.readUInt8(24),
    colorType,
    colorName: { 0: "grayscale", 2: "RGB", 3: "indexed", 4: "grayscale+alpha", 6: "RGBA" }[colorType] || "?",
    channels: { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType] || 0,
    alpha: colorType === 4 || colorType === 6,
    interlaced: buf.readUInt8(28) === 1,
    animated: false,
  };

  // Walk the chunks up to the first IDAT: tRNS means a palette/greyscale image
  // still has transparency, acTL means it is an APNG.
  let o = 8;
  while (o + 8 <= buf.length) {
    const len = buf.readUInt32BE(o);
    const type = buf.toString("ascii", o + 4, o + 8);
    if (type === "IDAT" || type === "IEND") break;
    if (type === "tRNS") info.alpha = true;
    if (type === "acTL") info.animated = true;
    if (len > buf.length) break;
    o += 12 + len;
  }
  return info;
}

/** JPEG: skip the marker segments (EXIF, ICC) until a start-of-frame. */
function inspectJpeg(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let o = 2;
  while (o + 4 <= buf.length) {
    if (buf[o] !== 0xff) {
      o++;
      continue;
    }
    const marker = buf[o + 1];
    // Standalone markers carry no length word.
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      o += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break; // end of image / start of scan
    const len = buf.readUInt16BE(o + 2);
    const isFrame =
      marker >= 0xc0 && marker <= 0xcf &&
      marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      const comps = buf.readUInt8(o + 9);
      return {
        format: "JPEG",
        width: buf.readUInt16BE(o + 7),
        height: buf.readUInt16BE(o + 5),
        bitDepth: buf.readUInt8(o + 4),
        colorName: comps === 1 ? "grayscale" : comps === 4 ? "CMYK" : "YCbCr",
        channels: comps,
        alpha: false, // JPEG has no alpha channel, ever
        progressive: marker === 0xc2,
        animated: false,
      };
    }
    o += 2 + len;
  }
  return null;
}

/** WebP: three sub-formats, and only VP8X/VP8L admit to having alpha. */
function inspectWebp(buf) {
  if (buf.length < 30) return null;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WEBP") {
    return null;
  }
  const fourcc = buf.toString("ascii", 12, 16);
  const base = { format: "WebP", bitDepth: 8, channels: 3, alpha: false, animated: false };

  if (fourcc === "VP8X") {
    const flags = buf.readUInt8(20);
    return Object.assign(base, {
      colorName: "VP8X",
      alpha: !!(flags & 0x10),
      animated: !!(flags & 0x02),
      width: buf.readUIntLE(24, 3) + 1,
      height: buf.readUIntLE(27, 3) + 1,
      channels: flags & 0x10 ? 4 : 3,
    });
  }
  if (fourcc === "VP8L") {
    const bits = buf.readUInt32LE(21);
    return Object.assign(base, {
      colorName: "lossless",
      width: (bits & 0x3fff) + 1,
      height: ((bits >> 14) & 0x3fff) + 1,
      alpha: !!((bits >> 28) & 1),
      channels: (bits >> 28) & 1 ? 4 : 3,
    });
  }
  if (fourcc === "VP8 ") {
    if (buf[23] !== 0x9d || buf[24] !== 0x01 || buf[25] !== 0x2a) return null;
    return Object.assign(base, {
      colorName: "lossy",
      width: buf.readUInt16LE(26) & 0x3fff,
      height: buf.readUInt16LE(28) & 0x3fff,
    });
  }
  return null;
}

/** GIF: screen descriptor, plus the Netscape block that marks a loop. */
function inspectGif(buf) {
  const magic = buf.toString("ascii", 0, 6);
  if (magic !== "GIF87a" && magic !== "GIF89a") return null;
  const packed = buf.readUInt8(10);
  return {
    format: "GIF",
    width: buf.readUInt16LE(6),
    height: buf.readUInt16LE(8),
    bitDepth: (packed & 7) + 1,
    colorName: "indexed",
    channels: 1,
    // Any GIF can carry a transparent palette index; the honest header-level
    // answer is "maybe", and the viewer settles it from the decoded pixels.
    alpha: magic === "GIF89a",
    animated: buf.indexOf("NETSCAPE2.0", 0, "ascii") !== -1,
  };
}

/** BMP: the DIB header, which is the only part anyone ever needs. */
function inspectBmp(buf) {
  if (buf.length < 30 || buf.toString("ascii", 0, 2) !== "BM") return null;
  const bpp = buf.readUInt16LE(28);
  return {
    format: "BMP",
    width: Math.abs(buf.readInt32LE(18)),
    height: Math.abs(buf.readInt32LE(22)),
    bitDepth: bpp >= 24 ? 8 : bpp,
    colorName: bpp + "-bit",
    channels: bpp >= 32 ? 4 : bpp >= 24 ? 3 : 1,
    alpha: bpp === 32,
    animated: false,
    uncompressed: buf.readUInt32LE(30) === 0,
  };
}

async function inspectImage(filePath, fileSize) {
  const ext = path.extname(filePath).toLowerCase();
  const fh = await fsp.open(filePath, "r");
  try {
    // 256 KB: a JPEG's start-of-frame can sit behind an EXIF thumbnail and a
    // full ICC profile, and each of those segments can be 64 KB on its own.
    const buf = Buffer.alloc(Math.min(262144, fileSize));
    await fh.read(buf, 0, buf.length, 0);

    let info = null;
    if (ext === ".png") info = inspectPng(buf);
    else if (ext === ".jpg" || ext === ".jpeg") info = inspectJpeg(buf);
    else if (ext === ".webp") info = inspectWebp(buf);
    else if (ext === ".gif") info = inspectGif(buf);
    else if (ext === ".bmp") info = inspectBmp(buf);
    if (!info || !info.width || !info.height) return null;

    const px = info.width * info.height;
    info.pixels = px;
    info.megapixels = px / 1e6;
    info.aspect = info.width / info.height;
    info.pot = isPowerOfTwo(info.width) && isPowerOfTwo(info.height);
    info.blockAligned = info.width % 4 === 0 && info.height % 4 === 0;
    info.square = info.width === info.height;
    // What it costs on the GPU, which is the number that actually matters on a
    // texture budget: uncompressed RGBA, and the same again with a mip chain
    // (the chain converges on 1/3 extra).
    info.vramBytes = px * 4;
    info.vramMipBytes = Math.round(px * 4 * 1.3333);
    info.bytesPerPixel = fileSize / px;
    info.warnings = buildImageWarnings(info, fileSize);
    return info;
  } finally {
    await fh.close();
  }
}

function isPowerOfTwo(n) {
  return n > 0 && (n & (n - 1)) === 0;
}

/**
 * The texture import checklist.
 *
 * Ordered the same way the mesh one is -- what will break first, then what
 * will cost you memory, then what is merely worth knowing. Every rule here is
 * something a game engine importer does differently depending on the answer.
 */
function buildImageWarnings(info, fileSize) {
  const w = [];
  const push = (level, text) => w.push({ level, text });
  const dims = info.width + "x" + info.height;

  if (!info.pot) {
    push(
      info.blockAligned ? "info" : "warn",
      "Non-power-of-two (" + dims + ") - no mipmaps and no block compression in Unity unless it rescales"
    );
  }
  if (!info.blockAligned) {
    push("warn", "Not a multiple of 4 (" + dims + ") - DXT/BC compression cannot be used, it will import uncompressed");
  }
  if (info.width > 4096 || info.height > 4096) {
    push("warn", "Very large (" + dims + ") - most import presets cap at 2048, so this will be downscaled");
  }
  if (info.width < 16 || info.height < 16) {
    push("info", "Tiny (" + dims + ") - consider packing it into an atlas");
  }
  if (info.interlaced) {
    push("warn", "Interlaced PNG - bigger file, slower decode, no benefit for a texture");
  }
  if (info.bitDepth > 8) {
    push("info", info.bitDepth + " bits per channel - imported at 8, so most of the file is discarded");
  }
  if (info.colorName === "CMYK") {
    push("err", "CMYK JPEG - colours will import wrong; re-save as RGB");
  }
  if (info.animated) {
    push("info", "Animated - an engine importer takes the first frame only");
  }
  if (info.progressive) {
    push("info", "Progressive JPEG - decodes slower; baseline is the safer choice for assets");
  }
  if (info.format === "JPEG") {
    push("info", "JPEG is lossy and has no alpha - use PNG for masks, normals and anything with transparency");
  }
  if (info.format === "BMP" && info.uncompressed) {
    push("info", "Uncompressed BMP - PNG stores the same pixels in a fraction of the space");
  }
  if (fileSize > 8 * 1024 * 1024) {
    push("info", "Large file (" + (fileSize / 1048576).toFixed(1) + " MB) on disk");
  }

  const order = { err: 0, warn: 1, info: 2 };
  w.sort((a, b) => order[a.level] - order[b.level]);
  return w;
}

// -- Public entry point ------------------------------------------------------

function kindFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (MESH_EXTS.includes(ext)) return "mesh";
  if (AUDIO_EXTS.includes(ext)) return "audio";
  if (IMAGE_EXTS.includes(ext)) return "image";
  if (FONT_EXTS.includes(ext)) return "font";
  return null;
}

async function inspectAsset(filePath, stat) {
  const kind = kindFor(filePath);
  const base = {
    path: filePath,
    name: path.basename(filePath),
    ext: path.extname(filePath).toLowerCase(),
    kind,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    // Dot-prefixed files are hidden by Explorer but are perfectly valid
    // assets -- every mesh in the bundled samples folder is one, so they are
    // surfaced with a marker rather than skipped.
    hidden: path.basename(filePath).startsWith("."),
  };

  try {
    if (kind === "mesh") {
      if (GLTF_EXTS.includes(base.ext)) {
        const { json } = await readGltfJson(filePath);
        return Object.assign(base, { ok: true, mesh: inspectGltfDoc(json) });
      }
      const mesh = base.ext === ".obj"
        ? await inspectObjFile(filePath, stat.size)
        : await inspectFbxFile(filePath, stat.size);
      if (!mesh) {
        return Object.assign(base, {
          ok: false,
          error: "unrecognised " + base.ext.replace(".", "").toUpperCase() + " file",
          warnings: [{ level: "err", text: "Does not parse as " + base.ext.slice(1).toUpperCase() + " - renamed or truncated file?" }],
        });
      }
      return Object.assign(base, { ok: true, mesh });
    }
    if (kind === "audio") {
      return Object.assign(base, { ok: true, audio: await inspectAudio(filePath, stat.size) });
    }
    if (kind === "image") {
      const image = await inspectImage(filePath, stat.size);
      // A header that will not parse is a real finding for a texture -- it is
      // usually a renamed file or a truncated download -- so say so rather
      // than listing a row with blank dimensions.
      if (!image) {
        return Object.assign(base, {
          ok: false,
          error: "unrecognised " + base.ext.replace(".", "").toUpperCase() + " header",
          warnings: [{ level: "err", text: "Header does not parse - renamed or truncated file?" }],
        });
      }
      return Object.assign(base, { ok: true, image });
    }
    if (kind === "font") {
      const font = await fontFormat.scan(filePath, stat.size);
      if (!font) {
        return Object.assign(base, {
          ok: false,
          error: "unrecognised " + base.ext.replace(".", "").toUpperCase() + " header",
          warnings: [{ level: "err", text: "Not a font file - renamed or truncated?" }],
        });
      }
      return Object.assign(base, { ok: true, font });
    }
  } catch (err) {
    return Object.assign(base, {
      ok: false,
      error: err.message,
      warnings: [{ level: "err", text: "Unreadable: " + err.message }],
    });
  }

  return Object.assign(base, { ok: true });
}

// -- Folder scan (shared by main.js and asset-report.js) ----------------------

// Directories that are never worth walking into when scanning an asset tree.
const SKIP_DIRS = new Set([
  "node_modules", ".git", ".svn", "dist", "build", "Library", "Temp", "obj",
  ".vs", ".idea", "Logs", "UserSettings",
]);

const MAX_DEPTH = 12;
const MAX_FILES = 20000;

async function walk(dir, depth, out) {
  if (depth > MAX_DEPTH || out.length >= MAX_FILES) return;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (_) {
    return; // unreadable folder (permissions, junction loop) -- skip quietly
  }
  for (const entry of entries) {
    if (out.length >= MAX_FILES) return;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await walk(full, depth + 1, out);
    } else if (entry.isFile() && kindFor(full)) {
      out.push(full);
    }
  }
}

/**
 * Inspect with a small concurrency pool -- header reads are IO bound.
 * `inspect(file, stat)` defaults to inspectAsset; the CLI passes its own
 * so OBJ/FBX rows carry the measured geometry.
 */
async function inspectAll(files, inspect = inspectAsset) {
  const results = new Array(files.length);
  let cursor = 0;
  const workers = new Array(Math.min(8, files.length || 1)).fill(0).map(async () => {
    for (;;) {
      const i = cursor++;
      if (i >= files.length) return;
      try {
        const stat = await fsp.stat(files[i]);
        results[i] = await inspect(files[i], stat);
      } catch (err) {
        results[i] = {
          path: files[i],
          name: path.basename(files[i]),
          kind: kindFor(files[i]),
          ok: false,
          error: err.message,
        };
      }
    }
  });
  await Promise.all(workers);
  return results.filter(Boolean);
}

module.exports = {
  inspectAsset,
  inspectAll,
  walk,
  SKIP_DIRS,
  MAX_DEPTH,
  MAX_FILES,
  gltfNodeTree,
  eulerZXY,
  quatToRows,
  inspectGltfDoc,
  inspectImage,
  readGltfJson,
  kindFor,
  fmtLen,
  // Shared with glb-export.js so the exporter bakes transforms with exactly
  // the same maths the inspector measured them with.
  mat4Identity,
  mat4Multiply,
  mat4FromTRS,
  transformPoint,
  nodeLocalMatrix,
  MESH_EXTS,
  GLTF_EXTS,
  AUDIO_EXTS,
  IMAGE_EXTS,
  FONT_EXTS,
};
