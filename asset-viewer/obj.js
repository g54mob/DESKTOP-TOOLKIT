/**
 * obj.js -- Wavefront OBJ (and the MTL beside it), read for inspection and
 * for display.
 *
 * WHY NOT BABYLON'S OBJ LOADER
 *
 * Two reasons, both about being truthful rather than about capability:
 *
 *   1. The viewport is LEFT-handed and the glTF loader mirrors its content
 *      under __root__ so that what you see is what Unity will show (see the
 *      note at the top of viewer.js). Babylon's OBJ loader does no such
 *      conversion, so the same asset as .glb and as .obj would appear
 *      mirrored against each other in this app -- and one of the two would be
 *      lying about which way the part faces.
 *   2. Materials live in a SEPARATE file named inside the OBJ. The renderer is
 *      never given a filesystem, and assets load from bytes rather than a
 *      URL, so a loader running in the renderer cannot resolve `mtllib` at
 *      all. Here, in the main process, the MTL is simply read from beside the
 *      OBJ (after the same inside-the-open-folder check every other read
 *      goes through).
 *
 * The parser handles what OBJ files in the wild actually contain: v/vn/vt,
 * faces of any size (fan-triangulated), 1-based and negative indices, missing
 * normals or UVs, o/g grouping, usemtl runs, and mtllib. Free-form geometry
 * (curv/surf/parm) is skipped -- nothing exports it and no engine imports it.
 */

const fsp = require("fs/promises");
const path = require("path");

// The scan counts the whole file, which is a byte walk, but it only measures
// the bounding box on files small enough for it to be free. Above this the
// dimensions arrive when the asset is opened, the way FBX triangle counts do.
const SCAN_BBOX_MAX_BYTES = 12 * 1024 * 1024;
const MAX_TRIANGLES = 4000000;

// ---------------------------------------------------------------------------
// Number and token scanning
//
// parseFloat on a split() of a 100 MB OBJ allocates a string per number and a
// garbage array per line. These walk the buffer instead, which is what makes
// scanning a folder of OBJs feel instant.
// ---------------------------------------------------------------------------

function isNewline(c) {
  return c === 10 || c === 13;
}

function isBlank(c) {
  return c === 32 || c === 9;
}

/** Parse a float starting at `at`, returning the value and where it ended. */
function readFloat(buf, at, end) {
  let i = at;
  while (i < end && isBlank(buf[i])) i++;
  const start = i;
  while (i < end && !isBlank(buf[i]) && !isNewline(buf[i])) i++;
  if (i === start) return { value: NaN, next: i };
  return { value: Number(buf.toString("latin1", start, i)), next: i };
}

// ---------------------------------------------------------------------------
// scan(): counts, and the bounding box when it is cheap
// ---------------------------------------------------------------------------

function scan(buf) {
  const end = buf.length;
  const wantBbox = end <= SCAN_BBOX_MAX_BYTES;
  let vertices = 0;
  let normals = 0;
  let uvs = 0;
  let faces = 0;
  let triangles = 0;
  let ngons = 0;
  let quads = 0;
  const groups = new Set();
  const materials = new Set();
  let mtllib = null;
  let freeform = false;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];

  let i = 0;
  while (i < end) {
    // Start of a line: dispatch on the keyword, then skip to the next line.
    while (i < end && isBlank(buf[i])) i++;
    const c0 = buf[i];
    const c1 = i + 1 < end ? buf[i + 1] : 0;

    if (c0 === 118 && isBlank(c1)) {                       // "v "
      vertices++;
      if (wantBbox) {
        let at = i + 1;
        for (let k = 0; k < 3; k++) {
          const r = readFloat(buf, at, end);
          at = r.next;
          if (!Number.isNaN(r.value)) {
            if (r.value < min[k]) min[k] = r.value;
            if (r.value > max[k]) max[k] = r.value;
          }
        }
      }
    } else if (c0 === 118 && c1 === 110) {                 // "vn"
      normals++;
    } else if (c0 === 118 && c1 === 116) {                 // "vt"
      uvs++;
    } else if (c0 === 102 && isBlank(c1)) {                // "f "
      faces++;
      // Count the vertex references on the line: corners - 2 triangles.
      let corners = 0;
      let at = i + 1;
      while (at < end && !isNewline(buf[at])) {
        while (at < end && isBlank(buf[at])) at++;
        if (at >= end || isNewline(buf[at])) break;
        corners++;
        while (at < end && !isBlank(buf[at]) && !isNewline(buf[at])) at++;
      }
      if (corners >= 3) {
        triangles += corners - 2;
        if (corners === 4) quads++;
        else if (corners > 4) ngons++;
      }
    } else if ((c0 === 111 || c0 === 103) && isBlank(c1)) { // "o " / "g "
      const from = i + 2;
      let at = from;
      while (at < end && !isNewline(buf[at])) at++;
      groups.add(buf.toString("utf8", from, at).trim());
    } else if (c0 === 117 && buf.toString("latin1", i, i + 6) === "usemtl") {
      let at = i + 6;
      while (at < end && isBlank(buf[at])) at++;
      const from = at;
      while (at < end && !isNewline(buf[at])) at++;
      materials.add(buf.toString("utf8", from, at).trim());
    } else if (c0 === 109 && buf.toString("latin1", i, i + 6) === "mtllib") {
      let at = i + 6;
      while (at < end && isBlank(buf[at])) at++;
      const from = at;
      while (at < end && !isNewline(buf[at])) at++;
      mtllib = buf.toString("utf8", from, at).trim();
    } else if (c0 === 99 || c0 === 115 || c0 === 112) {
      const word = buf.toString("latin1", i, i + 5);
      if (/^(curv|surf|parm|trim|hole)/.test(word)) freeform = true;
    }

    while (i < end && !isNewline(buf[i])) i++;
    while (i < end && isNewline(buf[i])) i++;
  }

  const haveBox = wantBbox && min[0] !== Infinity;
  const size = haveBox ? [max[0] - min[0], max[1] - min[1], max[2] - min[2]] : null;
  const center = haveBox
    ? [(max[0] + min[0]) / 2, (max[1] + min[1]) / 2, (max[2] + min[2]) / 2]
    : null;

  return {
    format: "OBJ",
    vertices,
    normals,
    uvs,
    faces,
    triangles,
    quads,
    ngons,
    freeform,
    groups: groups.size,
    materialNames: Array.from(materials),
    mtllib,
    bboxMin: haveBox ? min : null,
    bboxMax: haveBox ? max : null,
    size,
    center,
    measured: haveBox,
  };
}

// ---------------------------------------------------------------------------
// read(): geometry, grouped by material run
// ---------------------------------------------------------------------------

/**
 * Faces are de-indexed into one vertex per corner.
 *
 * An OBJ face references position, UV and normal with three INDEPENDENT
 * indices, so the same position appears with different normals at a hard edge.
 * Welding on the position index alone would smooth every crease in the file;
 * one vertex per corner keeps the shading the exporter intended.
 */
function parse(buf, mtl) {
  const end = buf.length;
  const px = [];
  const py = [];
  const pz = [];
  const nx = [];
  const ny = [];
  const nz = [];
  const tu = [];
  const tv = [];

  // One part per (group, material) run, because that is how an OBJ addresses
  // its surfaces and how the viewer's per-mesh colouring expects to find them.
  const parts = [];
  let current = null;
  let groupName = "";
  let materialName = "";
  let triangles = 0;
  let ngons = 0;
  let missingNormals = false;
  let missingUvs = false;

  const startPart = () => {
    const name = (groupName || "mesh") + (materialName ? " [" + materialName + "]" : "");
    current = {
      name,
      material: materialName,
      positions: [],
      normals: [],
      uvs: [],
      triangles: 0,
    };
    parts.push(current);
  };

  const corner = [];
  let i = 0;
  while (i < end) {
    while (i < end && isBlank(buf[i])) i++;
    const c0 = buf[i];
    const c1 = i + 1 < end ? buf[i + 1] : 0;

    if (c0 === 118 && isBlank(c1)) {                        // v
      let at = i + 1;
      const x = readFloat(buf, at, end); at = x.next;
      const y = readFloat(buf, at, end); at = y.next;
      const z = readFloat(buf, at, end);
      px.push(x.value || 0);
      py.push(y.value || 0);
      pz.push(z.value || 0);
    } else if (c0 === 118 && c1 === 110) {                  // vn
      let at = i + 2;
      const x = readFloat(buf, at, end); at = x.next;
      const y = readFloat(buf, at, end); at = y.next;
      const z = readFloat(buf, at, end);
      nx.push(x.value || 0);
      ny.push(y.value || 0);
      nz.push(z.value || 0);
    } else if (c0 === 118 && c1 === 116) {                  // vt
      let at = i + 2;
      const u = readFloat(buf, at, end); at = u.next;
      const v = readFloat(buf, at, end);
      tu.push(u.value || 0);
      tv.push(Number.isNaN(v.value) ? 0 : v.value);
    } else if (c0 === 102 && isBlank(c1)) {                 // f
      if (!current) startPart();
      corner.length = 0;
      let at = i + 1;
      while (at < end && !isNewline(buf[at])) {
        while (at < end && isBlank(buf[at])) at++;
        if (at >= end || isNewline(buf[at])) break;
        const from = at;
        while (at < end && !isBlank(buf[at]) && !isNewline(buf[at])) at++;
        corner.push(parseFaceRef(buf, from, at, px.length, tu.length, nx.length));
      }
      if (corner.length >= 3) {
        triangles += corner.length - 2;
        if (corner.length > 4) ngons++;
        if (triangles > MAX_TRIANGLES) {
          throw new Error("OBJ is too heavy to display (" + triangles.toLocaleString() + "+ triangles)");
        }
        for (let k = 1; k + 1 < corner.length; k++) {
          for (const ref of [corner[0], corner[k], corner[k + 1]]) {
            current.positions.push(px[ref.v] || 0, py[ref.v] || 0, pz[ref.v] || 0);
            if (ref.n >= 0 && ref.n < nx.length) {
              current.normals.push(nx[ref.n], ny[ref.n], nz[ref.n]);
            } else {
              missingNormals = true;
              current.normals.push(0, 0, 0);
            }
            if (ref.t >= 0 && ref.t < tu.length) {
              // OBJ counts V from the bottom, the renderer from the top.
              current.uvs.push(tu[ref.t], 1 - tv[ref.t]);
            } else {
              missingUvs = true;
              current.uvs.push(0, 0);
            }
          }
          current.triangles++;
        }
      }
    } else if ((c0 === 111 || c0 === 103) && isBlank(c1)) {  // o / g
      const from = i + 2;
      let at = from;
      while (at < end && !isNewline(buf[at])) at++;
      groupName = buf.toString("utf8", from, at).trim();
      current = null;
    } else if (c0 === 117 && buf.toString("latin1", i, i + 6) === "usemtl") {
      let at = i + 6;
      while (at < end && isBlank(buf[at])) at++;
      const from = at;
      while (at < end && !isNewline(buf[at])) at++;
      materialName = buf.toString("utf8", from, at).trim();
      current = null;
    }

    while (i < end && !isNewline(buf[i])) i++;
    while (i < end && isNewline(buf[i])) i++;
  }

  const out = [];
  for (const part of parts) {
    if (!part.triangles) continue;
    const mat = mtl && mtl[part.material];
    out.push({
      name: part.name,
      material: mat ? { name: part.material, color: mat.diffuse } : null,
      positions: new Float32Array(part.positions),
      // A file with no vn at all gets its normals computed by the viewer;
      // a partial one gets zeroes only where the exporter left them out.
      normals: missingNormals && !nx.length ? null : new Float32Array(part.normals),
      uvs: missingUvs && !tu.length ? null : new Float32Array(part.uvs),
      vertexCount: part.triangles * 3,
      triangles: part.triangles,
    });
  }

  if (!out.length) throw new Error("OBJ contains no faces");

  return {
    format: "OBJ",
    parts: out,
    triangles,
    ngons,
    hasNormals: nx.length > 0,
    hasUvs: tu.length > 0,
    missingNormals,
    missingUvs,
    vertexCount: px.length,
  };
}

/** "12/7/3", "12//3", "12", "-1/-1" -- all legal, all mean the same shape. */
function parseFaceRef(buf, from, to, vCount, tCount, nCount) {
  let field = 0;
  const out = [0, 0, 0];
  let start = from;
  for (let i = from; i <= to; i++) {
    if (i === to || buf[i] === 47) {                 // "/"
      if (i > start) out[field] = parseInt(buf.toString("latin1", start, i), 10) || 0;
      field++;
      start = i + 1;
      if (field > 2) break;
    }
  }
  // Negative indices count back from the end of the list declared so far.
  const resolve = (value, count) => {
    if (!value) return -1;
    return value > 0 ? value - 1 : count + value;
  };
  return {
    v: resolve(out[0], vCount),
    t: resolve(out[1], tCount),
    n: resolve(out[2], nCount),
  };
}

// ---------------------------------------------------------------------------
// MTL
// ---------------------------------------------------------------------------

/** Diffuse colour and name per material; everything else needs textures. */
function parseMtl(text) {
  const out = {};
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line[0] === "#") continue;
    const space = line.search(/\s/);
    const key = space === -1 ? line : line.slice(0, space);
    const rest = space === -1 ? "" : line.slice(space + 1).trim();
    if (key === "newmtl") {
      current = rest;
      out[current] = { diffuse: [0.8, 0.8, 0.8], name: current };
    } else if (!current) {
      continue;
    } else if (key === "Kd") {
      const parts = rest.split(/\s+/).map(Number);
      if (parts.length >= 3 && parts.every((v) => !Number.isNaN(v))) out[current].diffuse = parts.slice(0, 3);
    } else if (key === "map_Kd") {
      out[current].texture = rest;
    } else if (key === "d" || key === "Tr") {
      const v = Number(rest);
      if (!Number.isNaN(v)) out[current].opacity = key === "d" ? v : 1 - v;
    }
  }
  return out;
}

/**
 * Read the OBJ and, if it names one, the MTL beside it.
 *
 * `allow` is the caller's path guard: the MTL is a second file chosen by the
 * CONTENTS of the first, so main.js decides whether that path may be read
 * rather than this module deciding for it.
 */
async function read(filePath, allow) {
  const buf = await fsp.readFile(filePath);
  const summary = scan(buf);
  let mtl = null;
  if (summary.mtllib) {
    const mtlPath = path.resolve(path.dirname(filePath), summary.mtllib);
    if (!allow || allow(mtlPath)) {
      try {
        mtl = parseMtl(await fsp.readFile(mtlPath, "utf8"));
      } catch (_) {
        mtl = null;                  // named but missing: the classic OBJ sin
      }
    }
  }
  const geometry = parse(buf, mtl);
  geometry.mtllib = summary.mtllib;
  geometry.mtlFound = !!mtl;
  geometry.materialNames = summary.materialNames;
  return geometry;
}

module.exports = { scan, parse, parseMtl, read, MAX_TRIANGLES, SCAN_BBOX_MAX_BYTES };
