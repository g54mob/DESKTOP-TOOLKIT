'use strict';
// Synthesise the missing (gitignored) sample assets for the screenshot
// baseline: .obj (text), .glb (glTF 2.0 binary), .fbx (ASCII), .wav (PCM).
const fs = require('fs');
const path = require('path');

const MESH_DIR = 'U:\\DESKTOP-TOOLKIT\\asset-viewer\\samples\\Meshes';
const AUDIO_DIR = 'U:\\DESKTOP-TOOLKIT\\asset-viewer\\samples\\Audio';
for (const d of [MESH_DIR, AUDIO_DIR]) fs.mkdirSync(d, { recursive: true });

// -- triangle soup ------------------------------------------------------------
// tris: [[ax,ay,az],[bx,by,bz],[cx,cy,cz], ...]
function extrude(profile, y0, y1) {
  // profile: [{x,z}] CCW seen from +Y. Top cap fan, bottom cap fan, side quads.
  const tris = [];
  const n = profile.length;
  // top (+Y)
  for (let i = 1; i < n - 1; i++) {
    tris.push([
      [profile[0].x, y1, profile[0].z],
      [profile[i + 1].x, y1, profile[i + 1].z],
      [profile[i].x, y1, profile[i].z],
    ]);
  }
  // bottom (-Y)
  for (let i = 1; i < n - 1; i++) {
    tris.push([
      [profile[0].x, y0, profile[0].z],
      [profile[i].x, y0, profile[i].z],
      [profile[i + 1].x, y0, profile[i + 1].z],
    ]);
  }
  // sides
  for (let i = 0; i < n; i++) {
    const a = profile[i], b = profile[(i + 1) % n];
    tris.push([[a.x, y0, a.z], [b.x, y1, b.z], [b.x, y0, b.z]]);
    tris.push([[a.x, y0, a.z], [a.x, y1, a.z], [b.x, y1, b.z]]);
  }
  return tris;
}

function box(cx, cy, cz, w, h, d) {
  const p = [];
  const x0 = cx - w / 2, x1 = cx + w / 2;
  const y0 = cy - h / 2, y1 = cy + h / 2;
  const z0 = cz - d / 2, z1 = cz + d / 2;
  const v = (x, y, z) => [x, y, z];
  p.push([v(x0,y0,z0), v(x1,y0,z1), v(x1,y0,z0)], [v(x0,y0,z0), v(x0,y0,z1), v(x1,y0,z1)]); // -Y
  p.push([v(x0,y1,z0), v(x1,y1,z0), v(x1,y1,z1)], [v(x0,y1,z0), v(x1,y1,z1), v(x0,y1,z1)]); // +Y
  p.push([v(x0,y0,z0), v(x1,y0,z0), v(x1,y1,z0)], [v(x0,y0,z0), v(x1,y1,z0), v(x0,y1,z0)]); // -Z
  p.push([v(x0,y0,z1), v(x1,y1,z1), v(x1,y0,z1)], [v(x0,y0,z1), v(x0,y1,z1), v(x1,y0,z1)]); // +Z
  p.push([v(x0,y0,z0), v(x0,y1,z1), v(x0,y1,z0)], [v(x0,y0,z0), v(x0,y0,z1), v(x0,y1,z1)]); // -X
  p.push([v(x1,y0,z0), v(x1,y1,z0), v(x1,y0,z1)], [v(x1,y0,z0), v(x1,y1,z1), v(x1,y0,z1)]); // +X
  return p;
}

function faceNormal(t) {
  const [a, b, c] = t;
  const ux = b[0]-a[0], uy = b[1]-a[1], uz = b[2]-a[2];
  const vx = c[0]-a[0], vy = c[1]-a[1], vz = c[2]-a[2];
  let nx = uy*vz - uz*vy, ny = uz*vx - ux*vz, nz = ux*vy - uy*vx;
  const l = Math.hypot(nx, ny, nz) || 1;
  return [nx/l, ny/l, nz/l];
}

// -- OBJ ----------------------------------------------------------------------
function writeObj(file, tris, mtlFile, mtlName) {
  const lines = [];
  if (mtlFile) lines.push('mtllib ' + mtlFile);
  if (mtlName) lines.push('usemtl ' + mtlName);
  let vi = 0, ni = 0;
  const faces = [];
  for (const t of tris) {
    const nrm = faceNormal(t);
    lines.push('v ' + t[0].join(' '), 'v ' + t[1].join(' '), 'v ' + t[2].join(' '));
    lines.push('vn ' + nrm.join(' '));
    vi += 3; ni += 1;
    faces.push(`f ${vi-2}//${ni} ${vi-1}//${ni} ${vi}//${ni}`);
  }
  lines.push(...faces);
  fs.writeFileSync(path.join(MESH_DIR, file), lines.join('\n') + '\n');
  console.log('wrote', file, tris.length, 'tris');
}

// -- GLB ----------------------------------------------------------------------
function writeGlb(file, tris, color) {
  const n = tris.length;
  const pos = new Float32Array(n * 9);
  const nrm = new Float32Array(n * 9);
  const idx = new Uint32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const t = tris[i];
    const fn = faceNormal(t);
    for (let k = 0; k < 3; k++) {
      pos.set(t[k], (i * 3 + k) * 3);
      nrm.set(fn, (i * 3 + k) * 3);
      idx[i * 3 + k] = i * 3 + k;
    }
  }
  const posBuf = Buffer.from(pos.buffer.slice(pos.byteOffset, pos.byteOffset + pos.byteLength));
  const nrmBuf = Buffer.from(nrm.buffer.slice(nrm.byteOffset, nrm.byteOffset + nrm.byteLength));
  const idxBuf = Buffer.from(idx.buffer.slice(idx.byteOffset, idx.byteOffset + idx.byteLength));
  const bin = Buffer.concat([posBuf, nrmBuf, idxBuf]);
  const pad = (b, m) => (m - (b % m)) % m;
  const binPadded = Buffer.concat([bin, Buffer.alloc(pad(bin.length, 4))]);

  const coords = tris.flat(2);
  const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < coords.length; i++) {
    const c = i % 3;
    if (coords[i] < mn[c]) mn[c] = coords[i];
    if (coords[i] > mx[c]) mx[c] = coords[i];
  }
  const json = {
    asset: { version: '2.0', generator: 'theme-baseline-synth' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
    materials: [{ doubleSided: true, pbrMetallicRoughness: { baseColorFactor: color, metallicFactor: 0.2, roughnessFactor: 0.6 } }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: n * 3, type: 'VEC3', min: mn, max: mx },
      { bufferView: 1, componentType: 5126, count: n * 3, type: 'VEC3' },
      { bufferView: 2, componentType: 5125, count: n * 3, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBuf.length },
      { buffer: 0, byteOffset: posBuf.length, byteLength: nrmBuf.length },
      { buffer: 0, byteOffset: posBuf.length + nrmBuf.length, byteLength: idxBuf.length },
    ],
    buffers: [{ byteLength: bin.length }],
  };
  let jsonBuf = Buffer.from(JSON.stringify(json), 'utf8');
  const jsonPadded = Buffer.concat([jsonBuf, Buffer.alloc(pad(jsonBuf.length, 4), 0x20)]);

  const total = 12 + 8 + jsonPadded.length + 8 + binPadded.length;
  const head = Buffer.alloc(12);
  head.writeUInt32LE(0x46546c67, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(total, 8);
  const c0 = Buffer.alloc(8);
  c0.writeUInt32LE(jsonPadded.length, 0); c0.writeUInt32LE(0x4e4f534a, 4); // JSON
  const c1 = Buffer.alloc(8);
  c1.writeUInt32LE(binPadded.length, 0); c1.writeUInt32LE(0x004e4942, 4); // BIN
  fs.writeFileSync(path.join(MESH_DIR, file), Buffer.concat([head, c0, jsonPadded, c1, binPadded]));
  console.log('wrote', file, n, 'tris');
}

// -- ASCII FBX ----------------------------------------------------------------
function writeFbxAscii(file, tris) {
  const n = tris.length;
  const verts = [];
  const poly = [];
  const normals = [];
  const normalsIdx = [];
  for (const t of tris) {
    const fn = faceNormal(t);
    normals.push(fn[0], fn[1], fn[2]);
    for (const v of t) {
      verts.push(v[0], v[1], v[2]);
      poly.push(verts.length / 3 - 1); // placeholder, fixed below
      normalsIdx.push(normals.length / 3 - 1);
    }
  }
  // every triangle is its own polygon: last index of each triplet is negated
  const polyIdx = poly.map((v, i) => ((i + 1) % 3 === 0 ? -(v + 1) : v));
  const fmt = (a) => a.map((v) => (Number.isInteger(v) ? v : +v.toFixed(6))).join(',');
  const text =
`FBXHeaderExtension: {
    FBXHeaderVersion: 1003
    FBXVersion: 7400
}
GlobalSettings: {
    Properties70: {
        P: "UnitScaleFactor", "double", "Number", "",1
        P: "UpAxis", "int", "Integer", "",1
    }
}
Objects: {
    Geometry: 1001, "Geometry::${file}", "Mesh" {
        Vertices: *${verts.length} {
            a: ${fmt(verts)}
        }
        PolygonVertexIndex: *${polyIdx.length} {
            a: ${fmt(polyIdx)}
        }
        LayerElementNormal: 0 {
            MappingInformationType: "ByPolygonVertex"
            ReferenceInformationType: "IndexToDirect"
            Normals: *${normals.length} {
                a: ${fmt(normals)}
            }
            NormalsIndex: *${normalsIdx.length} {
                a: ${fmt(normalsIdx)}
            }
        }
    }
    Model: 2001, "Model::${file}", "Mesh" {
        Properties70: {
        }
    }
}
Connections: {
    C: "OO",1001,2001
    C: "OO",2001,0
}
`;
  fs.writeFileSync(path.join(MESH_DIR, file), text);
  console.log('wrote', file, n, 'tris');
}

// -- WAV ----------------------------------------------------------------------
function writeWav(file, seconds = 1.5, rate = 44100) {
  const frames = Math.floor(seconds * rate);
  const data = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) {
    const t = i / rate;
    const env = 0.85 * Math.exp(-0.6 * t) * (0.75 + 0.25 * Math.sin(2 * Math.PI * 3 * t));
    const s = Math.round(env * 32767 * Math.sin(2 * Math.PI * 440 * t));
    data.writeInt16LE(Math.max(-32768, Math.min(32767, s)), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(path.join(AUDIO_DIR, file), Buffer.concat([h, data]));
  console.log('wrote', file, seconds + 's @' + rate);
}

// == geometry =================================================================
// Gear: alternating-radius toothed disc, ~0.5 m radius, 0.15 thick, Y-up.
function gear() {
  const prof = [];
  const teeth = 10, steps = teeth * 4;
  for (let i = 0; i < steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    const r = (i % 4 === 1 || i % 4 === 2) ? 0.34 : 0.5;
    prof.push({ x: Math.cos(a) * r, z: Math.sin(a) * r });
  }
  // hub hole look is faked with a raised centre box on top
  return extrude(prof, 0, 0.15).concat(box(0, 0.2, 0, 0.28, 0.1, 0.28));
}

// Lever: long prism with a small head block.
function lever() {
  const prof = [
    { x: -0.5, z: -0.04 }, { x: 0.3, z: -0.04 }, { x: 0.34, z: 0 },
    { x: 0.3, z: 0.04 }, { x: -0.5, z: 0.04 }, { x: -0.54, z: 0 },
  ];
  return extrude(prof, 0, 0.06).concat(box(0.36, 0.09, 0, 0.12, 0.12, 0.1));
}

// Mug-ish foam piece: rounded-rect profile extruded with a wavy top.
function foam() {
  const prof = [];
  const n = 16;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const r = 0.3 + 0.04 * Math.sin(a * 3);
    prof.push({ x: Math.cos(a) * r, z: Math.sin(a) * r * 0.8 });
  }
  return extrude(prof, 0, 0.28);
}

// Sphere-ish for the ascii fbx.
function sphere(r, seg = 12, rings = 8) {
  const tris = [];
  for (let i = 0; i < rings; i++) {
    const p0 = (i / rings) * Math.PI, p1 = ((i + 1) / rings) * Math.PI;
    for (let j = 0; j < seg; j++) {
      const t0 = (j / seg) * Math.PI * 2, t1 = ((j + 1) / seg) * Math.PI * 2;
      const pt = (p, t) => [r * Math.sin(p) * Math.cos(t), r * Math.cos(p), r * Math.sin(p) * Math.sin(t)];
      if (i > 0) tris.push([pt(p0,t0), pt(p1,t0), pt(p0,t1)]);
      if (i < rings - 1) tris.push([pt(p0,t1), pt(p1,t0), pt(p1,t1)]);
    }
  }
  return tris;
}

// Merged props: a 3x3 grid of small boxes (heavy-scene shot).
function merged() {
  const tris = [];
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      tris.push(...box((i - 1) * 0.4, 0.12 + 0.04 * j, (j - 1) * 0.4, 0.24, 0.24 + 0.08 * j, 0.24));
  return tris;
}

// == write everything ==========================================================
writeGlb('.Generator Gear.glb', gear(), [0.55, 0.58, 0.72, 1]);
writeObj('Espresso_Foam.obj', foam(), 'Espresso_Foam.mtl', 'DefaultMaterial');
const leverTris = lever();
writeObj('Elevation_Lever.obj', leverTris, 'NoSuch_Material.mtl', null); // dangling mtllib on purpose
writeGlb('.Elevation Lever Right.glb', leverTris, [0.62, 0.5, 0.35, 1]);
writeObj('Merged_Props.obj', merged(), null, null);
writeFbxAscii('Bunny_ascii.fbx', sphere(40));       // UnitScaleFactor=1 -> cm -> 0.4 m
writeFbxAscii('Dancer_skinned.fbx', sphere(40, 14, 10)); // drag-shot needs the name present
writeWav('beep_tone.wav');
fs.copyFileSync(path.join(AUDIO_DIR, 'beep_tone.wav'), path.join(AUDIO_DIR, 'air_hiss_tubes_looping.ogg'));
console.log('done');
