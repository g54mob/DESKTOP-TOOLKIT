/**
 * fbx.js -- a reader for Autodesk FBX: enough of it to inspect and to draw.
 *
 * WHY THIS FILE EXISTS
 *
 * Babylon has no FBX loader and never will -- FBX is a proprietary format with
 * no public specification. But FBX is what actually comes out of Maya, Max and
 * Blender into a Unity project, so an asset viewer for game-dev source assets
 * that cannot open one is missing the format its users have most of. The
 * binary container is well understood from public implementations (the
 * Blender and three.js readers), and the subset a VIEWER needs -- meshes,
 * their transforms, units and axis -- is a small part of it.
 *
 * WHAT IS SUPPORTED
 *
 *   - Binary FBX 7.x (7100 .. 7700), both the 32-bit and the 64-bit (>= 7500)
 *     record layouts.
 *   - Mesh geometry: vertices, polygons of any size (fan-triangulated),
 *     per-vertex or per-polygon-vertex normals and UVs, Direct and
 *     IndexToDirect references.
 *   - Node transforms including the pivot/offset/pre-rotation chain, baked
 *     into the vertices so the viewer gets plain world-space geometry.
 *   - Units (UnitScaleFactor) and up-axis, converted to the metres-and-Y-up
 *     the rest of the app measures in, and REPORTED rather than silently
 *     applied.
 *   - Materials: name and diffuse colour, which is all a solid-mode viewer
 *     can honestly show.
 *
 *   - ASCII FBX, through a tokeniser that produces the SAME record tree as the
 *     binary reader, so everything downstream is written once. This was going
 *     to be "detected and refused" on the grounds that every DCC exports
 *     binary -- then both real-world files reached for as test data turned out
 *     to be ASCII, which is what that assumption was worth.
 *
 * WHAT IS DELIBERATELY NOT
 *
 *   - Skinning, animation, cameras, lights, NURBS, embedded textures. The
 *     scan counts them so the HUD can say they are there and will be ignored.
 *
 * SCANNING vs READING
 *
 * `scan()` walks the record tree WITHOUT decompressing vertex data -- an array
 * property announces its length in its header, so a vertex count is free. Only
 * the polygon index arrays are inflated (and only within a byte budget),
 * because an exact triangle count is the number the library grid is judged on.
 * `read()` is the one that decompresses everything, and it only ever runs for
 * the single asset you clicked.
 */

const zlib = require("zlib");

const MAGIC = "Kaydara FBX Binary  ";
// Inflating polygon indices during a folder scan buys an exact triangle count
// for a few milliseconds per file. Past this much compressed data in one file,
// the count is estimated instead and flagged as such.
const SCAN_INFLATE_BUDGET = 8 * 1024 * 1024;
// A de-indexed draw list above this is more than the viewport can usefully
// show, and enough memory to take the renderer down.
const MAX_TRIANGLES = 4000000;

// ---------------------------------------------------------------------------
// Container: the record tree
// ---------------------------------------------------------------------------

function isBinaryFbx(buf) {
  return buf.length > 27 && buf.toString("binary", 0, MAGIC.length) === MAGIC;
}

/** ASCII FBX still declares itself, in a comment header we can read. */
function asciiFbxInfo(buf) {
  const head = buf.toString("utf8", 0, Math.min(buf.length, 4096));
  if (!/FBX\s*\d|FBXHeaderExtension/i.test(head)) return null;
  const version = /FBXVersion:\s*(\d+)/i.exec(head);
  const creator = /Creator:\s*"([^"]*)"/i.exec(head);
  return {
    ascii: true,
    version: version ? parseInt(version[1], 10) : 0,
    creator: creator ? creator[1] : "unknown",
  };
}

/**
 * One record: name, its property list, and its children.
 *
 * `props` holds decoded values; an array property that the caller asked to
 * skip is left as { skipped: true, length } so a count is still available.
 */
function parseRecords(buf, opts) {
  const version = buf.readUInt32LE(23);
  const wide = version >= 7500;           // 64-bit offsets from 7.5 onwards
  const wantArray = (opts && opts.wantArray) || (() => true);
  const budget = { left: (opts && opts.inflateBudget) !== undefined
    ? opts.inflateBudget : Infinity };

  const readOffset = (pos) => (wide ? Number(buf.readBigUInt64LE(pos)) : buf.readUInt32LE(pos));
  const offsetSize = wide ? 8 : 4;
  const nullRecordLen = wide ? 25 : 13;

  function readProperty(cursor, nodeName) {
    const type = String.fromCharCode(buf[cursor.pos++]);
    switch (type) {
      case "Y": { const v = buf.readInt16LE(cursor.pos); cursor.pos += 2; return v; }
      case "C": { const v = buf[cursor.pos] !== 0; cursor.pos += 1; return v; }
      case "I": { const v = buf.readInt32LE(cursor.pos); cursor.pos += 4; return v; }
      case "F": { const v = buf.readFloatLE(cursor.pos); cursor.pos += 4; return v; }
      case "D": { const v = buf.readDoubleLE(cursor.pos); cursor.pos += 8; return v; }
      case "L": { const v = Number(buf.readBigInt64LE(cursor.pos)); cursor.pos += 8; return v; }
      case "S":
      case "R": {
        const len = buf.readUInt32LE(cursor.pos);
        cursor.pos += 4;
        const value = type === "S"
          ? buf.toString("utf8", cursor.pos, cursor.pos + len)
          : buf.subarray(cursor.pos, cursor.pos + len);
        cursor.pos += len;
        return value;
      }
      case "f": case "d": case "l": case "i": case "b":
        return readArray(cursor, type, nodeName);
      default:
        throw new Error("unknown FBX property type '" + type + "'");
    }
  }

  function readArray(cursor, type, nodeName) {
    const length = buf.readUInt32LE(cursor.pos);
    const encoding = buf.readUInt32LE(cursor.pos + 4);
    const compressed = buf.readUInt32LE(cursor.pos + 8);
    cursor.pos += 12;
    const start = cursor.pos;
    const stride = { f: 4, d: 8, l: 8, i: 4, b: 1 }[type];
    const rawLen = encoding === 0 ? length * stride : compressed;
    cursor.pos += rawLen;

    if (!wantArray(nodeName, length, compressed)) {
      return { skipped: true, length, encoding };
    }
    if (encoding === 1 && compressed > budget.left) {
      return { skipped: true, length, encoding, overBudget: true };
    }

    let bytes = buf.subarray(start, start + rawLen);
    if (encoding === 1) {
      budget.left -= compressed;
      bytes = zlib.inflateSync(bytes);
    }
    // The payload is not guaranteed to be aligned inside the file buffer, so
    // it is copied before being viewed as a typed array.
    const copy = Buffer.from(bytes);
    const ab = copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength);
    switch (type) {
      case "f": return new Float32Array(ab, 0, length);
      case "d": return new Float64Array(ab, 0, length);
      case "i": return new Int32Array(ab, 0, length);
      case "b": return new Uint8Array(ab, 0, length);
      case "l": {
        const big = new BigInt64Array(ab, 0, length);
        const out = new Float64Array(length);
        for (let i = 0; i < length; i++) out[i] = Number(big[i]);
        return out;
      }
      default: return null;
    }
  }

  function readNode(cursor) {
    const endOffset = readOffset(cursor.pos);
    if (endOffset === 0) return null;            // the list terminator
    const numProps = readOffset(cursor.pos + offsetSize);
    const propListLen = readOffset(cursor.pos + offsetSize * 2);
    const nameLen = buf[cursor.pos + offsetSize * 3];
    let p = cursor.pos + offsetSize * 3 + 1;
    const name = buf.toString("utf8", p, p + nameLen);
    p += nameLen;

    const inner = { pos: p };
    const props = [];
    for (let i = 0; i < numProps; i++) props.push(readProperty(inner, name));
    // Trust the declared property-list length over the cursor: a property type
    // this reader does not know would otherwise desynchronise the whole file.
    inner.pos = p + propListLen;

    const children = [];
    while (inner.pos < endOffset - nullRecordLen + 1) {
      const child = readNode(inner);
      if (!child) break;
      children.push(child);
    }

    cursor.pos = endOffset;
    return { name, props, children };
  }

  const cursor = { pos: 27 };
  const roots = [];
  while (cursor.pos < buf.length - nullRecordLen) {
    const node = readNode(cursor);
    if (!node) break;
    roots.push(node);
  }
  return { version, roots };
}

// ---------------------------------------------------------------------------
// The same tree, from the ASCII form
// ---------------------------------------------------------------------------

/**
 * ASCII FBX is a plain nested block format:
 *
 *   Geometry: 1402812, "Geometry::pCube1", "Mesh" {
 *       Vertices: *24 {
 *           a: -1,-1,1,1,-1,1, ...
 *       }
 *   }
 *
 * The tokeniser emits { name, props, children } records identical to the
 * binary reader's, so scan() and read() never learn which form they came
 * from. Arrays become Float64Array whatever they hold: indices are whole
 * numbers either way, and one array type keeps the consumers simple.
 */
function parseAscii(text) {
  let i = 0;
  const n = text.length;

  const isSpace = (c) => c === 32 || c === 9 || c === 13 || c === 10;

  function skipBlanks(stopAtNewline) {
    for (;;) {
      while (i < n) {
        const c = text.charCodeAt(i);
        if (c === 10 && stopAtNewline) return;
        if (!isSpace(c)) break;
        i++;
      }
      if (i < n && text[i] === ";") {           // comment to end of line
        while (i < n && text.charCodeAt(i) !== 10) i++;
        continue;
      }
      return;
    }
  }

  function readString() {
    i++;                                        // opening quote
    const start = i;
    while (i < n && text[i] !== '"') i++;
    const s = text.slice(start, i);
    i++;                                        // closing quote
    return s;
  }

  /** `*count { a: v,v,v }` -- the count in the header sizes the buffer. */
  function readArray() {
    i++;                                        // the star
    const start = i;
    while (i < n && text[i] !== "{" && !isSpace(text.charCodeAt(i))) i++;
    const count = parseInt(text.slice(start, i), 10) || 0;
    skipBlanks(false);
    const out = new Float64Array(count);
    if (text[i] !== "{") return out;
    i++;
    let written = 0;
    // Everything up to the closing brace is "a:" followed by numbers.
    while (i < n && text[i] !== "}") {
      const c = text.charCodeAt(i);
      if ((c >= 48 && c <= 57) || c === 45 || c === 46) {
        const from = i;
        i++;
        while (i < n) {
          const d = text.charCodeAt(i);
          if ((d >= 48 && d <= 57) || d === 46 || d === 45 || d === 43 || d === 101 || d === 69) i++;
          else break;
        }
        if (written < count) out[written++] = parseFloat(text.slice(from, i));
      } else {
        i++;
      }
    }
    i++;                                        // closing brace
    return written === count ? out : out.subarray(0, written);
  }

  function readBareValue() {
    const start = i;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 44 || c === 10 || c === 123 || c === 125) break;   // , \n { }
      i++;
    }
    const raw = text.slice(start, i).trim();
    if (raw === "") return null;
    const num = Number(raw);
    return Number.isNaN(num) ? raw : num;
  }

  function parseNodeList(depth) {
    const out = [];
    for (;;) {
      skipBlanks(false);
      if (i >= n) return out;
      if (text[i] === "}") {
        i++;
        return out;
      }
      const nameStart = i;
      while (i < n && text[i] !== ":" && text.charCodeAt(i) !== 10) i++;
      if (i >= n) return out;
      if (text[i] !== ":") {                    // stray line, skip it
        while (i < n && text.charCodeAt(i) !== 10) i++;
        continue;
      }
      const name = text.slice(nameStart, i).trim();
      i++;                                      // the colon

      const props = [];
      for (;;) {
        skipBlanks(true);
        if (i >= n) break;
        const ch = text[i];
        if (ch === "\n" || ch === "{" || ch === "}") break;
        if (ch === '"') props.push(readString());
        else if (ch === "*") props.push(readArray());
        else {
          const value = readBareValue();
          if (value !== null) props.push(value);
        }
        skipBlanks(true);
        if (text[i] === ",") {
          i++;
          continue;
        }
        break;
      }

      skipBlanks(false);
      let children = [];
      if (text[i] === "{") {
        i++;
        children = depth > 64 ? skipBlock() : parseNodeList(depth + 1);
      }
      out.push({ name, props, children });
    }
  }

  function skipBlock() {
    let depth = 1;
    while (i < n && depth > 0) {
      const c = text[i++];
      if (c === "{") depth++;
      else if (c === "}") depth--;
    }
    return [];
  }

  const roots = parseNodeList(0);
  const tree = { version: 7400, roots, ascii: true };
  const header = root(tree, "FBXHeaderExtension");
  const versionNode = header && child(header, "FBXVersion");
  if (versionNode && typeof versionNode.props[0] === "number") {
    tree.version = versionNode.props[0];
  }
  return tree;
}

/** One entry point for both forms of the same format. */
function parseTree(buf, opts) {
  if (isBinaryFbx(buf)) return parseRecords(buf, opts || {});
  const text = buf.toString("utf8");
  if (!/FBXVersion|FBXHeaderExtension|Objects:/.test(text.slice(0, 8192))) {
    throw new Error("not an FBX file");
  }
  return parseAscii(text);
}

// -- Tree helpers ------------------------------------------------------------

function child(node, name) {
  if (!node) return null;
  for (const c of node.children) if (c.name === name) return c;
  return null;
}

function childrenNamed(node, name) {
  return node ? node.children.filter((c) => c.name === name) : [];
}

function root(tree, name) {
  for (const r of tree.roots) if (r.name === name) return r;
  return null;
}

/** Properties70 is a flat list of P records: [name, type, subtype, flags, ...values]. */
function props70(node) {
  const out = {};
  const holder = child(node, "Properties70");
  if (!holder) return out;
  for (const p of childrenNamed(holder, "P")) {
    const key = p.props[0];
    const values = p.props.slice(4);
    out[key] = values.length === 1 ? values[0] : values;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Maths: FBX transforms, column-major like inspect.js
// ---------------------------------------------------------------------------

function identity() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function multiply(a, b) {
  const out = new Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      out[c * 4 + r] =
        a[r] * b[c * 4] +
        a[4 + r] * b[c * 4 + 1] +
        a[8 + r] * b[c * 4 + 2] +
        a[12 + r] * b[c * 4 + 3];
    }
  }
  return out;
}

function translation(t) {
  const m = identity();
  m[12] = t[0]; m[13] = t[1]; m[14] = t[2];
  return m;
}

function scaling(s) {
  const m = identity();
  m[0] = s[0]; m[5] = s[1]; m[10] = s[2];
  return m;
}

/**
 * Euler degrees to a matrix, XYZ order.
 *
 * XYZ means X is applied first, so with column vectors the product is
 * Rz * Ry * Rx. Other rotation orders exist in the format and are rare enough
 * that the scan raises an INFO rather than this implementing all six.
 */
function rotation(degrees) {
  const [x, y, z] = degrees.map((d) => (d * Math.PI) / 180);
  const cx = Math.cos(x), sx = Math.sin(x);
  const cy = Math.cos(y), sy = Math.sin(y);
  const cz = Math.cos(z), sz = Math.sin(z);
  const rx = [1, 0, 0, 0, 0, cx, sx, 0, 0, -sx, cx, 0, 0, 0, 0, 1];
  const ry = [cy, 0, -sy, 0, 0, 1, 0, 0, sy, 0, cy, 0, 0, 0, 0, 1];
  const rz = [cz, sz, 0, 0, -sz, cz, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  return multiply(multiply(rz, ry), rx);
}

function inverseRotation(m) {
  // Rotation-only inverse is the transpose of the 3x3 block.
  return [
    m[0], m[4], m[8], 0,
    m[1], m[5], m[9], 0,
    m[2], m[6], m[10], 0,
    0, 0, 0, 1,
  ];
}

function vec3(p, key, dflt) {
  const v = p[key];
  if (!Array.isArray(v) || v.length < 3) return dflt;
  return [Number(v[0]) || 0, Number(v[1]) || 0, Number(v[2]) || 0];
}

/**
 * The FBX local transform, pivots and all:
 *
 *   T * Roff * Rp * Rpre * R * Rpost^-1 * Rp^-1 * Soff * Sp * S * Sp^-1
 *
 * Most exporters bake the pivots to zero, in which case this collapses to the
 * familiar T * R * S -- but Maya does not always, and a model placed by its
 * pivot lands somewhere else entirely if the chain is skipped.
 */
function localMatrix(p) {
  const t = vec3(p, "Lcl Translation", [0, 0, 0]);
  const r = vec3(p, "Lcl Rotation", [0, 0, 0]);
  const s = vec3(p, "Lcl Scaling", [1, 1, 1]);
  const roff = vec3(p, "RotationOffset", [0, 0, 0]);
  const rp = vec3(p, "RotationPivot", [0, 0, 0]);
  const rpre = vec3(p, "PreRotation", [0, 0, 0]);
  const rpost = vec3(p, "PostRotation", [0, 0, 0]);
  const soff = vec3(p, "ScalingOffset", [0, 0, 0]);
  const sp = vec3(p, "ScalingPivot", [0, 0, 0]);

  let m = translation(t);
  m = multiply(m, translation(roff));
  m = multiply(m, translation(rp));
  m = multiply(m, rotation(rpre));
  m = multiply(m, rotation(r));
  m = multiply(m, inverseRotation(rotation(rpost)));
  m = multiply(m, translation([-rp[0], -rp[1], -rp[2]]));
  m = multiply(m, translation(soff));
  m = multiply(m, translation(sp));
  m = multiply(m, scaling(s));
  m = multiply(m, translation([-sp[0], -sp[1], -sp[2]]));
  return m;
}

/** Geometric transform: applies to the mesh only, and is never inherited. */
function geometricMatrix(p) {
  const t = vec3(p, "GeometricTranslation", [0, 0, 0]);
  const r = vec3(p, "GeometricRotation", [0, 0, 0]);
  const s = vec3(p, "GeometricScaling", [1, 1, 1]);
  return multiply(multiply(translation(t), rotation(r)), scaling(s));
}

// ---------------------------------------------------------------------------
// Scene graph: objects and their connections
// ---------------------------------------------------------------------------

/** Objects are addressed by a 64-bit id carried in the record's properties. */
function objectId(node) {
  return typeof node.props[0] === "number" ? node.props[0] : null;
}

function objectName(node) {
  const raw = typeof node.props[1] === "string" ? node.props[1] : "";
  // Binary stores "Name\0\x01Class"; ASCII stores "Class::Name". Same field,
  // two encodings, and the name is on a different side of the separator.
  const nul = raw.indexOf("\u0000");
  if (nul !== -1) return raw.slice(0, nul) || node.name;
  const cc = raw.indexOf("::");
  if (cc !== -1) return raw.slice(cc + 2) || node.name;
  return raw || node.name;
}

function buildConnections(tree) {
  const parents = new Map();   // child id -> [parent id]
  const conn = root(tree, "Connections");
  if (!conn) return parents;
  for (const c of childrenNamed(conn, "C")) {
    const kind = c.props[0];
    if (kind !== "OO") continue;            // OP connects properties, not objects
    const from = c.props[1];
    const to = c.props[2];
    if (!parents.has(from)) parents.set(from, []);
    parents.get(from).push(to);
  }
  return parents;
}

function globalSettings(tree) {
  const p = props70(root(tree, "GlobalSettings"));
  const unitScale = Number(p.UnitScaleFactor) || 1;   // centimetres per unit
  const upAxis = p.UpAxis === undefined ? 1 : Number(p.UpAxis);
  const upSign = p.UpAxisSign === undefined ? 1 : Number(p.UpAxisSign);
  return {
    unitScale,
    upAxis,
    upSign,
    // The app measures in metres; FBX counts in centimetres by convention.
    metresPerUnit: unitScale / 100,
    unitName: unitScale === 1 ? "cm" : unitScale === 100 ? "m"
      : unitScale === 2.54 ? "in" : unitScale === 30.48 ? "ft" : unitScale + " cm",
  };
}

function creatorOf(tree) {
  const c = root(tree, "Creator");
  if (c && typeof c.props[0] === "string") return c.props[0];
  const header = root(tree, "FBXHeaderExtension");
  const hc = header && child(header, "Creator");
  return hc && typeof hc.props[0] === "string" ? hc.props[0] : "unknown";
}

// ---------------------------------------------------------------------------
// scan(): structure only, for the library grid
// ---------------------------------------------------------------------------

function scan(buf) {
  const binary = isBinaryFbx(buf);
  if (!binary && !asciiFbxInfo(buf)) return null;

  // Binary: vertex counts come free from the array headers, and only the
  // polygon indices are inflated (within a budget), because an exact triangle
  // count is what the library grid is judged on. ASCII has no such shortcut --
  // the numbers are the file -- so it is tokenised in full.
  let spent = 0;
  const tree = parseTree(buf, {
    inflateBudget: SCAN_INFLATE_BUDGET,
    wantArray: (nodeName, length, compressed) => {
      if (nodeName !== "PolygonVertexIndex") return false;
      spent += compressed;
      return true;
    },
  });

  const objects = root(tree, "Objects");
  const counts = {
    geometries: 0, models: 0, materials: 0, textures: 0, videos: 0,
    deformers: 0, animStacks: 0, poses: 0, nurbs: 0,
  };
  let vertices = 0;
  let polygonVertices = 0;
  let triangles = 0;
  let exactTriangles = true;
  let ngons = 0;
  let hasNormals = false;
  let hasUvs = false;
  let hasColors = false;

  for (const node of (objects ? objects.children : [])) {
    switch (node.name) {
      case "Geometry": {
        const kind = node.props[2];
        if (kind === "NurbsCurve" || kind === "NurbsSurface") {
          counts.nurbs++;
          break;
        }
        counts.geometries++;
        const verts = child(node, "Vertices");
        if (verts && verts.props[0] && verts.props[0].length) {
          vertices += Math.floor(verts.props[0].length / 3);
        }
        const poly = child(node, "PolygonVertexIndex");
        const value = poly && poly.props[0];
        if (value && value.length !== undefined) polygonVertices += value.length;
        if (value && !value.skipped) {
          // A polygon ends on a negative index, so counting the terminators
          // counts the polygons -- and the triangles they fan into.
          let corners = 0;
          for (let i = 0; i < value.length; i++) {
            corners++;
            if (value[i] < 0) {
              triangles += Math.max(0, corners - 2);
              if (corners > 4) ngons++;
              corners = 0;
            }
          }
        } else if (value) {
          exactTriangles = false;
        }
        if (child(node, "LayerElementNormal")) hasNormals = true;
        if (child(node, "LayerElementUV")) hasUvs = true;
        if (child(node, "LayerElementColor")) hasColors = true;
        break;
      }
      case "Model": counts.models++; break;
      case "Material": counts.materials++; break;
      case "Texture": counts.textures++; break;
      case "Video": counts.videos++; break;
      case "Deformer": counts.deformers++; break;
      case "AnimationStack": counts.animStacks++; break;
      case "Pose": counts.poses++; break;
      default: break;
    }
  }

  if (!exactTriangles) {
    // Assume triangles for the estimate and say so; the exact figure arrives
    // when the asset is opened.
    triangles = Math.floor(polygonVertices / 3);
  }

  const settings = globalSettings(tree);
  return {
    format: "FBX",
    binary,
    version: tree.version,
    versionName: (tree.version / 1000).toFixed(1),
    creator: creatorOf(tree),
    counts,
    vertices,
    polygonVertices,
    triangles,
    exactTriangles,
    ngons,
    hasNormals,
    hasUvs,
    hasColors,
    settings,
    inflated: spent,
  };
}

// ---------------------------------------------------------------------------
// read(): the geometry itself
// ---------------------------------------------------------------------------

/** Layer element lookup that honours Direct vs IndexToDirect and the mapping. */
function layerAccessor(layer, valuesName, indexName, stride) {
  if (!layer) return null;
  const valuesNode = child(layer, valuesName);
  const values = valuesNode && valuesNode.props[0];
  if (!values || values.skipped || !values.length) return null;
  const mapping = (child(layer, "MappingInformationType") || {}).props;
  const reference = (child(layer, "ReferenceInformationType") || {}).props;
  const indexNode = child(layer, indexName);
  const indices = indexNode && indexNode.props[0];
  const byIndex = reference && reference[0] === "IndexToDirect" && indices && !indices.skipped;
  const map = mapping ? mapping[0] : "ByPolygonVertex";

  return (polygonVertex, vertexIndex, polygon) => {
    let i;
    if (map === "ByVertice" || map === "ByVertex") i = vertexIndex;
    else if (map === "ByPolygon") i = polygon;
    else if (map === "AllSame") i = 0;
    else i = polygonVertex;
    if (byIndex) i = indices[i];
    const at = i * stride;
    if (at < 0 || at + stride > values.length) return null;
    return values.subarray ? values.subarray(at, at + stride) : null;
  };
}

/**
 * Every mesh in the file, triangulated, transformed into world space and
 * converted to metres and Y-up.
 *
 * Geometry is de-indexed (one vertex per polygon corner) because FBX stores
 * normals and UVs per corner: sharing vertices would mean picking one of the
 * corner's normals and throwing the rest away, which is what turns a hard
 * edge into a smeared one.
 */
function read(buf) {
  const tree = parseTree(buf, {});
  const objects = root(tree, "Objects");
  if (!objects) throw new Error("FBX has no Objects section");

  const settings = globalSettings(tree);
  const parents = buildConnections(tree);

  // Index the objects we care about by id.
  const models = new Map();
  const geometries = new Map();
  const materials = new Map();
  for (const node of objects.children) {
    const id = objectId(node);
    if (id === null) continue;
    if (node.name === "Model") models.set(id, node);
    else if (node.name === "Geometry") geometries.set(id, node);
    else if (node.name === "Material") materials.set(id, node);
  }

  const worldCache = new Map();
  const worldOf = (id, depth) => {
    if (depth > 64) return identity();
    if (worldCache.has(id)) return worldCache.get(id);
    const model = models.get(id);
    if (!model) return identity();
    const local = localMatrix(props70(model));
    const up = (parents.get(id) || []).find((pid) => models.has(pid));
    const world = up === undefined ? local : multiply(worldOf(up, depth + 1), local);
    worldCache.set(id, world);
    return world;
  };

  const scale = settings.metresPerUnit;
  const zUp = settings.upAxis === 2;

  const parts = [];
  let triangles = 0;
  let ngons = 0;

  for (const [geoId, geo] of geometries) {
    const kind = geo.props[2];
    if (kind === "NurbsCurve" || kind === "NurbsSurface") continue;

    const vertsNode = child(geo, "Vertices");
    const polyNode = child(geo, "PolygonVertexIndex");
    const verts = vertsNode && vertsNode.props[0];
    const poly = polyNode && polyNode.props[0];
    if (!verts || !poly || verts.skipped || poly.skipped || !poly.length) continue;

    // The model this geometry hangs off decides where it lands in the world.
    const ownerId = (parents.get(geoId) || []).find((pid) => models.has(pid));
    const owner = ownerId === undefined ? null : models.get(ownerId);
    let matrix = ownerId === undefined ? identity() : worldOf(ownerId, 0);
    if (owner) matrix = multiply(matrix, geometricMatrix(props70(owner)));

    const normalAt = layerAccessor(child(geo, "LayerElementNormal"), "Normals", "NormalsIndex", 3);
    const uvAt = layerAccessor(child(geo, "LayerElementUV"), "UV", "UVIndex", 2);

    // Count the corners first so the buffers are allocated once.
    let corners = 0;
    let triCount = 0;
    for (let i = 0; i < poly.length; i++) {
      corners++;
      if (poly[i] < 0) {
        triCount += Math.max(0, corners - 2);
        if (corners > 4) ngons++;
        corners = 0;
      }
    }
    if (!triCount) continue;
    triangles += triCount;
    if (triangles > MAX_TRIANGLES) {
      throw new Error(
        "FBX is too heavy to display (" + triangles.toLocaleString() +
        "+ triangles after triangulation)"
      );
    }

    const vertexCount = triCount * 3;
    const positions = new Float32Array(vertexCount * 3);
    const normals = normalAt ? new Float32Array(vertexCount * 3) : null;
    const uvs = uvAt ? new Float32Array(vertexCount * 2) : null;
    let out = 0;

    // The inverse-transpose of the 3x3 block, for normals under a non-uniform
    // or mirrored transform. Rebuilt per part, not per vertex.
    const nm = normalMatrix(matrix);

    const polygon = [];
    let polygonIndex = 0;
    let firstCorner = 0;
    for (let i = 0; i < poly.length; i++) {
      const raw = poly[i];
      const last = raw < 0;
      const vi = last ? ~raw : raw;
      polygon.push({ vi, pv: i });
      if (!last) continue;

      // Fan triangulation: correct for any convex polygon, and the only
      // choice available without a full ear-clipping pass on a concave one.
      for (let k = 1; k + 1 < polygon.length; k++) {
        for (const corner of [polygon[0], polygon[k], polygon[k + 1]]) {
          const at = corner.vi * 3;
          const x = verts[at];
          const y = verts[at + 1];
          const z = verts[at + 2];
          const p = applyMatrix(matrix, x, y, z);
          writeVertex(positions, out * 3, p, scale, zUp);

          if (normals) {
            const n = normalAt(corner.pv, corner.vi, polygonIndex);
            const tn = n ? applyMatrix3(nm, n[0], n[1], n[2]) : [0, 1, 0];
            writeNormal(normals, out * 3, tn, zUp);
          }
          if (uvs) {
            const uv = uvAt(corner.pv, corner.vi, polygonIndex);
            uvs[out * 2] = uv ? uv[0] : 0;
            // FBX counts V from the bottom, every renderer here from the top.
            uvs[out * 2 + 1] = uv ? 1 - uv[1] : 0;
          }
          out++;
        }
      }
      polygon.length = 0;
      polygonIndex++;
      firstCorner = i + 1;
    }
    void firstCorner;

    parts.push({
      name: owner ? objectName(owner) : objectName(geo),
      material: materialColorFor(ownerId, parents, materials),
      positions,
      normals,
      uvs,
      vertexCount,
      triangles: triCount,
    });
  }

  if (!parts.length) throw new Error("FBX contains no polygon meshes");

  return {
    format: "FBX",
    binary: !tree.ascii,
    version: tree.version,
    versionName: (tree.version / 1000).toFixed(1),
    creator: creatorOf(tree),
    settings,
    parts,
    triangles,
    ngons,
    converted: {
      // Said out loud so the HUD can report it rather than the user wondering
      // why a 200-unit model measures two metres.
      metresPerUnit: scale,
      unitName: settings.unitName,
      upAxis: zUp ? "Z (converted to Y)" : "Y",
    },
  };
}

function normalMatrix(m) {
  // Inverse-transpose of the upper 3x3, computed from the adjugate so a
  // mirrored or non-uniformly scaled node still lights correctly.
  const a = m[0], b = m[1], c = m[2];
  const d = m[4], e = m[5], f = m[6];
  const g = m[8], h = m[9], i = m[10];
  const A = e * i - f * h, B = f * g - d * i, C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (!det) return [a, b, c, d, e, f, g, h, i];
  const inv = 1 / det;
  // adjugate transposed == inverse transposed * det
  return [
    A * inv, B * inv, C * inv,
    (c * h - b * i) * inv, (a * i - c * g) * inv, (b * g - a * h) * inv,
    (b * f - c * e) * inv, (c * d - a * f) * inv, (a * e - b * d) * inv,
  ];
}

function applyMatrix(m, x, y, z) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

function applyMatrix3(n, x, y, z) {
  return [
    n[0] * x + n[3] * y + n[6] * z,
    n[1] * x + n[4] * y + n[7] * z,
    n[2] * x + n[5] * y + n[8] * z,
  ];
}

/** Metres, and Y-up: (x, y, z) from a Z-up file becomes (x, z, -y). */
function writeVertex(target, at, p, scale, zUp) {
  if (zUp) {
    target[at] = p[0] * scale;
    target[at + 1] = p[2] * scale;
    target[at + 2] = -p[1] * scale;
  } else {
    target[at] = p[0] * scale;
    target[at + 1] = p[1] * scale;
    target[at + 2] = p[2] * scale;
  }
}

function writeNormal(target, at, n, zUp) {
  const x = zUp ? n[0] : n[0];
  const y = zUp ? n[2] : n[1];
  const z = zUp ? -n[1] : n[2];
  const len = Math.hypot(x, y, z) || 1;
  target[at] = x / len;
  target[at + 1] = y / len;
  target[at + 2] = z / len;
}

/** The first material connected to a model, as a diffuse colour. */
function materialColorFor(modelId, parents, materials) {
  if (modelId === undefined) return null;
  for (const [id, node] of materials) {
    const up = parents.get(id) || [];
    if (up.indexOf(modelId) === -1) continue;
    const p = props70(node);
    const diffuse = vec3(p, "DiffuseColor", vec3(p, "Diffuse", [0.8, 0.8, 0.8]));
    return { name: objectName(node), color: diffuse };
  }
  return null;
}

module.exports = {
  isBinaryFbx,
  asciiFbxInfo,
  // Exported for the format tests, which assert against real files rather
  // than against fixtures this same code wrote.
  parseTree,
  scan,
  read,
  MAX_TRIANGLES,
};
