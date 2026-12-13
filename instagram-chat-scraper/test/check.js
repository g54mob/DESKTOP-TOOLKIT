// test/check.js -- the smallest possible assertion helper, shared by the tests.
"use strict";
module.exports = function suite(name) {
  const s = { failed: 0, passed: 0 };
  s.ok = (label, cond, detail) => {
    if (cond) s.passed++;
    else s.failed++;
    console.log((cond ? "PASS  " : "FAIL  ") + name + ": " + label + (cond || detail === undefined ? "" : "  -- " + String(detail).slice(0, 300)));
  };
  s.eq = (label, got, want) => s.ok(label, JSON.stringify(got) === JSON.stringify(want), "got " + JSON.stringify(got) + " want " + JSON.stringify(want));
  return s;
};
