/**
 * make-sample-objs.js -- turn the bundled .glb samples into .obj twins.
 *
 * WHY
 *
 * The OBJ reader has to agree with the glTF reader about the same geometry --
 * same triangle count, same dimensions, same orientation -- and the only way
 * to assert that is to have the same mesh in both formats. The app already
 * contains an exporter that writes OBJ from glTF, so the twins are generated
 * rather than committed: no network, no binaries in the bundle, and the round
 * trip (glTF -> OBJ -> read back) is itself a test.
 *
 * It writes two on purpose:
 *
 *   Espresso_Foam.obj      with its .mtl beside it       (materials resolve)
 *   Elevation_Lever.obj     with its mtllib left dangling (the MISSING path)
 *
 * tools/shoot.js expects both names: shot 17 shows file materials, shot 21 is
 * the twin of the .glb in shot 20.
 *
 *   node tools/make-sample-objs.js
 */

const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");

const APP_DIR = path.resolve(__dirname, "..");
const MESH_DIR = path.join(APP_DIR, "samples", "Meshes");
const { exportForUnity } = require(path.join(APP_DIR, "glb-export.js"));

// [source .glb (matched loosely), destination stem, keep the .mtl?]
const WANTED = [
  ["Espresso Foam", "Espresso_Foam", true],
  ["Elevation Lever", "Elevation_Lever", false],
];

async function main() {
  if (!fs.existsSync(MESH_DIR)) {
    console.error("no samples/Meshes folder -- nothing to convert");
    process.exit(1);
  }
  const available = fs.readdirSync(MESH_DIR).filter((f) => /\.glb$/i.test(f));

  for (const [needle, stem, keepMtl] of WANTED) {
    const src = available.find((f) => f.toLowerCase().indexOf(needle.toLowerCase()) !== -1);
    if (!src) {
      console.warn("  skipped " + stem + ": no .glb matching \"" + needle + "\"");
      continue;
    }
    const dest = path.join(MESH_DIR, stem + ".obj");
    const info = await exportForUnity(path.join(MESH_DIR, src), dest, {
      pivot: "keep",
      strip: true,
      scale: 1,
    });

    const mtlPath = path.join(MESH_DIR, stem + ".mtl");
    if (keepMtl) {
      // The exporter names the .mtl after the destination file, but the source
      // stem is what ends up inside the OBJ when the names differ -- so the
      // mtllib line is rewritten to the file that is actually there.
      const text = await fsp.readFile(dest, "utf8");
      await fsp.writeFile(
        dest,
        text.replace(/^mtllib .*$/m, "mtllib " + stem + ".mtl"),
        "utf8"
      );
    } else {
      await fsp.rm(mtlPath, { force: true });
    }

    console.log(
      "  wrote samples/Meshes/" + stem + ".obj  " +
      info.triangles + " tris, " + info.vertices + " verts" +
      (keepMtl ? " (+ .mtl)" : " (mtllib left dangling on purpose)")
    );
  }
  console.log("\nDone. Compare against the .glb they came from with tools/shoot.js shots 20 and 21.");
}

main().catch((err) => {
  console.error("failed: " + err.message);
  process.exit(1);
});
