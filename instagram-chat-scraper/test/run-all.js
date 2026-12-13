// test/run-all.js -- `npm test`: runs every *.test.js in this folder (plain
// Node, no Electron) and exits non-zero if any check failed. A suite that is
// asynchronous exports a `done` promise.
"use strict";
const fs = require("fs");
const path = require("path");
(async () => {
  let failed = 0;
  let passed = 0;
  for (const f of fs.readdirSync(__dirname).filter((n) => n.endsWith(".test.js")).sort()) {
    const t = require(path.join(__dirname, f));
    if (t.done) await t.done;
    failed += t.failed;
    passed += t.passed;
  }
  console.log((failed ? "FAILURES: " + failed : "ALL PASS") + " (" + passed + " passed)");
  process.exitCode = failed ? 1 : 0;
})();
