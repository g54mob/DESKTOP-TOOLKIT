// Temp check: every injection block in index.html must parse and be ASCII.
const fs = require("fs");
const src = fs.readFileSync(__dirname + "/index.html", "utf8");
let ok = true;
for (const name of ["VIDEO_MODE_CSS", "VIDEO_MODE_JS", "VIDEO_MODE_OFF_JS", "VID_DIAG_JS"]) {
  const m = src.match(new RegExp("var " + name + "\\s*=\\s*([`\\[])([\\s\\S]*?)(`|[,\\s]\\]\\.join\\(\"\\\\n\"\\);)"));
  let text;
  try {
    if (!m) throw new Error("block not found");
    if (m[1] === "`") {
      if (m[3] !== "`") throw new Error("template literal not closed");
      text = m[2];
    } else {
      const arrMatch = m[0].slice(m[0].indexOf("["));
      text = eval("(" + arrMatch.slice(0, arrMatch.lastIndexOf("]") + 1) + ")").join("\n");
    }
    if (name !== "VIDEO_MODE_CSS") new Function(text);
    if (/[^\x00-\x7F]/.test(text)) throw new Error("non-ASCII found");
    console.log(name, "OK --", text.length, "chars");
  } catch (e) {
    console.log(name, "FAIL --", e.message);
    ok = false;
  }
}
process.exit(ok ? 0 : 1);
